import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Logger } from 'cordis';
import {
  type AccountInfo,
  type CachedOrder,
  type Context,
  VERSION,
} from '@pkh/core';
import type { PlayerokService } from '@pkh/adapter';
import { type AnalyticsView, computeAnalytics } from './analytics.js';
import {
  type AuditSourceLike,
  type AuditView,
  emptyAuditView,
  normalizeAuditAction,
  normalizeAuditLimit,
  readAudit,
} from './audit.js';
import { type MetricsView, type RetryQueueMetricsView } from './metrics.js';
import type {
  AccountView,
  BootErrorView,
  DealView,
  OverviewView,
  PluginWidgetView,
  QueueStatsView,
  QueueTaskView,
} from './render.js';

const MAX_DEAL_ROWS = 100;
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
}

interface RetryQueueLike {
  getStats(): QueueStatsView & { processing?: number };
  list(status?: 'pending' | 'dead'): QueueTaskLike[];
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
  return {
    id: order.id,
    itemId: order.item_id,
    itemName: order.item_name,
    price: order.price,
    status: order.status,
    date: order.date,
  };
}

function toQueueTaskView(task: QueueTaskLike): QueueTaskView {
  return {
    id: task.id,
    kind: task.kind,
    status: task.status,
    attempts: task.attempts,
    maxAttempts: task.maxAttempts,
    lastError: task.lastError ?? null,
    nextRunAt: task.nextRunAt,
  };
}

function compareDealsNewestFirst(left: DealView, right: DealView): number {
  if (left.date === right.date) return right.id.localeCompare(left.id);
  return right.date.localeCompare(left.date);
}

function compareQueueTasks(left: QueueTaskView, right: QueueTaskView): number {
  if (left.status !== right.status) return left.status === 'pending' ? -1 : 1;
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

  public collectAnalytics(): AnalyticsView {
    let cached: Record<string, CachedOrder> = {};
    try {
      cached = this.ctx.storage.getCachedOrders();
    } catch (error) {
      this.log.warn(`Не удалось прочитать кэш сделок для аналитики: ${describeError(error)}`);
    }
    return computeAnalytics(Object.values(cached), Date.now());
  }

  public collectDeals(): { total: number; deals: DealView[] } {
    let cached: Record<string, CachedOrder>;
    try {
      cached = this.ctx.storage.getCachedOrders();
    } catch (error) {
      this.log.warn(`Не удалось прочитать кэш сделок: ${describeError(error)}`);
      return { total: 0, deals: [] };
    }
    const deals = Object.values(cached).map(toDealView).sort(compareDealsNewestFirst);
    return { total: deals.length, deals: deals.slice(0, MAX_DEAL_ROWS) };
  }

  public collectQueue(): { stats: QueueStatsView | null; tasks: QueueTaskView[] } {
    const queue = this.retryQueue();
    if (!queue) return { stats: null, tasks: [] };
    try {
      const stats = queue.getStats();
      const tasks = queue.list().map(toQueueTaskView).sort(compareQueueTasks).slice(0, MAX_QUEUE_ROWS);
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
    };
  }

  public readLogLines(): string[] {
    const sink = this.ctx.get('logSink', false);
    if (!sink) return [];
    try {
      return sink.getRecentLines(MAX_LOG_LINES).slice(-MAX_LOG_LINES);
    } catch (error) {
      this.log.warn(`Не удалось прочитать логи: ${describeError(error)}`);
      return [];
    }
  }

  private async readAccount(): Promise<{ account: AccountInfo | null; error: string | null }> {
    const playerok: PlayerokService = this.ctx.playerok;
    const current: AccountInfo | null = playerok.account;
    if (current) return { account: current, error: null };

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
