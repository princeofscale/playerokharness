import {
  BasePlugin,
  ItemDealStatuses,
  itemMatchesAnyBinding,
  type Context,
  type DealEvent,
} from '@pkh/core';
import '@pkh/adapter';
import '@pkh/plugin-retry-queue';
import { auditOnce } from '../audit.js';

/** OOP Cordis plugin automatically marking eligible deals as SENT with retry fallback. */
export class AutoCompletePlugin extends BasePlugin {
  static inject = ['storage', 'blacklist', 'playerok'];
  static meta = { id: 'automation:auto-complete', name: 'AutoCompletePlugin' };

  constructor(ctx: Context) {
    super(ctx, {}, 'automation.complete');
  }

  protected onStart(): void {
    this.on('playerok/new-deal', (event) => this.handleNewDeal(event));
  }

  private async handleNewDeal(event: DealEvent): Promise<void> {
    if (event.deal.user.id === this.ctx.playerok.account?.id) return;
    if (this.ctx.blacklist.isBlacklisted(this.ctx.playerok.getDealUsername(event))) return;

    const cfg = this.ctx.storage.getConfig().playerok.auto_complete_deals;
    if (!cfg.enabled) return;

    await this.ctx.storage.runExclusive('idempotency', async () => {
      if (this.ctx.storage.isDealCompleted(event.deal.id)) {
        this.log.debug(`Сделка ${event.deal.id} уже подтверждалась ранее — пропуск`);
        return;
      }

      let item = event.deal.item;
      if (!item.name && item.id) {
        try {
          item = await this.ctx.playerok.getItem({ id: item.id });
        } catch (err) {
          this.log.warn(
            `Не удалось получить товар ${item.id} для сделки ${event.deal.id}: ${err instanceof Error ? err.message : String(err)} — авто-подтверждение отложено`,
          );
          return;
        }
      }

      const lists = this.ctx.storage.getAutoCompleteDeals();
      const included = itemMatchesAnyBinding(item, lists.included);
      const excluded = itemMatchesAnyBinding(item, lists.excluded);

      const matched = (cfg.all && !excluded) || (!cfg.all && included);
      if (!matched) return;

      try {
        await this.ctx.playerok.updateDeal(event.deal.id, ItemDealStatuses.SENT);
        this.ctx.storage.markDealCompleted(event.deal.id);
        auditOnce(this.ctx, {
          action: 'auto-complete.sent',
          title: `Сделка ${event.deal.id} подтверждена автоматически`,
          details: {
            dealId: event.deal.id,
            itemId: event.deal.item.id,
            amount: event.deal.item.price,
          },
        });
        this.log.info(`Сделка ${event.deal.id} подтверждена автоматически`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        auditOnce(this.ctx, {
          action: 'auto-complete.failed',
          outcome: 'failed',
          title: `Ошибка авто-подтверждения сделки ${event.deal.id}`,
          details: {
            dealId: event.deal.id,
            itemId: event.deal.item.id,
            amount: event.deal.item.price,
            error: msg,
          },
        });
        this.log.error(`Ошибка авто-подтверждения сделки ${event.deal.id}: ${msg}`);
        const retryQueue = this.ctx.get('retryQueue', false);
        if (retryQueue) {
          await retryQueue.enqueue({
            kind: 'update_deal',
            payload: { dealId: event.deal.id, status: ItemDealStatuses.SENT },
            dedupeKey: `complete:${event.deal.id}`,
            error: msg,
          });
        }
      }
    });
  }
}

export const autoCompletePlugin = AutoCompletePlugin;
