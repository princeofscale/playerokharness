import { escapeHtml } from './render.js';
import type { AdminStateSnapshot } from './admin-controller.js';

const TOGGLE_LABELS: Array<{ key: string; label: string; hint: string }> = [
  { key: 'telegram_enabled', label: 'Telegram-бот', hint: 'Вкл/выкл интерфейс Telegram (применится при перезапуске)' },
  { key: 'auto_restore_sold', label: 'Автовосстановление проданных', hint: 'Публиковать заново после продажи' },
  { key: 'auto_restore_expired', label: 'Автовосстановление истёкших', hint: 'Обновлять лоты с истёкшим сроком' },
  { key: 'auto_complete', label: 'Автоподтверждение сделок', hint: 'Переводить оплаченные сделки в SENT' },
  { key: 'auto_bump', label: 'Автоподнятие товаров', hint: 'Интервальное и позиционное поднятие' },
  { key: 'blacklist_auto_refund', label: 'Автовозврат ЧС', hint: 'Автоматический возврат покупателям из ЧС' },
  { key: 'notifications', label: 'Уведомления о событиях', hint: 'Рассылка в Telegram и внешние каналы' },
  { key: 'strict_plugin_integrity', label: 'Строгая проверка SHA-256', hint: 'Блокировать изменённые внешние плагины' },
];

/**
 * Renders the modern interactive Web Admin Panel (`/admin`) powered by Motion (`motion.dev`).
 *
 * Standards applied (`modern-web-guidance`):
 * - `dark-mode` + `dark-mode-toggle`: system preference by default, `<meta name="color-scheme">`
 *   mapped to `:root` via `:has()`, FOUC-prevention inline script, two-state toggle.
 * - `dialog`: native `<dialog>` confirmation modal (safe action `autofocus`, `overscroll-behavior: contain`
 *   on `dialog:modal` and `dialog::backdrop`, `returnValue` reset on `close`).
 * - `persistent-toast-notifications`: `popover="manual"` inside `<div role="region">`, keyboard-focusable
 *   close control, `ariaNotify()` + live-region fallback, suppressed while modal open, separate
 *   `transition-behavior: allow-discrete` + `prefers-reduced-motion`.
 * - `trusted-types`: strict CSP with `nonce` + `require-trusted-types-for 'script'`, DOM updates via `textContent`.
 */
export function renderAdminPanel(state: AdminStateSnapshot, nonce: string): string {
  const togglesHtml = TOGGLE_LABELS.map(({ key, label, hint }) => {
    const on = Boolean(state.toggles[key]);
    return `<button type="button" class="toggle-card ${on ? 'is-on' : 'is-off'}" data-action="toggle-setting" data-key="${escapeHtml(key)}" aria-pressed="${on ? 'true' : 'false'}">
      <span class="toggle-meta">
        <span class="toggle-title">${escapeHtml(label)}</span>
        <span class="toggle-hint">${escapeHtml(hint)}</span>
      </span>
      <span class="switch-pill" aria-hidden="true"><span class="switch-thumb"></span></span>
    </button>`;
  }).join('\n');

  const pluginsHtml =
    state.plugins.length === 0
      ? '<p class="muted">Внешние плагины пока не установлены.</p>'
      : `<table>
      <thead><tr><th>Плагин</th><th>Версия</th><th>Статус</th><th>Управление</th></tr></thead>
      <tbody>${state.plugins
        .map(
          (p) => `<tr>
        <td><code>${escapeHtml(p.id)}</code> · <strong>${escapeHtml(p.name)}</strong></td>
        <td class="num">${escapeHtml(p.version)}</td>
        <td><span class="status-pill ${p.error ? 'is-err' : p.enabled ? 'is-ok' : 'is-off'}">${p.error ? escapeHtml(p.error) : p.enabled ? 'Активен' : 'Выключен'}</span></td>
        <td><button type="button" class="btn btn-sm btn-secondary" data-action="toggle-plugin" data-id="${escapeHtml(p.id)}">${p.enabled ? 'Выключить' : 'Включить'}</button></td>
      </tr>`,
        )
        .join('')}</tbody>
    </table>`;

  const rulesHtml =
    state.deliveryRules.length === 0
      ? '<p class="muted">Правила авто-выдачи ещё не настроены.</p>'
      : `<table>
      <thead><tr><th>#</th><th>Ключевая фраза / товар</th><th>Режим</th><th>Сток</th><th>Действие</th></tr></thead>
      <tbody>${state.deliveryRules
        .map(
          (r) => `<tr>
        <td class="num">${r.index + 1}</td>
        <td><strong>${escapeHtml(r.label)}</strong></td>
        <td><span class="status-pill is-info">${r.piece ? 'Поштучно' : 'Сообщение'}</span></td>
        <td class="num">${r.piece ? `${r.stock}${r.reserved > 0 ? ` (резерв: ${r.reserved})` : ''}` : r.hasMessage ? 'задан' : 'пусто'}</td>
        <td><button type="button" class="btn btn-sm btn-danger" data-confirm="Удалить правило авто-выдачи #${r.index + 1}?" data-action="delete-rule" data-index="${r.index}">Удалить</button></td>
      </tr>`,
        )
        .join('')}</tbody>
    </table>`;

  const blacklistHtml =
    state.blacklist.length === 0
      ? '<p class="muted">Чёрный список пуст.</p>'
      : `<table>
      <thead><tr><th>Покупатель</th><th>Причина</th><th>Действие</th></tr></thead>
      <tbody>${state.blacklist
        .map(
          (b) => `<tr>
        <td><strong>${escapeHtml(b.username)}</strong></td>
        <td class="muted">${escapeHtml(b.reason || '—')}</td>
        <td><button type="button" class="btn btn-sm btn-danger" data-confirm="Убрать ${escapeHtml(b.username)} из чёрного списка?" data-action="remove-blacklist" data-username="${escapeHtml(b.username)}">Убрать</button></td>
      </tr>`,
        )
        .join('')}</tbody>
    </table>`;

  const queueHtml = state.queue
    ? `<div class="kpi-row">
         <div class="kpi"><span class="kpi-k">Pending</span><span class="kpi-v">${state.queue.pending}</span></div>
         <div class="kpi"><span class="kpi-k">Dead-Letter (DLQ)</span><span class="kpi-v ${state.queue.dead > 0 ? 'is-err' : ''}">${state.queue.dead}</span></div>
         <div class="kpi"><span class="kpi-k">Всего задач</span><span class="kpi-v">${state.queue.total}</span></div>
       </div>
       <div class="row-actions">
         <button type="button" class="btn btn-primary" data-action="recover-queue">Повторить DLQ и обработать</button>
         <button type="button" class="btn btn-danger" data-confirm="Очистить все задачи в Dead-Letter Queue? Действие необратимо." data-action="purge-dlq">Очистить DLQ</button>
       </div>`
    : '<p class="muted">Сервис очереди повторов не подключён.</p>';

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<script nonce="${escapeHtml(nonce)}">
try{var s=localStorage.getItem("pkh-color-scheme");if(s==="light"||s==="dark")document.querySelector('meta[name="color-scheme"]').content=s;}catch{}
</script>
<title>Админ-панель · PlayerOK Harness</title>
<style>
  :root {
    --bg-l: #f6f7fb;
    --bg-d: #090b10;
    --card-l: rgba(255, 255, 255, 0.9);
    --card-d: rgba(17, 20, 29, 0.86);
    --card-solid-l: #ffffff;
    --card-solid-d: #111520;
    --card-2-l: #eef1f7;
    --card-2-d: #171c2b;
    --border-l: rgba(15, 23, 42, 0.11);
    --border-d: rgba(255, 255, 255, 0.09);
    --border-strong-l: rgba(15, 23, 42, 0.2);
    --border-strong-d: rgba(255, 255, 255, 0.16);
    --text-l: #0f172a;
    --text-d: #f1f5f9;
    --muted-l: #475569;
    --muted-d: #94a3b8;
    --accent-l: #2563eb;
    --accent-d: #60a5fa;
    --accent-fg-l: #ffffff;
    --accent-fg-d: #051126;
    --ok-l: #15803d;
    --ok-d: #4ade80;
    --ok-bg-l: rgba(21, 128, 61, 0.1);
    --ok-bg-d: rgba(74, 222, 128, 0.12);
    --danger-l: #b91c1c;
    --danger-d: #f87171;
    --danger-bg-l: rgba(185, 28, 28, 0.09);
    --danger-bg-d: rgba(248, 113, 113, 0.12);

    --bg: var(--bg-l);
    --card: var(--card-l);
    --card-solid: var(--card-solid-l);
    --card-2: var(--card-2-l);
    --border: var(--border-l);
    --border-strong: var(--border-strong-l);
    --text: var(--text-l);
    --muted: var(--muted-l);
    --accent: var(--accent-l);
    --accent-fg: var(--accent-fg-l);
    --ok: var(--ok-l);
    --ok-bg: var(--ok-bg-l);
    --danger: var(--danger-l);
    --danger-bg: var(--danger-bg-l);

    @media (prefers-color-scheme: dark) {
      --bg: var(--bg-d);
      --card: var(--card-d);
      --card-solid: var(--card-solid-d);
      --card-2: var(--card-2-d);
      --border: var(--border-d);
      --border-strong: var(--border-strong-d);
      --text: var(--text-d);
      --muted: var(--muted-d);
      --accent: var(--accent-d);
      --accent-fg: var(--accent-fg-d);
      --ok: var(--ok-d);
      --ok-bg: var(--ok-bg-d);
      --danger: var(--danger-d);
      --danger-bg: var(--danger-bg-d);
    }

    @supports (color: light-dark(white, black)) {
      --bg: light-dark(var(--bg-l), var(--bg-d));
      --card: light-dark(var(--card-l), var(--card-d));
      --card-solid: light-dark(var(--card-solid-l), var(--card-solid-d));
      --card-2: light-dark(var(--card-2-l), var(--card-2-d));
      --border: light-dark(var(--border-l), var(--border-d));
      --border-strong: light-dark(var(--border-strong-l), var(--border-strong-d));
      --text: light-dark(var(--text-l), var(--text-d));
      --muted: light-dark(var(--muted-l), var(--muted-d));
      --accent: light-dark(var(--accent-l), var(--accent-d));
      --accent-fg: light-dark(var(--accent-fg-l), var(--accent-fg-d));
      --ok: light-dark(var(--ok-l), var(--ok-d));
      --ok-bg: light-dark(var(--ok-bg-l), var(--ok-bg-d));
      --danger: light-dark(var(--danger-l), var(--danger-d));
      --danger-bg: light-dark(var(--danger-bg-l), var(--danger-bg-d));
    }

    color-scheme: light dark;
    accent-color: var(--accent);
  }
  :root:has(> head > meta[name="color-scheme"][content="dark"]) { color-scheme: dark; }
  :root:has(> head > meta[name="color-scheme"][content="light"]) { color-scheme: light; }

  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100dvh;
    background:
      radial-gradient(640px 360px at 12% -5%, color-mix(in srgb, var(--accent) 13%, transparent), transparent 70%),
      radial-gradient(520px 320px at 90% 4%, color-mix(in srgb, #8b5cf6 10%, transparent), transparent 72%),
      var(--bg);
    color: var(--text);
    font: 14px/1.58 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 5;
    padding: 14px 24px;
    background: var(--card);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border-bottom: 1px solid var(--border);
    display: flex;
    gap: 14px;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
  }
  .brand-wrap { display: flex; align-items: center; gap: 10px; }
  .brand-badge {
    width: 30px;
    height: 30px;
    border-radius: 9px;
    background: linear-gradient(135deg, var(--accent), #6366f1);
    color: #fff;
    display: grid;
    place-items: center;
    font-weight: 700;
    font-size: 11px;
    letter-spacing: 0.04em;
  }
  header h1 { margin: 0; font-size: 15.5px; font-weight: 650; letter-spacing: -0.015em; }
  .header-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  nav { display: flex; gap: 4px; flex-wrap: wrap; }
  nav a {
    color: var(--muted);
    text-decoration: none;
    padding: 6px 11px;
    border-radius: 9px;
    font-size: 13.5px;
    font-weight: 500;
    transition: background-color 0.15s ease, color 0.15s ease;
  }
  nav a:hover { color: var(--text); background: var(--card-2); }
  nav a.active { color: var(--accent-fg); background: var(--accent); font-weight: 600; }
  .icon-btn {
    width: 34px;
    height: 34px;
    border-radius: 9px;
    border: 1px solid var(--border);
    background: var(--card-2);
    color: var(--text);
    display: grid;
    place-items: center;
    cursor: pointer;
  }

  main { max-width: 1140px; margin: 0 auto; padding: 26px 24px 56px; display: grid; gap: 18px; }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 18px;
    padding: 20px 22px;
    box-shadow: 0 14px 36px -26px rgba(0, 0, 0, 0.35);
  }
  .card-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 14px;
    flex-wrap: wrap;
  }
  .card h2 { margin: 0; font-size: 15px; font-weight: 650; letter-spacing: -0.01em; }
  .muted { color: var(--muted); }
  .chip-row { display: flex; gap: 8px; flex-wrap: wrap; }
  .chip {
    font-size: 12px;
    padding: 3px 9px;
    border-radius: 999px;
    background: var(--card-2);
    border: 1px solid var(--border);
    color: var(--muted);
  }

  .toggle-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; }
  .toggle-card {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 13px 14px;
    border-radius: 14px;
    border: 1px solid var(--border);
    background: var(--card-solid);
    color: var(--text);
    font: inherit;
    cursor: pointer;
    text-align: left;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }
  .toggle-card:hover { border-color: var(--border-strong); }
  .toggle-card.is-on { border-color: color-mix(in srgb, var(--ok) 45%, var(--border)); }
  .toggle-meta { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .toggle-title { font-weight: 600; font-size: 13.5px; }
  .toggle-hint { font-size: 12px; color: var(--muted); }
  .switch-pill {
    width: 38px;
    height: 22px;
    border-radius: 999px;
    background: var(--card-2);
    border: 1px solid var(--border-strong);
    padding: 2px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    transition: background-color 0.18s ease, border-color 0.18s ease;
  }
  .switch-thumb {
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: var(--muted);
    transition: transform 0.18s ease, background-color 0.18s ease;
  }
  .toggle-card.is-on .switch-pill { background: var(--ok); border-color: var(--ok); }
  .toggle-card.is-on .switch-thumb { transform: translateX(16px); background: #fff; }

  .two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; }
  @media (max-width: 860px) { .two-col { grid-template-columns: 1fr; } }

  .form-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 10px; margin-bottom: 12px; }
  input[type="text"], textarea {
    width: 100%;
    padding: 9px 12px;
    border-radius: 10px;
    border: 1px solid var(--border-strong);
    background: var(--card-solid);
    color: var(--text);
    font: inherit;
    font-size: 13.5px;
  }
  .row-actions { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    border-radius: 10px;
    padding: 9px 14px;
    font: inherit;
    font-size: 13.5px;
    font-weight: 600;
    cursor: pointer;
    border: 1px solid transparent;
    transition: background-color 0.15s ease, border-color 0.15s ease;
  }
  .btn-sm { padding: 5px 10px; font-size: 12.5px; border-radius: 8px; }
  .btn-primary { background: var(--accent); color: var(--accent-fg); }
  .btn-primary:hover { filter: brightness(1.06); }
  .btn-secondary { background: var(--card-solid); color: var(--text); border-color: var(--border-strong); }
  .btn-secondary:hover { background: var(--card-2); }
  .btn-danger { background: transparent; color: var(--danger); border-color: color-mix(in srgb, var(--danger) 55%, transparent); }
  .btn-danger:hover { background: var(--danger-bg); }

  .kpi-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-bottom: 14px; }
  .kpi {
    padding: 12px 14px;
    border-radius: 12px;
    background: var(--card-2);
    border: 1px solid var(--border);
  }
  .kpi-k { display: block; font-size: 11.5px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
  .kpi-v { display: block; font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; margin-top: 2px; }
  .kpi-v.is-err { color: var(--danger); }

  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 10px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  th { color: var(--muted); font-weight: 600; font-size: 12px; }
  tr:last-child td { border-bottom: 0; }
  td.num { font-variant-numeric: tabular-nums; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    background: var(--card-2);
    padding: 2px 6px;
    border-radius: 6px;
    color: var(--accent);
  }

  .status-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 600;
  }
  .status-pill.is-ok { background: var(--ok-bg); color: var(--ok); }
  .status-pill.is-err { background: var(--danger-bg); color: var(--danger); }
  .status-pill.is-off { background: var(--card-2); color: var(--muted); }
  .status-pill.is-info { background: color-mix(in srgb, var(--accent) 13%, transparent); color: var(--accent); }

  dialog:modal {
    overscroll-behavior: contain;
    max-width: 440px;
    width: calc(100% - 2rem);
    border: 1px solid var(--border-strong);
    border-radius: 16px;
    background: var(--card-solid);
    color: var(--text);
    padding: 22px;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45);
  }
  dialog::backdrop {
    overflow: hidden;
    overscroll-behavior: contain;
    background: rgb(0 0 0 / 55%);
    backdrop-filter: blur(4px);
  }
  dialog h1 { margin: 0 0 8px; font-size: 1.05rem; font-weight: 650; }
  dialog form { display: flex; justify-content: flex-end; gap: 10px; margin-top: 18px; }

  #toast-region { position: fixed; right: 18px; bottom: 18px; display: flex; flex-direction: column; gap: 8px; max-width: 360px; z-index: 10; }
  .toast-item {
    position: relative;
    inset: auto;
    margin: 0;
    padding: 11px 14px;
    border-radius: 12px;
    border: 1px solid var(--border-strong);
    background: var(--card-solid);
    color: var(--text);
    box-shadow: 0 12px 30px rgb(0 0 0 / 28%);
    display: flex;
    gap: 10px;
    align-items: center;
    justify-content: space-between;
    opacity: 0;
    transition: opacity 0.2s ease, transform 0.2s ease;
    transition-behavior: allow-discrete;
  }
  .toast-item:is(:popover-open, .\\:popover-open) { opacity: 1; }
  .toast-item.is-err { border-color: var(--danger); }
  @media (prefers-reduced-motion: reduce) {
    .toast-item { transition: none; }
  }
  .visually-hidden:where(:not(:focus-within, :active)) {
    position: absolute !important;
    clip-path: inset(50%) !important;
    overflow: hidden !important;
    width: 1px !important;
    height: 1px !important;
    margin: -1px !important;
    padding: 0 !important;
    border: 0 !important;
    white-space: nowrap !important;
  }
</style>
</head>
<body>
<header>
  <div class="brand-wrap">
    <div class="brand-badge" aria-hidden="true">PKH</div>
    <h1>PlayerOK Harness</h1>
  </div>
  <div class="header-right">
    <nav>
      <a href="/">Обзор</a>
      <a href="/analytics">Аналитика</a>
      <a href="/deals">Сделки</a>
      <a href="/queue">Очередь</a>
      <a href="/audit">Аудит</a>
      <a href="/logs">Логи</a>
      <a href="/admin" class="active">Админка</a>
    </nav>
    <button type="button" class="icon-btn" id="theme-toggle" title="Переключить тему" aria-label="Переключить светлую или тёмную тему">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
    </button>
  </div>
</header>

<main>
  <section class="card" data-anim-card>
    <div class="card-head">
      <h2>Быстрые переключатели системы</h2>
      <div class="chip-row">
        <span class="chip">config: settings.yaml</span>
        <span class="chip">storage: ${escapeHtml(state.storageBackend)}</span>
        <span class="chip">logs: ${escapeHtml(state.logFormat)}</span>
      </div>
    </div>
    <div class="toggle-grid">${togglesHtml}</div>
  </section>

  <section class="card" data-anim-card>
    <div class="card-head">
      <h2>Плагины Cordis 4</h2>
      <span class="chip">Всего: ${state.plugins.length}</span>
    </div>
    ${pluginsHtml}
  </section>

  <div class="two-col">
    <section class="card" data-anim-card>
      <div class="card-head">
        <h2>Правила авто-выдачи</h2>
        <span class="chip">${state.deliveryRules.length}</span>
      </div>
      <form id="add-rule-form">
        <div class="form-row">
          <input type="text" id="rule-phrase" placeholder="Ключевая фраза товара (например Steam Key)" required>
          <input type="text" id="rule-payload" placeholder="Текст выдачи или ключи через ;">
        </div>
        <div class="row-actions">
          <label style="display:flex;align-items:center;gap:6px;font-size:13px;"><input type="checkbox" id="rule-piece"> Поштучная выдача</label>
          <button type="submit" class="btn btn-primary btn-sm">Добавить правило</button>
        </div>
      </form>
      ${rulesHtml}
    </section>

    <section class="card" data-anim-card>
      <div class="card-head">
        <h2>Чёрный список</h2>
        <span class="chip">${state.blacklist.length}</span>
      </div>
      <form id="add-bl-form">
        <div class="form-row">
          <input type="text" id="bl-user" placeholder="Никнейм покупателя" required>
          <input type="text" id="bl-reason" placeholder="Причина (необязательно)">
        </div>
        <button type="submit" class="btn btn-primary btn-sm">Добавить в ЧС</button>
      </form>
      ${blacklistHtml}
    </section>
  </div>

  <section class="card" data-anim-card>
    <div class="card-head">
      <h2>Очередь повторов и Dead-Letter Queue</h2>
    </div>
    ${queueHtml}
  </section>
</main>

<dialog id="confirm-dialog" aria-labelledby="confirm-title">
  <h1 id="confirm-title">Подтвердите действие</h1>
  <p id="confirm-text" class="muted"></p>
  <form method="dialog">
    <button type="submit" value="cancel" class="btn btn-secondary btn-sm" autofocus>Отмена</button>
    <button type="submit" value="confirm" class="btn btn-danger btn-sm">Подтвердить</button>
  </form>
</dialog>

<div id="toast-region" role="region" aria-label="Уведомления"></div>
<p class="visually-hidden">Уведомления панели администратора</p>
<div id="toast-live" class="visually-hidden" aria-live="polite"></div>

<script src="/assets/motion.js" nonce="${escapeHtml(nonce)}"></script>
<script nonce="${escapeHtml(nonce)}">
(() => {
  if (!window.trustedTypes) {
    window.trustedTypes = { createPolicy: (_name, rules) => rules };
  }
  window.trustedTypes.createPolicy('pkh-admin', {
    createHTML: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
  });

  const M = window.Motion || null;
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (M && typeof M.animate === 'function' && typeof M.stagger === 'function' && !reducedMotion) {
    try {
      M.animate('[data-anim-card]', { opacity: [0, 1], y: [10, 0] }, { delay: M.stagger(0.05), duration: 0.32, easing: [0.22, 1, 0.36, 1] });
    } catch {}
  }

  // Two-state theme override toggle (modern-web-guidance: dark-mode-toggle)
  const themeMeta = document.querySelector('meta[name="color-scheme"]');
  document.getElementById('theme-toggle')?.addEventListener('click', () => {
    const sysDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const stored = (() => { try { return localStorage.getItem('pkh-color-scheme'); } catch { return null; } })();
    const rendered = stored || (sysDark ? 'dark' : 'light');
    const target = rendered === 'dark' ? 'light' : 'dark';
    const sysScheme = sysDark ? 'dark' : 'light';
    try {
      if (target === sysScheme) localStorage.removeItem('pkh-color-scheme');
      else localStorage.setItem('pkh-color-scheme', target);
    } catch {}
    themeMeta.content = target === sysScheme ? 'light dark' : target;
  });

  const CSRF = ${JSON.stringify(state.csrfToken)};
  const dialog = document.getElementById('confirm-dialog');
  const confirmText = document.getElementById('confirm-text');
  const toastRegion = document.getElementById('toast-region');
  const toastLive = document.getElementById('toast-live');
  let pendingConfirm = null;
  let toastSeq = 0;

  function announceToast(message) {
    if (typeof document.ariaNotify === 'function') {
      document.ariaNotify(message);
    } else if (toastLive) {
      toastLive.textContent = '';
      setTimeout(() => { toastLive.textContent = message; }, 30);
    }
  }

  function showToast(message, isError = false, triggerEl = null) {
    if (dialog.open) return;
    toastSeq += 1;
    const el = document.createElement('div');
    el.id = 'pkh-toast-' + toastSeq;
    el.className = 'toast-item' + (isError ? ' is-err' : '');
    el.setAttribute('popover', 'manual');

    const span = document.createElement('span');
    span.textContent = message;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'btn btn-secondary btn-sm';
    closeBtn.textContent = 'Закрыть';
    closeBtn.setAttribute('popovertarget', el.id);
    closeBtn.setAttribute('popovertargetaction', 'hide');
    closeBtn.addEventListener('click', () => {
      if (typeof el.hidePopover === 'function') el.hidePopover();
      el.remove();
      const remaining = toastRegion.querySelector('.toast-item button');
      if (remaining) remaining.focus();
      else if (triggerEl && typeof triggerEl.focus === 'function') triggerEl.focus();
    });

    el.append(span, closeBtn);
    toastRegion.append(el);
    if (typeof el.showPopover === 'function') {
      el.showPopover();
    } else {
      el.classList.add(':popover-open');
    }
    announceToast(message);
  }

  async function postAdmin(endpoint, payload, triggerEl) {
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-PKH-CSRF': CSRF },
        body: JSON.stringify(payload),
      });
      const json = await resp.json();
      if (!resp.ok || !json.ok) {
        showToast(json.error || ('HTTP ' + resp.status), true, triggerEl);
        return false;
      }
      showToast('Изменения сохранены', false, triggerEl);
      setTimeout(() => window.location.reload(), 420);
      return true;
    } catch (err) {
      showToast('Сетевая ошибка: ' + String(err), true, triggerEl);
      return false;
    }
  }

  dialog.addEventListener('close', () => {
    const val = dialog.returnValue;
    dialog.returnValue = '';
    const task = pendingConfirm;
    pendingConfirm = null;
    if (val === 'confirm' && task) {
      void task();
    }
  });

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;

    const run = async () => {
      if (action === 'toggle-setting') {
        await postAdmin('/api/admin/settings/toggle', { key: btn.dataset.key }, btn);
      } else if (action === 'toggle-plugin') {
        await postAdmin('/api/admin/plugins/toggle', { id: btn.dataset.id }, btn);
      } else if (action === 'delete-rule') {
        await postAdmin('/api/admin/delivery-rules/delete', { index: Number(btn.dataset.index) }, btn);
      } else if (action === 'remove-blacklist') {
        await postAdmin('/api/admin/blacklist/remove', { username: btn.dataset.username }, btn);
      } else if (action === 'recover-queue') {
        await postAdmin('/api/admin/retry-queue/recover', {}, btn);
      } else if (action === 'purge-dlq') {
        await postAdmin('/api/admin/retry-queue/purge-dlq', {}, btn);
      }
    };

    if (btn.dataset.confirm) {
      confirmText.textContent = btn.dataset.confirm;
      pendingConfirm = run;
      dialog.showModal();
    } else {
      void run();
    }
  });

  document.getElementById('add-rule-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const keyphrase = document.getElementById('rule-phrase').value.trim();
    const raw = document.getElementById('rule-payload').value.trim();
    const piece = document.getElementById('rule-piece').checked;
    const payload = piece
      ? { keyphrase, piece: true, goods: raw.split(';').map((s) => s.trim()).join('\\n') }
      : { keyphrase, piece: false, message: raw };
    void postAdmin('/api/admin/delivery-rules/add', payload, e.submitter);
  });

  document.getElementById('add-bl-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const username = document.getElementById('bl-user').value.trim();
    const reason = document.getElementById('bl-reason').value.trim();
    void postAdmin('/api/admin/blacklist/add', { username, reason }, e.submitter);
  });
})();
</script>
</body>
</html>`;
}
