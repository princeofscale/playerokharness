import { InlineKeyboard } from 'grammy';
import {
  bindingLinks,
  bindingTitle,
  escapeHtml,
  maskProxy,
  type AutoDeliveryRule,
  type BindingEntry,
  type BlacklistEntryWithUser,
  type BotConfig,
  type CustomCommandsSettings,
  type DataReplacementRule,
  type FastReply,
  type MessagesSettings,
  type MessageTemplate,
  type SbpBankMember,
  type VerifiedCard,
} from '@pkh/core';
import type { TrackedPosition } from '@pkh/plugin-automation';
import { fitCallback } from '../callbacks.js';
import type { BindingBucket, BindingStoreKey } from '../fsm.js';
import { appendPager, boolIcon, PAGE_SIZE, paginate, type RenderedView } from './shared.js';

export function renderNotificationsSettings(cfg: BotConfig): RenderedView {
  const n = cfg.playerok.notifications;
  const e = n.events;
  const ratings = Array.isArray(n.review_ratings) ? n.review_ratings : [1, 2, 3, 4, 5];
  const activeStars = ratings.length > 0 ? ratings.map((r) => `${r}⭐`).join(', ') : 'Никакие (откл.)';
  const text = [
    '<b>🔔 Настройки уведомлений</b>',
    '',
    `Статус: ${boolIcon(n.enabled)} ${n.enabled ? 'Включены' : 'Выключены'}`,
    `Чат уведомлений: <code>${escapeHtml(String(n.chat_id || 'Личные сообщения владельцев'))}</code>`,
    `Оценки отзывов: <b>${escapeHtml(activeStars)}</b>`,
  ].join('\n');

  const kb = new InlineKeyboard()
    .text(`${boolIcon(n.enabled)} Уведомления`, 'toggle:notif:enabled')
    .text('✏️ Чат ID', 'fsm:conn:notif_chat_id').row()
    .text(`${boolIcon(e.new_user_message)} Сообщения юзеров`, 'toggle:notif:new_user_message')
    .text(`${boolIcon(e.new_system_message)} Системные`, 'toggle:notif:new_system_message').row()
    .text(`${boolIcon(e.new_deal)} Новые сделки`, 'toggle:notif:new_deal')
    .text(`${boolIcon(e.deal_status_changed)} Статус сделки`, 'toggle:notif:deal_status_changed').row()
    .text(`${boolIcon(e.new_review)} Отзывы`, 'toggle:notif:new_review')
    .text(`${boolIcon(e.new_problem)} Проблемы`, 'toggle:notif:new_problem').row()
    .text(`${boolIcon(ratings.includes(1))} 1⭐`, 'toggle:notif_rating:1')
    .text(`${boolIcon(ratings.includes(2))} 2⭐`, 'toggle:notif_rating:2')
    .text(`${boolIcon(ratings.includes(3))} 3⭐`, 'toggle:notif_rating:3')
    .text(`${boolIcon(ratings.includes(4))} 4⭐`, 'toggle:notif_rating:4')
    .text(`${boolIcon(ratings.includes(5))} 5⭐`, 'toggle:notif_rating:5').row()
    .text(`${boolIcon(e.item_restored)} Восстановление`, 'toggle:notif:item_restored')
    .text(`${boolIcon(e.item_bumped)} Поднятие`, 'toggle:notif:item_bumped').row()
    .text(`${boolIcon(e.withdrawal_requested)} Вывод средств`, 'toggle:notif:withdrawal_requested').row()
    .text('⬅️ В меню', 'menu:main');
  return { text, keyboard: kb };
}

export function renderRestoreSettings(cfg: BotConfig): RenderedView {
  const r = cfg.playerok.auto_restore_items;
  const text = [
    '<b>♻️ Авто-восстановление товаров</b>',
    '',
    `Проданные: ${boolIcon(r.sold)} | Истёкшие: ${boolIcon(r.expired)}`,
    `Режим списка: ${r.all ? 'Все (кроме исключений)' : 'Только включённые'}`,
    `Бесплатные: ${boolIcon(r.free)} | Премиум: ${boolIcon(r.premium)}`,
    `Статус публикации: <b>${r.publish_status}</b>`,
    `Пересоздание (recreate): ${boolIcon(r.recreate)}`,
  ].join('\n');

  const kb = new InlineKeyboard()
    .text(`${boolIcon(r.sold)} Проданные`, 'toggle:restore:sold')
    .text(`${boolIcon(r.expired)} Истёкшие`, 'toggle:restore:expired').row()
    .text(`${boolIcon(r.all)} Все товары`, 'toggle:restore:all')
    .text(`${boolIcon(r.recreate)} Пересоздание`, 'toggle:restore:recreate').row()
    .text(`${boolIcon(r.free)} Бесплатные`, 'toggle:restore:free')
    .text(`${boolIcon(r.premium)} Премиум`, 'toggle:restore:premium').row()
    .text(`🔄 Статус: ${r.publish_status}`, 'toggle:restore:publish_status')
    .text('🔄 Замена данных', 'dr:list:0').row()
    .text('➕ Включённые', 'bind:auto_restore_items:included:0')
    .text('➖ Исключённые', 'bind:auto_restore_items:excluded:0').row()
    .text('▶️ Восстановить истёкшие сейчас', 'action:restore_expired').row()
    .text('⬅️ В меню', 'menu:main');
  return { text, keyboard: kb };
}

export function renderCompleteSettings(cfg: BotConfig): RenderedView {
  const c = cfg.playerok.auto_complete_deals;
  const text = [
    '<b>☑️ Авто-подтверждение сделок</b>',
    '',
    `Статус: ${boolIcon(c.enabled)} ${c.enabled ? 'Включено' : 'Выключено'}`,
    `Режим: ${c.all ? 'Все товары (кроме исключений)' : 'Только включённые'}`,
  ].join('\n');

  const kb = new InlineKeyboard()
    .text(`${boolIcon(c.enabled)} Авто-подтверждение`, 'toggle:complete:enabled')
    .text(`${boolIcon(c.all)} Для всех`, 'toggle:complete:all').row()
    .text('➕ Включённые', 'bind:auto_complete_deals:included:0')
    .text('➖ Исключённые', 'bind:auto_complete_deals:excluded:0').row()
    .text('⬅️ В меню', 'menu:main');
  return { text, keyboard: kb };
}

export function renderBumpSettings(cfg: BotConfig, positions: TrackedPosition[]): RenderedView {
  const b = cfg.playerok.auto_bump_items;
  const text = [
    '<b>⬆️ Авто-поднятие товаров</b>',
    '',
    `Статус: ${boolIcon(b.enabled)} | Режим: <b>${b.mode === 'position' ? 'По позиции' : 'По интервалу'}</b>`,
    `Интервал: <b>${b.interval}с</b> | Порог позиции: <b>${b.position}</b>`,
    `Кулдаун: <b>${b.cooldown}с</b> | Проверка позиций: <b>${b.check_interval}с</b>`,
    `Ночной режим: ${boolIcon(b.night.enabled)} (${b.night.time_from}–${b.night.time_to}, инт. ${b.night.interval}с, поз. ${b.night.position})`,
    `Охват: ${b.all ? 'Все премиум-товары' : 'Только включённые'}`,
    `Отслеживаемых позиций: <b>${positions.length}</b>`,
  ].join('\n');

  const kb = new InlineKeyboard()
    .text(`${boolIcon(b.enabled)} Авто-поднятие`, 'toggle:bump:enabled')
    .text(`🔀 Режим: ${b.mode}`, 'toggle:bump:mode').row()
    .text(`${boolIcon(b.all)} Все товары`, 'toggle:bump:all')
    .text(`${boolIcon(b.night.enabled)} Ночной режим`, 'toggle:bump:night').row()
    .text(`⏱ Инт: ${b.interval}с`, 'fsm:bump_num:interval')
    .text(`🎯 Поз: ${b.position}`, 'fsm:bump_num:position').row()
    .text(`❄️ Кулд: ${b.cooldown}с`, 'fsm:bump_num:cooldown')
    .text(`🔍 Чек: ${b.check_interval}с`, 'fsm:bump_num:check_interval').row()
    .text(`🌙 Инт: ${b.night.interval}с`, 'fsm:bump_num:night_interval')
    .text(`🌙 Поз: ${b.night.position}`, 'fsm:bump_num:night_position').row()
    .text(`🌙 С: ${b.night.time_from}`, 'fsm:bump_time:time_from')
    .text(`🌙 До: ${b.night.time_to}`, 'fsm:bump_time:time_to').row()
    .text('➕ Включённые', 'bind:auto_bump_items:included:0')
    .text('➖ Исключённые', 'bind:auto_bump_items:excluded:0').row()
    .text('📍 Позиции товаров', 'menu:bump_positions')
    .text('▶️ Поднять сейчас', 'action:bump_now').row()
    .text('⬅️ В меню', 'menu:main');
  return { text, keyboard: kb };
}

export function renderBindingsList(
  store: BindingStoreKey,
  bucket: BindingBucket,
  entries: BindingEntry[],
  page: number,
): RenderedView {
  const titles: Record<BindingStoreKey, string> = {
    auto_bump_items: 'Авто-поднятие',
    auto_restore_items: 'Авто-восстановление',
    auto_complete_deals: 'Авто-подтверждение',
  };
  const backTarget: Record<BindingStoreKey, string> = {
    auto_bump_items: 'menu:bump',
    auto_restore_items: 'menu:restore',
    auto_complete_deals: 'menu:complete',
  };
  const { slice, page: safePage, totalPages } = paginate(entries, page);
  const offset = safePage * PAGE_SIZE;

  const lines = slice.length
    ? slice.map((e, i) => `${offset + i + 1}. ${bindingLinks(e)}`)
    : ['<i>Список пуст.</i>'];

  const kb = new InlineKeyboard()
    .text('➕ Добавить (ссылка / ID / фраза)', `fsm:bind:${store}:${bucket}`).row();
  slice.forEach((e, i) => {
    const idx = offset + i;
    kb.text(`🗑 #${idx + 1} ${bindingTitle(e).slice(0, 22)}`, `bind_del:${store}:${bucket}:${idx}:${safePage}`).row();
  });
  appendPager(kb, safePage, totalPages, `bind:${store}:${bucket}`);
  kb.text('⬅️ Назад', backTarget[store]);

  return {
    text: `<b>${titles[store]} — ${bucket === 'included' ? 'Включённые' : 'Исключённые'} (${entries.length})</b>\n\n${lines.join('\n')}`,
    keyboard: kb,
  };
}

export function renderBumpPositions(positions: TrackedPosition[]): RenderedView {
  const lines = positions.length
    ? positions.map(
        (p) =>
          `• <a href="https://playerok.com/products/${encodeURIComponent(p.slug)}">${escapeHtml(p.name)}</a> — <b>#${p.position}</b> (streak: ${p.streak})`,
      )
    : ['<i>Нет отслеживаемых позиций. Запустите проверку в режиме position.</i>'];
  return {
    text: `<b>📍 Позиции товаров</b>\n\n${lines.join('\n')}`,
    keyboard: new InlineKeyboard()
      .text('🔄 Проверить позиции', 'action:check_positions').row()
      .text('⬅️ Назад', 'menu:bump'),
  };
}

export function renderWithdrawalSettings(cfg: BotConfig): RenderedView {
  const w = cfg.playerok.auto_withdrawal;
  const credsDetail =
    w.credentials_type === 'card'
      ? `Карта ID: <code>${escapeHtml(w.card_id || 'не выбрана')}</code>`
      : w.credentials_type === 'sbp'
        ? `СБП: <code>${escapeHtml(w.sbp_phone_number || '—')}</code> (банк: <code>${escapeHtml(w.sbp_bank_id || '—')}</code>)`
        : w.credentials_type === 'usdt'
          ? `USDT TRC20: <code>${escapeHtml(w.usdt_address || '—')}</code>`
          : 'Не настроен';

  const text = [
    '<b>💸 Авто-вывод средств</b>',
    '',
    `Статус: ${boolIcon(w.enabled)}`,
    `Интервал: <b>${w.interval}с</b>`,
    `Реквизиты: ${credsDetail}`,
    `Последний запуск: <code>${w.last_time || 'никогда'}</code>`,
  ].join('\n');

  const kb = new InlineKeyboard()
    .text(`${boolIcon(w.enabled)} Авто-вывод`, 'toggle:withdrawal:enabled')
    .text(`⏱ Инт: ${w.interval}с`, 'fsm:withdraw:interval').row()
    .text('💳 Карта РФ', 'withdraw:cards')
    .text('🏦 СБП', 'withdraw:sbp')
    .text('🪙 USDT', 'fsm:withdraw:usdt').row()
    .text('▶️ Запросить вывод сейчас', 'action:withdraw_now').row()
    .text('⬅️ В меню', 'menu:main');
  return { text, keyboard: kb };
}

export function renderWithdrawalCards(cards: VerifiedCard[]): RenderedView {
  const kb = new InlineKeyboard();
  for (const c of cards) {
    kb.text(
      `💳 ${c.cardFirstSix}****${c.cardLastFour} (${c.cardType ?? 'CARD'})`,
      fitCallback('withdraw:set_card', c.id),
    ).row();
  }
  kb.text('⬅️ Назад', 'menu:withdrawal');
  return {
    text: `<b>💳 Выберите верифицированную карту (${cards.length})</b>`,
    keyboard: kb,
  };
}

export function renderWithdrawalSbpBanks(banks: SbpBankMember[]): RenderedView {
  const kb = new InlineKeyboard();
  for (const b of banks.slice(0, 15)) {
    kb.text(`🏦 ${b.name}`, fitCallback('withdraw:set_sbp', b.id)).row();
  }
  kb.text('⬅️ Назад', 'menu:withdrawal');
  return {
    text: `<b>🏦 Выберите банк СБП (${banks.length})</b>`,
    keyboard: kb,
  };
}

export function renderOtherSettings(cfg: BotConfig): RenderedView {
  const p = cfg.playerok;
  const text = [
    '<b>🔧 Прочие настройки</b>',
    '',
    `Водяной знак: ${boolIcon(p.watermark.enabled)} <code>${escapeHtml(p.watermark.value)}</code>`,
    `Помечать чаты прочитанными: ${boolIcon(p.read_chat)}`,
    `Авто-возврат сделок из ЧС: ${boolIcon(p.blacklist.auto_refund)}`,
  ].join('\n');

  const kb = new InlineKeyboard()
    .text(`${boolIcon(p.watermark.enabled)} Водяной знак`, 'toggle:other:watermark')
    .text('✏️ Текст знака', 'fsm:edit_watermark').row()
    .text(`${boolIcon(p.read_chat)} Чтение чатов`, 'toggle:other:read_chat')
    .text(`${boolIcon(p.blacklist.auto_refund)} Авто-возврат ЧС`, 'toggle:other:bl_refund').row()
    .text('⬅️ В меню', 'menu:main');
  return { text, keyboard: kb };
}

export function renderConnectionSettings(cfg: BotConfig, dryRun: boolean): RenderedView {
  const pl = cfg.playerok.api;
  const tg = cfg.telegram.api;
  const text = [
    '<b>🛜 Соединение и API</b>',
    '',
    `Режим PlayerOK: <b>${dryRun ? 'DRY-RUN (Mock)' : 'GraphQL + WS'}</b>`,
    `Cookies PlayerOK: ${pl.cookies ? '✅ заданы' : '❌ не заданы'}`,
    `Прокси PlayerOK: <code>${pl.proxy ? maskProxy(pl.proxy) : 'нет'}</code>`,
    `Таймаут запросов: <b>${pl.requests_timeout}с</b>`,
    '',
    `Telegram API URL: <code>${escapeHtml(tg.custom_api_url || 'https://api.telegram.org')}</code>`,
    `Прокси Telegram: <code>${tg.proxy ? maskProxy(tg.proxy) : 'нет'}</code>`,
    `Пароль входа (legacy): ${cfg.telegram.bot.password ? '✅ задан' : 'не задан'}`,
  ].join('\n');

  const kb = new InlineKeyboard()
    .text('🍪 Cookies PlayerOK', 'fsm:conn:pl_cookies')
    .text('🌐 Прокси PlayerOK', 'fsm:conn:pl_proxy').row()
    .text(`⏱ Таймаут (${pl.requests_timeout}с)`, 'fsm:conn:pl_timeout').row()
    .text('☁️ TG API URL', 'fsm:conn:tg_api_url')
    .text('🌐 Прокси TG', 'fsm:conn:tg_proxy').row()
    .text('🔑 Пароль TG', 'fsm:conn:tg_password')
    .text('🔄 Переподключить', 'action:setup_launch').row()
    .text('⬅️ В меню', 'menu:main');

  return { text, keyboard: kb };
}

export function renderMessagesList(messages: MessagesSettings): RenderedView {
  const kb = new InlineKeyboard();
  for (const [key, tpl] of Object.entries(messages)) {
    kb.text(`${boolIcon(tpl.enabled)} ${tpl.label}`, `msg:view:${key}`).row();
  }
  kb.text('⬅️ В меню', 'menu:main');
  return {
    text: '<b>💬 Шаблоны сообщений на события</b>\n\nВыберите шаблон для настройки:',
    keyboard: kb,
  };
}

export function renderMessageDetail(key: string, tpl: MessageTemplate): RenderedView {
  const text = [
    `<b>${escapeHtml(tpl.label)}</b> (<code>${escapeHtml(key)}</code>)`,
    `Статус: ${boolIcon(tpl.enabled)}`,
    '',
    `<blockquote>${escapeHtml(tpl.text.join('\n') || '(пусто)')}</blockquote>`,
    '',
    '<i>Плейсхолдеры: {user.username}, {item.name}, {item.price}, {deal.id}, {review_rating}</i>',
  ].join('\n');

  const kb = new InlineKeyboard()
    .text(`${boolIcon(tpl.enabled)} Переключить`, `msg:toggle:${key}`)
    .text('✏️ Изменить текст', `fsm:edit_message:${key}`).row()
    .text('⬅️ К сообщениям', 'menu:messages');
  return { text, keyboard: kb };
}

export function renderCommandsList(commands: CustomCommandsSettings): RenderedView {
  const keys = Object.keys(commands);
  const lines = keys.length
    ? keys.map((k) => `• <code>${escapeHtml(k)}</code> → ${escapeHtml(commands[k].join(' / ').slice(0, 60))}`)
    : ['<i>Кастомных команд пока нет.</i>'];
  const kb = new InlineKeyboard().text('➕ Добавить команду', 'fsm:add_command').row();
  for (const k of keys.slice(0, 12)) {
    kb.text(`🗑 ${k}`, fitCallback('cmd:del', k)).row();
  }
  kb.text('⬅️ В меню', 'menu:main');
  return { text: `<b>❗ Кастомные команды (${keys.length})</b>\n\n${lines.join('\n')}`, keyboard: kb };
}

export function renderDeliveriesList(rules: AutoDeliveryRule[], page = 0): RenderedView {
  const { slice, page: safePage, totalPages } = paginate(rules, page);
  const offset = safePage * PAGE_SIZE;

  const lines = slice.length
    ? slice.map((r, idx) => {
        const title = bindingLinks(r);
        const stock = r.goods?.length ?? 0;
        const reserved = r.reserved?.length ?? 0;
        const counts = reserved > 0 ? `ост: ${stock}, в работе: ${reserved}` : `ост: ${stock}`;
        const kind = r.piece ? `📦 поштучно (${counts})` : '💬 сообщение';
        return `${offset + idx + 1}. ${title} — ${kind}`;
      })
    : ['<i>Правил авто-выдачи пока нет.</i>'];

  const kb = new InlineKeyboard().text('➕ Добавить правило', 'fsm:add_delivery').row();
  slice.forEach((r, idx) => {
    const absIdx = offset + idx;
    kb.text(`⚙️ #${absIdx + 1} ${bindingTitle(r).slice(0, 24)}`, `deliv:view:${absIdx}`).row();
  });
  appendPager(kb, safePage, totalPages, 'deliv:list');
  kb.text('⬅️ В меню', 'menu:main');
  return { text: `<b>🚀 Авто-выдача товаров (${rules.length})</b>\n\n${lines.join('\n')}`, keyboard: kb };
}

export function renderDeliveryDetail(index: number, rule: AutoDeliveryRule): RenderedView {
  const goods = rule.goods ?? [];
  const reserved = rule.reserved?.length ?? 0;
  const reservedSuffix = reserved > 0 ? ` · в работе: <b>${reserved}</b>` : '';
  const available = `Поштучных товаров: <b>${goods.length}</b>${reservedSuffix}`;
  const body = rule.piece
    ? `${available}\n${goods.slice(0, 5).map((g, i) => `${i + 1}. <code>${escapeHtml(g.slice(0, 48))}</code>`).join('\n') || '<i>Пусто</i>'}`
    : `Текст выдачи:\n<blockquote>${escapeHtml((rule.message ?? []).join('\n') || '(пусто)')}</blockquote>`;

  const text = [
    `<b>🚀 Правило авто-выдачи #${index + 1}</b>`,
    `Привязка: ${bindingLinks(rule)}`,
    `Режим: <b>${rule.piece ? '📦 Поштучная выдача' : '💬 Статичное сообщение'}</b>`,
    '',
    body,
  ].join('\n');

  const kb = new InlineKeyboard()
    .text(`🔀 Режим: ${rule.piece ? 'Поштучно' : 'Сообщение'}`, `deliv:toggle_piece:${index}`).row();
  if (rule.piece) {
    kb.text('➕ Добавить товары (текст/.txt)', `fsm:deliv_goods:${index}`)
      .text('🧹 Очистить товары', `deliv:clear_goods:${index}`).row();
  } else {
    kb.text('✏️ Изменить текст выдачи', `fsm:deliv_msg:${index}`).row();
  }
  kb.text('🗑 Удалить правило', `deliv:del:${index}`).row()
    .text('⬅️ К правилам', 'deliv:list:0');
  return { text, keyboard: kb };
}

export function renderDataReplacementList(rules: DataReplacementRule[], page = 0): RenderedView {
  const { slice, page: safePage, totalPages } = paginate(rules, page);
  const offset = safePage * PAGE_SIZE;

  const lines = slice.length
    ? slice.map(
        (r, i) =>
          `${offset + i + 1}. ${boolIcon(r.enabled)} ${bindingLinks(r)} — строк: <b>${r.data.length}</b> (разд: <code>${escapeHtml(r.separator)}</code>)`,
      )
    : ['<i>Правил замены данных пока нет.</i>'];

  const kb = new InlineKeyboard().text('➕ Добавить правило', 'fsm:add_dr').row();
  slice.forEach((r, i) => {
    const absIdx = offset + i;
    kb.text(`⚙️ #${absIdx + 1} ${bindingTitle(r).slice(0, 24)}`, `dr:view:${absIdx}`).row();
  });
  appendPager(kb, safePage, totalPages, 'dr:list');
  kb.text('⬅️ В меню', 'menu:main');
  return { text: `<b>🔄 Замена данных товара (${rules.length})</b>\n\n${lines.join('\n')}`, keyboard: kb };
}

export function renderDataReplacementDetail(index: number, rule: DataReplacementRule): RenderedView {
  const preview = rule.data
    .slice(0, 5)
    .map((line, i) => `${i + 1}. <code>${escapeHtml(line.slice(0, 48))}</code>`)
    .join('\n');

  const text = [
    `<b>🔄 Замена данных #${index + 1}</b>`,
    `Привязка: ${bindingLinks(rule)}`,
    `Статус: ${boolIcon(rule.enabled)} | Разделитель: <code>${escapeHtml(rule.separator)}</code>`,
    `Строк в запасе: <b>${rule.data.length}</b>`,
    '',
    preview || '<i>Данных нет</i>',
  ].join('\n');

  const kb = new InlineKeyboard()
    .text(`${boolIcon(rule.enabled)} Вкл/Выкл`, `dr:toggle:${index}`)
    .text(`✏️ Разд: ${rule.separator}`, `fsm:dr_sep:${index}`).row()
    .text('➕ Добавить строки (текст/.txt)', `fsm:dr_lines:${index}`)
    .text('🧹 Очистить строки', `dr:clear:${index}`).row()
    .text('🗑 Удалить правило', `dr:del:${index}`).row()
    .text('⬅️ К заменам', 'dr:list:0');
  return { text, keyboard: kb };
}

export function renderFastRepliesList(replies: FastReply[]): RenderedView {
  const lines = replies.length
    ? replies.map((r, i) => `${i + 1}. <b>${escapeHtml(r.name)}</b>: ${escapeHtml(r.text.join(' ').slice(0, 50))}`)
    : ['<i>Быстрых ответов пока нет.</i>'];
  const kb = new InlineKeyboard().text('➕ Добавить быстрый ответ', 'fsm:add_fast_reply').row();
  replies.slice(0, 12).forEach((r, idx) => {
    kb.text(`🗑 ${r.name.slice(0, 24)}`, `fr:del:${idx}`).row();
  });
  kb.text('⬅️ В меню', 'menu:main');
  return { text: `<b>⚡ Быстрые ответы (${replies.length})</b>\n\n${lines.join('\n')}`, keyboard: kb };
}

export function renderBlacklist(entries: BlacklistEntryWithUser[], page = 0): RenderedView {
  const { slice, page: safePage, totalPages } = paginate(entries, page);
  const lines = slice.length
    ? slice.map(
        (e) => `• <b>${escapeHtml(e.username)}</b>${e.reason ? ` — ${escapeHtml(e.reason)}` : ''}`,
      )
    : ['<i>Чёрный список пуст.</i>'];
  const kb = new InlineKeyboard().text('➕ Добавить в ЧС', 'fsm:add_blacklist').row();
  for (const e of slice) {
    kb.text(
      `✅ Убрать ${e.username}`,
      fitCallback('bl:del', e.username + ':' + safePage),
    ).row();
  }
  appendPager(kb, safePage, totalPages, 'bl:list');
  kb.text('⬅️ В меню', 'menu:main');
  return { text: `<b>🚫 Чёрный список (${entries.length})</b>\n\n${lines.join('\n')}`, keyboard: kb };
}
