import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BackupService, Context, StorageService } from '@pkh/core';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-phase1-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 1: SQLite WAL hot backups, strict ledger & intents', () => {
  it('captures uncommitted WAL writes in BackupService.createBackup and restores them cleanly', async () => {
    const dataDir = makeTempDir();
    const restoreDir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dataDir, backend: 'sqlite' });

    try {
      ctx.storage.set('blacklist', { users: { badbuyer: { reason: 'wal-test', date: '2026-11-28T10:00:00Z' } } });
      const walStats = ctx.storage.getWalStats();
      expect(walStats).not.toBeNull();

      // Create hot backup while SQLite connection is still open and WAL has frames
      const backup = BackupService.createBackup({ dataDir });
      expect(backup.fileCount).toBeGreaterThan(0);
      expect(BackupService.verifyBackupArchive(backup.archivePath).ok).toBe(true);

      const restored = BackupService.restoreBackup({
        archivePath: backup.archivePath,
        dataDir: restoreDir,
      });
      expect(restored.verifiedCount).toBe(backup.fileCount);

      // Boot a fresh StorageService on the restored directory and confirm WAL data survived
      const ctx2 = new Context();
      await ctx2.use(StorageService, { baseDir: restoreDir, backend: 'sqlite' });
      try {
        expect(ctx2.storage.getBlacklist().users.badbuyer?.reason).toBe('wal-test');
      } finally {
        await ctx2.fiber.dispose();
      }
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('stores integer strict ledger rows, rolls up old entries, and enforces operation intents', async () => {
    const dataDir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dataDir, backend: 'sqlite' });

    try {
      const sqlite = ctx.storage.getSqliteBackend();
      expect(sqlite).not.toBeNull();
      if (!sqlite) return;

      const oldMs = Date.UTC(2025, 0, 15, 12, 0, 0);
      const newMs = Date.UTC(2026, 10, 28, 12, 0, 0);

      expect(
        sqlite.appendAnalyticsLedger({
          idempotency_key: 'ord-old:ORDER_CONFIRMED:1',
          order_id: 'ord-old',
          entry_type: 'ORDER_CONFIRMED',
          gross_minor: 10050,
          platform_fee_minor: 550,
          boost_cost_minor: 0,
          withdraw_fee_minor: 0,
          cogs_minor: 2000,
          net_minor: 7500,
          item_id: 'item-1',
          item_name: 'Key A',
          created_at_ms: oldMs,
          day_key: '2025-01-15',
        }),
      ).toBe(true);

      // Duplicate idempotency_key is ignored
      expect(
        sqlite.appendAnalyticsLedger({
          idempotency_key: 'ord-old:ORDER_CONFIRMED:1',
          order_id: 'ord-old',
          entry_type: 'ORDER_CONFIRMED',
          gross_minor: 10050,
          platform_fee_minor: 550,
          boost_cost_minor: 0,
          withdraw_fee_minor: 0,
          cogs_minor: 2000,
          net_minor: 7500,
          item_id: 'item-1',
          item_name: 'Key A',
          created_at_ms: oldMs,
          day_key: '2025-01-15',
        }),
      ).toBe(false);

      sqlite.appendAnalyticsLedger({
        idempotency_key: 'ord-new:ORDER_CONFIRMED:1',
        order_id: 'ord-new',
        entry_type: 'ORDER_CONFIRMED',
        gross_minor: 25000,
        platform_fee_minor: 1250,
        boost_cost_minor: 500,
        withdraw_fee_minor: 0,
        cogs_minor: 0,
        net_minor: 23250,
        item_id: 'item-2',
        item_name: 'Key B',
        created_at_ms: newMs,
        day_key: '2026-11-28',
      });

      const pruned = sqlite.rollupAnalyticsBefore(Date.UTC(2026, 0, 1));
      expect(pruned).toBe(1);
      expect(sqlite.listAnalyticsLedger()).toHaveLength(1);
      expect(sqlite.listMonthlyRollups()).toEqual([
        {
          month_key: '2025-01',
          gross_minor: 10050,
          platform_fee_minor: 550,
          boost_cost_minor: 0,
          withdraw_fee_minor: 0,
          cogs_minor: 2000,
          net_minor: 7500,
          orders: 1,
          refunds: 0,
        },
      ]);

      // Fencing on operation_intents
      expect(ctx.storage.claimOperationIntent('delivery', 'deal-1', 1, 'key-A')).toBe('claimed');
      expect(ctx.storage.claimOperationIntent('delivery', 'deal-1', 1, 'key-A')).toBe('in_flight');
      expect(ctx.storage.completeOperationIntent('delivery', 'deal-1', 99)).toBe(false);
      expect(ctx.storage.completeOperationIntent('delivery', 'deal-1', 1)).toBe(true);
      expect(ctx.storage.claimOperationIntent('delivery', 'deal-1', 2, 'key-A')).toBe('already_completed');
    } finally {
      await ctx.fiber.dispose();
    }
  });
});
