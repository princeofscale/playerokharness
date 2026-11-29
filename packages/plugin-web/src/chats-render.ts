import { ADMIN_CHAT_COLORS } from './admin-chats.js';
import { escapeHtml } from './render.js';
import {
  WEB_THEME_INIT,
  WEB_UI_CSS,
  renderOperationsNav,
  renderWebHeader,
  type WebNavItemView,
} from './ui-theme.js';

export interface ChatsPageRenderOptions {
  csrfToken: string;
  nonce: string;
  sseEpoch?: string;
  navItems?: readonly WebNavItemView[];
  unreadCount?: number;
  initialFilter?: string;
  initialChatId?: string;
  watermarkEnabled?: boolean;
  keepUnread?: boolean;
}

const CHATS_CSS = `
  .chats-page { display: grid; gap: .85rem; }

  .chats-hero {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .85rem 1.25rem;
    padding: .95rem 1.2rem; border: 1px solid var(--line); border-radius: .9rem;
    background: linear-gradient(135deg, var(--surface) 0%, var(--subtle) 100%);
    box-shadow: 0 1px 3px rgb(15 23 42 / .05);
  }
  .chats-hero-title { display: flex; flex-wrap: wrap; align-items: center; gap: .55rem; }
  .chats-hero h1 { margin: 0; font-size: clamp(1.3rem, 1.05rem + .8vw, 1.68rem); font-weight: 700; letter-spacing: -.02em; }
  .chats-hero p { margin: .2rem 0 0; color: var(--muted); font-size: .85rem; }
  .chats-hero-meta { display: flex; flex-wrap: wrap; align-items: center; gap: .45rem; }

  .chats-live-pill {
    display: inline-flex; align-items: center; gap: .4rem; padding: .22rem .6rem;
    border-radius: 999px; border: 1px solid var(--line); background: var(--surface);
    color: var(--ok); font-size: .76rem; font-weight: 640;
  }
  .chats-live-dot {
    inline-size: .48rem; block-size: .48rem; border-radius: 999px; background: currentColor;
    box-shadow: 0 0 0 3px var(--ok-soft);
  }
  .chats-kpi-pill {
    display: inline-flex; align-items: center; gap: .32rem; padding: .24rem .64rem;
    border-radius: 999px; border: 1px solid var(--line); background: var(--surface);
    color: var(--muted); font-size: .78rem;
  }
  .chats-kpi-pill strong { color: var(--text); font-variant-numeric: tabular-nums; }

  .chats-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: .35rem;
    min-block-size: 2.15rem; padding: .32rem .74rem; border: 1px solid var(--input-border);
    border-radius: .55rem; background: var(--surface); color: var(--text);
    font: inherit; font-size: .82rem; font-weight: 620; text-decoration: none;
    transition: background .15s ease, border-color .15s ease, transform .1s ease;
  }
  .chats-btn:hover:not(:disabled) { background: var(--subtle); }
  .chats-btn:active:not(:disabled) { transform: translateY(1px); }
  .chats-btn-primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
  .chats-btn-primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
  .chats-btn-danger { border-color: var(--danger); color: var(--danger); }
  .chats-btn-danger:hover:not(:disabled) { background: var(--danger-soft); }
  .chats-btn-toggle[aria-pressed="true"] {
    background: var(--accent-soft); border-color: var(--accent); color: var(--accent-ink);
  }
  .chat-readonly-banner {
    padding: .75rem 1rem; border-block-start: 1px solid var(--line);
    background: var(--subtle); color: var(--muted); font-size: .84rem;
    display: flex; align-items: center; gap: .5rem;
  }
  .chats-btn:disabled { opacity: .55; cursor: default; }

  .chats-shell {
    display: grid; grid-template-columns: minmax(18.5rem, 23.5rem) minmax(0, 1fr); gap: .95rem;
    align-items: stretch; min-block-size: 37rem; height: calc(100dvh - 14.2rem); max-height: 55rem;
  }
  @media (max-width: 60rem) {
    .chats-shell { grid-template-columns: 1fr; height: auto; max-height: none; }
    .chats-pane { min-block-size: 24rem; max-block-size: 74vh; }
  }

  .chats-pane {
    display: flex; flex-direction: column; min-inline-size: 0; min-block-size: 0;
    border: 1px solid var(--line); border-radius: .9rem; background: var(--surface);
    overflow: hidden; box-shadow: 0 2px 10px rgb(15 23 42 / .04);
  }

  .chats-list-head {
    display: grid; gap: .52rem; padding: .75rem .85rem; border-block-end: 1px solid var(--line);
    background: var(--surface);
  }
  .chats-search-wrap { position: relative; display: flex; align-items: center; }
  .chats-search-icon {
    position: absolute; inset-inline-start: .7rem; color: var(--muted); pointer-events: none;
    inline-size: .95rem; block-size: .95rem;
  }
  .chats-search {
    inline-size: 100%; min-block-size: 2.3rem; padding: .35rem .75rem .35rem 2.1rem;
    border: 1px solid var(--line); border-radius: .6rem; background: var(--bg); color: var(--text);
    font: inherit; font-size: .855rem; transition: border-color .15s ease, box-shadow .15s ease;
  }
  .chats-search:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); outline: none; }

  .chats-filters { display: flex; flex-wrap: wrap; gap: .3rem; align-items: center; }
  .chats-filter-btn {
    min-block-size: 1.9rem; padding: .2rem .58rem; border: 1px solid var(--line); border-radius: 999px;
    background: var(--bg); color: var(--muted); font: inherit; font-size: .76rem; font-weight: 620;
    transition: all .14s ease;
  }
  .chats-filter-btn:hover { color: var(--text); border-color: var(--input-border); }
  .chats-filter-btn[aria-pressed="true"] {
    background: var(--accent-soft); border-color: var(--accent); color: var(--accent-ink);
  }

  /* Scroll shadows (scrollability-affordance-hints) */
  .chats-list, .chat-messages {
    container-type: scroll-state;
  }
  .chats-list {
    position: relative; flex: 1 1 auto; overflow-y: auto; display: flex; flex-direction: column; padding: .35rem; gap: .25rem;
  }
  .chats-list::before, .chats-list::after,
  .chat-messages::before, .chat-messages::after {
    content: ""; display: block; flex: none; position: sticky; block-size: .75rem; z-index: 2;
    pointer-events: none; opacity: 0; transition: opacity .2s ease;
  }
  .chats-list::before, .chat-messages::before {
    inset-block-start: 0; margin-block-end: -.75rem;
    background: radial-gradient(farthest-side at 50% 0, rgb(0 0 0 / .16), transparent);
  }
  .chats-list::after, .chat-messages::after {
    inset-block-end: 0; margin-block-start: -.75rem;
    background: radial-gradient(farthest-side at 50% 100%, rgb(0 0 0 / .16), transparent);
  }
  @container scroll-state(scrollable: block-start) {
    .chats-list::before, .chat-messages::before { opacity: 1; }
  }
  @container scroll-state(scrollable: block-end) {
    .chats-list::after, .chat-messages::after { opacity: 1; }
  }
  @supports not (container-type: scroll-state) {
    .chats-list::before, .chats-list::after,
    .chat-messages::before, .chat-messages::after {
      animation: chats-show-shadow linear both;
      animation-timeline: scroll();
    }
    .chats-list::before, .chat-messages::before { animation-range: 0 2rem; }
    .chats-list::after, .chat-messages::after { animation-direction: reverse; animation-range: calc(100% - 2rem) 100%; }
  }
  @keyframes chats-show-shadow { to { opacity: 1; } }

  .chats-row {
    display: grid; grid-template-columns: 2.65rem minmax(0, 1fr); gap: .68rem; align-items: start;
    inline-size: 100%; text-align: start; padding: .66rem .72rem;
    border: 1px solid transparent; border-inline-start: 4px solid var(--chat-accent, transparent);
    border-radius: .68rem; background: transparent; color: var(--text);
    transition: background .14s ease, border-color .14s ease;
  }
  .chats-row:hover { background: var(--subtle); }
  .chats-row[aria-current="true"] {
    background: var(--accent-soft);
    border-color: color-mix(in oklab, var(--accent) 35%, transparent);
    border-inline-start-color: var(--chat-accent, var(--accent));
  }

  .chats-row[data-chat-color="red"], .chat-thread-head[data-chat-color="red"] { --chat-accent: #ef4444; }
  .chats-row[data-chat-color="orange"], .chat-thread-head[data-chat-color="orange"] { --chat-accent: #f97316; }
  .chats-row[data-chat-color="amber"], .chat-thread-head[data-chat-color="amber"] { --chat-accent: #f59e0b; }
  .chats-row[data-chat-color="green"], .chat-thread-head[data-chat-color="green"] { --chat-accent: #10b981; }
  .chats-row[data-chat-color="teal"], .chat-thread-head[data-chat-color="teal"] { --chat-accent: #14b8a6; }
  .chats-row[data-chat-color="blue"], .chat-thread-head[data-chat-color="blue"] { --chat-accent: #3b82f6; }
  .chats-row[data-chat-color="purple"], .chat-thread-head[data-chat-color="purple"] { --chat-accent: #8b5cf6; }
  .chats-row[data-chat-color="pink"], .chat-thread-head[data-chat-color="pink"] { --chat-accent: #ec4899; }
  .chats-row[data-chat-color="gray"], .chat-thread-head[data-chat-color="gray"] { --chat-accent: #64748b; }

  .chats-avatar {
    position: relative; display: grid; place-items: center; inline-size: 2.65rem; block-size: 2.65rem;
    border-radius: 999px; font-weight: 720; font-size: .95rem; flex: none;
    background: linear-gradient(135deg, var(--accent-soft), var(--subtle));
    color: var(--accent-ink); border: 2px solid var(--chat-accent, var(--line)); overflow: hidden;
  }
  .chats-avatar-sm { inline-size: 2.05rem; block-size: 2.05rem; font-size: .78rem; align-self: flex-end; }
  .chats-avatar-img {
    inline-size: 100%; block-size: 100%; object-fit: cover; display: block; border-radius: inherit;
  }
  .chats-online-dot {
    position: absolute; inset-block-end: 0; inset-inline-end: 0;
    inline-size: .68rem; block-size: .68rem; border-radius: 999px;
    background: #10b981; border: 2px solid var(--surface);
  }

  .chats-row-body { min-inline-size: 0; display: grid; gap: .2rem; }
  .chats-row-top { display: flex; align-items: center; justify-content: space-between; gap: .38rem; }
  .chats-user { font-weight: 660; font-size: .9rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chats-time { color: var(--muted); font-size: .73rem; flex-shrink: 0; font-variant-numeric: tabular-nums; }
  .chats-preview { color: var(--muted); font-size: .8rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .chats-unread-dot {
    display: inline-flex; align-items: center; justify-content: center; min-inline-size: 1.25rem; block-size: 1.25rem;
    padding: 0 .35rem; border-radius: 999px; background: var(--accent); color: var(--on-accent); font-size: .72rem; font-weight: 700;
  }

  .chats-badges { display: flex; flex-wrap: wrap; gap: .26rem; align-items: center; }
  .chats-badge {
    display: inline-flex; align-items: center; gap: .2rem; padding: .1rem .48rem;
    border-radius: 999px; font-size: .72rem; font-weight: 640;
    background: var(--subtle); color: var(--muted); border: 1px solid transparent;
  }
  .chats-badge[data-tone="ok"] { background: var(--ok-soft); color: var(--ok); }
  .chats-badge[data-tone="warn"] { background: var(--warn-soft); color: var(--warn); }
  .chats-badge[data-tone="danger"] { background: var(--danger-soft); color: var(--danger); }
  .chats-badge[data-tone="info"] { background: var(--accent-soft); color: var(--accent-ink); }

  #chat-active-view:not([hidden]) { display: flex; flex-direction: column; height: 100%; min-height: 0; }
  .chat-thread-head {
    display: grid; gap: .55rem; padding: .8rem 1rem; border-block-end: 1px solid var(--line);
    border-inline-start: 4px solid var(--chat-accent, transparent); background: var(--surface);
  }
  .chat-thread-head-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .55rem; }
  .chat-head-ident { display: flex; align-items: center; gap: .68rem; min-inline-size: 0; }
  .chat-head-sub { color: var(--muted); font-size: .8rem; }
  .chat-head-controls { display: flex; flex-wrap: wrap; align-items: center; gap: .36rem; }

  /* Popover color picker (content-first-noise-reduction) */
  .chat-color-swatch-pill {
    inline-size: .78rem; block-size: .78rem; border-radius: 999px; display: inline-block;
    background: var(--chat-accent, var(--line)); border: 1px solid var(--line);
  }
  #chat-color-popover {
    padding: .75rem .9rem; border: 1px solid var(--input-border); border-radius: .75rem;
    background: var(--surface); color: var(--text); box-shadow: 0 12px 30px rgb(0 0 0 / .22);
  }
  #chat-color-popover:is(:popover-open, .\\:popover-open) { display: grid; gap: .55rem; }
  .chat-color-dots { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem; }
  .chat-color-dot {
    inline-size: 1.45rem; block-size: 1.45rem; border-radius: 999px; border: 2px solid transparent;
    padding: 0; transition: transform .12s ease;
  }
  .chat-color-dot:hover { transform: scale(1.12); }
  .chat-color-dot[aria-pressed="true"] { border-color: var(--text); transform: scale(1.14); box-shadow: 0 0 0 2px var(--surface); }
  .chat-color-dot[data-color="red"] { background: #ef4444; }
  .chat-color-dot[data-color="orange"] { background: #f97316; }
  .chat-color-dot[data-color="amber"] { background: #f59e0b; }
  .chat-color-dot[data-color="green"] { background: #10b981; }
  .chat-color-dot[data-color="teal"] { background: #14b8a6; }
  .chat-color-dot[data-color="blue"] { background: #3b82f6; }
  .chat-color-dot[data-color="purple"] { background: #8b5cf6; }
  .chat-color-dot[data-color="pink"] { background: #ec4899; }
  .chat-color-dot[data-color="gray"] { background: #64748b; }

  .chat-context-bar {
    display: grid; gap: .38rem; padding: .5rem 1rem; border-block-end: 1px solid var(--line);
    background: var(--bg); font-size: .82rem;
  }
  .chat-notes-drawer summary {
    display: inline-flex; align-items: center; gap: .35rem; cursor: pointer;
    color: var(--accent-ink); font-size: .8rem; font-weight: 620; user-select: none;
  }
  .chat-notes-drawer[open] .chat-note-row { margin-block-start: .42rem; }
  .chat-note-row { display: flex; flex-wrap: wrap; gap: .4rem; align-items: center; }
  .chat-note-input {
    flex: 1 1 13rem; min-inline-size: 8rem; min-block-size: 2rem; padding: .28rem .58rem;
    border: 1px solid var(--line); border-radius: .5rem; background: var(--surface); color: var(--text); font: inherit; font-size: .82rem;
  }
  .chat-note-input:focus { border-color: var(--accent); outline: none; }

  .chat-messages {
    position: relative; flex: 1 1 auto; overflow-y: auto; padding: 1rem 1rem 1.25rem;
    display: flex; flex-direction: column; gap: .65rem;
    background-color: var(--bg);
    background-image: radial-gradient(color-mix(in oklab, var(--line) 55%, transparent) 1px, transparent 1px);
    background-size: 18px 18px;
  }
  .chat-msg-row {
    display: flex; align-items: flex-end; gap: .5rem; max-inline-size: min(40rem, 88%);
  }
  .chat-msg-row[data-mine="true"] { align-self: flex-end; flex-direction: row-reverse; }
  .chat-msg-row[data-system="true"] { align-self: center; max-inline-size: 92%; }
  .chat-msg-row:last-of-type { scroll-initial-target: nearest; }

  .chat-msg {
    padding: .58rem .85rem; border-radius: .95rem; border-end-start-radius: .25rem;
    border: 1px solid var(--line); background: var(--surface); display: grid; gap: .26rem;
    box-shadow: 0 1px 3px rgb(15 23 42 / .05);
  }
  .chat-msg-row[data-mine="true"] .chat-msg {
    border-end-start-radius: .95rem; border-end-end-radius: .25rem;
    background: linear-gradient(135deg, var(--accent-soft), color-mix(in oklab, var(--accent) 16%, var(--surface)));
    border-color: color-mix(in oklab, var(--accent) 45%, var(--line));
  }
  .chat-msg-row[data-system="true"] .chat-msg {
    border-radius: 999px; padding: .35rem .9rem; background: var(--surface);
    border-style: dashed; text-align: center; font-size: .8rem; box-shadow: none;
  }
  .chat-msg-meta { display: flex; align-items: center; justify-content: space-between; gap: .75rem; font-size: .72rem; color: var(--muted); }
  .chat-msg-text { white-space: pre-wrap; overflow-wrap: anywhere; font-size: .89rem; line-height: 1.45; margin: 0; }
  .chat-msg-text a { color: var(--accent-ink); text-decoration: underline; }
  .chat-msg-images { display: flex; flex-wrap: wrap; gap: .45rem; margin-block-start: .3rem; }
  .chat-msg-img-wrap {
    display: inline-block; border-radius: .55rem; overflow: hidden; border: 1px solid var(--line);
    background: var(--bg); line-height: 0; transition: transform .12s ease;
  }
  .chat-msg-img-wrap:hover { transform: scale(1.02); }
  .chat-msg-thumb {
    display: block; max-inline-size: 13.5rem; max-block-size: 11rem; object-fit: cover;
  }
  .chat-deal-item {
    display: inline-flex; flex-wrap: wrap; align-items: center; gap: .3rem;
    padding: .16rem .35rem .16rem .5rem; border-radius: .55rem; border: 1px solid var(--line);
    background: var(--surface); font-size: .74rem; font-weight: 600;
  }
  .chat-deal-item[data-tone="danger"] { border-color: var(--danger); background: var(--danger-soft); color: var(--danger); }
  .chat-deal-item[data-tone="ok"] { border-color: var(--ok); background: var(--ok-soft); color: var(--ok); }
  .chat-deal-btn {
    min-block-size: 1.5rem; padding: .08rem .42rem; border-radius: .4rem; border: 1px solid var(--input-border);
    background: var(--bg); color: var(--text); font: inherit; font-size: .71rem; font-weight: 640;
  }
  .chat-deal-btn:hover { background: var(--subtle); }
  .chats-load-more {
    align-self: center; margin: .35rem auto; min-block-size: 1.9rem; padding: .2rem .75rem;
    border-radius: 999px; border: 1px solid var(--line); background: var(--surface); color: var(--muted);
    font: inherit; font-size: .76rem; font-weight: 620;
  }
  .chats-load-more:hover { color: var(--text); border-color: var(--input-border); }
  .chat-pending-images {
    display: flex; flex-wrap: wrap; gap: .45rem;
  }
  .chat-pending-item {
    position: relative; inline-size: 3.75rem; block-size: 3.75rem; border-radius: .5rem;
    border: 1px solid var(--line); overflow: hidden; background: var(--bg);
  }
  .chat-pending-item img { inline-size: 100%; block-size: 100%; object-fit: cover; display: block; }
  .chat-pending-remove {
    position: absolute; inset-block-start: .15rem; inset-inline-end: .15rem;
    inline-size: 1.2rem; block-size: 1.2rem; border-radius: 999px; border: 0; padding: 0;
    background: rgb(0 0 0 / .72); color: #fff; font-size: .72rem; line-height: 1;
  }
  #chats-img-dialog:modal {
    max-width: min(92vw, 56rem); max-height: 90vh; padding: .85rem; border: 1px solid var(--input-border);
    border-radius: .85rem; background: var(--surface); color: var(--text);
  }
  #chats-img-dialog::backdrop { background: rgb(0 0 0 / .72); }
  #chats-img-full {
    display: block; max-width: 100%; max-height: 75vh; margin: 0 auto; border-radius: .5rem; object-fit: contain;
  }

  /* Scroll-to-bottom button (scroll-position-aware-elements) */
  .chat-scroll-bottom {
    position: sticky; inset-block-end: .5rem; align-self: flex-end; z-index: 3;
    min-block-size: 2rem; padding: .28rem .75rem; border-radius: 999px;
    border: 1px solid var(--input-border); background: var(--surface); color: var(--text);
    box-shadow: 0 4px 12px rgb(0 0 0 / .16); font-size: .78rem; font-weight: 640;
    visibility: visible; opacity: 1; transition: visibility .2s, opacity .2s ease, translate .2s ease;
  }
  @supports (container-type: scroll-state) {
    .chat-scroll-bottom { visibility: hidden; opacity: 0; translate: 0 12px; }
    @container scroll-state(scrollable: block-end) {
      .chat-scroll-bottom { visibility: visible; opacity: 1; translate: 0 0; }
    }
  }
  .chat-messages.has-more-bottom .chat-scroll-bottom { visibility: visible; opacity: 1; translate: 0 0; }
  .chat-scroll-sentinel { inline-size: 1px; block-size: 1px; flex: none; pointer-events: none; }

  .chat-helpers {
    display: flex; flex-wrap: wrap; align-items: center; gap: .36rem; padding: .5rem .9rem;
    border-block-start: 1px solid var(--line); background: var(--surface); max-block-size: 6rem; overflow-y: auto;
  }
  .chat-helper-chip {
    padding: .24rem .62rem; border: 1px solid var(--line); border-radius: 999px; background: var(--bg);
    color: var(--text); font: inherit; font-size: .78rem; transition: all .13s ease;
  }
  .chat-helper-chip:hover { background: var(--accent-soft); border-color: var(--accent); color: var(--accent-ink); }
  .chat-helper-chip[data-scoped="true"] { border-color: color-mix(in oklab, var(--accent) 45%, var(--line)); }

  .chat-compose {
    display: grid; gap: .45rem; padding: .68rem .95rem; border-block-start: 1px solid var(--line); background: var(--surface);
  }
  .chat-compose-box {
    border: 1px solid var(--line); border-radius: .7rem; background: var(--bg); padding: .42rem .65rem;
    transition: border-color .15s ease, box-shadow .15s ease;
  }
  .chat-compose-box:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
  .chat-compose-box textarea {
    inline-size: 100%; min-block-size: 2.6rem; max-block-size: 9rem; padding: 0; resize: vertical;
    border: 0; background: transparent; color: var(--text); font: inherit; font-size: .89rem; outline: none;
  }
  .chat-compose-foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: .5rem; }
  .chat-check { display: inline-flex; align-items: center; gap: .42rem; font-size: .82rem; color: var(--muted); cursor: pointer; }
  .chat-check input { inline-size: .95rem; block-size: .95rem; accent-color: var(--accent); }

  .chats-status-bar:not(:empty) {
    margin-block-start: .2rem; padding: .48rem .78rem; border-radius: .55rem;
    border-inline-start: 3px solid var(--ok); background: var(--ok-soft); color: var(--ok); font-size: .84rem;
  }
  .chats-status-bar[data-tone="error"]:not(:empty) {
    border-color: var(--danger); background: var(--danger-soft); color: var(--danger);
  }
  .chats-empty {
    margin: auto; padding: 2.25rem 1.25rem; text-align: center; color: var(--muted); max-inline-size: 30rem;
    display: grid; gap: .45rem;
  }
  .chats-empty strong { color: var(--text); font-size: 1rem; }

  @media (forced-colors: active) {
    .chats-row[aria-current="true"] { border: 2px solid Highlight; }
    .chats-badge, .chats-btn { border: 1px solid ButtonText; }
    .chat-msg { border: 1px solid CanvasText; }
  }

  #chats-confirm-dialog:modal {
    width: min(26rem, calc(100% - 2rem)); padding: 1.15rem; border: 1px solid var(--input-border);
    border-radius: .8rem; background: var(--surface); color: var(--text);
  }
  #chats-confirm-dialog::backdrop { background: rgb(0 0 0 / 55%); }
`;

const CHATS_CLIENT = String.raw`(() => {
  const csrfToken = document.querySelector('meta[name="pkh-admin-csrf"]')?.content || '';
  const initialParams = new URLSearchParams(location.search);
  const root = document.getElementById('chats-app');
  if (!root) return;

  const listEl = document.getElementById('chats-list');
  const totalCountEl = document.getElementById('chats-kpi-total');
  const unreadCountEl = document.getElementById('chats-kpi-unread');
  const pinnedCountEl = document.getElementById('chats-kpi-pinned');
  const cacheStatsEl = document.getElementById('chats-kpi-cache');
  const searchInput = document.getElementById('chats-search-input');
  const reloadBtn = document.getElementById('chats-reload-btn');
  const statusBar = document.getElementById('chats-status-bar');

  const emptyPlaceholder = document.getElementById('chat-empty-placeholder');
  const activeView = document.getElementById('chat-active-view');
  const activeHead = document.getElementById('chat-active-head');
  const activeAvatar = document.getElementById('chat-active-avatar');
  const activeUser = document.getElementById('chat-active-user');
  const activeSub = document.getElementById('chat-active-sub');
  const pinBtn = document.getElementById('chat-pin-btn');
  const pinAutoBtn = document.getElementById('chat-pin-auto-btn');
  const readBtn = document.getElementById('chat-read-btn');
  const playerokLink = document.getElementById('chat-playerok-link');
  const activeBadges = document.getElementById('chat-active-badges');
  const pluginActionsEl = document.getElementById('chat-plugin-actions');
  const dealsSummary = document.getElementById('chat-deals-summary');
  const extraInfoEl = document.getElementById('chat-extra-info');
  const pluginNotesEl = document.getElementById('chat-plugin-notes');
  const noteInput = document.getElementById('chat-note-input');
  const tagsInput = document.getElementById('chat-tags-input');
  const metaForm = document.getElementById('chat-meta-form');
  const messagesList = document.getElementById('chat-messages-list');
  const scrollBottomBtn = document.getElementById('chat-scroll-bottom');
  const colorPopover = document.getElementById('chat-color-popover');
  const helpersBar = document.getElementById('chat-helpers-bar');
  const sendForm = document.getElementById('chat-send-form');
  const sendText = document.getElementById('chat-send-text');
  const useWatermark = document.getElementById('chat-use-watermark');
  const wmGlobalBtn = document.getElementById('chats-wm-btn');
  const keepUnreadBtn = document.getElementById('chats-keep-unread-btn');
  const notifyBtn = document.getElementById('chats-notify-btn');
  const readonlyBanner = document.getElementById('chat-readonly-banner');
  const fileInput = document.getElementById('chat-send-files');
  const attachBtn = document.getElementById('chat-attach-btn');
  const pendingImagesEl = document.getElementById('chat-pending-images');
  const imgDialog = document.getElementById('chats-img-dialog');
  const imgFull = document.getElementById('chats-img-full');
  const imgOrigLink = document.getElementById('chats-img-orig');

  const chatItemTpl = document.getElementById('chat-item-template');
  const chatMsgTpl = document.getElementById('chat-msg-template');
  const dialog = document.getElementById('chats-confirm-dialog');
  const confirmText = document.getElementById('chats-confirm-text');

  const ALLOWED_FILTERS = new Set(['all', 'pm', 'needs_reply', 'pinned', 'unread', 'problems', 'support']);
  const requestedFilter = initialParams.get('filter') || 'all';
  let activeChatId = initialParams.get('chatId') || '';
  let activeChatObj = null;
  let activeFilter = ALLOWED_FILTERS.has(requestedFilter) ? requestedFilter : 'all';
  let nextChatsCursor = null;
  let nextMessagesCursor = null;
  let searchTimer = null;
  let sseRefreshTimer = null;
  let pendingConfirm = null;
  const drafts = new Map();
  let pendingImages = [];

  const NOTIFY_STORAGE_KEY = 'pkh-chats-notify';
  function getNotifyEnabled() {
    try { return localStorage.getItem(NOTIFY_STORAGE_KEY) === '1'; } catch { return false; }
  }
  function syncNotifyButton() {
    if (!notifyBtn) return;
    const supported = typeof Notification !== 'undefined';
    const on = supported && getNotifyEnabled() && Notification.permission === 'granted';
    notifyBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    notifyBtn.textContent = on ? '🔔 Увед.: Вкл' : '🔕 Увед.: Выкл';
  }
  syncNotifyButton();

  function syncUnreadIndicators(unread) {
    const n = Number(unread) || 0;
    if (unreadCountEl) unreadCountEl.textContent = String(n);
    document.title = (n > 0 ? '(' + n + ') ' : '') + 'Чаты PlayerOK · PlayerOK Harness';
    const navBadge = document.querySelector('[data-nav-chats-unread]');
    if (navBadge) {
      navBadge.textContent = String(n);
      navBadge.hidden = n <= 0;
    }
  }

  for (const btn of root.querySelectorAll('button[data-chat-filter]')) {
    btn.setAttribute('aria-pressed', btn.dataset.chatFilter === activeFilter ? 'true' : 'false');
  }

  function setStatus(message, isError = false) {
    if (!statusBar) return;
    statusBar.dataset.tone = isError ? 'error' : 'ok';
    statusBar.textContent = message || '';
  }

  function formatRuTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  function fallbackGlyph(username, kind) {
    if (kind === 'notifications') return '📢';
    if (kind === 'support') return '🛡️';
    return (username || '?').slice(0, 1).toUpperCase();
  }

  function renderAvatarInto(container, avatarUrl, username, kind = 'pm') {
    const glyphEl = container.querySelector('[data-avatar-glyph]');
    const imgEl = container.querySelector('[data-avatar-img]');
    if (glyphEl) glyphEl.textContent = fallbackGlyph(username, kind);
    if (!imgEl) return;
    if (avatarUrl && /^https?:\/\//i.test(avatarUrl)) {
      imgEl.src = avatarUrl;
      imgEl.alt = username || '';
      imgEl.hidden = false;
      if (glyphEl) glyphEl.hidden = true;
      imgEl.onerror = () => {
        imgEl.hidden = true;
        if (glyphEl) glyphEl.hidden = false;
      };
    } else {
      imgEl.removeAttribute('src');
      imgEl.hidden = true;
      if (glyphEl) glyphEl.hidden = false;
    }
  }

  function makeBadge(label, tone = 'neutral') {
    const span = document.createElement('span');
    span.className = 'chats-badge';
    span.dataset.tone = tone;
    span.textContent = label;
    return span;
  }

  function appendLinkedText(target, text) {
    const str = String(text || '');
    const re = /https?:\/\/[^\s<>"'\x60]+/gi;
    let lastIdx = 0;
    let match;
    while ((match = re.exec(str)) !== null) {
      if (match.index > lastIdx) {
        target.append(document.createTextNode(str.slice(lastIdx, match.index)));
      }
      const rawUrl = match[0].replace(/[.,!?;:)]+$/, '');
      const trail = match[0].slice(rawUrl.length);
      const a = document.createElement('a');
      a.href = rawUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = rawUrl;
      target.append(a);
      if (trail) target.append(document.createTextNode(trail));
      lastIdx = match.index + match[0].length;
    }
    if (lastIdx < str.length) {
      target.append(document.createTextNode(str.slice(lastIdx)));
    }
  }

  function renderPendingImages() {
    if (!pendingImagesEl) return;
    if (pendingImages.length === 0) {
      pendingImagesEl.hidden = true;
      pendingImagesEl.replaceChildren();
      return;
    }
    const frag = document.createDocumentFragment();
    pendingImages.forEach((img, idx) => {
      const box = document.createElement('div');
      box.className = 'chat-pending-item';
      const pic = document.createElement('img');
      pic.src = img.dataUrl;
      pic.alt = img.filename;
      const rem = document.createElement('button');
      rem.type = 'button';
      rem.className = 'chat-pending-remove';
      rem.dataset.removePendingIdx = String(idx);
      rem.title = 'Удалить вложение';
      rem.textContent = '×';
      box.append(pic, rem);
      frag.append(box);
    });
    pendingImagesEl.replaceChildren(frag);
    pendingImagesEl.hidden = false;
  }

  function enqueueImageFiles(files) {
    for (const file of files) {
      if (!file || !file.type || !file.type.startsWith('image/')) continue;
      if (pendingImages.length >= 4) {
        setStatus('Максимум 4 изображения на сообщение.', true);
        break;
      }
      if (file.size > 5 * 1024 * 1024) {
        setStatus('Файл «' + (file.name || 'image') + '» превышает 5 МБ.', true);
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!dataUrl || pendingImages.length >= 4) return;
        const comma = dataUrl.indexOf(',');
        const base64 = comma !== -1 ? dataUrl.slice(comma + 1) : dataUrl;
        pendingImages.push({
          filename: file.name || 'screenshot.png',
          contentType: file.type || 'image/png',
          base64,
          dataUrl,
        });
        renderPendingImages();
      };
      reader.readAsDataURL(file);
    }
  }

  function substituteVars(template) {
    const uname = activeChatObj?.username || 'Покупатель';
    const dealId = activeChatObj?.latestDeal?.id || '';
    const itemName = activeChatObj?.latestDeal?.itemName || '';
    return String(template || '')
      .replace(/\{user\.username\}/g, uname)
      .replace(/\{deal\.id\}/g, dealId)
      .replace(/\{item\.name\}/g, itemName);
  }

  async function postJson(path, payload) {
    const resp = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-PKH-CSRF': csrfToken },
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || data?.ok !== true) {
      throw new Error(data?.error || ('HTTP ' + resp.status));
    }
    return data;
  }

  function renderChatRows(payload) {
    if (!listEl || !chatItemTpl) return;
    if (cacheStatsEl && payload.cacheStats) {
      cacheStatsEl.textContent = String(payload.cacheStats.hits) + ' хитов / ' + String(payload.cacheStats.networkCalls) + ' API';
    }
    if (!payload.connected) {
      const box = document.createElement('div');
      box.className = 'chats-empty';
      const st = document.createElement('strong');
      st.textContent = 'Аккаунт PlayerOK не подключён';
      const desc = document.createElement('span');
      desc.textContent = payload.error || 'Укажите cookies аккаунта в разделе «Управление → Настройки».';
      box.append(st, desc);
      listEl.replaceChildren(box);
      return;
    }

    const items = Array.isArray(payload.chats) ? payload.chats : [];
    if (totalCountEl) totalCountEl.textContent = String(payload.total ?? items.length);
    syncUnreadIndicators(payload.unreadChats ?? 0);
    if (pinnedCountEl) pinnedCountEl.textContent = String(payload.pinnedChats ?? 0);
    nextChatsCursor = payload.hasMoreChats ? payload.nextCursor || null : null;

    if (items.length === 0) {
      const box = document.createElement('div');
      box.className = 'chats-empty';
      box.textContent = 'Чаты по заданному фильтру не найдены.';
      listEl.replaceChildren(box);
      return;
    }

    const frag = document.createDocumentFragment();
    for (const c of items) {
      const btn = chatItemTpl.content.firstElementChild.cloneNode(true);
      btn.dataset.chatId = c.id;
      if (c.color) btn.dataset.chatColor = c.color;
      else delete btn.dataset.chatColor;
      if (c.id === activeChatId) btn.setAttribute('aria-current', 'true');

      const avatarWrap = btn.querySelector('[data-c-avatar]');
      renderAvatarInto(avatarWrap, c.avatarUrl, c.username, c.chatKind);
      avatarWrap.querySelector('[data-c-online]').hidden = !c.isOnline;

      btn.querySelector('[data-c-pin]').hidden = !c.pinned;
      btn.querySelector('[data-c-name]').textContent = c.username || 'Собеседник';
      const unreadEl = btn.querySelector('[data-c-unread]');
      if (c.unreadCount > 0) {
        unreadEl.hidden = false;
        unreadEl.textContent = String(c.unreadCount);
      } else {
        unreadEl.hidden = true;
      }
      btn.querySelector('[data-c-time]').textContent = formatRuTime(c.lastMessageAt);
      const prefix = c.lastMessageIsMine ? 'Вы: ' : (c.senderHint && c.chatKind === 'notifications' ? c.senderHint + ': ' : '');
      btn.querySelector('[data-c-preview]').textContent = prefix + (c.lastMessageText || '');

      const badgesEl = btn.querySelector('[data-c-badges]');
      if (c.latestDeal) {
        badgesEl.append(makeBadge(c.latestDeal.statusLabel + ' · ' + c.latestDeal.price + ' ₽', c.latestDeal.hasProblem ? 'danger' : 'info'));
      }
      for (const b of c.badges || []) badgesEl.append(makeBadge(b.label, b.tone || 'neutral'));
      for (const t of c.tags || []) badgesEl.append(makeBadge('#' + t, 'neutral'));
      frag.append(btn);
    }
    if (nextChatsCursor) {
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'chats-load-more';
      moreBtn.dataset.loadMoreChats = nextChatsCursor;
      moreBtn.textContent = '⬇️ Загрузить ещё чаты';
      frag.append(moreBtn);
    }
    listEl.replaceChildren(frag);
  }

  let bottomSentinel = null;
  if (messagesList && !CSS.supports('container-type', 'scroll-state') && 'IntersectionObserver' in window) {
    bottomSentinel = document.createElement('div');
    bottomSentinel.className = 'chat-scroll-sentinel';
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        messagesList.classList.toggle('has-more-bottom', !e.isIntersecting);
      }
    }, { root: messagesList });
    messagesList.append(bottomSentinel);
    io.observe(bottomSentinel);
  }

  scrollBottomBtn?.addEventListener('click', () => {
    if (!messagesList) return;
    messagesList.scrollTo({ top: messagesList.scrollHeight, behavior: 'smooth' });
  });

  function renderChatDetail(detail, preserveScroll = false) {
    if (!detail || !detail.chat || !activeView || !emptyPlaceholder) return;
    const prevScrollHeight = messagesList ? messagesList.scrollHeight : 0;
    const prevScrollTop = messagesList ? messagesList.scrollTop : 0;
    const c = detail.chat;
    if (activeChatId && activeChatId !== c.id && sendText) {
      if (sendText.value.trim()) drafts.set(activeChatId, sendText.value);
      else drafts.delete(activeChatId);
    }
    activeChatId = c.id;
    activeChatObj = c;
    nextMessagesCursor = detail.hasMoreMessages ? detail.nextMessagesCursor || null : null;
    emptyPlaceholder.hidden = true;
    activeView.hidden = false;

    if (c.color) activeHead.dataset.chatColor = c.color;
    else delete activeHead.dataset.chatColor;

    renderAvatarInto(activeAvatar, c.avatarUrl, c.username, c.chatKind);
    activeUser.textContent = c.username || 'Собеседник';
    activeSub.textContent = c.senderHint
      ? c.senderHint
      : c.unreadCount > 0
        ? 'Непрочитанных: ' + c.unreadCount
        : (c.pinReason || (c.isOnline ? 'В сети' : 'Диалог открыт'));
    pinBtn.textContent = c.pinned ? '📌 Открепить' : '📌 Закрепить';
    playerokLink.href = 'https://playerok.com/chats/' + encodeURIComponent(c.id);

    for (const dot of root.querySelectorAll('[data-chat-color-pick]')) {
      dot.setAttribute('aria-pressed', dot.dataset.chatColorPick === (c.color || '') ? 'true' : 'false');
    }

    const headerBadges = (c.badges || []).map((b) => makeBadge(b.label, b.tone || 'neutral'));
    for (const t of c.tags || []) headerBadges.push(makeBadge('#' + t, 'neutral'));
    activeBadges.replaceChildren(...headerBadges);

    const actionBtns = (detail.actions || []).map((act) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chats-btn' + (act.tone === 'danger' ? ' chats-btn-danger' : act.tone === 'primary' ? ' chats-btn-primary' : '');
      btn.dataset.chatPluginAction = act.key;
      if (act.confirm) btn.dataset.confirm = act.confirm;
      btn.textContent = act.label;
      return btn;
    });
    pluginActionsEl.replaceChildren(...actionBtns);

    const dealItems = (detail.deals || []).slice(0, 4).map((d) => {
      const wrap = document.createElement('span');
      wrap.className = 'chat-deal-item';
      wrap.dataset.tone = d.hasProblem ? 'danger' : d.status === 'PAID' ? 'ok' : 'neutral';
      const label = document.createElement('span');
      label.textContent = d.itemName + ' · ' + d.price + ' ₽ · ' + d.statusLabel;
      wrap.append(label);
      if (d.status === 'PAID' || d.status === 'PROBLEM') {
        const confirmBtn = document.createElement('button');
        confirmBtn.type = 'button';
        confirmBtn.className = 'chat-deal-btn';
        confirmBtn.dataset.dealId = d.id;
        confirmBtn.dataset.dealAction = 'confirm';
        confirmBtn.dataset.confirm = 'Отметить сделку «' + d.itemName + '» как отправленную (SENT)?';
        confirmBtn.textContent = '✅ Отправлен';

        const refundBtn = document.createElement('button');
        refundBtn.type = 'button';
        refundBtn.className = 'chat-deal-btn';
        refundBtn.dataset.dealId = d.id;
        refundBtn.dataset.dealAction = 'refund';
        refundBtn.dataset.confirm = 'Оформить возврат покупателю по сделке «' + d.itemName + '» (' + d.price + ' ₽)?';
        refundBtn.textContent = '📦 Возврат';

        wrap.append(confirmBtn, refundBtn);
      }
      return wrap;
    });
    dealsSummary.replaceChildren(...dealItems);
    dealsSummary.hidden = dealItems.length === 0;

    const extraChips = (c.extraInfo || []).map((info) => makeBadge(info.label + ': ' + info.value, 'info'));
    extraInfoEl.replaceChildren(...extraChips);
    extraInfoEl.hidden = extraChips.length === 0;

    const pNotes = (c.pluginNotes || []).map((n) => n.text).join(' • ');
    pluginNotesEl.textContent = pNotes || '';
    pluginNotesEl.hidden = !pNotes;
    noteInput.value = c.manualNote || '';
    tagsInput.value = (c.tags || []).join(', ');

    const msgNodes = [];
    for (const m of detail.messages || []) {
      const row = chatMsgTpl.content.firstElementChild.cloneNode(true);
      row.dataset.mine = m.isMine ? 'true' : 'false';
      row.dataset.system = m.isSystem ? 'true' : 'false';
      const msgAvatarWrap = row.querySelector('[data-m-avatar]');
      if (m.isMine || m.isSystem) {
        msgAvatarWrap.hidden = true;
      } else {
        msgAvatarWrap.hidden = false;
        const msgAvatar = m.senderAvatarUrl || (c.chatKind === 'pm' ? c.avatarUrl : null);
        renderAvatarInto(msgAvatarWrap, msgAvatar, m.senderName, c.chatKind);
      }
      row.querySelector('[data-m-sender]').textContent = m.isMine ? 'Вы (' + m.senderName + ')' : m.senderName;
      row.querySelector('[data-m-time]').textContent = formatRuTime(m.createdAt);
      const textEl = row.querySelector('[data-m-text]');
      textEl.replaceChildren();
      appendLinkedText(textEl, m.text || (m.images?.length ? '' : ''));
      textEl.hidden = !m.text;
      const imgsEl = row.querySelector('[data-m-images]');
      if (m.images && m.images.length > 0) {
        imgsEl.hidden = false;
        for (const img of m.images) {
          const a = document.createElement('a');
          a.className = 'chat-msg-img-wrap';
          a.href = img.url;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.dataset.imgPreview = img.url;
          a.title = img.filename || 'Открыть изображение';
          const thumb = document.createElement('img');
          thumb.className = 'chat-msg-thumb';
          thumb.src = img.url;
          thumb.alt = img.filename || 'Вложение';
          thumb.loading = 'lazy';
          thumb.decoding = 'async';
          thumb.setAttribute('referrerpolicy', 'no-referrer');
          a.append(thumb);
          imgsEl.append(a);
        }
      }
      const dealEl = row.querySelector('[data-m-deal]');
      if (m.deal) {
        dealEl.hidden = false;
        dealEl.append(makeBadge('Сделка: ' + m.deal.itemName + ' · ' + m.deal.price + ' ₽ (' + m.deal.statusLabel + ')', m.deal.hasProblem ? 'danger' : 'info'));
      }
      msgNodes.push(row);
    }

    if (msgNodes.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'chats-empty';
      empty.textContent = 'В этом чате пока нет сообщений.';
      messagesList.replaceChildren(empty);
    } else {
      const children = [];
      if (nextMessagesCursor) {
        const olderBtn = document.createElement('button');
        olderBtn.type = 'button';
        olderBtn.className = 'chats-load-more';
        olderBtn.dataset.loadMoreMessages = nextMessagesCursor;
        olderBtn.textContent = '⬆️ Загрузить старые сообщения';
        children.push(olderBtn);
      }
      children.push(...msgNodes);
      if (bottomSentinel) children.push(bottomSentinel);
      if (scrollBottomBtn) children.push(scrollBottomBtn);
      messagesList.replaceChildren(...children);
      if (preserveScroll) {
        const diff = messagesList.scrollHeight - prevScrollHeight;
        messagesList.scrollTop = Math.max(0, prevScrollTop + diff);
      } else if (!CSS.supports('scroll-initial-target', 'nearest')) {
        messagesList.scrollTop = messagesList.scrollHeight;
      }
    }

    const helperBtns = (detail.helperTexts || []).map((h) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'chat-helper-chip';
      btn.dataset.helperText = h.text;
      if (h.autoSend) btn.dataset.autoSend = '1';
      if (h.category && h.category !== 'Базовые') btn.dataset.scoped = 'true';
      btn.title = (h.category ? h.category + ': ' : '') + h.text + ' (клик — вставить, Ctrl+клик — отправить)';
      btn.textContent = h.label;
      return btn;
    });
    helpersBar.replaceChildren(...helperBtns);

    for (const row of listEl.querySelectorAll('[data-chat-row]')) {
      row.setAttribute('aria-current', row.dataset.chatId === activeChatId ? 'true' : 'false');
    }

    const canSend = c.canSend !== false && c.chatKind !== 'notifications';
    if (sendForm) sendForm.hidden = !canSend;
    if (helpersBar) helpersBar.hidden = !canSend;
    if (readonlyBanner) readonlyBanner.hidden = canSend;
    if (readBtn) readBtn.hidden = c.unreadCount <= 0;
    if (sendText) {
      if (!preserveScroll) {
        sendText.value = drafts.get(c.id) || '';
      }
      sendText.placeholder =
        c.chatKind === 'support'
          ? 'Напишите сообщение в поддержку/модерацию... (Enter — отправить, Shift+Enter — перенос, Ctrl+V — фото)'
          : 'Напишите сообщение покупателю... (Enter — отправить, Shift+Enter — перенос, Ctrl+V — фото)';
    }
  }

  async function refreshChats(autoSelectFirst = false, forceRefresh = false, cursor = '') {
    const qs = new URLSearchParams();
    const q = (searchInput?.value || '').trim();
    if (q) qs.set('q', q);
    if (activeFilter && activeFilter !== 'all') qs.set('filter', activeFilter);
    if (forceRefresh) qs.set('refresh', '1');
    if (cursor) qs.set('cursor', cursor);
    try {
      const resp = await fetch('/api/admin/chats?' + qs.toString());
      const data = await resp.json();
      if (!data.ok && data.error) {
        setStatus(data.error, true);
      }
      renderChatRows(data);
      const list = Array.isArray(data.chats) ? data.chats : [];
      if (activeChatId && list.some((c) => c.id === activeChatId)) {
        if (autoSelectFirst) await loadChatDetail(activeChatId, forceRefresh);
      } else if (autoSelectFirst && list.length > 0) {
        await loadChatDetail(list[0].id, forceRefresh);
      }
    } catch {
      setStatus('Не удалось загрузить список чатов.', true);
    }
  }

  async function loadChatDetail(chatId, forceRefresh = false, markRead = false, cursor = '') {
    if (!chatId) return;
    try {
      const qs = new URLSearchParams({ chatId });
      if (forceRefresh) qs.set('refresh', '1');
      if (markRead) qs.set('markRead', '1');
      if (cursor) qs.set('cursor', cursor);
      const resp = await fetch('/api/admin/chats/messages?' + qs.toString());
      const detail = await resp.json();
      if (!detail.ok) {
        setStatus(detail.error || 'Не удалось загрузить сообщения чата.', true);
        return;
      }
      setStatus('');
      renderChatDetail(detail, Boolean(cursor));
      if (markRead) {
        await refreshChats(false, false);
      }
    } catch {
      setStatus('Ошибка сети при загрузке сообщений чата.', true);
    }
  }

  async function updateChatMeta(patch, statusMsg) {
    if (!activeChatId) return;
    try {
      await postJson('/api/admin/chats/meta', { chatId: activeChatId, ...patch });
      if (statusMsg) setStatus(statusMsg);
      await Promise.all([refreshChats(false, false), loadChatDetail(activeChatId, false)]);
    } catch (err) {
      setStatus(err.message || 'Не удалось сохранить изменения.', true);
    }
  }

  dialog?.addEventListener('close', () => {
    const fn = dialog.returnValue === 'confirm' ? pendingConfirm : null;
    pendingConfirm = null;
    if (fn) void fn();
  });

  reloadBtn?.addEventListener('click', () => {
    void refreshChats(false, true);
    if (activeChatId) void loadChatDetail(activeChatId, true);
  });
  searchInput?.addEventListener('input', () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void refreshChats(false, false), 150);
  });

  root.addEventListener('click', (ev) => {
    const loadMoreChatsBtn = ev.target.closest('button[data-load-more-chats]');
    if (loadMoreChatsBtn && loadMoreChatsBtn.dataset.loadMoreChats) {
      loadMoreChatsBtn.disabled = true;
      void refreshChats(false, false, loadMoreChatsBtn.dataset.loadMoreChats);
      return;
    }

    const loadMoreMsgsBtn = ev.target.closest('button[data-load-more-messages]');
    if (loadMoreMsgsBtn && loadMoreMsgsBtn.dataset.loadMoreMessages && activeChatId) {
      loadMoreMsgsBtn.disabled = true;
      void loadChatDetail(activeChatId, false, false, loadMoreMsgsBtn.dataset.loadMoreMessages);
      return;
    }

    const removePendingBtn = ev.target.closest('button[data-remove-pending-idx]');
    if (removePendingBtn) {
      const idx = Number(removePendingBtn.dataset.removePendingIdx);
      if (Number.isInteger(idx) && idx >= 0 && idx < pendingImages.length) {
        pendingImages.splice(idx, 1);
        renderPendingImages();
      }
      return;
    }

    const imgWrap = ev.target.closest('a[data-img-preview]');
    if (imgWrap && imgDialog && imgFull && imgOrigLink) {
      ev.preventDefault();
      const src = imgWrap.dataset.imgPreview || imgWrap.href;
      imgFull.src = src;
      imgOrigLink.href = src;
      imgDialog.showModal();
      return;
    }

    const dealBtn = ev.target.closest('button[data-deal-action]');
    if (dealBtn && dealBtn.dataset.dealId && dialog && confirmText) {
      const runDealAction = async () => {
        try {
          await postJson('/api/admin/chats/deal-action', {
            dealId: dealBtn.dataset.dealId,
            action: dealBtn.dataset.dealAction,
            chatId: activeChatId,
          });
          setStatus(
            dealBtn.dataset.dealAction === 'confirm'
              ? 'Сделка отмечена как отправленная.'
              : 'Оформлен возврат по сделке.',
          );
          await Promise.all([refreshChats(false, true), loadChatDetail(activeChatId, true)]);
        } catch (err) {
          setStatus(err.message || 'Не удалось выполнить действие со сделкой.', true);
        }
      };
      confirmText.textContent = dealBtn.dataset.confirm || 'Подтвердите действие по сделке';
      dialog.returnValue = '';
      pendingConfirm = runDealAction;
      dialog.showModal();
      return;
    }

    const filterBtn = ev.target.closest('button[data-chat-filter]');
    if (filterBtn) {
      activeFilter = filterBtn.dataset.chatFilter || 'all';
      for (const b of root.querySelectorAll('button[data-chat-filter]')) {
        b.setAttribute('aria-pressed', b === filterBtn ? 'true' : 'false');
      }
      void refreshChats(false, false);
      return;
    }

    const row = ev.target.closest('button[data-chat-row]');
    if (row && row.dataset.chatId) {
      const unreadBadge = row.querySelector('[data-c-unread]');
      const hasUnread = unreadBadge && !unreadBadge.hidden;
      if (unreadBadge) unreadBadge.hidden = true;
      void loadChatDetail(row.dataset.chatId, false, Boolean(hasUnread));
      return;
    }

    const colorBtn = ev.target.closest('button[data-chat-color-pick]');
    if (colorBtn && colorBtn.dataset.chatColorPick) {
      try { colorPopover?.hidePopover?.(); } catch {}
      void updateChatMeta({ color: colorBtn.dataset.chatColorPick }, 'Цвет чата обновлён.');
      return;
    }

    const helperBtn = ev.target.closest('button[data-helper-text]');
    if (helperBtn && sendText) {
      sendText.value = substituteVars(helperBtn.dataset.helperText || '');
      sendText.focus();
      if (helperBtn.dataset.autoSend === '1' || ev.ctrlKey || ev.metaKey) {
        sendForm?.requestSubmit();
      }
      return;
    }

    const pluginBtn = ev.target.closest('button[data-chat-plugin-action]');
    if (pluginBtn && activeChatId) {
      const runPluginAction = async () => {
        try {
          const res = await postJson('/api/admin/chats/action', {
            chatId: activeChatId,
            actionKey: pluginBtn.dataset.chatPluginAction,
          });
          if (typeof res.insertText === 'string' && sendText) {
            sendText.value = substituteVars(res.insertText);
            sendText.focus();
          }
          if (res.message) setStatus(res.message);
          if (res.refresh !== false) {
            await Promise.all([refreshChats(false, false), loadChatDetail(activeChatId, false)]);
          }
        } catch (err) {
          setStatus(err.message || 'Ошибка действия плагина.', true);
        }
      };

      if (pluginBtn.dataset.confirm && dialog && confirmText) {
        confirmText.textContent = pluginBtn.dataset.confirm;
        dialog.returnValue = '';
        pendingConfirm = runPluginAction;
        dialog.showModal();
      } else {
        void runPluginAction();
      }
    }
  });

  pinBtn?.addEventListener('click', () => {
    if (!activeChatObj) return;
    void updateChatMeta({ pinned: !activeChatObj.pinned }, activeChatObj.pinned ? 'Чат откреплён.' : 'Чат закреплён.');
  });
  pinAutoBtn?.addEventListener('click', () => {
    try { colorPopover?.hidePopover?.(); } catch {}
    void updateChatMeta({ pinned: null, color: 'auto' }, 'Включена авто-разметка плагинов.');
  });
  document.getElementById('chat-color-clear-btn')?.addEventListener('click', () => {
    try { colorPopover?.hidePopover?.(); } catch {}
    void updateChatMeta({ color: null }, 'Цвет чата сброшен.');
  });
  readBtn?.addEventListener('click', async () => {
    if (!activeChatId) return;
    try {
      const res = await postJson('/api/admin/chats/read', { chatId: activeChatId });
      setStatus(
        res.keepUnread
          ? 'Чат отмечен прочитанным в панели (на PlayerOK оставлен непрочитанным).'
          : 'Чат отмечен прочитанным.',
      );
      await Promise.all([refreshChats(false, false), loadChatDetail(activeChatId, false)]);
    } catch (err) {
      setStatus(err.message || 'Не удалось отметить прочитанным.', true);
    }
  });
  wmGlobalBtn?.addEventListener('click', async () => {
    const nextEnabled = wmGlobalBtn.getAttribute('aria-pressed') !== 'true';
    try {
      const res = await postJson('/api/admin/settings/watermark', { enabled: nextEnabled });
      const actual = Boolean(res.watermark?.enabled);
      wmGlobalBtn.setAttribute('aria-pressed', actual ? 'true' : 'false');
      wmGlobalBtn.textContent = actual ? '💧 Водяной знак: Вкл' : '💧 Водяной знак: Выкл';
      if (useWatermark) useWatermark.checked = actual;
      setStatus(actual ? 'Водяной знак включён.' : 'Водяной знак отключён.');
    } catch (err) {
      setStatus(err.message || 'Не удалось переключить водяной знак.', true);
    }
  });
  keepUnreadBtn?.addEventListener('click', async () => {
    try {
      const res = await postJson('/api/admin/settings/toggle', { key: 'keep_unread' });
      const actual = Boolean(res.value);
      keepUnreadBtn.setAttribute('aria-pressed', actual ? 'true' : 'false');
      keepUnreadBtn.textContent = actual ? '🙈 Непрочитанным на PlayerOK: Вкл' : '👁️ Сброс непрочитанных: Вкл';
      setStatus(
        actual
          ? 'Режим «Оставлять непрочитанным» включён: чаты читаются только в панели.'
          : 'Режим «Оставлять непрочитанным» выключен: чаты отмечаются прочитанными и на PlayerOK.',
      );
    } catch (err) {
      setStatus(err.message || 'Не удалось переключить режим.', true);
    }
  });
  metaForm?.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const tags = (tagsInput?.value || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    void updateChatMeta({ note: noteInput?.value || '', tags }, 'Заметка и теги сохранены.');
  });

  notifyBtn?.addEventListener('click', async () => {
    if (typeof Notification === 'undefined') {
      setStatus('Браузерные уведомления не поддерживаются.', true);
      return;
    }
    const currentlyOn = getNotifyEnabled() && Notification.permission === 'granted';
    if (currentlyOn) {
      try { localStorage.setItem(NOTIFY_STORAGE_KEY, '0'); } catch {}
      syncNotifyButton();
      setStatus('Уведомления в браузере выключены.');
      return;
    }
    const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    try { localStorage.setItem(NOTIFY_STORAGE_KEY, perm === 'granted' ? '1' : '0'); } catch {}
    syncNotifyButton();
    setStatus(
      perm === 'granted'
        ? 'Уведомления в браузере включены.'
        : 'Разрешение на уведомления отклонено браузером.',
      perm !== 'granted',
    );
  });

  attachBtn?.addEventListener('click', () => fileInput?.click());
  fileInput?.addEventListener('change', () => {
    if (fileInput.files && fileInput.files.length > 0) {
      enqueueImageFiles(Array.from(fileInput.files));
      fileInput.value = '';
    }
  });
  sendText?.addEventListener('paste', (ev) => {
    const items = ev.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) enqueueImageFiles(files);
  });

  sendText?.addEventListener('input', () => {
    if (!activeChatId) return;
    if (sendText.value.trim()) drafts.set(activeChatId, sendText.value);
    else drafts.delete(activeChatId);
  });

  sendText?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      sendForm?.requestSubmit();
    }
  });
  sendForm?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!activeChatId || !sendText) return;
    const text = sendText.value.trim();
    if (!text && pendingImages.length === 0) return;
    try {
      await postJson('/api/admin/chats/send', {
        chatId: activeChatId,
        text,
        images: pendingImages.map(({ filename, contentType, base64 }) => ({ filename, contentType, base64 })),
        excludeWatermark: !Boolean(useWatermark?.checked),
      });
      sendText.value = '';
      drafts.delete(activeChatId);
      pendingImages = [];
      renderPendingImages();
      setStatus('Сообщение отправлено.');
      await Promise.all([refreshChats(false, false), loadChatDetail(activeChatId, false)]);
    } catch (err) {
      setStatus(err.message || 'Не удалось отправить сообщение.', true);
    }
  });

  if (typeof EventSource !== 'undefined' && document.querySelector('meta[name="pkh-sse-epoch"]')) {
    const es = new EventSource('/events');
    es.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!msg || !msg.event) return;
      if (
        msg.event === 'playerok/new-message' &&
        document.hidden &&
        typeof Notification !== 'undefined' &&
        Notification.permission === 'granted' &&
        getNotifyEnabled()
      ) {
        try {
          new Notification(msg.data?.username ? 'Сообщение от ' + msg.data.username : 'Новое сообщение PlayerOK', {
            body: String(msg.data?.text || '').slice(0, 120) || 'Новое событие в чате',
          });
        } catch {}
      }
      if (
        msg.event === 'playerok/new-message' ||
        msg.event === 'playerok/new-deal' ||
        msg.event === 'playerok/deal-has-problem' ||
        msg.event === 'playerok/deal-status-changed'
      ) {
        if (sseRefreshTimer) clearTimeout(sseRefreshTimer);
        sseRefreshTimer = setTimeout(() => {
          void refreshChats(false, false);
          if (activeChatId && (!msg.data?.chatId || msg.data.chatId === activeChatId)) {
            void loadChatDetail(activeChatId, false);
          }
        }, 350);
      }
    });
  }

  void refreshChats(true, false);
})();`;

/** Renders the standalone PlayerOK Chats workspace at `/chats`. */
export function renderChatsPage(options: ChatsPageRenderOptions): string {
  const safeNonce = escapeHtml(options.nonce);
  const sseMeta = options.sseEpoch
    ? `\n<meta name="pkh-sse-epoch" content="${escapeHtml(options.sseEpoch)}">`
    : '';
  const unread = options.unreadCount ?? 0;
  const wmEnabled = options.watermarkEnabled !== false;
  const keepUnread = Boolean(options.keepUnread);
  const safeFilter = ['all', 'pm', 'needs_reply', 'pinned', 'unread', 'problems', 'support'].includes(
    options.initialFilter ?? '',
  )
    ? options.initialFilter!
    : 'all';

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="pkh-admin-csrf" content="${escapeHtml(options.csrfToken)}">${sseMeta}
<script nonce="${safeNonce}">${WEB_THEME_INIT}</script>
<title>Чаты PlayerOK · PlayerOK Harness</title>
<style>${WEB_UI_CSS}${CHATS_CSS}</style>
</head>
<body>
${renderWebHeader('operations')}
<div class="ops-shell">
${renderOperationsNav('chats', options.navItems, undefined, unread)}
<main id="main-content" class="ops-main" tabindex="-1">
  <div id="chats-app" class="chats-page">
    <header class="chats-hero">
      <div>
        <div class="chats-hero-title">
          <h1>Чаты PlayerOK</h1>
          <span class="chats-live-pill"><span class="chats-live-dot" aria-hidden="true"></span>Live SSE</span>
        </div>
        <p>Личные переписки, системные уведомления, поддержка, закрепление и вспомогательные тексты.</p>
      </div>
      <div class="chats-hero-meta">
        <span class="chats-kpi-pill">Всего: <strong id="chats-kpi-total">—</strong></span>
        <span class="chats-kpi-pill">Непрочитано: <strong id="chats-kpi-unread">${escapeHtml(unread)}</strong></span>
        <span class="chats-kpi-pill">Закреплено: <strong id="chats-kpi-pinned">—</strong></span>
        <span class="chats-kpi-pill" title="Экономия HTTP-запросов к PlayerOK за счёт кэша и SSE">⚡ Кэш: <strong id="chats-kpi-cache">0 / 0</strong></span>
        <button type="button" class="chats-btn chats-btn-toggle" id="chats-wm-btn" aria-pressed="${wmEnabled ? 'true' : 'false'}" title="Быстро включить/отключить водяной знак">${wmEnabled ? '💧 Водяной знак: Вкл' : '💧 Водяной знак: Выкл'}</button>
        <button type="button" class="chats-btn chats-btn-toggle" id="chats-keep-unread-btn" aria-pressed="${keepUnread ? 'true' : 'false'}" title="Оставлять сообщения непрочитанными на PlayerOK">${keepUnread ? '🙈 Непрочитанным на PlayerOK: Вкл' : '👁️ Сброс непрочитанных: Вкл'}</button>
        <button type="button" class="chats-btn chats-btn-toggle" id="chats-notify-btn" aria-pressed="false" title="Уведомления в браузере при новых сообщениях">🔕 Увед.: Выкл</button>
        <button type="button" class="chats-btn" id="chats-reload-btn">🔄 Обновить</button>
      </div>
    </header>

    <div class="chats-shell">
      <section class="chats-pane" aria-label="Список диалогов">
        <div class="chats-list-head">
          <div class="chats-search-wrap">
            <svg class="chats-search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/></svg>
            <input type="search" id="chats-search-input" class="chats-search" placeholder="Поиск по нику, тексту, тегам...">
          </div>
          <div class="chats-filters" role="group" aria-label="Фильтр чатов">
            <button type="button" class="chats-filter-btn" data-chat-filter="all" aria-pressed="${safeFilter === 'all' ? 'true' : 'false'}">Все</button>
            <button type="button" class="chats-filter-btn" data-chat-filter="pm" aria-pressed="${safeFilter === 'pm' ? 'true' : 'false'}">💬 Покупатели</button>
            <button type="button" class="chats-filter-btn" data-chat-filter="needs_reply" aria-pressed="${safeFilter === 'needs_reply' ? 'true' : 'false'}">⏳ Ждут ответа</button>
            <button type="button" class="chats-filter-btn" data-chat-filter="pinned" aria-pressed="${safeFilter === 'pinned' ? 'true' : 'false'}">📌 Закреплённые</button>
            <button type="button" class="chats-filter-btn" data-chat-filter="unread" aria-pressed="${safeFilter === 'unread' ? 'true' : 'false'}">🔔 Непрочитанные</button>
            <button type="button" class="chats-filter-btn" data-chat-filter="problems" aria-pressed="${safeFilter === 'problems' ? 'true' : 'false'}">⚠️ Проблемы</button>
            <button type="button" class="chats-filter-btn" data-chat-filter="support" aria-pressed="${safeFilter === 'support' ? 'true' : 'false'}">🛡️ Сервис</button>
          </div>
        </div>
        <div class="chats-list" id="chats-list">
          <div class="chats-empty"><strong>Синхронизация чатов...</strong><span>Загружаю диалоги с PlayerOK</span></div>
        </div>
      </section>

      <section class="chats-pane" aria-label="Активная переписка">
        <div class="chats-empty" id="chat-empty-placeholder">
          <strong>Выберите диалог слева</strong>
          <span>Здесь отобразится история сообщений, аватарки, статус сделок, заметки и быстрые подсказки для ответа.</span>
        </div>

        <div id="chat-active-view" hidden>
          <header class="chat-thread-head" id="chat-active-head">
            <div class="chat-thread-head-top">
              <div class="chat-head-ident">
                <span class="chats-avatar" id="chat-active-avatar">
                  <img class="chats-avatar-img" data-avatar-img width="42" height="42" decoding="async" referrerpolicy="no-referrer" alt="" hidden>
                  <span data-avatar-glyph aria-hidden="true">?</span>
                </span>
                <div>
                  <strong id="chat-active-user">—</strong>
                  <div class="chat-head-sub" id="chat-active-sub">Диалог открыт</div>
                </div>
              </div>
              <div class="chat-head-controls">
                <button type="button" class="chats-btn" id="chat-pin-btn">📌 Закрепить</button>
                <button type="button" class="chats-btn" popovertarget="chat-color-popover">
                  <span class="chat-color-swatch-pill" aria-hidden="true"></span>Цвет
                </button>
                <button type="button" class="chats-btn" id="chat-read-btn">✓ Прочитано</button>
                <a class="chats-btn" id="chat-playerok-link" href="https://playerok.com/chats" target="_blank" rel="noopener noreferrer">PlayerOK ↗</a>
              </div>
            </div>

            <div class="chat-head-controls">
              <div class="chats-badges" id="chat-active-badges"></div>
              <div class="chat-head-controls" id="chat-plugin-actions"></div>
            </div>

            <div id="chat-color-popover" popover="auto" aria-label="Цвет и режим чата">
              <strong style="font-size:.82rem;">Цвет подсветки чата</strong>
              <div class="chat-color-dots">
                ${ADMIN_CHAT_COLORS.map(
                  (c) =>
                    `<button type="button" class="chat-color-dot" data-chat-color-pick="${c.key}" data-color="${c.key}" title="${escapeHtml(c.label)}" aria-label="Цвет: ${escapeHtml(c.label)}" aria-pressed="false"></button>`,
                ).join('')}
              </div>
              <div style="display:flex;gap:.4rem;">
                <button type="button" class="chats-btn" style="flex:1;min-block-size:1.8rem;font-size:.76rem;" id="chat-color-clear-btn">Сбросить цвет</button>
                <button type="button" class="chats-btn" style="flex:1;min-block-size:1.8rem;font-size:.76rem;" id="chat-pin-auto-btn">🤖 Авто-режим плагина</button>
              </div>
            </div>
          </header>

          <div class="chat-context-bar" id="chat-context-bar">
            <div id="chat-deals-summary" class="chats-badges" hidden></div>
            <div id="chat-extra-info" class="chats-badges" hidden></div>
            <div id="chat-plugin-notes" style="color:var(--muted);" hidden></div>
            <details class="chat-notes-drawer">
              <summary>📝 Заметка и теги менеджера</summary>
              <form class="chat-note-row" id="chat-meta-form">
                <input type="text" class="chat-note-input" id="chat-note-input" placeholder="Заметка менеджера...">
                <input type="text" class="chat-note-input" id="chat-tags-input" placeholder="Теги (через запятую)..." style="max-inline-size:13rem;">
                <button type="submit" class="chats-btn" style="min-block-size:2rem;">Сохранить</button>
              </form>
            </details>
          </div>

          <div class="chat-messages" id="chat-messages-list">
            <button type="button" class="chat-scroll-bottom" id="chat-scroll-bottom">↓ Вниз</button>
          </div>

          <div class="chat-helpers" id="chat-helpers-bar" aria-label="Вспомогательные тексты"></div>

          <div class="chat-readonly-banner" id="chat-readonly-banner" hidden>📢 Этот канал предназначен только для входящих уведомлений и новостей PlayerOK — отправка сообщений сюда отключена.</div>

          <form class="chat-compose" id="chat-send-form">
            <div class="chat-pending-images" id="chat-pending-images" hidden></div>
            <div class="chat-compose-box">
              <textarea id="chat-send-text" rows="2" placeholder="Напишите сообщение покупателю... (Enter — отправить, Shift+Enter — перенос, Ctrl+V — фото)"></textarea>
            </div>
            <div class="chat-compose-foot">
              <div style="display:flex;flex-wrap:wrap;align-items:center;gap:.65rem;">
                <input type="file" id="chat-send-files" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>
                <button type="button" class="chats-btn" id="chat-attach-btn" title="Прикрепить изображение (или вставьте Ctrl+V)">📎 Фото</button>
                <label class="chat-check"><input type="checkbox" id="chat-use-watermark"${wmEnabled ? ' checked' : ''}> Добавлять водяной знак в это сообщение</label>
              </div>
              <button type="submit" class="chats-btn chats-btn-primary" id="chat-send-submit">Отправить ↵</button>
            </div>
          </form>
        </div>
      </section>
    </div>

    <div class="chats-status-bar" id="chats-status-bar" role="status" aria-live="polite"></div>
  </div>
</main>
</div>

<dialog id="chats-confirm-dialog" aria-labelledby="chats-confirm-title" aria-describedby="chats-confirm-text">
  <h2 id="chats-confirm-title" style="margin:0;font-size:1.1rem;">Подтвердите действие</h2>
  <p id="chats-confirm-text" style="color:var(--muted);"></p>
  <form method="dialog" style="display:flex;justify-content:flex-end;gap:.5rem;">
    <button type="submit" value="cancel" class="chats-btn" autofocus>Отмена</button>
    <button type="submit" value="confirm" class="chats-btn chats-btn-danger">Подтвердить</button>
  </form>
</dialog>

<dialog id="chats-img-dialog" aria-label="Просмотр изображения">
  <img id="chats-img-full" alt="Увеличенное вложение">
  <form method="dialog" style="display:flex;justify-content:space-between;align-items:center;gap:.75rem;margin-top:.75rem;">
    <a class="chats-btn" id="chats-img-orig" href="#" target="_blank" rel="noopener noreferrer">Открыть оригинал ↗</a>
    <button type="submit" value="close" class="chats-btn chats-btn-primary" autofocus>Закрыть</button>
  </form>
</dialog>

<template id="chat-item-template">
  <button type="button" class="chats-row" data-chat-row>
    <span class="chats-avatar" data-c-avatar>
      <img class="chats-avatar-img" data-avatar-img width="42" height="42" loading="lazy" decoding="async" referrerpolicy="no-referrer" alt="" hidden>
      <span data-avatar-glyph aria-hidden="true">?</span>
      <span class="chats-online-dot" data-c-online hidden></span>
    </span>
    <span class="chats-row-body">
      <span class="chats-row-top">
        <span class="chats-user"><span data-c-pin hidden>📌 </span><span data-c-name></span></span>
        <span class="chats-row-top">
          <span class="chats-unread-dot" data-c-unread hidden></span>
          <span class="chats-time" data-c-time></span>
        </span>
      </span>
      <span class="chats-preview" data-c-preview></span>
      <span class="chats-badges" data-c-badges></span>
    </span>
  </button>
</template>

<template id="chat-msg-template">
  <div class="chat-msg-row">
    <span class="chats-avatar chats-avatar-sm" data-m-avatar>
      <img class="chats-avatar-img" data-avatar-img width="32" height="32" loading="lazy" decoding="async" referrerpolicy="no-referrer" alt="" hidden>
      <span data-avatar-glyph aria-hidden="true">?</span>
    </span>
    <article class="chat-msg" data-m-bubble>
      <div class="chat-msg-meta"><strong data-m-sender></strong><time data-m-time></time></div>
      <p class="chat-msg-text" data-m-text></p>
      <div class="chat-msg-images" data-m-images hidden></div>
      <div class="chats-badges" data-m-deal hidden></div>
    </article>
  </div>
</template>

<script nonce="${safeNonce}">${CHATS_CLIENT}</script>
</body>
</html>`;
}
