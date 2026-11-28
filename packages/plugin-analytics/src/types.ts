import { ItemDealStatuses, TransactionStatuses, z } from '@pkh/core';

export const ANALYTICS_STORE_KEY = 'analytics';
export const ANALYTICS_RETENTION_DAYS = 400;
export const ANALYTICS_MAX_SEEN_DEALS = 5000;
export const DAY_MS = 86_400_000;

export const AnalyticsItemSchema = z.object({
  name: z.string().default(''),
  qty: z.number().int().nonnegative().default(0),
  revenue: z.number().default(0),
});

export const AnalyticsDaySchema = z.object({
  revenue: z.number().default(0),
  orders: z.number().int().nonnegative().default(0),
  completed: z.number().int().nonnegative().default(0),
  cancelled: z.number().int().nonnegative().default(0),
  fees: z.number().nonnegative().default(0),
  withdrawn: z.number().nonnegative().default(0),
  items: z.record(z.string(), AnalyticsItemSchema).default({}),
});

export const LedgerEntryTypeSchema = z.enum([
  'ORDER_CONFIRMED',
  'ORDER_REFUNDED',
  'LOT_BOOST_FEE',
  'WITHDRAW_FEE',
]);
export type LedgerEntryType = z.infer<typeof LedgerEntryTypeSchema>;

export const AnalyticsLedgerEntrySchema = z.object({
  idempotencyKey: z.string(),
  orderId: z.string().nullable().default(null),
  entryType: LedgerEntryTypeSchema,
  grossMinor: z.number().int().default(0),
  platformFeeMinor: z.number().int().default(0),
  boostCostMinor: z.number().int().default(0),
  withdrawFeeMinor: z.number().int().default(0),
  cogsMinor: z.number().int().default(0),
  netMinor: z.number().int().default(0),
  itemId: z.string().nullable().default(null),
  itemName: z.string().nullable().default(null),
  createdAtMs: z.number().int().nonnegative(),
  dayKey: z.string(),
});
export type AnalyticsLedgerEntry = z.infer<typeof AnalyticsLedgerEntrySchema>;

export const AnalyticsMonthlyRollupSchema = z.object({
  monthKey: z.string(),
  grossMinor: z.number().int().default(0),
  platformFeeMinor: z.number().int().default(0),
  boostCostMinor: z.number().int().default(0),
  withdrawFeeMinor: z.number().int().default(0),
  cogsMinor: z.number().int().default(0),
  netMinor: z.number().int().default(0),
  orders: z.number().int().nonnegative().default(0),
  refunds: z.number().int().nonnegative().default(0),
});
export type AnalyticsMonthlyRollup = z.infer<typeof AnalyticsMonthlyRollupSchema>;

export const AnalyticsStoreSchema = z.object({
  days: z.record(z.string(), AnalyticsDaySchema).default({}),
  seenDeals: z.array(z.string()).default([]),
  updatedAt: z.string().default(''),
  ledgerEntries: z.array(AnalyticsLedgerEntrySchema).optional(),
  monthlyRollups: z.record(z.string(), AnalyticsMonthlyRollupSchema).optional(),
  reconciliationDriftTotal: z.number().int().nonnegative().optional(),
});

export type AnalyticsItem = z.infer<typeof AnalyticsItemSchema>;
export type AnalyticsDay = z.infer<typeof AnalyticsDaySchema>;
export type AnalyticsStore = z.infer<typeof AnalyticsStoreSchema>;

export type AnalyticsPeriod = 'day' | 'week' | 'month' | 'all';
export type AnalyticsStatusKind = 'completed' | 'cancelled';

export interface AnalyticsStatsOptions {
  period: AnalyticsPeriod;
  now?: Date;
}

export interface AnalyticsSummary {
  gross: number;
  fees: number;
  withdrawn: number;
  net: number;
  revenue: number;
  orders: number;
  completed: number;
  cancelled: number;
  avgOrder: number;
}

export interface AnalyticsTopItem {
  id: string;
  name: string;
  qty: number;
  revenue: number;
}

export interface AnalyticsSeriesPoint {
  date: string;
  revenue: number;
  orders: number;
  net: number;
}

export interface AnalyticsBackfillResult {
  added: number;
}

export interface AnalyticsConfig {
  enableBackfill?: boolean;
  /** Optional IANA timezone for calendar day buckets (e.g. 'Europe/Moscow'); defaults to UTC. */
  timeZone?: string;
}

export interface AnalyticsFinancialReport {
  period: AnalyticsPeriod;
  realizedGrossMinor: number;
  platformFeeMinor: number;
  boostCostMinor: number;
  withdrawFeeMinor: number;
  cogsMinor: number;
  refundsMinor: number;
  realizedNetMinor: number;
  marginPct: number | null;
  effectiveTakeRatePct: number | null;
  confirmedOrders: number;
  refundedOrders: number;
  completionRatePct: number | null;
  refundRatePct: number | null;
  pendingCount: number;
  pendingGrossMinor: number;
  pendingEstNetMinor: number;
  reconciliationDriftTotal: number;
  monthlyRollups: AnalyticsMonthlyRollup[];
}

export interface AnalyticsReconciliationResult {
  reconciled: number;
  driftCount: number;
  pendingCount: number;
  pendingGrossMinor: number;
  pendingEstNetMinor: number;
}

export function toMinorUnits(amount: number): number {
  return Number.isFinite(amount) ? Math.round(amount * 100) : 0;
}

export function fromMinorUnits(minor: number): number {
  return Math.trunc(minor) / 100;
}

export const ANALYTICS_PERIOD_SPAN_DAYS: Record<Exclude<AnalyticsPeriod, 'all'>, number> = {
  day: 1,
  week: 7,
  month: 30,
};

const COMPLETED_STATUSES: ReadonlySet<string> = new Set<string>([
  ItemDealStatuses.SENT,
  ItemDealStatuses.CONFIRMED,
  ItemDealStatuses.CONFIRMED_AUTOMATICALLY,
  'COMPLETED',
]);

const CANCELLED_STATUSES: ReadonlySet<string> = new Set<string>([
  ItemDealStatuses.ROLLED_BACK,
  'CANCELLED',
]);

export const IGNORED_TRANSACTION_STATUSES: ReadonlySet<string> = new Set<string>([
  TransactionStatuses.ROLLED_BACK,
  TransactionStatuses.FAILED,
]);

const pad2 = (value: number): string => String(value).padStart(2, '0');

export function analyticsDayKey(date: Date, timeZone?: string): string {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(date);
      const year = parts.find((p) => p.type === 'year')?.value;
      const month = parts.find((p) => p.type === 'month')?.value;
      const day = parts.find((p) => p.type === 'day')?.value;
      if (year && month && day) return `${year}-${month}-${day}`;
    } catch {
      // invalid timezone falls back to UTC
    }
  }
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

export function analyticsWindowKeys(period: AnalyticsPeriod, now: Date): string[] | null {
  if (period === 'all') return null;
  const span = ANALYTICS_PERIOD_SPAN_DAYS[period];
  const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const keys: string[] = [];
  for (let offset = span - 1; offset >= 0; offset -= 1) {
    keys.push(analyticsDayKey(new Date(todayStart - offset * DAY_MS)));
  }
  return keys;
}

export function orderMarker(dealId: string): string {
  return `order:${dealId}`;
}

export function statusMarker(kind: AnalyticsStatusKind, dealId: string): string {
  return `${kind}:${dealId}`;
}

export function transactionMarker(transactionId: string): string {
  return `transaction:${transactionId}`;
}

export function feeMarker(transactionId: string): string {
  return `fee:${transactionId}`;
}

export function statusKind(status: string | null | undefined): AnalyticsStatusKind | null {
  if (!status) return null;
  if (COMPLETED_STATUSES.has(status)) return 'completed';
  if (CANCELLED_STATUSES.has(status)) return 'cancelled';
  return null;
}

export function dayKeyFor(createdAt: string | null | undefined, now: Date): string | null {
  const fallback = analyticsDayKey(now);
  if (!createdAt) return fallback;
  const parsed = new Date(createdAt);
  if (Number.isNaN(parsed.getTime())) return fallback;
  const key = analyticsDayKey(parsed);
  const cutoffKey = analyticsDayKey(new Date(now.getTime() - ANALYTICS_RETENTION_DAYS * DAY_MS));
  return key < cutoffKey ? null : key;
}
