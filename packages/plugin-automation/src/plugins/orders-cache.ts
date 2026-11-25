import {
  BasePlugin,
  ItemDealStatuses,
  type CachedOrder,
  type CachedOrders,
  type Context,
  type DealEvent,
} from '@pkh/core';
import '@pkh/adapter';

export interface OrdersStatsSummary {
  totalDeals: number;
  confirmedDeals: number;
  refundedDeals: number;
  pendingDeals: number;
  grossAmount: number;
  confirmedAmount: number;
  refundedAmount: number;
}

export type StatsPeriod = 'day' | 'week' | 'month' | 'all';

export function computeOrdersStats(
  orders: CachedOrders,
  period: StatsPeriod,
  now: Date = new Date(),
): OrdersStatsSummary {
  const cutoffMs =
    period === 'day'
      ? now.getTime() - 24 * 60 * 60 * 1000
      : period === 'week'
        ? now.getTime() - 7 * 24 * 60 * 60 * 1000
        : period === 'month'
          ? now.getTime() - 30 * 24 * 60 * 60 * 1000
          : 0;

  const summary: OrdersStatsSummary = {
    totalDeals: 0,
    confirmedDeals: 0,
    refundedDeals: 0,
    pendingDeals: 0,
    grossAmount: 0,
    confirmedAmount: 0,
    refundedAmount: 0,
  };

  for (const order of Object.values(orders)) {
    const orderMs = Date.parse(order.date);
    if (cutoffMs > 0 && (Number.isNaN(orderMs) || orderMs < cutoffMs)) {
      continue;
    }

    summary.totalDeals += 1;
    summary.grossAmount += order.price;

    if (
      order.status === ItemDealStatuses.CONFIRMED ||
      order.status === ItemDealStatuses.CONFIRMED_AUTOMATICALLY
    ) {
      summary.confirmedDeals += 1;
      summary.confirmedAmount += order.price;
    } else if (order.status === ItemDealStatuses.ROLLED_BACK) {
      summary.refundedDeals += 1;
      summary.refundedAmount += order.price;
    } else {
      summary.pendingDeals += 1;
    }
  }

  return summary;
}

/** OOP Cordis plugin caching incoming deals and status transitions with 180-day retention. */
export class OrdersCachePlugin extends BasePlugin {
  static inject = ['storage', 'playerok'];
  static meta = { id: 'automation:orders-cache', name: 'OrdersCachePlugin' };

  constructor(ctx: Context) {
    super(ctx, {}, 'automation.orders');
  }

  protected onStart(): void {
    this.on('playerok/new-deal', (event) => this.handleNewDeal(event));
    this.on('playerok/deal-status-changed', (event) => this.handleStatusChanged(event));
  }

  private async handleNewDeal(event: DealEvent): Promise<void> {
    if (event.deal.user.id === this.ctx.playerok.account?.id) return;

    const entry: CachedOrder = {
      id: event.deal.id,
      price: event.deal.item.price,
      status: event.deal.status,
      date: new Date().toISOString(),
      item_id: event.deal.item.id,
      item_name: event.deal.item.name,
    };
    await this.ctx.storage.runExclusive('cached_orders', () => {
      this.ctx.storage.update<CachedOrders>('cached_orders', (orders) => {
        orders[entry.id] = entry;
        const cutoff = Date.now() - 180 * 24 * 60 * 60 * 1000;
        for (const [id, cached] of Object.entries(orders)) {
          const ts = Date.parse(cached.date);
          if (Number.isNaN(ts) || ts < cutoff) delete orders[id];
        }
      });
    });
  }

  private async handleStatusChanged(event: DealEvent): Promise<void> {
    if (event.deal.user.id === this.ctx.playerok.account?.id) return;
    await this.ctx.storage.runExclusive('cached_orders', () => {
      this.ctx.storage.update<CachedOrders>('cached_orders', (orders) => {
        if (orders[event.deal.id]) {
          orders[event.deal.id].status = event.deal.status;
        }
      });
    });
  }
}

export const ordersCachePlugin = OrdersCachePlugin;
