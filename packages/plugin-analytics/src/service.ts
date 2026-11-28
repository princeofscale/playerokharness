import {
  Context,
  Service,
  type CachedOrders,
  type ItemDeal,
  type Transaction,
} from '@pkh/core';
import '@pkh/adapter';
import {
  ANALYTICS_STORE_KEY,
  AnalyticsStoreSchema,
  analyticsDayKey,
  DAY_MS,
  toMinorUnits,
  type AnalyticsBackfillResult,
  type AnalyticsConfig,
  type AnalyticsFinancialReport,
  type AnalyticsPeriod,
  type AnalyticsReconciliationResult,
  type AnalyticsSeriesPoint,
  type AnalyticsStatsOptions,
  type AnalyticsStatusKind,
  type AnalyticsStore,
  type AnalyticsSummary,
  type AnalyticsTopItem,
} from './types.js';
import { AnalyticsLedgerRepository, dealOrderRecord } from './ledger-repository.js';
import { ProfitCalculator } from './profit-calculator.js';
import { forecastStock, type StockForecastResult } from './stock-forecaster.js';

export * from './types.js';
export * from './stock-forecaster.js';
export { AnalyticsLedgerRepository } from './ledger-repository.js';
export { ProfitCalculator } from './profit-calculator.js';

export class AnalyticsService extends Service {
  static provide = 'analytics';
  static inject = ['storage', 'playerok'];

  private readonly log;
  private readonly enableBackfill: boolean;
  private readonly ledger: AnalyticsLedgerRepository;
  private readonly calculator = new ProfitCalculator();

  constructor(ctx: Context, config: AnalyticsConfig = {}) {
    super(ctx, 'analytics');
    this.log = ctx.logger('analytics');
    this.enableBackfill = config.enableBackfill !== false;

    ctx.storage.registerStore<AnalyticsStore>({
      name: ANALYTICS_STORE_KEY,
      relativePath: 'bot_data/analytics.json',
      schema: AnalyticsStoreSchema,
      defaultValue: () => ({ days: {}, seenDeals: [], updatedAt: '' }),
      restoreMissing: true,
      exportable: true,
    });

    this.ledger = new AnalyticsLedgerRepository(ctx.storage);

    ctx.on('playerok/new-deal', async (event) => {
      await this.runSafely(`новая сделка ${event.deal.id}`, () => this.recordNewDeal(event.deal));
    });
    ctx.on('playerok/deal-status-changed', async (event) => {
      await this.runSafely(`статус сделки ${event.deal.id}`, () => this.recordStatus(event.deal));
    });
    ctx.on('playerok/deal-confirmed', async (event) => {
      await this.runSafely(`подтверждение сделки ${event.deal.id}`, () => this.recordStatus(event.deal));
    });
    ctx.on('playerok/deal-confirmed-automatically', async (event) => {
      await this.runSafely(`автоподтверждение сделки ${event.deal.id}`, () => this.recordStatus(event.deal));
    });
    ctx.on('playerok/deal-rolled-back', async (event) => {
      await this.runSafely(`откат сделки ${event.deal.id}`, () => this.recordStatus(event.deal));
    });
    ctx.on('playerok/item-sent', async (event) => {
      await this.runSafely(`выдача сделки ${event.deal.id}`, () => this.recordStatus(event.deal));
    });
    ctx.on('bot/init', async () => {
      await this.runSafely('бэкфилл по bot/init', () => this.backfill());
      await this.runSafely('бэкфилл транзакций по bot/init', () => this.backfillTransactions());
    });
    ctx.on('withdrawal/requested', async (info) => {
      await this.runSafely(`списание ${info.transactionId}`, () => this.recordWithdrawal(info));
    });

    if (this.enableBackfill) {
      ctx.effect(async () => {
        let disposed = false;
        await this.runSafely('бэкфилл при старте', () => this.backfill());
        if (!disposed && this.ctx.playerok.account) {
          await this.runSafely('бэкфилл транзакций при старте', () => this.backfillTransactions());
        }
        return () => {
          disposed = true;
        };
      }, 'analytics:startupBackfill');
    }
  }

  private async runSafely(scope: string, task: () => Promise<unknown>): Promise<void> {
    try {
      await task();
    } catch (err) {
      this.log.error(
        `Ошибка аналитики (${scope}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  public async recordNewDeal(deal: ItemDeal, now: Date = new Date()): Promise<boolean> {
    if (!deal?.id) return false;
    return this.ledger.mutate(now, (store, seen, at) => {
      const added = this.ledger.applyOrder(store, seen, at, dealOrderRecord(deal));
      if (added) {
        const status = deal.status;
        if (status === 'SENT' || status === 'CONFIRMED' || status === 'CONFIRMED_AUTOMATICALLY') {
          const grossMinor = toMinorUnits(deal.item?.price ?? 0);
          const dayKey = analyticsDayKey(deal.createdAt ? new Date(deal.createdAt) : at);
          this.ledger.appendLedgerEntry(store, {
            idempotencyKey: `${deal.id}:ORDER_CONFIRMED:1`,
            orderId: deal.id,
            entryType: 'ORDER_CONFIRMED',
            grossMinor,
            platformFeeMinor: 0,
            boostCostMinor: 0,
            withdrawFeeMinor: 0,
            cogsMinor: 0,
            netMinor: grossMinor,
            itemId: deal.item?.id ?? null,
            itemName: deal.item?.name ?? null,
            createdAtMs: deal.createdAt ? Date.parse(deal.createdAt) || at.getTime() : at.getTime(),
            dayKey,
          });
        }
      }
      return added;
    });
  }

  public async recordStatus(
    deal: ItemDeal,
    now: Date = new Date(),
  ): Promise<AnalyticsStatusKind | null> {
    if (!deal?.id) return null;
    return this.ledger.mutate(now, (store, seen, at) =>
      this.ledger.applyStatus(store, seen, at, deal.id, deal.status, deal.createdAt),
    );
  }

  public async recordTransaction(tx: Transaction, now: Date = new Date()): Promise<boolean> {
    if (!tx?.id) return false;
    return this.ledger.mutate(now, (store, seen, at) =>
      this.ledger.applyTransaction(store, seen, at, tx),
    );
  }

  public async recordWithdrawal(
    info: { transactionId: string; amount: number },
    now: Date = new Date(),
  ): Promise<boolean> {
    if (!info?.transactionId) return false;
    return this.ledger.mutate(now, (store, seen, at) =>
      this.ledger.applyWithdrawal(store, seen, at, info.transactionId, info.amount),
    );
  }

  public async backfillTransactions(
    count = 100,
    now: Date = new Date(),
  ): Promise<{ counted: number }> {
    let page: { items: Transaction[] };
    try {
      page = await this.ctx.playerok.getTransactions(count);
    } catch (err) {
      this.log.warn(
        `Бэкфилл транзакций недоступен: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { counted: 0 };
    }
    let counted = 0;
    for (const transaction of page.items) {
      if (!transaction?.id) continue;
      if (await this.recordTransaction(transaction, now)) counted += 1;
    }
    if (counted > 0) {
      this.log.info(`Бэкфилл аналитики: учтено транзакций из истории — ${counted}`);
    }
    return { counted };
  }

  public async backfill(now: Date = new Date()): Promise<AnalyticsBackfillResult> {
    let orders: CachedOrders;
    try {
      orders = this.ctx.storage.getCachedOrders();
    } catch (err) {
      this.log.error(
        `Бэкфилл аналитики: кэш заказов недоступен: ${err instanceof Error ? err.message : String(err)}`,
      );
      return { added: 0 };
    }

    const added = await this.ledger.mutate(now, (store, seen, at) => {
      let count = 0;
      for (const order of Object.values(orders)) {
        if (!order?.id) continue;
        if (
          this.ledger.applyOrder(store, seen, at, {
            id: order.id,
            price: order.price,
            date: order.date,
            itemId: order.item_id,
            itemName: order.item_name,
          })
        ) {
          count += 1;
        }
        this.ledger.applyStatus(store, seen, at, order.id, order.status, order.date);
      }
      return count;
    });

    if (added > 0) {
      this.log.info(`Бэкфилл аналитики: добавлено заказов из кэша — ${added}`);
    }
    return { added };
  }

  public getSummary(options: AnalyticsStatsOptions): AnalyticsSummary {
    return this.calculator.getSummary(this.ledger.readStore(), options);
  }

  public getTopItems(
    limit = 5,
    period: AnalyticsPeriod = 'all',
    now: Date = new Date(),
  ): AnalyticsTopItem[] {
    return this.calculator.getTopItems(this.ledger.readStore(), limit, period, now);
  }

  public getDailySeries(days = 30, now: Date = new Date()): AnalyticsSeriesPoint[] {
    return this.calculator.getDailySeries(this.ledger.readStore(), days, now);
  }

  public async reconcileWithCachedOrders(now: Date = new Date()): Promise<AnalyticsReconciliationResult> {
    let orders: CachedOrders = {};
    try {
      orders = this.ctx.storage.getCachedOrders();
    } catch {
      return {
        reconciled: 0,
        driftCount: 0,
        pendingCount: 0,
        pendingGrossMinor: 0,
        pendingEstNetMinor: 0,
      };
    }
    return this.ledger.mutate(now, (store, _seen, at) =>
      this.ledger.reconcileOrders(store, orders, at),
    );
  }

  public getFinancialReport(options: AnalyticsStatsOptions): AnalyticsFinancialReport {
    const store = this.ledger.readStore();
    const entries = this.ledger.listLedgerEntries(store);
    const rollups = this.ledger.listMonthlyRollups(store);
    let orders: CachedOrders;
    try {
      orders = this.ctx.storage.getCachedOrders();
    } catch {
      orders = {};
    }
    let pendingCount = 0;
    let pendingGrossMinor = 0;
    for (const order of Object.values(orders)) {
      if (!order?.id) continue;
      if (
        order.status === 'PAID' ||
        order.status === 'DISPUTED' ||
        order.status === 'DELIVERED' ||
        order.status === 'PENDING'
      ) {
        pendingCount += 1;
        pendingGrossMinor += toMinorUnits(Number.isFinite(order.price) ? order.price : 0);
      }
    }
    return this.calculator.getFinancialReport(
      store,
      entries,
      rollups,
      { pendingCount, pendingGrossMinor, pendingEstNetMinor: pendingGrossMinor },
      options,
    );
  }

  public getStockForecasts(now: Date = new Date(), windowDays = 30): StockForecastResult[] {
    const store = this.ledger.readStore();
    let rules: ReturnType<typeof this.ctx.storage.getAutoDeliveries>;
    try {
      rules = this.ctx.storage.getAutoDeliveries();
    } catch {
      return [];
    }
    const dayKeys: string[] = [];
    const todayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    for (let offset = windowDays - 1; offset >= 0; offset -= 1) {
      dayKeys.push(analyticsDayKey(new Date(todayStart - offset * DAY_MS)));
    }

    const out: StockForecastResult[] = [];
    for (const rule of rules) {
      if (!rule.piece) continue;
      const boundItems = rule.items ?? [];
      const itemId = boundItems[0]?.id ?? rule.keyphrases?.[0] ?? 'rule';
      const itemName = boundItems[0]?.name ?? rule.keyphrases?.[0] ?? 'Автовыдача';
      const onHand = rule.goods?.length ?? 0;
      const reservedInFlight = rule.reserved?.length ?? 0;
      const quarantined = rule.quarantined?.length ?? 0;

      const dailySales = dayKeys.map((dk) => {
        const bucket = store.days[dk];
        if (!bucket) return 0;
        let qty = 0;
        for (const bi of boundItems) {
          qty += bucket.items[bi.id]?.qty ?? 0;
        }
        return qty;
      });
      // Active days mask: exclude leading/trailing zero-stock days only when current onHand === 0 and day had 0 sales
      const activeDaysMask = dailySales.map((qty, idx) =>
        !(onHand === 0 && idx === dailySales.length - 1 && qty === 0),
      );

      out.push(
        forecastStock({
          itemId,
          itemName,
          onHand,
          reservedInFlight,
          quarantined,
          dailySales,
          activeDaysMask,
        }),
      );
    }
    return out;
  }
}

declare module 'cordis' {
  interface Context {
    analytics: AnalyticsService;
  }
}
