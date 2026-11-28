import fs from 'node:fs';
import path from 'node:path';
import * as nodeSqlite from 'node:sqlite';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

const DatabaseCtor = ((nodeSqlite as unknown as Record<string, unknown>).Database ??
  nodeSqlite.DatabaseSync) as typeof DatabaseSync;

const nativeSqliteBackup = (
  nodeSqlite as unknown as {
    backup?: (db: DatabaseSync, dest: string, opts?: { rate?: number }) => Promise<number>;
  }
).backup;

export interface SqliteMigrationReport {
  imported: string[];
  skipped: string[];
  errors: Array<{ store: string; error: string }>;
}

export interface WalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

export interface StrictLedgerRow {
  idempotency_key: string;
  order_id: string | null;
  entry_type: string;
  gross_minor: number;
  platform_fee_minor: number;
  boost_cost_minor: number;
  withdraw_fee_minor: number;
  cogs_minor: number;
  net_minor: number;
  item_id: string | null;
  item_name: string | null;
  created_at_ms: number;
  day_key: string;
}

export interface StrictMonthlyRollup {
  month_key: string;
  gross_minor: number;
  platform_fee_minor: number;
  boost_cost_minor: number;
  withdraw_fee_minor: number;
  cogs_minor: number;
  net_minor: number;
  orders: number;
  refunds: number;
}

export interface SqliteOperationIntentRow {
  op_type: string;
  external_id: string;
  lease_epoch: number;
  status: 'SUBMITTING' | 'COMPLETED' | 'FAILED';
  detail: string;
  updated_at_ms: number;
}

/**
 * Transactional SQLite WAL key-value store & strict ledger powered by Node's built-in `node:sqlite`.
 *
 * Guarantees ACID durability for critical bot state (`idempotency`, `auto_deliveries`,
 * `retry_queue`, `analytics`, settings) with zero native build dependencies.
 */
export class SqliteKeyValueBackend {
  public readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly stmtCache = new Map<string, StatementSync>();
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseCtor(this.dbPath);
    this.initialize();
  }

  private stmt(sql: string): StatementSync {
    let cached = this.stmtCache.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmtCache.set(sql, cached);
    }
    return cached;
  }

  private initialize(): void {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS kv_stores (
        store_name TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS analytics_ledger (
        idempotency_key TEXT PRIMARY KEY,
        order_id TEXT,
        entry_type TEXT NOT NULL,
        gross_minor INTEGER NOT NULL,
        platform_fee_minor INTEGER NOT NULL,
        boost_cost_minor INTEGER NOT NULL,
        withdraw_fee_minor INTEGER NOT NULL,
        cogs_minor INTEGER NOT NULL,
        net_minor INTEGER NOT NULL,
        item_id TEXT,
        item_name TEXT,
        created_at_ms INTEGER NOT NULL,
        day_key TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_analytics_ledger_day ON analytics_ledger(day_key);
      CREATE TABLE IF NOT EXISTS analytics_monthly_rollups (
        month_key TEXT PRIMARY KEY,
        gross_minor INTEGER NOT NULL,
        platform_fee_minor INTEGER NOT NULL,
        boost_cost_minor INTEGER NOT NULL,
        withdraw_fee_minor INTEGER NOT NULL,
        cogs_minor INTEGER NOT NULL,
        net_minor INTEGER NOT NULL,
        orders INTEGER NOT NULL,
        refunds INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS operation_intents (
        op_type TEXT NOT NULL,
        external_id TEXT NOT NULL,
        lease_epoch INTEGER NOT NULL,
        status TEXT NOT NULL,
        detail TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (op_type, external_id)
      ) STRICT;
    `);
  }

  public getJournalMode(): string {
    const row = this.stmt('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    return String(row?.journal_mode ?? 'unknown').toLowerCase();
  }

  public pragmaWalCheckpoint(mode: 'NOOP' | 'PASSIVE' | 'TRUNCATE' = 'NOOP'): WalCheckpointResult {
    const row = this.db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined;
    return {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    };
  }

  public vacuumInto(destPath: string): void {
    const resolved = path.resolve(destPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (fs.existsSync(resolved)) fs.rmSync(resolved, { force: true });
    const escaped = resolved.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
  }

  public async backupTo(destPath: string): Promise<void> {
    const resolved = path.resolve(destPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    if (typeof nativeSqliteBackup === 'function') {
      await nativeSqliteBackup(this.db, resolved, { rate: 100 });
      return;
    }
    this.vacuumInto(resolved);
  }

  public static verifyIntegrity(dbPath: string): {
    integrityOk: boolean;
    fkErrors: number;
    detail?: string;
  } {
    const ro = new DatabaseCtor(path.resolve(dbPath), { readOnly: true });
    try {
      const integrityRow = ro.prepare('PRAGMA integrity_check').get() as
        | { integrity_check?: string }
        | undefined;
      const detail = String(integrityRow?.integrity_check ?? '');
      const fkRows = ro.prepare('PRAGMA foreign_key_check').all();
      return {
        integrityOk: detail.toLowerCase() === 'ok',
        fkErrors: fkRows.length,
        detail,
      };
    } finally {
      ro.close();
    }
  }

  public static createVerifiedSnapshot(sourceDbPath: string, destPath: string): void {
    const src = new DatabaseCtor(path.resolve(sourceDbPath));
    try {
      src.exec('PRAGMA busy_timeout = 5000;');
      const resolved = path.resolve(destPath);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      if (fs.existsSync(resolved)) fs.rmSync(resolved, { force: true });
      src.exec(`VACUUM INTO '${resolved.replace(/'/g, "''")}'`);
    } finally {
      src.close();
    }
    const check = SqliteKeyValueBackend.verifyIntegrity(destPath);
    if (!check.integrityOk || check.fkErrors > 0) {
      throw new Error(
        `Проверка целостности снимка SQLite провалилась: integrity=${check.detail ?? 'error'}, fkErrors=${check.fkErrors}`,
      );
    }
  }

  public has(storeName: string): boolean {
    const row = this.stmt('SELECT 1 AS found FROM kv_stores WHERE store_name = ?').get(storeName) as
      | { found?: number }
      | undefined;
    return row?.found === 1;
  }

  public get<T>(storeName: string): T | undefined {
    const row = this.stmt('SELECT payload FROM kv_stores WHERE store_name = ?').get(storeName) as
      | { payload?: string }
      | undefined;
    if (!row?.payload) return undefined;
    return JSON.parse(row.payload) as T;
  }

  public set<T>(storeName: string, value: T): T {
    const payload = JSON.stringify(value);
    const updatedAt = new Date().toISOString();
    this.stmt(
      `INSERT INTO kv_stores (store_name, payload, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(store_name) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
    ).run(storeName, payload, updatedAt);
    return value;
  }

  public delete(storeName: string): boolean {
    const result = this.stmt('DELETE FROM kv_stores WHERE store_name = ?').run(storeName);
    return Number(result.changes) > 0;
  }

  public listKeys(): string[] {
    const rows = this.stmt('SELECT store_name FROM kv_stores ORDER BY store_name ASC').all() as Array<{
      store_name: string;
    }>;
    return rows.map((r) => r.store_name);
  }

  public appendAnalyticsLedger(entry: StrictLedgerRow): boolean {
    const res = this.stmt(
      `INSERT OR IGNORE INTO analytics_ledger (
        idempotency_key, order_id, entry_type,
        gross_minor, platform_fee_minor, boost_cost_minor, withdraw_fee_minor, cogs_minor, net_minor,
        item_id, item_name, created_at_ms, day_key
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.idempotency_key,
      entry.order_id,
      entry.entry_type,
      Math.trunc(entry.gross_minor),
      Math.trunc(entry.platform_fee_minor),
      Math.trunc(entry.boost_cost_minor),
      Math.trunc(entry.withdraw_fee_minor),
      Math.trunc(entry.cogs_minor),
      Math.trunc(entry.net_minor),
      entry.item_id,
      entry.item_name,
      Math.trunc(entry.created_at_ms),
      entry.day_key,
    );
    return Number(res.changes) > 0;
  }

  public listAnalyticsLedger(): StrictLedgerRow[] {
    return this.stmt(
      `SELECT idempotency_key, order_id, entry_type,
              gross_minor, platform_fee_minor, boost_cost_minor, withdraw_fee_minor, cogs_minor, net_minor,
              item_id, item_name, created_at_ms, day_key
       FROM analytics_ledger ORDER BY created_at_ms ASC, idempotency_key ASC`,
    ).all() as unknown as StrictLedgerRow[];
  }

  public listMonthlyRollups(): StrictMonthlyRollup[] {
    return this.stmt(
      `SELECT month_key, gross_minor, platform_fee_minor, boost_cost_minor,
              withdraw_fee_minor, cogs_minor, net_minor, orders, refunds
       FROM analytics_monthly_rollups ORDER BY month_key ASC`,
    ).all() as unknown as StrictMonthlyRollup[];
  }

  public rollupAnalyticsBefore(cutoffMs: number): number {
    return this.runTransaction(() => {
      const rows = this.stmt(
        `SELECT substr(day_key, 1, 7) AS month_key,
                SUM(gross_minor) AS gross_minor,
                SUM(platform_fee_minor) AS platform_fee_minor,
                SUM(boost_cost_minor) AS boost_cost_minor,
                SUM(withdraw_fee_minor) AS withdraw_fee_minor,
                SUM(cogs_minor) AS cogs_minor,
                SUM(net_minor) AS net_minor,
                SUM(CASE WHEN entry_type = 'ORDER_CONFIRMED' THEN 1 ELSE 0 END) AS orders,
                SUM(CASE WHEN entry_type = 'ORDER_REFUNDED' THEN 1 ELSE 0 END) AS refunds
         FROM analytics_ledger
         WHERE created_at_ms < ?
         GROUP BY substr(day_key, 1, 7)`,
      ).all(Math.trunc(cutoffMs)) as unknown as StrictMonthlyRollup[];

      for (const row of rows) {
        this.stmt(
          `INSERT INTO analytics_monthly_rollups (
            month_key, gross_minor, platform_fee_minor, boost_cost_minor,
            withdraw_fee_minor, cogs_minor, net_minor, orders, refunds
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(month_key) DO UPDATE SET
            gross_minor = gross_minor + excluded.gross_minor,
            platform_fee_minor = platform_fee_minor + excluded.platform_fee_minor,
            boost_cost_minor = boost_cost_minor + excluded.boost_cost_minor,
            withdraw_fee_minor = withdraw_fee_minor + excluded.withdraw_fee_minor,
            cogs_minor = cogs_minor + excluded.cogs_minor,
            net_minor = net_minor + excluded.net_minor,
            orders = orders + excluded.orders,
            refunds = refunds + excluded.refunds`,
        ).run(
          row.month_key,
          Number(row.gross_minor ?? 0),
          Number(row.platform_fee_minor ?? 0),
          Number(row.boost_cost_minor ?? 0),
          Number(row.withdraw_fee_minor ?? 0),
          Number(row.cogs_minor ?? 0),
          Number(row.net_minor ?? 0),
          Number(row.orders ?? 0),
          Number(row.refunds ?? 0),
        );
      }
      const del = this.stmt('DELETE FROM analytics_ledger WHERE created_at_ms < ?').run(
        Math.trunc(cutoffMs),
      );
      return Number(del.changes);
    });
  }

  public getOperationIntent(
    opType: string,
    externalId: string,
  ): SqliteOperationIntentRow | null {
    const row = this.stmt(
      `SELECT op_type, external_id, lease_epoch, status, detail, updated_at_ms
       FROM operation_intents WHERE op_type = ? AND external_id = ?`,
    ).get(opType, externalId) as SqliteOperationIntentRow | undefined;
    return row ?? null;
  }

  public claimOperationIntent(
    opType: string,
    externalId: string,
    leaseEpoch: number,
    detail = '',
    nowMs = Date.now(),
  ): 'claimed' | 'already_completed' | 'in_flight' {
    return this.runTransaction(() => {
      const existing = this.getOperationIntent(opType, externalId);
      if (existing?.status === 'COMPLETED') return 'already_completed';
      if (existing?.status === 'SUBMITTING' && existing.lease_epoch === leaseEpoch) {
        return 'in_flight';
      }
      this.stmt(
        `INSERT INTO operation_intents (op_type, external_id, lease_epoch, status, detail, updated_at_ms)
         VALUES (?, ?, ?, 'SUBMITTING', ?, ?)
         ON CONFLICT(op_type, external_id) DO UPDATE SET
           lease_epoch = excluded.lease_epoch,
           status = 'SUBMITTING',
           detail = excluded.detail,
           updated_at_ms = excluded.updated_at_ms`,
      ).run(opType, externalId, Math.trunc(leaseEpoch), detail, Math.trunc(nowMs));
      return 'claimed';
    });
  }

  public completeOperationIntent(
    opType: string,
    externalId: string,
    leaseEpoch: number,
    detail = '',
    nowMs = Date.now(),
  ): boolean {
    const res = this.stmt(
      `UPDATE operation_intents
       SET status = 'COMPLETED', detail = ?, updated_at_ms = ?
       WHERE op_type = ? AND external_id = ? AND lease_epoch = ?`,
    ).run(detail, Math.trunc(nowMs), opType, externalId, Math.trunc(leaseEpoch));
    return Number(res.changes) > 0;
  }

  public failOperationIntent(
    opType: string,
    externalId: string,
    leaseEpoch: number,
    detail = '',
    nowMs = Date.now(),
  ): boolean {
    const res = this.stmt(
      `UPDATE operation_intents
       SET status = 'FAILED', detail = ?, updated_at_ms = ?
       WHERE op_type = ? AND external_id = ? AND lease_epoch = ?`,
    ).run(detail, Math.trunc(nowMs), opType, externalId, Math.trunc(leaseEpoch));
    return Number(res.changes) > 0;
  }

  /**
   * Executes a synchronous unit of work inside an ACID `BEGIN IMMEDIATE` transaction.
   * Rolls back automatically if `fn` throws.
   */
  public runTransaction<R>(fn: () => R): R {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error if connection already aborted
      }
      throw err;
    }
  }

  /**
   * Imports existing JSON store files into SQLite in a single transaction,
   * verifying store key invariants before committing.
   */
  public importJsonStores(
    entries: Array<{ name: string; filePath: string }>,
    overwrite = false,
  ): SqliteMigrationReport {
    const report: SqliteMigrationReport = { imported: [], skipped: [], errors: [] };
    this.runTransaction(() => {
      for (const entry of entries) {
        if (!fs.existsSync(entry.filePath)) {
          report.skipped.push(entry.name);
          continue;
        }
        if (!overwrite && this.has(entry.name)) {
          report.skipped.push(entry.name);
          continue;
        }
        try {
          const parsed = JSON.parse(fs.readFileSync(entry.filePath, 'utf8'));
          this.set(entry.name, parsed);
          report.imported.push(entry.name);
        } catch (err) {
          report.errors.push({
            store: entry.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      for (const key of report.imported) {
        if (!this.has(key)) {
          throw new Error(`Нарушен инвариант миграции SQLite: ключ ${key} отсутствует перед COMMIT`);
        }
      }
    });
    return report;
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stmtCache.clear();
    try {
      this.db.close();
    } catch {
      // ignore close errors during shutdown
    }
  }
}
