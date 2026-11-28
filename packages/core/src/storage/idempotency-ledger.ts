import type { IdempotencyStore, OperationIntent } from '../schemas/settings.js';
import type { SqliteKeyValueBackend } from './sqlite-backend.js';

const IDEMPOTENCY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const IDEMPOTENCY_MAX_ENTRIES = 5000;

/**
 * Keeps the double-delivery guards long enough to outlive any catch-up window
 * (30 days), instead of dropping the oldest *inserted* marker by count — which
 * could evict a recent deal and let a replayed NEW_DEAL deliver goods twice.
 */
export function pruneIdempotencyMarkers(map: Record<string, string>, now = Date.now()): void {
  for (const [dealId, iso] of Object.entries(map)) {
    const ts = Date.parse(iso);
    if (Number.isNaN(ts) || now - ts > IDEMPOTENCY_TTL_MS) {
      delete map[dealId];
    }
  }

  const keys = Object.keys(map);
  if (keys.length <= IDEMPOTENCY_MAX_ENTRIES) return;

  keys.sort((a, b) => (Date.parse(map[a]) || 0) - (Date.parse(map[b]) || 0));
  for (const dealId of keys.slice(0, keys.length - IDEMPOTENCY_MAX_ENTRIES)) {
    delete map[dealId];
  }
}

export interface IdempotencyStoragePort {
  getIdempotencyStore(): IdempotencyStore;
  updateIdempotencyStore(updater: (store: IdempotencyStore) => void): void;
  getSqliteBackend?: () => SqliteKeyValueBackend | null;
}

/**
 * Encapsulates deal delivery and completion idempotency markers plus Intent-First
 * fences (`SUBMITTING` -> `COMPLETED` / `FAILED`) with 30-day TTL pruning.
 */
export class IdempotencyLedger {
  constructor(private readonly port: IdempotencyStoragePort) {}

  public isDealDelivered(dealId: string): boolean {
    return Boolean(this.port.getIdempotencyStore().delivered_deals[dealId]);
  }

  public markDealDelivered(dealId: string): void {
    this.port.updateIdempotencyStore((store) => {
      store.delivered_deals[dealId] = new Date().toISOString();
      pruneIdempotencyMarkers(store.delivered_deals);
    });
  }

  public isDealCompleted(dealId: string): boolean {
    return Boolean(this.port.getIdempotencyStore().completed_deals[dealId]);
  }

  public markDealCompleted(dealId: string): void {
    this.port.updateIdempotencyStore((store) => {
      store.completed_deals[dealId] = new Date().toISOString();
      pruneIdempotencyMarkers(store.completed_deals);
    });
  }

  public getIntent(opType: string, externalId: string): OperationIntent | null {
    const sqlite = this.port.getSqliteBackend?.();
    if (sqlite) {
      const row = sqlite.getOperationIntent(opType, externalId);
      return row
        ? {
            status: row.status,
            leaseEpoch: row.lease_epoch,
            detail: row.detail,
            updatedAtMs: row.updated_at_ms,
          }
        : null;
    }
    const key = `${opType}:${externalId}`;
    return this.port.getIdempotencyStore().intents?.[key] ?? null;
  }

  public claimIntent(
    opType: string,
    externalId: string,
    leaseEpoch: number,
    detail = '',
    nowMs = Date.now(),
  ): 'claimed' | 'already_completed' | 'in_flight' {
    const sqlite = this.port.getSqliteBackend?.();
    if (sqlite) {
      return sqlite.claimOperationIntent(opType, externalId, leaseEpoch, detail, nowMs);
    }
    let outcome: 'claimed' | 'already_completed' | 'in_flight' = 'claimed';
    const key = `${opType}:${externalId}`;
    this.port.updateIdempotencyStore((store) => {
      const intents = (store.intents ??= {});
      const existing = intents[key];
      if (existing?.status === 'COMPLETED') {
        outcome = 'already_completed';
        return;
      }
      if (existing?.status === 'SUBMITTING' && existing.leaseEpoch === leaseEpoch) {
        outcome = 'in_flight';
        return;
      }
      intents[key] = { status: 'SUBMITTING', leaseEpoch, detail, updatedAtMs: nowMs };
      outcome = 'claimed';
    });
    return outcome;
  }

  public completeIntent(
    opType: string,
    externalId: string,
    leaseEpoch: number,
    detail = '',
    nowMs = Date.now(),
  ): boolean {
    const sqlite = this.port.getSqliteBackend?.();
    if (sqlite) {
      return sqlite.completeOperationIntent(opType, externalId, leaseEpoch, detail, nowMs);
    }
    let updated = false;
    const key = `${opType}:${externalId}`;
    this.port.updateIdempotencyStore((store) => {
      const intents = (store.intents ??= {});
      const existing = intents[key];
      if (!existing || existing.leaseEpoch !== leaseEpoch) return;
      intents[key] = { status: 'COMPLETED', leaseEpoch, detail, updatedAtMs: nowMs };
      updated = true;
    });
    return updated;
  }

  public failIntent(
    opType: string,
    externalId: string,
    leaseEpoch: number,
    detail = '',
    nowMs = Date.now(),
  ): boolean {
    const sqlite = this.port.getSqliteBackend?.();
    if (sqlite) {
      return sqlite.failOperationIntent(opType, externalId, leaseEpoch, detail, nowMs);
    }
    let updated = false;
    const key = `${opType}:${externalId}`;
    this.port.updateIdempotencyStore((store) => {
      const intents = (store.intents ??= {});
      const existing = intents[key];
      if (!existing || existing.leaseEpoch !== leaseEpoch) return;
      intents[key] = { status: 'FAILED', leaseEpoch, detail, updatedAtMs: nowMs };
      updated = true;
    });
    return updated;
  }
}
