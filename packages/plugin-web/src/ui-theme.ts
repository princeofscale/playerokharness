/** Shared UI primitives for the local setup and the operational web panel. */
const LIGHT = `
  color-scheme: light;
  --bg: #f6f8fa;
  --surface: #fff;
  --subtle: #f0f3f7;
  --text: #182434;
  --muted: #526174;
  --line: #d9e0e8;
  --input-border: #8593a4;
  --accent: #2452a2;
  --accent-hover: #1b407f;
  --on-accent: #fff;
  --accent-soft: #e9f0fc;
  --accent-ink: #1d478f;
  --focus: #2452a2;
  --ok: #176246;
  --ok-soft: #eaf6f0;
  --warn: #794800;
  --warn-soft: #fff4db;
  --danger: #a5252d;
  --danger-soft: #fceef0;`;

const DARK = `
  color-scheme: dark;
  --bg: #121820;
  --surface: #19212c;
  --subtle: #222d3b;
  --text: #ecf1f7;
  --muted: #aab8c9;
  --line: #364354;
  --input-border: #768aa3;
  --accent: #9abafa;
  --accent-hover: #b2caff;
  --on-accent: #13213b;
  --accent-soft: #243955;
  --accent-ink: #b5cdfc;
  --focus: #a7c6ff;
  --ok: #8ad7b6;
  --ok-soft: #19382e;
  --warn: #f3ca83;
  --warn-soft: #392d1a;
  --danger: #ffb1b5;
  --danger-soft: #41252b;`;

export const WEB_UI_CSS = `
:root {
  ${LIGHT}
  --mono: ui-monospace, SFMono-Regular, Consolas, monospace;
  --radius: .5rem;
  --header-height: 3.75rem;
  --nav-width: 14rem;
  --page-gutter: clamp(1rem, 3.3vw, 3rem);
  font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-synthesis: none;
}
:root[data-theme="dark"] { ${DARK} }
@media (prefers-color-scheme: dark) { :root:not([data-theme]) { ${DARK} } }
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; min-width: 0; background: var(--bg); color: var(--text); font-size: .9375rem; line-height: 1.5; }
button, select, input, textarea { font: inherit; }
button:not(:disabled) { cursor: pointer; }
a { color: var(--accent-ink); text-underline-offset: .18em; }
code, kbd, pre { font-family: var(--mono); }
:where(a, button, input, select, textarea, summary, [tabindex]):focus-visible { outline: 2px solid var(--focus); outline-offset: 3px; }
.ui-skip { position: fixed; z-index: 10; inset-block-start: .5rem; inset-inline-start: .75rem; padding: .65rem 1rem; background: var(--surface); }
.ui-sr-only, .ui-skip:not(:focus) { position: absolute; width: 1px; height: 1px; padding: 0; overflow: hidden; white-space: nowrap; clip-path: inset(50%); }
.ui-icon { width: 1rem; height: 1rem; flex: none; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
.ui-header { min-height: var(--header-height); display: flex; justify-content: space-between; align-items: center; gap: .75rem; padding: .5rem var(--page-gutter); background: var(--surface); border-block-end: 1px solid var(--line); }
.ui-header-start { min-width: 0; display: flex; align-items: center; gap: 1rem; }
.ui-wordmark { min-width: 0; display: inline-flex; align-items: center; gap: .65rem; color: var(--text); font-size: .9375rem; line-height: 1.2; font-weight: 660; text-decoration: none; }
.ui-wordmark-mark { width: 2rem; height: 2rem; display: grid; place-items: center; flex: none; border-radius: .375rem; background: var(--accent); color: var(--on-accent); font-size: .75rem; font-weight: 750; letter-spacing: .02em; }
.ui-header-context { padding-inline-start: 1rem; border-inline-start: 1px solid var(--line); color: var(--muted); font-size: .8125rem; }
.ui-theme { flex: 0 0 auto; display: flex; align-items: center; gap: .4rem; color: var(--muted); }
.ui-theme select { min-height: 2.5rem; padding: .25rem .35rem; border: 1px solid transparent; border-radius: .375rem; background: var(--surface); color: var(--text); font-size: .8125rem; cursor: pointer; }
.ui-theme select:hover { border-color: var(--line); }
.ui-theme select:disabled { cursor: default; }
.ui-page-head { margin-block-end: 1.65rem; }
.ui-page-head h1 { margin: 0; font-size: clamp(1.65rem, 1.25rem + 1.4vw, 2.45rem); font-weight: 670; line-height: 1.15; letter-spacing: -.025em; overflow-wrap: anywhere; }
.ui-page-head p { max-width: 65ch; margin: .6rem 0 0; color: var(--muted); }
.ui-scroll { max-width: 100%; overflow: auto; }
.ops-shell { display: grid; grid-template-columns: var(--nav-width) minmax(0, 1fr); min-height: calc(100vh - var(--header-height)); min-height: calc(100dvh - var(--header-height)); }
.ops-sidebar { border-inline-end: 1px solid var(--line); padding: 1.55rem .875rem; }
.ops-nav-group + .ops-nav-group { margin-block-start: 1.35rem; }
.ops-nav-label { margin: 0 0 .4rem; padding-inline: .65rem; color: var(--muted); font-size: .6875rem; font-weight: 700; letter-spacing: .07em; text-transform: uppercase; }
.ops-nav-list { margin: 0; padding: 0; list-style: none; display: grid; gap: .15rem; }
.ops-nav-link { min-height: 2.625rem; display: flex; align-items: center; gap: .6rem; padding: .45rem .65rem; border-inline-start: 2px solid transparent; border-radius: .25rem; color: var(--muted); font-size: .875rem; line-height: 1.2; text-decoration: none; }
.ops-nav-badge { margin-inline-start: auto; display: inline-flex; align-items: center; justify-content: center; min-inline-size: 1.2rem; block-size: 1.2rem; padding: 0 .35rem; border-radius: 999px; background: var(--accent); color: var(--on-accent); font-size: .7rem; font-weight: 700; font-variant-numeric: tabular-nums; }
.ops-nav-link:hover { color: var(--text); background: var(--subtle); }
.ops-nav-link[aria-current] { color: var(--accent-ink); background: var(--accent-soft); border-inline-start-color: var(--accent); font-weight: 650; }
.ops-main { min-width: 0; width: 100%; max-width: 86rem; margin-inline: auto; padding: clamp(1.4rem, 3.2vw, 3rem) var(--page-gutter) 3rem; }
@media (max-width: 48rem) {
  .ops-shell { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto 1fr; }
  .ops-sidebar { border-inline-end: 0; border-block-end: 1px solid var(--line); padding: .6rem var(--page-gutter); }
  .ops-nav-group + .ops-nav-group { margin-block-start: .3125rem; }
  .ops-nav-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .ops-nav-list { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .ops-nav-link { justify-content: center; padding-inline: .25rem; gap: .35rem; border-inline-start: 0; border-block-end: 2px solid transparent; }
  .ops-nav-link[aria-current] { border-block-end-color: var(--accent); }
  .ops-nav-link .ui-icon { display: none; }
}
@media (max-width: 36rem) {
  .ui-header-context, .ui-theme .ui-icon { display: none; }
  .ops-nav-link { font-size: .75rem; }
}
@media (forced-colors: active) {
  .ops-nav-link[aria-current] { border-color: Highlight; }
}
`;

// This exact text is also hashed for the read-only dashboard's CSP.
export const WEB_THEME_INIT = `(() => {
  const storageKey = 'pkh-color-scheme';
  const root = document.documentElement;
  let theme;
  try { theme = localStorage.getItem(storageKey); } catch {}
  if (theme === 'light' || theme === 'dark') root.dataset.theme = theme;
  document.addEventListener('DOMContentLoaded', () => {
    const select = document.getElementById('ui-theme');
    if (!select) return;
    select.value = root.dataset.theme || 'system';
    select.disabled = false;
    select.addEventListener('change', () => {
      const value = select.value;
      if (value === 'light' || value === 'dark') root.dataset.theme = value;
      else delete root.dataset.theme;
      try {
        if (root.dataset.theme) localStorage.setItem(storageKey, root.dataset.theme);
        else localStorage.removeItem(storageKey);
      } catch {}
    });
  }, { once: true });
})();`;

function svg(shape: string): string {
  return '<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + shape + '</svg>';
}

export function renderWebHeader(area: 'setup' | 'operations'): string {
  const brand = '<span class="ui-wordmark-mark" aria-hidden="true">PK</span><span>PlayerOK Harness</span>';
  const wordmark = area === 'setup'
    ? '<span class="ui-wordmark">' + brand + '</span>'
    : '<a class="ui-wordmark" href="/">' + brand + '</a>';
  const context = area === 'setup' ? 'Мастер настройки' : 'Рабочая панель';
  return `<a class="ui-skip" href="#main-content">Перейти к содержимому</a>
<header class="ui-header">
  <div class="ui-header-start">${wordmark}<span class="ui-header-context">${context}</span></div>
  <label class="ui-theme" for="ui-theme">
    ${svg('<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17m0-17a8.5 8.5 0 0 1 0 17"/>')}
    <span class="ui-sr-only">Тема интерфейса</span>
    <select id="ui-theme" name="theme" disabled>
      <option value="system">Как в системе</option>
      <option value="light">Светлая тема</option>
      <option value="dark">Тёмная тема</option>
    </select>
  </label>
</header>`;
}

const OPS_GROUPS = [
  { title: 'Работа', links: [
    ['overview', '/', 'Обзор', '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/>'],
    ['chats', '/chats', 'Чаты', '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9A1.5 1.5 0 0 1 18.5 16H9l-5 4z"/>'],
    ['analytics', '/analytics', 'Аналитика', '<path d="M4 4v16h16M8 16v-4m4 4V9m4 7V6"/>'],
    ['deals', '/deals', 'Сделки', '<path d="M6 4h12v16l-3-2-3 2-3-2-3 2zm3 5h6m-6 4h6"/>'],
    ['queue', '/queue', 'Очередь', '<path d="M4 6h16M4 12h12M4 18h8m4-2 2 2 3-3"/>'],
  ] },
  { title: 'Система', links: [
    ['audit', '/audit', 'Аудит', '<path d="m12 3 7 3v5c0 4.4-2.7 7.2-7 9-4.3-1.8-7-4.6-7-9V6zm-3 9 2 2 4-4"/>'],
    ['logs', '/logs', 'Логи', '<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/>'],
    ['metrics', '/metrics', 'Метрики', '<path d="M3 12h4l3-6 4 12 3-6h4"/>'],
    ['admin', '/admin', 'Управление', '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2" fill="var(--bg)"/><circle cx="15" cy="17" r="2" fill="var(--bg)"/>'],
  ] },
] as const;

type OperationsPage = typeof OPS_GROUPS[number]['links'][number][0];

export interface WebNavItemView {
  pluginId: string;
  id: string;
  label: string;
  href: string;
  icon?: string;
}

const PLUGIN_NAV_ICONS: Record<string, string> = {
  transfer: '<path d="M7 10h12l-3-3m1 7H5l3 3"/>',
  box: '<path d="M12 3 4 7v10l8 4 8-4V7zm0 8 8-4M12 11v10M12 11 4 7"/>',
  chat: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9A1.5 1.5 0 0 1 18.5 16H9l-5 4z"/>',
  sparkles: '<path d="m12 3 1.8 4.2L18 9l-4.2 1.8L12 15l-1.8-4.2L6 9l4.2-1.8zM5 17l.9 2.1L8 20l-2.1.9L5 23l-.9-2.1L2 20l2.1-.9z"/>',
  sliders: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2" fill="var(--bg)"/><circle cx="15" cy="17" r="2" fill="var(--bg)"/>',
  list: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  plug: '<path d="M9 3v5m6-5v5M7 8h10v3a5 5 0 0 1-10 0zm5 8v5"/>',
};

function escNav(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeNavHref(href: string): string {
  return href.startsWith('/') && !href.startsWith('//') ? href : '/';
}

export function renderOperationsNav(
  active?: OperationsPage,
  pluginNavItems: readonly WebNavItemView[] = [],
  activeHref?: string,
  chatsUnreadCount = 0,
): string {
  const groupsHtml = OPS_GROUPS.map(({ title, links }) =>
    '<div class="ops-nav-group"><p class="ops-nav-label">' + title + '</p><ul class="ops-nav-list">' +
      links.map(([key, href, label, shape]) => {
        const badgeHtml =
          key === 'chats'
            ? '<span class="ops-nav-badge" data-nav-chats-unread' +
              (chatsUnreadCount > 0 ? '' : ' hidden') +
              '>' +
              String(chatsUnreadCount) +
              '</span>'
            : '';
        return '<li><a class="ops-nav-link" href="' + href + '"' + (key === active ? ' aria-current="page"' : '') + '>' +
          svg(shape) + '<span>' + label + '</span>' + badgeHtml + '</a></li>';
      }).join('') + '</ul></div>',
  ).join('');

  const pluginGroupHtml = pluginNavItems.length > 0
    ? '<div class="ops-nav-group"><p class="ops-nav-label">Плагины</p><ul class="ops-nav-list">' +
      pluginNavItems.map((item) => {
        const href = safeNavHref(item.href);
        const shape = PLUGIN_NAV_ICONS[item.icon ?? 'plug'] ?? PLUGIN_NAV_ICONS.plug!;
        const isCurrent = Boolean(activeHref && activeHref === href);
        return '<li><a class="ops-nav-link" href="' + escNav(href) + '"' +
          (isCurrent ? ' aria-current="page"' : '') + '>' +
          svg(shape) + '<span>' + escNav(item.label) + '</span></a></li>';
      }).join('') + '</ul></div>'
    : '';

  return '<aside class="ops-sidebar"><nav aria-label="Разделы панели">' +
    groupsHtml + pluginGroupHtml + '</nav></aside>';
}
