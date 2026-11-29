import {
  BasePlugin,
  ChatTypes,
  escapeHtml,
  ItemDealStatuses,
  type Context,
  type NotificationPayload,
} from '@pkh/core';
import '@pkh/adapter';

const DEAL_STATUS_RU: Record<string, string> = {
  [ItemDealStatuses.PAID]: 'Оплачено',
  [ItemDealStatuses.PENDING]: 'В ожидании',
  [ItemDealStatuses.SENT]: 'Товар отправлен',
  [ItemDealStatuses.CONFIRMED]: 'Выполнено',
  [ItemDealStatuses.CONFIRMED_AUTOMATICALLY]: 'Выполнено автоматически',
  [ItemDealStatuses.ROLLED_BACK]: 'Возврат',
};

/**
 * OOP Cordis plugin transforming PlayerOK & automation events into structured notifications
 * dispatched to Telegram (`notify/log`) and any plugin-registered notification channels.
 */
export class NotificationsPlugin extends BasePlugin {
  static inject = ['storage', 'blacklist', 'playerok'];
  static meta = { id: 'automation:notifications', name: 'NotificationsPlugin' };

  constructor(ctx: Context) {
    super(ctx, {}, 'automation.notifications');
  }

  private canNotify(
    eventKey: keyof ReturnType<typeof this.ctx.storage.getConfig>['playerok']['notifications']['events'],
  ): boolean {
    const n = this.ctx.storage.getConfig().playerok.notifications;
    return Boolean(n.enabled && n.events[eventKey]);
  }

  private async emitNotification(payload: NotificationPayload): Promise<void> {
    await this.ctx.parallel('notify/log', payload);
    const ext = this.ctx.get('extensions', false);
    if (ext) {
      await ext.dispatchNotificationChannels(payload);
    }
  }

  protected onStart(): void {
    this.on('playerok/new-message', async (event) => {
      if (!event.message.user || event.message.user.id === this.ctx.playerok.account?.id) return;
      const isSystem = this.ctx.playerok.isSupportOrSystemChat(event.chat.id);
      if (isSystem && !this.canNotify('new_system_message')) return;
      if (!isSystem && !this.canNotify('new_user_message')) return;

      const other = this.ctx.playerok.getChatOtherUser(event.chat);
      const blacklisted = !isSystem && this.ctx.blacklist.isBlacklisted(other?.username);

      const parts: string[] = [];
      if (event.message.images?.length) {
        parts.push(
          event.message.images
            .map(
              (img, i) =>
                `<a href="${escapeHtml(img.url).replace(/"/g, '&quot;')}">*Изображение ${i + 1}*</a>`,
            )
            .join(', '),
        );
      }
      if (event.message.text) {
        parts.push(escapeHtml(event.message.text.trim()));
      }
      const bodyText = parts.join(' ') || '<i>Без текста</i>';

      const isReadOnlyChannel =
        event.chat.type === ChatTypes.NOTIFICATIONS ||
        (Boolean(this.ctx.playerok.account?.systemChatId) &&
          event.chat.id === this.ctx.playerok.account?.systemChatId);
      const historyBtn = { text: '📜 Больше сообщений', callbackData: `chat:view:${event.chat.id}` };
      const readBtn = { text: '✓ Прочитано', callbackData: `chat:read:${event.chat.id}` };
      const rows = [
        isReadOnlyChannel
          ? [historyBtn, readBtn]
          : [
              { text: '💬 Ответить', callbackData: `chat:reply:${event.chat.id}` },
              historyBtn,
            ],
      ];
      if (!isReadOnlyChannel) {
        const quickReplies = this.ctx.storage
          .getFastReplies()
          .slice(0, 2)
          .map((fr, idx) => ({
            text: `⚡ ${fr.name.slice(0, 16)}`,
            callbackData: `chat:fr:${event.chat.id}:${idx}`,
          }));
        rows.push([...quickReplies, readBtn]);
      }

      const images = event.message.images?.length
        ? event.message.images.map((img) => ({ url: img.url, filename: img.filename ?? null }))
        : undefined;

      await this.emitNotification({
        eventKey: isSystem ? 'new_system_message' : 'new_user_message',
        title: `${blacklisted ? '🚫 ' : ''}💬 Новое сообщение в <a href="https://playerok.com/chats/${event.chat.id}">чате</a>${blacklisted ? ' (покупатель в ЧС)' : ''}`,
        body: `<b>${escapeHtml(event.message.user.username)}:</b> <blockquote>${bodyText}</blockquote>`,
        buttons: rows,
        ...(images ? { images } : {}),
      });
    });

    this.on('playerok/new-deal', async (event) => {
      if (event.deal.user.id === this.ctx.playerok.account?.id) return;
      if (this.ctx.blacklist.isBlacklisted(this.ctx.playerok.getDealUsername(event))) return;
      if (!this.canNotify('new_deal')) return;

      await this.emitNotification({
        eventKey: 'new_deal',
        title: `📋 Новая <a href="https://playerok.com/deal/${event.deal.id}">сделка</a>`,
        body: [
          `<b>👤 Покупатель:</b> ${escapeHtml(event.deal.user.username)}`,
          `<b>🛍️ Товар:</b> ${escapeHtml(event.deal.item.name || '-')}`,
          `<b>💰 Сумма:</b> ${event.deal.item.price}₽`,
        ].join('\n'),
        buttons: [
          [
            { text: '✅ Подтвердить', callbackData: `deal:confirm:${event.deal.id}` },
            { text: '📦 Возврат', callbackData: `deal:refund:${event.deal.id}` },
          ],
          [{ text: '💬 Чат', callbackData: `chat:view:${event.chat.id}` }],
        ],
      });
    });

    this.on('deal/blacklisted', async ({ event, reason, refunded }) => {
      if (!this.ctx.storage.getConfig().playerok.notifications.enabled) return;
      await this.emitNotification({
        eventKey: 'new_deal',
        title: `🚫 <a href="https://playerok.com/deal/${event.deal.id}">Сделка</a> от покупателя из ЧС`,
        body: [
          `<b>👤 Покупатель:</b> ${escapeHtml(event.deal.user.username)}`,
          `<b>📝 Причина ЧС:</b> ${escapeHtml(reason)}`,
          `<b>🛍️ Товар:</b> ${escapeHtml(event.deal.item.name || '-')}`,
          `<b>💰 Сумма:</b> ${event.deal.item.price}₽`,
          '',
          refunded
            ? '📦 Сделка автоматически возвращена'
            : '⚠️ Автоматизация не обрабатывала сделку — решите вручную',
        ].join('\n'),
        buttons: [
          ...(refunded
            ? []
            : [[{ text: '📦 Оформить возврат', callbackData: `deal:refund:${event.deal.id}` }]]),
          [{ text: '💬 Чат', callbackData: `chat:view:${event.chat.id}` }],
        ],
      });
    });

    this.on('playerok/new-review', async (event) => {
      if (event.deal.user.id === this.ctx.playerok.account?.id) return;
      if (!this.canNotify('new_review') || !event.deal.review) return;

      const r = event.deal.review;
      const cfg = this.ctx.storage.getConfig();
      const allowedRatings = cfg.playerok.notifications.review_ratings;
      const rating = Math.round(Number(r.rating ?? 5));
      if (Array.isArray(allowedRatings) && !allowedRatings.includes(rating)) return;

      const text = r.text ? `<blockquote>${escapeHtml(r.text)}</blockquote>` : '<i>Без текста</i>';
      await this.emitNotification({
        eventKey: 'new_review',
        title: `🌟 Новый отзыв в <a href="https://playerok.com/deal/${event.deal.id}">сделке</a>`,
        body: [
          `<b>👤 Оставил:</b> ${escapeHtml(r.creator.username)}`,
          `<b>✨ Оценка:</b> ${'⭐'.repeat(r.rating)}`,
          `<b>🏷️ Текст:</b> ${text}`,
        ].join('\n'),
        buttons: [[{ text: '💬 Ответить', callbackData: `chat:reply:${event.chat.id}` }]],
      });
    });

    this.on('playerok/deal-has-problem', async (event) => {
      if (event.deal.user.id === this.ctx.playerok.account?.id) return;
      if (!this.canNotify('new_problem')) return;

      await this.emitNotification({
        eventKey: 'new_problem',
        title: `⚠️ Новая проблема в <a href="https://playerok.com/deal/${event.deal.id}">сделке</a>`,
        body: [
          `<b>👤 Покупатель:</b> ${escapeHtml(event.deal.user.username)}`,
          `<b>🛍️ Товар:</b> ${escapeHtml(event.deal.item.name)}`,
        ].join('\n'),
        buttons: [
          [{ text: '📦 Возврат', callbackData: `deal:refund:${event.deal.id}` }],
          [{ text: '💬 Чат', callbackData: `chat:view:${event.chat.id}` }],
        ],
      });
    });

    this.on('playerok/deal-status-changed', async (event) => {
      if (event.deal.user.id === this.ctx.playerok.account?.id) return;
      if (!this.canNotify('deal_status_changed')) return;

      const label = DEAL_STATUS_RU[event.deal.status] ?? event.deal.status;
      await this.emitNotification({
        eventKey: 'deal_status_changed',
        title: `🔃 Статус <a href="https://playerok.com/deal/${event.deal.id}">сделки</a> изменился на «${label}»`,
        buttons: [[{ text: '📋 Открыть сделку', callbackData: `deal:view:${event.deal.id}` }]],
      });
    });

    this.on('item/restored', async (info) => {
      if (!this.canNotify('item_restored')) return;
      const lines: string[] = [];
      if (info.dataReplacedRemaining !== undefined) {
        lines.push(`🔄 Данные товара заменены\n💽 Осталось данных: ${info.dataReplacedRemaining}`);
      }
      if (!info.oldRemoved) {
        lines.push('⚠️ Старый товар не удалился — удалите вручную');
      }
      await this.emitNotification({
        eventKey: 'item_restored',
        title: `${info.recreated ? '🆕' : '♻️'} Товар <a href="https://playerok.com/products/${encodeURIComponent(info.slug)}">«${escapeHtml(info.name)}»</a> ${info.recreated ? 'пересоздан' : 'восстановлен'} (${info.isPremium ? 'премиум' : 'бесплатный'})`,
        body: lines.join('\n') || undefined,
      });
    });

    this.on('item/bumped', async (info) => {
      if (!this.canNotify('item_bumped')) return;
      await this.emitNotification({
        eventKey: 'item_bumped',
        title: `⬆️ Товар <a href="https://playerok.com/products/${encodeURIComponent(info.slug)}">«${escapeHtml(info.name)}»</a> поднят${info.reason ? ` (${escapeHtml(info.reason)})` : ''}. Позиция: ${info.previousPosition ?? '?'} → 1`,
      });
    });

    this.on('withdrawal/requested', async (info) => {
      if (!this.canNotify('withdrawal_requested')) return;
      await this.emitNotification({
        eventKey: 'withdrawal_requested',
        title: `💳 Транзакция на вывод ${info.amount}₽ успешно создана (${escapeHtml(info.provider)})`,
      });
    });
  }
}

export const notificationsPlugin = NotificationsPlugin;
