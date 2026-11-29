/**
 * Плагин «Умные чаты и помощник оператора» для веб-панели PlayerOK Harness.
 *
 * Взаимодействует с отдельной страницей чатов `/chats`:
 * - Добавляет виджет на «Обзор»
 * - Корректно отличает личные чаты покупателей от системных уведомлений PlayerOK и чата поддержки
 * - Автоматически закрепляет чаты с проблемами и покупателями из ЧС
 * - Подкрашивает чаты по контексту, добавляет бейджи, заметки, VIP-аналитику и вспомогательные тексты
 */

export const meta = {
  id: 'admin-chats',
  name: 'Умные чаты и помощник оператора',
  version: '1.0.0',
  description: 'Авто-закрепление, цветовая разметка, заметки, VIP-аналитика и вспомогательные тексты в чатах',
  authors: 'PlayerOK Harness',
};

export default class AdminChatsPlugin {
  static meta = meta;
  static inject = ['playerok', 'extensions'];

  constructor(ctx) {
    this.ctx = ctx;
    this.log = ctx.logger('plugin.admin-chats');
    this.manualPins = new Set();
    this.onStart();
  }

  onStart() {
    const ext = this.ctx.get('extensions', false);
    if (!ext) return;

    ext.registerWebWidget(this.ctx, {
      pluginId: meta.id,
      id: 'chats-overview',
      title: 'Умные чаты',
      order: 15,
      render: () => {
        const unread = this.ctx.playerok?.account?.unreadChatsCounter ?? 0;
        const helpers = typeof ext.listChatHelperTexts === 'function' ? ext.listChatHelperTexts().length : 0;
        return {
          summary: 'Чаты PlayerOK вынесены в отдельный раздел «Чаты» (/chats) с авто-цветами, закрепами и подсказками.',
          metrics: {
            Непрочитанных: unread,
            Закреплено: this.manualPins.size,
            Подсказок: helpers,
          },
        };
      },
    });

    if (typeof ext.registerChatHelperText === 'function') {
      const helpers = [
        {
          id: 'greet',
          label: '👋 Приветствие',
          text: 'Привет, {user.username}! Сейчас проверю заказ и всё подскажу.',
          category: 'Базовые',
          order: 10,
        },
        {
          id: 'sent',
          label: '📦 Товар выдан',
          text: 'Товар отправлен, {user.username}! Пожалуйста, проверьте данные по заказу и подтвердите выполнение 🙏',
          category: 'Выдача',
          order: 20,
        },
        {
          id: 'wait',
          label: '⏳ Подождите 5–10 мин',
          text: 'Заказ принят в работу, {user.username}! Потребуется 5–10 минут — сразу напишу вам.',
          category: 'Ожидание',
          order: 30,
        },
        {
          id: 'review',
          label: '⭐ Просьба об отзыве',
          text: 'Спасибо за покупку, {user.username}! Буду очень благодарен за отзыв о сделке ⭐',
          category: 'Завершение',
          order: 40,
        },
        {
          id: 'problem-help',
          label: '🛟 Решим проблему',
          text: 'Здравствуйте, {user.username}! Опишите, пожалуйста, что именно пошло не так по заказу — помогу разобраться или сделаю замену.',
          category: 'Поддержка',
          order: 50,
        },
      ];
      for (const h of helpers) {
        ext.registerChatHelperText(this.ctx, { ...h, pluginId: meta.id });
      }
    }

    if (typeof ext.registerChatEnricher === 'function') {
      ext.registerChatEnricher(this.ctx, {
        pluginId: meta.id,
        id: 'smart-chat-context',
        priority: 50,
        enrich: (chat) => {
          const acc = this.ctx.playerok?.account;
          const myId = acc?.id;

          if (chat.type === 'NOTIFICATIONS' || (acc?.systemChatId && chat.id === acc.systemChatId)) {
            return {
              color: 'gray',
              badges: [{ label: '📢 Уведомления', tone: 'neutral' }],
              tags: ['система'],
              note: 'Системный канал новостей и рассылок PlayerOK.',
              priority: 40,
            };
          }

          if (chat.type === 'SUPPORT' || (acc?.supportChatId && chat.id === acc.supportChatId)) {
            const unreadSup = Number(chat.unreadMessagesCounter ?? 0) > 0;
            return {
              color: 'teal',
              badges: [
                { label: '🛡️ Поддержка', tone: 'info' },
                ...(unreadSup ? [{ label: '📩 Ответ поддержки', tone: 'warn' }] : []),
              ],
              tags: ['поддержка'],
              note: 'Официальный диалог со службой поддержки PlayerOK.',
              priority: 40,
            };
          }

          const other =
            chat.users?.find((u) => u.id && u.id !== myId) ??
            (chat.lastMessage?.user?.id && chat.lastMessage.user.id !== myId
              ? chat.lastMessage.user
              : null);
          const username = other?.username ?? '';
          const blData = this.ctx.storage.get('blacklist');
          const blEntry =
            username && blData?.users
              ? blData.users[username.toLowerCase()] ?? blData.users[username]
              : null;

          const orders = Object.values(this.ctx.storage.get('cached_orders') ?? {});
          const buyerOrders = username
            ? orders.filter((o) => String(o.username ?? '').toLowerCase() === username.toLowerCase())
            : [];
          const totalSpent = buyerOrders.reduce((accSum, o) => accSum + (Number(o.price) || 0), 0);

          const deals = Array.isArray(chat.deals) ? chat.deals : [];
          const hasProblem = deals.some((d) => d.hasProblem || d.status === 'PROBLEM');
          const hasPaid = deals.some((d) => d.status === 'PAID');
          const lastIsMine = Boolean(myId && chat.lastMessage?.user?.id === myId);
          const needsReply = Number(chat.unreadMessagesCounter ?? 0) > 0 && !lastIsMine;

          const badges = [];
          const tags = [];
          const helperTexts = [];
          const extraInfo = [];
          let pinned;
          let pinReason;
          let color;
          let note;

          if (buyerOrders.length > 0) {
            extraInfo.push({ label: 'Заказов в кэше', value: String(buyerOrders.length) });
            extraInfo.push({ label: 'Сумма покупок', value: `${Math.round(totalSpent)} ₽` });
          }

          if (blEntry) {
            color = 'red';
            pinned = true;
            pinReason = 'Покупатель в чёрном списке';
            badges.push({ label: '🚫 В ЧС', tone: 'danger' });
            tags.push('чс');
            note = `Покупатель в ЧС${blEntry.reason ? `: ${blEntry.reason}` : ''}`;
            helperTexts.push({
              id: 'bl-notice',
              label: '🚫 Объяснить причину ЧС',
              text: 'Здравствуйте, {user.username}. Ваш аккаунт находится в чёрном списке магазина.',
              category: 'Чёрный список',
            });
          } else if (hasProblem) {
            color = 'red';
            pinned = true;
            pinReason = 'Активная проблема в сделке';
            badges.push({ label: '⚠️ Проблема', tone: 'danger' });
            tags.push('проблема');
            note = 'Открыта спорная ситуация по сделке — ответьте в приоритете.';
            helperTexts.push({
              id: 'problem-replace',
              label: '🔄 Предложить замену',
              text: 'Здравствуйте, {user.username}! Проверил ваш заказ — сейчас подготовим замену и решим вопрос.',
              category: 'Проблема',
            });
          } else if (hasPaid) {
            color = 'green';
            badges.push({ label: '💳 Оплачен', tone: 'ok' });
            tags.push('оплачен');
          } else if (buyerOrders.length >= 2) {
            color = 'purple';
            badges.push({ label: `💎 VIP ×${buyerOrders.length}`, tone: 'info' });
            tags.push('vip');
            helperTexts.push({
              id: 'vip-bonus',
              label: '💎 Приветствие VIP-клиенту',
              text: 'Привет, {user.username}! Рад видеть вас снова — как постоянному покупателю сделаем всё максимально быстро 🙌',
              category: 'VIP',
            });
          } else if (needsReply) {
            color = 'blue';
          }

          if (needsReply) {
            badges.push({ label: '🔔 Ждёт ответа', tone: 'info' });
          }

          return {
            ...(pinned !== undefined ? { pinned, pinReason } : {}),
            ...(color ? { color } : {}),
            ...(note ? { note } : {}),
            badges,
            tags,
            helperTexts,
            extraInfo,
            priority: 50,
          };
        },
      });
    }

    if (typeof ext.registerChatAction === 'function') {
      ext.registerChatAction(this.ctx, {
        pluginId: meta.id,
        id: 'plugin-pin',
        label: '⭐ Приоритет плагина',
        tone: 'primary',
        order: 10,
        execute: ({ chatId, username }) => {
          if (this.manualPins.has(chatId)) {
            this.manualPins.delete(chatId);
            ext.clearChatDecoration(chatId, meta.id);
            return `Приоритет снят для ${username || chatId}`;
          }
          this.manualPins.add(chatId);
          ext.setChatDecoration(this.ctx, chatId, meta.id, {
            pinned: true,
            pinReason: 'Отмечен приоритетным через плагин',
            color: 'amber',
            badges: [{ label: '⭐ В фокусе', tone: 'warn' }],
            priority: 90,
          });
          return `Чат ${username || chatId} закреплён и подсвечен янтарным`;
        },
      });

      ext.registerChatAction(this.ctx, {
        pluginId: meta.id,
        id: 'insert-template',
        label: '✍️ Быстрый шаблон',
        order: 20,
        execute: ({ username }) => ({
          insertText: `Здравствуйте, ${username || '{user.username}'}! Проверяю ваш запрос, скоро вернусь с ответом.`,
          message: 'Шаблон подставлен в поле сообщения',
          refresh: false,
        }),
      });

      ext.registerChatAction(this.ctx, {
        pluginId: meta.id,
        id: 'toggle-blacklist',
        label: '🚫 В ЧС / Из ЧС',
        tone: 'danger',
        confirm: 'Переключить статус чёрного списка для этого покупателя?',
        order: 30,
        when: (chat) => chat.type === 'PM',
        execute: ({ username }) => {
          const clean = String(username ?? '').trim();
          if (!clean) return 'Не удалось определить ник покупателя';
          const key = clean.toLowerCase();
          let added = false;
          this.ctx.storage.update('blacklist', (data) => {
            if (!data.users) data.users = {};
            if (data.users[key] || data.users[clean]) {
              delete data.users[key];
              delete data.users[clean];
              added = false;
            } else {
              data.users[key] = {
                username: clean,
                reason: 'Добавлен из раздела чатов',
                addedAt: new Date().toISOString(),
              };
              added = true;
            }
          });
          return added
            ? `Покупатель ${clean} добавлен в чёрный список`
            : `Покупатель ${clean} удалён из чёрного списка`;
        },
      });
    }

    this.ctx.on('playerok/deal-has-problem', (ev) => {
      try {
        ext.pinChat?.(this.ctx, ev.chat.id, meta.id, true, 'Открыта проблема по сделке');
        ext.setChatColor?.(this.ctx, ev.chat.id, meta.id, 'red');
      } catch (err) {
        this.log.warn(
          `Ошибка авто-разметки проблемного чата: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }
}
