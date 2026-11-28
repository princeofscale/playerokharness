import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ChatTypes,
  Context,
  EventTypes,
  ExtensionRegistryService,
  ItemDealStatuses,
  LogSinkService,
  PluginManagerService,
  StorageService,
} from '@pkh/core';
import { MockPlayerokTransport, PlayerokService } from '@pkh/adapter';
import { AnalyticsService } from '@pkh/plugin-analytics';
import { OrdersCachePlugin } from '@pkh/plugin-automation';
import { RetryQueueService } from '@pkh/plugin-retry-queue';
import { renderPrometheusMetrics, WebDashboardService } from '@pkh/plugin-web';
import { buildDoctorReport } from '../packages/app/src/doctor.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-phase5-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 5: Web Live SSE, Zero-Policy Trusted Types, Analytics, DLQ & Doctor', () => {
  it('serves Zero-Policy Trusted Types CSP, resync-required SSE, redacted DLQ, analytics & Prometheus telemetry', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir, backend: 'sqlite' });
    await ctx.use(LogSinkService, { silentConsole: true });
    await ctx.use(ExtensionRegistryService);
    await ctx.use(PluginManagerService, { pluginsDir: path.join(dir, 'plugins') });
    await ctx.use(PlayerokService, { transport: new MockPlayerokTransport(), enableMaintenanceLoops: false });
    await ctx.use(AnalyticsService);
    await ctx.use(RetryQueueService);

    ctx.storage.update<Array<Record<string, unknown>>>('auto_deliveries', (list) => {
      list.push({
        keyphrases: ['Steam Key'],
        piece: true,
        goods: ['SECRET-KEY-AAA', 'SECRET-KEY-BBB'],
      });
    });

    await ctx.analytics.recordNewDeal({
      id: 'd-live-1',
      status: ItemDealStatuses.CONFIRMED,
      item: { id: 'i-1', name: 'Steam Key', price: 500, slug: 'steam-key', rawPrice: 500 },
      user: { id: 'u-alice', username: 'alice' },
      createdAt: new Date().toISOString(),
    });

    await ctx.retryQueue.enqueue({
      kind: 'publish_item',
      payload: { itemName: 'SecretLot', secretToken: 'SHOULD_NOT_APPEAR_IN_QUEUE_HTML' },
      initialDelayMs: 60_000,
    });
    const t = ctx.retryQueue.list()[0];
    await ctx.retryQueue.pauseTask(t.id);

    ctx.logger('auto-delivery').info('Выдан тестовый ключ');
    ctx.logger('pokshield').warn('Warmup jitter applied');

    await ctx.use(WebDashboardService, {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      token: '',
    });
    await ctx.webDashboard.ready;
    const baseUrl = ctx.webDashboard.url;
    if (!baseUrl) throw new Error('webDashboard url missing');

    // 1. Check Zero-Policy Trusted Types CSP + live SSE scripts on interactive pages
    for (const p of ['/', '/logs', '/analytics', '/queue', '/admin']) {
      const resp = await fetch(`${baseUrl}${p}`);
      expect(resp.status).toBe(200);
      const csp = resp.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("require-trusted-types-for 'script'");
      expect(csp).toContain("trusted-types 'none'");
    }

    // 2. Check /logs archive filtering & <template id="tpl-log-row">
    const logsHtml = await (await fetch(`${baseUrl}/logs?module=pokshield`)).text();
    expect(logsHtml).toContain('Warmup jitter applied');
    expect(logsHtml).not.toContain('Выдан тестовый ключ');
    expect(logsHtml).toContain('id="tpl-log-row"');
    expect(logsHtml).toContain('navigator.locks');

    // 3. Check /analytics rendered financial ledger + sparkline + stock forecasts + popover
    const analyticsHtml = await (await fetch(`${baseUrl}/analytics`)).text();
    expect(analyticsHtml).toContain('Realized Gross');
    expect(analyticsHtml).toContain('class="read-sparkline"');
    expect(analyticsHtml).toContain('popovertarget="forecast-pop-0"');

    // 4. Check /queue redacted payload + no raw secret leak
    const queueHtml = await (await fetch(`${baseUrl}/queue`)).text();
    expect(queueHtml).toContain('[REDACTED:len=');
    expect(queueHtml).not.toContain('SHOULD_NOT_APPEAR_IN_QUEUE_HTML');

    // 5. Check /metrics includes antibot, wsState, drift, WAL frames & reconciliation drift
    const metricsText = await (await fetch(`${baseUrl}/metrics`)).text();
    expect(metricsText).toContain('pkh_antibot_cookie_age_seconds');
    expect(metricsText).toContain('pkh_ws_connection_state');
    expect(metricsText).toContain('pkh_graphql_drift_events_total');
    expect(metricsText).toContain('pkh_sqlite_wal_frames');
    expect(metricsText).toContain('pkh_analytics_reconciliation_drift_total');

    // Also sanity-check pure renderer with minimal MetricsView
    const minimalProm = renderPrometheusMetrics({
      version: '1.0.0',
      uptimeSeconds: 1,
      residentMemoryBytes: 100,
      heapUsedBytes: 50,
      eventLoopLagSeconds: 0.001,
      retryQueue: null,
      cachedOrders: 0,
      dealsRevenueRub: 0,
      pluginsEnabled: 0,
      sseClients: 0,
      accessTokens: 0,
    });
    expect(minimalProm).not.toContain('pkh_antibot_cookie_age_seconds');

    // 6. Check SSE resync-required on epoch mismatch
    const ac = new AbortController();
    const sseResp = await fetch(`${baseUrl}/events`, {
      headers: { 'last-event-id': 'deadbeef:12' },
      signal: ac.signal,
    });
    const reader = sseResp.body!.getReader();
    const firstChunk = await reader.read();
    const decoded = new TextDecoder().decode(firstChunk.value);
    const secondChunk = decoded.includes('resync-required') ? decoded : decoded + new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    expect(secondChunk).toContain('event: resync-required');

    await ctx.fiber.dispose();
  });

  it('reports Node, SQLite WAL, pokshield, and web-security checks in buildDoctorReport', async () => {
    const dir = makeTempDir();
    const report = await buildDoctorReport(dir);
    expect(report.checks.some((c) => c.id === 'node' && c.ok)).toBe(true);
    expect(report.checks.some((c) => c.id === 'sqlite-wal')).toBe(true);
    expect(report.checks.some((c) => c.id === 'pokshield')).toBe(true);
    expect(report.checks.some((c) => c.id === 'web-security' && c.ok)).toBe(true);

    // Public bind without token must fail web-security check
    const mgrDir = makeTempDir();
    fs.writeFileSync(
      path.join(mgrDir, 'settings.yaml'),
      'web:\n  enabled: true\n  host: 0.0.0.0\n  port: 8787\n',
      'utf8',
    );
    const unsafeReport = await buildDoctorReport(mgrDir);
    const secCheck = unsafeReport.checks.find((c) => c.id === 'web-security');
    expect(secCheck?.ok).toBe(false);
  });

  it('marks deals with hasProblem as PROBLEM instead of PAID and supports web watermark/message editing', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir, backend: 'sqlite' });
    await ctx.use(ExtensionRegistryService);
    await ctx.use(PluginManagerService, { pluginsDir: path.join(dir, 'plugins') });

    const mock = new MockPlayerokTransport();
    const targetDealId = '1f1eb314-596e-6d80-044f-e30f73ce7fa5';
    mock.getDeals = async () => ({
      items: [
        {
          id: targetDealId,
          status: ItemDealStatuses.PAID,
          hasProblem: true,
          item: { id: 'i-kimi', name: 'Доступ к Kimi', price: 90, slug: 'kimi', rawPrice: 90 },
          user: { id: 'u-harb', username: 'Harbuzilia' },
          createdAt: '2026-11-28T13:40:34.011Z',
        },
      ],
      pageInfo: { hasNextPage: false, endCursor: null, startCursor: null },
      totalCount: 1,
    });

    await ctx.use(PlayerokService, { transport: mock, enableMaintenanceLoops: false });
    await ctx.playerok.connect();
    await ctx.use(OrdersCachePlugin);
    await ctx.use(WebDashboardService, { enabled: true, host: '127.0.0.1', port: 0, token: '' });
    await ctx.webDashboard.ready;

    // 1. Live DEAL_HAS_PROBLEM sets status = PROBLEM even if upstream status is PAID
    await ctx.parallel('playerok/new-deal', {
      type: EventTypes.NEW_DEAL,
      timestamp: Date.now(),
      deal: {
        id: 'deal-live-prob',
        status: ItemDealStatuses.PAID,
        hasProblem: false,
        item: { id: 'i-1', name: 'Kimi Pro', price: 90, slug: 'kimi', rawPrice: 90 },
        user: { id: 'u-1', username: 'buyer' },
      },
      chat: { id: 'c-1', type: ChatTypes.PM, users: [] },
    });
    expect(ctx.storage.getCachedOrders()['deal-live-prob']?.status).toBe('PAID');

    await ctx.parallel('playerok/deal-has-problem', {
      type: EventTypes.DEAL_HAS_PROBLEM,
      timestamp: Date.now(),
      deal: {
        id: 'deal-live-prob',
        status: ItemDealStatuses.PAID,
        hasProblem: true,
        item: { id: 'i-1', name: 'Kimi Pro', price: 90, slug: 'kimi', rawPrice: 90 },
        user: { id: 'u-1', username: 'buyer' },
      },
      chat: { id: 'c-1', type: ChatTypes.PM, users: [] },
    });
    expect(ctx.storage.getCachedOrders()['deal-live-prob']?.status).toBe('PROBLEM');
    expect(ctx.storage.getCachedOrders()['deal-live-prob']?.hasProblem).toBe(true);

    // 2. Existing stale PAID entry is healed on bot/ready syncOpenOrders() -> PROBLEM
    ctx.storage.update<Record<string, Record<string, unknown>>>('cached_orders', (orders) => {
      orders[targetDealId] = {
        id: targetDealId,
        price: 90,
        status: 'PAID',
        date: '2026-11-28T13:40:34.011Z',
        item_id: 'i-kimi',
        item_name: 'Доступ к Kimi',
      };
    });
    await ctx.parallel('bot/ready');
    // wait microtask/tick for async bot/ready syncOpenOrders
    for (let i = 0; i < 20 && ctx.storage.getCachedOrders()[targetDealId]?.status === 'PAID'; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(ctx.storage.getCachedOrders()[targetDealId]?.status).toBe('PROBLEM');

    const baseUrl = ctx.webDashboard.url!;
    const dealsHtml = await (await fetch(`${baseUrl}/deals`)).text();
    expect(dealsHtml).toContain('PROBLEM');

    // 3. /admin renders messages + watermark editors and schema table overflow wrapper
    const adminHtml = await (await fetch(`${baseUrl}/admin`)).text();
    expect(adminHtml).toContain('adm-table-schema');
    expect(adminHtml).toContain('watermark-form');
    expect(adminHtml).toContain('data-msg-key="first_message"');

    const csrfMatch = /name="pkh-admin-csrf" content="([^"]+)"/.exec(adminHtml);
    const csrfToken = csrfMatch?.[1] ?? '';

    const wmRes = await fetch(`${baseUrl}/api/admin/settings/watermark`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ enabled: false, value: 'Custom Tag' }),
    });
    expect(wmRes.status).toBe(200);
    expect(ctx.storage.getConfig().playerok.watermark).toEqual({ enabled: false, value: 'Custom Tag' });

    const msgRes = await fetch(`${baseUrl}/api/admin/messages/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ key: 'first_message', enabled: false, text: 'Line 1\nLine 2' }),
    });
    expect(msgRes.status).toBe(200);
    expect(ctx.storage.getMessages().first_message.enabled).toBe(false);
    expect(ctx.storage.getMessages().first_message.text).toEqual(['Line 1', 'Line 2']);

    await ctx.fiber.dispose();
  });
});
