import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, ItemDealStatuses, StorageService } from '@pkh/core';
import { MockPlayerokTransport, PlayerokService } from '@pkh/adapter';
import { RetryQueueService } from '@pkh/plugin-retry-queue';
import {
  AnalyticsService,
  forecastStock,
  poissonQuantile,
} from '@pkh/plugin-analytics';

const tempDirs: string[] = [];
const contexts: Context[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-phase3-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) {
    await ctx.fiber.dispose();
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 3: Lease fencing, Reconcile-before-Retry, Analytics Ledger & Stock Forecasting', () => {
  it('increments leaseEpoch on claim and aborts handler if lease epoch changes mid-flight', async () => {
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: makeTempDir(), backend: 'sqlite' });
    await ctx.use(PlayerokService, {
      transport: new MockPlayerokTransport(),
      enableMaintenanceLoops: false,
    });
    await ctx.use(RetryQueueService, {
      enableTimer: false,
      leaseMs: 120,
      baseDelayMs: 100,
    });
    contexts.push(ctx);

    let seenEpoch = -1;
    let aborted = false;
    ctx.retryQueue.registerHandler('slow_op', async (_payload, task, signal) => {
      seenEpoch = task.leaseEpoch ?? 0;
      // Simulate external worker stealing lease epoch while we run
      ctx.storage.update('retry_queue', (store: { tasks: Array<{ id: string; leaseEpoch: number }> }) => {
        const t = store.tasks.find((item) => item.id === task.id);
        if (t) t.leaseEpoch += 1;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      aborted = Boolean(signal?.aborted);
    });

    const task = await ctx.retryQueue.enqueue({
      kind: 'slow_op',
      payload: {},
      initialDelayMs: 0,
    });
    const res = await ctx.retryQueue.processDue(new Date(Date.now() + 1000));
    expect(seenEpoch).toBe(1);
    expect(aborted).toBe(true);
    expect(res.succeeded).toBe(0);
    expect(ctx.retryQueue.list().find((t) => t.id === task.id)).toBeDefined();
  });

  it('reconciles update_deal SUBMITTING intent instead of repeating updateDeal', async () => {
    const ctx = new Context();
    const transport = new MockPlayerokTransport({
      deals: [
        {
          id: 'deal-rec-1',
          status: ItemDealStatuses.SENT,
          user: { id: 'buyer-1', username: 'Buyer' },
          item: { id: 'item-1', slug: 'item-1', name: 'Key', price: 100, rawPrice: 100 },
          chatId: 'chat-1',
          createdAt: new Date().toISOString(),
        },
      ],
    });
    let updateCalls = 0;
    const origUpdate = transport.updateDeal.bind(transport);
    transport.updateDeal = async (...args) => {
      updateCalls += 1;
      return origUpdate(...args);
    };

    await ctx.use(StorageService, { baseDir: makeTempDir(), backend: 'sqlite' });
    await ctx.use(PlayerokService, { transport, enableMaintenanceLoops: false });
    await ctx.use(RetryQueueService, { enableTimer: false, baseDelayMs: 0 });
    contexts.push(ctx);

    // Pre-populate SUBMITTING intent as if a previous worker crashed mid-network
    ctx.storage.claimOperationIntent('update_deal', 'deal-rec-1:SENT', 1, 'SENT');

    await ctx.retryQueue.enqueue({
      kind: 'update_deal',
      payload: { dealId: 'deal-rec-1', status: ItemDealStatuses.SENT },
      initialDelayMs: 0,
    });
    const res = await ctx.retryQueue.processDue(new Date(Date.now() + 1000));
    expect(res.succeeded).toBe(1);
    expect(updateCalls).toBe(0);
    expect(ctx.storage.isDealCompleted('deal-rec-1')).toBe(true);
  });

  it('computes EWMA, SBA, TSB, Poisson quantile and stockout-censored forecasts accurately', () => {
    expect(poissonQuantile(0, 0.95)).toBe(0);
    expect(poissonQuantile(2, 0.95)).toBeGreaterThanOrEqual(4);

    // Smooth demand (>= 50% active days) -> EWMA
    const smooth = forecastStock({
      itemId: 'i-1',
      itemName: 'Smooth Key',
      onHand: 20,
      reservedInFlight: 2,
      quarantined: 1,
      dailySales: [4, 5, 3, 4, 6, 5, 4],
      leadTimeDays: 2,
    });
    expect(smooth.availableKeys).toBe(17);
    expect(smooth.method).toBe('ewma');
    expect(smooth.dailyDemandRate).toBeGreaterThan(3);
    expect(smooth.reorderPoint).toBeGreaterThan(0);

    // Intermittent demand (< 50% active days) -> SBA & TSB
    const intermittent = forecastStock({
      itemId: 'i-2',
      itemName: 'Burst Key',
      onHand: 5,
      reservedInFlight: 0,
      quarantined: 0,
      dailySales: [0, 0, 0, 3, 0, 0, 0, 0, 2, 0, 0, 0],
      activeDaysMask: [true, true, true, true, false, false, true, true, true, true, true, true],
      leadTimeDays: 2,
    });
    expect(intermittent.method).toBe('sba');
    expect(intermittent.activeDaysCount).toBe(10); // 2 stockout-censored days excluded
    expect(intermittent.dailyDemandRate).toBeGreaterThan(0);

    const tsb = forecastStock({
      itemId: 'i-3',
      itemName: 'Aging Key',
      onHand: 1,
      reservedInFlight: 0,
      quarantined: 0,
      dailySales: [0, 2, 0, 0, 2, 0, 0, 0, 0, 0],
      preferTsb: true,
    });
    expect(tsb.method).toBe('tsb');
    expect(tsb.needsReorder).toBe(true);
  });

  it('reconciles cached_orders against strict analytics_ledger and records refund offsets', async () => {
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: makeTempDir(), backend: 'sqlite' });
    await ctx.use(PlayerokService, {
      transport: new MockPlayerokTransport(),
      enableMaintenanceLoops: false,
    });
    await ctx.use(AnalyticsService, { enableBackfill: false });
    contexts.push(ctx);

    const now = new Date('2026-11-28T12:00:00.000Z');
    ctx.storage.set('cached_orders', {
      'd-done': {
        id: 'd-done',
        price: 100.1,
        status: 'CONFIRMED',
        date: '2026-11-28T10:00:00.000Z',
        item_id: 'it-1',
        item_name: 'Item 1',
      },
      'd-pending': {
        id: 'd-pending',
        price: 50.2,
        status: 'PAID',
        date: '2026-11-28T11:00:00.000Z',
        item_id: 'it-1',
        item_name: 'Item 1',
      },
      'd-refund': {
        id: 'd-refund',
        price: 30,
        status: 'ROLLED_BACK',
        date: '2026-11-28T11:30:00.000Z',
        item_id: 'it-2',
        item_name: 'Item 2',
      },
    });

    const rec = await ctx.analytics.reconcileWithCachedOrders(now);
    expect(rec.reconciled).toBe(2);
    expect(rec.pendingCount).toBe(1);
    expect(rec.pendingGrossMinor).toBe(5020);

    const report = ctx.analytics.getFinancialReport({ period: 'all', now });
    expect(report.realizedGrossMinor).toBe(10010);
    expect(report.refundsMinor).toBe(3000);
    expect(report.realizedNetMinor).toBe(7010);
    expect(report.pendingCount).toBe(1);
  });
});
