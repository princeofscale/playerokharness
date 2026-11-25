import { InlineKeyboard } from 'grammy';
import {
  escapeHtml,
  VERSION,
  type BotConfig,
  type GitHubRelease,
  type LoadedPluginRecord,
  type PluginIntegrityResult,
} from '@pkh/core';
import type { RetryTask } from '@pkh/plugin-retry-queue';
import { fitCallback } from '../callbacks.js';
import {
  AUDIT_PAGE_SIZE,
  auditTimestampText,
  formatBytes,
  formatDuration,
  integrityHashPrefix,
  type AuditEntryView,
  type AuditOutcomeKind,
  type RuntimeHealthSnapshot,
} from '../system.js';
import { appendPager, boolIcon, type RenderedView } from './shared.js';

export function renderModulesList(plugins: LoadedPluginRecord[]): RenderedView {
  const kb = new InlineKeyboard()
    .text('➕ Установить плагин (.mjs/.js)', 'fsm:upload_plugin')
    .text('🧩 Расширения', 'ext:list').row();

  const lines = plugins.length
    ? plugins.map((p) => {
        const icon = p.error ? '❌' : p.enabled ? '🟢' : '⚪';
        return `${icon} <b>${escapeHtml(p.meta.name)}</b> v${escapeHtml(p.meta.version)}${p.error ? ` — ${escapeHtml(p.error)}` : ''}`;
      })
    : ['<i>Внешние плагины не установлены. Отправьте .mjs/.js файл или положите его в plugins/.</i>'];

  for (const p of plugins) {
    kb.text(`${p.enabled ? '🔴 Выкл' : '🟢 Вкл'} ${p.meta.name}`, fitCallback('mod:toggle', p.id))
      .text('🗑', fitCallback('mod:del', p.id))
      .row();
  }
  kb.text('⬅️ В меню', 'menu:main');
  return {
    text: `<b>🔌 Плагины Cordis (${plugins.length})</b>\n\n${lines.join('\n')}`,
    keyboard: kb,
  };
}

export function renderUpdatesMenu(cfg: BotConfig, latest: GitHubRelease | null, hasUpdate: boolean): RenderedView {
  const u = cfg.updates;
  const text = [
    '<b>🔃 Обновления</b>',
    '',
    `Текущая версия: <b>v${VERSION}</b>`,
    `Последний релиз GitHub: <b>${latest ? escapeHtml(latest.tagName) : 'не проверялся'}</b>${hasUpdate ? ' 🆕' : ''}`,
    `Уведомления о релизах: ${boolIcon(u.notify)} | Авто-обновление: ${boolIcon(u.auto_update)}`,
    ...(latest?.body ? ['', `<blockquote>${escapeHtml(latest.body.slice(0, 600))}</blockquote>`] : []),
  ].join('\n');

  const kb = new InlineKeyboard()
    .text(`${boolIcon(u.notify)} Уведомлять`, 'toggle:updates:notify')
    .text(`${boolIcon(u.auto_update)} Авто-обновление`, 'toggle:updates:auto_update').row()
    .text('🔄 Проверить релизы', 'action:check_updates').row();
  if (latest?.htmlUrl) {
    kb.url('🌐 Открыть релиз на GitHub', latest.htmlUrl).row();
  }
  kb.text('⬅️ В меню', 'menu:main');
  return { text, keyboard: kb };
}

export function renderLogs(lines: string[]): RenderedView {
  const snippet = lines.slice(-25).join('\n') || 'Логи пусты';
  const trimmed = snippet.length > 3500 ? snippet.slice(-3500) : snippet;
  return {
    text: `<b>🗒️ Последние логи</b>\n\n<pre>${escapeHtml(trimmed)}</pre>`,
    keyboard: new InlineKeyboard()
      .text('🔄 Обновить', 'menu:logs')
      .text('🧹 Очистить', 'logs:clear').row()
      .text('⬅️ В меню', 'menu:main'),
  };
}

export function renderSignedUsers(userIds: number[]): RenderedView {
  const lines = userIds.length
    ? userIds.map((id) => `• <code>${id}</code>`)
    : ['<i>Нет авторизованных пользователей.</i>'];
  const kb = new InlineKeyboard();
  for (const id of userIds) {
    kb.text(`❌ Удалить ${id}`, `auth:revoke:${id}`).row();
  }
  kb.text('⬅️ В меню', 'menu:main');
  return {
    text: `<b>🔑 Авторизованные пользователи (${userIds.length})</b>\n\n${lines.join('\n')}`,
    keyboard: kb,
  };
}

export function renderConfigsMenu(baseDir: string): RenderedView {
  return {
    text: `<b>🗂 Конфигурация и данные</b>\n\nКаталог хранения: <code>${escapeHtml(baseDir)}</code>`,
    keyboard: new InlineKeyboard()
      .text('📤 Выгрузить снимок конфига', 'cfg:export').row()
      .text('⬅️ В меню', 'menu:main'),
  };
}

export function renderRetryQueue(tasks: RetryTask[]): RenderedView {
  const pending = tasks.filter((t) => t.status === 'pending');
  const dead = tasks.filter((t) => t.status === 'dead');
  const processing = tasks.filter((t) => t.status === 'processing');

  const lines: string[] = [
    '<b>🔁 Очередь повторов и Dead-Letter Queue</b>',
    '',
    `В ожидании (pending): <b>${pending.length}</b>${processing.length > 0 ? ` | выполняется: <b>${processing.length}</b>` : ''} | Dead-Letter (DLQ): <b>${dead.length}</b>`,
  ];

  if (tasks.length === 0) {
    lines.push('', '<i>Очередь пуста — сбоев API нет.</i>');
  } else {
    lines.push('');
    for (const task of tasks.slice(0, 10)) {
      const icon = task.status === 'dead' ? '☠️' : task.status === 'processing' ? '⚙️' : '⏳';
      const errPreview = task.lastError ? ` — ${escapeHtml(task.lastError.slice(0, 70))}` : '';
      lines.push(
        `${icon} <code>${escapeHtml(task.id)}</code> · <b>${escapeHtml(task.kind)}</b> (${task.attempts}/${task.maxAttempts})${errPreview}`,
      );
    }
    if (tasks.length > 10) {
      lines.push(`<i>…и ещё ${tasks.length - 10} задач(и)</i>`);
    }
  }

  const kb = new InlineKeyboard()
    .text('▶️ Обработать сейчас', 'rq:run')
    .text('🔄 Обновить', 'menu:retry_queue').row();

  if (dead.length > 0) {
    kb.text(`♻️ Повторить все DLQ (${dead.length})`, 'rq:retry_dead')
      .text('🧹 Очистить DLQ', 'rq:clear_dead').row();
  }

  for (const task of tasks.slice(0, 6)) {
    if (task.status === 'dead') {
      kb.text(`♻️ ${task.id}`, fitCallback('rq:retry', task.id))
        .text(`🗑 ${task.id}`, fitCallback('rq:del', task.id)).row();
    } else {
      kb.text(`🗑 Удалить ${task.id}`, fitCallback('rq:del', task.id)).row();
    }
  }

  kb.text('⬅️ В меню', 'menu:main');
  return { text: lines.join('\n'), keyboard: kb };
}

const AUDIT_OUTCOME_ICON: Record<AuditOutcomeKind, string> = {
  ok: '✅',
  failed: '❌',
  skipped: '⏭️',
  unknown: '•',
};

const INTEGRITY_ICON: Record<PluginIntegrityResult['state'], string> = {
  ok: '🟢',
  mismatch: '🚨',
  missing: '⚠️',
  unknown: '❔',
};

const INTEGRITY_RANK: Record<PluginIntegrityResult['state'], number> = {
  mismatch: 0,
  missing: 1,
  unknown: 2,
  ok: 3,
};

export function renderSystemMenu(): RenderedView {
  const text = [
    '<b>⚙️ Система</b>',
    '',
    'Экран оператора: журнал действий бота, контроль файлов плагинов и состояние процесса.',
    'Всё открывается из Telegram — shell и веб-панель не нужны.',
  ].join('\n');

  const kb = new InlineKeyboard()
    .text('🗒️ Журнал аудита', 'sys:audit:0')
    .text('🔐 Целостность плагинов', 'sys:integrity').row()
    .text('📈 Состояние среды', 'sys:health').row()
    .text('⬅️ В меню', 'menu:main');
  return { text, keyboard: kb };
}

export function renderSystemNotice(title: string, reason: string): RenderedView {
  return {
    text: ['<b>⚠️ ' + escapeHtml(title) + '</b>', '', escapeHtml(reason)].join('\n'),
    keyboard: new InlineKeyboard()
      .text('⚙️ Система', 'sys:menu')
      .text('🏠 В меню', 'menu:main'),
  };
}

export function renderAuditLog(
  entries: AuditEntryView[],
  page = 0,
  hasMore = false,
  total: number | null = null,
): RenderedView {
  const totalPages =
    total !== null && total >= 0
      ? Math.max(1, Math.ceil(total / AUDIT_PAGE_SIZE))
      : page + (hasMore ? 2 : 1);
  const safePage = Math.max(0, Math.min(page, totalPages - 1));

  const lines = entries.length
    ? entries.map((entry) => {
        const actor = entry.actor ? ' · ' + escapeHtml(entry.actor) : '';
        const title = entry.title ? ' — ' + escapeHtml(entry.title) : '';
        const time = escapeHtml(auditTimestampText(entry.at));
        return (
          AUDIT_OUTCOME_ICON[entry.outcome] +
          ' <code>' + time + '</code> <b>' + escapeHtml(entry.action) + '</b>' + actor + title
        );
      })
    : ['<i>Записей пока нет.</i>'];

  const text = [
    '<b>🗒️ Журнал аудита</b>',
    ...(total !== null ? ['Всего записей: <b>' + total + '</b>'] : []),
    ...(entries.length ? ['<i>Время указано в UTC.</i>'] : []),
    '',
    ...lines,
    ...(totalPages > 1 ? ['', '<i>Страница ' + (safePage + 1) + ' из ' + totalPages + '</i>'] : []),
  ].join('\n');

  const kb = new InlineKeyboard();
  appendPager(kb, safePage, totalPages, 'sys:audit');
  kb.text('🧹 Очистить журнал', 'sys:audit_clear').row()
    .text('🔄 Обновить', 'sys:audit:' + safePage)
    .text('⚙️ Система', 'sys:menu').row();
  return { text, keyboard: kb };
}

export function renderAuditClearConfirm(total: number | null = null): RenderedView {
  const text = [
    '<b>🧹 Очистка журнала аудита</b>',
    '',
    total !== null ? 'Будет удалено записей: <b>' + total + '</b>.' : 'Будут удалены все записи журнала.',
    '⚠️ Действие необратимо: история действий бота исчезнет.',
  ].join('\n');

  const kb = new InlineKeyboard()
    .text('✅ Да, очистить', 'sys:audit_clear_yes')
    .text('⬅️ Отмена', 'sys:audit:0');
  return { text, keyboard: kb };
}

function integrityRow(result: PluginIntegrityResult): string {
  const icon = INTEGRITY_ICON[result.state] ?? '❔';
  const id = '<b>' + escapeHtml(result.id) + '</b>';
  const expected = '<code>' + escapeHtml(integrityHashPrefix(result.expected)) + '</code>';
  const actual = '<code>' + escapeHtml(integrityHashPrefix(result.actual)) + '</code>';
  if (result.state === 'ok') return icon + ' ' + id + ' — ok · ' + actual;
  if (result.state === 'mismatch') return icon + ' ' + id + ' — <b>MISMATCH</b> · ' + expected + ' ≠ ' + actual;
  if (result.state === 'missing') return icon + ' ' + id + ' — <b>файл не найден</b> · эталон ' + expected;
  return icon + ' ' + id + ' — <b>нет эталона</b> · сейчас ' + actual;
}

export function renderPluginIntegrity(results: PluginIntegrityResult[]): RenderedView {
  const counts: Record<PluginIntegrityResult['state'], number> = {
    ok: 0,
    mismatch: 0,
    missing: 0,
    unknown: 0,
  };
  for (const result of results) {
    const state = result.state;
    if (state in counts) counts[state] += 1;
  }
  const ordered = [...results].sort(
    (left, right) => (INTEGRITY_RANK[left.state] ?? 9) - (INTEGRITY_RANK[right.state] ?? 9),
  );

  const lines: string[] = [];
  if (counts.mismatch > 0) {
    lines.push(
      '🚨 <b>ОБНАРУЖЕНО НЕСОВПАДЕНИЕ ХЕША: ' + counts.mismatch + '</b>',
      '<blockquote>Файл плагина изменён после установки. Проверьте его и перезапустите бота до запуска торговли.</blockquote>',
      '',
    );
  }
  lines.push(
    'Проверено: <b>' + results.length + '</b> · ok <b>' + counts.ok + '</b> · mismatch <b>' + counts.mismatch +
      '</b> · missing <b>' + counts.missing + '</b> · unknown <b>' + counts.unknown + '</b>',
    '',
  );
  if (ordered.length === 0) {
    lines.push('<i>Внешних плагинов нет — проверять нечего.</i>');
  }
  for (const result of ordered) lines.push(integrityRow(result));

  return {
    text: ['<b>🔐 Целостность плагинов</b>', '', ...lines].join('\n'),
    keyboard: new InlineKeyboard()
      .text('🔄 Проверить снова', 'sys:integrity')
      .text('⚙️ Система', 'sys:menu'),
  };
}

export function renderRuntimeHealth(snapshot: RuntimeHealthSnapshot): RenderedView {
  const queue = snapshot.retryQueue;
  const text = [
    '<b>📈 Состояние среды</b>',
    '',
    'Аптайм: <b>' + formatDuration(snapshot.uptimeSec) + '</b>',
    'Node.js: <code>' + escapeHtml(snapshot.nodeVersion) + '</code> · ' + escapeHtml(snapshot.platform) + ' · PID ' + snapshot.pid,
    'Память: RSS <b>' + formatBytes(snapshot.rssBytes) + '</b> · heap <b>' + formatBytes(snapshot.heapUsedBytes) +
      '</b> из <b>' + formatBytes(snapshot.heapTotalBytes) + '</b>',
    'Плагины: <b>' + snapshot.pluginsEnabled + '/' + snapshot.pluginsTotal + '</b> активно',
    '',
    '<b>🔁 Очередь повторов</b>',
    queue
      ? 'pending <b>' + queue.pending + '</b>' +
        (queue.processing > 0 ? ' (в работе <b>' + queue.processing + '</b>)' : '') +
        ' · Dead-Letter <b>' + queue.dead + '</b>'
      : '<i>Сервис очереди повторов не подключён.</i>',
  ].join('\n');

  return {
    text,
    keyboard: new InlineKeyboard()
      .text('🔄 Обновить', 'sys:health')
      .text('⚙️ Система', 'sys:menu'),
  };
}
