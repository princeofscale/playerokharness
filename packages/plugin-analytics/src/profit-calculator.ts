import {
  analyticsDayKey,
  analyticsWindowKeys,
  DAY_MS,
  type AnalyticsDay,
  type AnalyticsPeriod,
  type AnalyticsSeriesPoint,
  type AnalyticsStatsOptions,
  type AnalyticsStore,
  type AnalyticsSummary,
  type AnalyticsTopItem,
} from './types.js';

/**
 * Pure aggregation engine computing period summaries (`net = gross - fees`),
 * top-selling items, and zero-filled daily time series from an `AnalyticsStore`.
 */
export class ProfitCalculator {
  public selectBuckets(store: AnalyticsStore, period: AnalyticsPeriod, now: Date): AnalyticsDay[] {
    const keys = analyticsWindowKeys(period, now);
    if (keys === null) {
      return Object.keys(store.days)
        .sort()
        .map((key) => store.days[key])
        .filter((bucket): bucket is AnalyticsDay => Boolean(bucket));
    }
    const buckets: AnalyticsDay[] = [];
    for (const key of keys) {
      const bucket = store.days[key];
      if (bucket) buckets.push(bucket);
    }
    return buckets;
  }

  public getSummary(store: AnalyticsStore, options: AnalyticsStatsOptions): AnalyticsSummary {
    const now = options.now ?? new Date();
    let gross = 0;
    let fees = 0;
    let withdrawn = 0;
    let orders = 0;
    let completed = 0;
    let cancelled = 0;

    for (const bucket of this.selectBuckets(store, options.period, now)) {
      gross += bucket.revenue;
      fees += bucket.fees;
      withdrawn += bucket.withdrawn;
      orders += bucket.orders;
      completed += bucket.completed;
      cancelled += bucket.cancelled;
    }

    return {
      gross,
      fees,
      withdrawn,
      net: gross - fees,
      revenue: gross,
      orders,
      completed,
      cancelled,
      avgOrder: orders > 0 ? gross / orders : 0,
    };
  }

  public getTopItems(
    store: AnalyticsStore,
    limit = 5,
    period: AnalyticsPeriod = 'all',
    now: Date = new Date(),
  ): AnalyticsTopItem[] {
    const totals = new Map<string, AnalyticsTopItem>();
    for (const bucket of this.selectBuckets(store, period, now)) {
      for (const [id, item] of Object.entries(bucket.items)) {
        const current = totals.get(id) ?? { id, name: item.name, qty: 0, revenue: 0 };
        current.qty += item.qty;
        current.revenue += item.revenue;
        if (item.name) current.name = item.name;
        totals.set(id, current);
      }
    }

    const sorted = [...totals.values()].sort(
      (a, b) => b.revenue - a.revenue || b.qty - a.qty || a.id.localeCompare(b.id),
    );
    return limit > 0 ? sorted.slice(0, limit) : [];
  }

  public getDailySeries(
    store: AnalyticsStore,
    days = 30,
    now: Date = new Date(),
  ): AnalyticsSeriesPoint[] {
    const span = Math.max(1, Math.floor(days));
    const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const series: AnalyticsSeriesPoint[] = [];
    for (let offset = span - 1; offset >= 0; offset -= 1) {
      const date = analyticsDayKey(new Date(todayStart - offset * DAY_MS));
      const bucket = store.days[date];
      const gross = bucket?.revenue ?? 0;
      const fees = bucket?.fees ?? 0;
      series.push({ date, revenue: gross, orders: bucket?.orders ?? 0, net: gross - fees });
    }
    return series;
  }
}
