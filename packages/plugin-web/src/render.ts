/**
 * Server-rendered HTML for the read-only dashboard.
 *
 * Pure functions only: no Cordis, no I/O. Every interpolated value goes through
 * escapeHtml, including attribute values, so a malicious buyer nickname or item
 * name can never break out of the markup.
 */

import type { WebExtensionPageView } from '@pkh/core';
import {
  ANALYTICS_TOP_ITEMS,
  type AnalyticsItemView,
  type AnalyticsTotals,
  type AnalyticsView,
} from './analytics.js';
import type { AuditEntryView, AuditStatsView, AuditView } from './audit.js';
import {
  WEB_UI_CSS,
  WEB_THEME_INIT,
  renderWebHeader,
  renderOperationsNav,
  type WebNavItemView,
} from './ui-theme.js';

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
  username?: string | null;
  price: number;
  status: string;
  date: string;
}

export interface DealsPageView {
  total: number;
  totalFiltered?: number;
  page?: number;
  pageSize?: number;
  totalPages?: number;
  query?: string;
  status?: string;
  deals: DealView[];
}

export interface QueueStatsView {
  pending: number;
  dead: number;
  total: number;
  paused?: number;
  processing?: number;
  queuePaused?: boolean;
}

export interface QueueTaskView {
  id: string;
  kind: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  nextRunAt: string;
  createdAt?: string;
  itemName?: string | null;
  dedupeKey?: string | null;
  payloadSummary?: string | null;
  isIdempotent?: boolean;
}

export interface RenderPageOptions {
  nonce?: string;
  sseEpoch?: string;
  navItems?: readonly WebNavItemView[];
}

export interface QueueRenderOptions extends RenderPageOptions {
  csrfToken?: string;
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

export interface TransportOverviewView {
  mode: string;
  wsState: string;
  cookieAgeSeconds: number;
  singleflightSaved: number;
  driftEventsTotal: number;
  safeReadOnly: boolean;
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
  transport?: TransportOverviewView | null;
  walStats?: { busy: number; log: number; checkpointed: number } | null;
}


const API_ENDPOINTS = [
  { path: '/api/status', note: 'сводка состояния' },
  { path: '/analytics', note: 'аналитика выручки' },
  { path: '/api/analytics', note: 'данные аналитики' },
  { path: '/deals', note: 'кэш сделок' },
  { path: '/api/deals', note: 'список сделок' },
  { path: '/api/queue', note: 'очередь повторов' },
  { path: '/audit', note: 'журнал аудита' },
  { path: '/api/audit', note: 'данные аудита' },
  { path: '/metrics', note: 'метрики Prometheus' },
  { path: '/api/widgets', note: 'виджеты плагинов' },
  { path: '/events', note: 'поток событий в реальном времени' },
] as const;

const API_LIST = `<footer class="read-footer">
  <details class="read-disclosure">
    <summary>Служебные адреса и выгрузка данных</summary>
    <ul class="read-endpoints" role="list">${API_ENDPOINTS.map(
      ({ path, note }) => `<li><a href="${path}"><code>${path}</code></a><span>${note}</span></li>`,
    ).join('')}</ul>
  </details>
</footer>`;

const READ_ONLY_CSS = `
  :root {
    --in-oklab: ;
    --ov-shadow: 0 1px 2px rgb(24 36 52 / 5%), 0 6px 18px -6px rgb(24 36 52 / 8%);
    --ov-shadow-hover: 0 2px 6px rgb(24 36 52 / 7%), 0 12px 26px -8px rgb(24 36 52 / 12%);
  }
  @supports (background: linear-gradient(in oklab, white, black)) {
    :root { --in-oklab: in oklab; }
  }
  :root[data-theme="dark"] {
    --ov-shadow: 0 1px 2px rgb(0 0 0 / 28%), 0 10px 24px -10px rgb(0 0 0 / 45%);
    --ov-shadow-hover: 0 2px 6px rgb(0 0 0 / 34%), 0 14px 30px -10px rgb(0 0 0 / 55%);
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme]) {
      --ov-shadow: 0 1px 2px rgb(0 0 0 / 28%), 0 10px 24px -10px rgb(0 0 0 / 45%);
      --ov-shadow-hover: 0 2px 6px rgb(0 0 0 / 34%), 0 14px 30px -10px rgb(0 0 0 / 55%);
    }
  }
  .read-page-head { display: flex; flex-wrap: wrap; align-items: start; justify-content: space-between; gap: .85rem 1.25rem; }
  .read-button {
    display: inline-flex; align-items: center; justify-content: center; gap: .4rem; min-block-size: 2.5rem;
    padding: .45rem .85rem; border: 1px solid var(--input-border); border-radius: var(--radius);
    background: var(--surface); color: var(--text); font-size: .875rem; font-weight: 620; text-decoration: none;
    transition: background-color .16s ease, border-color .16s ease;
  }
  .read-button:hover { background: var(--subtle); }
  .read-button-sm { min-block-size: 2.1rem; padding: .3rem .7rem; font-size: .8125rem; }
  .read-button-primary { border-color: var(--accent); background: var(--accent); color: var(--on-accent); }
  .read-button-primary:hover { border-color: var(--accent-hover); background: var(--accent-hover); }
  .read-page { display: grid; gap: 1.25rem; min-inline-size: 0; }
  .read-panel {
    display: grid; gap: .875rem; align-content: start; min-inline-size: 0;
    padding: clamp(.875rem, 2vw, 1.25rem);
    background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius);
    overflow-wrap: anywhere;
  }
  .read-panel-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem .9rem; }
  .read-panel-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
  .read-h2 { margin: 0; font-size: 1.125rem; font-weight: 660; line-height: 1.3; text-wrap: balance; }
  .read-muted { margin: 0; color: var(--muted); font-size: .875rem; }
  .read-meta {
    display: flex; flex-wrap: wrap; gap: .65rem 1.75rem; margin: 0; padding: 0 0 .8rem;
    border-block-end: 1px solid var(--line); font-size: .875rem; overflow-wrap: anywhere;
  }
  .read-meta dt, .read-pairs dt { color: var(--muted); }
  .read-meta dd, .read-pairs dd { min-inline-size: 0; margin: 0; }
  .read-pairs {
    display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 2fr);
    gap: .4rem .75rem; margin: 0; font-size: .875rem;
  }
  .read-kpis, .read-widgets {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14.5rem), 1fr)); gap: .85rem;
  }
  .read-kpi { gap: .4rem; }
  .read-kpi h2 { margin: 0; font-size: .875rem; font-weight: 630; }
  .read-kpi-value { margin: 0; font-size: clamp(1.5rem, 1.35rem + .7vw, 2rem); font-weight: 680; line-height: 1.2; font-variant-numeric: tabular-nums; }
  .read-kpi-unit { color: var(--muted); font-size: .875rem; font-weight: 450; }
  .read-overview { container: read-overview / inline-size; }
  .read-overview-pair { display: grid; align-items: stretch; gap: .85rem; }
  @container read-overview (min-width: 48rem) {
    .read-overview-pair { grid-template-columns: minmax(0, 1fr) minmax(0, 1.25fr); }
  }
  .read-account-name { margin: 0; font-size: 1.3rem; font-weight: 680; line-height: 1.25; }
  .read-widgets { margin-block-start: .75rem; }
  .read-widget-title { margin: 0; font-size: 1rem; font-weight: 650; text-wrap: balance; }
  .read-widget-summary { margin: 0; text-wrap: pretty; }

  /* Overview visual system */
  .ov-hero {
    container: ov-hero / inline-size;
    display: grid; gap: 1rem;
    padding: clamp(1.1rem, 2.5vw, 1.6rem);
    border: 1px solid color-mix(in oklab, var(--accent) 20%, var(--line));
    border-radius: .85rem;
    background: linear-gradient(135deg var(--in-oklab), var(--surface) 38%, color-mix(in oklab, var(--accent-soft) 68%, var(--surface)));
    box-shadow: var(--ov-shadow);
  }
  .ov-hero-top { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 1rem 1.5rem; }
  .ov-hero-copy { display: grid; gap: .45rem; min-inline-size: 0; }
  .ov-hero-kicker { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
  .ov-hero-copy h1 {
    margin: 0; font-size: clamp(1.75rem, 1.35rem + 1.3vw, 2.4rem); font-weight: 710;
    line-height: 1.12; letter-spacing: -.028em; text-wrap: balance;
  }
  .ov-hero-copy p { margin: 0; max-inline-size: 58ch; color: var(--muted); text-wrap: pretty; }
  .ov-hero-actions { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem; }
  .ov-chips {
    display: flex; flex-wrap: wrap; gap: .5rem; margin: 0; padding: .85rem 0 0;
    border-block-start: 1px solid color-mix(in oklab, var(--line) 85%, transparent);
  }
  .ov-chip {
    display: inline-flex; align-items: center; gap: .45rem; min-block-size: 2rem;
    padding: .2rem .68rem; border: 1px solid var(--line); border-radius: 999px;
    background: var(--surface); color: var(--muted); font-size: .8125rem;
  }
  .ov-chip dt { margin: 0; }
  .ov-chip dd { margin: 0; color: var(--text); font-weight: 630; font-variant-numeric: tabular-nums; }
  .ov-chip code { font-size: .79rem; }
  .ov-icon { width: 1rem; height: 1rem; flex: none; fill: none; stroke: currentColor; stroke-width: 1.85; stroke-linecap: round; stroke-linejoin: round; }

  .ov-card {
    display: grid; gap: .9rem; align-content: start; min-inline-size: 0;
    padding: clamp(1rem, 2.2vw, 1.35rem);
    background: var(--surface); border: 1px solid var(--line); border-radius: .85rem;
    box-shadow: var(--ov-shadow); overflow-wrap: anywhere;
    transition: border-color .16s ease, box-shadow .16s ease, transform .16s ease;
  }
  .ov-kpis {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15.5rem), 1fr));
    gap: .85rem;
  }
  .ov-kpi {
    grid-row: span 3;
    grid-template-rows: auto 1fr auto;
    grid-template-rows: subgrid;
    gap: .75rem;
    background: linear-gradient(180deg var(--in-oklab), var(--surface) 55%, color-mix(in oklab, var(--subtle) 55%, var(--surface)));
  }
  .ov-kpi:hover { border-color: color-mix(in oklab, var(--accent) 42%, var(--line)); box-shadow: var(--ov-shadow-hover); transform: translateY(-1px); }
  .ov-kpi-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem .65rem; }
  .ov-kpi-title-wrap { display: flex; align-items: center; gap: .6rem; flex: 1 1 8.5rem; min-inline-size: 0; }
  .ov-kpi-title-wrap h2 { margin: 0; font-size: .9375rem; font-weight: 660; line-height: 1.25; text-wrap: balance; }
  .ov-kpi-head .read-status, .ov-hero-kicker .read-status, .read-panel-head .read-status {
    flex: none; white-space: nowrap; overflow-wrap: normal;
  }
  .ov-icon-badge {
    width: 2.25rem; height: 2.25rem; display: grid; place-items: center; flex: none;
    border-radius: .6rem; background: var(--subtle); color: var(--muted);
    border: 1px solid color-mix(in oklab, var(--line) 80%, transparent);
  }
  .ov-icon-badge.info { background: var(--accent-soft); color: var(--accent-ink); border-color: color-mix(in oklab, var(--accent) 24%, transparent); }
  .ov-icon-badge.ok { background: var(--ok-soft); color: var(--ok); border-color: color-mix(in oklab, var(--ok) 24%, transparent); }
  .ov-icon-badge.warn { background: var(--warn-soft); color: var(--warn); border-color: color-mix(in oklab, var(--warn) 24%, transparent); }
  .ov-icon-badge.danger { background: var(--danger-soft); color: var(--danger); border-color: color-mix(in oklab, var(--danger) 24%, transparent); }
  .ov-kpi-body { display: grid; align-content: start; gap: .3rem; }
  .ov-kpi-value {
    margin: 0; font-size: clamp(1.65rem, 1.35rem + .85vw, 2.25rem); font-weight: 720;
    line-height: 1.12; letter-spacing: -.02em; font-variant-numeric: tabular-nums;
  }
  .ov-kpi-unit { color: var(--muted); font-size: .9375rem; font-weight: 500; }
  .ov-kpi-sub { margin: 0; color: var(--muted); font-size: .8375rem; text-wrap: pretty; }
  .ov-kpi-foot {
    display: flex; align-items: center; justify-content: space-between; gap: .5rem;
    padding-block-start: .7rem; border-block-start: 1px solid var(--line);
  }
  .ov-kpi-link {
    display: inline-flex; align-items: center; gap: .35rem; min-block-size: 2rem;
    font-size: .8375rem; font-weight: 640; text-decoration: none;
  }
  .ov-kpi-link:hover { text-decoration: underline; }

  .ov-account { container: ov-account / inline-size; grid-template-rows: auto 1fr; }
  .ov-account-hero {
    display: flex; flex-wrap: wrap; align-items: center; gap: .85rem;
    padding: .85rem; border: 1px solid var(--line); border-radius: .68rem;
    background: linear-gradient(135deg var(--in-oklab), var(--bg), color-mix(in oklab, var(--accent-soft) 45%, var(--bg)));
  }
  .ov-avatar {
    width: 3rem; height: 3rem; display: grid; place-items: center; flex: none;
    border-radius: .75rem; font-size: 1rem; font-weight: 740; letter-spacing: .03em;
    background: linear-gradient(145deg var(--in-oklab), var(--accent), var(--accent-hover));
    color: var(--on-accent);
  }
  .ov-account-ident { min-inline-size: 0; display: grid; gap: .15rem; }
  .ov-account-name { margin: 0; font-size: 1.25rem; font-weight: 700; line-height: 1.2; overflow-wrap: anywhere; }
  .ov-account-role { margin: 0; color: var(--muted); font-size: .8125rem; }
  .ov-kv-list { display: grid; gap: 0; margin: 0; }
  .ov-kv-row {
    display: grid; grid-template-columns: minmax(6.5rem, auto) minmax(0, 1fr);
    align-items: baseline; gap: .35rem .85rem;
    padding-block: .55rem; border-block-end: 1px solid var(--line); font-size: .875rem;
  }
  .ov-kv-row:last-child { border-block-end: 0; padding-block-end: 0; }
  .ov-kv-row dt { margin: 0; color: var(--muted); font-weight: 520; }
  .ov-kv-row dd { margin: 0; min-inline-size: 0; text-align: end; overflow-wrap: anywhere; }
  .ov-kv-row dd code { font-size: .8rem; }
  @container ov-account (max-width: 22rem) {
    .ov-kv-row { grid-template-columns: minmax(0, 1fr); }
    .ov-kv-row dd { text-align: start; }
  }

  .ov-boot { grid-template-rows: auto 1fr; }
  .ov-health-box {
    display: grid; justify-items: start; align-content: space-between; gap: 1rem;
    padding: 1rem; border: 1px solid color-mix(in oklab, var(--ok) 26%, var(--line));
    border-radius: .68rem;
    background: linear-gradient(160deg var(--in-oklab), var(--ok-soft), var(--surface) 75%);
  }
  .ov-health-lead { display: flex; align-items: flex-start; gap: .8rem; }
  .ov-health-copy { display: grid; gap: .2rem; }
  .ov-health-copy strong { font-size: .95rem; font-weight: 670; color: var(--text); }
  .ov-health-copy p { margin: 0; color: var(--muted); font-size: .85rem; text-wrap: pretty; }
  .ov-quick-links { display: flex; flex-wrap: wrap; gap: .45rem; }

  .ov-section-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .4rem .8rem; margin-block-end: .75rem; }
  .ov-widgets {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
    gap: .85rem;
  }
  .ov-widget {
    grid-row: span 3;
    grid-template-rows: auto 1fr auto;
    grid-template-rows: subgrid;
    gap: .65rem;
  }
  .ov-widget-head { display: flex; align-items: flex-start; justify-content: space-between; gap: .5rem; }
  .ov-status-inline { display: inline-flex; align-items: center; gap: .35rem; }
  @media (prefers-reduced-motion: reduce) {
    .ov-card, .read-button { transition: none; }
    .ov-kpi:hover { transform: none; }
  }
  .read-status {
    display: inline-flex; align-items: center; gap: .32rem; max-inline-size: 100%; padding: .2rem .55rem;
    border: 1px solid transparent; border-radius: 999px; background: var(--subtle);
    color: var(--text); font-size: .8125rem; font-weight: 650; line-height: 1.3; overflow-wrap: anywhere;
  }
  .read-status.info { color: var(--accent-ink); background: var(--accent-soft); }
  .read-status.ok { color: var(--ok); background: var(--ok-soft); }
  .read-status.warn { color: var(--warn); background: var(--warn-soft); }
  .read-status.danger { color: var(--danger); background: var(--danger-soft); }
  .read-notice { padding: .85rem .95rem; border-inline-start: 3px solid var(--line); border-radius: .5rem; background: var(--subtle); }
  .read-notice p { margin: 0; }
  .read-notice p + p { margin-block-start: .35rem; }
  .read-notice.danger { border-color: var(--danger); background: var(--danger-soft); }
  .read-notice.danger strong { color: var(--danger); }

  .read-table-frame { container: read-table / inline-size; }
  .read-table-scroll, .read-logs {
    max-block-size: min(35rem, 65vh); min-inline-size: 0; overscroll-behavior-inline: contain;
    border: 1px solid var(--line); border-radius: var(--radius);
  }
  .read-table { inline-size: 100%; min-inline-size: 35rem; border-spacing: 0; font-size: .875rem; }
  .read-table-frame[data-size="compact"] .read-table { min-inline-size: 24rem; }
  .read-table-frame[data-size="wide"] .read-table { min-inline-size: 43rem; }
  .read-scroll-hint { display: none; margin-block-end: .5rem; }
  @container read-table (max-width: calc(24rem + 2px)) {
    .read-table-frame[data-size="compact"] .read-scroll-hint { display: block; }
  }
  @container read-table (max-width: calc(35rem + 2px)) {
    .read-table-frame[data-size="standard"] .read-scroll-hint { display: block; }
  }
  @container read-table (max-width: calc(43rem + 2px)) {
    .read-table-frame[data-size="wide"] .read-scroll-hint { display: block; }
  }
  .read-table :is(th, td) { padding: .65rem .75rem; text-align: start; vertical-align: top; }
  .read-table thead { position: sticky; inset-block-start: 0; z-index: 1; }
  .read-table thead th {
    color: var(--muted); background: var(--subtle); font-size: .8125rem; font-weight: 670; white-space: nowrap;
    border-block-end: 1px solid var(--line);
  }
  .read-table tbody th { font-weight: 620; }
  .read-table tbody tr:not(:last-child) > * { border-block-end: 1px solid var(--line); }
  .read-table .read-num { text-align: end; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .read-table .read-date, .read-table .read-id { font-size: .8125rem; }
  .read-table .read-date { white-space: nowrap; }
  .read-table .read-long { inline-size: 27%; min-inline-size: 9rem; }
  .read-logs { margin: 0; padding: .5rem; background: var(--subtle); font-size: .8125rem; line-height: 1.5; white-space: pre; }
  .log-list { display: grid; gap: 2px; font-family: var(--mono); }
  .log-row { display: flex; align-items: baseline; gap: .6rem; padding: .22rem .5rem; border-radius: .35rem; white-space: pre-wrap; overflow-wrap: anywhere; }
  .log-row:hover { background: var(--surface); }
  .log-row[data-level="error"] { background: var(--danger-soft); color: var(--danger); }
  .log-row[data-level="warn"] { background: var(--warn-soft); color: var(--warn); }
  .log-row[data-level="debug"] { color: var(--muted); }
  .log-time { color: var(--muted); flex: none; font-variant-numeric: tabular-nums; }
  .log-badge { flex: none; min-inline-size: 3.6rem; padding: .05rem .35rem; border-radius: .25rem; text-align: center; font-size: .72rem; font-weight: 700; background: var(--surface); color: var(--muted); border: 1px solid var(--line); }
  .log-row[data-level="info"] .log-badge { color: var(--accent-ink); background: var(--accent-soft); border-color: transparent; }
  .log-row[data-level="warn"] .log-badge { color: var(--warn); background: var(--warn-soft); border-color: currentColor; }
  .log-row[data-level="error"] .log-badge { color: var(--danger); background: var(--danger-soft); border-color: currentColor; }
  .log-scope { flex: none; min-inline-size: 8.5rem; color: var(--muted); font-weight: 600; }
  .log-msg { min-inline-size: 0; flex: 1; }

  .queue-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .65rem; }
  .queue-actions { display: flex; flex-wrap: wrap; gap: .45rem; align-items: center; }
  .queue-filters { display: flex; flex-wrap: wrap; gap: .35rem; }
  .queue-filter-btn {
    min-block-size: 2.15rem; padding: .25rem .7rem; border: 1px solid var(--line); border-radius: 999px;
    background: var(--subtle); color: var(--muted); font-size: .8125rem; font-weight: 620;
  }
  .queue-filter-btn:hover { color: var(--text); border-color: var(--input-border); }
  .queue-filter-btn[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent-ink); border-color: var(--accent); }
  .queue-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: .35rem;
    min-block-size: 2.25rem; padding: .3rem .65rem; border: 1px solid var(--input-border);
    border-radius: var(--radius); background: var(--surface); color: var(--text); font-size: .8125rem; font-weight: 620;
  }
  .queue-btn:hover:not(:disabled) { background: var(--subtle); }
  .queue-btn-sm { min-block-size: 1.95rem; padding: .2rem .5rem; font-size: .78rem; }
  .queue-btn-primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .queue-btn-primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
  .queue-btn-warn { border-color: var(--warn); color: var(--warn); }
  .queue-btn-warn:hover:not(:disabled) { background: var(--warn-soft); }
  .queue-btn-danger { border-color: var(--danger); color: var(--danger); }
  .queue-btn-danger:hover:not(:disabled) { background: var(--danger-soft); }
  .queue-btn:disabled { opacity: .55; cursor: default; }
  .queue-row-actions { display: flex; flex-wrap: wrap; gap: .3rem; }
  .queue-kind-title { display: block; font-weight: 640; }
  .queue-kind-sub { display: block; color: var(--muted); font-size: .78rem; margin-block-start: .1rem; }
  .queue-status-bar { min-block-size: 1.4rem; }
  .queue-status-bar p { margin: 0; font-size: .875rem; }
  .queue-status-bar p:not(:empty) { padding: .45rem .7rem; border-radius: var(--radius); border-inline-start: 3px solid var(--ok); background: var(--ok-soft); color: var(--ok); }
  .queue-status-bar p[data-tone="error"]:not(:empty) { border-color: var(--danger); background: var(--danger-soft); color: var(--danger); }
  .queue-kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 8.5rem), 1fr)); gap: .6rem; }
  .queue-kpi-card { padding: .65rem .8rem; border: 1px solid var(--line); border-radius: var(--radius); background: var(--subtle); }
  .queue-kpi-card dt { font-size: .78rem; color: var(--muted); }
  .queue-kpi-card dd { margin: .15rem 0 0; font-size: 1.25rem; font-weight: 700; font-variant-numeric: tabular-nums; }
  .queue-kpi-card dd code { font-size: .75rem; font-weight: 500; color: var(--muted); margin-inline-start: .3rem; }
  .queue-dialog:modal { width: min(28rem, calc(100% - 2rem)); padding: 1.15rem; border: 1px solid var(--input-border); border-radius: .75rem; background: var(--surface); color: var(--text); overscroll-behavior: contain; }
  .queue-dialog::backdrop { overflow: hidden; overscroll-behavior: contain; background: rgb(0 0 0 / 55%); }
  .queue-dialog h1 { margin: 0; font-size: 1.125rem; }
  .queue-dialog p { margin: .5rem 0 1rem; color: var(--muted); overflow-wrap: anywhere; }
  .queue-dialog-fields { display: grid; gap: .75rem; margin: .85rem 0 1.1rem; }
  .queue-dialog-field { display: grid; gap: .25rem; }
  .queue-dialog-field label { font-size: .85rem; font-weight: 620; }
  .queue-dialog-field input { min-block-size: 2.35rem; padding: .35rem .6rem; border: 1px solid var(--input-border); border-radius: var(--radius); background: var(--surface); color: var(--text); }
  .queue-dialog-actions { display: flex; justify-content: flex-end; gap: .5rem; }
  @container read-table (max-width: 40rem) {
    .queue-responsive-table, .queue-responsive-table thead, .queue-responsive-table tbody, .queue-responsive-table tr, .queue-responsive-table th, .queue-responsive-table td { display: block; }
    .queue-responsive-table { min-inline-size: 0 !important; }
    .queue-responsive-table thead { display: none; }
    .queue-responsive-table tr { margin-block-end: .75rem; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
    .queue-responsive-table tbody th { position: sticky; inset-block-start: 0; z-index: 2; background: var(--subtle); border-block-end: 1px solid var(--line); }
    .queue-responsive-table td { border-block-end: 0 !important; padding: .4rem .7rem; text-align: start !important; white-space: normal !important; }
    .queue-responsive-table td[data-label]::before { content: attr(data-label) ": "; font-weight: 640; color: var(--muted); }
  }

  .bars { margin: 0; padding-inline-start: 1.25rem; }
  .bars li { padding-block: .65rem; }
  .bars li:not(:last-child) { border-block-end: 1px solid var(--line); }
  .bars li::marker { color: var(--muted); }
  .read-rank-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: .25rem 1rem; }
  .read-rank-title { font-weight: 650; }
  .read-rank-total { font-variant-numeric: tabular-nums; }
  .read-bar-track { display: block; block-size: .35rem; margin-block-start: .6rem; background: var(--subtle); border-radius: var(--radius); }
  .read-bar-fill { display: block; block-size: 100%; border-radius: inherit; background: var(--accent); }

  .read-filter { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem; }
  .read-filter-field { display: grid; flex: 0 1 18rem; gap: .25rem; min-inline-size: 0; max-inline-size: 100%; }
  .read-filter-field label { font-size: .875rem; font-weight: 640; }
  .read-filter input[type="text"], .read-filter select {
    inline-size: 100%; min-block-size: 2.5rem; padding: .45rem .65rem;
    color: var(--text); background: var(--surface); border: 1px solid var(--input-border); border-radius: var(--radius);
  }
  .read-pager { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .6rem; padding-block-start: .5rem; }
  .read-pager-nav { display: flex; flex-wrap: wrap; align-items: center; gap: .45rem; }
  .an-periods { display: flex; flex-wrap: wrap; gap: .4rem; }
  .an-period-btn {
    display: inline-flex; align-items: center; min-block-size: 2.1rem; padding: .3rem .75rem;
    border: 1px solid var(--input-border); border-radius: 999px; background: var(--surface);
    color: var(--muted); font-size: .83rem; font-weight: 620; text-decoration: none;
  }
  .an-period-btn:hover { color: var(--text); background: var(--subtle); }
  .an-period-btn[aria-current="page"] { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-ink); }
  .an-chart-wrap { display: grid; gap: .75rem; }
  .an-chart-frame {
    padding: .75rem .85rem .45rem; border: 1px solid var(--line); border-radius: var(--radius);
    background: var(--bg); overflow: hidden;
  }
  .read-sparkline { display: block; inline-size: 100%; max-inline-size: 100%; height: auto; color: var(--accent); }
  .an-chart-grid { stroke: var(--line); stroke-width: 1; stroke-dasharray: 3 3; }
  .an-chart-axis { fill: var(--muted); font-size: 11px; font-family: system-ui, sans-serif; }
  .an-chart-bar { fill: color-mix(in srgb, var(--accent) 22%, transparent); transition: fill .15s ease; }
  .an-chart-bar:hover { fill: color-mix(in srgb, var(--accent) 42%, transparent); }
  .an-chart-area { fill: color-mix(in srgb, var(--accent) 12%, transparent); }
  .an-chart-dot { fill: var(--surface); stroke: var(--accent); stroke-width: 2; }
  .an-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 11rem), 1fr)); gap: .6rem; }
  .an-kpi { padding: .6rem .75rem; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
  .an-kpi dt { color: var(--muted); font-size: .78rem; }
  .an-kpi dd { margin: .18rem 0 0; font-size: 1.08rem; font-weight: 680; font-variant-numeric: tabular-nums; }
  .read-footer { margin-block-start: 1.5rem; border-block-start: 1px solid var(--line); }
  .read-disclosure summary { min-block-size: 2.75rem; padding: .6rem .25rem; cursor: pointer; font-size: .875rem; font-weight: 650; }
  .read-disclosure summary:hover { color: var(--accent-ink); }
  .read-disclosure p { margin: 0 0 .5rem; }
  .read-endpoints {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 15rem), 1fr)); gap: .4rem 1.25rem;
    margin: 0; padding: 0 0 .75rem; list-style: none;
  }
  .read-endpoints li { padding-block: .2rem; border-block-end: 1px solid var(--line); font-size: .875rem; overflow-wrap: anywhere; }
  .read-endpoints a { display: inline-flex; align-items: center; min-block-size: 1.5rem; }
  .read-endpoints span { display: block; margin-block-end: .35rem; color: var(--muted); }
  .read-error-page { max-inline-size: 42rem; }
  .read-error-code { margin: 0 0 .6rem; color: var(--muted); font-size: .8125rem; font-family: var(--mono); }
  .read-error-page .ui-page-head { margin: 0; }
  .read-token-example { padding: .55rem .75rem; margin: 0; background: var(--subtle); border-radius: var(--radius); }
  .read-error-page .read-button { justify-self: start; }
  @media (forced-colors: active) {
    .read-status, .ov-card, .ov-hero, .ov-chip, .ov-health-box, .ov-account-hero, .ov-avatar { border: 1px solid CanvasText; }
    .read-button { border-color: ButtonText; color: ButtonText; }
  }
  .log-list > .log-row:nth-child(n+25) {
    content-visibility: auto;
    contain-intrinsic-size: auto none auto 28px;
  }
  @supports not (content-visibility: auto) {
    .log-list > .log-row:nth-child(n+25) { contain: layout style paint; }
  }
  .log-controls { display: flex; flex-wrap: wrap; align-items: end; gap: .5rem; margin-block-end: .75rem; }
  .log-chips { display: flex; flex-wrap: wrap; gap: .35rem; }
  .log-chip[aria-pressed="true"] { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-ink); }
  .log-new-banner { position: sticky; inset-block-start: .5rem; z-index: 3; display: inline-flex; align-items: center; gap: .4rem; margin-block-end: .5rem; }
  .read-sparkline { display: block; max-inline-size: 100%; height: auto; color: var(--accent); }
  .read-popover { max-inline-size: min(26rem, calc(100vw - 2rem)); padding: .85rem 1rem; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); color: var(--text); box-shadow: 0 12px 28px rgb(0 0 0 / 24%); }
  [popover]:is(:popover-open, .\\:popover-open) { display: block; }
  @supports not selector(:popover-open) { [popover]:not(.\\:popover-open) { display: none; } }
  .queue-payload-chip { display: inline-block; max-inline-size: 18rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: .76rem; color: var(--muted); }
  .queue-bulk-bar { display: flex; flex-wrap: wrap; align-items: center; gap: .45rem; padding: .45rem .65rem; border-radius: var(--radius); background: var(--subtle); }
`;

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

type OperationsKey = Parameters<typeof renderOperationsNav>[0];

function layout(
  title: string,
  active: OperationsKey,
  content: string,
  showApi = true,
  interactive?: {
    csrfToken?: string;
    nonce?: string;
    sseEpoch?: string;
    script?: string;
    extraBody?: string;
    navItems?: readonly WebNavItemView[];
    activeHref?: string;
  },
): string {
  const safeNonce = interactive?.nonce ? escapeHtml(interactive.nonce) : '';
  const themeScript = `<script>${WEB_THEME_INIT}</script>`;
  const csrfMeta = interactive?.csrfToken
    ? `\n<meta name="pkh-admin-csrf" content="${escapeHtml(interactive.csrfToken)}">`
    : '';
  const epochMeta = interactive?.sseEpoch
    ? `\n<meta name="pkh-sse-epoch" content="${escapeHtml(interactive.sseEpoch)}">`
    : '';
  const coordScript =
    safeNonce && active !== 'audit'
      ? `\n<script nonce="${safeNonce}">${SSE_COORDINATOR_CLIENT}</script>`
      : '';
  const extraScript =
    safeNonce && interactive?.script
      ? `\n<script nonce="${safeNonce}">${interactive.script}</script>`
      : '';
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">${csrfMeta}${epochMeta}
<title>${escapeHtml(title)} · PlayerOK Harness</title>
${themeScript}
<style>${WEB_UI_CSS}${READ_ONLY_CSS}</style>
</head>
<body>
${renderWebHeader('operations')}
<div class="ops-shell">${renderOperationsNav(active, interactive?.navItems, interactive?.activeHref)}
<main id="main-content" class="ops-main" tabindex="-1">
${content}
${showApi ? API_LIST : ''}
</main>
</div>${interactive?.extraBody ?? ''}${coordScript}${extraScript}
</body>
</html>`;
}

function pageHead(title: string, description: string, refreshHref: string): string {
  return `<div class="ui-page-head read-page-head">
  <div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p></div>
  <a class="read-button" href="${escapeHtml(refreshHref)}">Обновить данные</a>
</div>`;
}

type Tone = 'neutral' | 'info' | 'ok' | 'warn' | 'danger';

function statusLabel(label: string, tone: Tone = 'neutral'): string {
  return `<span class="read-status ${tone}">${escapeHtml(label || '—')}</span>`;
}

function notice(title: string, description?: string, tone: 'neutral' | 'danger' = 'neutral'): string {
  return `<div class="read-notice ${tone}"><p><strong>${escapeHtml(title)}</strong></p>${
    description ? `<p>${escapeHtml(description)}</p>` : ''
  }</div>`;
}

type TableColumn = string | { label: string; className: 'read-num' | 'read-long' };

type TableSize = 'standard' | 'compact' | 'wide';

function renderTable(
  id: string,
  caption: string,
  columns: readonly TableColumn[],
  rows: string,
  size: TableSize = 'standard',
): string {
  const nameId = escapeHtml(id);
  const headers = columns.map((column) =>
    typeof column === 'string'
      ? `<th scope="col">${escapeHtml(column)}</th>`
      : `<th scope="col" class="${column.className}">${escapeHtml(column.label)}</th>`,
  ).join('');
  return `<div class="read-table-frame" data-size="${size}">
  <p class="read-muted read-scroll-hint" id="${nameId}-hint">Если не видны все столбцы, прокрутите таблицу по горизонтали.</p>
  <div class="ui-scroll read-table-scroll" role="region" aria-labelledby="${nameId}" aria-describedby="${nameId}-hint" tabindex="0">
    <table class="read-table">
      <caption id="${nameId}" class="ui-sr-only">${escapeHtml(caption)}</caption>
      <thead><tr>${headers}</tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>
</div>`;
}

function ovIcon(shape: string): string {
  return `<svg class="ov-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${shape}</svg>`;
}

const OV_ICONS = {
  check: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.8-4.8"/>',
  alert: '<path d="M12 3.8 2.8 19.5h18.4z"/><path d="M12 9.5v4.2m0 3.1h.01"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14.6-4.5L3 9m0-5v5h5M4 13a8 8 0 0 0 14.6 4.5L21 15m0 5v-5h-5"/>',
  sliders: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2"/><circle cx="15" cy="17" r="2"/>',
  tag: '<path d="M4 7.5V4h3.5L19 15.5 15.5 19z"/><circle cx="7.5" cy="7.5" r="1"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
  deals: '<path d="M6 4h12v16l-3-2-3 2-3-2-3 2zm3 5h6m-6 4h6"/>',
  queue: '<path d="M4 6h16M4 12h12M4 18h8m4-2 2 2 3-3"/>',
  plugins: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.2"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.2"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.2"/><path d="M16.75 13.5v6.5M13.5 16.75h6.5"/>',
  arrow: '<path d="M5 12h14m-5-5 5 5-5 5"/>',
} as const;

function formatUptime(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3_600);
  const minutes = Math.floor((total % 3_600) / 60);
  const secs = total % 60;
  if (days > 0) return `${days} д ${hours} ч`;
  if (hours > 0) return `${hours} ч ${minutes} мин`;
  if (minutes > 0) return `${minutes} мин ${secs} с`;
  return `${secs} с`;
}

function accountInitials(username: string): string {
  const clean = username.trim().replace(/[^A-Za-zА-Яа-яЁё0-9]/g, '');
  if (!clean) return 'PK';
  return clean.slice(0, 2).toUpperCase();
}

export function renderOverview(view: OverviewView, options: RenderPageOptions = {}): string {
  const hasErrors = view.bootErrors.length > 0;
  const deadCount = view.queue?.dead ?? 0;
  const systemState: { label: string; tone: Tone; icon: string } = !view.account
    ? { label: 'Аккаунт не подключён', tone: 'warn', icon: OV_ICONS.alert }
    : view.account.isBlocked
      ? { label: 'Аккаунт заблокирован', tone: 'danger', icon: OV_ICONS.alert }
      : hasErrors
        ? { label: `Ошибки запуска: ${view.bootErrors.length}`, tone: 'danger', icon: OV_ICONS.alert }
        : deadCount > 0
          ? { label: `Задачи в DLQ: ${deadCount}`, tone: 'warn', icon: OV_ICONS.alert }
          : { label: 'Работает штатно', tone: 'ok', icon: OV_ICONS.check };

  const queueTone: Tone = !view.queue ? 'neutral' : view.queue.dead > 0 ? 'warn' : view.queue.pending > 0 ? 'info' : 'ok';
  const queueBadge = !view.queue
    ? statusLabel('Отключена', 'neutral')
    : view.queue.dead > 0
      ? `<span class="read-status warn">${ovIcon(OV_ICONS.alert)}DLQ: ${escapeHtml(view.queue.dead)}</span>`
      : `<span class="read-status ok">${ovIcon(OV_ICONS.check)}Штатно</span>`;

  const queueBody = view.queue
    ? `<p class="ov-kpi-value">${escapeHtml(view.queue.pending)} <span class="ov-kpi-unit">ожидают</span></p>
      <p class="ov-kpi-sub">Остановлено: ${escapeHtml(view.queue.dead)} · всего в очереди: ${escapeHtml(view.queue.total)}</p>`
    : `<p class="ov-kpi-value">—</p>
      <p class="ov-kpi-sub">Служба очереди повторов не подключена</p>`;

  const pluginsBadge = view.plugins.total > 0 && view.plugins.enabled === view.plugins.total
    ? `<span class="read-status ok">${ovIcon(OV_ICONS.check)}Все активны</span>`
    : `<span class="read-status info">${escapeHtml(view.plugins.enabled)} из ${escapeHtml(view.plugins.total)}</span>`;

  const dealsBadge = view.cachedOrders > 0
    ? `<span class="read-status info">В памяти</span>`
    : `<span class="read-status neutral">Пусто</span>`;

  const errorsBadge = hasErrors
    ? `<span class="read-status danger">${ovIcon(OV_ICONS.alert)}Ошибок: ${escapeHtml(view.bootErrors.length)}</span>`
    : `<span class="read-status ok">${ovIcon(OV_ICONS.check)}Без ошибок</span>`;

  const errorsBody = !hasErrors
    ? `<div class="ov-health-box">
        <div class="ov-health-lead">
          <span class="ov-icon-badge ok" aria-hidden="true">${ovIcon(OV_ICONS.check)}</span>
          <div class="ov-health-copy">
            <strong>Модули инициализированы без сбоев</strong>
            <p>Нет зарегистрированных ошибок запуска. Подробные события доступны в журнале логов и аудите.</p>
          </div>
        </div>
        <div class="ov-quick-links">
          <a class="read-button read-button-sm" href="/logs">Открыть логи</a>
          <a class="read-button read-button-sm" href="/audit">Аудит</a>
          <a class="read-button read-button-sm" href="/metrics">Метрики</a>
        </div>
      </div>`
    : renderTable(
      'boot-error-table',
      'Ошибки при запуске',
      ['Модуль', 'Этап', 'Ошибка'],
      view.bootErrors.map((error) => `<tr>
        <th scope="row">${escapeHtml(error.module)}</th><td>${escapeHtml(error.stage)}</td><td>${escapeHtml(error.text)}</td>
      </tr>`).join(''),
      'compact',
    );

  return layout('Обзор', 'overview', `<div class="read-page">
  <section class="ov-hero" aria-labelledby="overview-title">
    <div class="ov-hero-top">
      <div class="ov-hero-copy">
        <div class="ov-hero-kicker">
          <span class="read-status ${systemState.tone}">${ovIcon(systemState.icon)}${escapeHtml(systemState.label)}</span>
        </div>
        <h1 id="overview-title">Обзор</h1>
        <p>Состояние аккаунта, автоматизации и запуска.</p>
      </div>
      <div class="ov-hero-actions">
        <a class="read-button" href="/">${ovIcon(OV_ICONS.refresh)}Обновить данные</a>
        <a class="read-button read-button-primary" href="/admin">${ovIcon(OV_ICONS.sliders)}Управление</a>
      </div>
    </div>
    <dl class="ov-chips">
      <div class="ov-chip">${ovIcon(OV_ICONS.tag)}<dt>Версия</dt><dd><code>${escapeHtml(view.version)}</code></dd></div>
      <div class="ov-chip">${ovIcon(OV_ICONS.clock)}<dt>Время работы</dt><dd title="${escapeHtml(view.uptimeSeconds)} с">${escapeHtml(formatUptime(view.uptimeSeconds))}</dd></div>
      <div class="ov-chip">${ovIcon(OV_ICONS.globe)}<dt>Адрес панели</dt><dd><code>http://${escapeHtml(view.host)}:${escapeHtml(view.port)}</code></dd></div>
    </dl>
  </section>

  <div class="ov-kpis">
    <article class="ov-card ov-kpi">
      <header class="ov-kpi-head">
        <div class="ov-kpi-title-wrap">
          <span class="ov-icon-badge info" aria-hidden="true">${ovIcon(OV_ICONS.deals)}</span>
          <h2>Кэш сделок</h2>
        </div>
        ${dealsBadge}
      </header>
      <div class="ov-kpi-body">
        <p class="ov-kpi-value">${escapeHtml(view.cachedOrders)}</p>
        <p class="ov-kpi-sub">Записей в кэше для аналитики и автовыдачи</p>
      </div>
      <footer class="ov-kpi-foot">
        <a class="ov-kpi-link" href="/deals">К сделкам ${ovIcon(OV_ICONS.arrow)}</a>
        <a class="ov-kpi-link" href="/analytics">Аналитика</a>
      </footer>
    </article>

    <article class="ov-card ov-kpi">
      <header class="ov-kpi-head">
        <div class="ov-kpi-title-wrap">
          <span class="ov-icon-badge ${queueTone}" aria-hidden="true">${ovIcon(OV_ICONS.queue)}</span>
          <h2>Очередь повторов</h2>
        </div>
        ${queueBadge}
      </header>
      <div class="ov-kpi-body">${queueBody}</div>
      <footer class="ov-kpi-foot">
        <a class="ov-kpi-link" href="/queue">Управление очередью ${ovIcon(OV_ICONS.arrow)}</a>
      </footer>
    </article>

    <article class="ov-card ov-kpi">
      <header class="ov-kpi-head">
        <div class="ov-kpi-title-wrap">
          <span class="ov-icon-badge ok" aria-hidden="true">${ovIcon(OV_ICONS.plugins)}</span>
          <h2>Плагины</h2>
        </div>
        ${pluginsBadge}
      </header>
      <div class="ov-kpi-body">
        <p class="ov-kpi-value">${escapeHtml(view.plugins.enabled)} <span class="ov-kpi-unit">/ ${escapeHtml(view.plugins.total)}</span></p>
        <p class="ov-kpi-sub">Включено / всего расширений</p>
      </div>
      <footer class="ov-kpi-foot">
        <a class="ov-kpi-link" href="/admin#plugins">Список плагинов ${ovIcon(OV_ICONS.arrow)}</a>
      <footer class="ov-kpi-foot">
        <a class="ov-kpi-link" href="/admin#plugins">Список плагинов ${ovIcon(OV_ICONS.arrow)}</a>
      </footer>
    </article>
  </div>

  ${
    view.transport || view.walStats
      ? `<div class="ov-card">
          <div class="read-panel-head">
            <h2 class="read-h2">Транспорт, Антибот и WAL</h2>
            <span class="read-status ${view.transport?.safeReadOnly ? 'danger' : view.transport?.wsState === 'ws_ok' ? 'ok' : 'warn'}" data-sse-pill>${view.transport?.safeReadOnly ? 'Safe Read-Only' : escapeHtml(view.transport?.wsState ?? 'active')}</span>
          </div>
          <dl class="ov-chips">
            ${view.transport ? `<div class="ov-chip"><dt>Антибот</dt><dd><code>${escapeHtml(view.transport.mode)}</code> · cookies age ${escapeHtml(view.transport.cookieAgeSeconds)}с</dd></div>` : ''}
            ${view.transport ? `<div class="ov-chip"><dt>Singleflight saved</dt><dd>${escapeHtml(view.transport.singleflightSaved)}</dd></div>` : ''}
            ${view.transport ? `<div class="ov-chip"><dt>Drift событий</dt><dd>${escapeHtml(view.transport.driftEventsTotal)}</dd></div>` : ''}
            ${view.walStats ? `<div class="ov-chip"><dt>SQLite WAL frames</dt><dd>${escapeHtml(view.walStats.log)} log / ${escapeHtml(view.walStats.checkpointed)} ckpt</dd></div>` : ''}
          </dl>
        </div>`
      : ''
  }

  <div class="read-overview"><div class="read-overview-pair">
    ${renderAccount(view.account, view.accountError)}
    <article class="ov-card ov-boot">
      <div class="read-panel-head">
        <h2 class="read-h2">Ошибки при запуске</h2>
        ${errorsBadge}
      </div>
      ${errorsBody}
    </article>
  </div></div>
  ${renderWidgets(view.widgets)}
</div>`,
    true,
    options.nonce
      ? { nonce: options.nonce, sseEpoch: options.sseEpoch, script: OVERVIEW_CLIENT, navItems: options.navItems }
      : { navItems: options.navItems },
  );
}

function renderAccount(account: AccountView | null, error: string | null): string {
  if (!account) {
    return `<article class="ov-card ov-account">
      <div class="read-panel-head">
        <h2 class="read-h2">Аккаунт PlayerOK</h2>
        <span class="read-status warn">${ovIcon(OV_ICONS.alert)}Отключён</span>
      </div>
      <div>${notice('Аккаунт не подключён', error ?? 'Проверьте токен сессии или настройки подключения в панели управления.')}</div>
    </article>`;
  }
  const statusPill = account.isBlocked
    ? `<span class="read-status danger">${ovIcon(OV_ICONS.alert)}Заблокирован</span>`
    : `<span class="read-status ok">${ovIcon(OV_ICONS.check)}Без блокировки</span>`;

  return `<article class="ov-card ov-account">
  <div class="read-panel-head">
    <h2 class="read-h2">Аккаунт PlayerOK</h2>
    ${statusPill}
  </div>
  <div>
    <div class="ov-account-hero">
      <div class="ov-avatar" aria-hidden="true">${escapeHtml(accountInitials(account.username))}</div>
      <div class="ov-account-ident">
        <p class="ov-account-name">${escapeHtml(account.username)}</p>
        <p class="ov-account-role">${escapeHtml(account.email ?? 'E-mail не указан')}</p>
      </div>
    </div>
    <dl class="ov-kv-list">
      <div class="ov-kv-row"><dt>ID аккаунта</dt><dd><code>${escapeHtml(account.id)}</code></dd></div>
      <div class="ov-kv-row"><dt>E-mail</dt><dd>${escapeHtml(account.email ?? '—')}</dd></div>
      <div class="ov-kv-row"><dt>Роль</dt><dd>${escapeHtml(account.role ?? '—')}</dd></div>
    </dl>
  </div>
</article>`;
}

function renderWidgets(widgets: PluginWidgetView[] | undefined): string {
  if (!widgets?.length) return '';

  return `<section>
  <div class="ov-section-head">
    <h2 class="read-h2">Виджеты плагинов</h2>
    <span class="read-muted">Подключено: ${escapeHtml(widgets.length)}</span>
  </div>
  <div class="ov-widgets">${widgets.map((widget) => {
    const metrics = Object.entries(widget.metrics ?? {}).map(
      ([key, value]) => `<div class="ov-kv-row"><dt>${escapeHtml(key)}</dt><dd><strong>${escapeHtml(value)}</strong></dd></div>`,
    ).join('');
    return `<article class="ov-card ov-widget">
    <header class="ov-widget-head">
      <h3 class="read-widget-title">${escapeHtml(widget.title)}</h3>
      <span class="read-status info"><code>${escapeHtml(widget.pluginId)}</code></span>
    </header>
    <p class="read-widget-summary">${escapeHtml(widget.summary)}</p>
    ${metrics ? `<dl class="ov-kv-list">${metrics}</dl>` : '<div></div>'}
  </article>`;
  }).join('')}</div>
</section>`;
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
  const rows = items.map((item) => {
    // The bar is relative to the leader; every value remains available as text.
    const width = Number.isFinite(item.revenue) && peak > 0 && item.revenue > 0
      ? Math.min(100, Math.round((item.revenue / peak) * 10_000) / 100)
      : 0;
    return `<li>
    <div class="read-rank-head">
      <div><span class="read-rank-title">${escapeHtml(item.itemName)}</span> <code class="read-muted">${escapeHtml(item.itemId)}</code></div>
      <div class="read-rank-total"><strong>${escapeHtml(formatMoney(item.revenue))}</strong> <span class="read-muted">· заказов: ${escapeHtml(item.orders)}</span></div>
    </div>
    <span class="read-bar-track" aria-hidden="true"><span class="read-bar-fill" style="width:${width}%"></span></span>
  </li>`;
  }).join('');
  return `<ul class="bars">${rows}</ul>`;
}

const FORECAST_METHOD_LABELS: Record<string, string> = {
  min_max: 'Мин-макс',
  sba: 'Метод SBA',
  tsb: 'Метод TSB',
  croston: 'Метод Кростона',
};

function formatForecastMethod(method: string): string {
  const clean = method.trim().toLowerCase();
  return FORECAST_METHOD_LABELS[clean] ?? method;
}

function formatRuDateTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatShortRuDate(yyyyMmDd: string): string {
  const parts = yyyyMmDd.split('-');
  if (parts.length !== 3) return yyyyMmDd;
  const dt = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  if (Number.isNaN(dt.getTime())) return yyyyMmDd;
  return dt.toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }).replace('.', '');
}

function renderRevenueChart(series: AnalyticsView['dailySeries'], periodDays: number): string {
  if (!series || series.length === 0) return '';
  const w = 760;
  const h = 230;
  const padL = 64;
  const padR = 18;
  const padT = 16;
  const padB = 30;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;

  const rawMax = Math.max(0, ...series.map((p) => p.revenue));
  const maxVal = rawMax > 0 ? rawMax * 1.12 : 100;
  const stepX = series.length > 1 ? plotW / (series.length - 1) : plotW;
  const barW = Math.max(4, Math.min(26, (plotW / Math.max(1, series.length)) * 0.56));

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => {
    const val = Math.round(maxVal * ratio);
    const y = Math.round((padT + plotH - ratio * plotH) * 10) / 10;
    return `<line class="an-chart-grid" x1="${padL}" y1="${y}" x2="${w - padR}" y2="${y}"/>
      <text class="an-chart-axis" x="${padL - 8}" y="${y + 4}" text-anchor="end">${escapeHtml(val.toLocaleString('ru-RU'))} ₽</text>`;
  });

  const coords = series.map((p, i) => {
    const x = series.length > 1 ? padL + i * stepX : padL + plotW / 2;
    const y = padT + plotH - (p.revenue / maxVal) * plotH;
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10, point: p };
  });

  const bars = coords
    .map(({ x, y, point }) => {
      const barH = Math.max(1, Math.round((padT + plotH - y) * 10) / 10);
      const bx = Math.round((x - barW / 2) * 10) / 10;
      const tip = `${formatShortRuDate(point.date)}: ${formatMoney(point.revenue)} (заказов: ${point.orders})`;
      return `<rect class="an-chart-bar" x="${bx}" y="${y}" width="${barW}" height="${barH}" rx="2"><title>${escapeHtml(tip)}</title></rect>`;
    })
    .join('');

  const linePts = coords.map(({ x, y }) => `${x},${y}`).join(' ');
  const firstX = coords[0]?.x ?? padL;
  const lastX = coords[coords.length - 1]?.x ?? padL + plotW;
  const baseLineY = padT + plotH;
  const areaPath = `M ${firstX},${baseLineY} L ${coords.map(({ x, y }) => `${x},${y}`).join(' L ')} L ${lastX},${baseLineY} Z`;

  const dots = coords
    .map(({ x, y, point }) => {
      const tip = `${formatShortRuDate(point.date)}: ${formatMoney(point.revenue)} (заказов: ${point.orders})`;
      return `<circle class="an-chart-dot" cx="${x}" cy="${y}" r="3"><title>${escapeHtml(tip)}</title></circle>`;
    })
    .join('');

  const labelStep = Math.max(1, Math.ceil(series.length / 7));
  const xLabels = coords
    .filter((_, i) => i % labelStep === 0 || i === coords.length - 1)
    .map(({ x, point }) => `<text class="an-chart-axis" x="${x}" y="${h - 8}" text-anchor="middle">${escapeHtml(formatShortRuDate(point.date))}</text>`)
    .join('');

  const periodTotal = series.reduce((s, p) => s + p.revenue, 0);
  const periodOrders = series.reduce((s, p) => s + p.orders, 0);
  const avgPerDay = series.length > 0 ? periodTotal / series.length : 0;
  const bestDay = series.reduce((best, cur) => (cur.revenue > best.revenue ? cur : best), series[0]);

  return `<div class="an-chart-wrap">
    <dl class="an-kpis">
      <div class="an-kpi"><dt>Выручка за ${escapeHtml(periodDays)} дн.</dt><dd>${escapeHtml(formatMoney(periodTotal))}</dd></div>
      <div class="an-kpi"><dt>Заказов за период</dt><dd>${escapeHtml(periodOrders)}</dd></div>
      <div class="an-kpi"><dt>В среднем в день</dt><dd>${escapeHtml(formatMoney(avgPerDay))}</dd></div>
      <div class="an-kpi"><dt>Лучший день</dt><dd>${bestDay.revenue > 0 ? `${escapeHtml(formatShortRuDate(bestDay.date))} · ${escapeHtml(formatMoney(bestDay.revenue))}` : 'нет данных'}</dd></div>
    </dl>
    <div class="an-chart-frame">
      <svg class="read-sparkline" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="График доходов за ${escapeHtml(periodDays)} дней">
        ${yTicks.join('')}
        <path class="an-chart-area" d="${areaPath}"/>
        ${bars}
        ${series.length >= 2 ? `<polyline fill="none" stroke="currentColor" stroke-width="2.2" points="${linePts}"/>` : ''}
        ${series.length <= 35 ? dots : ''}
        ${xLabels}
      </svg>
    </div>
  </div>`;
}

export function renderAnalytics(view: AnalyticsView, options: RenderPageOptions = {}): string {
  const periodDays = view.periodDays ?? 14;
  const periods: Array<{ label: string; totals: AnalyticsTotals }> = [
    { label: 'Сегодня', totals: view.today },
    { label: 'Последние 7 дней', totals: view.last7Days },
    { label: 'Последние 30 дней', totals: view.last30Days },
    { label: 'Всё время', totals: view.allTime },
  ];
  const table = renderTable(
    'analytics-period-table',
    'Выручка по периодам',
    ['Период', { label: 'Выручка, ₽', className: 'read-num' }, { label: 'Заказов', className: 'read-num' }, { label: 'Средний чек', className: 'read-num' }],
    periods.map(({ label, totals }) => `<tr>
      <th scope="row">${escapeHtml(label)}</th>
      <td class="read-num">${escapeHtml(formatMoney(totals.revenue))}</td>
      <td class="read-num">${escapeHtml(totals.orders)}</td>
      <td class="read-num">${escapeHtml(formatAverage(totals))}</td>
    </tr>`).join(''),
  );

  const periodTabs = [7, 14, 30, 90]
    .map(
      (days) =>
        `<a class="an-period-btn" href="/analytics?period=${days}d"${periodDays === days ? ' aria-current="page"' : ''}>${days} дней</a>`,
    )
    .join('');

  const financialSection = view.financial
    ? `<section class="read-panel">
        <div class="read-panel-head">
          <h2 class="read-h2">Финансовый учёт (за ${escapeHtml(periodDays <= 7 ? '7 дней' : periodDays <= 30 ? '30 дней' : 'всё время')})</h2>
          <span class="read-status ${view.financial.reconciliationDrift > 0 ? 'warn' : 'ok'}">Расхождения сверки: ${escapeHtml(view.financial.reconciliationDrift)}</span>
        </div>
        <dl class="queue-kpi-grid">
          <div class="queue-kpi-card"><dt>Подтверждённая выручка</dt><dd>${escapeHtml(formatMoney(view.financial.realizedGross))}</dd></div>
          <div class="queue-kpi-card"><dt>Чистая прибыль</dt><dd>${escapeHtml(formatMoney(view.financial.realizedNet))}</dd></div>
          <div class="queue-kpi-card"><dt>Ожидает подтверждения</dt><dd>${escapeHtml(formatMoney(view.financial.pendingGross))}</dd></div>
          <div class="queue-kpi-card"><dt>Комиссии и возвраты</dt><dd>${escapeHtml(formatMoney(view.financial.fees + view.financial.refunded))}</dd></div>
        </dl>
      </section>`
    : '';

  const forecastsSection =
    view.stockForecasts && view.stockForecasts.length > 0
      ? `<section class="read-panel">
          <h2 class="read-h2">Прогноз остатков поштучных товаров</h2>
          ${renderTable(
            'analytics-stock-table',
            'Прогноз остатков товаров',
            ['Позиция', { label: 'Остаток', className: 'read-num' }, { label: 'Спрос в день', className: 'read-num' }, { label: 'Дней до нуля', className: 'read-num' }, { label: 'Точка заказа', className: 'read-num' }, 'Метод расчёта'],
            view.stockForecasts
              .map((f) => {
                const popId = `forecast-pop-${f.ruleIndex}`;
                const daysStr = f.daysToStockout === null ? '∞' : Number(f.daysToStockout).toFixed(1);
                const methodLabel = formatForecastMethod(f.method);
                return `<tr>
                  <th scope="row">${escapeHtml(f.label)}</th>
                  <td class="read-num">${escapeHtml(f.onHand)}</td>
                  <td class="read-num">${escapeHtml(Number(f.meanDailyDemand ?? 0).toFixed(2))}</td>
                  <td class="read-num">${escapeHtml(daysStr)}</td>
                  <td class="read-num">${escapeHtml(f.reorderPoint)}</td>
                  <td><button type="button" class="read-button read-button-sm" popovertarget="${popId}">${escapeHtml(methodLabel)}</button>
                    <div id="${popId}" popover="auto" class="read-popover">
                      <strong>${escapeHtml(f.label)}</strong>
                      <p>Метод расчёта: ${escapeHtml(methodLabel)} · Состояние: ${escapeHtml(f.policy ?? 'в норме')}</p>
                      <p>Страховой запас: ${escapeHtml(f.safetyStock)} · Точка заказа: ${escapeHtml(f.reorderPoint)}</p>
                    </div>
                  </td>
                </tr>`;
              })
              .join(''),
          )}
        </section>`
      : '';

  return layout('Аналитика', 'analytics', `${pageHead('Аналитика', 'График доходов и статистика по данным кэша сделок и финансового учёта.', `/analytics?period=${periodDays}d`)}
<div class="read-page">
  <section class="read-panel">
    <div class="read-panel-head">
      <div>
        <h2 class="read-h2">График доходов за период</h2>
        <p class="read-muted">Записей в кэше: ${escapeHtml(view.cachedOrders)} · обновлено <time datetime="${escapeHtml(view.generatedAt)}">${escapeHtml(formatRuDateTime(view.generatedAt))}</time></p>
      </div>
      <nav class="an-periods" aria-label="Выбор периода графика">${periodTabs}</nav>
    </div>
    ${renderRevenueChart(view.dailySeries, periodDays)}
    ${view.cachedOrders === 0 ? notice('Кэш сделок пуст', 'Нет данных для аналитики.') : ''}
  </section>
  ${financialSection}
  <section class="read-panel">
    <h2 class="read-h2">Выручка по периодам</h2>
    ${table}
  </section>
  ${forecastsSection}
  <section class="read-panel">
    <h2 class="read-h2">Топ-${ANALYTICS_TOP_ITEMS} товаров по выручке · всё время</h2>
    ${view.topItems.length > 0 ? renderTopItems(view.topItems) : notice('нет данных')}
  </section>
</div>`,
    true,
    { nonce: options.nonce, sseEpoch: options.sseEpoch, navItems: options.navItems },
  );
}

function dealTone(status: string): Tone {
  switch (status) {
    case 'CONFIRMED':
    case 'CONFIRMED_AUTOMATICALLY':
      return 'ok';
    case 'PROBLEM':
      return 'danger';
    case 'PAID':
    case 'SENT':
      return 'info';
    case 'ROLLED_BACK':
      return 'warn';
    default:
      return 'neutral';
  }
}

const DEAL_STATUS_RU: Record<string, string> = {
  PAID: 'Оплачен',
  PENDING: 'Ожидает',
  SENT: 'Отправлен',
  CONFIRMED: 'Подтверждён',
  CONFIRMED_AUTOMATICALLY: 'Подтверждён авто',
  ROLLED_BACK: 'Возврат',
  PROBLEM: 'Проблема (PROBLEM)',
};

function dealStatusText(status: string): string {
  return DEAL_STATUS_RU[status] ?? status;
}

function dealsPageHref(page: number, q: string, status: string, pageSize?: number): string {
  const params = new URLSearchParams();
  if (page > 1) params.set('page', String(page));
  if (pageSize && pageSize !== 100) params.set('pageSize', String(pageSize));
  if (q) params.set('q', q);
  if (status && status !== 'ALL') params.set('status', status);
  const qs = params.toString();
  return qs ? `/deals?${qs}` : '/deals';
}

export function renderDeals(data: DealsPageView, options: RenderPageOptions = {}): string {
  const query = data.query ?? '';
  const statusFilter = data.status ?? '';
  const page = data.page ?? 1;
  const pageSize = data.pageSize ?? 100;
  const totalPages = data.totalPages ?? 1;
  const totalFiltered = data.totalFiltered ?? data.total;

  const filterForm = `<form class="read-filter" method="get" action="/deals">
    <div class="read-filter-field">
      <label for="deals-q">Поиск по нику, товару или ID</label>
      <input type="text" id="deals-q" name="q" value="${escapeHtml(query)}" placeholder="Например, ник покупателя или Steam">
    </div>
    <div class="read-filter-field">
      <label for="deals-status">Статус</label>
      <select id="deals-status" name="status">
        <option value=""${!statusFilter || statusFilter === 'ALL' ? ' selected' : ''}>Все статусы</option>
        <option value="PAID"${statusFilter === 'PAID' ? ' selected' : ''}>Оплачен</option>
        <option value="SENT"${statusFilter === 'SENT' ? ' selected' : ''}>Отправлен</option>
        <option value="CONFIRMED"${statusFilter === 'CONFIRMED' ? ' selected' : ''}>Подтверждён</option>
        <option value="PROBLEM"${statusFilter === 'PROBLEM' ? ' selected' : ''}>Проблема</option>
        <option value="ROLLED_BACK"${statusFilter === 'ROLLED_BACK' ? ' selected' : ''}>Возврат</option>
      </select>
    </div>
    <div class="read-filter-field">
      <label for="deals-size">На странице</label>
      <select id="deals-size" name="pageSize">
        <option value="25"${pageSize === 25 ? ' selected' : ''}>25</option>
        <option value="50"${pageSize === 50 ? ' selected' : ''}>50</option>
        <option value="100"${pageSize === 100 ? ' selected' : ''}>100</option>
      </select>
    </div>
    <button type="submit" class="read-button read-button-primary">Найти</button>
    ${query || statusFilter || pageSize !== 100 ? '<a class="read-button" href="/deals">Сбросить</a>' : ''}
  </form>`;

  const table = data.deals.length === 0
    ? notice(data.total === 0 ? 'Кэш сделок пуст' : 'Сделки не найдены', data.total > 0 ? 'Попробуйте изменить поисковый запрос или фильтр статуса.' : undefined)
    : renderTable(
      'deals-table',
      'Последние сделки из кэша',
      [{ label: 'Товар', className: 'read-long' }, 'Покупатель', 'Статус', { label: 'Цена, ₽', className: 'read-num' }, 'Дата', 'ID сделки'],
      data.deals.map((deal) => `<tr>
        <th scope="row" class="read-long">${escapeHtml(deal.itemName)}</th>
        <td>${escapeHtml(deal.username || '—')}</td>
        <td>${statusLabel(dealStatusText(deal.status), dealTone(deal.status))}</td>
        <td class="read-num">${escapeHtml(deal.price)}</td>
        <td class="read-date">${escapeHtml(formatRuDateTime(deal.date))}</td>
        <td class="read-id"><code>${escapeHtml(deal.id)}</code></td>
      </tr>`).join(''),
      'wide',
    );

  const pager = totalPages > 1
    ? `<nav class="read-pager" aria-label="Страницы сделок">
        <span class="read-muted">Страница ${escapeHtml(page)} из ${escapeHtml(totalPages)}</span>
        <div class="read-pager-nav">
          ${page > 1 ? `<a class="read-button read-button-sm" href="${escapeHtml(dealsPageHref(page - 1, query, statusFilter, pageSize))}">← Предыдущая</a>` : ''}
          ${page < totalPages ? `<a class="read-button read-button-sm" href="${escapeHtml(dealsPageHref(page + 1, query, statusFilter, pageSize))}">Следующая →</a>` : ''}
        </div>
      </nav>`
    : '';

  return layout('Сделки', 'deals', `${pageHead('Сделки', 'Локальный кэш сделок: поиск по никам покупателей и перелистывание страниц.', dealsPageHref(page, query, statusFilter, pageSize))}
<section class="read-panel">
  <div class="read-panel-head"><h2 class="read-h2">Кэш сделок</h2><p class="read-muted">${escapeHtml(data.deals.length)} из ${escapeHtml(totalFiltered)}${totalFiltered !== data.total ? ` (всего: ${escapeHtml(data.total)})` : ''}</p></div>
  ${filterForm}
  ${table}
  ${pager}
</section>`,
    true,
    { navItems: options.navItems },
  );
}

const QUEUE_KIND_LABELS: Record<string, string> = {
  publish_item: 'Публикация лота',
  bump_item: 'Поднятие лота',
  send_message: 'Отправка сообщения',
  update_deal: 'Обновление сделки',
  request_withdrawal: 'Заявка на вывод',
};

function queueStatusText(status: string): string {
  switch (status) {
    case 'pending':
      return 'Ожидает';
    case 'processing':
      return 'Выполняется';
    case 'paused':
      return 'На паузе';
    case 'dead':
      return 'Остановлена (DLQ)';
    default:
      return status;
  }
}

function queueStatusTone(status: string): Tone {
  switch (status) {
    case 'dead':
      return 'danger';
    case 'processing':
      return 'info';
    case 'paused':
      return 'warn';
    default:
      return 'neutral';
  }
}

function renderQueueRow(task?: QueueTaskView, interactive = false): string {
  const kind = task?.kind ?? '';
  const kindLabel = QUEUE_KIND_LABELS[kind] ?? kind;
  const status = task?.status ?? 'pending';
  const id = task?.id ?? '';
  const attempts = task ? `${task.attempts} / ${task.maxAttempts}` : '';
  const isPausedOrDead = status === 'paused' || status === 'dead';
  const toggleAction = isPausedOrDead ? 'task-resume' : 'task-pause';
  const toggleLabel = status === 'dead' ? 'Повторить' : isPausedOrDead ? 'Продолжить' : 'Пауза';
  const actionsCell = interactive
    ? `<td data-label="Управление">
        <div class="queue-row-actions">
          <button type="button" class="queue-btn queue-btn-sm" data-q-action="task-run" data-id="${escapeHtml(id)}" title="Выполнить сейчас">Запустить</button>
          ${status === 'dead' && !task?.isIdempotent
            ? `<button type="button" class="queue-btn queue-btn-sm queue-btn-warn" data-q-action="task-force-reissue" data-id="${escapeHtml(id)}" data-confirm="Выполнить Force Re-issue задачи #${escapeHtml(id)} (неидемпотентная операция)?">Force Re-issue</button>`
            : `<button type="button" class="queue-btn queue-btn-sm ${isPausedOrDead ? '' : 'queue-btn-warn'}" data-q-action="${toggleAction}" data-id="${escapeHtml(id)}">${toggleLabel}</button>`}
          <button type="button" class="queue-btn queue-btn-sm" data-q-action="task-edit" data-id="${escapeHtml(id)}" data-max="${escapeHtml(task?.maxAttempts ?? 5)}">Настроить</button>
          <button type="button" class="queue-btn queue-btn-sm queue-btn-danger" data-q-action="task-delete" data-id="${escapeHtml(id)}" data-confirm="Удалить задачу #${escapeHtml(id)}?">Удалить</button>
        </div>
      </td>`
    : '';
  const selectBox = interactive
    ? `<input type="checkbox" class="queue-row-check" data-q-check data-id="${escapeHtml(id)}" aria-label="Выбрать задачу #${escapeHtml(id)}"> `
    : '';
  return `<tr data-status="${escapeHtml(status)}" data-task-id="${escapeHtml(id)}">
    <th scope="row">
      ${selectBox}<span class="queue-kind-title" data-q-title>${escapeHtml(kindLabel)}${task?.itemName ? ` · «${escapeHtml(task.itemName)}»` : ''}</span>
      <span class="queue-kind-sub"><code data-q-kind>${escapeHtml(kind)}</code> · <code data-q-id>${escapeHtml(id)}</code></span>
      ${task?.payloadSummary ? `<span class="queue-payload-chip" data-q-payload>${escapeHtml(task.payloadSummary)}</span>` : ''}
    </th>
    <td data-label="Статус"><span class="read-status ${queueStatusTone(status)}" data-q-status>${escapeHtml(queueStatusText(status))}</span></td>
    <td class="read-num" data-label="Попытки" data-q-attempts>${escapeHtml(attempts)}</td>
    <td class="read-date" data-label="Следующий запуск" data-q-next>${escapeHtml(task?.nextRunAt ?? '')}</td>
    <td class="read-long" data-label="Ошибка" data-q-error>${escapeHtml(task?.lastError ?? '—')}</td>
    ${actionsCell}
  </tr>`;
}

export function renderQueue(
  data: { stats: QueueStatsView | null; tasks: QueueTaskView[] },
  options: QueueRenderOptions = {},
): string {
  const head = pageHead('Очередь', 'Управление отложенными задачами: пауза, запуск, лимиты и удаление.', '/queue');
  if (!data.stats) {
    return layout('Очередь', 'queue', `${head}
<section class="read-panel"><h2 class="read-h2">Очередь повторов</h2>${notice('Служба очереди повторов не подключена')}</section>`, true, { navItems: options.navItems });
  }

  const interactive = Boolean(options.csrfToken && options.nonce);
  const { pending, dead, total } = data.stats;
  const paused = data.stats.paused ?? 0;
  const queuePaused = Boolean(data.stats.queuePaused);

  const controlsHtml = interactive
    ? `<div class="queue-toolbar">
        <div class="queue-actions">
          <button type="button" class="queue-btn ${queuePaused ? 'queue-btn-primary' : 'queue-btn-warn'}" data-q-action="${queuePaused ? 'resume-queue' : 'pause-queue'}" data-q-worker-btn>${queuePaused ? 'Возобновить очередь' : 'Приостановить очередь'}</button>
          <button type="button" class="queue-btn queue-btn-primary" data-q-action="process-now">Запустить готовые</button>
          <button type="button" class="queue-btn" data-q-action="pause-all">Пауза всех</button>
          <button type="button" class="queue-btn" data-q-action="resume-all">Продолжить все</button>
          <button type="button" class="queue-btn" data-q-action="recover">Повторить DLQ</button>
          <button type="button" class="queue-btn queue-btn-danger" data-q-action="purge-dlq" data-confirm="Удалить все остановленные задачи (DLQ)?">Очистить DLQ</button>
          <button type="button" class="queue-btn queue-btn-danger" data-q-action="clear-all" data-confirm="Удалить ВСЕ задачи из очереди (ожидающие, на паузе и DLQ)?">Очистить всё</button>
        </div>
        <div class="queue-filters" role="group" aria-label="Фильтр по статусу">
          <button type="button" class="queue-filter-btn" data-q-filter="all" aria-pressed="true">Все</button>
          <button type="button" class="queue-filter-btn" data-q-filter="pending" aria-pressed="false">Ожидают</button>
          <button type="button" class="queue-filter-btn" data-q-filter="paused" aria-pressed="false">На паузе</button>
          <button type="button" class="queue-filter-btn" data-q-filter="dead" aria-pressed="false">DLQ</button>
        </div>
        <div class="queue-bulk-bar">
          <span class="read-muted">Выбрано (до 50): <strong data-q-selected-count>0</strong></span>
          <button type="button" class="queue-btn queue-btn-sm" data-q-action="bulk-resume">Повторить выбранные</button>
          <button type="button" class="queue-btn queue-btn-sm" data-q-action="bulk-pause">Пауза выбранных</button>
          <button type="button" class="queue-btn queue-btn-sm queue-btn-danger" data-q-action="bulk-delete" data-confirm="Удалить выбранные задачи?">Удалить выбранные</button>
        </div>
      </div>
      <div class="queue-status-bar"><p role="status" aria-atomic="true" data-q-feedback></p></div>`
    : '';

  const columns: TableColumn[] = [
    'Задача',
    'Статус',
    { label: 'Попытки', className: 'read-num' },
    'Следующий запуск',
    { label: 'Последняя ошибка', className: 'read-long' },
    ...(interactive ? ['Управление'] : []),
  ];

  const rowsHtml = data.tasks.map((task) => renderQueueRow(task, interactive)).join('');
  const tableHtml = `<div data-q-empty${data.tasks.length > 0 ? ' hidden' : ''}>${notice('Задач нет', 'Очередь пуста — все операции выполняются штатно.')}</div>
  <div class="read-table-frame" data-size="wide" data-q-table-wrap${data.tasks.length === 0 ? ' hidden' : ''}>
    <p class="read-muted read-scroll-hint" id="queue-table-hint">Если не видны все столбцы, прокрутите таблицу по горизонтали.</p>
    <div class="ui-scroll read-table-scroll" role="region" aria-labelledby="queue-table" aria-describedby="queue-table-hint" tabindex="0">
      <table class="read-table queue-responsive-table">
        <caption id="queue-table" class="ui-sr-only">Задачи очереди повторов</caption>
        <thead><tr>${columns.map((c) => (typeof c === 'string' ? `<th scope="col">${escapeHtml(c)}</th>` : `<th scope="col" class="${c.className}">${escapeHtml(c.label)}</th>`)).join('')}</tr></thead>
        <tbody data-q-tbody>${rowsHtml}</tbody>
      </table>
    </div>
  </div>`;

  const extraBody = interactive
    ? `
<dialog id="queue-confirm-dialog" class="queue-dialog" aria-labelledby="queue-confirm-title" aria-describedby="queue-confirm-text" closedby="closerequest">
  <h1 id="queue-confirm-title">Подтвердите действие</h1>
  <p id="queue-confirm-text"></p>
  <form method="dialog" class="queue-dialog-actions">
    <button type="submit" value="cancel" class="queue-btn" autofocus>Отмена</button>
    <button type="submit" value="confirm" class="queue-btn queue-btn-danger">Подтвердить</button>
  </form>
</dialog>
<dialog id="queue-edit-dialog" class="queue-dialog" aria-labelledby="queue-edit-title" closedby="closerequest">
  <h1 id="queue-edit-title">Настройка задачи</h1>
  <p id="queue-edit-subtitle">Измените лимит попыток или отложите следующий запуск.</p>
  <form id="queue-edit-form" method="dialog">
    <input type="hidden" id="q-edit-id" value="">
    <div class="queue-dialog-fields">
      <div class="queue-dialog-field">
        <label for="q-edit-max">Максимум попыток (1–50)</label>
        <input type="number" id="q-edit-max" min="1" max="50" step="1" required autofocus>
      </div>
      <div class="queue-dialog-field">
        <label for="q-edit-delay">Отложить запуск на (секунд, необязательно)</label>
        <input type="number" id="q-edit-delay" min="0" max="86400" step="1" placeholder="Оставить как есть">
      </div>
    </div>
    <div class="queue-dialog-actions">
      <button type="submit" value="cancel" class="queue-btn">Отмена</button>
      <button type="submit" value="save" class="queue-btn queue-btn-primary">Сохранить</button>
    </div>
  </form>
</dialog>
<template id="queue-row-template">${renderQueueRow(undefined, true)}</template>`
    : '';

  return layout(
    'Очередь',
    'queue',
    `${head}
<section class="read-panel" id="queue-root">
  <div class="read-panel-head">
    <h2 class="read-h2">Очередь повторов</h2>
    <div>
      <span class="read-status ${queuePaused ? 'warn' : 'ok'}" data-q-worker-badge>${queuePaused ? 'На паузе' : 'Работает'}</span>
      <span class="read-muted" style="margin-inline-start:.5rem">Показано <span data-q-shown>${escapeHtml(data.tasks.length)}</span> из <span data-q-total-head>${escapeHtml(total)}</span></span>
    </div>
  </div>
  <dl class="queue-kpi-grid">
    <div class="queue-kpi-card"><dt>Всего задач</dt><dd data-q-stat="total">${escapeHtml(total)}</dd></div>
    <div class="queue-kpi-card"><dt>В ожидании</dt><dd><span data-q-stat="pending">${escapeHtml(pending)}</span><code>pending: ${escapeHtml(pending)}</code></dd></div>
    <div class="queue-kpi-card"><dt>На паузе</dt><dd data-q-stat="paused">${escapeHtml(paused)}</dd></div>
    <div class="queue-kpi-card"><dt>Остановлены</dt><dd><span data-q-stat="dead">${escapeHtml(dead)}</span><code>dead: ${escapeHtml(dead)}</code></dd></div>
  </dl>
  ${controlsHtml}
  ${tableHtml}
</section>`,
    true,
    interactive
      ? {
          csrfToken: options.csrfToken,
          nonce: options.nonce,
          sseEpoch: options.sseEpoch,
          script: QUEUE_CLIENT,
          extraBody,
          navItems: options.navItems,
        }
      : { navItems: options.navItems },
  );
}

function renderAuditRow(entry: AuditEntryView): string {
  const tone = entry.outcome === 'ok' ? 'ok'
    : ['fail', 'failed', 'error'].includes(entry.outcome) ? 'danger' : 'neutral';
  return `<tr>
    <th scope="row" class="read-long">${escapeHtml(entry.title || '—')}</th>
    <td><code>${escapeHtml(entry.action)}</code></td>
    <td>${statusLabel(entry.outcome, tone)}</td>
    <td class="read-date">${escapeHtml(entry.at || '—')}</td>
  </tr>`;
}

/** Counters are optional and never replace the audit entries. */
function renderAuditStats(stats: AuditStatsView | null): string {
  if (!stats) return '';

  const parts: string[] = [];
  if (stats.total !== null) parts.push(`всего записей: ${escapeHtml(stats.total)}`);
  if (stats.byAction.length > 0) {
    parts.push(`По действиям: ${stats.byAction.slice(0, 12)
      .map(({ key, count }) => `<code>${escapeHtml(key)}: ${escapeHtml(count)}</code>`).join(', ')}`);
  }
  if (stats.byOutcome.length > 0) {
    parts.push(`По исходам: ${stats.byOutcome.slice(0, 12)
      .map(({ key, count }) => `<code>${escapeHtml(key)}: ${escapeHtml(count)}</code>`).join(', ')}`);
  }
  return parts.length === 0 ? '' : `<details class="read-disclosure">
    <summary>Статистика аудита</summary>${parts.map((part) => `<p class="read-muted">${part}</p>`).join('')}
  </details>`;
}

function auditHref(limit: number, action: string | null): string {
  const params = new URLSearchParams({ limit: String(limit) });
  if (action !== null) params.set('action', action);
  return `/audit?${params}`;
}

function renderAuditFilter(view: AuditView): string {
  const options = view.actions.slice(0, 12)
    .map((action) => `<option value="${escapeHtml(action)}"></option>`).join('');
  return `<form class="read-filter" action="/audit" method="get">
    <input type="hidden" name="limit" value="${escapeHtml(view.limit)}">
    <div class="read-filter-field">
      <label for="audit-action">Фильтр по действию</label>
      <input type="text" id="audit-action" name="action" value="${escapeHtml(view.action)}" maxlength="200"${options ? ' list="audit-actions"' : ''}>
      ${options ? `<datalist id="audit-actions">${options}</datalist>` : ''}
    </div>
    <button type="submit" class="read-button read-button-primary">Применить</button>
    ${view.action === null ? '' : `<a class="read-button" href="${escapeHtml(auditHref(view.limit, null))}">Сбросить фильтр</a>`}
  </form>`;
}

export function renderAudit(view: AuditView, options: RenderPageOptions = {}): string {
  const head = pageHead('Журнал аудита', 'Действия и их исходы: от новых записей к старым.', auditHref(view.limit, view.action));
  if (!view.available) {
    return layout('Аудит', 'audit', `${head}
<div class="read-panel">${notice('Служба аудита не подключена', 'Записи появятся после подключения службы аудита.')}</div>`, true, { navItems: options.navItems });
  }
  const error = view.error === null
    ? ''
    : notice(`Не удалось прочитать журнал: ${view.error}`, undefined, 'danger');
  const table = view.entries.length === 0
    ? notice('Записей нет', !view.error && view.action !== null ? 'Попробуйте сбросить фильтр.' : undefined)
    : renderTable(
      'audit-table',
      'Записи журнала аудита',
      [{ label: 'Событие', className: 'read-long' }, 'Действие', 'Исход', 'Время'],
      view.entries.map(renderAuditRow).join(''),
    );
  return layout('Аудит', 'audit', `${head}
<section class="read-panel">
  <div class="read-panel-head"><h2 class="read-h2">Записи журнала</h2><p class="read-muted">Показано ${escapeHtml(view.entries.length)} из ${escapeHtml(view.total)}</p></div>
  ${error}
  ${renderAuditFilter(view)}
  ${table}
  ${renderAuditStats(view.stats)}
</section>`, true, { navItems: options.navItems });
}

const LOG_SCOPE_RU: Record<string, string> = {
  pkh: 'Система',
  playerok: 'PlayerOK',
  webDashboard: 'Веб-панель',
  'automation.bump': 'Поднятие',
  'automation.restore': 'Восстановление',
  'automation.delivery': 'Автовыдача',
  'automation.complete': 'Автоподтв.',
  'automation.withdrawal': 'Автовывод',
  'automation.messages': 'Сообщения',
  'automation.blacklist': 'Чёрный список',
  'automation.notifications': 'Уведомления',
  retryQueue: 'Очередь',
  analytics: 'Аналитика',
  config: 'Конфиг',
  telegram: 'Telegram',
  plugins: 'Плагины',
};

interface ParsedLogLine {
  time: string;
  level: 'error' | 'warn' | 'info' | 'debug';
  levelLabel: string;
  scope: string;
  msg: string;
}

function parseLogLine(raw: string): ParsedLogLine | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as {
        level?: number;
        time?: string | number;
        scope?: string;
        msg?: string;
      };
      if (typeof obj.msg === 'string') {
        const lvl = obj.level ?? 30;
        const level: ParsedLogLine['level'] =
          lvl >= 50 ? 'error' : lvl >= 40 ? 'warn' : lvl < 30 ? 'debug' : 'info';
        const levelLabel = level.toUpperCase();
        const timeStr = obj.time ? String(obj.time).replace('T', ' ').replace(/\.\d+Z$/, '') : '';
        const scopeRaw = obj.scope || 'pkh';
        return {
          time: timeStr,
          level,
          levelLabel,
          scope: LOG_SCOPE_RU[scopeRaw] ?? scopeRaw,
          msg: obj.msg,
        };
      }
    } catch {
      // fall through to text regex
    }
  }
  const match = /^\[([^\]]+)\]\s+\[([A-Z]+)\s*\]\s+\[([^\]]+)\]\s+(.*)$/.exec(raw);
  if (match) {
    const [, time, rawLevel, scopeRaw, msg] = match;
    const lower = rawLevel.toLowerCase();
    const level: ParsedLogLine['level'] =
      lower === 'error' ? 'error' : lower === 'warn' ? 'warn' : lower === 'debug' ? 'debug' : 'info';
    return {
      time,
      level,
      levelLabel: rawLevel,
      scope: LOG_SCOPE_RU[scopeRaw] ?? scopeRaw,
      msg,
    };
  }
  return null;
}

export type LogOrder = 'desc' | 'asc';

export interface RenderLogsOptions extends RenderPageOptions {
  q?: string;
  level?: string;
  module?: string;
}

function renderLogRowMarkup(raw: string): string {
  const parsed = parseLogLine(raw);
  if (!parsed) {
    return `<div class="log-row" data-level="info" data-module=""><span class="log-msg">${escapeHtml(raw)}</span></div>`;
  }
  return `<div class="log-row" data-level="${parsed.level}" data-module="${escapeHtml(parsed.scope.toLowerCase())}">
        <span class="log-time">${escapeHtml(parsed.time)}</span>
        <span class="log-badge">${escapeHtml(parsed.levelLabel)}</span>
        <span class="log-scope">${escapeHtml(parsed.scope)}</span>
        <span class="log-msg">${escapeHtml(parsed.msg)}</span>
      </div>`;
}

export function renderLogs(
  lines: string[],
  order: LogOrder = 'desc',
  options: RenderLogsOptions = {},
): string {
  const isNewestFirst = order !== 'asc';
  const refreshHref = isNewestFirst ? '/logs' : '/logs?order=asc';
  const toggleHref = isNewestFirst ? '/logs?order=asc' : '/logs';
  const toggleLabel = isNewestFirst ? 'Сначала старые' : 'Сначала актуальные';
  const description = isNewestFirst
    ? 'Читаемый журнал событий приложения (от актуальных к старым).'
    : 'Читаемый журнал событий приложения (от старых к актуальным).';

  const rows = lines.map(renderLogRowMarkup).join('');
  const filterForm = `<form class="log-controls" method="get" action="/logs">
    <input type="hidden" name="order" value="${isNewestFirst ? 'desc' : 'asc'}">
    <div class="read-filter-field"><label for="log-q">Поиск в логах</label><input type="text" id="log-q" name="q" value="${escapeHtml(options.q ?? '')}" placeholder="Текст или ID сделки"></div>
    <div class="read-filter-field"><label for="log-mod">Модуль</label><input type="text" id="log-mod" name="module" value="${escapeHtml(options.module ?? '')}" placeholder="auto-delivery, pokshield"></div>
    <button type="submit" class="read-button read-button-sm">Найти в архиве</button>
    <div class="log-chips" role="group" aria-label="Фильтр по уровню">
      <button type="button" class="read-button read-button-sm log-chip" data-log-level="" aria-pressed="true">Все</button>
      <button type="button" class="read-button read-button-sm log-chip" data-log-level="error" aria-pressed="false">Ошибки</button>
      <button type="button" class="read-button read-button-sm log-chip" data-log-level="warn" aria-pressed="false">Предупреждения</button>
      <button type="button" class="read-button read-button-sm log-chip" data-log-level="info" aria-pressed="false">Инфо</button>
    </div>
  </form>`;

  const body = `<p class="read-muted" id="log-lines-hint">Строк: <span data-log-count>${escapeHtml(lines.length)}</span>. Ошибки и предупреждения выделены цветом.</p>
    <button type="button" class="read-button read-button-sm log-new-banner" data-log-new hidden>+0 новых</button>
    <div class="ui-scroll read-logs" id="log-scroll-region" data-order="${isNewestFirst ? 'desc' : 'asc'}" role="region" aria-labelledby="log-lines" aria-describedby="log-lines-hint" tabindex="0"><div class="log-list" id="log-list">${rows}</div></div>
    ${lines.length === 0 ? notice('Источник логов не подключён или пуст') : ''}`;

  return layout(
    'Логи',
    'logs',
    `${pageHead('Логи', description, refreshHref)}
<section class="read-panel">
  <div class="read-panel-head">
    <h2 class="read-h2" id="log-lines">Последние 200 строк</h2>
    <div class="read-panel-actions">
      <span class="read-status ${isNewestFirst ? 'info' : 'neutral'}" data-sse-pill>${isNewestFirst ? 'Актуальные сверху' : 'Хронологический порядок'}</span>
      <a class="read-button read-button-sm" href="${toggleHref}">${toggleLabel}</a>
    </div>
  </div>
  ${filterForm}
  ${body}
</section>`,
    true,
    options.nonce
      ? {
          nonce: options.nonce,
          sseEpoch: options.sseEpoch,
          script: LOGS_CLIENT,
          extraBody: `<template id="tpl-log-row"><div class="log-row" data-level="info" data-module=""><span class="log-time"></span><span class="log-badge"></span><span class="log-scope"></span><span class="log-msg"></span></div></template>`,
          navItems: options.navItems,
        }
      : { navItems: options.navItems },
  );
}

export function renderExtensionPage(
  page: WebExtensionPageView,
  currentHref: string,
  options: RenderPageOptions = {},
): string {
  const metricsHtml = page.metrics && page.metrics.length > 0
    ? `<dl class="ov-chips">${page.metrics
        .map(
          (m) =>
            `<div class="ov-chip"><dt>${escapeHtml(m.label)}</dt><dd>${escapeHtml(String(m.value))}</dd></div>`,
        )
        .join('')}</dl>`
    : '';
  const paragraphsHtml = page.paragraphs && page.paragraphs.length > 0
    ? page.paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`).join('')
    : '';
  const safeActions = (page.actions ?? []).filter(
    (a) => a.href.startsWith('/') && !a.href.startsWith('//'),
  );
  const actionsHtml = safeActions.length > 0
    ? `<div class="ov-quick-links">${safeActions
        .map(
          (a) =>
            `<a class="read-button read-button-sm" href="${escapeHtml(a.href)}">${escapeHtml(a.label)}</a>`,
        )
        .join('')}</div>`
    : '';

  return layout(
    page.title,
    undefined,
    `${pageHead(page.title, page.subtitle ?? 'Раздел внешнего плагина', currentHref)}
<div class="read-page">
  <section class="read-panel">
    <h2 class="read-h2">${escapeHtml(page.title)}</h2>
    ${page.summary ? `<p>${escapeHtml(page.summary)}</p>` : ''}
    ${metricsHtml}
    ${paragraphsHtml}
    ${actionsHtml}
  </section>
</div>`,
    true,
    {
      nonce: options.nonce,
      sseEpoch: options.sseEpoch,
      navItems: options.navItems,
      activeHref: currentHref,
    },
  );
}

export function renderUnauthorized(): string {
  return layout('401', undefined, `<section class="read-panel read-error-page">
  <div class="ui-page-head">
    <div class="read-error-code">Код 401</div>
    <h1>Требуется токен доступа</h1>
    <p>Передайте токен один раз в адресе страницы, чтобы открыть панель.</p>
  </div>
  <p class="read-token-example"><code>/?token=ВАШ_ТОКЕН</code></p>
  <p class="read-muted">Токен задаётся в конфиге плагина или переменной окружения <code>PKH_WEB_TOKEN</code>.</p>
</section>`, false);
}

export function renderNotFound(options: RenderPageOptions = {}): string {
  return layout('404', undefined, `<section class="read-panel read-error-page">
  <div class="ui-page-head">
    <div class="read-error-code">Код 404</div>
    <h1>Страница не найдена</h1>
    <p>Проверьте адрес или выберите раздел панели.</p>
  </div>
  <a class="read-button read-button-primary" href="/">К обзору</a>
</section>`, true, { navItems: options.navItems });
}

const QUEUE_CLIENT = String.raw`(() => {
  const csrfMeta = document.querySelector('meta[name="pkh-admin-csrf"]');
  const root = document.getElementById('queue-root');
  if (!csrfMeta || !root) return;
  const csrfToken = csrfMeta.content;
  const confirmDialog = document.getElementById('queue-confirm-dialog');
  const confirmText = document.getElementById('queue-confirm-text');
  const editDialog = document.getElementById('queue-edit-dialog');
  const editForm = document.getElementById('queue-edit-form');
  const editIdInput = document.getElementById('q-edit-id');
  const editMaxInput = document.getElementById('q-edit-max');
  const editDelayInput = document.getElementById('q-edit-delay');
  const feedbackEl = root.querySelector('[data-q-feedback]');
  const tbody = root.querySelector('[data-q-tbody]');
  const tableWrap = root.querySelector('[data-q-table-wrap]');
  const emptyWrap = root.querySelector('[data-q-empty]');
  const template = document.getElementById('queue-row-template');

  const KIND_LABELS = {
    publish_item: 'Публикация лота',
    bump_item: 'Поднятие лота',
    send_message: 'Отправка сообщения',
    update_deal: 'Обновление сделки',
    request_withdrawal: 'Заявка на вывод',
  };

  let activeFilter = 'all';
  let busy = false;
  let pendingConfirm = null;

  function statusText(st) {
    if (st === 'pending') return 'Ожидает';
    if (st === 'processing') return 'Выполняется';
    if (st === 'paused') return 'На паузе';
    if (st === 'dead') return 'Остановлена (DLQ)';
    return st;
  }

  function statusTone(st) {
    if (st === 'dead') return 'danger';
    if (st === 'processing') return 'info';
    if (st === 'paused') return 'warn';
    return 'neutral';
  }

  function setFeedback(message, isError = false) {
    if (!feedbackEl) return;
    feedbackEl.dataset.tone = isError ? 'error' : 'ok';
    feedbackEl.textContent = message;
  }

  function applyFilter() {
    let shown = 0;
    for (const row of tbody.querySelectorAll('tr')) {
      const st = row.dataset.status || '';
      const match =
        activeFilter === 'all' ||
        (activeFilter === 'pending' && (st === 'pending' || st === 'processing')) ||
        st === activeFilter;
      row.hidden = !match;
      if (match) shown += 1;
    }
    const shownEl = root.querySelector('[data-q-shown]');
    if (shownEl) shownEl.textContent = String(shown);
  }

  function renderSnapshot(data) {
    const stats = data.stats || { pending: 0, paused: 0, dead: 0, total: 0, queuePaused: false };
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];

    for (const key of ['total', 'pending', 'paused', 'dead']) {
      const el = root.querySelector('[data-q-stat="' + key + '"]');
      if (el) el.textContent = String(stats[key] ?? 0);
    }
    const totalHead = root.querySelector('[data-q-total-head]');
    if (totalHead) totalHead.textContent = String(stats.total ?? 0);

    const badge = root.querySelector('[data-q-worker-badge]');
    const workerBtn = root.querySelector('[data-q-worker-btn]');
    const isPaused = Boolean(stats.queuePaused);
    if (badge) {
      badge.className = 'read-status ' + (isPaused ? 'warn' : 'ok');
      badge.textContent = isPaused ? 'На паузе' : 'Работает';
    }
    if (workerBtn) {
      workerBtn.dataset.qAction = isPaused ? 'resume-queue' : 'pause-queue';
      workerBtn.className = 'queue-btn ' + (isPaused ? 'queue-btn-primary' : 'queue-btn-warn');
      workerBtn.textContent = isPaused ? 'Возобновить очередь' : 'Приостановить очередь';
    }

    const frag = document.createDocumentFragment();
    for (const task of tasks) {
      const row = template.content.firstElementChild.cloneNode(true);
      row.dataset.status = task.status;
      row.dataset.taskId = task.id;
      const kindLabel = KIND_LABELS[task.kind] || task.kind;
      row.querySelector('[data-q-title]').textContent =
        kindLabel + (task.itemName ? ' · «' + task.itemName + '»' : '');
      row.querySelector('[data-q-kind]').textContent = task.kind;
      row.querySelector('[data-q-id]').textContent = task.id;
      const stEl = row.querySelector('[data-q-status]');
      stEl.className = 'read-status ' + statusTone(task.status);
      stEl.textContent = statusText(task.status);
      row.querySelector('[data-q-attempts]').textContent = task.attempts + ' / ' + task.maxAttempts;
      row.querySelector('[data-q-next]').textContent = task.nextRunAt || '';
      row.querySelector('[data-q-error]').textContent = task.lastError || '—';

      const isPausedOrDead = task.status === 'paused' || task.status === 'dead';
      const runBtn = row.querySelector('[data-q-action="task-run"]');
      runBtn.dataset.id = task.id;
      const toggleBtn = row.querySelector('[data-q-action="task-pause"], [data-q-action="task-resume"]');
      toggleBtn.dataset.id = task.id;
      toggleBtn.dataset.qAction = isPausedOrDead ? 'task-resume' : 'task-pause';
      toggleBtn.className = 'queue-btn queue-btn-sm ' + (isPausedOrDead ? '' : 'queue-btn-warn');
      toggleBtn.textContent = task.status === 'dead' ? 'Повторить' : isPausedOrDead ? 'Продолжить' : 'Пауза';
      const editBtn = row.querySelector('[data-q-action="task-edit"]');
      editBtn.dataset.id = task.id;
      editBtn.dataset.max = String(task.maxAttempts);
      const delBtn = row.querySelector('[data-q-action="task-delete"]');
      delBtn.dataset.id = task.id;
      delBtn.dataset.confirm = 'Удалить задачу #' + task.id + '?';
      frag.append(row);
    }
    tbody.replaceChildren(frag);
    tableWrap.hidden = tasks.length === 0;
    emptyWrap.hidden = tasks.length > 0;
    applyFilter();
  }

  async function apiPost(endpoint, payload, okMessage) {
    if (busy) return;
    busy = true;
    try {
      const resp = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-PKH-CSRF': csrfToken },
        body: JSON.stringify(payload),
      });
      const json = await resp.json().catch(() => null);
      if (!resp.ok || json?.ok !== true) {
        throw new Error(json?.error || ('HTTP ' + resp.status));
      }
      const qResp = await fetch('/api/queue');
      if (qResp.ok) {
        renderSnapshot(await qResp.json());
      }
      setFeedback(okMessage);
    } catch (err) {
      setFeedback('Ошибка: ' + (err?.message || 'не удалось выполнить действие'), true);
    } finally {
      busy = false;
    }
  }

  confirmDialog.addEventListener('close', () => {
    const confirmed = confirmDialog.returnValue === 'confirm';
    confirmDialog.returnValue = '';
    const task = pendingConfirm;
    pendingConfirm = null;
    if (confirmed && task) void task();
  });

  editDialog.addEventListener('close', () => {
    const saved = editDialog.returnValue === 'save';
    editDialog.returnValue = '';
    if (!saved) return;
    const id = editIdInput.value;
    const payload = { id, maxAttempts: Number(editMaxInput.value) };
    if (editDelayInput.value.trim() !== '') {
      payload.delaySeconds = Number(editDelayInput.value);
    }
    void apiPost('/api/admin/retry-queue/task/update', payload, 'Параметры задачи #' + id + ' обновлены.');
  });

  root.addEventListener('click', (event) => {
    const filterBtn = event.target.closest('button[data-q-filter]');
    if (filterBtn) {
      activeFilter = filterBtn.dataset.qFilter || 'all';
      for (const btn of root.querySelectorAll('button[data-q-filter]')) {
        btn.setAttribute('aria-pressed', String(btn === filterBtn));
      }
      applyFilter();
      return;
    }

    const btn = event.target.closest('button[data-q-action]');
    if (!btn || busy) return;
    const action = btn.dataset.qAction;
    const id = btn.dataset.id || '';

    if (action === 'task-edit') {
      editIdInput.value = id;
      editMaxInput.value = btn.dataset.max || '5';
      editDelayInput.value = '';
      editDialog.returnValue = '';
      editDialog.showModal();
      return;
    }

    const runAction = () => {
      switch (action) {
        case 'pause-queue':
          return apiPost('/api/admin/retry-queue/pause-queue', {}, 'Очередь повторов поставлена на паузу.');
        case 'resume-queue':
          return apiPost('/api/admin/retry-queue/resume-queue', {}, 'Очередь повторов возобновлена.');
        case 'process-now':
          return apiPost('/api/admin/retry-queue/process-now', {}, 'Готовые задачи отправлены в обработку.');
        case 'pause-all':
          return apiPost('/api/admin/retry-queue/pause-all', {}, 'Все ожидающие задачи поставлены на паузу.');
        case 'resume-all':
          return apiPost('/api/admin/retry-queue/resume-all', {}, 'Приостановленные задачи возобновлены.');
        case 'recover':
          return apiPost('/api/admin/retry-queue/recover', {}, 'Задачи DLQ возвращены в обработку.');
        case 'purge-dlq':
          return apiPost('/api/admin/retry-queue/purge-dlq', {}, 'Остановленные задачи (DLQ) удалены.');
        case 'clear-all':
          return apiPost('/api/admin/retry-queue/clear-all', {}, 'Все задачи удалены из очереди.');
        case 'task-run':
          return apiPost('/api/admin/retry-queue/task/run', { id }, 'Задача #' + id + ' выполнена.');
        case 'task-force-reissue':
          return apiPost('/api/admin/retry-queue/task/force-reissue', { id, confirmForce: true }, 'Force Re-issue задачи #' + id + ' выполнен.');
        case 'task-pause':
          return apiPost('/api/admin/retry-queue/task/pause', { id }, 'Задача #' + id + ' поставлена на паузу.');
        case 'task-resume':
          return apiPost('/api/admin/retry-queue/task/resume', { id }, 'Задача #' + id + ' возобновлена.');
        case 'task-delete':
          return apiPost('/api/admin/retry-queue/task/delete', { id }, 'Задача #' + id + ' удалена.');
        case 'bulk-resume':
        case 'bulk-pause':
        case 'bulk-delete': {
          const ids = Array.from(root.querySelectorAll('input[data-q-check]:checked')).map((el) => el.dataset.id).filter(Boolean).slice(0, 50);
          if (ids.length === 0) return undefined;
          const op = action.replace('bulk-', '');
          return apiPost('/api/admin/retry-queue/bulk', { ids, op }, 'Массовая операция (' + op + '): ' + ids.length);
        }
        default:
          return undefined;
      }
    };

    if (btn.dataset.confirm) {
      confirmText.textContent = btn.dataset.confirm;
      confirmDialog.returnValue = '';
      pendingConfirm = runAction;
      confirmDialog.showModal();
      return;
    }
    void runAction();
  });

  root.addEventListener('change', (event) => {
    if (!event.target.matches('input[data-q-check]')) return;
    const countEl = root.querySelector('[data-q-selected-count]');
    if (countEl) {
      countEl.textContent = String(root.querySelectorAll('input[data-q-check]:checked').length);
    }
  });
})();`;

const SSE_COORDINATOR_CLIENT = String.raw`(() => {
  const PROTO_VERSION = 1;
  const epoch = document.querySelector('meta[name="pkh-sse-epoch"]')?.content || '';
  const bus = typeof BroadcastChannel === 'function' ? new BroadcastChannel('pkh-sse-bus') : null;
  let backoffMs = 1500;
  let closedByAuth = false;

  function emitLocal(detail) {
    document.dispatchEvent(new CustomEvent('pkh:sse', { detail }));
  }

  function handleEnvelope(msg) {
    if (!msg || msg.v !== PROTO_VERSION) return;
    if (msg.type === 'AUTH_EXPIRED') closedByAuth = true;
    emitLocal(msg);
  }

  if (bus) {
    bus.onmessage = (ev) => handleEnvelope(ev.data);
  }

  function broadcast(msg) {
    const wrapped = { v: PROTO_VERSION, ...msg };
    handleEnvelope(wrapped);
    try { bus?.postMessage(wrapped); } catch {}
  }

  function connectLeader(signal) {
    let es = null;
    let retryTimer = null;
    const start = () => {
      if (closedByAuth || signal?.aborted) return;
      es = new EventSource('/events');
      es.onopen = () => {
        backoffMs = 1500;
        broadcast({ type: 'SSE_STATE', state: 'open', epoch });
      };
      es.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data);
          broadcast({ type: 'SSE_EVENT', id: ev.lastEventId, payload: parsed });
        } catch {}
      };
      es.addEventListener('resync-required', (ev) => {
        broadcast({ type: 'RESYNC_REQUIRED', raw: ev.data });
      });
      es.onerror = async () => {
        if (signal?.aborted) return;
        try {
          const probe = await fetch('/api/status', { credentials: 'same-origin' });
          if (probe.status === 401 || probe.status === 403) {
            es?.close();
            broadcast({ type: 'AUTH_EXPIRED' });
            return;
          }
        } catch {}
        if (es?.readyState === 2 && !closedByAuth) {
          const delay = backoffMs + Math.floor(Math.random() * 400);
          backoffMs = Math.min(15000, backoffMs * 2);
          broadcast({ type: 'SSE_STATE', state: 'reconnecting' });
          retryTimer = setTimeout(start, delay);
        }
      };
    };
    start();
    return new Promise((resolve) => {
      if (signal) {
        signal.addEventListener('abort', () => {
          clearTimeout(retryTimer);
          es?.close();
          resolve();
        }, { once: true });
      }
    });
  }

  if (navigator.locks && typeof navigator.locks.request === 'function') {
    const controller = new AbortController();
    window.addEventListener('pagehide', () => controller.abort(), { once: true });
    void navigator.locks.request('pkh-sse-leader', () => connectLeader(controller.signal));
  } else {
    void connectLeader();
  }
})();`;

const OVERVIEW_CLIENT = String.raw`(() => {
  const pill = document.querySelector('[data-sse-pill]');
  document.addEventListener('pkh:sse', (ev) => {
    const d = ev.detail;
    if (!d) return;
    if (d.type === 'AUTH_EXPIRED' && pill) {
      pill.textContent = 'Сессия истекла (войдите заново)';
      pill.className = 'read-status danger';
    }
  });
})();`;

const LOGS_CLIENT = String.raw`(() => {
  const MAX_DOM_ROWS = 1000;
  const listEl = document.getElementById('log-list');
  const scrollEl = document.getElementById('log-scroll-region');
  const tpl = document.getElementById('tpl-log-row');
  const qInput = document.getElementById('log-q');
  const modInput = document.getElementById('log-mod');
  const countEl = document.querySelector('[data-log-count]');
  const newBtn = document.querySelector('[data-log-new]');
  if (!listEl || !scrollEl || !tpl) return;
  const isDesc = scrollEl.dataset.order !== 'asc';
  let activeLevel = '';
  let pendingQueue = [];
  let rafScheduled = false;
  let hiddenNewCount = 0;

  function matchesFilter(row) {
    if (activeLevel && row.dataset.level !== activeLevel) return false;
    const modQ = (modInput?.value || '').trim().toLowerCase();
    if (modQ && !(row.dataset.module || '').includes(modQ)) return false;
    const textQ = (qInput?.value || '').trim().toLowerCase();
    if (textQ && !(row.textContent || '').toLowerCase().includes(textQ)) return false;
    return true;
  }

  function applyChunkedFilter() {
    const rows = Array.from(listEl.children);
    let idx = 0;
    const step = () => {
      const end = Math.min(rows.length, idx + 200);
      for (; idx < end; idx++) rows[idx].hidden = !matchesFilter(rows[idx]);
      if (idx < rows.length) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  function isUserScrolledAway() {
    if (isDesc) return scrollEl.scrollTop > 32;
    return scrollEl.scrollHeight - scrollEl.clientHeight - scrollEl.scrollTop > 32;
  }

  function flushQueue() {
    rafScheduled = false;
    if (pendingQueue.length === 0) return;
    const batch = pendingQueue.splice(0, 100);
    const frag = document.createDocumentFragment();
    for (const item of batch) {
      const row = tpl.content.firstElementChild.cloneNode(true);
      const lvl = String(item.level || 'info').toLowerCase();
      row.dataset.level = lvl;
      row.dataset.module = String(item.scope || '').toLowerCase();
      row.querySelector('.log-time').textContent = String(item.at || '').slice(11, 19);
      row.querySelector('.log-badge').textContent = lvl.toUpperCase();
      row.querySelector('.log-scope').textContent = String(item.scope || 'app');
      row.querySelector('.log-msg').textContent = String(item.message || '');
      row.hidden = !matchesFilter(row);
      frag.append(row);
    }
    if (isDesc) listEl.prepend(frag);
    else listEl.append(frag);
    while (listEl.children.length > MAX_DOM_ROWS) {
      if (isDesc) listEl.lastElementChild?.remove();
      else listEl.firstElementChild?.remove();
    }
    if (countEl) countEl.textContent = String(listEl.children.length);
    if (isUserScrolledAway() && newBtn) {
      hiddenNewCount += batch.length;
      newBtn.textContent = '+' + hiddenNewCount + ' новых';
      newBtn.hidden = false;
    } else if (!isDesc) {
      scrollEl.scrollTop = scrollEl.scrollHeight;
    }
  }

  for (const chip of document.querySelectorAll('.log-chip')) {
    chip.addEventListener('click', () => {
      activeLevel = chip.dataset.logLevel || '';
      for (const c of document.querySelectorAll('.log-chip')) {
        c.setAttribute('aria-pressed', String(c === chip));
      }
      applyChunkedFilter();
    });
  }
  qInput?.addEventListener('input', applyChunkedFilter);
  modInput?.addEventListener('input', applyChunkedFilter);
  newBtn?.addEventListener('click', () => {
    hiddenNewCount = 0;
    newBtn.hidden = true;
    scrollEl.scrollTop = isDesc ? 0 : scrollEl.scrollHeight;
  });

  document.addEventListener('pkh:sse', (ev) => {
    const d = ev.detail;
    if (!d) return;
    if (d.type === 'RESYNC_REQUIRED') {
      window.location.reload();
      return;
    }
    if (d.type === 'SSE_EVENT' && d.payload?.event === 'notify/log' && d.payload.data) {
      pendingQueue.push(d.payload.data);
      if (!rafScheduled) {
        rafScheduled = true;
        requestAnimationFrame(flushQueue);
      }
    }
  });
})();`;
