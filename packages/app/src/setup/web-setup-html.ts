/**
 * Минимальные HTML-хелперы для Setup Studio.
 *
 * Всё, что попадает в разметку из `BotConfig` (cookies, прокси, токены, имена
 * плагинов), проходит через `escapeHtml`: страница собирается конкатенацией
 * строк, поэтому единственная защита от инъекции в атрибут — предикатное
 * экранирование, а не шаблонизатор.
 */

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Атрибут целиком: `checked`/`selected` либо пустая строка (без пробелов). */
export function boolAttr(name: string, value: boolean | undefined): string {
  return value ? ` ${name}` : '';
}

/** Числовой атрибут (min/max/value) — `undefined` просто выпадает из разметки. */
export function numAttr(name: string, value: number | undefined): string {
  return value === undefined || !Number.isFinite(value) ? '' : ` ${name}="${escapeHtml(value)}"`;
}

/** Текстовый атрибут с экранированием; пустое значение даёт `name=""`. */
export function attr(name: string, value: string | number | undefined): string {
  return value === undefined ? '' : ` ${name}="${escapeHtml(value)}"`;
}

/** Отмечает выбранный `<option>` / `<a>` без ручного сравнения в разметке. */
export function selected(condition: boolean): string {
  return condition ? ' selected' : '';
}
