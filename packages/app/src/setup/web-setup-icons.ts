// Local, decorative line icons, reused through a single SVG sprite.
const PATHS = {
  bot: '<rect x="3.8" y="7.2" width="16.4" height="12.4" rx="3.4"/><path d="M12 3.2v4"/><circle cx="9" cy="13" r="1.15" fill="currentColor" stroke="none"/><circle cx="15" cy="13" r="1.15" fill="currentColor" stroke="none"/><path d="M9.6 16.4h4.8"/>',
  zap: '<path d="M13.4 2.5 4.8 13.4h6.1l-.9 8.1 8.8-11.1h-5.9l.5-7.9Z"/>',
  terminal:
    '<rect x="3" y="4.2" width="18" height="15.6" rx="3.2"/><path d="m7.6 9.6 2.9 2.4-2.9 2.4"/><path d="M13.2 14.6h4"/>',
  chart: '<path d="M4 20V10.4M9.5 20V4.6M15 20v-6.6M20.5 20V7.6"/>',
  globe: '<circle cx="12" cy="12" r="8.8"/><path d="M3.4 12h17.2"/><ellipse cx="12" cy="12" rx="4" ry="8.8"/>',
  check: '<path d="m20 6.4-11 11-5-5"/>',
  alert: '<path d="M12 3.4 2.9 20h18.2L12 3.4Z"/><path d="M12 9.4v4.2"/><path d="M12 17.1h.01"/>',
  'arrow-left': '<path d="M14.4 5.6 8 12l6.4 6.4"/>',
  'arrow-right': '<path d="M9.6 5.6 16 12l-6.4 6.4"/>',
  lock: '<rect x="4.4" y="10" width="15.2" height="10.4" rx="2.6"/><path d="M8 10V7.4a4 4 0 0 1 8 0V10"/>',
  plug: '<path d="M9.2 2.8v5.6M14.8 2.8v5.6"/><path d="M7 8.4h10v3.4a5 5 0 0 1-10 0V8.4Z"/><path d="M12 16.8v4.4"/>',
  refresh: '<path d="M19.8 11.2a7.9 7.9 0 1 0-2.3 5.7"/><path d="M19.8 4.8v6.4h-6.4"/>',
  sliders:
    '<path d="M3.6 8.2h9.8M17.4 8.2h3M3.6 15.8h4.2M11.8 15.8h8.6"/><circle cx="15.6" cy="8.2" r="2.2"/><circle cx="10" cy="15.8" r="2.2"/>',
  layers: '<path d="M12 3 3.2 7.9 12 12.8l8.8-4.9L12 3Z"/><path d="m3.2 12.9 8.8 4.9 8.8-4.9"/><path d="m3.2 16.9 8.8 4.9 8.8-4.9"/>',
} as const;

export type IconName = keyof typeof PATHS;

const SPRITE = '<svg class="icon-sprite" aria-hidden="true" focusable="false" width="0" height="0">' +
  Object.entries(PATHS).map(([name, shape]) => '<symbol id="i-' + name + '" viewBox="0 0 24 24">' + shape + '</symbol>').join('') +
  '</svg>';

export function renderIconSprite(): string {
  return SPRITE;
}

export function icon(name: IconName): string {
  return '<svg class="ic" aria-hidden="true" focusable="false"><use href="#i-' + name + '"/></svg>';
}
