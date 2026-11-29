import { InlineKeyboard } from 'grammy';
import {
  escapeHtml,
  VERSION,
  type InlineButton,
  type SetupProblem,
  type TelegramActionExtension,
} from '@pkh/core';
import { fitCallback } from '../callbacks.js';

export interface RenderedView {
  text: string;
  keyboard: InlineKeyboard;
}

export const PAGE_SIZE = 8;

export function paginate<T>(items: T[], page: number, pageSize = PAGE_SIZE): {
  slice: T[];
  page: number;
  totalPages: number;
} {
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * pageSize;
  return {
    slice: items.slice(start, start + pageSize),
    page: safePage,
    totalPages,
  };
}

export function appendPager(kb: InlineKeyboard, page: number, totalPages: number, prefix: string): void {
  if (totalPages <= 1) return;
  if (page > 0) kb.text('◀️', `${prefix}:${page - 1}`);
  kb.text(`${page + 1} / ${totalPages}`, 'noop');
  if (page < totalPages - 1) kb.text('▶️', `${prefix}:${page + 1}`);
  kb.row();
}

export function toGrammyKeyboard(rows?: InlineButton[][]): InlineKeyboard | undefined {
  if (!rows || rows.length === 0) return undefined;
  const kb = new InlineKeyboard();
  rows.forEach((row, idx) => {
    for (const btn of row) {
      if (btn.url) {
        kb.url(btn.text, btn.url);
      } else if (btn.callbackData) {
        kb.text(btn.text, btn.callbackData);
      }
    }
    if (idx < rows.length - 1) kb.row();
  });
  return kb;
}

export const boolIcon = (v: boolean) => (v ? '🟢' : '🔴');

export function renderSetupMode(problem: SetupProblem): RenderedView {
  const text = [
    '<b>🩺 Режим настройки PlayerOK Harness</b>',
    '',
    '⚠️ <b>Работа с PlayerOK приостановлена:</b>',
    `<blockquote>${escapeHtml(problem.text)}</blockquote>`,
    '',
    'Исправьте параметры подключения ниже и нажмите <b>«Проверить и запустить»</b>.',
  ].join('\n');

  const kb = new InlineKeyboard()
    .text('🍪 Указать Cookies', 'fsm:conn:pl_cookies')
    .text('🌐 Прокси PlayerOK', 'fsm:conn:pl_proxy').row()
    .text('🛜 Все параметры', 'menu:conn').row()
    .text('🧙 Интерактивный мастер', 'wiz:home').row()
    .text('🚀 Проверить и запустить', 'action:setup_launch').row()
    .text('🏠 В меню (без PlayerOK)', 'menu:main');

  return { text, keyboard: kb };
}

export function renderMainMenu(
  dryRun = false,
  setupProblem: SetupProblem | null = null,
  pluginActions: readonly TelegramActionExtension[] = [],
  watermarkEnabled = true,
): RenderedView {
  const modeBadge = setupProblem
    ? ' <i>(SETUP MODE ⚠️)</i>'
    : dryRun
      ? ' <i>(DRY-RUN)</i>'
      : '';
  const text = [
    `<b>🏠 PlayerOK Harness</b> v${VERSION}${modeBadge}`,
    'Ваш модульный бот-помощник для PlayerOK (Cordis 4 + TS)',
    ...(setupProblem ? ['', `⚠️ <i>PlayerOK: ${escapeHtml(setupProblem.text)}</i>`] : []),
  ].join('\n');

  const kb = new InlineKeyboard();
  if (setupProblem) {
    kb.text('🩺 Починить подключение PlayerOK', 'menu:setup').row();
  }
  kb.text('━━━ НАСТРОЙКИ ━━━', 'noop').row()
    .text('💬 Сообщения', 'menu:messages').text('❗ Команды', 'menu:commands').row()
    .text('🚀 Авто-выдача', 'deliv:list:0').text('⬆️ Авто-поднятие', 'menu:bump').row()
    .text('♻️ Восстановление', 'menu:restore').text('☑️ Подтверждение', 'menu:complete').row()
    .text('🔄 Замена данных', 'dr:list:0').text('💸 Авто-вывод', 'menu:withdrawal').row()
    .text('⚡ Быстрые ответы', 'menu:fast_replies').text('🔔 Уведомления', 'menu:notifications').row()
    .text('🚫 Чёрный список', 'bl:list:0').text('🔧 Прочее', 'menu:other').row()
    .text(`${boolIcon(watermarkEnabled)} Водяной знак`, 'toggle:main:watermark').row()
    .text('🛜 Соединение и API', 'menu:conn').text('🧙 Мастер', 'wiz:home').row()
    .text('━━━ УПРАВЛЕНИЕ ━━━', 'noop').row()
    .text('👤 Профиль', 'menu:profile').text('📊 Статистика', 'stats:day').row()
    .text('💬 Чаты', 'chats:page:0').text('📋 Сделки', 'deals:ALL:0').row()
    .text('🛍️ Товары', 'items:APPROVED:0').text('💳 Транзакции', 'txs:page:0').row()
    .text('🌟 Отзывы', 'reviews:0:0').row()
    .text('━━━ СИСТЕМА ━━━', 'noop').row()
    .text('🔌 Плагины', 'menu:modules').text('🗒️ Логи', 'menu:logs').row()
    .text('🔁 Очередь повторов', 'menu:retry_queue').text('🔃 Обновления', 'menu:updates').row()
    .text('🔑 Авторизации', 'menu:signed_users').text('🗂 Конфиги', 'menu:configs').row()
    .text('⚙️ Система', 'sys:menu').text('🌐 Открыть дашборд', 'web:open');
  if (pluginActions.length > 0) {
    kb.row().text('━━━ ПЛАГИНЫ ━━━', 'noop');
    for (let i = 0; i < pluginActions.length; i += 2) {
      kb.row();
      const left = pluginActions[i];
      if (left) kb.text(left.label, fitCallback('ext:run', `${left.pluginId}:${left.id}`));
      const right = pluginActions[i + 1];
      if (right) kb.text(right.label, fitCallback('ext:run', `${right.pluginId}:${right.id}`));
    }
  }
  return { text, keyboard: kb };
}
