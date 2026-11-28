import {
  TransactionOperations,
  type CachedOrders,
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
  toMinorUnits,
  transactionMarker,
  type AnalyticsDay,
  type AnalyticsLedgerEntry,
  type AnalyticsMonthlyRollup,
  type AnalyticsReconciliationResult,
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
    const rollups = (store.monthlyRollups ??= {});
    for (const key of Object.keys(store.days)) {
      if (key < cutoffKey) {
        const day = store.days[key];
        if (day) {
          const monthKey = key.slice(0, 7);
          const existing: AnalyticsMonthlyRollup = rollups[monthKey] ?? {
            monthKey,
            grossMinor: 0,
            platformFeeMinor: 0,
            boostCostMinor: 0,
            withdrawFeeMinor: 0,
            cogsMinor: 0,
            netMinor: 0,
            orders: 0,
            refunds: 0,
          };
          const grossMinor = toMinorUnits(day.revenue);
          const feeMinor = toMinorUnits(day.fees);
          existing.grossMinor += grossMinor;
          existing.platformFeeMinor += feeMinor;
          existing.netMinor += grossMinor - feeMinor;
          existing.orders += day.orders;
          existing.refunds += day.cancelled;
          rollups[monthKey] = existing;
        }
        delete store.days[key];
      }
    }
    if (store.seenDeals.length > ANALYTICS_MAX_SEEN_DEALS) {
      store.seenDeals = store.seenDeals.slice(-ANALYTICS_MAX_SEEN_DEALS);
    }
    const sqlite = this.storage.getSqliteBackend();
    if (sqlite) {
      try {
        sqlite.rollupAnalyticsBefore(now.getTime() - ANALYTICS_RETENTION_DAYS * DAY_MS);
      } catch {
        // non-fatal if SQLite table rollup unavailable
      }
    }
  }

  public appendLedgerEntry(store: AnalyticsStore, entry: AnalyticsLedgerEntry): boolean {
    const list = (store.ledgerEntries ??= []);
    if (list.some((e) => e.idempotencyKey === entry.idempotencyKey)) return false;
    list.push(entry);
    if (list.length > ANALYTICS_MAX_SEEN_DEALS) {
      store.ledgerEntries = list.slice(-ANALYTICS_MAX_SEEN_DEALS);
    }
    const sqlite = this.storage.getSqliteBackend();
    if (sqlite) {
      try {
        sqlite.appendAnalyticsLedger({
          idempotency_key: entry.idempotencyKey,
          order_id: entry.orderId,
          entry_type: entry.entryType,
          gross_minor: entry.grossMinor,
          platform_fee_minor: entry.platformFeeMinor,
          boost_cost_minor: entry.boostCostMinor,
          withdraw_fee_minor: entry.withdrawFeeMinor,
          cogs_minor: entry.cogsMinor,
          net_minor: entry.netMinor,
          item_id: entry.itemId,
          item_name: entry.itemName,
          created_at_ms: entry.createdAtMs,
          day_key: entry.dayKey,
        });
      } catch {
        // mirror best-effort
      }
    }
    return true;
  }

  public listLedgerEntries(store: AnalyticsStore): AnalyticsLedgerEntry[] {
    const sqlite = this.storage.getSqliteBackend();
    if (sqlite) {
      const rows = sqlite.listAnalyticsLedger();
      if (rows.length > 0) {
        return rows.map((r) => ({
          idempotencyKey: r.idempotency_key,
          orderId: r.order_id,
          entryType: r.entry_type as AnalyticsLedgerEntry['entryType'],
          grossMinor: r.gross_minor,
          platformFeeMinor: r.platform_fee_minor,
          boostCostMinor: r.boost_cost_minor,
          withdrawFeeMinor: r.withdraw_fee_minor,
          cogsMinor: r.cogs_minor,
          netMinor: r.net_minor,
          itemId: r.item_id,
          itemName: r.item_name,
          createdAtMs: r.created_at_ms,
          dayKey: r.day_key,
        }));
      }
    }
    return store.ledgerEntries ?? [];
  }

  public listMonthlyRollups(store: AnalyticsStore): AnalyticsMonthlyRollup[] {
    const sqlite = this.storage.getSqliteBackend();
    if (sqlite) {
      const rows = sqlite.listMonthlyRollups();
      if (rows.length > 0) {
        return rows.map((r) => ({
          monthKey: r.month_key,
          grossMinor: r.gross_minor,
          platformFeeMinor: r.platform_fee_minor,
          boostCostMinor: r.boost_cost_minor,
          withdrawFeeMinor: r.withdraw_fee_minor,
          cogsMinor: r.cogs_minor,
          netMinor: r.net_minor,
          orders: r.orders,
          refunds: r.refunds,
        }));
      }
    }
    return Object.values(store.monthlyRollups ?? {}).sort((a, b) =>
      a.monthKey.localeCompare(b.monthKey),
    );
  }

  public reconcileOrders(
    store: AnalyticsStore,
    orders: CachedOrders,
    now: Date,
  ): AnalyticsReconciliationResult {
    let reconciled = 0;
    let driftCount = 0;
    let pendingCount = 0;
    let pendingGrossMinor = 0;
    const existingEntries = this.listLedgerEntries(store);
    const confirmedMap = new Map<string, number>();
    const refundedSet = new Set<string>();
    for (const e of existingEntries) {
      if (e.orderId && e.entryType === 'ORDER_CONFIRMED') {
        confirmedMap.set(e.orderId, e.grossMinor);
      }
      if (e.orderId && e.entryType === 'ORDER_REFUNDED') {
        refundedSet.add(e.orderId);
      }
    }

    for (const order of Object.values(orders)) {
      if (!order?.id) continue;
      const kind = statusKind(order.status);
      const grossMinor = toMinorUnits(finitePrice(order.price));
      const dayKey = dayKeyFor(order.date, now) ?? analyticsDayKey(now);
      const parsedMs = order.date ? Date.parse(order.date) : now.getTime();
      const createdAtMs = Number.isFinite(parsedMs) ? parsedMs : now.getTime();

      if (kind === 'completed') {
        const recordedGross = confirmedMap.get(order.id);
        if (recordedGross === undefined) {
          if (
            this.appendLedgerEntry(store, {
              idempotencyKey: `${order.id}:ORDER_CONFIRMED:1`,
              orderId: order.id,
              entryType: 'ORDER_CONFIRMED',
              grossMinor,
              platformFeeMinor: 0,
              boostCostMinor: 0,
              withdrawFeeMinor: 0,
              cogsMinor: 0,
              netMinor: grossMinor,
              itemId: order.item_id ?? null,
              itemName: order.item_name ?? null,
              createdAtMs,
              dayKey,
            })
          ) {
            reconciled += 1;
            confirmedMap.set(order.id, grossMinor);
          }
        } else if (recordedGross !== grossMinor) {
          driftCount += 1;
        }
      } else if (kind === 'cancelled') {
        if (!refundedSet.has(order.id)) {
          if (
            this.appendLedgerEntry(store, {
              idempotencyKey: `${order.id}:ORDER_REFUNDED:1`,
              orderId: order.id,
              entryType: 'ORDER_REFUNDED',
              grossMinor: -grossMinor,
              platformFeeMinor: 0,
              boostCostMinor: 0,
              withdrawFeeMinor: 0,
              cogsMinor: 0,
              netMinor: -grossMinor,
              itemId: order.item_id ?? null,
              itemName: order.item_name ?? null,
              createdAtMs: now.getTime(),
              dayKey: analyticsDayKey(now),
            })
          ) {
            reconciled += 1;
            refundedSet.add(order.id);
          }
        }
      } else {
        pendingCount += 1;
        pendingGrossMinor += grossMinor;
      }
    }

    if (driftCount > 0) {
      store.reconciliationDriftTotal = (store.reconciliationDriftTotal ?? 0) + driftCount;
    }

    return {
      reconciled,
      driftCount,
      pendingCount,
      pendingGrossMinor,
      pendingEstNetMinor: pendingGrossMinor,
    };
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
    if (kind === 'cancelled') {
      const existing = this.listLedgerEntries(store).find(
        (e) => e.orderId === dealId && e.entryType === 'ORDER_CONFIRMED',
      );
      if (existing) {
        this.appendLedgerEntry(store, {
          idempotencyKey: `${dealId}:ORDER_REFUNDED:1`,
          orderId: dealId,
          entryType: 'ORDER_REFUNDED',
          grossMinor: -existing.grossMinor,
          platformFeeMinor: -existing.platformFeeMinor,
          boostCostMinor: 0,
          withdrawFeeMinor: 0,
          cogsMinor: 0,
          netMinor: -(existing.grossMinor - existing.platformFeeMinor),
          itemId: existing.itemId,
          itemName: existing.itemName,
          createdAtMs: at.getTime(),
          dayKey: analyticsDayKey(at),
        });
      }
    }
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
