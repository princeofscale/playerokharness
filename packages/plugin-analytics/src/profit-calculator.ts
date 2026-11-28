import {
  analyticsDayKey,
  analyticsWindowKeys,
  DAY_MS,
  fromMinorUnits,
  toMinorUnits,
  type AnalyticsDay,
  type AnalyticsFinancialReport,
  type AnalyticsLedgerEntry,
  type AnalyticsMonthlyRollup,
  type AnalyticsPeriod,
  type AnalyticsReconciliationResult,
  type AnalyticsSeriesPoint,
  type AnalyticsStatsOptions,
  type AnalyticsStore,
  type AnalyticsSummary,
  type AnalyticsTopItem,
} from './types.js';

/**
 * Pure aggregation engine computing period summaries (`net = gross - fees`) in exact
 * integer minor units (kopecks), top-selling items, daily series, and financial reports.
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
    let grossMinor = 0;
    let feesMinor = 0;
    let withdrawnMinor = 0;
    let orders = 0;
    let completed = 0;
    let cancelled = 0;

    for (const bucket of this.selectBuckets(store, options.period, now)) {
      grossMinor += toMinorUnits(bucket.revenue);
      feesMinor += toMinorUnits(bucket.fees);
      withdrawnMinor += toMinorUnits(bucket.withdrawn);
      orders += bucket.orders;
      completed += bucket.completed;
      cancelled += bucket.cancelled;
    }

    const gross = fromMinorUnits(grossMinor);
    const fees = fromMinorUnits(feesMinor);
    const withdrawn = fromMinorUnits(withdrawnMinor);
    const net = fromMinorUnits(grossMinor - feesMinor);

    return {
      gross,
      fees,
      withdrawn,
      net,
      revenue: gross,
      orders,
      completed,
      cancelled,
      avgOrder: orders > 0 ? gross / orders : 0,
    };
  }

  public getFinancialReport(
    store: AnalyticsStore,
    entries: AnalyticsLedgerEntry[],
    rollups: AnalyticsMonthlyRollup[],
    pending: Pick<AnalyticsReconciliationResult, 'pendingCount' | 'pendingGrossMinor' | 'pendingEstNetMinor'>,
    options: AnalyticsStatsOptions,
  ): AnalyticsFinancialReport {
    const now = options.now ?? new Date();
    const keys = analyticsWindowKeys(options.period, now);
    const keySet = keys ? new Set(keys) : null;

    let realizedGrossMinor = 0;
    let platformFeeMinor = 0;
    let boostCostMinor = 0;
    let withdrawFeeMinor = 0;
    let cogsMinor = 0;
    let refundsMinor = 0;
    let realizedNetMinor = 0;
    let confirmedOrders = 0;
    let refundedOrders = 0;

    for (const e of entries) {
      if (keySet && !keySet.has(e.dayKey)) continue;
      if (e.entryType === 'ORDER_CONFIRMED') {
        confirmedOrders += 1;
        realizedGrossMinor += e.grossMinor;
      } else if (e.entryType === 'ORDER_REFUNDED') {
        refundedOrders += 1;
        refundsMinor += Math.abs(e.grossMinor);
      }
      platformFeeMinor += e.platformFeeMinor;
      boostCostMinor += e.boostCostMinor;
      withdrawFeeMinor += e.withdrawFeeMinor;
      cogsMinor += e.cogsMinor;
      realizedNetMinor += e.netMinor;
    }

    // Fall back to daily buckets if no terminal ledger entries exist yet
    if (entries.length === 0) {
      const summary = this.getSummary(store, options);
      realizedGrossMinor = toMinorUnits(summary.gross);
      platformFeeMinor = toMinorUnits(summary.fees);
      realizedNetMinor = toMinorUnits(summary.net);
      confirmedOrders = summary.completed;
      refundedOrders = summary.cancelled;
    }

    const totalFeesMinor = platformFeeMinor + boostCostMinor + withdrawFeeMinor;
    const marginPct =
      realizedGrossMinor > 0 ? Math.round((realizedNetMinor / realizedGrossMinor) * 1000) / 10 : null;
    const effectiveTakeRatePct =
      realizedGrossMinor > 0 ? Math.round((totalFeesMinor / realizedGrossMinor) * 1000) / 10 : null;
    const denom = confirmedOrders + refundedOrders;
    const completionRatePct = denom > 0 ? Math.round((confirmedOrders / denom) * 1000) / 10 : null;
    const refundRatePct = denom > 0 ? Math.round((refundedOrders / denom) * 1000) / 10 : null;

    return {
      period: options.period,
      realizedGrossMinor,
      platformFeeMinor,
      boostCostMinor,
      withdrawFeeMinor,
      cogsMinor,
      refundsMinor,
      realizedNetMinor,
      marginPct,
      effectiveTakeRatePct,
      confirmedOrders,
      refundedOrders,
      completionRatePct,
      refundRatePct,
      pendingCount: pending.pendingCount,
      pendingGrossMinor: pending.pendingGrossMinor,
      pendingEstNetMinor: pending.pendingEstNetMinor,
      reconciliationDriftTotal: store.reconciliationDriftTotal ?? 0,
      monthlyRollups: rollups,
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
