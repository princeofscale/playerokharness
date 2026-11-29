import crypto from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Logger } from 'cordis';
import {
  type AccountInfo,
  type CachedOrder,
  type Context,
  type WebExtensionPageView,
  VERSION,
} from '@pkh/core';
import type { PlayerokService } from '@pkh/adapter';
import {
  type AnalyticsFinancialBreakdown,
  type AnalyticsStockForecastView,
  type AnalyticsView,
  computeAnalytics,
} from './analytics.js';
import {
  type AuditSourceLike,
  type AuditView,
  emptyAuditView,
  normalizeAuditAction,
  normalizeAuditLimit,
  readAudit,
} from './audit.js';
import { type MetricsView, type RetryQueueMetricsView } from './metrics.js';
import type { WebNavItemView } from './ui-theme.js';
import type {
  AccountView,
  BootErrorView,
  DealView,
  LogOrder,
  OverviewView,
  PluginWidgetView,
  QueueStatsView,
  QueueTaskView,
} from './render.js';

const MAX_QUEUE_ROWS = 100;
const MAX_LOG_LINES = 200;
const ACCOUNT_CACHE_MS = 5_000;
export const EVENT_LOOP_LAG_RESOLUTION_MS = 20;

interface QueueTaskLike {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError?: string;
  nextRunAt: string;
  createdAt?: string;
  dedupeKey?: string;
  payload?: Record<string, unknown>;
}

interface RetryQueueLike {
  getStats(detailed?: boolean): QueueStatsView & { processing?: number; paused?: number; queuePaused?: boolean };
  isQueuePaused?(): boolean;
  list(status?: 'pending' | 'processing' | 'paused' | 'dead'): QueueTaskLike[];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function toAccountView(account: AccountInfo): AccountView {
  return {
    id: account.id,
    username: account.username,
    email: account.email ?? null,
    role: account.role ?? null,
    isBlocked: Boolean(account.isBlocked),
  };
}

function toDealView(order: CachedOrder): DealView {
  const status =
    order.hasProblem &&
    order.status !== 'CONFIRMED' &&
    order.status !== 'CONFIRMED_AUTOMATICALLY' &&
    order.status !== 'ROLLED_BACK'
      ? 'PROBLEM'
      : order.status;
  return {
    id: order.id,
    itemId: order.item_id,
    itemName: order.item_name,
    username: order.username ?? null,
    price: order.price,
    status,
    date: order.date,
  };
}

function redactPayloadSummary(payload: Record<string, unknown> | undefined): string {
  if (!payload || Object.keys(payload).length === 0) return '—';
  const serialized = JSON.stringify(payload);
  const sha = crypto.createHash('sha256').update(serialized).digest('hex').slice(0, 6);
  const safeKeys = Object.keys(payload).slice(0, 4).join(',');
  return `[REDACTED:len=${serialized.length}:sha=${sha}${safeKeys ? `:keys=${safeKeys}` : ''}]`;
}

interface AnalyticsServiceLike {
  getFinancialReport?: (opts: { period: 'day' | 'week' | 'month' | 'all' }) => {
    realizedGrossMinor?: number;
    realizedNetMinor?: number;
    refundsMinor?: number;
    pendingGrossMinor?: number;
    platformFeeMinor?: number;
    boostCostMinor?: number;
    withdrawFeeMinor?: number;
    reconciliationDriftTotal?: number;
  };
  getStockForecasts?: (now?: number, windowDays?: number) => Array<{
    itemId?: string;
    itemName?: string;
    availableKeys?: number;
    method?: string;
    dailyDemandRate?: number;
    runwayDays?: number | null;
    reorderPoint?: number;
    safetyStock?: number;
    needsReorder?: boolean;
  }>;
}

function toQueueTaskView(task: QueueTaskLike): QueueTaskView {
  const rawName = task.payload?.itemName;
  const itemName = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : null;
  return {
    id: task.id,
    kind: task.kind,
    status: task.status,
    attempts: task.attempts,
    maxAttempts: task.maxAttempts,
    lastError: task.lastError ?? null,
    nextRunAt: task.nextRunAt,
    createdAt: task.createdAt,
    itemName,
    dedupeKey: task.dedupeKey ?? null,
    payloadSummary: redactPayloadSummary(task.payload),
    isIdempotent:
      (task.kind === 'send_message' || task.kind === 'update_deal') && Boolean(task.dedupeKey),
  };
}

function compareDealsNewestFirst(left: DealView, right: DealView): number {
  if (left.date === right.date) return right.id.localeCompare(left.id);
  return right.date.localeCompare(left.date);
}

const QUEUE_STATUS_ORDER: Record<string, number> = {
  processing: 0,
  pending: 1,
  paused: 2,
  dead: 3,
};

function compareQueueTasks(left: QueueTaskView, right: QueueTaskView): number {
  if (left.status !== right.status) {
    return (QUEUE_STATUS_ORDER[left.status] ?? 9) - (QUEUE_STATUS_ORDER[right.status] ?? 9);
  }
  return left.nextRunAt.localeCompare(right.nextRunAt);
}

/**
 * Read-only data aggregator for the Web Dashboard: collects overview snapshots,
 * deals, retry queue, analytics, audit trail, logs, Prometheus metrics, and
 * plugin-contributed Web Widgets (`ctx.extensions`).
 */
export class DashboardDataCollector {
  private accountCache: { at: number; account: AccountInfo | null; error: string | null } | null =
    null;
  private lagHistogram: ReturnType<typeof monitorEventLoopDelay> | null = null;

  constructor(
    private readonly ctx: Context,
    private readonly log: Logger,
    private readonly startedAt: number,
  ) {}

  public startEventLoopLagSampler(): () => void {
    let histogram: ReturnType<typeof monitorEventLoopDelay> | null = null;
    try {
      histogram = monitorEventLoopDelay({ resolution: EVENT_LOOP_LAG_RESOLUTION_MS });
      histogram.enable();
    } catch (error) {
      this.log.warn(`Не удалось включить замер задержки event loop: ${describeError(error)}`);
      histogram = null;
    }
    this.lagHistogram = histogram;

    return () => {
      this.lagHistogram = null;
      try {
        histogram?.disable();
      } catch {
        // already disabled during shutdown
      }
    };
  }

  public async buildOverview(host: string, port: number): Promise<OverviewView> {
    const [account, widgets] = await Promise.all([this.readAccount(), this.collectWidgets()]);
    let transport: OverviewView['transport'];
    try {
      const diag = this.ctx.playerok?.getDiagnostics?.();
      transport = diag
        ? {
            mode: diag.antibot?.mode ?? 'off',
            wsState: diag.wsState ?? 'down',
            cookieAgeSeconds: diag.antibot?.cookieAgeSeconds ?? 0,
            singleflightSaved: diag.antibot?.singleflightSaved ?? 0,
            driftEventsTotal: diag.driftEventsTotal ?? 0,
            safeReadOnly: Boolean(diag.safeReadOnly),
          }
        : null;
    } catch {
      transport = null;
    }
    let walStats: { busy: number; log: number; checkpointed: number } | null;
    try {
      walStats = this.ctx.storage.getWalStats?.() ?? null;
    } catch {
      walStats = null;
    }
    return {
      version: VERSION,
      uptimeSeconds: Math.round((Date.now() - this.startedAt) / 1000),
      host,
      port,
      account: account.account ? toAccountView(account.account) : null,
      accountError: account.error,
      cachedOrders: this.countCachedOrders(),
      queue: this.readQueueStats(),
      plugins: this.readPluginSummary(),
      bootErrors: this.readBootErrors(),
      widgets,
      transport,
      walStats,
    };
  }

  public async collectWidgets(): Promise<PluginWidgetView[]> {
    const ext = this.ctx.get('extensions', false);
    if (!ext) return [];
    try {
      const rendered = await ext.renderWebWidgets();
      return rendered.map((w) => ({
        pluginId: w.pluginId,
        id: w.id,
        title: w.title,
        summary: w.snapshot.summary,
        metrics: w.snapshot.metrics,
      }));
    } catch (error) {
      this.log.warn(`Не удалось получить виджеты плагинов: ${describeError(error)}`);
      return [];
    }
  }

  public listNavItems(): WebNavItemView[] {
    const ext = this.ctx.get('extensions', false);
    if (!ext) return [];
    try {
      return ext.listWebNavItems().map((item) => ({
        pluginId: item.pluginId,
        id: item.id,
        label: item.label,
        href: item.href ?? `/ext/${encodeURIComponent(item.pluginId)}/${encodeURIComponent(item.id)}`,
        icon: item.icon,
      }));
    } catch {
      return [];
    }
  }

  public async resolveExtensionPage(
    pluginId: string,
    id: string,
  ): Promise<WebExtensionPageView | null> {
    const ext = this.ctx.get('extensions', false);
    const item = ext?.findWebNavItem(pluginId, id);
    if (!item?.renderPage) return null;
    try {
      return await item.renderPage();
    } catch (error) {
      this.log.warn(`Не удалось отрендерить страницу плагина «${pluginId}:${id}»: ${describeError(error)}`);
      return null;
    }
  }

  public collectAnalytics(periodDays = 14): AnalyticsView {
    const safeDays = [7, 14, 30, 90].includes(periodDays) ? periodDays : 14;
    let cached: Record<string, CachedOrder> = {};
    try {
      cached = this.ctx.storage.getCachedOrders();
    } catch (error) {
      this.log.warn(`Не удалось прочитать кэш сделок для аналитики: ${describeError(error)}`);
    }
    const base = computeAnalytics(Object.values(cached), Date.now(), safeDays);
    const svc = this.ctx.get('analytics' as keyof Context & string, false) as
      | AnalyticsServiceLike
      | undefined;
    if (!svc) return base;

    try {
      const ledgerPeriod = safeDays <= 7 ? 'week' : safeDays <= 30 ? 'month' : 'all';
      const report = svc.getFinancialReport?.({ period: ledgerPeriod });
      const minorToRub = (v?: number) => Math.trunc(v ?? 0) / 100;
      const financial: AnalyticsFinancialBreakdown | null = report
        ? {
            realizedGross: minorToRub(report.realizedGrossMinor),
            realizedNet: minorToRub(report.realizedNetMinor),
            refunded: minorToRub(report.refundsMinor),
            pendingGross: minorToRub(report.pendingGrossMinor),
            netProfit: minorToRub(report.realizedNetMinor),
            fees: minorToRub(
              (report.platformFeeMinor ?? 0) +
                (report.boostCostMinor ?? 0) +
                (report.withdrawFeeMinor ?? 0),
            ),
            reconciliationDrift: Number(report.reconciliationDriftTotal ?? 0),
          }
        : null;
      const rawForecasts = svc.getStockForecasts?.() ?? [];
      const stockForecasts: AnalyticsStockForecastView[] = rawForecasts.map((raw, idx) => ({
        ruleIndex: idx,
        label: raw.itemName || raw.itemId || `#${idx + 1}`,
        onHand: Number(raw.availableKeys ?? 0),
        method: String(raw.method ?? 'min_max'),
        meanDailyDemand: Number(raw.dailyDemandRate ?? 0),
        daysToStockout: raw.runwayDays ?? null,
        reorderPoint: Number(raw.reorderPoint ?? 0),
        safetyStock: Number(raw.safetyStock ?? 0),
        policy: raw.needsReorder ? 'нужно пополнение' : 'в норме',
      }));
      return {
        ...base,
        financial,
        stockForecasts,
      };
    } catch (error) {
      this.log.warn(`Не удалось дополнить аналитику из AnalyticsService: ${describeError(error)}`);
      return base;
    }
  }

  public collectDeals(options: {
    page?: number;
    pageSize?: number;
    q?: string;
    status?: string;
  } = {}): {
    total: number;
    totalFiltered: number;
    page: number;
    pageSize: number;
    totalPages: number;
    query: string;
    status: string;
    deals: DealView[];
  } {
    const query = (options.q ?? '').trim();
    const statusFilter = (options.status ?? '').trim().toUpperCase();
    const pageSize = Math.max(5, Math.min(100, Math.trunc(options.pageSize ?? 100)));
    let cached: Record<string, CachedOrder>;
    try {
      cached = this.ctx.storage.getCachedOrders();
    } catch (error) {
      this.log.warn(`Не удалось прочитать кэш сделок: ${describeError(error)}`);
      return {
        total: 0,
        totalFiltered: 0,
        page: 1,
        pageSize,
        totalPages: 1,
        query,
        status: statusFilter,
        deals: [],
      };
    }
    const all = Object.values(cached).map(toDealView).sort(compareDealsNewestFirst);
    const qLower = query.toLowerCase();
    const filtered = all.filter((deal) => {
      if (statusFilter && statusFilter !== 'ALL' && deal.status.toUpperCase() !== statusFilter) {
        return false;
      }
      if (!qLower) return true;
      return (
        (deal.username ?? '').toLowerCase().includes(qLower) ||
        deal.itemName.toLowerCase().includes(qLower) ||
        deal.id.toLowerCase().includes(qLower)
      );
    });
    const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
    const requestedPage = Number.isFinite(options.page) ? Math.trunc(options.page!) : 1;
    const page = Math.max(1, Math.min(totalPages, requestedPage));
    const offset = (page - 1) * pageSize;
    return {
      total: all.length,
      totalFiltered: filtered.length,
      page,
      pageSize,
      totalPages,
      query,
      status: statusFilter,
      deals: filtered.slice(offset, offset + pageSize),
    };
  }

  public collectQueue(): { stats: QueueStatsView | null; tasks: QueueTaskView[] } {
    const queue = this.retryQueue();
    if (!queue) return { stats: null, tasks: [] };
    try {
      const rawStats = queue.getStats(true);
      const allTasks = queue.list();
      const pausedCount = allTasks.filter((t) => t.status === 'paused').length;
      const stats: QueueStatsView = {
        pending: rawStats.pending,
        dead: rawStats.dead,
        total: rawStats.total,
        paused: rawStats.paused ?? pausedCount,
        processing: rawStats.processing ?? 0,
        queuePaused: Boolean(rawStats.queuePaused ?? queue.isQueuePaused?.()),
      };
      const tasks = allTasks.map(toQueueTaskView).sort(compareQueueTasks).slice(0, MAX_QUEUE_ROWS);
      return { stats, tasks };
    } catch (error) {
      this.log.warn(`Не удалось прочитать очередь повторов: ${describeError(error)}`);
      return { stats: null, tasks: [] };
    }
  }

  public collectAudit(url: URL): AuditView {
    const limit = normalizeAuditLimit(url.searchParams.get('limit'));
    const action = normalizeAuditAction(url.searchParams.get('action'));
    const source = (this.ctx.get('audit', false) as AuditSourceLike | undefined) ?? null;
    try {
      return readAudit(source, { limit, action });
    } catch (error) {
      const message = describeError(error);
      this.log.warn(`Не удалось прочитать журнал аудита: ${message}`);
      return emptyAuditView({ available: source !== null, limit, action, error: message });
    }
  }

  public collectMetrics(sseClients: number, accessTokens: number): MetricsView {
    const memory = process.memoryUsage();
    let diag: ReturnType<PlayerokService['getDiagnostics']> | null;
    try {
      diag = this.ctx.playerok?.getDiagnostics?.() ?? null;
    } catch {
      diag = null;
    }
    let walStats: { log: number; checkpointed: number } | null;
    try {
      walStats = this.ctx.storage.getWalStats?.() ?? null;
    } catch {
      walStats = null;
    }
    let driftTotal: number | null = null;
    try {
      const svc = this.ctx.get('analytics' as keyof Context & string, false) as
        | AnalyticsServiceLike
        | undefined;
      if (svc?.getFinancialReport) {
        const rep = svc.getFinancialReport({ period: 'month' });
        driftTotal = Number(rep?.reconciliationDriftTotal ?? 0);
      }
    } catch {
      driftTotal = null;
    }
    return {
      version: VERSION,
      uptimeSeconds: Math.max(0, (Date.now() - this.startedAt) / 1000),
      residentMemoryBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      eventLoopLagSeconds: this.eventLoopLagSeconds(),
      retryQueue: this.readQueueMetrics(),
      cachedOrders: this.countCachedOrders(),
      dealsRevenueRub: this.sumDealsRevenue(),
      pluginsEnabled: this.readPluginSummary().enabled,
      sseClients,
      accessTokens,
      ...(diag
        ? {
            antibot: {
              cookieAgeSeconds: diag.antibot?.cookieAgeSeconds ?? 0,
              singleflightSaved: diag.antibot?.singleflightSaved ?? 0,
              challengesTotal: diag.antibot?.challenges ?? 0,
            },
            wsState: diag.wsState,
            driftEventsTotal: diag.driftEventsTotal,
            safeReadOnly: diag.safeReadOnly,
          }
        : {}),
      ...(walStats ? { walFrames: { log: walStats.log, checkpointed: walStats.checkpointed } } : {}),
      ...(driftTotal !== null ? { reconciliationDriftTotal: driftTotal } : {}),
    };
  }

  public readLogLines(
    order: LogOrder = 'desc',
    filter: { q?: string; level?: string; module?: string } = {},
  ): string[] {
    const sink = this.ctx.get('logSink', false);
    if (!sink) return [];
    try {
      let lines = sink.getRecentLines(MAX_LOG_LINES * 2);
      const q = filter.q?.trim().toLowerCase() ?? '';
      const level = filter.level?.trim().toUpperCase() ?? '';
      const mod = filter.module?.trim().toLowerCase() ?? '';
      if (q || level || mod) {
        lines = lines.filter((line) => {
          const lower = line.toLowerCase();
          if (q && !lower.includes(q)) return false;
          if (level && !line.toUpperCase().includes(`[${level}]`) && !lower.includes(`"level":"${level.toLowerCase()}"`)) {
            return false;
          }
          if (mod && !lower.includes(`[${mod}]`) && !lower.includes(mod)) {
            return false;
          }
          return true;
        });
      }
      const sliced = lines.slice(-MAX_LOG_LINES);
      return order === 'asc' ? sliced : sliced.reverse();
    } catch (error) {
      this.log.warn(`Не удалось прочитать логи: ${describeError(error)}`);
      return [];
    }
  }

  private async readAccount(): Promise<{ account: AccountInfo | null; error: string | null }> {
    const playerok: PlayerokService = this.ctx.playerok;
    const current: AccountInfo | null = playerok.account;
    if (current) return { account: current, error: null };
    if (playerok.setupProblem) {
      return { account: null, error: playerok.setupProblem.text };
    }

    const now = Date.now();
    if (this.accountCache && now - this.accountCache.at < ACCOUNT_CACHE_MS) {
      return { account: this.accountCache.account, error: this.accountCache.error };
    }

    let account: AccountInfo | null = null;
    let error: string | null = null;
    try {
      account = await playerok.refreshAccount();
      if (!account) error = 'PlayerOK не вернул данные аккаунта';
    } catch (cause) {
      error = describeError(cause);
    }
    this.accountCache = { at: now, account, error };
    if (error) {
      this.log.warn(`Не удалось обновить аккаунт для веб-панели: ${error}`);
    }
    return { account, error };
  }

  private countCachedOrders(): number {
    try {
      return Object.keys(this.ctx.storage.getCachedOrders()).length;
    } catch (error) {
      this.log.warn(`Не удалось прочитать кэш сделок: ${describeError(error)}`);
      return 0;
    }
  }

  private eventLoopLagSeconds(): number {
    const histogram = this.lagHistogram;
    if (!histogram) return 0;
    try {
      const seconds = histogram.mean / 1e9;
      return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
    } catch {
      return 0;
    }
  }

  private sumDealsRevenue(): number {
    try {
      let total = 0;
      for (const order of Object.values(this.ctx.storage.getCachedOrders())) {
        if (Number.isFinite(order.price)) total += order.price;
      }
      return Math.round(total * 100) / 100;
    } catch (error) {
      this.log.warn(`Не удалось посчитать выручку для метрик: ${describeError(error)}`);
      return 0;
    }
  }

  private retryQueue(): RetryQueueLike | null {
    return (this.ctx.get('retryQueue', false) as RetryQueueLike | undefined) ?? null;
  }

  private readQueueStats(): QueueStatsView | null {
    const queue = this.retryQueue();
    if (!queue) return null;
    try {
      return queue.getStats();
    } catch (error) {
      this.log.warn(`Не удалось получить статистику очереди: ${describeError(error)}`);
      return null;
    }
  }

  private readQueueMetrics(): RetryQueueMetricsView | null {
    const queue = this.retryQueue();
    if (!queue) return null;
    try {
      const stats = queue.getStats();
      let processing =
        typeof stats.processing === 'number' && Number.isFinite(stats.processing)
          ? nonNegative(stats.processing)
          : null;
      if (processing === null) {
        try {
          processing = queue.list().filter((task) => task.status === 'processing').length;
        } catch {
          processing = 0;
        }
      }
      return {
        pending: nonNegative(stats.pending),
        processing,
        dead: nonNegative(stats.dead),
      };
    } catch (error) {
      this.log.warn(`Не удалось прочитать очередь для метрик: ${describeError(error)}`);
      return null;
    }
  }

  private readPluginSummary(): { enabled: number; total: number } {
    try {
      const records = this.ctx.plugins.list();
      return { enabled: records.filter((record) => record.enabled).length, total: records.length };
    } catch (error) {
      this.log.warn(`Не удалось получить список плагинов: ${describeError(error)}`);
      return { enabled: 0, total: 0 };
    }
  }

  private readBootErrors(): BootErrorView[] {
    const report = this.ctx.get('bootReport', false);
    if (!report) return [];
    try {
      return report.getErrors().slice(0, 10).map((error) => ({
        module: error.module,
        stage: error.stage,
        text: error.text,
      }));
    } catch (error) {
      this.log.warn(`Не удалось прочитать отчёт о запуске: ${describeError(error)}`);
      return [];
    }
  }
}
