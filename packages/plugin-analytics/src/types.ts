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

export const AnalyticsStoreSchema = z.object({
  days: z.record(z.string(), AnalyticsDaySchema).default({}),
  seenDeals: z.array(z.string()).default([]),
  updatedAt: z.string().default(''),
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

export function analyticsDayKey(date: Date): string {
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
