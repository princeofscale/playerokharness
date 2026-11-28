import type { BotConfig } from '@pkh/core';
import {
  resolveSetupAntibotProviders,
  SetupPresetCatalog,
  type ControlMode,
  type SetupPresetId,
} from './presets.js';
import { attr, boolAttr, escapeHtml, numAttr, selected } from './web-setup-html.js';
import { icon, type IconName } from './web-setup-icons.js';

/**
 * Разметка семи шагов Setup Studio.
 *
 * Модуль намеренно не знает ни про HTTP, ни про motion: он получает снимок
 * `BotConfig` и печатает секции. Всё состояние, которое можно вывести из
 * конфигурации, выводится здесь (чтобы страница была осмысленной до запуска JS);
 * клиентский скрипт только переключает видимость условных блоков.
 *
 * Каждая панель несёт `data-step` (0..6) и `data-step-key` — по ним тест и
 * скрипт находят шаги, не завязываясь на порядок секций.
 */

const MODE_ICONS: Record<ControlMode, IconName> = {
  web: 'globe',
  telegram: 'bot',
  both: 'layers',
};

const PRESET_ICONS: Record<SetupPresetId, IconName> = {
  quick: 'zap',
  'full-shop': 'layers',
  monitor: 'chart',
  custom: 'sliders',
};

export interface SetupPanelInput {
  config: BotConfig;
  activeProfile: string;
  profiles: string[];
  /** Режим, выведенный из `web.enabled`/`telegram.enabled` до выбора пользователя. */
  controlMode: ControlMode;
}

function panelOpen(index: number, key: string, title: string, lead: string): string {
  return '<section class="panel" data-step="' + index + '" data-step-key="' + key + '" id="setup-step-' + index +
    '" aria-labelledby="setup-title-' + index + '">' +
    '<header class="ui-page-head">' +
    '<h1 class="panel-title" id="setup-title-' + index + '" tabindex="-1">' + escapeHtml(title) + '</h1>' +
    '<p class="panel-lead">' + lead + '</p>' +
    '</header>';
}

interface FieldOptions {
  id: string;
  label: string;
  hint?: string;
  /** Правый слот заголовка: кнопка «вставить», бейдж состояния и т.п. */
  action?: string;
  error?: string;
  /** id на обёртке `.field` — чтобы условное поле можно было скрыть целиком. */
  wrapId?: string;
  /** Поле скрыто до первого `sync*`-переключения (условные блоки мастера). */
  hidden?: boolean;
}

function fieldShell(o: FieldOptions, control: string): string {
  return (
    '<div class="field"' + (o.wrapId ? ' id="' + o.wrapId + '"' : '') + (o.hidden ? ' hidden' : '') + '>' +
    '<div class="field-top">' +
    '<label class="field-label" for="' + o.id + '">' +
    escapeHtml(o.label) +
    '</label>' +
    (o.action ? '<span class="field-action">' + o.action + '</span>' : '') +
    '</div>' +
    (o.hint ? '<span class="hint" id="' + o.id + '-hint">' + o.hint + '</span>' : '') +
    control +
    (o.error ? '<div class="err" id="' + o.id + '-err">' + escapeHtml(o.error) + '</div>' : '') +
    '</div>'
  );
}

interface TextFieldOptions extends FieldOptions {
  value?: string;
  type?: 'text' | 'password' | 'url' | 'tel' | 'time';
  placeholder?: string;
  autocomplete?: string;
  pattern?: string;
  mono?: boolean;
  inputmode?: 'text' | 'numeric' | 'decimal' | 'url' | 'tel';
}

function textField(o: TextFieldOptions): string {
  const describedBy = o.hint ? ` aria-describedby="${o.id}-hint"` : '';
  const cls = o.mono ? 'input num' : 'input';
  const control =
    '<input class="' + cls + '" id="' + o.id + '" name="' + o.id + '"' +
    ` type="${o.type ?? 'text'}"` +
    attr('value', o.value ?? '') +
    attr('placeholder', o.placeholder) +
    attr('autocomplete', o.autocomplete) +
    attr('pattern', o.pattern) +
    attr('inputmode', o.inputmode) +
    attr('data-error', o.error ? o.id + '-err' : undefined) +
    describedBy +
    '>';
  return fieldShell(o, control);
}

interface NumberFieldOptions extends FieldOptions {
  value?: number;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  placeholder?: string;
}

function numberField(o: NumberFieldOptions): string {
  const describedBy = o.hint ? ` aria-describedby="${o.id}-hint"` : '';
  const control =
    '<input class="input num" id="' + o.id + '" name="' + o.id + '" type="number"' +
    numAttr('min', o.min) +
    numAttr('max', o.max) +
    numAttr('step', o.step) +
    attr('value', o.value) +
    attr('placeholder', o.placeholder) +
    attr('data-error', o.error ? o.id + '-err' : undefined) +
    describedBy +
    '>';
  return fieldShell(o, control);
}

interface SelectOption {
  value: string;
  label: string;
}

interface SelectFieldOptions extends FieldOptions {
  value: string;
  options: SelectOption[];
}

function selectField(o: SelectFieldOptions): string {
  const describedBy = o.hint ? ` aria-describedby="${o.id}-hint"` : '';
  const options = o.options
    .map((opt) => '<option value="' + escapeHtml(opt.value) + '"' + selected(opt.value === o.value) + '>' + escapeHtml(opt.label) + '</option>')
    .join('');
  const control =
    '<select class="input" id="' + o.id + '" name="' + o.id + '"' +
    attr('data-error', o.error ? o.id + '-err' : undefined) +
    describedBy +
    '>' + options + '</select>';
  return fieldShell(o, control);
}

interface TextareaFieldOptions extends FieldOptions {
  value?: string;
  rows?: number;
  placeholder?: string;
}

function textareaField(o: TextareaFieldOptions): string {
  const describedBy = o.hint ? ` aria-describedby="${o.id}-hint"` : '';
  const control =
    '<textarea class="input" id="' + o.id + '" name="' + o.id + '" rows="' + (o.rows ?? 3) + '"' +
    attr('placeholder', o.placeholder) +
    attr('data-error', o.error ? o.id + '-err' : undefined) +
    describedBy +
    '>' + escapeHtml(o.value ?? '') + '</textarea>';
  return fieldShell(o, control);
}

interface SwitchOptions {
  id: string;
  label: string;
  desc?: string;
  checked: boolean;
}

function switchRow(o: SwitchOptions): string {
  return (
    '<label class="switch-row" for="' + o.id + '">' +
    '<span class="switch-text">' +
    '<span class="switch-title" id="' + o.id + '-label">' + escapeHtml(o.label) + '</span>' +
    (o.desc ? '<span class="switch-desc" id="' + o.id + '-desc">' + escapeHtml(o.desc) + '</span>' : '') +
    '</span>' +
    '<input class="switch-input" type="checkbox" id="' + o.id + '" name="' + o.id + '"' +
    ' aria-labelledby="' + o.id + '-label"' + (o.desc ? ' aria-describedby="' + o.id + '-desc"' : '') +
    boolAttr('checked', o.checked) + '>' +
    '</label>'
  );
}

interface PickOptions {
  name: string;
  value: string;
  title: string;
  desc?: string;
  iconName: IconName;
  checked: boolean;
}

function pickOption(o: PickOptions): string {
  const descId = o.name + '-' + o.value + '-hint';
  return (
    '<label class="pick">' +
    '<span class="pick-ico" aria-hidden="true">' + icon(o.iconName) + '</span>' +
    '<span class="pick-body">' +
    '<span class="pick-title">' + escapeHtml(o.title) + '</span>' +
    (o.desc ? '<span class="pick-desc" id="' + descId + '">' + escapeHtml(o.desc) + '</span>' : '') +
    '</span>' +
    '<input class="pick-input" type="radio" name="' + o.name + '" value="' + o.value + '"' +
    ' aria-label="' + escapeHtml(o.title) + '"' + (o.desc ? ' aria-describedby="' + descId + '"' : '') +
    boolAttr('checked', o.checked) + '>' +
    '</label>'
  );
}

interface SectionOptions {
  title: string;
  note?: string;
}

function section(o: SectionOptions, body: string): string {
  return '<section class="section">' +
    '<header class="section-head"><h2 class="section-title">' + escapeHtml(o.title) + '</h2>' +
    (o.note ? '<p class="section-note">' + o.note + '</p>' : '') +
    '</header><div class="section-body">' + body + '</div></section>';
}

function advanced(label: string, body: string): string {
  return '<details class="setup-advanced"><summary>' + escapeHtml(label) + '</summary>' +
    '<div class="setup-advanced-body">' + body + '</div></details>';
}

/**
 * Пресет не хранится в конфигурации, поэтому выбранный по умолчанию вариант
 * восстанавливается по набору включённых модулей, а не всегда «quick».
 */
function inferPreset(cfg: BotConfig): SetupPresetId {
  const playerok = cfg.playerok;
  const modules = [
    playerok.auto_restore_items.sold,
    playerok.auto_restore_items.expired,
    playerok.auto_complete_deals.enabled,
    playerok.auto_bump_items.enabled,
    playerok.auto_withdrawal.enabled,
    playerok.blacklist.auto_refund,
  ];
  if (playerok.auto_complete_deals.enabled && playerok.auto_bump_items.enabled) return 'full-shop';
  if (!modules.some(Boolean)) return 'monitor';
  return 'quick';
}

function presetOptions(activePreset: SetupPresetId): string {
  return '<fieldset class="cards cards--presets"><legend class="ui-sr-only">Пресет автоматизации</legend>' +
    SetupPresetCatalog.PRESETS.map((preset) => pickOption({
      name: 'preset', value: preset.id, title: preset.label.replace(/^[^\p{L}\p{N}]+/u, ''),
      desc: preset.description, iconName: PRESET_ICONS[preset.id], checked: preset.id === activePreset,
    })).join('') + '</fieldset>';
}

function modeOptions(mode: ControlMode): string {
  const modes: Array<{ value: ControlMode; title: string; desc: string }> = [
    { value: 'web', title: 'Веб-панель', desc: 'Управляйте из браузера без Telegram.' },
    { value: 'telegram', title: 'Telegram', desc: 'Управляйте через бота. Веб-панель не запустится.' },
    { value: 'both', title: 'Веб-панель и Telegram', desc: 'Оба способа управления будут доступны.' },
  ];
  return '<fieldset class="cards"><legend class="ui-sr-only">Канал управления</legend>' +
    modes.map((option) => pickOption({ ...option, name: 'controlMode',
      iconName: MODE_ICONS[option.value], checked: option.value === mode,
    })).join('') + '</fieldset>';
}

function stepMode(input: SetupPanelInput): string {
  const { activeProfile, profiles } = input;
  const knownProfiles = profiles.length > 0 ? 'Доступные профили: ' + escapeHtml(profiles.join(', ')) + '.' : '';
  const profile = textField({
    id: 'profile',
    label: 'Имя профиля',
    value: activeProfile,
    pattern: '[a-zA-Z0-9_\\-]+',
    autocomplete: 'off',
    hint: knownProfiles || '<code class="inline">default</code> — основной профиль.',
    error: 'Только латинские буквы, цифры, «-» и «_».',
  });

  const notes = '<ul class="mode-notes">' +
    '<li>' + icon('layers') + '<span>Можно вернуться к любому шагу — введённые данные останутся в форме.</span></li>' +
    '<li>' + icon('lock') + '<span>Мастер запишет изменения только после сохранения.</span></li>' +
    '</ul>';

  return panelOpen(0, 'mode', 'Режим работы', 'Выберите, где будете управлять PlayerOK. Telegram подключать необязательно.') +
    '<div class="setup-columns">' +
    section({ title: 'Канал управления' }, modeOptions(input.controlMode)) +
    '<div class="setup-stack">' +
    section({ title: 'Профиль', note: 'У каждого профиля свой набор настроек.' }, profile) +
    section({ title: 'Перед началом' }, notes) +
    '</div></div></section>';
}

/* ------------------------------------------------------------------ */
/* Шаг 2. PlayerOK и антибот                                          */
/* ------------------------------------------------------------------ */
function stepPlayerok(input: SetupPanelInput): string {
  const { config: cfg } = input;
  const api = cfg.playerok.api;
  const cookies = textareaField({
    id: 'playerokCookies',
    label: 'Cookies сессии',
    rows: 3,
    placeholder: 'Данные сессии',
    hint: 'Поддерживаются Header String, JSON и cURL. Если сессия уже сохранена, оставьте поле пустым, чтобы её не менять.',
    action:
      '<button type="button" class="btn btn--quiet" id="paste-cookies-btn">' + icon('terminal') + 'Вставить из буфера</button>',
  });

  const cookiesStatus =
    '<span class="badge' + (api.cookies ? ' badge--ok' : '') + '" id="cookie-status-pill"' + (api.cookies ? ' data-saved="true"' : '') + '>' +
    icon(api.cookies ? 'check' : 'alert') +
    (api.cookies ? 'Cookies сохранены' : 'Не заданы') +
    '</span>';

  const connectionOptions =
    textField({
      id: 'playerokProxy',
      label: 'Прокси для PlayerOK',
      value: api.proxy,
      placeholder: 'user:pass@1.2.3.4:8080',
      autocomplete: 'off',
      hint: 'Необязательно: <code class="inline">ip:port</code> или <code class="inline">user:pass@ip:port</code>.',
    }) +
    numberField({
      id: 'requestsTimeout',
      label: 'Таймаут запросов, секунды',
      value: api.requests_timeout,
      min: 5,
      max: 300,
      step: 1,
      hint: 'Сколько ждать ответа PlayerOK до ошибки.',
      error: 'Целое число от 5 до 300 секунд.',
    });

  const sessionBody =
    '<div class="field-top">' + cookiesStatus + '</div>' + cookies +
    '<div class="actions">' +
    '<button type="button" class="btn" id="test-cookies-btn">' + icon('plug') + '<span id="test-cookies-label">Проверить подключение</span></button>' +
    '<span class="note">Проверка не изменяет данные аккаунта.</span>' +
    '</div>' +
    '<div class="banner" id="cookie-test-result" role="status"></div>';

  const antibotVisible = api.antibot.enabled && api.antibot.mode !== 'off';
  // Что реально попадёт в цепочку: явный список провайдеров либо умолчания адаптера.
  const activeProviders = resolveSetupAntibotProviders(api.antibot);
  const browserProviderOn = activeProviders.includes('browser');
  const flareSolverrOn = activeProviders.includes('flaresolverr');
  const antibotFields =
    '<div id="antibot-fields"' + (antibotVisible ? '' : ' hidden') + '>' +
    selectField({
      id: 'antibotMode',
      label: 'Режим обхода',
      value: api.antibot.mode,
      options: [
        { value: 'auto', label: 'auto — прямой HTTP, обход только при 403 / bot-check' },
        { value: 'always', label: 'always — сразу через провайдеров обхода' },
        { value: 'off', label: 'off — выключить обход' },
      ],
    }) +
    '<div class="grid-2">' +
    textField({
      id: 'antibotImpersonate',
      label: 'Профиль отпечатка (impersonate)',
      value: api.antibot.impersonate,
      placeholder: 'пусто = безопасная ротация',
      autocomplete: 'off',
      error: 'Только строчные латинские буквы, цифры, «-» и «_» (до 32 символов).',
    }) +
    textField({
      id: 'antibotPython',
      label: 'Python для sidecar',
      value: api.antibot.python,
      placeholder: 'пусто = автопоиск venv / python3',
      autocomplete: 'off',
    }) +
    '</div>' +
    numberField({
      id: 'antibotPort',
      label: 'Порт sidecar',
      value: api.antibot.port,
      min: 0,
      max: 65535,
      step: 1,
      hint: 'Слушает только loopback. <code class="inline">0</code> — свободный порт выбирается автоматически.',
      error: 'Целое число от 0 до 65535 (0 = авто).',
    }) +
    '<div class="switch-grid" id="antibot-providers">' +
    switchRow({
      id: 'antibotProviderCurlCffi',
      label: 'curl-cffi',
      desc: 'Локальный python-sidecar с TLS-отпечатком Chrome',
      checked: activeProviders.includes('curl-cffi'),
    }) +
    switchRow({
      id: 'antibotProviderBrowser',
      label: 'Браузер (Chrome)',
      desc: 'Headless Chrome проходит JS-челлендж по CDP',
      checked: browserProviderOn,
    }) +
    switchRow({
      id: 'antibotProviderFlareSolverr',
      label: 'FlareSolverr',
      desc: 'Внешний решатель челленджей',
      checked: flareSolverrOn,
    }) +
    '</div>' +
    '<span class="hint" id="antibot-providers-hint">Провайдеры пробуются по порядку: curl-cffi → браузер → FlareSolverr; ' +
    'прямой HTTP — последний рубеж, когда обход не сработал.</span>' +
    textField({
      id: 'antibotBrowserChrome',
      label: 'Путь к Chrome',
      value: api.antibot.browser.chrome,
      placeholder: 'пусто = автопоиск Chrome',
      autocomplete: 'off',
      wrapId: 'antibot-browser-fields',
      hidden: !browserProviderOn,
      hint: 'Пусто — <code class="inline">PKH_ANTIBOT_CHROME</code> → <code class="inline">PKH_CHROME</code> → системные пути. ' +
        'Провайдера можно выключить тумблером выше.',
      error: 'Путь должен быть без переводов строк и управляющих символов (до 512).',
    }) +
    textField({
      id: 'antibotFlareSolverrUrl',
      label: 'Адрес FlareSolverr',
      value: api.antibot.flaresolverr.url,
      placeholder: 'http://127.0.0.1:8191',
      type: 'url',
      autocomplete: 'off',
      wrapId: 'antibot-flaresolverr-fields',
      hidden: !flareSolverrOn,
      hint: 'Пусто — env <code class="inline">PKH_ANTIBOT_FLARESOLVERR_URL</code>. Сервис должен быть запущен: ' +
        '<code class="inline">docker run -p 8191:8191 ghcr.io/flaresolverr/flaresolverr</code>.',
      error: 'Ожидается http(s)-адрес без пробелов.',
    }) +
    numberField({
      id: 'antibotMaxAttempts',
      label: 'Попыток провайдеров на запрос',
      value: api.antibot.max_attempts,
      min: 0,
      max: 8,
      step: 1,
      hint: '<code class="inline">0</code> — пробовать всех провайдеров цепочки по порядку; ' +
        '<code class="inline">1</code> — только первого доступного.',
      error: 'Целое число от 0 до 8 (0 = все).',
    }) +
    '</div>';

  const antibotBody =
    switchRow({
      id: 'antibotEnabled',
      label: 'Антибот (DDoS-Guard) включён',
      desc: 'Выключение возвращает прямые HTTP-запросы из Node',
      checked: api.antibot.enabled,
    }) +
    antibotFields;

  return (
    panelOpen(1, 'playerok', 'Подключение к PlayerOK', 'Добавьте данные сессии и проверьте подключение. Для локального пробного запуска этот шаг можно пропустить.') +
    section({ title: 'Сессия PlayerOK', note: 'Cookies дают доступ к аккаунту. Не отправляйте их в чаты и не публикуйте.' }, sessionBody) +
    advanced('Дополнительные параметры подключения',
      section({ title: 'Запросы' }, connectionOptions) + section({ title: 'Антибот (DDoS-Guard)' }, antibotBody)) +
    '</section>'
  );
}

/* ------------------------------------------------------------------ */
/* Шаг 3. Telegram                                                    */
/* ------------------------------------------------------------------ */
function stepTelegram(input: SetupPanelInput): string {
  const { config: cfg } = input;
  const tg = cfg.telegram;
  const telegramOn = input.controlMode !== 'web';

  const body =
    '<div class="banner is-warn" id="tg-disabled-notice"' + (telegramOn ? ' hidden' : '') + '>' +
    '<div class="banner-row"><span class="banner-ico">' + icon('alert') + '</span><div>' +
    '<p class="banner-title">Telegram отключён выбранным режимом</p>' +
    '<p class="banner-body">Вы выбрали веб-панель. Чтобы подключить Telegram, измените режим на первом шаге.</p>' +
    '</div></div></div>' +
    '<div id="tg-fields"' + (telegramOn ? '' : ' hidden') + '>' +
    textField({
      id: 'telegramToken',
      label: 'Telegram Bot Token',
      type: 'password',
      autocomplete: 'off',
      pattern: '\\d{7,12}:[A-Za-z0-9_\\-]{35}',
      placeholder: tg.api.token ? 'Уже сохранён — оставьте пустым, чтобы не менять' : '123456789:ABCdef…',
      hint: 'Создайте бота у <strong>@BotFather</strong> командой <code class="inline">/newbot</code>. Пустое поле сохраняет текущий токен.',
      action: '<span class="badge' + (tg.api.token ? ' badge--ok' : '') + '">' + icon(tg.api.token ? 'check' : 'alert') + (tg.api.token ? 'Токен сохранён' : 'Не задан') + '</span>',
      error: 'Ожидается токен вида: цифры, двоеточие и 35 символов.',
    }) +
    '<div class="grid-2">' +
    textField({
      id: 'telegramApiUrl',
      label: 'Кастомный Telegram API URL',
      value: tg.api.custom_api_url,
      placeholder: 'https://tg-proxy.workers.dev',
      hint: 'Необязательно: Cloudflare Worker или self-hosted Bot API, если api.telegram.org недоступен.',
      error: 'Ожидается http(s)-URL.',
    }) +
    textField({
      id: 'telegramProxy',
      label: 'Прокси для Telegram',
      value: tg.api.proxy,
      placeholder: 'user:pass@1.2.3.4:8080',
      autocomplete: 'off',
      hint: '<code class="inline">ip:port</code> или <code class="inline">user:pass@ip:port</code>.',
      error: 'Некорректный формат прокси.',
    }) +
    '</div>' +
    '<div class="grid-2">' +
    textField({
      id: 'botPassword',
      label: 'Пароль бота',
      type: 'password',
      autocomplete: 'new-password',
      placeholder: 'пусто = без пароля',
      hint: 'Дополнительный пароль для входа владельца в бота. Хранится в секретах.',
    }) +
    textField({
      id: 'chatId',
      label: 'Chat ID для уведомлений',
      value: String(cfg.playerok.notifications.chat_id ?? ''),
      placeholder: '123456789 или -1001234567890',
      inputmode: 'text',
      hint: 'Куда бот пишет о сделках и сделках с проблемой. Можно <code class="inline">@channel</code>, если бот админ канала.',
      error: 'Ожидается числовой chat_id или @username.',
    }) +
    '</div>' +
    '<div class="actions">' +
    '<button type="button" class="btn btn--ghost" id="test-tg-btn">' + icon('plug') + '<span id="test-tg-label">Проверить подключение</span></button>' +
    '</div>' +
    '<div class="banner" id="tg-test-result" role="status"></div>' +
    '</div>';

  return (
    panelOpen(2, 'telegram', 'Подключение Telegram', 'Задайте токен бота и чат для уведомлений, если выбрали Telegram как канал управления.') +
    section({ title: 'Бот и доступ', note: 'Токен и пароль бота уходят в секреты, chat_id — в <code class="inline">settings.yaml</code>.' }, body) +
    '</section>'
  );
}

/* ------------------------------------------------------------------ */
/* Шаг 4. Автоматизация                                               */
/* ------------------------------------------------------------------ */
function stepAutomation(input: SetupPanelInput): string {
  const { config: cfg } = input;
  const p = cfg.playerok;
  const bump = p.auto_bump_items;
  const night = bump.night;
  const wd = p.auto_withdrawal;

  const restore =
    '<div class="switch-grid">' +
    switchRow({ id: 'autoRestoreSold', label: 'Проданные', desc: 'Возвращать товар в продажу после сделки', checked: p.auto_restore_items.sold }) +
    switchRow({ id: 'autoRestoreExpired', label: 'Истёкшие', desc: 'Поднимать объявления с истёкшим сроком', checked: p.auto_restore_items.expired }) +
    switchRow({ id: 'autoRestoreRecreate', label: 'Пересоздавать', desc: 'Новый item вместо восстановления старого', checked: p.auto_restore_items.recreate }) +
    switchRow({ id: 'autoRestoreAll', label: 'Все товары', desc: 'Без фильтра по типу публикации', checked: p.auto_restore_items.all }) +
    switchRow({ id: 'autoRestoreFree', label: 'Только free', desc: 'Free-публикации', checked: p.auto_restore_items.free }) +
    switchRow({ id: 'autoRestorePremium', label: 'Только premium', desc: 'Premium-публикации', checked: p.auto_restore_items.premium }) +
    '</div>' +
    selectField({
      id: 'autoRestorePublishStatus',
      label: 'Статус публикации при восстановлении',
      value: p.auto_restore_items.publish_status,
      options: [
        { value: 'last', label: 'last — как у последнего объявления' },
        { value: 'free', label: 'free — всегда free' },
        { value: 'premium', label: 'premium — всегда premium' },
      ],
      hint: 'Применяется, когда <code class="inline">all</code> выключен и восстановление идёт по типу публикации.',
    });

  const complete =
    '<div class="switch-grid">' +
    switchRow({ id: 'autoCompleteEnabled', label: 'Автоподтверждение сделок', desc: 'Подтверждать выдачу после отправки товара', checked: p.auto_complete_deals.enabled }) +
    switchRow({ id: 'autoCompleteAll', label: 'Все сделки', desc: 'Не фильтровать по типу товара', checked: p.auto_complete_deals.all }) +
    '</div>';

  const bumpBody =
    switchRow({ id: 'autoBumpEnabled', label: 'Автоподнятие включено', desc: 'Периодически поднимать объявления в поиске', checked: bump.enabled }) +
    '<div id="bump-fields"' + (bump.enabled ? '' : ' hidden') + '>' +
    selectField({
      id: 'autoBumpMode',
      label: 'Стратегия',
      value: bump.mode,
      options: [
        { value: 'interval', label: 'interval — по таймеру' },
        { value: 'position', label: 'position — по позиции в поиске' },
      ],
    }) +
    '<div class="grid-2">' +
    numberField({ id: 'autoBumpInterval', wrapId: 'autoBumpInterval-wrap', label: 'Интервал, секунды', value: bump.interval, min: 60, max: 604800, step: 60, hint: 'Используется в режиме <code class="inline">interval</code>. 3600 = каждый час.', error: 'Целое число от 60 до 604800.' }) +
    numberField({ id: 'autoBumpPosition', wrapId: 'autoBumpPosition-wrap', label: 'Целевая позиция', value: bump.position, min: 0, max: 10000, step: 1, hint: 'Используется в режиме <code class="inline">position</code>: поднимать, если позиция хуже указанной.', error: 'Целое число от 0 до 10000.' }) +
    '</div>' +
    '<div class="grid-2">' +
    numberField({ id: 'autoBumpCooldown', label: 'Кулдаун, секунды', value: bump.cooldown, min: 0, max: 86400, step: 30, hint: 'Минимальная пауза между поднятиями одного товара.', error: 'Целое число от 0 до 86400.' }) +
    numberField({ id: 'autoBumpCheckInterval', label: 'Проверка позиций, секунды', value: bump.check_interval, min: 10, max: 86400, step: 10, hint: 'Как часто пересчитывать позиции в поиске.', error: 'Целое число от 10 до 86400.' }) +
    '</div>' +
    switchRow({ id: 'autoBumpAll', label: 'Поднимать все товары', desc: 'Иначе только привязанные к автоматизации', checked: bump.all }) +
    '<div class="divider"></div>' +
    switchRow({ id: 'autoBumpNightEnabled', label: 'Ночной режим', desc: 'Другая частота и позиция в заданном окне', checked: night.enabled }) +
    '<div id="night-fields"' + (night.enabled ? '' : ' hidden') + '>' +
    '<div class="grid-2">' +
    numberField({ id: 'autoBumpNightInterval', label: 'Ночной интервал, секунды', value: night.interval, min: 60, max: 604800, step: 60, hint: '14400 = каждые 4 часа.', error: 'Целое число от 60 до 604800.' }) +
    numberField({ id: 'autoBumpNightPosition', label: 'Ночная позиция', value: night.position, min: 0, max: 10000, step: 1, error: 'Целое число от 0 до 10000.' }) +
    '</div>' +
    '<div class="grid-2">' +
    textField({ id: 'autoBumpNightFrom', label: 'Ночь с', type: 'time', value: night.time_from, hint: 'Начало ночного окна (локальное время).', error: 'Формат ЧЧ:ММ.' }) +
    textField({ id: 'autoBumpNightTo', label: 'Ночь до', type: 'time', value: night.time_to, hint: 'Конец ночного окна; окно может переходить через полночь.', error: 'Формат ЧЧ:ММ.' }) +
    '</div>' +
    '</div>' +
    '</div>';

  const withdrawalBody =
    switchRow({ id: 'withdrawalEnabled', label: 'Автовывод включён', desc: 'Запрашивать вывод средств по расписанию', checked: wd.enabled }) +
    '<div id="withdrawal-fields"' + (wd.enabled ? '' : ' hidden') + '>' +
    '<div class="grid-2">' +
    numberField({ id: 'withdrawalInterval', label: 'Интервал, секунды', value: wd.interval, min: 300, max: 2592000, step: 300, hint: '86400 = раз в сутки.', error: 'Целое число от 300 до 2592000.' }) +
    selectField({
      id: 'withdrawalType',
      label: 'Реквизиты',
      value: wd.credentials_type,
      options: [
        { value: '', label: 'Не выбраны (аккаунт по умолчанию)' },
        { value: 'card', label: 'Банковская карта' },
        { value: 'sbp', label: 'СБП' },
        { value: 'usdt', label: 'USDT' },
      ],
    }) +
    '</div>' +
    '<div id="withdrawal-card-fields"' + (wd.enabled && wd.credentials_type === 'card' ? '' : ' hidden') + '>' +
    textField({ id: 'withdrawalCardId', label: 'ID карты', value: wd.card_id, placeholder: 'идентификатор карты в PlayerOK', autocomplete: 'off', hint: 'Не номер карты в открытом виде, а id сохранённых реквизитов PlayerOK.', error: 'Укажите ID карты.' }) +
    '</div>' +
    '<div id="withdrawal-sbp-fields"' + (wd.enabled && wd.credentials_type === 'sbp' ? '' : ' hidden') + '>' +
    '<div class="grid-2">' +
    textField({ id: 'withdrawalSbpBankId', label: 'Банк СБП', value: wd.sbp_bank_id, placeholder: 'например, sberbank', autocomplete: 'off', error: 'Укажите идентификатор банка.' }) +
    textField({ id: 'withdrawalSbpPhone', label: 'Телефон СБП', type: 'tel', value: wd.sbp_phone_number, placeholder: '+7 900 000-00-00', autocomplete: 'tel', error: 'Ожидается номер телефона.' }) +
    '</div>' +
    '</div>' +
    '<div id="withdrawal-usdt-fields"' + (wd.enabled && wd.credentials_type === 'usdt' ? '' : ' hidden') + '>' +
    textField({ id: 'withdrawalUsdtAddress', label: 'USDT-адрес (TRC20)', value: wd.usdt_address, placeholder: 'T…', autocomplete: 'off', mono: true, error: 'Ожидается адрес USDT TRC20 (34 символа, начинается с T).' }) +
    '</div>' +
    '</div>';

  const blacklist =
    switchRow({ id: 'blacklistAutoRefund', label: 'Автовозврат покупателям из ЧС', desc: 'Сделка возвращается сразу после создания', checked: p.blacklist.auto_refund });

  return (
    panelOpen(3, 'automation', 'Автоматизация', 'Начните с пресета или настройте отдельные модули вручную.') +
    section({ title: 'Пресет', note: 'Применяется к форме сразу, но сохраняется только вместе с остальными настройками.' }, presetOptions(inferPreset(cfg))) +
    advanced('Настроить отдельные модули',
      section({ title: 'Автовосстановление', note: 'Возврат товаров в продажу после сделки или по сроку.' }, restore) +
    section({ title: 'Автоподтверждение сделок', note: 'Подтверждение выдачи без ручного клика.' }, complete) +
    section({ title: 'Автоподнятие', note: 'Расписание и ночное окно.' }, bumpBody) +
    section({ title: 'Автовывод', note: 'Расписание выводов и тип реквизитов.' }, withdrawalBody) +
    section({ title: 'Чёрный список', note: 'Поведение с покупателями из ЧС.' }, blacklist)) +
    '</section>'
  );
}

/* ------------------------------------------------------------------ */
/* Шаг 5. Уведомления и качество                                      */
/* ------------------------------------------------------------------ */
function stepNotifications(input: SetupPanelInput): string {
  const { config: cfg } = input;
  const n = cfg.playerok.notifications;
  const events: Array<[string, string, string]> = [
    ['notifNewUserMessage', 'new_user_message', 'Новое сообщение покупателя'],
    ['notifNewSystemMessage', 'new_system_message', 'Системное сообщение'],
    ['notifNewDeal', 'new_deal', 'Новая сделка'],
    ['notifNewReview', 'new_review', 'Новый отзыв'],
    ['notifNewProblem', 'new_problem', 'Проблема в сделке'],
    ['notifDealStatusChanged', 'deal_status_changed', 'Смена статуса сделки'],
    ['notifItemRestored', 'item_restored', 'Товар восстановлен'],
    ['notifItemBumped', 'item_bumped', 'Товар поднят'],
    ['notifWithdrawalRequested', 'withdrawal_requested', 'Запрошен вывод'],
  ];

  const notifBody =
    switchRow({ id: 'notificationsEnabled', label: 'Уведомления включены', desc: 'События уходят в Telegram, если он настроен', checked: n.enabled }) +
    '<div id="notif-events"' + (n.enabled ? '' : ' hidden') + '><div class="switch-grid">' +
    events
      .map(([id, key, label]) =>
        switchRow({
          id,
          label,
          checked: Boolean(n.events[key as keyof typeof n.events]),
        }),
      )
      .join('') +
    '</div></div>';

  const qualityBody =
    switchRow({ id: 'watermarkEnabled', label: 'Водяной знак в сообщениях', desc: 'Подпись в конце текста от бота', checked: cfg.playerok.watermark.enabled }) +
    '<div id="watermark-fields"' + (cfg.playerok.watermark.enabled ? '' : ' hidden') + '>' +
    textField({ id: 'watermarkValue', label: 'Текст подписи', value: cfg.playerok.watermark.value, placeholder: '©️ PlayerOK Harness', hint: 'До 120 символов. Применяется ко всем исходящим сообщениям бота.' }) +
    '</div>' +
    '<div class="divider"></div>' +
    switchRow({ id: 'readChat', label: 'Читать чат', desc: 'Бот отвечает на сообщения и команды', checked: cfg.playerok.read_chat });

  const opsBody =
    '<div class="switch-grid">' +
    switchRow({ id: 'autoUpdate', label: 'Автообновление', desc: 'Проверять обновления при старте', checked: cfg.updates.auto_update }) +
    switchRow({ id: 'updateNotify', label: 'Уведомлять об обновлениях', desc: 'Сообщать в Telegram', checked: cfg.updates.notify }) +
    '</div>' +
    '<div class="grid-2">' +
    selectField({
      id: 'logFormat',
      label: 'Формат логов',
      value: cfg.logs.format,
      options: [
        { value: 'text', label: 'Читаемый текст' },
        { value: 'json', label: 'Структурный JSON (pino)' },
      ],
      hint: 'JSON удобен для Docker / Grafana / Loki.',
    }) +
    numberField({ id: 'logsMaxFileSize', label: 'Максимальный размер лога, КБ', value: cfg.logs.max_file_size, min: 16, max: 1048576, step: 16, hint: 'Ротация после достижения размера. 512 КБ по умолчанию.', error: 'Целое число от 16 до 1048576 КБ.' }) +
    '</div>';

  return (
    panelOpen(4, 'notify', 'Уведомления и сообщения', 'Выберите события, правила обработки сообщений и формат журналов.') +
    section({ title: 'События', note: 'Девять независимых триггеров; chat_id задаётся на шаге 3.' }, notifBody) +
    section({ title: 'Водяной знак и чат', note: 'Подпись сообщений и реакция на входящие.' }, qualityBody) +
    section({ title: 'Обновления и логи', note: 'Служебные параметры рантайма.' }, opsBody) +
    '</section>'
  );
}

/* ------------------------------------------------------------------ */
/* Шаг 6. Система                                                     */
/* ------------------------------------------------------------------ */
function stepSystem(input: SetupPanelInput): string {
  const { config: cfg } = input;

  const storage = selectField({
    id: 'storageBackend',
    label: 'Хранилище данных',
    value: cfg.storage.backend,
    options: [
      { value: 'sqlite', label: 'SQLite WAL (рекомендуется)' },
      { value: 'json', label: 'JSON-файлы' },
    ],
    hint: 'SQLite использует встроенный в Node 22 <code class="inline">node:sqlite</code> и даёт ACID-транзакции; JSON проще для ручной правки.',
  });

  const plugins =
    switchRow({ id: 'strictPluginIntegrity', label: 'Строгая проверка SHA-256 плагинов', desc: 'Отклонять плагины с несовпадением хеша', checked: cfg.plugins.strict_integrity }) +
    textareaField({
      id: 'trustedPlugins',
      label: 'Доверенные плагины',
      rows: 4,
      value: cfg.plugins.trusted.join('\n'),
      placeholder: '@pkh/plugin-automation\n@pkh/plugin-analytics',
      hint: 'По одному идентификатору в строке. Пустой список = доверять только подписанным встроенным плагинам.',
      error: 'По одному идентификатору плагина в строке.',
    });

  const webBody =
    switchRow({ id: 'webEnabled', label: 'Веб-панель включена', desc: 'HTTP-сервер админки и дашборда', checked: cfg.web.enabled }) +
    '<div id="web-fields"' + (cfg.web.enabled ? '' : ' hidden') + '>' +
    '<div class="grid-2">' +
    textField({ id: 'webHost', label: 'Хост', value: cfg.web.host, placeholder: '127.0.0.1', autocomplete: 'off', hint: '<code class="inline">127.0.0.1</code> — только локально; <code class="inline">0.0.0.0</code> требует токен.', error: 'Ожидается IP или имя хоста.' }) +
    numberField({ id: 'webPort', label: 'Порт', value: cfg.web.port, min: 0, max: 65535, step: 1, hint: 'Целое от 0 до 65535. <code class="inline">0</code> — свободный порт.', error: 'Укажите корректный порт от 0 до 65535.' }) +
    '</div>' +
    textField({
      id: 'webToken',
      label: 'Токен доступа',
      autocomplete: 'off',
      placeholder: cfg.web.token ? 'Уже задан — оставьте пустым, чтобы сохранить' : 'Пусто = доступ без токена (только localhost)',
      hint: 'Обязателен при доступе извне. Сохраняется в секреты, в <code class="inline">settings.yaml</code> не попадает.',
      action: '<button type="button" class="btn btn--quiet" id="gen-token-btn">' + icon('refresh') + 'Сгенерировать</button>',
    }) +
    '<p class="note" id="web-token-status" role="status"></p>' +
    switchRow({ id: 'webSecureCookie', label: 'Secure-cookie', desc: 'Ставить флаг Secure у сессионной cookie (нужен HTTPS)', checked: cfg.web.secure_cookie }) +
    '</div>';

  return (
    panelOpen(5, 'system', 'Системные настройки', 'Настройте хранилище, расширения и доступ к веб-панели.') +
    section({ title: 'Хранилище', note: 'Куда бот пишет состояние, кэш сделок и идемпотентность.' }, storage) +
    section({ title: 'Плагины', note: 'Целостность и список доверенных расширений.' }, plugins) +
    section({ title: 'Веб-панель', note: 'Настройки доступа к рабочей панели.' }, webBody) +
    '</section>'
  );
}

/* ------------------------------------------------------------------ */
/* Шаг 7. Проверка                                                    */
/* ------------------------------------------------------------------ */
function stepReview(): string {
  return (
    panelOpen(6, 'review', 'Проверка и сохранение', 'Проверьте профиль и параметры перед записью.') +
    '<dl class="summary-grid" id="summary-grid"></dl>' +
    '<div class="banner" id="save-status" role="status"></div>' +
    '<div class="callout">' + icon('alert') +
    '<div>Настройки и секреты сохраняются раздельно. Затем можно закрыть эту вкладку и запустить приложение командой <code class="inline">pkh start</code>.</div></div>' +
    '</section>'
  );
}

/** Все семь панелей в порядке шагов (индексы 0..6). */
export function renderSetupPanels(input: SetupPanelInput): string {
  return [
    stepMode(input),
    stepPlayerok(input),
    stepTelegram(input),
    stepAutomation(input),
    stepNotifications(input),
    stepSystem(input),
    stepReview(),
  ].join('\n');
}
