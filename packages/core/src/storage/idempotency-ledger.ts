import type { IdempotencyStore } from '../schemas/settings.js';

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
}

/**
 * Encapsulates deal delivery and completion idempotency markers with 30-day TTL pruning.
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
}
