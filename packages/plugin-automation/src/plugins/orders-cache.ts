import {
  BasePlugin,
  ItemDealStatuses,
  type CachedOrder,
  type CachedOrders,
  type Context,
  type DealEvent,
  type ItemDeal,
} from '@pkh/core';
import '@pkh/adapter';

const TERMINAL_DEAL_STATUSES = new Set<string>([
  ItemDealStatuses.CONFIRMED,
  ItemDealStatuses.CONFIRMED_AUTOMATICALLY,
  ItemDealStatuses.ROLLED_BACK,
]);

export function resolveEffectiveDealState(
  deal: Pick<ItemDeal, 'status' | 'hasProblem'>,
  forceProblem?: boolean,
): { status: string; hasProblem: boolean } {
  const hasProblem = forceProblem !== undefined ? forceProblem : Boolean(deal.hasProblem);
  const rawStatus = String(deal.status);
  if (hasProblem && !TERMINAL_DEAL_STATUSES.has(rawStatus)) {
    return { status: 'PROBLEM', hasProblem: true };
  }
  return { status: rawStatus, hasProblem };
}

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
    this.on('playerok/item-sent', (event) => this.handleDealUpdate(event));
    this.on('playerok/deal-confirmed', (event) => this.handleDealUpdate(event));
    this.on('playerok/deal-confirmed-automatically', (event) => this.handleDealUpdate(event));
    this.on('playerok/deal-rolled-back', (event) => this.handleDealUpdate(event));
    this.on('playerok/deal-status-changed', (event) => this.handleDealUpdate(event));
    this.on('playerok/deal-has-problem', (event) => this.handleDealUpdate(event, true));
    this.on('playerok/deal-problem-resolved', (event) => this.handleDealUpdate(event, false));
    this.on('bot/ready', () => {
      void this.syncOpenOrders().catch((err) => {
        this.log.warn(`Не удалось синхронизировать статусы сделок: ${err instanceof Error ? err.message : String(err)}`);
      });
    });

    this.every(
      60_000,
      async () => {
        await this.syncOpenOrders();
      },
      'orders-cache:sync',
    );
  }

  private async handleNewDeal(event: DealEvent): Promise<void> {
    if (event.deal.user.id === this.ctx.playerok.account?.id) return;

    const resolved = resolveEffectiveDealState(event.deal);
    const entry: CachedOrder = {
      id: event.deal.id,
      price: event.deal.item.price,
      status: resolved.status,
      hasProblem: resolved.hasProblem,
      date: event.deal.createdAt ?? new Date().toISOString(),
      item_id: event.deal.item.id,
      item_name: event.deal.item.name,
      username: event.deal.user.username || undefined,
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

  private async handleDealUpdate(event: DealEvent, forceProblem?: boolean): Promise<void> {
    if (event.deal.user.id === this.ctx.playerok.account?.id) return;
    const resolved = resolveEffectiveDealState(event.deal, forceProblem);
    await this.ctx.storage.runExclusive('cached_orders', () => {
      this.ctx.storage.update<CachedOrders>('cached_orders', (orders) => {
        const existing = orders[event.deal.id];
        if (existing) {
          existing.status = resolved.status;
          existing.hasProblem = resolved.hasProblem;
          if (!existing.username && event.deal.user.username) {
            existing.username = event.deal.user.username;
          }
        } else {
          orders[event.deal.id] = {
            id: event.deal.id,
            price: event.deal.item.price,
            status: resolved.status,
            hasProblem: resolved.hasProblem,
            date: event.deal.createdAt ?? new Date().toISOString(),
            item_id: event.deal.item.id,
            item_name: event.deal.item.name,
            username: event.deal.user.username || undefined,
          };
        }
      });
    });
  }

  /**
   * Synchronizes open (`PAID`, `PENDING`, `SENT`, `PROBLEM`) cached orders with PlayerOK
   * so problem reports (`hasProblem`) and missed status transitions never leave stale `PAID` entries.
   */
  public async syncOpenOrders(): Promise<number> {
    if (!this.ctx.playerok.account) return 0;
    const cached = this.ctx.storage.getCachedOrders();
    const updates = new Map<
      string,
      { status: string; hasProblem: boolean; price?: number; itemId?: string; itemName?: string; createdAt?: string; username?: string }
    >();

    try {
      const recent = await this.ctx.playerok.transport.getDeals({ count: 24 });
      for (const deal of recent.items) {
        const resolved = resolveEffectiveDealState(deal);
        updates.set(deal.id, {
          status: resolved.status,
          hasProblem: resolved.hasProblem,
          price: deal.item.price,
          itemId: deal.item.id,
          itemName: deal.item.name,
          createdAt: deal.createdAt ?? undefined,
          username: deal.user?.username || undefined,
        });
      }
    } catch {
      // ignore transient network errors on periodic sync
    }

    const openIds = Object.values(cached)
      .filter((o) => !TERMINAL_DEAL_STATUSES.has(o.status) && !updates.has(o.id))
      .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
      .slice(0, 10)
      .map((o) => o.id);

    for (const id of openIds) {
      try {
        const deal = await this.ctx.playerok.transport.getDeal(id);
        const resolved = resolveEffectiveDealState(deal);
        updates.set(deal.id, {
          status: resolved.status,
          hasProblem: resolved.hasProblem,
          username: deal.user?.username || undefined,
        });
      } catch {
        // non-fatal per-deal check
      }
    }

    if (updates.size === 0) return 0;
    let changed = 0;
    await this.ctx.storage.runExclusive('cached_orders', () => {
      this.ctx.storage.update<CachedOrders>('cached_orders', (orders) => {
        for (const [id, patch] of updates.entries()) {
          const existing = orders[id];
          if (!existing) continue;
          const needsUsername = !existing.username && Boolean(patch.username);
          if (
            existing.status !== patch.status ||
            Boolean(existing.hasProblem) !== patch.hasProblem ||
            needsUsername
          ) {
            existing.status = patch.status;
            existing.hasProblem = patch.hasProblem;
            if (needsUsername && patch.username) existing.username = patch.username;
            changed += 1;
          }
        }
      });
    });
    return changed;
  }
}

export const ordersCachePlugin = OrdersCachePlugin;
