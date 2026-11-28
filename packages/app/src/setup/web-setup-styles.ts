export const SETUP_STYLES = `
.icon-sprite { position: absolute; overflow: hidden; }
.ic { width: 1rem; height: 1rem; flex: none; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
.num { font-variant-numeric: tabular-nums; }
.setup-shell {
  display: grid;
  grid-template-columns: var(--nav-width) minmax(0, 1fr);
  min-height: calc(100vh - var(--header-height));
  min-height: calc(100dvh - var(--header-height));
}
.setup-sidebar { min-width: 0; padding: 2.125rem .875rem 1rem; border-inline-end: 1px solid var(--line); }
.setup-progress { padding-inline: .7rem; margin-block-end: 1.25rem; }
.progress-title { display: flex; justify-content: space-between; flex-wrap: wrap; gap: .35rem 1rem; margin: 0 0 .48rem; color: var(--muted); font-size: .75rem; font-weight: 650; }
#progress-name { display: none; }
.setup-progress progress { display: block; width: 100%; height: .25rem; border: 0; border-radius: 1rem; background: var(--line); color: var(--accent); accent-color: var(--accent); overflow: hidden; }
.setup-progress progress::-webkit-progress-bar { background: var(--line); }
.setup-progress progress::-webkit-progress-value { background: var(--accent); }
.setup-progress progress::-moz-progress-bar { background: var(--accent); }
.stepper { list-style: none; margin: 0; padding: 0; display: grid; gap: .15rem; }
.step-nav {
  display: grid; width: 100%; grid-template-columns: 1.75rem minmax(0, 1fr); gap: .55rem; align-items: center;
  border: 0; border-inline-start: 2px solid transparent; border-radius: .25rem; min-height: 2.875rem;
  padding: .375rem .55rem; text-align: start; background: transparent; color: var(--muted);
}
.step-nav:hover { color: var(--text); background: var(--subtle); }
.step-nav[aria-current] { border-inline-start-color: var(--accent); background: var(--accent-soft); color: var(--accent-ink); }
.step-index { font: .6875rem/1 var(--mono); }
.step-name { font-size: .875rem; font-weight: 600; line-height: 1.25; overflow-wrap: anywhere; }
.step-optional { display: block; margin-block-start: .16rem; font-size: .6875rem; font-weight: 400; }
.setup-version { display: flex; justify-content: space-between; gap: .25rem; margin: 1.75rem .65rem 0; padding-block-start: .9rem; border-block-start: 1px solid var(--line); font-size: .6875rem; color: var(--muted); }
.setup-version span { font-family: var(--mono); }
.setup-main { width: 100%; min-width: 0; max-width: 72rem; padding: clamp(1.5rem, 4vw, 3.5rem) var(--page-gutter) 2rem; margin-inline: auto; }
:root.setup-js:not(.setup-ready) .panel:not([data-step="0"]) { display: none; }
:root:not(.setup-js) .panel + .panel { margin-block-start: 2.5rem; }
:root:not(.setup-js) .stepper { display: none; }
.panel { display: grid; gap: 1rem; min-width: 0; }
.panel > .ui-page-head { margin-block-end: .45rem; }
.panel-title { scroll-margin-block-start: .875rem; width: fit-content; max-width: 100%; }
.panel-lead { font-size: 1rem; line-height: 1.55; }
.setup-columns { display: grid; grid-template-columns: minmax(0, 1.63fr) minmax(0, 1fr); align-items: start; gap: 1rem; }
.setup-columns > * { min-width: 0; }
.setup-stack { display: grid; gap: 1rem; }
.section {
  min-width: 0; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius);
}
.section-head { padding: 1.08rem 1.25rem .875rem; border-block-end: 1px solid var(--line); }
.section-title { margin: 0; font-size: 1rem; font-weight: 675; line-height: 1.3; }
.section-note { margin: .3rem 0 0; color: var(--muted); font-size: .8125rem; overflow-wrap: anywhere; }
.section-body { min-width: 0; padding: 1.1rem 1.25rem; }
.setup-advanced { min-width: 0; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
.setup-advanced > summary { padding: .875rem 1.25rem; cursor: pointer; font-size: .875rem; font-weight: 620; }
.setup-advanced[open] > summary { border-block-end: 1px solid var(--line); }
.setup-advanced > summary:hover { background: var(--subtle); }
.setup-advanced-body { display: grid; gap: 1rem; min-width: 0; padding: 1rem; }
.field { min-width: 0; display: grid; align-content: start; gap: .36rem; }
.field + .field, .field + .grid-2, .grid-2 + .field, .grid-2 + .grid-2, .switch-grid + .field, .switch-grid + .grid-2, .switch-row + div:not(.divider) { margin-block-start: .95rem; }
.field-top { min-width: 0; display: flex; justify-content: space-between; gap: .25rem .75rem; align-items: center; flex-wrap: wrap; }
.field-top + .field { margin-block-start: .6rem; }
.field-label { font-size: .875rem; font-weight: 620; overflow-wrap: anywhere; }
.field-action { max-width: 100%; }
.hint, .note { color: var(--muted); font-size: .8125rem; line-height: 1.45; overflow-wrap: anywhere; }
.input {
  min-width: 0; width: 100%; min-height: 2.625rem; padding: .52rem .625rem; border: 1px solid var(--input-border);
  border-radius: .36rem; background: var(--surface); color: var(--text); font-size: 1rem;
}
.input::placeholder { color: var(--muted); opacity: 1; }
textarea.input { min-height: 5rem; resize: vertical; }
.input[aria-invalid="true"] { border-color: var(--danger); }
.err { display: none; color: var(--danger); font-size: .8125rem; }
.input[aria-invalid="true"] + .err { display: block; }
.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 1rem; }
.grid-2 > .field { margin: 0; }
.divider { height: 1px; background: var(--line); margin-block: .65rem; }
.inline { font-size: .9em; overflow-wrap: anywhere; }
.cards { display: grid; min-width: 0; gap: .5rem; margin: 0; padding: 0; border: 0; }
.cards--presets { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.pick {
  min-width: 0; min-height: 4.1rem; display: grid; grid-template-columns: 1.0625rem minmax(0, 1fr) 1.125rem; gap: .75rem;
  align-items: center; padding: .75rem .85rem; border: 1px solid var(--line); border-radius: .375rem; cursor: pointer;
}
.pick:hover { border-color: var(--input-border); }
.pick:has(.pick-input:checked) { background: var(--accent-soft); border-color: var(--accent); }
.pick-ico { display: inline-flex; color: var(--muted); }
.pick-title { display: block; font-weight: 650; font-size: .875rem; }
.pick-desc { display: block; margin-block-start: .16rem; color: var(--muted); font-size: .8125rem; line-height: 1.45; }
.pick-input { width: 1.0625rem; height: 1.0625rem; margin: 0; accent-color: var(--accent); cursor: pointer; }
.switch-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 1.25rem; }
.switch-row {
  display: flex; align-items: center; justify-content: space-between; gap: .75rem; min-width: 0; min-height: 3rem;
  padding: .45rem 0; cursor: pointer;
}
.switch-grid > .switch-row { border-block-end: 1px solid var(--line); }
.switch-title, .switch-desc { display: block; overflow-wrap: anywhere; }
.switch-title { font-size: .875rem; font-weight: 620; }
.switch-desc { margin-block-start: .15rem; color: var(--muted); font-size: .8125rem; }
.switch-input { flex: none; width: 1.125rem; height: 1.125rem; margin: 0 .15rem 0 0; accent-color: var(--accent); cursor: pointer; }
.mode-notes { margin: 0; padding: 0; list-style: none; color: var(--muted); font-size: .875rem; }
.mode-notes li { display: flex; align-items: baseline; gap: .6rem; overflow-wrap: anywhere; }
.mode-notes li + li { margin-block-start: .75rem; padding-block-start: .75rem; border-block-start: 1px solid var(--line); }
.mode-notes .ic { align-self: flex-start; margin-block-start: .16rem; color: var(--accent-ink); }
.actions { display: flex; justify-content: flex-start; align-items: center; flex-wrap: wrap; gap: .55rem .8rem; margin-block-start: 1rem; }
.btn {
  min-width: 0; min-height: 2.75rem; padding: .5rem .85rem; display: inline-flex; align-items: center; justify-content: center; gap: .5rem;
  border: 1px solid var(--line); border-radius: .375rem; background: var(--surface); color: var(--text);
  font-size: .875rem; font-weight: 620; text-align: center; line-height: 1.3;
}
.btn:hover { background: var(--subtle); border-color: var(--input-border); }
.btn--primary { background: var(--accent); color: var(--on-accent); border-color: var(--accent); }
.btn--primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
.btn--quiet { color: var(--accent-ink); background: transparent; border-color: transparent; min-height: 2.25rem; padding: .2rem .35rem; font-size: .8125rem; }
.btn:disabled { opacity: .7; cursor: default; }
.setup-actions {
  position: sticky; inset-block-end: 0; z-index: 1; display: flex; align-items: center; flex-wrap: wrap; gap: .65rem;
  padding: .875rem 0; margin-block-start: 1.35rem; border-block-start: 1px solid var(--line); background: var(--bg);
}
#next-btn, #save-btn { margin-inline-start: auto; }
.badge, .pill { display: inline-flex; max-width: 100%; gap: .35rem; align-items: center; padding: .18rem .48rem; border-radius: .25rem; background: var(--subtle); color: var(--muted); font-size: .75rem; overflow-wrap: anywhere; }
.badge--ok { background: var(--ok-soft); color: var(--ok); }
.banner:empty { margin: 0; }
.banner:not(:empty), .callout { padding: .75rem .85rem; border: 1px solid var(--line); border-inline-start: 3px solid var(--accent); border-radius: .3rem; background: var(--surface); }
.section-body .banner:not(:empty) { margin-block-start: .85rem; }
.banner.is-ok { background: var(--ok-soft); border-inline-start-color: var(--ok); }
.banner.is-warn { background: var(--warn-soft); border-inline-start-color: var(--warn); }
.banner.is-err { background: var(--danger-soft); border-inline-start-color: var(--danger); }
.banner-title { margin: 0; font-weight: 680; }
.banner-body { margin: .25rem 0 0; font-size: .875rem; white-space: pre-line; overflow-wrap: anywhere; }
.banner-row, .callout { display: flex; gap: .65rem; align-items: flex-start; }
.banner-ico { width: 1rem; flex: none; text-align: center; font-weight: 750; }
.banner-ico svg { width: 100%; vertical-align: middle; }
.banner-pills { display: flex; flex-wrap: wrap; gap: .35rem; margin-block-start: .6rem; }
.callout { color: var(--muted); font-size: .875rem; overflow-wrap: anywhere; }
.callout .ic { margin-block-start: .15rem; }
.summary-grid { margin: 0; padding: 0 1.25rem; background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); }
.summary-grid:empty { display: none; }
.summary-row { display: grid; grid-template-columns: minmax(8rem, 1fr) minmax(0, 2.2fr); column-gap: 1rem; padding: .74rem 0; }
.summary-row + .summary-row { border-block-start: 1px solid var(--line); }
.summary-k { color: var(--muted); font-size: .875rem; }
.summary-v { margin: 0; font-size: .875rem; font-weight: 650; overflow-wrap: anywhere; }
.summary-sub { display: block; margin-block-start: .14rem; color: var(--muted); font-size: .8125rem; font-weight: 400; }
@media (max-width: 66rem) {
  .setup-columns { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 48rem) {
  .setup-shell { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto 1fr; }
  .setup-sidebar { padding: .75rem var(--page-gutter); border-inline-end: 0; border-block-end: 1px solid var(--line); }
  .setup-progress { margin-block-end: .45rem; padding-inline: 0; }
  #progress-name { display: inline; font-weight: 550; }
  .setup-version { display: none; }
  .stepper { grid-template-columns: repeat(7, minmax(0, 1fr)); }
  .step-nav { display: flex; justify-content: center; min-height: 2.75rem; padding: .25rem; border-inline-start: 0; border-block-end: 2px solid transparent; }
  .step-nav[aria-current] { border-block-end-color: var(--accent); }
  .step-name { position: absolute; width: 1px; height: 1px; overflow: hidden; white-space: nowrap; clip-path: inset(50%); }
  .setup-actions { position: static; }
}
@media (max-width: 36rem) {
  .section-head, .section-body, .setup-advanced > summary { padding-inline: .875rem; }
  .grid-2, .cards--presets, .switch-grid { grid-template-columns: minmax(0, 1fr); }
  .summary-grid { padding-inline: .875rem; }
  .summary-row { grid-template-columns: minmax(0, 1fr); gap: .14rem; }
}
@media (forced-colors: active) {
  .step-nav[aria-current] { border-color: Highlight; }
}
`;
