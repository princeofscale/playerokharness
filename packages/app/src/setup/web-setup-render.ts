import { VERSION, type BotConfig } from '@pkh/core';
import { SetupPresetCatalog, type ControlMode } from './presets.js';

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface WebSetupRenderInput {
  config: BotConfig;
  activeProfile: string;
  profiles: string[];
  csrfToken: string;
  nonce: string;
}

function inferControlMode(cfg: BotConfig): ControlMode {
  if (cfg.web.enabled && cfg.telegram.enabled) return 'both';
  if (cfg.web.enabled && !cfg.telegram.enabled) return 'web';
  if (!cfg.web.enabled && cfg.telegram.enabled) return 'telegram';
  return 'web';
}

/**
 * Renders the modern multi-step Setup Studio powered by Motion (`motion.dev`)
 * served locally at `/assets/motion.js`.
 *
 * Standards applied (`modern-web-guidance`):
 * - `dark-mode` + `dark-mode-toggle`: `<meta name="color-scheme" content="light dark">` mapped back to
 *   `:root` via `:has()`, inline FOUC-prevention script, `light-dark()` + `prefers-color-scheme` fallback.
 * - `accordion`: native `<details>`/`<summary>` tutorial with animated `::before` mask chevron and
 *   `::details-content` `interpolate-size: allow-keywords` + `transition-behavior: allow-discrete`.
 * - `validate-input-after-interaction` + `accessible-error-announcement`: `:user-invalid` + `WeakMap`
 *   fallback, `aria-invalid` / `aria-describedby` sync and single polite live announcer.
 * - `brand-consistent-forms`: high-contrast `accent-color` + `@supports not` fallback.
 * - `motion`: compositor-only `opacity`/`transform` animations with `motion.dev` spring physics,
 *   respecting `prefers-reduced-motion`.
 */
export function renderWebSetupStudio(input: WebSetupRenderInput): string {
  const { config: cfg, activeProfile, profiles, csrfToken, nonce } = input;
  const initialControlMode = inferControlMode(cfg);
  const profileHint =
    profiles.length > 0
      ? `Существующие профили: ${profiles.join(', ')}`
      : 'default (основной) или, например, prod / dev';

  const presetCards = SetupPresetCatalog.PRESETS.map(
    (p, idx) => `
      <label class="choice-card" data-preset-card="${escapeHtml(p.id)}">
        <input type="radio" name="preset" value="${escapeHtml(p.id)}" ${idx === 0 ? 'checked' : ''}>
        <span class="choice-body">
          <span class="choice-title">${escapeHtml(p.label.replace(/^[^\p{L}\p{N}]+/u, ''))}</span>
          <span class="choice-desc">${escapeHtml(p.description)}</span>
        </span>
      </label>`,
  ).join('\n');

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<script nonce="${escapeHtml(nonce)}">
try{var s=localStorage.getItem("pkh-color-scheme");if(s==="light"||s==="dark")document.querySelector('meta[name="color-scheme"]').content=s;}catch{}
</script>
<title>Настройка · PlayerOK Harness v${escapeHtml(VERSION)}</title>
<style>
  :root {
    --bg-l: #f6f7fb;
    --bg-d: #090b10;
    --surface-l: rgba(255, 255, 255, 0.88);
    --surface-d: rgba(17, 20, 29, 0.82);
    --surface-solid-l: #ffffff;
    --surface-solid-d: #111520;
    --surface-2-l: #f0f2f8;
    --surface-2-d: #171c2b;
    --border-l: rgba(15, 23, 42, 0.11);
    --border-d: rgba(255, 255, 255, 0.09);
    --border-strong-l: rgba(15, 23, 42, 0.22);
    --border-strong-d: rgba(255, 255, 255, 0.18);
    --text-l: #0f172a;
    --text-d: #f1f5f9;
    --muted-l: #475569;
    --muted-d: #94a3b8;
    --accent-l: #2563eb;
    --accent-d: #60a5fa;
    --accent-fg-l: #ffffff;
    --accent-fg-d: #051126;
    --accent-soft-l: rgba(37, 99, 235, 0.1);
    --accent-soft-d: rgba(96, 165, 250, 0.14);
    --ok-l: #15803d;
    --ok-d: #4ade80;
    --ok-bg-l: rgba(21, 128, 61, 0.1);
    --ok-bg-d: rgba(74, 222, 128, 0.12);
    --warn-l: #b45309;
    --warn-d: #fbbf24;
    --warn-bg-l: rgba(180, 83, 9, 0.1);
    --warn-bg-d: rgba(251, 191, 36, 0.12);
    --err-l: #b91c1c;
    --err-d: #f87171;
    --err-bg-l: rgba(185, 28, 28, 0.09);
    --err-bg-d: rgba(248, 113, 113, 0.12);

    --bg: var(--bg-l);
    --surface: var(--surface-l);
    --surface-solid: var(--surface-solid-l);
    --surface-2: var(--surface-2-l);
    --border: var(--border-l);
    --border-strong: var(--border-strong-l);
    --text: var(--text-l);
    --muted: var(--muted-l);
    --accent: var(--accent-l);
    --accent-fg: var(--accent-fg-l);
    --accent-soft: var(--accent-soft-l);
    --ok: var(--ok-l);
    --ok-bg: var(--ok-bg-l);
    --warn: var(--warn-l);
    --warn-bg: var(--warn-bg-l);
    --err: var(--err-l);
    --err-bg: var(--err-bg-l);

    @media (prefers-color-scheme: dark) {
      --bg: var(--bg-d);
      --surface: var(--surface-d);
      --surface-solid: var(--surface-solid-d);
      --surface-2: var(--surface-2-d);
      --border: var(--border-d);
      --border-strong: var(--border-strong-d);
      --text: var(--text-d);
      --muted: var(--muted-d);
      --accent: var(--accent-d);
      --accent-fg: var(--accent-fg-d);
      --accent-soft: var(--accent-soft-d);
      --ok: var(--ok-d);
      --ok-bg: var(--ok-bg-d);
      --warn: var(--warn-d);
      --warn-bg: var(--warn-bg-d);
      --err: var(--err-d);
      --err-bg: var(--err-bg-d);
    }

    @supports (color: light-dark(white, black)) {
      --bg: light-dark(var(--bg-l), var(--bg-d));
      --surface: light-dark(var(--surface-l), var(--surface-d));
      --surface-solid: light-dark(var(--surface-solid-l), var(--surface-solid-d));
      --surface-2: light-dark(var(--surface-2-l), var(--surface-2-d));
      --border: light-dark(var(--border-l), var(--border-d));
      --border-strong: light-dark(var(--border-strong-l), var(--border-strong-d));
      --text: light-dark(var(--text-l), var(--text-d));
      --muted: light-dark(var(--muted-l), var(--muted-d));
      --accent: light-dark(var(--accent-l), var(--accent-d));
      --accent-fg: light-dark(var(--accent-fg-l), var(--accent-fg-d));
      --accent-soft: light-dark(var(--accent-soft-l), var(--accent-soft-d));
      --ok: light-dark(var(--ok-l), var(--ok-d));
      --ok-bg: light-dark(var(--ok-bg-l), var(--ok-bg-d));
      --warn: light-dark(var(--warn-l), var(--warn-d));
      --warn-bg: light-dark(var(--warn-bg-l), var(--warn-bg-d));
      --err: light-dark(var(--err-l), var(--err-d));
      --err-bg: light-dark(var(--err-bg-l), var(--err-bg-d));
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
    background: var(--bg);
    color: var(--text);
    font: 14.5px/1.6 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
    position: relative;
    overflow-x: hidden;
  }

  .ambient {
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 0;
    background:
      radial-gradient(680px 420px at 14% -4%, color-mix(in srgb, var(--accent) 16%, transparent), transparent 72%),
      radial-gradient(560px 380px at 88% 12%, color-mix(in srgb, #8b5cf6 12%, transparent), transparent 74%);
  }

  .shell {
    position: relative;
    z-index: 1;
    max-width: 1120px;
    margin: 0 auto;
    padding: 28px 20px 56px;
    display: grid;
    grid-template-columns: 272px minmax(0, 1fr);
    gap: 24px;
    align-items: start;
  }

  @media (max-width: 860px) {
    .shell { grid-template-columns: 1fr; padding: 16px 14px 48px; gap: 16px; }
  }

  .sidebar {
    position: sticky;
    top: 24px;
    background: var(--surface);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border: 1px solid var(--border);
    border-radius: 18px;
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  @media (max-width: 860px) {
    .sidebar { position: static; }
  }

  .brand {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .brand-left { display: flex; align-items: center; gap: 11px; }
  .brand-mark {
    width: 36px;
    height: 36px;
    border-radius: 11px;
    background: linear-gradient(135deg, var(--accent), #6366f1);
    color: #fff;
    display: grid;
    place-items: center;
    font-weight: 700;
    font-size: 13px;
    letter-spacing: 0.04em;
    box-shadow: 0 8px 20px -6px color-mix(in srgb, var(--accent) 55%, transparent);
  }
  .brand-name { font-weight: 650; font-size: 15px; letter-spacing: -0.015em; display: block; }
  .brand-ver { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }

  .icon-btn {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    display: grid;
    place-items: center;
    cursor: pointer;
    transition: border-color 0.15s ease, background-color 0.15s ease;
  }
  .icon-btn:hover { border-color: var(--border-strong); }

  .stepper {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .step-nav-btn {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 11px;
    padding: 10px 11px;
    border-radius: 12px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--muted);
    font: inherit;
    text-align: left;
    cursor: pointer;
    transition: background-color 0.15s ease, color 0.15s ease, border-color 0.15s ease;
  }
  .step-nav-btn:hover { background: var(--surface-2); color: var(--text); }
  .step-nav-btn[aria-current="step"] {
    background: var(--accent-soft);
    border-color: color-mix(in srgb, var(--accent) 32%, transparent);
    color: var(--text);
    font-weight: 600;
  }
  .step-nav-btn.is-skipped { opacity: 0.55; }
  .step-num {
    width: 24px;
    height: 24px;
    border-radius: 8px;
    border: 1px solid var(--border-strong);
    display: grid;
    place-items: center;
    font-size: 12px;
    font-weight: 600;
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }
  .step-nav-btn[aria-current="step"] .step-num {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--accent-fg);
  }
  .step-nav-btn.is-done .step-num {
    background: var(--ok-bg);
    border-color: color-mix(in srgb, var(--ok) 45%, transparent);
    color: var(--ok);
  }
  .step-meta { display: flex; flex-direction: column; min-width: 0; }
  .step-title { font-size: 13.5px; line-height: 1.25; }
  .step-sub { font-size: 11.5px; color: var(--muted); font-weight: 400; margin-top: 2px; }

  .sidebar-foot {
    border-top: 1px solid var(--border);
    padding-top: 14px;
    font-size: 12px;
    color: var(--muted);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .sidebar-foot code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11.5px;
    background: var(--surface-2);
    padding: 2px 6px;
    border-radius: 6px;
    color: var(--text);
  }

  .stage {
    background: var(--surface);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border: 1px solid var(--border);
    border-radius: 22px;
    padding: 28px 30px;
    box-shadow: 0 24px 60px -30px rgba(0, 0, 0, 0.35);
  }

  @media (max-width: 640px) {
    .stage { padding: 20px 16px; border-radius: 16px; }
  }

  .step-panel { display: none; }
  .step-panel.is-active { display: block; }

  .eyebrow {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--accent);
    margin-bottom: 6px;
  }
  h1.step-heading {
    margin: 0 0 8px;
    font-size: 24px;
    font-weight: 700;
    letter-spacing: -0.025em;
    line-height: 1.2;
  }
  .step-lead { margin: 0 0 22px; color: var(--muted); font-size: 14.5px; }

  .mode-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px;
    margin-bottom: 22px;
  }
  @media (max-width: 720px) { .mode-grid { grid-template-columns: 1fr; } }

  .mode-card {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 18px 16px;
    border-radius: 16px;
    border: 1.5px solid var(--border);
    background: var(--surface-solid);
    cursor: pointer;
    transition: border-color 0.16s ease, box-shadow 0.16s ease, background-color 0.16s ease;
  }
  .mode-card:hover { border-color: var(--border-strong); }
  .mode-card:has(input:checked) {
    border-color: var(--accent);
    background: color-mix(in srgb, var(--accent) 6%, var(--surface-solid));
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .mode-card input { position: absolute; top: 14px; right: 14px; width: 17px; height: 17px; margin: 0; }
  .mode-icon {
    width: 38px;
    height: 38px;
    border-radius: 11px;
    background: var(--surface-2);
    color: var(--accent);
    display: grid;
    place-items: center;
  }
  .mode-card:has(input:checked) .mode-icon { background: var(--accent); color: var(--accent-fg); }
  .mode-title { font-weight: 650; font-size: 14.5px; letter-spacing: -0.01em; }
  .mode-desc { font-size: 12.5px; color: var(--muted); line-height: 1.45; }
  .badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 8px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    background: var(--accent-soft);
    color: var(--accent);
    width: fit-content;
  }

  .choice-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    margin-bottom: 18px;
  }
  @media (max-width: 640px) { .choice-grid { grid-template-columns: 1fr; } }
  .choice-card {
    display: flex;
    align-items: flex-start;
    gap: 11px;
    padding: 14px;
    border-radius: 14px;
    border: 1.5px solid var(--border);
    background: var(--surface-solid);
    cursor: pointer;
    transition: border-color 0.16s ease, box-shadow 0.16s ease;
  }
  .choice-card:has(input:checked) {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px var(--accent-soft);
  }
  .choice-card input { margin-top: 3px; flex-shrink: 0; }
  .choice-body { display: flex; flex-direction: column; gap: 3px; }
  .choice-title { font-weight: 600; font-size: 13.5px; }
  .choice-desc { font-size: 12px; color: var(--muted); line-height: 1.4; }

  .field { margin-bottom: 16px; }
  .field-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 4px; flex-wrap: wrap; }
  .field label { font-weight: 600; font-size: 13.5px; display: block; }
  .hint { display: block; color: var(--muted); font-size: 12.5px; margin-bottom: 6px; }

  input[type="text"], input[type="password"], input[type="number"], textarea, select {
    width: 100%;
    padding: 10px 13px;
    border-radius: 11px;
    border: 1px solid var(--border-strong);
    background: var(--surface-solid);
    color: var(--text);
    font: inherit;
    font-size: 13.5px;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
  }
  textarea {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12.5px;
    resize: vertical;
  }
  input:focus-visible, textarea:focus-visible, select:focus-visible, button:focus-visible, summary:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 2px;
  }
  :is(input, textarea):is(:user-invalid, .user-invalid-fallback) {
    border-color: var(--err);
    background: var(--err-bg);
  }
  :is(input, textarea):user-valid { border-color: color-mix(in srgb, var(--ok) 65%, var(--border-strong)); }
  .error-msg { display: none; color: var(--err); font-size: 12.5px; margin-top: 5px; }
  :is(input, textarea):is(:user-invalid, .user-invalid-fallback) + .error-msg { display: block; }

  .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  @media (max-width: 640px) { .row-2 { grid-template-columns: 1fr; } }

  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    border-radius: 11px;
    padding: 10px 16px;
    font: inherit;
    font-size: 13.5px;
    font-weight: 600;
    cursor: pointer;
    border: 1px solid transparent;
    transition: background-color 0.15s ease, border-color 0.15s ease, opacity 0.15s ease;
  }
  .btn:disabled { opacity: 0.55; cursor: not-allowed; }
  .btn-primary {
    background: var(--accent);
    color: var(--accent-fg);
    box-shadow: 0 8px 20px -8px color-mix(in srgb, var(--accent) 65%, transparent);
  }
  .btn-primary:hover:not(:disabled) { filter: brightness(1.06); }
  .btn-secondary {
    background: var(--surface-solid);
    border-color: var(--border-strong);
    color: var(--text);
  }
  .btn-secondary:hover:not(:disabled) { background: var(--surface-2); }
  .btn-ghost {
    background: transparent;
    color: var(--muted);
    padding: 7px 10px;
    font-size: 12.5px;
  }
  .btn-ghost:hover:not(:disabled) { color: var(--text); background: var(--surface-2); }
  .btn-sm { padding: 6px 11px; font-size: 12.5px; border-radius: 9px; }

  .test-bar {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    margin-top: 8px;
    margin-bottom: 14px;
  }

  .result-banner {
    display: none;
    border-radius: 14px;
    padding: 14px 16px;
    border: 1px solid var(--border);
    margin: 12px 0 18px;
    font-size: 13.5px;
  }
  .result-banner.is-visible { display: block; }
  .result-banner.is-ok { background: var(--ok-bg); border-color: color-mix(in srgb, var(--ok) 40%, transparent); }
  .result-banner.is-warn { background: var(--warn-bg); border-color: color-mix(in srgb, var(--warn) 40%, transparent); }
  .result-banner.is-err { background: var(--err-bg); border-color: color-mix(in srgb, var(--err) 40%, transparent); }
  .result-title { font-weight: 650; display: flex; align-items: center; gap: 8px; margin-bottom: 4px; }
  .result-banner.is-ok .result-title { color: var(--ok); }
  .result-banner.is-warn .result-title { color: var(--warn); }
  .result-banner.is-err .result-title { color: var(--err); }
  .result-meta { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 8px; font-size: 12px; color: var(--muted); }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 999px;
    background: var(--surface-solid);
    border: 1px solid var(--border);
    font-size: 12px;
    color: var(--text);
  }

  /* Accessible animated tutorial accordion (modern-web-guidance: accordion) */
  .tutorial-box {
    margin-top: 18px;
    border-radius: 16px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    padding: 16px;
  }
  .tutorial-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-bottom: 10px;
  }
  .tutorial-head h2 { margin: 0; font-size: 14px; font-weight: 650; }
  .accordion { display: flex; flex-direction: column; gap: 8px; }
  .accordion details {
    border-radius: 12px;
    border: 1px solid var(--border);
    background: var(--surface-solid);
    padding: 0 14px;
  }
  .accordion summary {
    list-style: none;
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 12px 0;
    font-weight: 600;
    font-size: 13.5px;
    cursor: pointer;
    user-select: none;
  }
  .accordion summary::-webkit-details-marker { display: none; }
  .accordion summary::before {
    content: "";
    inline-size: 14px;
    block-size: 14px;
    flex-shrink: 0;
    background-color: currentColor;
    mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E") no-repeat center / contain;
    rotate: -90deg;
  }
  .accordion details[open] > summary::before { rotate: 0deg; }
  @media (prefers-reduced-motion: no-preference) {
    .accordion summary::before { transition: rotate 0.2s ease; }
  }
  .accordion details::details-content {
    interpolate-size: allow-keywords;
    overflow: clip;
    contain: layout;
  }
  .accordion details:not([open])::details-content { block-size: 0; }
  @media (prefers-reduced-motion: no-preference) {
    .accordion details::details-content {
      transition: block-size, content-visibility, display;
      transition-duration: 0.26s;
      transition-timing-function: ease-in-out;
      transition-behavior: allow-discrete;
    }
  }
  .accordion-body {
    padding: 2px 0 14px 23px;
    font-size: 13px;
    color: var(--muted);
    line-height: 1.55;
  }
  .accordion-body ol { margin: 6px 0 0; padding-left: 18px; }
  .accordion-body li { margin-bottom: 5px; }
  .accordion-body strong { color: var(--text); }
  .code-snippet {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    margin-top: 8px;
    padding: 9px 12px;
    border-radius: 10px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    color: var(--text);
  }
  .cookie-tags { display: flex; gap: 6px; flex-wrap: wrap; margin: 8px 0; }
  .cookie-tag {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    padding: 3px 8px;
    border-radius: 7px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--text);
  }
  .cookie-tag.is-req { border-color: color-mix(in srgb, var(--accent) 50%, transparent); color: var(--accent); }

  .switches {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
    margin-bottom: 18px;
  }
  @media (max-width: 640px) { .switches { grid-template-columns: 1fr; } }
  .switch-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 13px;
    border: 1px solid var(--border);
    background: var(--surface-solid);
    cursor: pointer;
    font-size: 13px;
  }
  .switch-row input[type="checkbox"] { width: 17px; height: 17px; flex-shrink: 0; }

  .summary-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
    margin-bottom: 18px;
  }
  @media (max-width: 640px) { .summary-grid { grid-template-columns: 1fr; } }
  .summary-card {
    border-radius: 14px;
    border: 1px solid var(--border);
    background: var(--surface-solid);
    padding: 14px 16px;
  }
  .summary-k { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); }
  .summary-v { font-size: 14.5px; font-weight: 600; margin-top: 4px; word-break: break-word; }

  .stage-footer {
    margin-top: 24px;
    padding-top: 18px;
    border-top: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }

  .notice-muted {
    padding: 14px 16px;
    border-radius: 14px;
    border: 1px dashed var(--border-strong);
    background: var(--surface-2);
    color: var(--muted);
    font-size: 13.5px;
    margin-bottom: 16px;
  }

  .spinner {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    border: 2px solid currentColor;
    border-right-color: transparent;
    display: inline-block;
  }
  @media (prefers-reduced-motion: no-preference) {
    .spinner { animation: spin 0.7s linear infinite; }
  }
  @keyframes spin { to { transform: rotate(360deg); } }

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

  @supports not (accent-color: auto) {
    .switch-row input[type="checkbox"] { width: 1.1rem; height: 1.1rem; }
  }
</style>
</head>
<body>
<div class="ambient" aria-hidden="true"></div>

<div class="shell">
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-left">
        <div class="brand-mark" aria-hidden="true">PKH</div>
        <div>
          <span class="brand-name">PlayerOK Harness</span>
          <span class="brand-ver">Setup Studio · v${escapeHtml(VERSION)}</span>
        </div>
      </div>
      <button type="button" class="icon-btn" id="theme-toggle" title="Переключить тему" aria-label="Переключить светлую или тёмную тему">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
      </button>
    </div>

    <ol class="stepper" id="stepper">
      <li>
        <button type="button" class="step-nav-btn" data-go-step="0" aria-current="step">
          <span class="step-num">1</span>
          <span class="step-meta">
            <span class="step-title">Режим управления</span>
            <span class="step-sub">Web, Telegram или оба</span>
          </span>
        </button>
      </li>
      <li>
        <button type="button" class="step-nav-btn" data-go-step="1">
          <span class="step-num">2</span>
          <span class="step-meta">
            <span class="step-title">PlayerOK и Cookies</span>
            <span class="step-sub">Подключение, тест и гайд</span>
          </span>
        </button>
      </li>
      <li>
        <button type="button" class="step-nav-btn" data-go-step="2" id="nav-step-tg">
          <span class="step-num">3</span>
          <span class="step-meta">
            <span class="step-title">Telegram-бот</span>
            <span class="step-sub" id="nav-tg-sub">Опционально</span>
          </span>
        </button>
      </li>
      <li>
        <button type="button" class="step-nav-btn" data-go-step="3">
          <span class="step-num">4</span>
          <span class="step-meta">
            <span class="step-title">Автоматизация и Web</span>
            <span class="step-sub">Пресет, модули, SQLite</span>
          </span>
        </button>
      </li>
      <li>
        <button type="button" class="step-nav-btn" data-go-step="4">
          <span class="step-num">5</span>
          <span class="step-meta">
            <span class="step-title">Проверка и запуск</span>
            <span class="step-sub">Сохранение YAML + секретов</span>
          </span>
        </button>
      </li>
    </ol>

    <div class="sidebar-foot">
      <div>Структура: <code>settings.yaml</code></div>
      <div>Секреты (0600): <code>.credentials.yaml</code></div>
      <div>Анимации: <code>motion.dev</code></div>
    </div>
  </aside>

  <main class="stage">
    <form id="setup-form" novalidate>
      <!-- STEP 1: CONTROL MODE & PROFILE -->
      <section class="step-panel is-active" data-step="0">
        <div class="eyebrow">Шаг 1 из 5</div>
        <h1 class="step-heading">Как вы хотите управлять ботом?</h1>
        <p class="step-lead">Telegram-бот полностью опционален. Можно работать только через локальную Web Admin Panel, только через Telegram, или включить оба интерфейса сразу.</p>

        <div class="mode-grid">
          <label class="mode-card">
            <input type="radio" name="controlMode" value="web" ${initialControlMode === 'web' ? 'checked' : ''}>
            <div class="mode-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M3 9h18M9 21V9"/></svg>
            </div>
            <span class="mode-title">Только Web Admin Panel</span>
            <span class="mode-desc">Управление в браузере на localhost (или по токену). Telegram не нужен.</span>
            <span class="badge">Без Telegram</span>
          </label>

          <label class="mode-card">
            <input type="radio" name="controlMode" value="telegram" ${initialControlMode === 'telegram' ? 'checked' : ''}>
            <div class="mode-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/></svg>
            </div>
            <span class="mode-title">Только Telegram-бот</span>
            <span class="mode-desc">Полное управление и уведомления в Telegram. Веб-сервер не открывает порт.</span>
          </label>

          <label class="mode-card">
            <input type="radio" name="controlMode" value="both" ${initialControlMode === 'both' ? 'checked' : ''}>
            <div class="mode-icon" aria-hidden="true">
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4"/><circle cx="12" cy="12" r="3"/></svg>
            </div>
            <span class="mode-title">Web + Telegram вместе</span>
            <span class="mode-desc">Уведомления на телефон в Telegram и удобная админка + графики в браузере.</span>
            <span class="badge">Рекомендуем</span>
          </label>
        </div>

        <div class="field">
          <label for="profile">Профиль конфигурации</label>
          <span id="profile-hint" class="hint">${escapeHtml(profileHint)}. Для отдельного профиля создастся <code>profiles/&lt;name&gt;/pkh.patch.yaml</code>.</span>
          <input id="profile" name="profile" type="text" value="${escapeHtml(activeProfile)}" pattern="[a-zA-Z0-9_-]+" aria-describedby="profile-hint" data-error="profile-error">
          <div id="profile-error" class="error-msg">Используйте только латинские буквы, цифры, «-» и «_».</div>
        </div>
      </section>

      <!-- STEP 2: PLAYEROK COOKIES + LIVE TEST + TUTORIAL -->
      <section class="step-panel" data-step="1">
        <div class="eyebrow">Шаг 2 из 5</div>
        <h1 class="step-heading">Подключение к PlayerOK</h1>
        <p class="step-lead">Вставьте cookies из вашего браузера и нажмите <strong>«Проверить cookies»</strong>, чтобы сразу убедиться, что сессия рабочая.</p>

        <div class="field">
          <div class="field-head">
            <label for="playerokCookies">PlayerOK Cookies</label>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn-ghost btn-sm" id="paste-cookies-btn">Вставить из буфера (авторазбор)</button>
              <span class="pill" id="cookie-status-pill">${cfg.playerok.api.cookies ? 'Текущие cookies заданы' : 'Не заданы'}</span>
            </div>
          </div>
          <span id="cookies-hint" class="hint">Принимает <strong>Cookie-Editor → Export → Header String / JSON</strong>, заголовок <code>Cookie:</code> из DevTools или <code>Copy as cURL</code> (автоматически заполнит и User-Agent). Оставьте пустым для <code>--dry-run</code>.</span>
          <textarea id="playerokCookies" name="playerokCookies" rows="3" aria-describedby="cookies-hint" data-error="cookies-error" placeholder="Cookie-Editor (Header String / JSON), Cookie: ... или Copy as cURL"></textarea>
          <div id="cookies-error" class="error-msg">Вставьте Header String / JSON из Cookie-Editor, заголовок Cookie или cURL.</div>
        </div>

        <div class="row-2">
          <div class="field">
            <div class="field-head">
              <label for="playerokUserAgent">User-Agent браузера</label>
              <button type="button" class="btn btn-ghost btn-sm" id="fill-ua-btn">Взять из этого браузера</button>
            </div>
            <span class="hint">Должен совпадать с браузером, откуда взяты cookies</span>
            <input id="playerokUserAgent" name="playerokUserAgent" type="text" value="${escapeHtml(cfg.playerok.api.user_agent)}" placeholder="Mozilla/5.0 ...">
          </div>
          <div class="field">
            <label for="playerokProxy">Прокси для PlayerOK (необязательно)</label>
            <span class="hint">ip:port или user:pass@ip:port</span>
            <input id="playerokProxy" name="playerokProxy" type="text" value="${escapeHtml(cfg.playerok.api.proxy)}" placeholder="user:pass@1.2.3.4:8080">
          </div>
        </div>

        <div class="test-bar">
          <button type="button" class="btn btn-primary" id="test-cookies-btn">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg>
            Проверить cookies прямо сейчас
          </button>
          <span class="hint" style="margin:0;">Read-only запрос <code>viewer</code> — ничего не отправляет и не меняет</span>
        </div>

        <div id="cookie-test-result" class="result-banner" role="status" aria-live="polite"></div>

        <section class="tutorial-box" aria-labelledby="cookie-guide-heading">
          <div class="tutorial-head">
            <h2 id="cookie-guide-heading">Как и какие cookies получить за 15 секунд</h2>
          </div>
          <div class="accordion">
            <details open>
              <summary>Способ 1 (самый быстрый, 2 клика): расширение Cookie-Editor → Export → Header String / JSON</summary>
              <div class="accordion-body">
                <ol>
                  <li>Откройте <strong>playerok.com</strong> в браузере (вы должны быть авторизованы в аккаунте продавца).</li>
                  <li>Откройте расширение <strong>Cookie-Editor</strong> → нажмите <strong>Export</strong> → выберите <strong>Header String</strong> (или <strong>JSON</strong> — оба формата поддерживаются автоматически и включают <code>HttpOnly</code> cookie <code>token</code>).</li>
                  <li>Вернитесь сюда и нажмите <strong>«Вставить из буфера (авторазбор)»</strong> — поле очистится и заполнится в нужном формате.</li>
                  <li>Нажмите <strong>«Взять из этого браузера»</strong> рядом с полем <code>User-Agent</code>.</li>
                </ol>
                <div class="cookie-tags">
                  <span class="cookie-tag is-req">token (обязательно · HttpOnly)</span>
                  <span class="cookie-tag">cf_clearance</span>
                  <span class="cookie-tag">__ddg1_ / __ddg5_</span>
                  <span class="cookie-tag">User-Agent</span>
                </div>
              </div>
            </details>

            <details>
              <summary>Способ 2 (без расширений): Chrome / Edge / Brave / Arc — DevTools → Network (или Copy as cURL)</summary>
              <div class="accordion-body">
                <ol>
                  <li>Откройте <strong>playerok.com</strong>, нажмите <strong>F12</strong> (на Mac: <strong>⌘ + ⌥ + I</strong>) и выберите вкладку <strong>Network (Сеть)</strong>.</li>
                  <li>В фильтре введите <code>graphql</code> и обновите страницу (<strong>F5 / ⌘ + R</strong>).</li>
                  <li><strong>Самый удобный вариант:</strong> правый клик по запросу <code>graphql</code> → <strong>Copy → Copy as cURL</strong> → нажмите здесь <strong>«Вставить из буфера»</strong> (мастер сам вытащит и <code>Cookies</code>, и <code>User-Agent</code>).</li>
                  <li>Либо откройте вкладку <strong>Headers → Request Headers</strong> и скопируйте целиком строку <code>cookie:</code>.</li>
                </ol>
              </div>
            </details>

            <details>
              <summary>Почему браузер не может «сам забрать» cookies с playerok.com одной кнопкой</summary>
              <div class="accordion-body">
                Страница мастера открыта на <code>http://127.0.0.1</code> — браузер по политике безопасности (<strong>Same-Origin Policy</strong>) и флагу <code>HttpOnly</code> на cookie <code>token</code> физически запрещает любому сайту читать cookies другого домена (<code>playerok.com</code>). Поэтому самый быстрый безопасный способ — <strong>Cookie-Editor → Export → Header String</strong> + кнопка <strong>«Вставить из буфера»</strong> выше.
              </div>
            </details>

            <details>
              <summary>Почему появляется Cloudflare / DDoS-Guard или 401</summary>
              <div class="accordion-body">
                <ol>
                  <li><strong>Cloudflare / DDoS-Guard (Bot Check):</strong> возникает не обязательно из-за плохих cookies — PlayerOK проверяет TLS-отпечаток, IP и <code>User-Agent</code>, поэтому стандартный Node.js HTTP-клиент (<code>fetch</code>/<code>undici</code>) в <code>v2</code> может получать страницу проверки даже со свежими cookies из Cookie-Editor.</li>
                  <li><strong>401 / UNAUTHENTICATED:</strong> отсутствует <code>HttpOnly</code> cookie <code>token</code> (например, скопировано через <code>document.cookie</code>) либо сессия устарела — переэкспортируйте через <strong>Cookie-Editor → Header String</strong>.</li>
                  <li><strong>Локальный тест без PlayerOK:</strong> оставьте cookies пустыми и запустите <code>pkh start --dry-run --web</code> — Web Admin Panel и автоматизации будут работать на демо-данных.</li>
                </ol>
              </div>
            </details>
          </div>
        </section>
      </section>

      <!-- STEP 3: OPTIONAL TELEGRAM -->
      <section class="step-panel" data-step="2">
        <div class="eyebrow">Шаг 3 из 5</div>
        <h1 class="step-heading">Настройка Telegram-бота</h1>
        <p class="step-lead">Укажите токен от <strong>@BotFather</strong> и проверьте его кнопкой ниже — либо оставьте Telegram выключенным, если выбрали управление через Web Admin Panel.</p>

        <div id="tg-disabled-notice" class="notice-muted" style="display:none;">
          Вы выбрали режим <strong>«Только Web Admin Panel»</strong> — Telegram-бот отключён и не требуется. Можете сразу перейти к следующему шагу (или включить Telegram в Шаге 1 в любой момент).
        </div>

        <div id="tg-fields-wrap">
          <div class="field">
            <div class="field-head">
              <label for="telegramToken">Telegram Bot Token</label>
              <span class="pill">${cfg.telegram.api.token ? 'Токен уже сохранён' : 'Не задан'}</span>
            </div>
            <span id="tg-token-hint" class="hint">Создайте бота у @BotFather командой <code>/newbot</code>. Оставьте пустым, чтобы сохранить текущий.</span>
            <input id="telegramToken" name="telegramToken" type="password" autocomplete="off" pattern="\\d{7,12}:[A-Za-z0-9_-]{35}" aria-describedby="tg-token-hint" data-error="tg-token-error" placeholder="123456789:ABCdef...">
            <div id="tg-token-error" class="error-msg">Ожидается формат &lt;цифры&gt;:&lt;35 символов&gt;.</div>
          </div>

          <div class="row-2">
            <div class="field">
              <label for="telegramApiUrl">Кастомный Telegram API / Worker URL</label>
              <span class="hint">Необязательно (например, Cloudflare Worker)</span>
              <input id="telegramApiUrl" name="telegramApiUrl" type="text" value="${escapeHtml(cfg.telegram.api.custom_api_url)}" placeholder="https://tg-proxy.workers.dev">
            </div>
            <div class="field">
              <label for="telegramProxy">Прокси для Telegram</label>
              <span class="hint">ip:port или user:pass@ip:port</span>
              <input id="telegramProxy" name="telegramProxy" type="text" value="${escapeHtml(cfg.telegram.api.proxy)}" placeholder="user:pass@1.2.3.4:8080">
            </div>
          </div>

          <div class="test-bar">
            <button type="button" class="btn btn-secondary" id="test-tg-btn">Проверить токен Telegram (getMe)</button>
          </div>
          <div id="tg-test-result" class="result-banner" role="status" aria-live="polite"></div>
        </div>
      </section>

      <!-- STEP 4: PRESET, AUTOMATION, STORAGE & WEB PANEL -->
      <section class="step-panel" data-step="3">
        <div class="eyebrow">Шаг 4 из 5</div>
        <h1 class="step-heading">Пресет, модули и параметры системы</h1>
        <p class="step-lead">Выберите готовый профиль автоматизации и при необходимости подстройте отдельные переключатели, хранилище и доступ к Web Admin Panel.</p>

        <div class="choice-grid">${presetCards}</div>

        <div class="switches">
          <label class="switch-row"><span>Автовосстановление проданных</span><input type="checkbox" id="autoRestoreSold" ${cfg.playerok.auto_restore_items.sold ? 'checked' : ''}></label>
          <label class="switch-row"><span>Автовосстановление истёкших</span><input type="checkbox" id="autoRestoreExpired" ${cfg.playerok.auto_restore_items.expired ? 'checked' : ''}></label>
          <label class="switch-row"><span>Автоподтверждение сделок</span><input type="checkbox" id="autoCompleteEnabled" ${cfg.playerok.auto_complete_deals.enabled ? 'checked' : ''}></label>
          <label class="switch-row"><span>Автоподнятие товаров</span><input type="checkbox" id="autoBumpEnabled" ${cfg.playerok.auto_bump_items.enabled ? 'checked' : ''}></label>
          <label class="switch-row"><span>Автовозврат покупателям из ЧС</span><input type="checkbox" id="blacklistAutoRefund" ${cfg.playerok.blacklist.auto_refund ? 'checked' : ''}></label>
          <label class="switch-row"><span>Уведомления о событиях</span><input type="checkbox" id="notificationsEnabled" ${cfg.playerok.notifications.enabled ? 'checked' : ''}></label>
          <label class="switch-row"><span>Строгая проверка SHA-256 плагинов</span><input type="checkbox" id="strictPluginIntegrity" ${cfg.plugins.strict_integrity ? 'checked' : ''}></label>
          <label class="switch-row"><span>Web Admin Panel активна</span><input type="checkbox" id="webEnabled" ${cfg.web.enabled ? 'checked' : ''}></label>
        </div>

        <div class="row-2">
          <div class="field">
            <label for="storageBackend">Хранилище данных</label>
            <span class="hint">SQLite WAL гарантирует ACID-транзакции (встроен в Node 22+)</span>
            <select id="storageBackend" name="storageBackend">
              <option value="sqlite" ${cfg.storage.backend === 'sqlite' ? 'selected' : ''}>SQLite WAL (рекомендуется)</option>
              <option value="json" ${cfg.storage.backend === 'json' ? 'selected' : ''}>JSON-файлы (классический)</option>
            </select>
          </div>
          <div class="field">
            <label for="logFormat">Формат логов</label>
            <span class="hint">JSON через pino удобен для Docker / Grafana</span>
            <select id="logFormat" name="logFormat">
              <option value="text" ${cfg.logs.format === 'text' ? 'selected' : ''}>Читаемый текст</option>
              <option value="json" ${cfg.logs.format === 'json' ? 'selected' : ''}>Структурный JSON (pino)</option>
            </select>
          </div>
        </div>

        <div id="web-settings-wrap">
          <div class="row-2">
            <div class="field">
              <label for="webHost">Хост Web Admin Panel</label>
              <span class="hint"><code>127.0.0.1</code> — только локально; <code>0.0.0.0</code> требует токен</span>
              <input id="webHost" name="webHost" type="text" value="${escapeHtml(cfg.web.host)}">
            </div>
            <div class="field">
              <label for="webPort">Порт Web Admin Panel</label>
              <span id="port-hint" class="hint">Целое число от 0 до 65535</span>
              <input id="webPort" name="webPort" type="number" min="0" max="65535" value="${escapeHtml(cfg.web.port)}" aria-describedby="port-hint" data-error="port-error">
              <div id="port-error" class="error-msg">Укажите корректный порт от 0 до 65535.</div>
            </div>
          </div>
          <div class="field">
            <div class="field-head">
              <label for="webToken">Токен доступа к Web Admin Panel</label>
              <button type="button" class="btn btn-ghost btn-sm" id="gen-token-btn">Сгенерировать надёжный токен</button>
            </div>
            <span class="hint">Необязателен для <code>127.0.0.1</code>, но обязателен при доступе извне. Сохраняется в <code>.credentials.yaml</code>.</span>
            <input id="webToken" name="webToken" type="text" autocomplete="off" placeholder="${cfg.web.token ? 'Уже задан — оставьте пустым, чтобы сохранить' : 'Оставьте пустым для локального доступа без токена'}">
          </div>
        </div>
      </section>

      <!-- STEP 5: REVIEW & SAVE -->
      <section class="step-panel" data-step="4">
        <div class="eyebrow">Шаг 5 из 5</div>
        <h1 class="step-heading">Проверка и сохранение</h1>
        <p class="step-lead">Проверьте итоговые параметры перед записью в <code>settings.yaml</code> и <code>.credentials.yaml</code>.</p>

        <div class="summary-grid" id="summary-grid"></div>

        <div id="save-status" class="result-banner" role="status" aria-live="polite"></div>
      </section>

      <div class="stage-footer">
        <button type="button" class="btn btn-secondary" id="prev-btn" style="visibility:hidden;">Назад</button>
        <div style="display:flex; gap:10px; align-items:center;">
          <button type="button" class="btn btn-primary" id="next-btn">Далее</button>
          <button type="submit" class="btn btn-primary" id="save-btn" style="display:none;">Сохранить конфигурацию</button>
        </div>
      </div>
    </form>
  </main>
</div>

<script src="/assets/motion.js" nonce="${escapeHtml(nonce)}"></script>
<script nonce="${escapeHtml(nonce)}">
(() => {
  const CSRF = ${JSON.stringify(csrfToken)};
  const form = document.getElementById('setup-form');
  const panels = [...document.querySelectorAll('.step-panel')];
  const navBtns = [...document.querySelectorAll('.step-nav-btn')];
  const prevBtn = document.getElementById('prev-btn');
  const nextBtn = document.getElementById('next-btn');
  const saveBtn = document.getElementById('save-btn');
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const M = window.Motion || null;

  let currentStep = 0;

  function animateEl(target, keyframes, options) {
    if (!M || typeof M.animate !== 'function' || reducedMotion) return;
    try { M.animate(target, keyframes, options); } catch {}
  }

  // Initial subtle entrance with Motion (motion.dev)
  animateEl('.sidebar', { opacity: [0, 1], x: [-12, 0] }, { duration: 0.38, easing: [0.22, 1, 0.36, 1] });
  animateEl('.stage', { opacity: [0, 1], y: [10, 0] }, { duration: 0.42, easing: [0.22, 1, 0.36, 1] });

  // Theme toggle (modern-web-guidance: dark-mode-toggle two-state system vs override)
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
    animateEl('#theme-toggle svg', { rotate: [0, 180] }, { duration: 0.35 });
  });

  function getControlMode() {
    return form.querySelector('input[name="controlMode"]:checked')?.value || 'web';
  }

  function syncControlModeUi() {
    const mode = getControlMode();
    const tgEnabled = mode === 'telegram' || mode === 'both';
    const webEnabled = mode === 'web' || mode === 'both';

    document.getElementById('webEnabled').checked = webEnabled;
    document.getElementById('tg-disabled-notice').style.display = tgEnabled ? 'none' : 'block';
    document.getElementById('tg-fields-wrap').style.display = tgEnabled ? 'block' : 'none';
    document.getElementById('web-settings-wrap').style.display = webEnabled ? 'block' : 'none';

    const tgNav = document.getElementById('nav-step-tg');
    const tgSub = document.getElementById('nav-tg-sub');
    tgNav.classList.toggle('is-skipped', !tgEnabled);
    tgSub.textContent = tgEnabled ? 'Токен и проверка' : 'Отключён (опционально)';
  }

  form.querySelectorAll('input[name="controlMode"]').forEach((r) => {
    r.addEventListener('change', () => {
      syncControlModeUi();
      const card = r.closest('.mode-card');
      if (card) animateEl(card, { scale: [0.985, 1] }, { duration: 0.22 });
    });
  });

  form.querySelectorAll('input[name="preset"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      const p = radio.value;
      if (p === 'quick') {
        document.getElementById('autoRestoreSold').checked = true;
        document.getElementById('autoRestoreExpired').checked = false;
        document.getElementById('autoCompleteEnabled').checked = false;
        document.getElementById('autoBumpEnabled').checked = false;
        document.getElementById('notificationsEnabled').checked = true;
      } else if (p === 'full-shop') {
        document.getElementById('autoRestoreSold').checked = true;
        document.getElementById('autoRestoreExpired').checked = true;
        document.getElementById('autoCompleteEnabled').checked = true;
        document.getElementById('autoBumpEnabled').checked = true;
        document.getElementById('blacklistAutoRefund').checked = true;
        document.getElementById('notificationsEnabled').checked = true;
        document.getElementById('strictPluginIntegrity').checked = true;
      } else if (p === 'monitor') {
        document.getElementById('autoRestoreSold').checked = false;
        document.getElementById('autoRestoreExpired').checked = false;
        document.getElementById('autoCompleteEnabled').checked = false;
        document.getElementById('autoBumpEnabled').checked = false;
        document.getElementById('blacklistAutoRefund').checked = false;
        document.getElementById('notificationsEnabled').checked = true;
      }
    });
  });

  document.getElementById('webEnabled').addEventListener('change', (e) => {
    document.getElementById('web-settings-wrap').style.display = e.target.checked ? 'block' : 'none';
  });

  function renderSummary() {
    const mode = getControlMode();
    const modeLabels = {
      web: 'Только Web Admin Panel',
      telegram: 'Только Telegram-бот',
      both: 'Web Admin Panel + Telegram',
    };
    const preset = form.querySelector('input[name="preset"]:checked')?.value || 'quick';
    const profile = document.getElementById('profile').value.trim() || 'default';
    const hasNewCookies = Boolean(document.getElementById('playerokCookies').value.trim());
    const hasNewTg = Boolean(document.getElementById('telegramToken').value.trim());
    const storage = document.getElementById('storageBackend').value;
    const logFormat = document.getElementById('logFormat').value;
    const webHost = document.getElementById('webHost').value.trim() || '127.0.0.1';
    const webPort = document.getElementById('webPort').value || '8787';

    const items = [
      ['Режим управления', modeLabels[mode]],
      ['Профиль и пресет', profile + ' · ' + preset],
      ['PlayerOK Cookies', hasNewCookies ? 'Указаны новые (сохранятся в .credentials.yaml)' : ${JSON.stringify(cfg.playerok.api.cookies ? 'Останутся текущие' : 'Не заданы (dry-run)')}],
      ['Telegram-бот', mode === 'web' ? 'Отключён' : (hasNewTg ? 'Новый токен задан' : ${JSON.stringify(cfg.telegram.api.token ? 'Останется текущий токен' : 'Не задан')})],
      ['Web Admin Panel', document.getElementById('webEnabled').checked ? 'http://' + webHost + ':' + webPort + '/admin' : 'Отключена'],
      ['Хранилище и логи', (storage === 'sqlite' ? 'SQLite WAL' : 'JSON') + ' · логи: ' + logFormat],
    ];

    const grid = document.getElementById('summary-grid');
    grid.textContent = '';
    for (const [k, v] of items) {
      const card = document.createElement('div');
      card.className = 'summary-card';
      const kEl = document.createElement('div');
      kEl.className = 'summary-k';
      kEl.textContent = k;
      const vEl = document.createElement('div');
      vEl.className = 'summary-v';
      vEl.textContent = v;
      card.append(kEl, vEl);
      grid.append(card);
    }
    if (M && typeof M.stagger === 'function' && !reducedMotion) {
      animateEl('#summary-grid .summary-card', { opacity: [0, 1], y: [8, 0] }, { delay: M.stagger(0.045), duration: 0.25 });
    }
  }

  function goToStep(idx, dir = 1) {
    currentStep = Math.max(0, Math.min(panels.length - 1, idx));
    panels.forEach((p, i) => p.classList.toggle('is-active', i === currentStep));
    navBtns.forEach((btn, i) => {
      if (i === currentStep) btn.setAttribute('aria-current', 'step');
      else btn.removeAttribute('aria-current');
      btn.classList.toggle('is-done', i < currentStep);
    });

    prevBtn.style.visibility = currentStep === 0 ? 'hidden' : 'visible';
    nextBtn.style.display = currentStep === panels.length - 1 ? 'none' : 'inline-flex';
    saveBtn.style.display = currentStep === panels.length - 1 ? 'inline-flex' : 'none';

    if (currentStep === 4) renderSummary();

    const activePanel = panels[currentStep];
    animateEl(activePanel, { opacity: [0, 1], x: [dir * 16, 0] }, { duration: 0.28, easing: [0.22, 1, 0.36, 1] });
  }

  navBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = Number(btn.dataset.goStep);
      goToStep(target, target >= currentStep ? 1 : -1);
    });
  });

  nextBtn.addEventListener('click', () => {
    const mode = getControlMode();
    let next = currentStep + 1;
    // Smoothly skip Step 3 (Telegram) when user chose Web-only mode
    if (next === 2 && mode === 'web') next = 3;
    goToStep(next, 1);
  });

  prevBtn.addEventListener('click', () => {
    const mode = getControlMode();
    let prev = currentStep - 1;
    if (prev === 2 && mode === 'web') prev = 1;
    goToStep(prev, -1);
  });

  // Helper buttons: fill browser User-Agent, generate random token, copy snippet
  document.getElementById('fill-ua-btn')?.addEventListener('click', () => {
    const uaInput = document.getElementById('playerokUserAgent');
    uaInput.value = navigator.userAgent;
    animateEl(uaInput, { scale: [0.99, 1] }, { duration: 0.2 });
  });

  document.getElementById('gen-token-btn')?.addEventListener('click', () => {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const tok = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    document.getElementById('webToken').value = tok;
  });

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-copy]');
    if (!btn) return;
    navigator.clipboard?.writeText(btn.dataset.copy).then(() => {
      const prev = btn.textContent;
      btn.textContent = 'Скопировано';
      setTimeout(() => { btn.textContent = prev; }, 1400);
    }).catch(() => {});
  });

  function renderBanner(el, kind, title, body, pills = []) {
    el.className = 'result-banner is-visible is-' + kind;
    el.textContent = '';
    const t = document.createElement('div');
    t.className = 'result-title';
    t.textContent = title;
    const b = document.createElement('div');
    b.textContent = body;
    el.append(t, b);
    if (pills.length > 0) {
      const meta = document.createElement('div');
      meta.className = 'result-meta';
      for (const p of pills) {
        const span = document.createElement('span');
        span.className = 'pill';
        span.textContent = p;
        meta.append(span);
      }
      el.append(meta);
    }
    animateEl(el, { opacity: [0, 1], y: [6, 0] }, { duration: 0.24 });
  }

  // Live PlayerOK cookies test button + smart clipboard parser (Cookie-Editor Header String / JSON / cURL)
  const testCookiesBtn = document.getElementById('test-cookies-btn');
  const pasteCookiesBtn = document.getElementById('paste-cookies-btn');
  const cookiesTextarea = document.getElementById('playerokCookies');
  const uaInput = document.getElementById('playerokUserAgent');
  const cookieResultEl = document.getElementById('cookie-test-result');
  const cookiePill = document.getElementById('cookie-status-pill');

  function parseClientCookieInput(rawText) {
    const raw = String(rawText || '').trim();
    if (!raw) return null;
    if (raw.startsWith('[') && raw.endsWith(']')) {
      try {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          const pairs = [];
          for (const item of arr) {
            if (item && typeof item.name === 'string' && item.name.trim() && typeof item.value === 'string') {
              pairs.push(item.name.trim() + '=' + item.value.trim());
            }
          }
          if (pairs.length) return { cookies: pairs.join('; '), count: pairs.length, label: 'Cookie-Editor JSON' };
        }
      } catch {}
    }
    if (/^curl(?:\\.exe)?\\s+/i.test(raw)) {
      const cMatch = raw.match(/(?:^|\\s)(?:-b|--cookie)\\s+('(?:[^'\\\\]|\\\\.)*'|"(?:[^"\\\\]|\\\\.)*")/i)
        || raw.match(/(?:^|\\s)(?:-H|--header)\\s+(['"])\\s*cookie\\s*:\\s*([^'"]+)\\1/i);
      const uMatch = raw.match(/(?:^|\\s)(?:-H|--header)\\s+(['"])\\s*user-agent\\s*:\\s*([^'"]+)\\1/i)
        || raw.match(/(?:^|\\s)(?:-A|--user-agent)\\s+('(?:[^'\\\\]|\\\\.)*'|"(?:[^"\\\\]|\\\\.)*")/i);
      const unq = (s) => (s || '').trim().replace(/^['"]|['"]$/g, '');
      const cStr = cMatch ? (cMatch[2] || unq(cMatch[1])).trim() : '';
      const uaStr = uMatch ? (uMatch[2] || unq(uMatch[1])).trim() : '';
      if (cStr && cStr.includes('=')) {
        const count = cStr.split(';').filter((p) => p.includes('=')).length;
        return { cookies: cStr, userAgent: uaStr || undefined, count, label: 'cURL' };
      }
    }
    const stripped = raw.replace(/^cookie\\s*:\\s*/i, '').trim();
    if (stripped.includes('=')) {
      const parts = stripped.split(';').map((p) => p.trim()).filter(Boolean);
      if (parts.length && parts.every((p) => p.indexOf('=') > 0)) {
        return { cookies: parts.join('; '), count: parts.length, label: 'Header String' };
      }
    }
    return null;
  }

  function applyNormalizedCookiePaste(rawText) {
    const parsed = parseClientCookieInput(rawText);
    if (!parsed) return false;
    cookiesTextarea.value = parsed.cookies;
    if (parsed.userAgent && uaInput) {
      uaInput.value = parsed.userAgent;
    }
    cookiePill.textContent = parsed.label + ' · ' + parsed.count + ' cookies' + (parsed.userAgent ? ' + UA' : '');
    return true;
  }

  pasteCookiesBtn?.addEventListener('click', async () => {
    try {
      const clip = await navigator.clipboard.readText();
      if (!clip || !clip.trim()) {
        renderBanner(cookieResultEl, 'warn', 'Буфер обмена пуст', 'Скопируйте cookies через Cookie-Editor → Export → Header String (или JSON) либо Copy as cURL и нажмите снова.');
        return;
      }
      if (applyNormalizedCookiePaste(clip)) {
        const hasTok = /(?:^|;\\s*)token=/i.test(cookiesTextarea.value);
        renderBanner(
          cookieResultEl,
          hasTok ? 'ok' : 'warn',
          'Cookies вставлены и распознаны',
          hasTok
            ? 'Обнаружен HttpOnly-ключ token. Теперь нажмите «Проверить cookies прямо сейчас».'
            : 'Ключ «token» не найден в строке — убедитесь, что вы экспортировали cookies именно на вкладке playerok.com через Cookie-Editor или DevTools Network.',
        );
      } else {
        cookiesTextarea.value = clip.trim();
        renderBanner(cookieResultEl, 'warn', 'Не удалось автоматически распознать формат буфера', 'Убедитесь, что в буфере Header String / JSON из Cookie-Editor или Copy as cURL.');
      }
    } catch {
      renderBanner(cookieResultEl, 'warn', 'Браузер не дал доступ к буферу обмена', 'Вставьте cookies вручную через Ctrl+V / ⌘+V прямо в текстовое поле — авторазбор сработает автоматически.');
      cookiesTextarea?.focus();
    }
  });

  cookiesTextarea?.addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text') || '';
    if (text && (text.trim().startsWith('[') || /^curl/i.test(text.trim()) || /^cookie\\s*:/i.test(text.trim()))) {
      if (applyNormalizedCookiePaste(text)) {
        e.preventDefault();
      }
    }
  });

  testCookiesBtn?.addEventListener('click', async () => {
    const cookies = document.getElementById('playerokCookies').value.trim();
    const proxy = document.getElementById('playerokProxy').value.trim();
    const userAgent = document.getElementById('playerokUserAgent').value.trim();

    testCookiesBtn.disabled = true;
    const origText = testCookiesBtn.textContent;
    testCookiesBtn.textContent = 'Проверяю подключение к playerok.com...';
    try {
      const resp = await fetch('/api/test-cookies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csrfToken: CSRF, cookies, proxy, userAgent }),
      });
      const data = await resp.json();
      if (data.ok && data.account) {
        const pills = [
          'Аккаунт: ' + data.account.username,
          'Задержка: ' + data.latencyMs + ' мс',
          data.account.balanceAvailable !== null ? 'Баланс: ' + data.account.balanceAvailable + ' ₽' : null,
          data.account.rating !== null ? 'Рейтинг: ' + data.account.rating : null,
        ].filter(Boolean);
        renderBanner(cookieResultEl, 'ok', 'Cookies рабочие — связь с PlayerOK установлена', data.message, pills);
        cookiePill.textContent = 'Проверено: ' + data.account.username;
      } else {
        const kind = data.status === 'bot-check' ? 'warn' : 'err';
        const cs = data.cookieSummary || {};
        const pills = [
          'Статус: ' + (data.status || 'error'),
          'Задержка: ' + (data.latencyMs ?? 0) + ' мс',
          'Ключей: ' + (cs.totalKeys ?? 0),
          cs.hasToken ? 'token: есть' : 'token: нет',
          cs.hasCfClearance ? 'cf_clearance: есть' : null,
        ].filter(Boolean);
        renderBanner(cookieResultEl, kind, data.message || 'Проверка не пройдена', data.hint || '', pills);
        cookiePill.textContent = data.status === 'bot-check' ? 'Нужна свежая сессия' : 'Ошибка проверки';
      }
    } catch (err) {
      renderBanner(cookieResultEl, 'err', 'Ошибка запроса проверки', String(err));
    } finally {
      testCookiesBtn.disabled = false;
      testCookiesBtn.textContent = origText;
    }
  });

  // Live Telegram token test button
  const testTgBtn = document.getElementById('test-tg-btn');
  const tgResultEl = document.getElementById('tg-test-result');
  testTgBtn?.addEventListener('click', async () => {
    const token = document.getElementById('telegramToken').value.trim();
    const customApiUrl = document.getElementById('telegramApiUrl').value.trim();
    testTgBtn.disabled = true;
    const origText = testTgBtn.textContent;
    testTgBtn.textContent = 'Проверяю getMe...';
    try {
      const resp = await fetch('/api/test-telegram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csrfToken: CSRF, token, customApiUrl }),
      });
      const data = await resp.json();
      if (data.ok && data.bot) {
        renderBanner(tgResultEl, 'ok', 'Telegram-бот отвечает', data.message, [
          'ID: ' + data.bot.id,
          data.bot.firstName,
          data.latencyMs + ' мс',
        ]);
      } else {
        renderBanner(tgResultEl, 'err', data.message || 'Ошибка Telegram API', data.hint || '');
      }
    } catch (err) {
      renderBanner(tgResultEl, 'err', 'Сетевая ошибка', String(err));
    } finally {
      testTgBtn.disabled = false;
      testTgBtn.textContent = origText;
    }
  });

  // Accessible :user-invalid + ARIA sync + polite live announcer (modern-web-guidance)
  const linkError = (el, shown) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '').split(/\\s+/).filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };
  const announcer = document.createElement('div');
  announcer.setAttribute('aria-live', 'polite');
  announcer.className = 'visually-hidden';
  document.body.append(announcer);
  let announceTimer;
  const flagged = new WeakSet();
  const announced = new WeakSet();
  const hasNativeUserInvalid = typeof CSS !== 'undefined' && CSS.supports && CSS.supports('selector(:user-invalid)');
  const dirty = new WeakMap();

  const syncAria = (el, shouldAnnounce = false) => {
    if (!el || !el.matches || !el.matches('input, select, textarea')) return;
    const invalid = hasNativeUserInvalid
      ? el.matches(':user-invalid')
      : Boolean(dirty.get(el)?.blurred && !el.validity.valid);
    if (!hasNativeUserInvalid && dirty.get(el)?.blurred) {
      el.classList.toggle('user-invalid-fallback', !el.validity.valid);
    }
    if (invalid) {
      if (shouldAnnounce && !announced.has(el)) {
        const errNode = document.getElementById(el.dataset.error || '');
        if (errNode) {
          clearTimeout(announceTimer);
          announcer.textContent = '';
          announceTimer = setTimeout(() => { announcer.textContent = errNode.textContent.trim(); }, 450);
          announced.add(el);
        }
      }
      el.setAttribute('aria-invalid', 'true');
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
      el.setAttribute('aria-invalid', 'false');
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
    }
  };
  form.querySelectorAll('input, select, textarea').forEach((el) => syncAria(el));
  form.addEventListener('blur', (e) => {
    const st = dirty.get(e.target) || { touched: false, blurred: false };
    st.blurred = true;
    dirty.set(e.target, st);
    syncAria(e.target, true);
  }, true);
  form.addEventListener('input', (e) => {
    const st = dirty.get(e.target) || { touched: false, blurred: false };
    st.touched = true;
    dirty.set(e.target, st);
    if (e.target.hasAttribute('aria-invalid')) syncAria(e.target);
  });

  // Form submit -> POST /api/save
  const saveStatus = document.getElementById('save-status');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const firstInvalid = form.querySelector(':invalid');
    if (firstInvalid) {
      const parentPanel = firstInvalid.closest('.step-panel');
      if (parentPanel) goToStep(Number(parentPanel.dataset.step));
      firstInvalid.focus();
      syncAria(firstInvalid, true);
      return;
    }

    const mode = getControlMode();
    const input = {
      profile: document.getElementById('profile').value.trim() || 'default',
      preset: form.querySelector('input[name="preset"]:checked')?.value || 'quick',
      controlMode: mode,
      telegramEnabled: mode === 'telegram' || mode === 'both',
      telegramToken: document.getElementById('telegramToken').value.trim() || undefined,
      telegramApiUrl: document.getElementById('telegramApiUrl').value.trim(),
      telegramProxy: document.getElementById('telegramProxy').value.trim(),
      playerokCookies: document.getElementById('playerokCookies').value.trim() || undefined,
      playerokProxy: document.getElementById('playerokProxy').value.trim(),
      playerokUserAgent: document.getElementById('playerokUserAgent').value.trim(),
      autoRestoreSold: document.getElementById('autoRestoreSold').checked,
      autoRestoreExpired: document.getElementById('autoRestoreExpired').checked,
      autoCompleteEnabled: document.getElementById('autoCompleteEnabled').checked,
      autoBumpEnabled: document.getElementById('autoBumpEnabled').checked,
      blacklistAutoRefund: document.getElementById('blacklistAutoRefund').checked,
      notificationsEnabled: document.getElementById('notificationsEnabled').checked,
      strictPluginIntegrity: document.getElementById('strictPluginIntegrity').checked,
      storageBackend: document.getElementById('storageBackend').value,
      logFormat: document.getElementById('logFormat').value,
      webEnabled: document.getElementById('webEnabled').checked,
      webHost: document.getElementById('webHost').value.trim() || '127.0.0.1',
      webPort: Number(document.getElementById('webPort').value) || 8787,
      webToken: document.getElementById('webToken').value.trim() || undefined,
    };

    saveBtn.disabled = true;
    saveBtn.textContent = 'Сохранение...';
    try {
      const resp = await fetch('/api/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csrfToken: CSRF, input }),
      });
      const json = await resp.json();
      if (!resp.ok || !json.ok) {
        renderBanner(saveStatus, 'err', 'Не удалось сохранить настройки', json.error || ('HTTP ' + resp.status));
        return;
      }
      const res = json.result;
      const pills = [
        'Профиль: ' + res.profile,
        'Запуск: pkh start' + (res.profile !== 'default' ? ' --profile ' + res.profile : ''),
        input.telegramEnabled ? 'Telegram: /start owner_' + res.ownerCode : 'Telegram: отключён',
        input.webEnabled ? 'Админка: http://' + input.webHost + ':' + input.webPort + '/admin' : null,
      ].filter(Boolean);
      renderBanner(
        saveStatus,
        'ok',
        'Конфигурация сохранена',
        'Настройки записаны в ' + res.settingsPath + ', секреты — в ' + res.credentialsPath + ' (chmod 0600).',
        pills,
      );
    } catch (err) {
      renderBanner(saveStatus, 'err', 'Сетевая ошибка сохранения', String(err));
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = 'Сохранить конфигурацию';
    }
  });

  syncControlModeUi();
})();
</script>
</body>
</html>`;
}
