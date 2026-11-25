import { escapeHtml } from './render.js';
import type { AdminStateSnapshot } from './admin-controller.js';

const TOGGLE_LABELS: Array<{ key: string; label: string }> = [
  { key: 'auto_restore_sold', label: '♻️ Автовосстановление проданных' },
  { key: 'auto_restore_expired', label: '🕒 Автовосстановление истёкших' },
  { key: 'auto_complete', label: '✅ Автоподтверждение сделок' },
  { key: 'auto_bump', label: '⬆️ Автоподнятие товаров' },
  { key: 'blacklist_auto_refund', label: '🚫 Автовозврат ЧС' },
  { key: 'notifications', label: '🔔 Уведомления Telegram' },
  { key: 'strict_plugin_integrity', label: '🛡️ Строгая проверка SHA-256 плагинов' },
];

/**
 * Renders the interactive Web Admin Panel (`/admin`).
 *
 * Standards applied (modern-web-guidance):
 * - Native `<dialog>` confirmation modal (no `role="dialog"` / `aria-modal`, safe action `autofocus`,
 *   `overscroll-behavior: contain` on `dialog:modal` and `dialog::backdrop`, `returnValue` reset).
 * - Persistent toast notifications (`popover="manual"` inside `<div role="region">`, keyboard-focusable
 *   close button, `ariaNotify()` with pre-populated live-region fallback, suppressed while modal open,
 *   separate `transition-behavior: allow-discrete` + `prefers-reduced-motion` support).
 * - Strict CSP with per-request `nonce` and `require-trusted-types-for 'script'`; client script uses
 *   `textContent` / DOM creation only (no raw `innerHTML` writes).
 */
export function renderAdminPanel(state: AdminStateSnapshot, nonce: string): string {
  const togglesHtml = TOGGLE_LABELS.map(({ key, label }) => {
    const on = Boolean(state.toggles[key]);
    return `<button type="button" class="toggle-btn ${on ? 'is-on' : 'is-off'}" data-action="toggle-setting" data-key="${escapeHtml(key)}" aria-pressed="${on ? 'true' : 'false'}">
      <span>${escapeHtml(label)}</span>
      <strong>${on ? 'ВКЛ' : 'ВЫКЛ'}</strong>
    </button>`;
  }).join('\n');

  const pluginsHtml =
    state.plugins.length === 0
      ? '<p class="muted">Нет зарегистрированных плагинов.</p>'
      : `<table>
      <thead><tr><th>Плагин</th><th>Версия</th><th>Статус</th><th>Действие</th></tr></thead>
      <tbody>${state.plugins
        .map(
          (p) => `<tr>
        <td><code>${escapeHtml(p.id)}</code> — ${escapeHtml(p.name)}</td>
        <td>${escapeHtml(p.version)}</td>
        <td>${p.error ? `❌ ${escapeHtml(p.error)}` : p.enabled ? '🟢 активен' : '⚪ выкл'}</td>
        <td><button type="button" class="btn-sm" data-action="toggle-plugin" data-id="${escapeHtml(p.id)}">${p.enabled ? 'Выключить' : 'Включить'}</button></td>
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
        <td>${r.index + 1}</td>
        <td>${escapeHtml(r.label)}</td>
        <td>${r.piece ? '📦 поштучно' : '💬 текст'}</td>
        <td>${r.piece ? `${r.stock}${r.reserved > 0 ? ` (резерв: ${r.reserved})` : ''}` : r.hasMessage ? 'задан' : 'пусто'}</td>
        <td><button type="button" class="btn-danger" data-confirm="Удалить правило авто-выдачи #${r.index + 1}?" data-action="delete-rule" data-index="${r.index}">Удалить</button></td>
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
        <td>${escapeHtml(b.reason || '—')}</td>
        <td><button type="button" class="btn-danger" data-confirm="Убрать ${escapeHtml(b.username)} из чёрного списка?" data-action="remove-blacklist" data-username="${escapeHtml(b.username)}">Убрать</button></td>
      </tr>`,
        )
        .join('')}</tbody>
    </table>`;

  const queueHtml = state.queue
    ? `<p class="muted">pending: <strong>${state.queue.pending}</strong> · dead (DLQ): <strong>${state.queue.dead}</strong> · всего: <strong>${state.queue.total}</strong></p>
       <div class="row-actions">
         <button type="button" class="btn-primary" data-action="recover-queue">♻️ Повторить DLQ и обработать</button>
         <button type="button" class="btn-danger" data-confirm="Очистить все задачи в Dead-Letter Queue? Действие необратимо." data-action="purge-dlq">🧹 Очистить DLQ</button>
       </div>`
    : '<p class="muted">Сервис очереди повторов не подключён.</p>';

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Админ-панель · PlayerOK Harness</title>
<style>
  :root {
    --bg-light: #f4f6fb;
    --bg-dark: #0f1115;
    --card-light: #ffffff;
    --card-dark: #171a21;
    --border-light: #d7deea;
    --border-dark: #262b36;
    --text-light: #111827;
    --text-dark: #e6e8ec;
    --muted-light: #526071;
    --muted-dark: #8c95a6;
    --brand-light: #0369a1;
    --brand-dark: #38bdf8;
    --brand-text-light: #ffffff;
    --brand-text-dark: #061826;
    --ok-light: #15803d;
    --ok-dark: #4ade80;
    --danger-light: #b91c1c;
    --danger-dark: #f87171;

    --bg: var(--bg-light);
    --card: var(--card-light);
    --border: var(--border-light);
    --text: var(--text-light);
    --muted: var(--muted-light);
    --brand: var(--brand-light);
    --brand-text: var(--brand-text-light);
    --ok: var(--ok-light);
    --danger: var(--danger-light);

    @media (prefers-color-scheme: dark) {
      --bg: var(--bg-dark);
      --card: var(--card-dark);
      --border: var(--border-dark);
      --text: var(--text-dark);
      --muted: var(--muted-dark);
      --brand: var(--brand-dark);
      --brand-text: var(--brand-text-dark);
      --ok: var(--ok-dark);
      --danger: var(--danger-dark);
    }

    @supports (color: light-dark(white, black)) {
      --bg: light-dark(var(--bg-light), var(--bg-dark));
      --card: light-dark(var(--card-light), var(--card-dark));
      --border: light-dark(var(--border-light), var(--border-dark));
      --text: light-dark(var(--text-light), var(--text-dark));
      --muted: light-dark(var(--muted-light), var(--muted-dark));
      --brand: light-dark(var(--brand-light), var(--brand-dark));
      --brand-text: light-dark(var(--brand-text-light), var(--brand-text-dark));
      --ok: light-dark(var(--ok-light), var(--ok-dark));
      --danger: light-dark(var(--danger-light), var(--danger-dark));
    }

    color-scheme: light dark;
    accent-color: var(--brand);
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; background: var(--bg); color: var(--text); }
  header { padding: 14px 24px; border-bottom: 1px solid var(--border); display: flex; gap: 18px; align-items: center; flex-wrap: wrap; }
  header h1 { margin: 0; font-size: 16px; }
  nav { display: flex; gap: 12px; flex-wrap: wrap; }
  nav a { color: var(--muted); text-decoration: none; padding: 4px 8px; border-radius: 6px; }
  nav a.active { color: var(--brand-text); background: var(--brand); font-weight: 600; }
  main { max-width: 1080px; margin: 0 auto; padding: 24px; display: grid; gap: 16px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px 20px; }
  .card h2 { margin: 0 0 12px; font-size: 15px; }
  .muted { color: var(--muted); }
  .toggle-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 10px; }
  .toggle-btn { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font: inherit; cursor: pointer; text-align: left; }
  .toggle-btn.is-on { border-color: var(--ok); }
  .toggle-btn.is-on strong { color: var(--ok); }
  .toggle-btn.is-off strong { color: var(--muted); }
  .form-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; margin-bottom: 12px; }
  input[type="text"], textarea { width: 100%; padding: 8px 10px; border-radius: 7px; border: 1px solid var(--border); background: var(--bg); color: var(--text); font: inherit; }
  .row-actions { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }
  button.btn-primary { background: var(--brand); color: var(--brand-text); border: 0; border-radius: 7px; padding: 8px 14px; font: inherit; font-weight: 600; cursor: pointer; }
  button.btn-sm { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 5px 10px; font: inherit; cursor: pointer; }
  button.btn-danger { background: transparent; color: var(--danger); border: 1px solid var(--danger); border-radius: 6px; padding: 5px 10px; font: inherit; cursor: pointer; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; margin-top: 8px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }

  dialog:modal {
    overscroll-behavior: contain;
    max-width: 440px;
    width: calc(100% - 2rem);
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--card);
    color: var(--text);
    padding: 20px;
  }
  dialog::backdrop {
    overflow: hidden;
    overscroll-behavior: contain;
    background: rgb(0 0 0 / 55%);
  }
  dialog h1 { margin: 0 0 10px; font-size: 1.05rem; }
  dialog form { display: flex; justify-content: flex-end; gap: 10px; margin-top: 16px; }

  #toast-region { position: fixed; right: 16px; bottom: 16px; display: flex; flex-direction: column; gap: 8px; max-width: 360px; z-index: 10; }
  .toast-item {
    position: relative;
    inset: auto;
    margin: 0;
    padding: 10px 14px;
    border-radius: 9px;
    border: 1px solid var(--border);
    background: var(--card);
    color: var(--text);
    box-shadow: 0 6px 20px rgb(0 0 0 / 22%);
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
  <h1>PlayerOK Harness — Админ-панель</h1>
  <nav>
    <a href="/">Обзор</a>
    <a href="/analytics">Аналитика</a>
    <a href="/deals">Сделки</a>
    <a href="/queue">Очередь</a>
    <a href="/audit">Аудит</a>
    <a href="/logs">Логи</a>
    <a href="/admin" class="active">Админка</a>
  </nav>
</header>
<main>
  <section class="card">
    <h2>⚙️ Быстрые переключатели (<code>settings.yaml</code> · backend: <code>${escapeHtml(state.storageBackend)}</code> · logs: <code>${escapeHtml(state.logFormat)}</code>)</h2>
    <div class="toggle-grid">${togglesHtml}</div>
  </section>

  <section class="card">
    <h2>🔌 Плагины Cordis 4</h2>
    ${pluginsHtml}
  </section>

  <section class="card">
    <h2>🚀 Правила авто-выдачи</h2>
    <form id="add-rule-form">
      <div class="form-row">
        <input type="text" id="rule-phrase" placeholder="Ключевая фраза товара (например Steam Key)" required>
        <input type="text" id="rule-payload" placeholder="Текст выдачи или ключи через ;">
      </div>
      <div class="row-actions">
        <label><input type="checkbox" id="rule-piece"> Поштучная выдача (ключи)</label>
        <button type="submit" class="btn-primary">➕ Добавить правило</button>
      </div>
    </form>
    ${rulesHtml}
  </section>

  <section class="card">
    <h2>🚫 Чёрный список</h2>
    <form id="add-bl-form">
      <div class="form-row">
        <input type="text" id="bl-user" placeholder="Никнейм покупателя" required>
        <input type="text" id="bl-reason" placeholder="Причина (необязательно)">
      </div>
      <button type="submit" class="btn-primary">🚫 Добавить в ЧС</button>
    </form>
    ${blacklistHtml}
  </section>

  <section class="card">
    <h2>🔁 Очередь повторов и Dead-Letter Queue</h2>
    ${queueHtml}
  </section>
</main>

<dialog id="confirm-dialog" aria-labelledby="confirm-title">
  <h1 id="confirm-title">Подтвердите действие</h1>
  <p id="confirm-text" class="muted"></p>
  <form method="dialog">
    <button type="submit" value="cancel" class="btn-sm" autofocus>Отмена</button>
    <button type="submit" value="confirm" class="btn-danger">Подтвердить</button>
  </form>
</dialog>

<div id="toast-region" role="region" aria-label="Уведомления"></div>
<p class="visually-hidden">Уведомления панели администратора</p>
<div id="toast-live" class="visually-hidden" aria-live="polite"></div>

<script nonce="${escapeHtml(nonce)}">
(() => {
  if (!window.trustedTypes) {
    window.trustedTypes = { createPolicy: (_name, rules) => rules };
  }
  window.trustedTypes.createPolicy('pkh-admin', {
    createHTML: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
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
    closeBtn.className = 'btn-sm';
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
      setTimeout(() => window.location.reload(), 450);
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
      ? { keyphrase, piece: true, goods: raw.split(';').map((s) => s.trim()).join('\n') }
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
