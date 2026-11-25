import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface SqliteMigrationReport {
  imported: string[];
  skipped: string[];
  errors: Array<{ store: string; error: string }>;
}

/**
 * Transactional SQLite WAL key-value store powered by Node 22/24's built-in `node:sqlite`.
 *
 * Guarantees ACID durability for critical bot state (`idempotency`, `auto_deliveries`,
 * `retry_queue`, `analytics`, settings) with zero native build dependencies.
 */
export class SqliteKeyValueBackend {
  public readonly dbPath: string;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.initialize();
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
    `);
  }

  public getJournalMode(): string {
    const row = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    return String(row?.journal_mode ?? 'unknown').toLowerCase();
  }

  public has(storeName: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS found FROM kv_stores WHERE store_name = ?')
      .get(storeName) as { found?: number } | undefined;
    return row?.found === 1;
  }

  public get<T>(storeName: string): T | undefined {
    const row = this.db
      .prepare('SELECT payload FROM kv_stores WHERE store_name = ?')
      .get(storeName) as { payload?: string } | undefined;
    if (!row?.payload) return undefined;
    return JSON.parse(row.payload) as T;
  }

  public set<T>(storeName: string, value: T): T {
    const payload = JSON.stringify(value);
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO kv_stores (store_name, payload, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(store_name) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at`,
      )
      .run(storeName, payload, updatedAt);
    return value;
  }

  public delete(storeName: string): boolean {
    const result = this.db.prepare('DELETE FROM kv_stores WHERE store_name = ?').run(storeName);
    return Number(result.changes) > 0;
  }

  public listKeys(): string[] {
    const rows = this.db
      .prepare('SELECT store_name FROM kv_stores ORDER BY store_name ASC')
      .all() as Array<{ store_name: string }>;
    return rows.map((r) => r.store_name);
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
   * Imports existing JSON store files into SQLite in a single transaction.
   * Does not overwrite keys that already exist unless `overwrite` is true.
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
    });
    return report;
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // ignore close errors during shutdown
    }
  }
}
