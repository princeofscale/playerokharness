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
  type AnalyticsBackfillResult,
  type AnalyticsConfig,
  type AnalyticsPeriod,
  type AnalyticsSeriesPoint,
  type AnalyticsStatsOptions,
  type AnalyticsStatusKind,
  type AnalyticsStore,
  type AnalyticsSummary,
  type AnalyticsTopItem,
} from './types.js';
import { AnalyticsLedgerRepository, dealOrderRecord } from './ledger-repository.js';
import { ProfitCalculator } from './profit-calculator.js';

export * from './types.js';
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
        if (!disposed) {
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
    return this.ledger.mutate(now, (store, seen, at) =>
      this.ledger.applyOrder(store, seen, at, dealOrderRecord(deal)),
    );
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
}

declare module 'cordis' {
  interface Context {
    analytics: AnalyticsService;
  }
}
