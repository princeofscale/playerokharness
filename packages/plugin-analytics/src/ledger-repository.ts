import {
  TransactionOperations,
  type ItemDeal,
  type StorageService,
  type Transaction,
} from '@pkh/core';
import {
  ANALYTICS_MAX_SEEN_DEALS,
  ANALYTICS_RETENTION_DAYS,
  ANALYTICS_STORE_KEY,
  analyticsDayKey,
  DAY_MS,
  dayKeyFor,
  feeMarker,
  IGNORED_TRANSACTION_STATUSES,
  orderMarker,
  statusKind,
  statusMarker,
  transactionMarker,
  type AnalyticsDay,
  type AnalyticsStatusKind,
  type AnalyticsStore,
} from './types.js';

export interface OrderRecord {
  id: string;
  price: number;
  date?: string | null;
  itemId?: string | null;
  itemName?: string | null;
}

function emptyDay(): AnalyticsDay {
  return { revenue: 0, orders: 0, completed: 0, cancelled: 0, fees: 0, withdrawn: 0, items: {} };
}

function ensureDay(store: AnalyticsStore, dayKey: string): AnalyticsDay {
  const existing = store.days[dayKey];
  if (existing) return existing;
  const created = emptyDay();
  store.days[dayKey] = created;
  return created;
}

function markSeen(store: AnalyticsStore, seen: Set<string>, marker: string): void {
  if (seen.has(marker)) return;
  seen.add(marker);
  store.seenDeals.push(marker);
}

function finitePrice(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function positiveAmount(value: unknown): number {
  const amount = finitePrice(value);
  return amount > 0 ? amount : 0;
}

export function dealOrderRecord(deal: ItemDeal): OrderRecord {
  const item = deal.item;
  return {
    id: deal.id,
    price: finitePrice(item?.price),
    date: deal.createdAt,
    itemId: item?.id,
    itemName: item?.name,
  };
}

/**
 * Encapsulates idempotent ledger writes and retention pruning over the `analytics` store.
 */
export class AnalyticsLedgerRepository {
  constructor(private readonly storage: StorageService) {}

  public readStore(): AnalyticsStore {
    return this.storage.get<AnalyticsStore>(ANALYTICS_STORE_KEY);
  }

  public async mutate<T>(
    now: Date,
    apply: (store: AnalyticsStore, seen: Set<string>, at: Date) => T,
  ): Promise<T> {
    return this.storage.runExclusive(ANALYTICS_STORE_KEY, () => {
      const store = this.storage.get<AnalyticsStore>(ANALYTICS_STORE_KEY);
      const seen = new Set(store.seenDeals);
      const result = apply(store, seen, now);
      store.updatedAt = now.toISOString();
      this.retain(store, now);
      this.storage.set<AnalyticsStore>(ANALYTICS_STORE_KEY, store);
      return result;
    });
  }

  public retain(store: AnalyticsStore, now: Date): void {
    const cutoffKey = analyticsDayKey(new Date(now.getTime() - ANALYTICS_RETENTION_DAYS * DAY_MS));
    for (const key of Object.keys(store.days)) {
      if (key < cutoffKey) delete store.days[key];
    }
    if (store.seenDeals.length > ANALYTICS_MAX_SEEN_DEALS) {
      store.seenDeals = store.seenDeals.slice(-ANALYTICS_MAX_SEEN_DEALS);
    }
  }

  public applyOrder(
    store: AnalyticsStore,
    seen: Set<string>,
    at: Date,
    order: OrderRecord,
  ): boolean {
    if (!order.id) return false;
    const marker = orderMarker(order.id);
    if (seen.has(marker)) return false;

    const dayKey = dayKeyFor(order.date, at);
    if (dayKey === null) return false;

    const bucket = ensureDay(store, dayKey);
    const price = finitePrice(order.price);
    bucket.orders += 1;
    bucket.revenue += price;

    if (order.itemId) {
      const current = bucket.items[order.itemId] ?? { name: '', qty: 0, revenue: 0 };
      current.qty += 1;
      current.revenue += price;
      if (order.itemName) current.name = order.itemName;
      bucket.items[order.itemId] = current;
    }

    markSeen(store, seen, marker);
    return true;
  }

  public applyStatus(
    store: AnalyticsStore,
    seen: Set<string>,
    at: Date,
    dealId: string,
    status: string | null | undefined,
    createdAt?: string | null,
  ): AnalyticsStatusKind | null {
    if (!dealId) return null;
    const kind = statusKind(status);
    if (!kind) return null;
    const marker = statusMarker(kind, dealId);
    if (seen.has(marker)) return null;

    const dayKey = dayKeyFor(createdAt, at);
    if (dayKey === null) return null;

    const bucket = ensureDay(store, dayKey);
    bucket[kind] += 1;
    markSeen(store, seen, marker);
    return kind;
  }

  public applyTransaction(
    store: AnalyticsStore,
    seen: Set<string>,
    at: Date,
    tx: Transaction,
  ): boolean {
    if (!tx?.id) return false;
    if (IGNORED_TRANSACTION_STATUSES.has(tx.status)) return false;

    const dayKey = dayKeyFor(tx.createdAt, at);
    if (dayKey === null) return false;

    const txMarker = transactionMarker(tx.id);
    const txFeeMarker = feeMarker(tx.id);

    const fee = positiveAmount(tx.fee);
    const needFee = fee > 0 && !seen.has(txFeeMarker);
    const withdrawn =
      tx.operation === TransactionOperations.WITHDRAW ? positiveAmount(tx.value) : 0;
    const needWithdrawn = withdrawn > 0 && !seen.has(txMarker);

    if (!needFee && !needWithdrawn) return false;

    const bucket = ensureDay(store, dayKey);
    if (needFee) {
      bucket.fees += fee;
      markSeen(store, seen, txFeeMarker);
    }
    if (needWithdrawn) {
      bucket.withdrawn += withdrawn;
      markSeen(store, seen, txMarker);
    }
    return true;
  }

  public applyWithdrawal(
    store: AnalyticsStore,
    seen: Set<string>,
    at: Date,
    transactionId: string,
    amount: number,
  ): boolean {
    if (!transactionId) return false;
    const marker = transactionMarker(transactionId);
    if (seen.has(marker)) return false;

    const withdrawn = positiveAmount(amount);
    if (withdrawn <= 0) return false;

    const dayKey = dayKeyFor(undefined, at);
    if (dayKey === null) return false;

    ensureDay(store, dayKey).withdrawn += withdrawn;
    markSeen(store, seen, marker);
    return true;
  }
}
