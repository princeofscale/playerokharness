/**
 * Two-mode inventory runway and Reorder Point (ROP) forecaster for digital keys:
 * - Filters out stockout-censored days (days with zero available stock or paused rule).
 * - Uses EWMA + combined demand/lead-time Safety Stock for smooth demand (>= 50% active sale days).
 * - Uses Syntetos-Boylan Approximation (SBA) / Teunter-Syntetos-Babai (TSB) + Poisson quantile
 *   Safety Stock for intermittent/bursty demand (< 50% active sale days, >= 3 sales).
 * - Falls back to min/max heuristic when < 3 sales are present in the history window.
 */

export type ForecastMethod = 'ewma' | 'sba' | 'tsb' | 'min_max';

export interface StockForecastInput {
  itemId: string;
  itemName: string;
  onHand: number;
  reservedInFlight: number;
  quarantined: number;
  /** Daily sales counts ordered oldest -> newest over the active window. */
  dailySales: number[];
  /** Optional flags aligned with `dailySales`: true if the lot was active & in-stock that day. */
  activeDaysMask?: boolean[];
  /** Mean supplier lead time in days (defaults to 1 day for digital keys). */
  leadTimeDays?: number;
  /** Supplier lead time standard deviation in days (defaults to 0). */
  leadTimeStdDays?: number;
  /** Desired service level (0.95 -> Z=1.65, 0.98 -> Z=2.05). */
  serviceLevel?: 0.95 | 0.98;
  /** Prefer TSB decay over SBA when intermittent demand is aging out. */
  preferTsb?: boolean;
  /** Min threshold fallback when history has < 3 sales. */
  minFallbackThreshold?: number;
}

export interface StockForecastResult {
  itemId: string;
  itemName: string;
  availableKeys: number;
  method: ForecastMethod;
  activeDaysCount: number;
  totalSalesCount: number;
  dailyDemandRate: number;
  safetyStock: number;
  reorderPoint: number;
  runwayDays: number | null;
  needsReorder: boolean;
}

function zScoreForServiceLevel(level: 0.95 | 0.98): number {
  return level === 0.98 ? 2.05 : 1.65;
}

/** Poisson quantile Q(p; lambda) by exact cumulative PMF summation (safe for low-rate discrete keys). */
export function poissonQuantile(lambda: number, p: number): number {
  if (!Number.isFinite(lambda) || lambda <= 0) return 0;
  const clampedP = Math.min(0.9999, Math.max(0.0001, p));
  // For large lambda, normal approximation is accurate and avoids underflow of exp(-lambda).
  if (lambda > 50) {
    const z = p >= 0.98 ? 2.05 : 1.65;
    return Math.max(0, Math.ceil(lambda + z * Math.sqrt(lambda)));
  }
  let term = Math.exp(-lambda);
  let cdf = term;
  let k = 0;
  while (cdf < clampedP && k < 500) {
    k += 1;
    term *= lambda / k;
    cdf += term;
  }
  return k;
}

export function forecastStock(input: StockForecastInput): StockForecastResult {
  const availableKeys = Math.max(
    0,
    Math.floor(input.onHand) - Math.floor(input.reservedInFlight) - Math.floor(input.quarantined),
  );
  const leadTime = Math.max(0.25, input.leadTimeDays ?? 1);
  const leadStd = Math.max(0, input.leadTimeStdDays ?? 0);
  const serviceLevel = input.serviceLevel ?? 0.95;

  const activeSales: number[] = [];
  for (let i = 0; i < input.dailySales.length; i += 1) {
    const active = input.activeDaysMask ? Boolean(input.activeDaysMask[i]) : true;
    if (!active) continue;
    const v = input.dailySales[i] ?? 0;
    activeSales.push(Number.isFinite(v) && v > 0 ? v : 0);
  }

  const activeDaysCount = activeSales.length;
  const nonZeroDays = activeSales.filter((v) => v > 0);
  const totalSalesCount = activeSales.reduce((acc, v) => acc + v, 0);

  if (totalSalesCount < 3 || activeDaysCount === 0) {
    const minThreshold = Math.max(1, Math.floor(input.minFallbackThreshold ?? 2));
    return {
      itemId: input.itemId,
      itemName: input.itemName,
      availableKeys,
      method: 'min_max',
      activeDaysCount,
      totalSalesCount,
      dailyDemandRate: 0,
      safetyStock: minThreshold,
      reorderPoint: minThreshold,
      runwayDays: null,
      needsReorder: availableKeys <= minThreshold,
    };
  }

  const nonZeroRatio = nonZeroDays.length / activeDaysCount;
  const alpha = 0.25;

  if (nonZeroRatio >= 0.5) {
    // Smooth demand -> EWMA + combined demand/lead-time Safety Stock
    let ewma = activeSales[0] ?? 0;
    for (let i = 1; i < activeSales.length; i += 1) {
      ewma = alpha * activeSales[i] + (1 - alpha) * ewma;
    }
    const mean = totalSalesCount / activeDaysCount;
    const variance =
      activeSales.reduce((sum, x) => sum + (x - mean) ** 2, 0) / Math.max(1, activeDaysCount - 1);
    const sigmaD = Math.sqrt(variance);
    const z = zScoreForServiceLevel(serviceLevel);
    const safetyStock = Math.ceil(z * Math.sqrt(leadTime * sigmaD ** 2 + ewma ** 2 * leadStd ** 2));
    const rate = Math.max(0, Math.round(ewma * 1000) / 1000);
    const reorderPoint = Math.ceil(rate * leadTime + safetyStock);
    const runwayDays = rate > 0 ? Math.round((availableKeys / rate) * 10) / 10 : null;
    return {
      itemId: input.itemId,
      itemName: input.itemName,
      availableKeys,
      method: 'ewma',
      activeDaysCount,
      totalSalesCount,
      dailyDemandRate: rate,
      safetyStock,
      reorderPoint,
      runwayDays,
      needsReorder: availableKeys <= reorderPoint,
    };
  }

  // Intermittent / bursty demand -> SBA or TSB + Poisson quantile Safety Stock
  let demandRate: number;
  const method: ForecastMethod = input.preferTsb ? 'tsb' : 'sba';
  if (method === 'tsb') {
    let prob = nonZeroRatio;
    let size = nonZeroDays[0] ?? 1;
    const beta = 0.15;
    for (const d of activeSales) {
      if (d > 0) {
        prob = beta * 1 + (1 - beta) * prob;
        size = alpha * d + (1 - alpha) * size;
      } else {
        prob = (1 - beta) * prob;
      }
    }
    demandRate = Math.max(0, prob * size);
  } else {
    let zHat = nonZeroDays[0] ?? 1;
    let pHat = activeDaysCount / Math.max(1, nonZeroDays.length);
    let interval = 1;
    for (const d of activeSales) {
      if (d > 0) {
        zHat = alpha * d + (1 - alpha) * zHat;
        pHat = alpha * interval + (1 - alpha) * pHat;
        interval = 1;
      } else {
        interval += 1;
      }
    }
    demandRate = Math.max(0, (1 - alpha / 2) * (zHat / Math.max(1, pHat)));
  }

  const rate = Math.round(demandRate * 1000) / 1000;
  const expectedLeadDemand = rate * leadTime;
  const ropPoisson = poissonQuantile(expectedLeadDemand, serviceLevel);
  const safetyStock = Math.max(0, ropPoisson - Math.floor(expectedLeadDemand));
  const reorderPoint = Math.max(1, ropPoisson);
  const runwayDays = rate > 0 ? Math.round((availableKeys / rate) * 10) / 10 : null;

  return {
    itemId: input.itemId,
    itemName: input.itemName,
    availableKeys,
    method,
    activeDaysCount,
    totalSalesCount,
    dailyDemandRate: rate,
    safetyStock,
    reorderPoint,
    runwayDays,
    needsReorder: availableKeys <= reorderPoint,
  };
}
