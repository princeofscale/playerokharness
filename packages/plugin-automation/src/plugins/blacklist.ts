import {
  BasePlugin,
  formatTemplateLines,
  ItemDealStatuses,
  type Context,
  type DealEvent,
} from '@pkh/core';
import '@pkh/adapter';
import '@pkh/plugin-retry-queue';
import { auditOnce } from '../audit.js';

export function buildTemplateVars(
  ctx: Context,
  event: Pick<DealEvent, 'deal' | 'chat'>,
): Record<string, unknown> {
  const buyer = event.deal.user ?? ctx.playerok.getChatOtherUser(event.chat);
  return {
    account: ctx.playerok.account?.profile ?? {},
    user: buyer ?? {},
    chat: event.chat,
    deal: event.deal,
    item: event.deal.item,
  };
}

/** OOP Cordis plugin guarding deals from blacklisted buyers and handling auto-refunds. */
export class BlacklistGuardPlugin extends BasePlugin {
  static inject = ['storage', 'blacklist', 'playerok'];
  static meta = { id: 'automation:blacklist', name: 'BlacklistGuardPlugin' };

  constructor(ctx: Context) {
    super(ctx, {}, 'automation.blacklist');
  }

  protected onStart(): void {
    this.on('playerok/new-deal', (event) => this.handleNewDeal(event));
  }

  private async handleNewDeal(event: DealEvent): Promise<void> {
    if (event.deal.user.id === this.ctx.playerok.account?.id) return;

    const username = this.ctx.playerok.getDealUsername(event);
    const entry = this.ctx.blacklist.getEntry(username);
    if (!entry) return;

    auditOnce(this.ctx, {
      action: 'blacklist.block',
      title: `Сделка ${event.deal.id}: покупатель в чёрном списке`,
      details: {
        dealId: event.deal.id,
        itemId: event.deal.item.id,
        amount: event.deal.item.price,
        buyer: entry.username,
      },
    });

    let refunded = false;
    const cfg = this.ctx.storage.getConfig();
    if (cfg.playerok.blacklist.auto_refund) {
      refunded = await this.attemptAutoRefund(event);
    }

    this.log.warn(
      `Сделка ${event.deal.id} от покупателя ${entry.username} из чёрного списка — ${refunded ? 'возвращена' : 'проигнорирована автоматизацией'}`,
    );

    await this.ctx.parallel('deal/blacklisted', {
      event,
      reason: entry.reason || 'не указана',
      refunded,
    });
  }

  private async attemptAutoRefund(event: DealEvent): Promise<boolean> {
    try {
      await this.ctx.playerok.updateDeal(event.deal.id, ItemDealStatuses.ROLLED_BACK);
      auditOnce(this.ctx, {
        action: 'blacklist.refund',
        title: `Сделка ${event.deal.id} возвращена: покупатель в чёрном списке`,
        details: {
          dealId: event.deal.id,
          itemId: event.deal.item.id,
          amount: event.deal.item.price,
        },
      });
      const tpl = this.ctx.storage.getMessages().blacklist_deal_refunded;
      if (tpl?.enabled && tpl.text.length > 0) {
        const text = formatTemplateLines(tpl.text, buildTemplateVars(this.ctx, event));
        await this.ctx.playerok.sendMessage(event.chat.id, text);
      }
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      auditOnce(this.ctx, {
        action: 'blacklist.refund',
        outcome: 'failed',
        title: `Не удалось вернуть сделку ${event.deal.id} покупателя из ЧС`,
        details: {
          dealId: event.deal.id,
          itemId: event.deal.item.id,
          amount: event.deal.item.price,
          error: msg,
        },
      });
      this.log.error(`Не удалось вернуть сделку ${event.deal.id} покупателя из ЧС: ${msg}`);
      const retryQueue = this.ctx.get('retryQueue', false);
      if (retryQueue) {
        await retryQueue.enqueue({
          kind: 'update_deal',
          payload: { dealId: event.deal.id, status: ItemDealStatuses.ROLLED_BACK },
          dedupeKey: `blacklist-refund:${event.deal.id}`,
          error: msg,
        });
      }
      return false;
    }
  }
}

export const blacklistPlugin = BlacklistGuardPlugin;
