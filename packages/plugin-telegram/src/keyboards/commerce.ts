import { InlineKeyboard } from 'grammy';
import {
  ChatTypes,
  escapeHtml,
  ItemDealStatuses,
  ItemStatuses,
  type AccountInfo,
  type CachedOrders,
  type Chat,
  type ChatMessage,
  type FastReply,
  type ItemDeal,
  type ItemProfile,
  type Review,
  type Transaction,
} from '@pkh/core';
import { computeOrdersStats, type StatsPeriod } from '@pkh/plugin-automation';
import { fitCallback } from '../callbacks.js';
import { appendPager, paginate, type RenderedView } from './shared.js';

export function renderProfile(account: AccountInfo | null): RenderedView {
  if (!account) {
    return {
      text: '<b>👤 Профиль PlayerOK</b>\n\n❌ Аккаунт не подключён.',
      keyboard: new InlineKeyboard().text('⬅️ В меню', 'menu:main'),
    };
  }
  const bal = account.profile.balance;
  const stats = account.profile.stats;
  const text = [
    '<b>👤 Профиль PlayerOK</b>',
    '',
    `Никнейм: <b>${escapeHtml(account.username)}</b>`,
    `ID: <code>${escapeHtml(account.id)}</code>`,
    `Рейтинг: <b>${account.profile.rating ?? '—'}⭐</b> (${account.profile.reviewsCount ?? 0} отзывов)`,
    bal
      ? [
          '',
          `💰 Баланс: <b>${bal.value}₽</b>`,
          `• Доступно: <b>${bal.available}₽</b> (к выводу: <b>${bal.withdrawable}₽</b>)`,
          `• В ожидании: <b>${bal.pendingIncome}₽</b> | Заморожено: <b>${bal.frozen}₽</b>`,
        ].join('\n')
      : '',
    stats
      ? [
          '',
          `📊 Продажи: всего <b>${stats.deals.outgoing.total}</b>, активных <b>${stats.deals.outgoing.total - stats.deals.outgoing.finished}</b>`,
          `🛒 Покупки: всего <b>${stats.deals.incoming.total}</b>, активных <b>${stats.deals.incoming.total - stats.deals.incoming.finished}</b>`,
        ].join('\n')
      : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    text,
    keyboard: new InlineKeyboard()
      .text('🔄 Обновить', 'action:refresh_profile').row()
      .text('⬅️ В меню', 'menu:main'),
  };
}

export function renderStats(
  orders: CachedOrders,
  period: StatsPeriod,
  topItems: Array<{ name: string; qty: number; revenue: number }> = [],
): RenderedView {
  const s = computeOrdersStats(orders, period);
  const titles: Record<StatsPeriod, string> = {
    day: 'за 24 часа',
    week: 'за 7 дней',
    month: 'за 30 дней',
    all: 'за всё время',
  };
  const lines = [
    `<b>📊 Статистика продаж (${titles[period]})</b>`,
    '',
    `Всего сделок: <b>${s.totalDeals}</b>`,
    `• Подтверждено: <b>${s.confirmedDeals}</b> (${s.confirmedAmount}₽)`,
    `• В процессе: <b>${s.pendingDeals}</b>`,
    `• Возвратов: <b>${s.refundedDeals}</b> (${s.refundedAmount}₽)`,
    `Общий оборот: <b>${s.grossAmount}₽</b>`,
  ];

  if (topItems.length > 0) {
    lines.push('', '<b>🏆 Топ товаров:</b>');
    topItems.forEach((item, index) => {
      lines.push(
        `${index + 1}. ${escapeHtml(item.name)} — ${item.qty} шт · <b>${item.revenue}₽</b>`,
      );
    });
  }

  const text = lines.join('\n');

  const kb = new InlineKeyboard()
    .text(period === 'day' ? '• 24ч •' : '24ч', 'stats:day')
    .text(period === 'week' ? '• Неделя •' : 'Неделя', 'stats:week')
    .text(period === 'month' ? '• Месяц •' : 'Месяц', 'stats:month')
    .text(period === 'all' ? '• Всё •' : 'Всё', 'stats:all').row()
    .text('⬅️ В меню', 'menu:main');
  return { text, keyboard: kb };
}

function resolveTgChatLabel(c: Chat, myId?: string, messages?: readonly ChatMessage[]): string {
  if (c.type === ChatTypes.NOTIFICATIONS) return '📢 Уведомления PlayerOK';
  const nonSelfUser =
    c.users.find((u) => u.id && u.id !== myId) ??
    messages?.slice().reverse().find((m) => m.user?.id && m.user.id !== myId)?.user ??
    (c.lastMessage?.user?.id && c.lastMessage.user.id !== myId ? c.lastMessage.user : undefined);
  if (c.type === ChatTypes.SUPPORT) {
    return nonSelfUser?.username ? `🛡️ Поддержка · ${nonSelfUser.username}` : '🛡️ Поддержка PlayerOK';
  }
  return nonSelfUser?.username ?? 'Собеседник';
}

export function renderChatsList(chats: Chat[], myId?: string, page = 0): RenderedView {
  const { slice, page: safePage, totalPages } = paginate(chats, page);
  const kb = new InlineKeyboard();
  for (const c of slice) {
    const label = resolveTgChatLabel(c, myId);
    const unread = c.unreadMessagesCounter ? ` (${c.unreadMessagesCounter})` : '';
    kb.text(`💬 ${label}${unread}`, fitCallback('chat:view', c.id)).row();
  }
  appendPager(kb, safePage, totalPages, 'chats:page');
  kb.text('⬅️ В меню', 'menu:main');
  return {
    text: `<b>💬 Чаты PlayerOK (${chats.length})</b>`,
    keyboard: kb,
  };
}

export function renderChatDetail(
  chat: Chat,
  messages: ChatMessage[],
  fastReplies: FastReply[],
  myId?: string,
  options: { isReadOnly?: boolean } = {},
): RenderedView {
  const sorted = [...messages].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
  const titleLabel = resolveTgChatLabel(chat, myId, sorted);
  const lines = sorted.slice(-15).map((m) => {
    const who = m.user.id === myId ? 'Вы' : m.user.username || 'Система';
    const imgBadge = m.images?.length ? `[📷×${m.images.length}] ` : '';
    return `<b>${escapeHtml(who)}:</b> ${imgBadge}${escapeHtml(m.text ?? '')}`;
  });
  const isReadOnly = Boolean(options.isReadOnly || chat.type === ChatTypes.NOTIFICATIONS);
  const headerLines = [`<b>💬 ${escapeHtml(titleLabel)}</b>`];
  if (isReadOnly) {
    headerLines.push('<i>ℹ️ Системный канал уведомлений — отправка сообщений отключена.</i>');
  }

  let bodyLines = lines.length ? lines : ['<i>Сообщений нет</i>'];
  while (bodyLines.length > 1 && [...headerLines, '', ...bodyLines].join('\n').length > 3800) {
    bodyLines = bodyLines.slice(1);
  }
  const text = [...headerLines, '', ...bodyLines].join('\n');

  const kb = new InlineKeyboard();
  if (!isReadOnly) {
    kb.text('✏️ Написать / отправить фото', fitCallback('chat:reply', chat.id)).row();
    fastReplies.slice(0, 4).forEach((fr, idx) => {
      kb.text(`⚡ ${fr.name.slice(0, 18)}`, fitCallback('chat:fr', chat.id + ':' + idx)).row();
    });
  }
  kb.text('🔄 Обновить', fitCallback('chat:view', chat.id))
    .text('✓ Прочитано', fitCallback('chat:read', chat.id))
    .row()
    .text('⬅️ К чатам', 'chats:page:0');
  return { text, keyboard: kb };
}

export function renderDealsList(deals: ItemDeal[], filter = 'ALL', page = 0, searchQuery = ''): RenderedView {
  const { slice, page: safePage, totalPages } = paginate(deals, page);
  const kb = new InlineKeyboard()
    .text(filter === 'ALL' ? '• Все •' : 'Все', 'deals:ALL:0')
    .text(filter === ItemDealStatuses.PAID ? '• PAID •' : 'PAID', `deals:${ItemDealStatuses.PAID}:0`)
    .text(filter === ItemDealStatuses.SENT ? '• SENT •' : 'SENT', `deals:${ItemDealStatuses.SENT}:0`)
    .text(filter === ItemDealStatuses.CONFIRMED ? '• OK •' : 'OK', `deals:${ItemDealStatuses.CONFIRMED}:0`)
    .row()
    .text('🔍 Поиск по нику', 'deals:search:0');
  if (searchQuery) {
    kb.text('❌ Сбросить поиск', 'deals:ALL:0');
  }
  kb.row();

  for (const d of slice) {
    kb.text(`📋 ${d.user.username} · ${d.item.price}₽ (${d.status})`, fitCallback('deal:view', d.id)).row();
  }
  appendPager(kb, safePage, totalPages, `deals:${filter}`);
  kb.text('⬅️ В меню', 'menu:main');
  const title = searchQuery
    ? `<b>📋 Сделки · поиск «${escapeHtml(searchQuery)}» (${deals.length})</b>`
    : `<b>📋 Сделки [${filter}] (${deals.length})</b>`;
  return { text: title, keyboard: kb };
}

export function renderDealDetail(deal: ItemDeal): RenderedView {
  const text = [
    `<b>📋 Сделка <code>${escapeHtml(deal.id)}</code></b>`,
    '',
    `Статус: <b>${deal.status}</b>`,
    `Покупатель: <b>${escapeHtml(deal.user.username)}</b>`,
    `Товар: <b>${escapeHtml(deal.item.name)}</b>`,
    `Сумма: <b>${deal.item.price}₽</b>`,
  ].join('\n');
  const kb = new InlineKeyboard()
    .text('✅ Подтвердить (SENT)', fitCallback('deal:confirm', deal.id))
    .text('📦 Возврат', fitCallback('deal:refund', deal.id)).row()
    .text('⬅️ К сделкам', 'deals:ALL:0');
  return { text, keyboard: kb };
}

export function renderItemsList(items: ItemProfile[], filter = 'APPROVED', page = 0): RenderedView {
  const { slice, page: safePage, totalPages } = paginate(items, page);
  const kb = new InlineKeyboard()
    .text(filter === ItemStatuses.APPROVED ? '• Актив •' : 'Актив', `items:${ItemStatuses.APPROVED}:0`)
    .text(filter === ItemStatuses.SOLD ? '• Продан •' : 'Продан', `items:${ItemStatuses.SOLD}:0`)
    .text(filter === ItemStatuses.EXPIRED ? '• Истёк •' : 'Истёк', `items:${ItemStatuses.EXPIRED}:0`)
    .text(filter === ItemStatuses.DRAFT ? '• Черн •' : 'Черн', `items:${ItemStatuses.DRAFT}:0`)
    .row();

  for (const it of slice) {
    kb.text(`🛍️ ${it.name.slice(0, 26)} · ${it.price}₽`, fitCallback('item:view', it.id)).row();
  }
  appendPager(kb, safePage, totalPages, `items:${filter}`);
  kb.text('⬅️ В меню', 'menu:main');
  return { text: `<b>🛍️ Товары [${filter}] (${items.length})</b>`, keyboard: kb };
}

export function renderItemDetail(item: ItemProfile): RenderedView {
  const text = [
    `<b>🛍️ ${escapeHtml(item.name)}</b>`,
    '',
    `ID: <code>${escapeHtml(item.id)}</code>`,
    `Цена: <b>${item.price}₽</b> (чистыми: ${item.rawPrice}₽)`,
    `Статус: <b>${item.status ?? '—'}</b> | Приоритет: <b>${item.priority ?? '—'}</b>`,
    `Позиция: <b>${item.sequence ?? '—'}</b>`,
  ].join('\n');
  const kb = new InlineKeyboard()
    .text('⬆️ Поднять', fitCallback('item:bump', item.id))
    .text('♻️ Восстановить', fitCallback('item:restore', item.id)).row()
    .text('⬅️ К товарам', 'items:APPROVED:0');
  return { text, keyboard: kb };
}

export function renderTransactionsList(txs: Transaction[], page = 0): RenderedView {
  const { slice, page: safePage, totalPages } = paginate(txs, page);
  const lines = slice.map(
    (t) => `• <b>${t.value}₽</b> (${t.operation} · ${t.status}) — <code>${t.createdAt.slice(0, 10)}</code>`,
  );
  const kb = new InlineKeyboard();
  appendPager(kb, safePage, totalPages, 'txs:page');
  kb.text('⬅️ В меню', 'menu:main');
  return {
    text: `<b>💳 Транзакции (${txs.length})</b>\n\n${lines.join('\n') || '<i>Пусто</i>'}`,
    keyboard: kb,
  };
}

export function renderReviewsList(reviews: Review[], ratingFilter = 0, page = 0): RenderedView {
  const { slice, page: safePage, totalPages } = paginate(reviews, page);
  const lines = slice.map((r) => {
    const stars = '⭐'.repeat(Math.max(1, Math.min(5, Math.round(r.rating || 5))));
    const snippet = (r.text || 'без текста').slice(0, 200);
    return `• ${stars} <b>${escapeHtml(r.creator?.username || 'Покупатель')}</b>: ${escapeHtml(snippet)}`;
  });
  const kb = new InlineKeyboard()
    .text(ratingFilter === 0 ? '• Все •' : 'Все', 'reviews:0:0')
    .text(ratingFilter === 5 ? '• 5⭐ •' : '5⭐', 'reviews:5:0')
    .text(ratingFilter === 4 ? '• 4⭐ •' : '4⭐', 'reviews:4:0')
    .text(ratingFilter === 1 ? '• 1⭐ •' : '1⭐', 'reviews:1:0')
    .row();
  appendPager(kb, safePage, totalPages, `reviews:${ratingFilter}`);
  kb.text('⬅️ В меню', 'menu:main');
  return {
    text: `<b>🌟 Отзывы (${reviews.length})</b>\n\n${lines.join('\n') || '<i>Отзывов нет</i>'}`,
    keyboard: kb,
  };
}
