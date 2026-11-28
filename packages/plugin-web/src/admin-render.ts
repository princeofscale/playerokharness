import { escapeHtml } from './render.js';
import type { AdminStateSnapshot } from './admin-controller.js';
import { WEB_UI_CSS, WEB_THEME_INIT, renderWebHeader, renderOperationsNav } from './ui-theme.js';

const SETTING_GROUPS = [
  {
    title: 'Магазин и товары',
    subtitle: 'Автоматические действия с лотами и заказами',
    settings: [
      ['auto_restore_sold', 'Проданные товары', 'Выставлять заново только новые продажи после запуска'],
      ['auto_restore_expired', 'Истёкшие товары', 'Обновлять недавно просроченные лоты (за последние 7 дней)'],
      ['auto_bump', 'Автоподнятие лотов', 'Поднимать премиум-лоты по расписанию или позиции'],
      ['auto_complete', 'Автоподтверждение сделок', 'Автоматически отмечать оплаченные заказы как отправленные'],
    ],
  },
  {
    title: 'Безопасность и каналы',
    subtitle: 'Защита, уведомления и способ управления',
    settings: [
      ['blacklist_auto_refund', 'Автовозврат из ЧС', 'Автоматически возвращать заказы от покупателей из ЧС'],
      ['telegram_enabled', 'Telegram-бот', 'Управление через Telegram (применится после перезапуска)'],
      ['notifications', 'Уведомления о событиях', 'Отправлять сообщения о сделках, чатах и ошибках'],
      ['strict_plugin_integrity', 'Проверка плагинов', 'Блокировать внешние плагины, если их код изменился'],
    ],
  },
] as const;

type Rule = AdminStateSnapshot['deliveryRules'][number];
type BlacklistEntry = AdminStateSnapshot['blacklist'][number];

function renderSettings(toggles: AdminStateSnapshot['toggles']): string {
  return SETTING_GROUPS.map(({ title, subtitle, settings }) => `<section class="adm-card-sub">
    <header class="adm-group-head">
      <h3>${title}</h3>
      <p>${subtitle}</p>
    </header>
    <div class="adm-switch-list">
      ${settings.map(([key, label, hint]) => {
        const on = Boolean(toggles[key]);
        return `<label class="adm-switch-row" for="toggle-${key}">
          <span class="adm-switch-copy">
            <strong>${label}</strong>
            <small>${hint}</small>
          </span>
          <span class="adm-switch-control">
            <input type="checkbox" switch id="toggle-${key}" class="adm-switch-input"
              data-action="toggle-setting" data-key="${key}"${on ? ' checked' : ''}>
            <span class="adm-switch-label" data-setting-state aria-hidden="true">${on ? 'Вкл' : 'Выкл'}</span>
          </span>
        </label>`;
      }).join('')}
    </div>
  </section>`).join('');
}

function renderTable(
  name: 'plugins' | 'rules' | 'blacklist',
  caption: string,
  headers: readonly string[],
  rows: string[],
  emptyMessage: string,
): string {
  return `<p class="adm-empty" data-empty${rows.length ? ' hidden' : ''}>${emptyMessage}</p>
  <div class="ui-scroll adm-table-wrap" data-table role="region" tabindex="0" aria-labelledby="${name}-caption"${rows.length ? '' : ' hidden'}>
    <table class="adm-table adm-table-${name}">
      <caption class="ui-sr-only" id="${name}-caption">${caption}</caption>
      <thead><tr>${headers.map((label) => `<th scope="col">${label}</th>`).join('')}</tr></thead>
      <tbody>${rows.join('')}</tbody>
    </table>
  </div>`;
}

function renderPluginRow(plugin: AdminStateSnapshot['plugins'][number]): string {
  const { id, name, version, enabled, error } = plugin;
  const verb = enabled ? 'Выключить' : 'Включить';
  return `<tr>
    <th scope="row"><strong>${escapeHtml(name)}</strong><code>${escapeHtml(id)}</code></th>
    <td class="adm-num" data-label="Версия">${escapeHtml(version)}</td>
    <td data-label="Статус"><span class="adm-pill" data-plugin-state data-tone="${error ? 'error' : enabled ? 'ok' : 'base'}">${error ? escapeHtml(error) : enabled ? 'Активен' : 'Выключен'}</span></td>
    <td data-label="Управление"><button type="button" class="adm-btn" data-action="toggle-plugin" data-id="${escapeHtml(id)}" aria-label="${verb} плагин ${escapeHtml(id)}">${verb}</button></td>
  </tr>`;
}

// A row without data is an inert template. The client fills it with textContent under the existing Trusted Types CSP.
function renderRuleRow(rule?: Rule): string {
  const number = rule ? rule.index + 1 : '';
  const stock = rule?.piece
    ? `${rule.stock}${rule.reserved > 0 ? ` (резерв: ${rule.reserved})` : ''}`
    : rule?.hasMessage ? 'задан' : 'пусто';
  return `<tr>
    <td class="adm-num" data-label="№" data-number>${number}</td>
    <th scope="row" data-label>${escapeHtml(rule?.label)}</th>
    <td data-label="Режим" data-mode>${rule?.piece ? 'Поштучно' : 'Сообщение'}</td>
    <td class="adm-num" data-label="Сток" data-stock>${stock}</td>
    <td data-label="Действие"><button type="button" class="adm-btn adm-danger" data-action="delete-rule" data-index="${rule?.index ?? ''}"
      data-confirm="Удалить правило авто-выдачи #${number}?" aria-label="Удалить правило #${number}: ${escapeHtml(rule?.label)}">Удалить</button></td>
  </tr>`;
}

function renderBlacklistRow(entry?: BlacklistEntry): string {
  const username = escapeHtml(entry?.username);
  return `<tr>
    <th scope="row" data-label>${username}</th>
    <td data-label="Причина" data-reason>${escapeHtml(entry?.reason || '—')}</td>
    <td data-label="Действие"><button type="button" class="adm-btn adm-danger" data-action="remove-blacklist" data-username="${username}"
      data-confirm="Убрать ${username} из чёрного списка?" aria-label="Убрать ${username} из чёрного списка">Убрать</button></td>
  </tr>`;
}

function renderFeedback(hasRefresh = false): string {
  return `<div class="adm-feedback"><p role="status" aria-atomic="true" data-status></p>${hasRefresh
    ? '<button type="button" class="adm-btn" data-refresh hidden>Обновить раздел</button>'
    : ''}</div>`;
}

const ADMIN_CSS = `
  .adm-hero {
    display: flex; flex-wrap: wrap; align-items: flex-end; justify-content: space-between;
    gap: 1rem 1.5rem; margin-block-end: 1.25rem;
  }
  .adm-hero h1 { margin: 0; font-size: clamp(1.6rem, 1.25rem + 1.2vw, 2.25rem); font-weight: 700; letter-spacing: -.025em; }
  .adm-hero p { margin: .35rem 0 0; color: var(--muted); max-width: 58ch; }
  .adm-chips { display: flex; flex-wrap: wrap; gap: .45rem; align-items: center; }
  .adm-chip {
    display: inline-flex; align-items: center; gap: .4rem; min-block-size: 2rem;
    padding: .2rem .65rem; border: 1px solid var(--line); border-radius: 999px;
    background: var(--surface); color: var(--muted); font-size: .8rem; font-weight: 560; text-decoration: none;
  }
  .adm-chip strong { color: var(--text); font-weight: 660; }
  .adm-chip-btn { cursor: pointer; }
  .adm-chip-btn:hover, a.adm-chip:hover { border-color: var(--accent); color: var(--accent-ink); background: var(--accent-soft); }

  .adm-tabs {
    display: flex; flex-wrap: wrap; gap: .4rem; margin-block-end: 1.25rem;
    padding: .35rem; border: 1px solid var(--line); border-radius: .75rem; background: var(--surface);
  }
  .adm-tabs a {
    display: inline-flex; align-items: center; gap: .4rem; min-block-size: 2.25rem;
    padding: .3rem .75rem; border-radius: .5rem; color: var(--muted);
    font-size: .875rem; font-weight: 620; text-decoration: none;
  }
  .adm-tabs a:hover { color: var(--text); background: var(--subtle); }
  .adm-tab-badge {
    padding: .05rem .42rem; border-radius: 999px; background: var(--subtle);
    color: var(--muted); font-size: .75rem; font-variant-numeric: tabular-nums;
  }

  .adm-stack { display: grid; gap: 1.15rem; }
  .adm-stack :where(h2, h3, p, dl, dd) { margin: 0; }
  .adm-section {
    min-width: 0; padding: clamp(1rem, 2.2vw, 1.4rem);
    border: 1px solid var(--line); border-radius: .85rem; background: var(--surface);
  }
  .adm-section-head {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: .5rem 1rem; margin-block-end: 1rem;
  }
  .adm-section-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: .4rem .65rem; }
  .adm-section-head h2 { font-size: 1.125rem; font-weight: 680; line-height: 1.25; }
  .adm-count {
    padding: .1rem .5rem; border-radius: 999px; background: var(--subtle);
    color: var(--muted); font-size: .78rem; font-weight: 620; font-variant-numeric: tabular-nums;
  }

  .adm-section[data-workflow="controls"] { container: adm-controls / inline-size; }
  .adm-groups { display: grid; gap: 1rem; }
  @container adm-controls (min-width: 44rem) {
    .adm-groups { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  .adm-card-sub {
    display: grid; align-content: start; gap: .35rem; padding: .95rem 1rem;
    border: 1px solid var(--line); border-radius: .7rem; background: var(--bg);
  }
  .adm-group-head { padding-block-end: .55rem; border-block-end: 1px solid var(--line); }
  .adm-group-head h3 { font-size: .95rem; font-weight: 680; }
  .adm-group-head p { margin-block-start: .15rem; color: var(--muted); font-size: .8rem; }

  .adm-switch-list { display: grid; }
  .adm-switch-row {
    display: flex; align-items: center; justify-content: space-between; gap: .85rem;
    min-block-size: 3.3rem; padding: .55rem .25rem; border-block-end: 1px solid var(--line);
    cursor: pointer; border-radius: .45rem;
  }
  .adm-switch-row:last-child { border-block-end: 0; }
  .adm-switch-row:hover { background: var(--subtle); }
  .adm-switch-copy { display: grid; gap: .12rem; min-inline-size: 0; }
  .adm-switch-copy strong { font-size: .9rem; font-weight: 620; line-height: 1.25; }
  .adm-switch-copy small { color: var(--muted); font-size: .79rem; line-height: 1.3; }
  .adm-switch-control { display: inline-flex; align-items: center; gap: .45rem; flex: none; }
  .adm-switch-label { min-inline-size: 2.35rem; text-align: end; font-size: .78rem; font-weight: 640; color: var(--muted); }
  .adm-switch-row:has(.adm-switch-input:checked) .adm-switch-label { color: var(--ok); }

  .adm-switch-input {
    accent-color: var(--ok); margin: 0; cursor: pointer; inline-size: 2.5rem; block-size: 1.45rem;
  }
  /* Custom pill switch fallback when browser lacks native <input type="checkbox" switch> */
  :root[data-custom-switch="1"] .adm-switch-input {
    appearance: none; -webkit-appearance: none; position: relative;
    inline-size: 2.65rem; block-size: 1.5rem; border-radius: 999px;
    background: var(--line); border: 1px solid var(--input-border);
    transition: background-color .16s ease, border-color .16s ease;
  }
  :root[data-custom-switch="1"] .adm-switch-input::after {
    content: ""; position: absolute; inset-block-start: 2px; inset-inline-start: 2px;
    inline-size: 1.12rem; block-size: 1.12rem; border-radius: 50%;
    background: var(--surface); box-shadow: 0 1px 2px rgb(0 0 0 / 25%);
    transition: transform .16s ease;
  }
  :root[data-custom-switch="1"] .adm-switch-input:checked {
    background: var(--ok); border-color: var(--ok);
  }
  :root[data-custom-switch="1"] .adm-switch-input:checked::after {
    transform: translateX(1.12rem);
  }
  .adm-switch-input:disabled { opacity: .55; cursor: default; }

  .adm-drawer {
    margin-block-end: .9rem; border: 1px solid var(--line); border-radius: .7rem; background: var(--bg);
  }
  .adm-drawer summary {
    display: flex; align-items: center; gap: .45rem; min-block-size: 2.65rem;
    padding: .45rem .85rem; cursor: pointer; font-size: .875rem; font-weight: 640; color: var(--accent-ink);
  }
  .adm-drawer summary:hover { background: var(--subtle); border-radius: .65rem; }
  .adm-drawer[open] summary { border-block-end: 1px solid var(--line); border-end-start-radius: 0; border-end-end-radius: 0; }
  .adm-form { display: grid; gap: .75rem; padding: .9rem; }
  .adm-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); align-items: start; gap: .7rem .95rem; }
  .adm-field { display: grid; gap: .25rem; min-width: 0; }
  .adm-field label { font-size: .85rem; font-weight: 620; }
  .adm-field input {
    min-width: 0; width: 100%; min-block-size: 2.45rem; padding: .4rem .65rem;
    border: 1px solid var(--input-border); border-radius: .5rem; background: var(--surface); color: var(--text);
  }
  .adm-help { color: var(--muted); font-size: .78rem; }
  .adm-check { display: inline-flex; align-items: center; gap: .45rem; min-block-size: 2.25rem; cursor: pointer; font-size: .875rem; }
  .adm-check input { inline-size: 1rem; block-size: 1rem; margin: 0; accent-color: var(--accent); }
  .adm-actions { display: flex; flex-wrap: wrap; gap: .5rem .65rem; align-items: center; }

  .adm-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: .35rem;
    min-block-size: 2.25rem; padding: .35rem .75rem; border: 1px solid var(--input-border);
    border-radius: .5rem; background: var(--surface); color: var(--text);
    font: inherit; font-size: .85rem; font-weight: 620; text-decoration: none;
  }
  .adm-btn:hover:not([aria-disabled="true"]):not(:disabled) { background: var(--subtle); }
  .adm-primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .adm-primary:hover:not([aria-disabled="true"]):not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
  .adm-danger { border-color: var(--danger); color: var(--danger); }
  .adm-danger:hover:not([aria-disabled="true"]):not(:disabled) { background: var(--danger-soft); }
  .adm-section button[aria-disabled="true"], .adm-section button:disabled { opacity: .55; cursor: default; }

  .adm-pill {
    display: inline-block; padding: .15rem .55rem; border-radius: 999px;
    background: var(--subtle); color: var(--muted); font-size: .78rem; font-weight: 640;
  }
  .adm-pill[data-tone="ok"] { color: var(--ok); background: var(--ok-soft); }
  .adm-pill[data-tone="warn"] { color: var(--warn); background: var(--warn-soft); }
  .adm-pill[data-tone="error"] { color: var(--danger); background: var(--danger-soft); }

  .adm-empty { color: var(--muted); font-size: .875rem; padding: .6rem .75rem; border-radius: .5rem; background: var(--subtle); }
  .adm-table-wrap { overflow: auto; max-inline-size: 100%; container-type: inline-size; max-block-size: min(26rem, 58vh); border: 1px solid var(--line); border-radius: .65rem; }
  .adm-table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: .875rem; }
  .adm-table :where(th, td) { padding: .55rem .75rem; text-align: start; overflow-wrap: anywhere; vertical-align: middle; }
  .adm-table thead th { position: sticky; inset-block-start: 0; z-index: 1; background: var(--subtle); color: var(--muted); font-size: .78rem; font-weight: 660; border-block-end: 1px solid var(--line); }
  .adm-table tbody :where(th, td) { border-block-start: 1px solid var(--line); }
  .adm-table tbody tr:first-child :where(th, td) { border-block-start: 0; }
  .adm-table tbody th { font-weight: 620; }
  .adm-table tbody td:last-child { width: 1%; white-space: nowrap; }
  .adm-table code { display: block; color: var(--muted); font-size: .78rem; overflow-wrap: anywhere; word-break: break-word; }
  .adm-table-schema { table-layout: fixed; width: 100%; }
  .adm-table-schema tbody th { overflow-wrap: anywhere; word-break: break-word; }
  .adm-table-schema thead th:nth-child(1) { width: 34%; }
  .adm-table-schema thead th:nth-child(2) { width: 14%; }
  .adm-table-schema thead th:nth-child(3) { width: 22%; }
  .adm-table-schema thead th:nth-child(4) { width: 30%; }
  .adm-table-schema tbody td:last-child { width: auto; white-space: normal; }
  .adm-inline-form { display: flex; flex-wrap: wrap; gap: .4rem; align-items: center; min-width: 0; }
  .adm-inline-form .adm-input {
    min-inline-size: 0; flex: 1 1 7.5rem; min-block-size: 2.2rem; padding: .35rem .55rem;
    border: 1px solid var(--input-border); border-radius: .45rem; background: var(--surface); color: var(--text); font: inherit; font-size: .84rem;
  }
  .adm-msg-grid { display: grid; gap: .85rem; }
  .adm-msg-card {
    display: grid; gap: .6rem; min-width: 0; padding: .9rem 1rem;
    border: 1px solid var(--line); border-radius: .7rem; background: var(--bg);
  }
  .adm-msg-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem 1rem; }
  .adm-msg-head code { color: var(--muted); font-size: .78rem; }
  .adm-msg-card textarea {
    inline-size: 100%; min-inline-size: 0; box-sizing: border-box; padding: .55rem .65rem;
    border: 1px solid var(--input-border); border-radius: .5rem; background: var(--surface); color: var(--text);
    font: inherit; font-size: .875rem; line-height: 1.45; resize: vertical;
  }
  .adm-num { font-variant-numeric: tabular-nums; }
  @container (max-width: 34rem) {
    .adm-table, .adm-table thead, .adm-table tbody, .adm-table tr, .adm-table th, .adm-table td { display: block; }
    .adm-table thead { display: none; }
    .adm-table tr { padding: .35rem 0; border-block-end: 1px solid var(--line); }
    .adm-table tbody :where(th, td) { border-block-start: 0; padding: .3rem .7rem; width: auto !important; }
    .adm-table td[data-label]::before { content: attr(data-label) ": "; font-weight: 640; color: var(--muted); }
  }
  @container (max-width: 40rem) {
    .adm-table-schema, .adm-table-schema thead, .adm-table-schema tbody, .adm-table-schema tr, .adm-table-schema th, .adm-table-schema td { display: block; }
    .adm-table-schema thead { display: none; }
    .adm-table-schema tr { padding: .45rem 0; border-block-end: 1px solid var(--line); }
    .adm-table-schema tbody :where(th, td) { border-block-start: 0; padding: .3rem .7rem; width: auto !important; white-space: normal; }
  }

  .adm-queue-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 7.5rem), 1fr)); gap: .6rem; margin-block-end: .95rem; }
  .adm-queue-tile { padding: .65rem .8rem; border: 1px solid var(--line); border-radius: .65rem; background: var(--bg); }
  .adm-queue-tile dt { color: var(--muted); font-size: .78rem; }
  .adm-queue-tile dd { margin-block-start: .2rem; font-size: 1.3rem; font-weight: 700; font-variant-numeric: tabular-nums; }
  .adm-queue-tile dd[data-tone="error"] { color: var(--danger); }
  .adm-queue-tile dd[data-tone="warn"] { color: var(--warn); }

  .adm-feedback :where(p:not(:empty), button:not([hidden])) { margin-block-start: .7rem; }
  .adm-feedback p:not(:empty) {
    padding: .45rem .7rem; border-radius: .5rem; border-inline-start: 3px solid var(--ok);
    background: var(--ok-soft); color: var(--ok); font-size: .85rem; overflow-wrap: anywhere;
  }
  .adm-feedback p[data-tone="error"]:not(:empty) { border-color: var(--danger); background: var(--danger-soft); color: var(--danger); }

  #confirm-dialog:modal { width: min(28rem, calc(100% - 2rem)); padding: 1.15rem; border: 1px solid var(--input-border); border-radius: .75rem; background: var(--surface); color: var(--text); overscroll-behavior: contain; }
  #confirm-dialog::backdrop { overflow: hidden; overscroll-behavior: contain; background: rgb(0 0 0 / 55%); }
  #confirm-title { margin: 0; font-size: 1.125rem; }
  #confirm-text { margin: .5rem 0 1rem; color: var(--muted); overflow-wrap: anywhere; }
  #confirm-dialog form { justify-content: flex-end; }
`;

/** Renders the nonce-protected administration page with independent workflow updates. */
export function renderAdminPanel(state: AdminStateSnapshot, nonce: string): string {
  const safeNonce = escapeHtml(nonce);
  const { plugins, deliveryRules, blacklist, queue } = state;
  const enabledCount = Object.values(state.toggles).filter(Boolean).length;
  const totalToggles = Object.keys(state.toggles).length;
  const logFormatLabel = state.logFormat === 'json' ? 'JSON' : 'Текст';

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="pkh-admin-csrf" content="${escapeHtml(state.csrfToken)}">
<script nonce="${safeNonce}">${WEB_THEME_INIT}</script>
<title>Управление системой · PlayerOK Harness</title>
<style>${WEB_UI_CSS}${ADMIN_CSS}</style>
</head>
<body>
${renderWebHeader('operations')}
<div class="ops-shell">
${renderOperationsNav('admin')}
<main id="main-content" class="ops-main" tabindex="-1">
  <header class="adm-hero">
    <div>
      <h1>Управление системой</h1>
      <p>Переключатели автоматизации, правила выдачи, чёрный список и очередь задач в одном месте.</p>
    </div>
    <div class="adm-chips">
      <span class="adm-chip">Автоматизация: <strong data-enabled-count>${enabledCount}/${totalToggles}</strong></span>
      <span class="adm-chip">База: <strong>${escapeHtml(state.storageBackend)}</strong></span>
      <button type="button" class="adm-chip adm-chip-btn" data-action="cycle-log-format" data-log-format="${escapeHtml(state.logFormat)}" title="Нажмите, чтобы переключить формат файла логов">Логи: <strong data-log-format-label>${logFormatLabel}</strong></button>
      <a class="adm-chip" href="/queue">Очередь: <strong>${queue ? queue.total : '—'}</strong></a>
    </div>
  </header>

  <nav id="admin-index" class="adm-tabs" tabindex="-1" aria-label="Разделы управления">
    <a href="#controls">Автоматизация</a>
    <a href="#messages">Сообщения и подпись</a>
    <a href="#rules">Автовыдача <span class="adm-tab-badge" data-tab-rules>${deliveryRules.length}</span></a>
    <a href="#blacklist">Чёрный список <span class="adm-tab-badge" data-tab-bl>${blacklist.length}</span></a>
    <a href="#queue">Очередь <span class="adm-tab-badge" data-tab-queue>${queue?.total ?? 0}</span></a>
    <a href="#plugins">Плагины <span class="adm-tab-badge">${plugins.length}</span></a>
    <a href="#schema-config">Конфиг</a>
  </nav>

  <noscript><p class="adm-empty">Для изменения настроек и выполнения действий включите JavaScript.</p></noscript>

  <div class="adm-stack">
    <section class="adm-section" data-workflow="controls">
      <div class="adm-section-head">
        <div class="adm-section-title">
          <h2 id="controls" tabindex="-1">Настройки автоматизации</h2>
          <span class="adm-count">Изменения сохраняются мгновенно</span>
        </div>
      </div>
      <div class="adm-groups">${renderSettings(state.toggles)}</div>
      ${renderFeedback()}
    </section>

    <section class="adm-section" data-workflow="messages">
      <div class="adm-section-head">
        <div class="adm-section-title">
          <h2 id="messages" tabindex="-1">Автосообщения и водяной знак</h2>
          <span class="adm-count">Шаблонов: ${Object.keys(state.messages).length}</span>
        </div>
      </div>
      <div class="adm-msg-grid">
        <form class="adm-msg-card" id="watermark-form" method="post" action="/api/admin/settings/watermark" aria-labelledby="wm-title">
          <div class="adm-msg-head">
            <div>
              <strong id="wm-title">Подпись в чате (водяной знак)</strong>
              <small class="adm-help">Добавляется в конец сообщений бота (например, «©️ PlayerOK Harness»).</small>
            </div>
            <label class="adm-switch-control" for="wm-enabled">
              <input type="checkbox" switch id="wm-enabled" class="adm-switch-input"${state.watermark.enabled ? ' checked' : ''}>
              <span class="adm-switch-label">${state.watermark.enabled ? 'Вкл' : 'Выкл'}</span>
            </label>
          </div>
          <div class="adm-field">
            <label for="wm-value">Текст водяного знака</label>
            <input type="text" id="wm-value" name="value" value="${escapeHtml(state.watermark.value)}" placeholder="©️ PlayerOK Harness">
          </div>
          <div class="adm-actions">
            <button type="submit" class="adm-btn adm-primary" disabled>Сохранить подпись</button>
          </div>
        </form>
        ${Object.entries(state.messages)
          .map(([key, tmpl]) => {
            const safeKey = escapeHtml(key);
            const switchId = `msg-on-${safeKey}`;
            const areaId = `msg-text-${safeKey}`;
            return `<form class="adm-msg-card" data-msg-form data-msg-key="${safeKey}" method="post" action="/api/admin/messages/update">
              <div class="adm-msg-head">
                <div>
                  <strong>${escapeHtml(tmpl.label)}</strong>
                  <code>${safeKey}</code>
                </div>
                <label class="adm-switch-control" for="${switchId}">
                  <input type="checkbox" switch id="${switchId}" class="adm-switch-input" data-msg-enabled${tmpl.enabled ? ' checked' : ''}>
                  <span class="adm-switch-label">${tmpl.enabled ? 'Вкл' : 'Выкл'}</span>
                </label>
              </div>
              <div class="adm-field">
                <label for="${areaId}">Текст ответа (переменные: {user.username}, {item.name}, {item.price})</label>
                <textarea id="${areaId}" rows="3" data-msg-text>${escapeHtml(tmpl.text.join('\n'))}</textarea>
              </div>
              <div class="adm-actions">
                <button type="submit" class="adm-btn adm-primary" disabled>Сохранить шаблон</button>
              </div>
            </form>`;
          })
          .join('')}
      </div>
      ${renderFeedback()}
    </section>

    <section class="adm-section" data-workflow="rules">
      <div class="adm-section-head">
        <div class="adm-section-title">
          <h2 id="rules" tabindex="-1">Автовыдача товаров</h2>
          <span class="adm-count">Правил: <span data-count>${deliveryRules.length}</span></span>
        </div>
      </div>
      <details class="adm-drawer">
        <summary>+ Добавить новое правило</summary>
        <form class="adm-form" id="add-rule-form" method="post" action="/api/admin/delivery-rules/add" aria-labelledby="add-rule-title">
          <span id="add-rule-title" class="ui-sr-only">Новое правило авто-выдачи</span>
          <div class="adm-fields">
            <div class="adm-field">
              <label for="rule-phrase">Ключевая фраза товара</label>
              <input type="text" id="rule-phrase" name="keyphrase" placeholder="Например, Steam Key" required>
            </div>
            <div class="adm-field">
              <label for="rule-payload">Сообщение или ключи через «;»</label>
              <input type="text" id="rule-payload" name="payload" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="KEY-1; KEY-2 или текст ответа">
              <small class="adm-help">При поштучной выдаче каждый ключ разделяйте точкой с запятой (;).</small>
            </div>
          </div>
          <div class="adm-actions">
            <label class="adm-check"><input type="checkbox" id="rule-piece" name="piece"> Поштучная выдача (список ключей)</label>
            <button type="submit" class="adm-btn adm-primary" disabled>Добавить правило</button>
          </div>
        </form>
      </details>
      ${renderFeedback(true)}
      ${renderTable('rules', 'Список правил авто-выдачи', ['№', 'Ключевая фраза / товар', 'Режим', 'Сток', 'Действие'], deliveryRules.map(renderRuleRow), 'Правила авто-выдачи ещё не настроены.')}
    </section>

    <section class="adm-section" data-workflow="blacklist">
      <div class="adm-section-head">
        <div class="adm-section-title">
          <h2 id="blacklist" tabindex="-1">Чёрный список</h2>
          <span class="adm-count">Всего: <span data-count>${blacklist.length}</span></span>
        </div>
      </div>
      <details class="adm-drawer">
        <summary>+ Добавить покупателя в ЧС</summary>
        <form class="adm-form" id="add-bl-form" method="post" action="/api/admin/blacklist/add" aria-labelledby="add-bl-title">
          <span id="add-bl-title" class="ui-sr-only">Добавить покупателя в чёрный список</span>
          <div class="adm-fields">
            <div class="adm-field">
              <label for="bl-user">Никнейм покупателя</label>
              <input type="text" id="bl-user" name="username" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="Ник на PlayerOK" required>
            </div>
            <div class="adm-field">
              <label for="bl-reason">Причина (необязательно)</label>
              <input type="text" id="bl-reason" name="reason" placeholder="Например, возврат / спам">
            </div>
          </div>
          <div class="adm-actions"><button type="submit" class="adm-btn adm-primary" disabled>Добавить в ЧС</button></div>
        </form>
      </details>
      ${renderFeedback(true)}
      ${renderTable('blacklist', 'Покупатели в чёрном списке', ['Покупатель', 'Причина', 'Действие'], blacklist.map(renderBlacklistRow), 'Чёрный список пуст.')}
    </section>

    <section class="adm-section" data-workflow="queue">
      <div class="adm-section-head">
        <div class="adm-section-title">
          <h2 id="queue" tabindex="-1">Очередь повторов</h2>
          ${queue ? `<span class="adm-pill" data-q-state-pill data-tone="${queue.queuePaused ? 'warn' : 'ok'}">${queue.queuePaused ? 'На паузе' : 'Работает'}</span>` : ''}
        </div>
        <a class="adm-btn adm-primary" href="/queue">Управлять задачами →</a>
      </div>
      <p class="adm-empty" data-empty${queue ? ' hidden' : ''}>Сервис очереди повторов не подключён.</p>
      <div data-queue${queue ? '' : ' hidden'}>
        <dl class="adm-queue-grid">
          <div class="adm-queue-tile"><dt>Ожидают</dt><dd data-stat="pending">${queue?.pending ?? 0}</dd></div>
          <div class="adm-queue-tile"><dt>На паузе</dt><dd data-stat="paused" data-tone="${queue && (queue.paused ?? 0) > 0 ? 'warn' : 'base'}">${queue?.paused ?? 0}</dd></div>
          <div class="adm-queue-tile"><dt>Ошибки (DLQ)</dt><dd data-stat="dead" data-tone="${queue && queue.dead > 0 ? 'error' : 'base'}">${queue?.dead ?? 0}</dd></div>
          <div class="adm-queue-tile"><dt>Всего задач</dt><dd data-stat="total">${queue?.total ?? 0}</dd></div>
        </dl>
        <div class="adm-actions">
          <button type="button" class="adm-btn" data-action="recover-queue">Повторить DLQ</button>
          <button type="button" class="adm-btn adm-danger" data-confirm="Очистить все задачи в Dead-Letter Queue? Действие необратимо." data-action="purge-dlq">Очистить DLQ</button>
        </div>
      </div>
      ${renderFeedback(true)}
    </section>

    <section class="adm-section" data-workflow="plugins">
      <div class="adm-section-head">
        <div class="adm-section-title">
          <h2 id="plugins" tabindex="-1">Внешние плагины</h2>
          <span class="adm-count">Всего: ${plugins.length}</span>
        </div>
      </div>
      ${renderTable('plugins', 'Внешние плагины', ['Плагин', 'Версия', 'Статус', 'Управление'], plugins.map(renderPluginRow), 'Внешние плагины пока не установлены.')}
      ${renderFeedback()}
    </section>

    <section class="adm-section" data-workflow="schema-config">
      <div class="adm-section-head">
        <div class="adm-section-title">
          <h2 id="schema-config" tabindex="-1">Схема конфигурации и слои (Provenance)</h2>
          <span class="adm-count" data-schema-count>${state.configProvenance?.length ?? 0}</span>
        </div>
      </div>
      <p class="adm-hint">Параметры с меткой <code>env</code> заблокированы переменными окружения. Секреты маскируются.</p>
      <div class="ui-scroll adm-table-wrap" role="region" tabindex="0" aria-labelledby="schema-config">
        <table class="adm-table adm-table-schema" data-schema-table>
          <caption class="ui-sr-only">Схема конфигурации и слои Provenance</caption>
          <thead><tr><th>Параметр</th><th>Источник</th><th>Текущее значение</th><th>Изменить</th></tr></thead>
          <tbody data-schema-tbody></tbody>
        </table>
      </div>
      ${renderFeedback()}
    </section>
  </div>
</main>
</div>

<dialog id="confirm-dialog" aria-labelledby="confirm-title" aria-describedby="confirm-text" closedby="closerequest">
  <h1 id="confirm-title">Подтвердите действие</h1>
  <p id="confirm-text"></p>
  <form method="dialog" class="adm-actions">
    <button type="submit" value="cancel" class="adm-btn" autofocus>Отмена</button>
    <button type="submit" value="confirm" class="adm-btn adm-danger">Подтвердить</button>
  </form>
</dialog>
<template id="rule-row-template">${renderRuleRow()}</template>
<template id="blacklist-row-template">${renderBlacklistRow()}</template>
<template id="schema-row-template"><tr><th><code data-s-path></code> <span class="adm-pill" data-s-lock hidden></span></th><td><span class="adm-pill" data-s-source></span></td><td><code data-s-val></code></td><td><form class="adm-inline-form" data-s-form><input type="text" class="adm-input" data-s-input aria-label="Новое значение"> <button type="submit" class="adm-btn">Применить</button></form></td></tr></template>
<script nonce="${safeNonce}">${ADMIN_CLIENT}</script>
</body>
</html>`;
}

const ADMIN_CLIENT = String.raw`(() => {
  if (!('switch' in HTMLInputElement.prototype)) {
    document.documentElement.dataset.customSwitch = '1';
  }
  const csrfToken = document.querySelector('meta[name="pkh-admin-csrf"]').content;
  const main = document.getElementById('main-content');
  const dialog = document.getElementById('confirm-dialog');
  const confirmText = document.getElementById('confirm-text');
  const working = new Set();
  const blocked = new Set();
  const deferredStatus = new Map();
  let pendingConfirm = null;

  function setStatus(section, message, isError = false) {
    if (!section) return;
    if (dialog.open) {
      deferredStatus.set(section, [message, isError]);
      return;
    }
    const status = section.querySelector('[data-status]');
    if (!status) return;
    status.dataset.tone = isError ? 'error' : 'ok';
    status.textContent = message;
  }

  function setUnavailable(el, unavailable) {
    if (el.tagName === 'INPUT') {
      el.disabled = unavailable;
      return;
    }
    if (unavailable) el.setAttribute('aria-disabled', 'true');
    else el.removeAttribute('aria-disabled');
  }

  function syncActions(section) {
    if (!section) return;
    const unavailable = working.has(section) || blocked.has(section);
    for (const control of section.querySelectorAll('button[data-action], button[type="submit"], input[data-action]')) {
      setUnavailable(control, unavailable);
    }
    const refresh = section.querySelector('[data-refresh]');
    if (refresh) setUnavailable(refresh, working.has(section));
  }

  async function requestJson(path, options) {
    let response;
    try {
      response = await fetch(path, options);
    } catch {
      throw new Error('Нет связи с панелью.');
    }
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) {
      throw new Error(body?.error || (response.ok ? 'Некорректный ответ панели.' : 'HTTP ' + response.status));
    }
    return body;
  }

  function refreshEnabledCounter() {
    const inputs = main.querySelectorAll('input[data-action="toggle-setting"]');
    const enabled = Array.from(inputs).filter((el) => el.checked).length;
    const target = main.querySelector('[data-enabled-count]');
    if (target) target.textContent = enabled + '/' + inputs.length;
  }

  function fillRule(row, item) {
    const number = item.index + 1;
    row.querySelector('[data-number]').textContent = number;
    row.querySelector('[data-label]').textContent = item.label;
    row.querySelector('[data-mode]').textContent = item.piece ? 'Поштучно' : 'Сообщение';
    row.querySelector('[data-stock]').textContent = item.piece
      ? item.stock + (item.reserved > 0 ? ' (резерв: ' + item.reserved + ')' : '')
      : item.hasMessage ? 'задан' : 'пусто';
    const action = row.querySelector('button');
    action.dataset.index = item.index;
    action.dataset.confirm = 'Удалить правило авто-выдачи #' + number + '?';
    action.setAttribute('aria-label', 'Удалить правило #' + number + ': ' + item.label);
  }

  function fillBlacklist(row, item) {
    row.querySelector('[data-label]').textContent = item.username;
    row.querySelector('[data-reason]').textContent = item.reason || '—';
    const action = row.querySelector('button');
    action.dataset.username = item.username;
    action.dataset.confirm = 'Убрать ' + item.username + ' из чёрного списка?';
    action.setAttribute('aria-label', 'Убрать ' + item.username + ' из чёрного списка');
  }

  function updateTable(section, items, templateId, fillRow, tabSelector) {
    if (!Array.isArray(items)) throw new Error('Список недоступен.');
    const template = document.getElementById(templateId);
    const table = section.querySelector('[data-table]');
    const body = table.querySelector('tbody');
    const rows = document.createDocumentFragment();
    for (const item of items) {
      const row = template.content.firstElementChild.cloneNode(true);
      fillRow(row, item);
      rows.append(row);
    }
    body.replaceChildren(rows);
    table.hidden = items.length === 0;
    section.querySelector('[data-empty]').hidden = !table.hidden;
    section.querySelector('[data-count]').textContent = items.length;
    const tabBadge = tabSelector ? main.querySelector(tabSelector) : null;
    if (tabBadge) tabBadge.textContent = String(items.length);
  }

  function updateQueue(section, snapshot) {
    if (snapshot === undefined) throw new Error('Статистика недоступна.');
    const queue = section.querySelector('[data-queue]');
    if (snapshot) {
      for (const stat of queue.querySelectorAll('[data-stat]')) {
        const key = stat.dataset.stat;
        stat.textContent = String(snapshot[key] ?? 0);
        if (key === 'dead') stat.dataset.tone = snapshot.dead > 0 ? 'error' : 'base';
        if (key === 'paused') stat.dataset.tone = (snapshot.paused ?? 0) > 0 ? 'warn' : 'base';
      }
      const pill = section.querySelector('[data-q-state-pill]');
      if (pill) {
        pill.dataset.tone = snapshot.queuePaused ? 'warn' : 'ok';
        pill.textContent = snapshot.queuePaused ? 'На паузе' : 'Работает';
      }
      const tabBadge = main.querySelector('[data-tab-queue]');
      if (tabBadge) tabBadge.textContent = String(snapshot.total ?? 0);
    }
    queue.hidden = !snapshot;
    section.querySelector('[data-empty]').hidden = !queue.hidden;
  }

  const stateUpdates = {
    rules: (section, state) => updateTable(section, state.deliveryRules, 'rule-row-template', fillRule, '[data-tab-rules]'),
    blacklist: (section, state) => updateTable(section, state.blacklist, 'blacklist-row-template', fillBlacklist, '[data-tab-bl]'),
    queue: (section, state) => updateQueue(section, state.queue),
  };

  async function refreshSection(section) {
    const { state } = await requestJson('/api/admin/state');
    stateUpdates[section.dataset.workflow](section, state);
    blocked.delete(section);
    const refresh = section.querySelector('[data-refresh]');
    if (refresh) refresh.hidden = true;
  }

  async function runAction(section, task) {
    if (working.has(section) || pendingConfirm) return;
    working.add(section);
    syncActions(section);
    try {
      await task();
    } finally {
      working.delete(section);
      syncActions(section);
    }
  }

  function mutate(section, endpoint, payload, update, onError) {
    if (blocked.has(section)) return;
    return runAction(section, async () => {
      let result;
      try {
        result = await requestJson(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-PKH-CSRF': csrfToken },
          body: JSON.stringify(payload),
        });
      } catch (error) {
        onError?.();
        setStatus(section, 'Не удалось выполнить действие: ' + error.message, true);
        return;
      }

      try {
        update?.(result);
        if (stateUpdates[section.dataset.workflow]) await refreshSection(section);
        setStatus(section, 'Изменения сохранены.');
      } catch {
        const refresh = section.querySelector('[data-refresh]');
        if (refresh) {
          blocked.add(section);
          refresh.hidden = false;
          setStatus(section, 'Сохранено, но данные устарели. Нажмите «Обновить раздел».', true);
        } else {
          setStatus(section, 'Сохранено, обновите страницу для актуального состояния.', true);
        }
      }
    });
  }

  function updateSetting(checkbox, value) {
    if (typeof value !== 'boolean') throw new Error('Нет значения настройки.');
    checkbox.checked = value;
    const label = checkbox.closest('.adm-switch-control')?.querySelector('[data-setting-state]');
    if (label) label.textContent = value ? 'Вкл' : 'Выкл';
    refreshEnabledCounter();
  }

  function updatePlugin(button, enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Нет статуса плагина.');
    const verb = enabled ? 'Выключить' : 'Включить';
    button.textContent = verb;
    button.setAttribute('aria-label', verb + ' плагин ' + button.dataset.id);
    const status = button.closest('tr').querySelector('[data-plugin-state]');
    if (enabled || status.dataset.tone !== 'error') {
      status.dataset.tone = enabled ? 'ok' : 'base';
      status.textContent = enabled ? 'Активен' : 'Выключен';
    }
  }

  const buttonActions = {
    'toggle-plugin': (section, button) => mutate(section, '/api/admin/plugins/toggle', { id: button.dataset.id }, (result) => updatePlugin(button, result.enabled)),
    'delete-rule': (section, button) => mutate(section, '/api/admin/delivery-rules/delete', { index: Number(button.dataset.index) }),
    'remove-blacklist': (section, button) => mutate(section, '/api/admin/blacklist/remove', { username: button.dataset.username }),
    'recover-queue': (section) => mutate(section, '/api/admin/retry-queue/recover', {}),
    'purge-dlq': (section) => mutate(section, '/api/admin/retry-queue/purge-dlq', {}),
  };

  function settleConfirm() {
    if (dialog.open) return;
    const confirmed = dialog.returnValue === 'confirm';
    dialog.returnValue = '';
    const task = pendingConfirm;
    pendingConfirm = null;
    for (const [section, [message, isError]] of deferredStatus) setStatus(section, message, isError);
    deferredStatus.clear();
    if (confirmed && task) void task();
  }

  dialog.addEventListener('close', settleConfirm);

  main.addEventListener('change', (event) => {
    const inputEl = event.target.closest('input[data-action="toggle-setting"]');
    if (!inputEl || dialog.open) return;
    const section = inputEl.closest('[data-workflow]');
    const desired = inputEl.checked;
    void mutate(
      section,
      '/api/admin/settings/toggle',
      { key: inputEl.dataset.key },
      (result) => updateSetting(inputEl, result.value),
      () => updateSetting(inputEl, !desired),
    );
  });

  main.addEventListener('click', (event) => {
    const logBtn = event.target.closest('button[data-action="cycle-log-format"]');
    if (logBtn) {
      const nextFormat = logBtn.dataset.logFormat === 'json' ? 'text' : 'json';
      const controlsSection = main.querySelector('[data-workflow="controls"]');
      void mutate(controlsSection, '/api/admin/settings/log-format', { format: nextFormat }, (res) => {
        logBtn.dataset.logFormat = res.format;
        const lbl = logBtn.querySelector('[data-log-format-label]');
        if (lbl) lbl.textContent = res.format === 'json' ? 'JSON' : 'Текст';
      });
      return;
    }

    const button = event.target.closest('button[data-action], button[data-refresh]');
    if (!button || dialog.open) return;
    settleConfirm();
    if (button.getAttribute('aria-disabled') === 'true') return;
    const section = button.closest('[data-workflow]');
    if (button.hasAttribute('data-refresh')) {
      void runAction(section, async () => {
        try {
          await refreshSection(section);
          setStatus(section, 'Данные обновлены.');
        } catch {
          setStatus(section, 'Не удалось обновить данные. Попробуйте ещё раз.', true);
        }
      });
      return;
    }
    const action = buttonActions[button.dataset.action];
    if (!action) return;
    if (!button.dataset.confirm) {
      void action(section, button);
      return;
    }
    confirmText.textContent = button.dataset.confirm;
    dialog.returnValue = '';
    pendingConfirm = () => action(section, button);
    dialog.showModal();
  });

  function bindForm(id, fields, toPayload) {
    const form = document.getElementById(id);
    if (!form) return;
    const section = form.closest('[data-workflow]');
    const read = () => fields.map((field) => field.type === 'checkbox' ? field.checked : field.value);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (dialog.open) return;
      settleConfirm();
      if (working.has(section) || blocked.has(section)) return;
      const values = read();
      void mutate(section, form.getAttribute('action'), toPayload(values), () => {
        if (read().every((value, i) => value === values[i])) form.reset();
      });
    });
    form.querySelector('button[type="submit"]').disabled = false;
  }

  const input = (id) => document.getElementById(id);
  bindForm('add-rule-form', [input('rule-phrase'), input('rule-payload'), input('rule-piece')], ([phrase, payload, piece]) => {
    const keyphrase = phrase.trim();
    const raw = payload.trim();
    return piece
      ? { keyphrase, piece: true, goods: raw.split(';').map((item) => item.trim()).join('\n') }
      : { keyphrase, piece: false, message: raw };
  });
  bindForm('add-bl-form', [input('bl-user'), input('bl-reason')], ([username, reason]) => ({ username: username.trim(), reason: reason.trim() }));

  const wmForm = document.getElementById('watermark-form');
  if (wmForm) {
    const wmSection = wmForm.closest('[data-workflow]');
    const wmCheck = document.getElementById('wm-enabled');
    const wmValue = document.getElementById('wm-value');
    const wmSubmit = wmForm.querySelector('button[type="submit"]');
    if (wmSubmit) wmSubmit.disabled = false;
    wmCheck?.addEventListener('change', () => {
      const lbl = wmForm.querySelector('.adm-switch-label');
      if (lbl) lbl.textContent = wmCheck.checked ? 'Вкл' : 'Выкл';
    });
    wmForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void mutate(wmSection, '/api/admin/settings/watermark', {
        enabled: Boolean(wmCheck?.checked),
        value: wmValue?.value ?? '',
      });
    });
  }

  for (const mForm of main.querySelectorAll('form[data-msg-form]')) {
    const mSection = mForm.closest('[data-workflow]');
    const mKey = mForm.dataset.msgKey;
    const mCheck = mForm.querySelector('[data-msg-enabled]');
    const mArea = mForm.querySelector('[data-msg-text]');
    const mSubmit = mForm.querySelector('button[type="submit"]');
    if (mSubmit) mSubmit.disabled = false;
    mCheck?.addEventListener('change', () => {
      const lbl = mForm.querySelector('.adm-switch-label');
      if (lbl) lbl.textContent = mCheck.checked ? 'Вкл' : 'Выкл';
    });
    mForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void mutate(mSection, '/api/admin/messages/update', {
        key: mKey,
        enabled: Boolean(mCheck?.checked),
        text: mArea?.value ?? '',
      });
    });
  }

  function renderSchemaRows(state) {
    const section = main.querySelector('[data-workflow="schema-config"]');
    const tbody = section?.querySelector('[data-schema-tbody]');
    const tpl = document.getElementById('schema-row-template');
    if (!section || !tbody || !tpl) return;
    const provenance = Array.isArray(state?.configProvenance) ? state.configProvenance : [];
    const editablePaths = new Set();
    const props = state?.configSchema?.properties;
    const walkSchema = (node, prefix) => {
      const p = node?.properties;
      if (!p || typeof p !== 'object') return;
      for (const [k, child] of Object.entries(p)) {
        const next = prefix ? prefix + '.' + k : k;
        if (child && child['x-pkh']) editablePaths.add(next);
        if (child && child.properties) walkSchema(child, next);
      }
    };
    if (props) walkSchema({ properties: props }, '');
    const items = provenance.filter((p) => editablePaths.has(p.path));
    const countEl = section.querySelector('[data-schema-count]');
    if (countEl) countEl.textContent = String(items.length);
    const frag = document.createDocumentFragment();
    for (const item of items) {
      const row = tpl.content.firstElementChild.cloneNode(true);
      row.querySelector('[data-s-path]').textContent = item.path;
      const lock = row.querySelector('[data-s-lock]');
      if (item.lockedByEnv) {
        lock.hidden = false;
        lock.textContent = 'env: ' + (item.envVar || 'LOCKED');
      }
      row.querySelector('[data-s-source]').textContent = item.source;
      row.querySelector('[data-s-val]').textContent = item.sensitive && item.value ? '***' : JSON.stringify(item.value);
      const inp = row.querySelector('[data-s-input]');
      const form = row.querySelector('[data-s-form]');
      const btn = form.querySelector('button[type="submit"]');
      if (item.lockedByEnv || item.sensitive) {
        inp.disabled = true;
        btn.disabled = true;
        inp.placeholder = item.lockedByEnv ? 'Заблокировано env' : 'Секрет (env/.credentials)';
      } else {
        inp.value = typeof item.value === 'string' ? item.value : JSON.stringify(item.value);
      }
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        if (item.lockedByEnv) return;
        let val = inp.value;
        if (typeof item.value === 'boolean') val = inp.value.trim() === 'true';
        else if (typeof item.value === 'number') val = Number(inp.value);
        else if (Array.isArray(item.value)) {
          try { val = JSON.parse(inp.value); } catch { val = inp.value.split(',').map((s) => s.trim()).filter(Boolean); }
        }
        void mutate(section, '/api/admin/settings/patch', { path: item.path, value: val }, () => {
          void loadSchemaConfig();
        });
      });
      frag.append(row);
    }
    tbody.replaceChildren(frag);
  }

  async function loadSchemaConfig() {
    try {
      const { state } = await requestJson('/api/admin/state');
      renderSchemaRows(state);
    } catch {
      // non-fatal during initial mount
    }
  }
  void loadSchemaConfig();
})();`;
