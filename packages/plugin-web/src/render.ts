/**
 * Server-rendered HTML for the read-only dashboard.
 *
 * Pure functions only: no Cordis, no I/O. Every interpolated value goes through
 * escapeHtml, including attribute values, so a malicious buyer nickname or item
 * name can never break out of the markup.
 */

import {
  ANALYTICS_TOP_ITEMS,
  type AnalyticsItemView,
  type AnalyticsTotals,
  type AnalyticsView,
} from './analytics.js';
import type { AuditEntryView, AuditStatsView, AuditView } from './audit.js';

export interface AccountView {
  id: string;
  username: string;
  email: string | null;
  role: string | null;
  isBlocked: boolean;
}

export interface DealView {
  id: string;
  itemId: string;
  itemName: string;
  price: number;
  status: string;
  date: string;
}

export interface QueueStatsView {
  pending: number;
  dead: number;
  total: number;
}

export interface QueueTaskView {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  nextRunAt: string;
}

export interface BootErrorView {
  module: string;
  stage: string;
  text: string;
}

export interface PluginWidgetView {
  pluginId: string;
  id: string;
  title: string;
  summary: string;
  metrics?: Record<string, string | number>;
}

export interface OverviewView {
  version: string;
  uptimeSeconds: number;
  host: string;
  port: number;
  account: AccountView | null;
  accountError: string | null;
  cachedOrders: number;
  queue: QueueStatsView | null;
  plugins: { enabled: number; total: number };
  bootErrors: BootErrorView[];
  widgets?: PluginWidgetView[];
}

const NAV = [
  { href: '/', label: 'Обзор', key: 'overview' },
  { href: '/analytics', label: 'Аналитика', key: 'analytics' },
  { href: '/deals', label: 'Сделки', key: 'deals' },
  { href: '/queue', label: 'Очередь', key: 'queue' },
  { href: '/audit', label: 'Аудит', key: 'audit' },
  { href: '/logs', label: 'Логи', key: 'logs' },
  { href: '/metrics', label: 'Метрики', key: 'metrics' },
  { href: '/admin', label: 'Админка', key: 'admin' },
] as const;

/**
 * Every page also carries the list of dashboard endpoints at the bottom, so an
 * operator never has to remember a route or go back to the overview for it.
 * Paths are compiled-in constants, not request data, so they need no escaping.
 */
const API_ENDPOINTS = [
  { path: '/api/status', note: 'сводка' },
  { path: '/analytics', note: 'аналитика выручки' },
  { path: '/api/analytics', note: 'аналитика выручки в JSON' },
  { path: '/deals', note: 'кэш сделок' },
  { path: '/api/deals', note: 'кэш сделок в JSON' },
  { path: '/api/queue', note: 'очередь повторов' },
  { path: '/audit', note: 'журнал аудита' },
  { path: '/api/audit', note: 'журнал аудита в JSON' },
  { path: '/metrics', note: 'метрики Prometheus' },
  { path: '/api/widgets', note: 'виджеты внешних плагинов' },
  { path: '/events', note: 'поток Server-Sent Events' },
] as const;

function renderApiList(): string {
  const items = API_ENDPOINTS.map(
    (endpoint) => `  <li><code>${endpoint.path}</code> — ${escapeHtml(endpoint.note)}</li>`,
  ).join('\n');

  return `<section class="card"><h2>JSON API</h2>
<ul>
${items}
</ul></section>`;
}

const STYLE = `
  :root {
    --bg-l: #f6f7fb;
    --bg-d: #090b10;
    --card-l: rgba(255, 255, 255, 0.9);
    --card-d: rgba(17, 20, 29, 0.86);
    --card-2-l: #eef1f7;
    --card-2-d: #171c2b;
    --border-l: rgba(15, 23, 42, 0.11);
    --border-d: rgba(255, 255, 255, 0.09);
    --text-l: #0f172a;
    --text-d: #f1f5f9;
    --muted-l: #475569;
    --muted-d: #94a3b8;
    --accent-l: #2563eb;
    --accent-d: #60a5fa;
    --accent-fg-l: #ffffff;
    --accent-fg-d: #051126;

    --bg: var(--bg-l);
    --card: var(--card-l);
    --card-2: var(--card-2-l);
    --border: var(--border-l);
    --text: var(--text-l);
    --muted: var(--muted-l);
    --accent: var(--accent-l);
    --accent-fg: var(--accent-fg-l);

    @media (prefers-color-scheme: dark) {
      --bg: var(--bg-d);
      --card: var(--card-d);
      --card-2: var(--card-2-d);
      --border: var(--border-d);
      --text: var(--text-d);
      --muted: var(--muted-d);
      --accent: var(--accent-d);
      --accent-fg: var(--accent-fg-d);
    }

    @supports (color: light-dark(white, black)) {
      --bg: light-dark(var(--bg-l), var(--bg-d));
      --card: light-dark(var(--card-l), var(--card-d));
      --card-2: light-dark(var(--card-2-l), var(--card-2-d));
      --border: light-dark(var(--border-l), var(--border-d));
      --text: light-dark(var(--text-l), var(--text-d));
      --muted: light-dark(var(--muted-l), var(--muted-d));
      --accent: light-dark(var(--accent-l), var(--accent-d));
      --accent-fg: light-dark(var(--accent-fg-l), var(--accent-fg-d));
    }

    color-scheme: light dark;
  }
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
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 14px 24px;
    background: var(--card);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border-bottom: 1px solid var(--border);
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
  h1 { margin: 0; font-size: 15.5px; font-weight: 650; letter-spacing: -0.015em; }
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
  main { padding: 26px 24px 36px; max-width: 1140px; margin: 0 auto; }
  h2 {
    margin: 0 0 12px;
    font-size: 12px;
    font-weight: 650;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
  }
  .muted { color: var(--muted); }
  .big {
    margin: 0;
    font-size: 28px;
    font-weight: 700;
    letter-spacing: -0.025em;
    font-variant-numeric: tabular-nums;
    color: var(--text);
  }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 14px; margin: 0 0 16px; }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 18px 20px;
    margin-bottom: 16px;
    box-shadow: 0 12px 32px -24px rgba(0, 0, 0, 0.35);
  }
  .grid .card { margin-bottom: 0; }
  dl { display: grid; grid-template-columns: max-content 1fr; gap: 5px 14px; margin: 0; }
  dt { color: var(--muted); font-size: 13px; }
  dd { margin: 0; word-break: break-word; font-size: 13.5px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 9px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { color: var(--muted); font-weight: 600; font-size: 12px; white-space: nowrap; }
  tbody tr:hover { background: color-mix(in srgb, var(--accent) 4%, transparent); }
  tr:last-child td { border-bottom: 0; }
  td.num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    background: var(--card-2);
    padding: 2px 6px;
    border-radius: 6px;
    color: var(--accent);
  }
  pre {
    margin: 0;
    overflow-x: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    line-height: 1.55;
    white-space: pre-wrap;
    word-break: break-all;
    background: var(--card-2);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px;
  }
  footer { max-width: 1140px; margin: 0 auto; padding: 8px 24px 28px; color: var(--muted); font-size: 12px; }
  ul { margin: 0; padding-left: 18px; }
  ul.bars { list-style: none; padding-left: 0; }
  ul.bars li {
    display: grid;
    grid-template-columns: minmax(140px, 1.4fr) minmax(90px, 2fr) max-content;
    gap: 12px;
    align-items: center;
    padding: 6px 0;
  }
  .bar-label { overflow-wrap: anywhere; font-weight: 500; }
  .bar-track { display: block; height: 9px; background: var(--card-2); border-radius: 999px; overflow: hidden; }
  .bar-fill { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, var(--accent), #818cf8); }
  .bar-value { color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
`;

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function layout(title: string, active: string, content: string): string {
  const nav = NAV.map(
    (item) =>
      `<a href="${item.href}" class="${item.key === active ? 'active' : ''}">${item.label}</a>`,
  ).join(' ');

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="refresh" content="15">
<title>${escapeHtml(title)} · PlayerOK Harness</title>
<style>${STYLE}</style>
</head>
<body>
<header>
  <div class="brand-wrap">
    <div class="brand-badge" aria-hidden="true">PKH</div>
    <h1>PlayerOK Harness</h1>
  </div>
  <nav>${nav}</nav>
</header>
<main>
${content}
${renderApiList()}
</main>
<footer>Режим мониторинга · страница обновляется автоматически каждые 15 с · <a href="/admin" style="color:var(--accent);text-decoration:none;">Открыть Админ-панель</a></footer>
</body>
</html>`;
}

export function renderOverview(view: OverviewView): string {
  const account = renderAccount(view.account, view.accountError);

  const queue = view.queue
    ? `<p class="big">${view.queue.pending} / ${view.queue.dead}</p><p class="muted">pending / dead · всего ${view.queue.total}</p>`
    : '<p class="muted">Служба очереди повторов не подключена</p>';

  const errors =
    view.bootErrors.length === 0
      ? '<p class="muted">Ошибок при последнем запуске нет</p>'
      : `<table>
  <thead><tr><th>Модуль</th><th>Этап</th><th>Ошибка</th></tr></thead>
  <tbody>${view.bootErrors
    .map(
      (error) =>
        `<tr><td>${escapeHtml(error.module)}</td><td>${escapeHtml(error.stage)}</td><td>${escapeHtml(error.text)}</td></tr>`,
    )
    .join('')}</tbody>
</table>`;

  const cards = `<section class="grid">
  <div class="card"><h2>Аккаунт</h2>${account}</div>
  <div class="card"><h2>Кэш сделок</h2><p class="big">${view.cachedOrders}</p><p class="muted">записей в cached_orders</p></div>
  <div class="card"><h2>Очередь повторов</h2>${queue}</div>
  <div class="card"><h2>Плагины</h2><p class="big">${view.plugins.enabled} / ${view.plugins.total}</p><p class="muted">включено / всего</p></div>
</section>`;

  const widgetsBlock =
    view.widgets && view.widgets.length > 0
      ? `<section class="grid">${view.widgets
          .map((widget) => {
            const metricsHtml = widget.metrics
              ? `<dl>${Object.entries(widget.metrics)
                  .map(
                    ([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`,
                  )
                  .join('')}</dl>`
              : '';
            return `<div class="card"><h2>🧩 ${escapeHtml(widget.title)} <span class="muted">(${escapeHtml(widget.pluginId)})</span></h2><p>${escapeHtml(widget.summary)}</p>${metricsHtml}</div>`;
          })
          .join('\n')}</section>`
      : '';

  const meta = `Версия ${escapeHtml(view.version)} · uptime ${view.uptimeSeconds} с · http://${escapeHtml(view.host)}:${view.port}`;

  return layout(
    'Обзор',
    'overview',
    // The endpoint list is appended by layout(), so it stays on every page
    // including this one, and the overview does not repeat it.
    `<p class="muted">${meta}</p>
${cards}
${widgetsBlock}
<section class="card"><h2>Ошибки при запуске</h2>${errors}</section>`,
  );
}

function renderAccount(account: AccountView | null, error: string | null): string {
  if (!account) {
    return `<p class="muted">Аккаунт не подключён${error ? `: ${escapeHtml(error)}` : ''}</p>`;
  }

  return `<dl>
  <dt>ID</dt><dd>${escapeHtml(account.id)}</dd>
  <dt>Ник</dt><dd>${escapeHtml(account.username)}</dd>
  <dt>E-mail</dt><dd>${escapeHtml(account.email ?? '—')}</dd>
  <dt>Роль</dt><dd>${escapeHtml(account.role ?? '—')}</dd>
  <dt>Блокировка</dt><dd>${account.isBlocked ? 'да' : 'нет'}</dd>
</dl>`;
}

/** Money for the dashboard: two decimals, or "нет данных" when the value is missing. */
function formatMoney(value: number): string {
  return Number.isFinite(value) ? `${value.toFixed(2)} ₽` : 'нет данных';
}

function formatAverage(totals: AnalyticsTotals): string {
  return totals.averageOrderValue === null ? 'нет данных' : formatMoney(totals.averageOrderValue);
}

function renderTopItems(items: AnalyticsItemView[]): string {
  const peak = items.reduce(
    (max, item) => (Number.isFinite(item.revenue) ? Math.max(max, item.revenue) : max),
    0,
  );

  const rows = items
    .map((item) => {
      // The bar is a share of the revenue leader, clamped so the markup is always valid CSS.
      const ratio = peak > 0 && item.revenue > 0 ? Math.round((item.revenue / peak) * 100) : 0;
      const width = ratio > 0 ? Math.max(2, Math.min(100, ratio)) : 0;
      return `<li>
  <span class="bar-label">${escapeHtml(item.itemName)} <span class="muted">${escapeHtml(item.itemId)}</span></span>
  <span class="bar-track"><span class="bar-fill" style="width:${width}%"></span></span>
  <span class="bar-value">${escapeHtml(formatMoney(item.revenue))} · ${escapeHtml(item.orders)}</span>
</li>`;
    })
    .join('');

  return `<ul class="bars">${rows}</ul>`;
}

export function renderAnalytics(view: AnalyticsView): string {
  const periods: Array<{ label: string; totals: AnalyticsTotals }> = [
    { label: 'Сегодня', totals: view.today },
    { label: 'Последние 7 дней', totals: view.last7Days },
    { label: 'Последние 30 дней', totals: view.last30Days },
    { label: 'Всё время', totals: view.allTime },
  ];

  const table = `<table>
  <thead><tr><th>Период</th><th class="num">Выручка, ₽</th><th class="num">Заказов</th><th class="num">Средний чек</th></tr></thead>
  <tbody>${periods
    .map(
      (period) => `<tr>
  <td>${escapeHtml(period.label)}</td>
  <td class="num">${escapeHtml(formatMoney(period.totals.revenue))}</td>
  <td class="num">${period.totals.orders}</td>
  <td class="num">${escapeHtml(formatAverage(period.totals))}</td>
</tr>`,
    )
    .join('')}</tbody>
</table>`;

  const emptyHint =
    view.cachedOrders === 0 ? '<p class="muted">Кэш сделок пуст — нет данных для аналитики</p>' : '';
  const bars =
    view.topItems.length === 0
      ? '<p class="muted">нет данных</p>'
      : renderTopItems(view.topItems);

  return layout(
    'Аналитика',
    'analytics',
    `<section class="card">
  <h2>Выручка по периодам</h2>
  ${emptyHint}
  ${table}
  <p class="muted">Записей в кэше сделок: ${view.cachedOrders} · снимок ${escapeHtml(view.generatedAt)}</p>
</section>
<section class="card">
  <h2>Топ-${ANALYTICS_TOP_ITEMS} товаров по выручке · всё время</h2>
  ${bars}
</section>`,
  );
}

export function renderDeals(data: { total: number; deals: DealView[] }): string {
  if (data.deals.length === 0) {
    return layout(
      'Сделки',
      'deals',
      '<section class="card"><h2>Сделки</h2><p class="muted">Кэш сделок пуст</p></section>',
    );
  }

  const rows = data.deals
    .map(
      (deal) => `<tr>
  <td>${escapeHtml(deal.date)}</td>
  <td>${escapeHtml(deal.itemName)}</td>
  <td>${escapeHtml(deal.id)}</td>
  <td>${escapeHtml(deal.status)}</td>
  <td class="num">${escapeHtml(deal.price)}</td>
</tr>`,
    )
    .join('');

  return layout(
    'Сделки',
    'deals',
    `<section class="card">
  <h2>Кэш сделок · ${data.deals.length} из ${data.total}</h2>
  <table>
    <thead><tr><th>Дата</th><th>Товар</th><th>ID сделки</th><th>Статус</th><th>Цена, ₽</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
</section>`,
  );
}

export function renderQueue(data: { stats: QueueStatsView | null; tasks: QueueTaskView[] }): string {
  if (!data.stats) {
    return layout(
      'Очередь',
      'queue',
      '<section class="card"><h2>Очередь повторов</h2><p class="muted">Служба очереди повторов не подключена</p></section>',
    );
  }

  const body =
    data.tasks.length === 0
      ? '<p class="muted">Задач нет</p>'
      : `<table>
  <thead><tr><th>Статус</th><th>Тип</th><th>Попытки</th><th>Следующий запуск</th><th>Ошибка</th><th>ID</th></tr></thead>
  <tbody>${data.tasks
    .map(
      (task) => `<tr>
  <td>${escapeHtml(task.status)}</td>
  <td>${escapeHtml(task.kind)}</td>
  <td class="num">${task.attempts} / ${task.maxAttempts}</td>
  <td>${escapeHtml(task.nextRunAt)}</td>
  <td>${escapeHtml(task.lastError ?? '—')}</td>
  <td>${escapeHtml(task.id)}</td>
</tr>`,
    )
    .join('')}</tbody>
</table>`;

  return layout(
    'Очередь',
    'queue',
    `<section class="card">
  <h2>Очередь повторов</h2>
  <p class="muted">pending: ${data.stats.pending} · dead: ${data.stats.dead} · всего: ${data.stats.total}</p>
  ${body}
</section>`,
  );
}

function renderAuditRow(entry: AuditEntryView): string {
  return `<tr>
  <td>${escapeHtml(entry.at.length > 0 ? entry.at : '—')}</td>
  <td><code>${escapeHtml(entry.action)}</code></td>
  <td>${escapeHtml(entry.outcome)}</td>
  <td>${escapeHtml(entry.title.length > 0 ? entry.title : '—')}</td>
</tr>`;
}

/** Counters are decoration: absent or broken statistics render as nothing. */
function renderAuditStats(stats: AuditStatsView | null): string {
  if (!stats) return '';

  const parts: string[] = [];
  if (stats.total !== null) parts.push(`всего записей: ${stats.total}`);
  if (stats.byAction.length > 0) {
    parts.push(
      `по действиям: ${stats.byAction
        .slice(0, 12)
        .map((bucket) => `${escapeHtml(bucket.key)}=${bucket.count}`)
        .join(', ')}`,
    );
  }
  if (stats.byOutcome.length > 0) {
    parts.push(
      `по исходам: ${stats.byOutcome
        .slice(0, 12)
        .map((bucket) => `${escapeHtml(bucket.key)}=${bucket.count}`)
        .join(', ')}`,
    );
  }

  return parts.length === 0 ? '' : `<p class="muted">${parts.join(' · ')}</p>`;
}

/**
 * Audit trail page. The service is optional, so the page has three states and
 * none of them can throw: not mounted (explanation), mounted but unreadable
 * (explanation plus the error), and readable (newest-first table).
 */
export function renderAudit(view: AuditView): string {
  if (!view.available) {
    return layout(
      'Аудит',
      'audit',
      `<section class="card">
  <h2>Журнал аудита</h2>
  <p class="muted">Служба аудита не подключена</p>
  <p class="muted">Страница работает и без неё: записи появятся здесь, как только в приложении смонтирована служба <code>audit</code>.</p>
</section>`,
    );
  }

  const filter = view.action === null ? '' : ` · фильтр: ${escapeHtml(view.action)}`;
  const error =
    view.error === null
      ? ''
      : `<p class="muted">Не удалось прочитать журнал: ${escapeHtml(view.error)}</p>`;
  const actions =
    view.actions.length === 0
      ? ''
      : `<p class="muted">Действия: ${view.actions.slice(0, 12).map((action) => escapeHtml(action)).join(', ')}</p>`;

  const body =
    view.entries.length === 0
      ? '<p class="muted">Записей нет</p>'
      : `<table>
  <thead><tr><th>Время</th><th>Действие</th><th>Исход</th><th>Событие</th></tr></thead>
  <tbody>${view.entries.map(renderAuditRow).join('')}</tbody>
</table>`;

  return layout(
    'Аудит',
    'audit',
    `<section class="card">
  <h2>Журнал аудита</h2>
  <p class="muted">Показано ${view.entries.length} из ${view.total}${filter}</p>
  ${error}
  ${actions}
  ${renderAuditStats(view.stats)}
  ${body}
</section>`,
  );
}

export function renderLogs(lines: string[]): string {
  const body =
    lines.length === 0
      ? '<p class="muted">Источник логов не подключён или пуст</p>'
      : `<pre>${escapeHtml(lines.join('\n'))}</pre>`;

  return layout('Логи', 'logs', `<section class="card"><h2>Последние 200 строк</h2>${body}</section>`);
}

export function renderUnauthorized(): string {
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>401 · PlayerOK Harness</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<section class="card">
  <h2>Требуется токен доступа</h2>
  <p class="muted">Панель доступна только с токеном. Передайте его один раз в адресе страницы:</p>
  <p><code>/?token=ВАШ_ТОКЕН</code></p>
  <p class="muted">Токен задаётся в конфиге плагина или переменной окружения PKH_WEB_TOKEN.</p>
</section>
</main>
</body>
</html>`;
}

export function renderNotFound(): string {
  return layout(
    '404',
    '',
    '<section class="card"><h2>404</h2><p class="muted">Страница не найдена</p></section>',
  );
}
