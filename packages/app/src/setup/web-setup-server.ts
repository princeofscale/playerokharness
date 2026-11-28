import crypto from 'node:crypto';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AccessService,
  Context,
  isCookiesValid,
  isProxyValid,
  isTgTokenValid,
  normalizeCookieInput,
  StorageService,
} from '@pkh/core';
import { buildAntibotOptions } from './antibot-options.js';
import { SetupConnectionTester } from './connection-tester.js';
import {
  applyAntibotInput,
  isSetupAntibotBypassProvider,
  isSetupAntibotProvider,
  normalizeAntibotProviders,
  SetupPresetCatalog,
  type SetupAntibotInput,
  type SetupFormInput,
} from './presets.js';
import { renderWebSetupStudio } from './web-setup-render.js';

/** `chat_id` — числовой id (включая -100… для каналов) либо @username канала. */
const CHAT_ID_PATTERN = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;
/**
 * Профиль TLS-отпечатка curl_cffi: chrome, chrome124, chrome120, safari…
 * Без флага `i`: сообщение об ошибке обещает строчные буквы, и `Chrome124`
 * действительно не найдётся в curl_cffi — валидация не должна его пропускать.
 */
const IMPERSONATE_PATTERN = /^[a-z][a-z0-9_-]{1,31}$/;
/** Время суток, которое ждут планировщики авто-поднятия. */
const TIME_OF_DAY_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
/** Телефон СБП: цифры, допускается ведущий «+». */
const PHONE_PATTERN = /^\+?\d{10,15}$/;
/** USDT TRC20: base58, 34 символа, начинается с T. */
const USDT_ADDRESS_PATTERN = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;
/** Идентификатор плагина: @scope/name, имя пакета либо путь вида pkh.plugin. */
const PLUGIN_ID_PATTERN = /^[A-Za-z0-9@][A-Za-z0-9@/._-]{0,79}$/;
/** Хост веб-панели: IPv4, IPv6 в скобках или DNS-имя. */
const HOST_PATTERN = /^\[?[A-Za-z0-9.:_-]{1,253}\]?$/;
/** Токен веб-панели: без пробелов, разумная длина. */
const WEB_TOKEN_PATTERN = /^\S{8,128}$/;
/** Девять событий `playerok.notifications.events` из `BotConfigSchema`. */
const NOTIFICATION_EVENTS = [
  'new_user_message',
  'new_system_message',
  'new_deal',
  'new_review',
  'new_problem',
  'deal_status_changed',
  'item_restored',
  'item_bumped',
  'withdrawal_requested',
] as const;

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim().length === 0;
}

function isAntibotMode(value: string): boolean {
  return value === 'off' || value === 'auto' || value === 'always';
}

/** Кастомный Bot API URL: http(s), без пробелов и управляющих символов. */
function isCustomApiUrlValid(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value);
}

/** Путь к интерпретатору: без переводов строк и управляющих символов. */
function isPlainPath(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export interface WebSetupServerOptions {
  dataDir: string;
  profile?: string;
  host?: string;
  port?: number;
  /** Optional callback triggered when the user saves configuration successfully. */
  onCompleted?: (result: WebSetupCompletedResult) => void;
}

export interface WebSetupCompletedResult {
  settingsPath: string;
  credentialsPath: string;
  profilePatchPath?: string;
  ownerCode: string;
  profile: string;
}

/** Local browser setup and CSRF-protected validation and persistence. */
export class WebSetupServer {
  private readonly host: string;
  private readonly port: number;
  private readonly dataDir: string;
  private readonly profile?: string;
  private readonly csrfToken = crypto.randomBytes(24).toString('base64url');
  private readonly onCompleted?: (result: WebSetupCompletedResult) => void;
  private server: Server | null = null;
  private boundPort: number | null = null;

  constructor(options: WebSetupServerOptions) {
    this.dataDir = options.dataDir;
    this.profile = options.profile;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 8788;
    this.onCompleted = options.onCompleted;
  }

  public get url(): string | null {
    return this.boundPort === null ? null : `http://${this.host}:${this.boundPort}`;
  }

  public async start(): Promise<string> {
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (addr && typeof addr === 'object') {
      this.boundPort = (addr as AddressInfo).port;
    }
    return this.url!;
  }

  public async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundPort = null;
    if (!server || !server.listening) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async withCoreContext<T>(fn: (ctx: Context) => Promise<T> | T): Promise<T> {
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: this.dataDir, profile: this.profile });
    await ctx.use(AccessService);
    try {
      return await fn(ctx);
    } finally {
      await ctx.fiber.dispose();
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const pathname = (req.url ?? '/').split('?')[0];

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');

    try {
      res.setHeader('Cache-Control', 'no-store');

      if (req.method === 'GET' && pathname === '/') {
        const nonce = crypto.randomBytes(16).toString('base64');
        res.setHeader(
          'Content-Security-Policy',
          `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-${nonce}'; connect-src 'self'`,
        );
        const snapshot = await this.withCoreContext((ctx) => ({
          config: ctx.storage.getConfig(),
          profiles: ctx.storage.configManager.profiles.listProfiles(),
          activeProfile: ctx.storage.configManager.activeProfile ?? 'default',
        }));
        const html = renderWebSetupStudio({
          config: snapshot.config,
          activeProfile: snapshot.activeProfile,
          profiles: snapshot.profiles,
          csrfToken: this.csrfToken,
          nonce,
        });
        this.send(res, 200, 'text/html; charset=utf-8', html);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/test-cookies') {
        const rawBody = await this.readBody(req, 64 * 1024);
        const body = JSON.parse(rawBody) as {
          csrfToken?: string;
          cookies?: string;
          proxy?: string;
          /** Настройки antibot из формы: проверка до сохранения должна их учитывать. */
          antibot?: SetupAntibotInput;
        };
        if (!body.csrfToken || body.csrfToken !== this.csrfToken) {
          this.sendJson(res, 403, { ok: false, error: 'Недействительный CSRF-токен сессии' });
          return;
        }
        // The setup form may be filled before anything was saved, so the stored config
        // doubles as the source of both saved cookies and the antibot settings.
        const stored = await this.withCoreContext((ctx) => ctx.storage.getConfig());
        let cookies = body.cookies?.trim() ?? '';
        let proxy = body.proxy?.trim() ?? '';
        if (!cookies) {
          cookies = stored.playerok.api.cookies;
          if (!proxy) proxy = stored.playerok.api.proxy;
        }
        // Проверка до сохранения должна пробовать ровно тех провайдеров, которых
        // пользователь выбрал в форме: иначе «браузер включён» в мастере, а probe
        // молча идёт через сохранённый конфиг. Снимок правим на копии, чтобы
        // непроверенные поля формы не попали в хранилище.
        const apiSnapshot = structuredClone(stored.playerok.api);
        // Прокси sidecar'а обязан совпадать с прокси прямого пути: разные exit-IP
        // ломают согласованность cookies (об этом же комментарий в buildLiveTransport).
        apiSnapshot.proxy = proxy;
        if (body.antibot) applyAntibotInput(apiSnapshot.antibot, body.antibot);
        // User-Agent намеренно не передаётся: UA задаёт sidecar (curl_cffi) под свой
        // профиль, а присланный из браузера UA ломает согласованность с TLS-отпечатком.
        const result = await SetupConnectionTester.testPlayerokCookies({
          cookies,
          proxy: proxy || undefined,
          antibot: buildAntibotOptions(apiSnapshot),
        });
        this.sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/test-telegram') {
        const rawBody = await this.readBody(req, 32 * 1024);
        const body = JSON.parse(rawBody) as {
          csrfToken?: string;
          token?: string;
          customApiUrl?: string;
        };
        if (!body.csrfToken || body.csrfToken !== this.csrfToken) {
          this.sendJson(res, 403, { ok: false, error: 'Недействительный CSRF-токен сессии' });
          return;
        }
        let token = body.token?.trim() ?? '';
        let customApiUrl = body.customApiUrl?.trim() ?? '';
        if (!token) {
          const stored = await this.withCoreContext((ctx) => ctx.storage.getConfig());
          token = stored.telegram.api.token;
          if (!customApiUrl) customApiUrl = stored.telegram.api.custom_api_url;
        }
        const result = await SetupConnectionTester.testTelegramToken({
          token,
          customApiUrl: customApiUrl || undefined,
        });
        this.sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/save') {
        const rawBody = await this.readBody(req, 64 * 1024);
        const body = JSON.parse(rawBody) as {
          csrfToken?: string;
          input?: SetupFormInput;
        };

        if (!body.csrfToken || body.csrfToken !== this.csrfToken) {
          this.sendJson(res, 403, { ok: false, error: 'Недействительный CSRF-токен сессии' });
          return;
        }
        const input = body.input;
        if (!input) {
          this.sendJson(res, 400, { ok: false, error: 'Пустой запрос настройки' });
          return;
        }

        const validationErrors = this.validateInput(input);
        if (validationErrors.length > 0) {
          this.sendJson(res, 422, { ok: false, error: validationErrors.join(' · ') });
          return;
        }

        const sanitizedInput: SetupFormInput = { ...input };
        if (sanitizedInput.playerokCookies?.trim()) {
          const normalized = normalizeCookieInput(sanitizedInput.playerokCookies);
          sanitizedInput.playerokCookies = normalized.cookies;
        }

        const result = await this.withCoreContext((ctx) => {
          const applied = SetupPresetCatalog.applyToStorage(ctx.storage, sanitizedInput);
          const ownerCode = ctx.access.getOwnerCode();
          return {
            settingsPath: applied.settingsPath,
            credentialsPath: applied.credentialsPath,
            profilePatchPath: applied.profilePatchPath,
            ownerCode,
            profile: sanitizedInput.profile?.trim() || 'default',
          };
        });

        this.sendJson(res, 200, { ok: true, result });
        this.onCompleted?.(result);
        return;
      }

      this.send(res, 404, 'text/plain; charset=utf-8', 'Not Found\n');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendJson(res, 500, { ok: false, error: msg });
    }
  }

  private validateInput(input: SetupFormInput): string[] {
    const errors: string[] = [];

    // --- Telegram ---
    if (input.telegramToken?.trim() && !isTgTokenValid(input.telegramToken.trim())) {
      errors.push('Некорректный формат Telegram Bot Token (<digits>:<35 символов>)');
    }
    if (input.telegramProxy?.trim() && !isProxyValid(input.telegramProxy.trim())) {
      errors.push('Некорректный формат прокси Telegram');
    }
    if (input.telegramApiUrl?.trim() && !isCustomApiUrlValid(input.telegramApiUrl.trim())) {
      errors.push('Telegram API URL должен быть http(s)-адресом без пробелов');
    }
    if (input.telegramChatId?.trim() && !CHAT_ID_PATTERN.test(input.telegramChatId.trim())) {
      errors.push('chat_id ожидается числовым (-100…) либо @username канала');
    }

    // --- PlayerOK ---
    if (input.playerokCookies?.trim() && !isCookiesValid(input.playerokCookies.trim())) {
      errors.push('Строка cookies PlayerOK должна содержать пары key=value');
    }
    if (input.playerokProxy?.trim() && !isProxyValid(input.playerokProxy.trim())) {
      errors.push('Некорректный формат прокси PlayerOK');
    }
    this.requireInteger(errors, 'Таймаут запросов PlayerOK', input.requestsTimeout, 5, 300, 'с');

    if (input.antibot) {
      const antibot = input.antibot;
      if (antibot.mode !== undefined && !isAntibotMode(antibot.mode)) {
        errors.push('Режим антибота: допустимы off, auto или always');
      }
      const impersonate = antibot.impersonate?.trim() ?? '';
      if (impersonate.length > 0 && !IMPERSONATE_PATTERN.test(impersonate)) {
        errors.push('Профиль отпечатка: только строчные латинские буквы, цифры, «-» и «_» (до 32)');
      }
      const pythonPath = antibot.python?.trim() ?? '';
      if (pythonPath.length > 0 && !isPlainPath(pythonPath)) {
        errors.push('Путь к python для sidecar содержит недопустимые символы');
      }
      this.requireInteger(errors, 'Порт sidecar', antibot.port, 0, 65535);
      this.requireInteger(errors, 'Попыток провайдеров на запрос', antibot.maxAttempts, 0, 8);

      if (antibot.providers !== undefined) {
        if (!Array.isArray(antibot.providers)) {
          errors.push('Список провайдеров антибота должен быть массивом строк');
        } else {
          const unknown = antibot.providers.filter(
            (name) => typeof name !== 'string' || !isSetupAntibotProvider(name.trim().toLowerCase()),
          );
          if (unknown.length > 0) {
            errors.push(
              'Неизвестный провайдер антибота: допустимы curl-cffi, browser, flaresolverr или direct',
            );
          }
          // Пустой список — это «умолчания адаптера», а не «нет провайдеров»; ругаемся
          // только на явный список без единого провайдера обхода.
          const normalized = normalizeAntibotProviders(antibot.providers);
          if (
            antibot.enabled !== false &&
            antibot.mode !== 'off' &&
            normalized.length > 0 &&
            !normalized.some(isSetupAntibotBypassProvider)
          ) {
            errors.push(
              'Выберите хотя бы одного провайдера обхода (curl-cffi, browser или flaresolverr) либо выключите антибот',
            );
          }
        }
      }

      const browser = antibot.browser;
      if (browser !== undefined) {
        if (typeof browser !== 'object' || browser === null) {
          errors.push('Настройки браузерного провайдера должны быть объектом');
        } else {
          if (browser.chrome !== undefined && typeof browser.chrome !== 'string') {
            errors.push('Путь к Chrome должен быть строкой');
          } else if (
            typeof browser.chrome === 'string' &&
            browser.chrome.trim().length > 0 &&
            !isPlainPath(browser.chrome)
          ) {
            errors.push('Путь к Chrome содержит недопустимые символы');
          }
          if (browser.enabled !== undefined && typeof browser.enabled !== 'boolean') {
            errors.push('Флаг browser.enabled должен быть boolean');
          }
        }
      }

      const flaresolverr = antibot.flaresolverr;
      if (flaresolverr !== undefined) {
        if (typeof flaresolverr !== 'object' || flaresolverr === null) {
          errors.push('Настройки FlareSolverr должны быть объектом');
        } else {
          if (flaresolverr.url !== undefined && typeof flaresolverr.url !== 'string') {
            errors.push('Адрес FlareSolverr должен быть строкой');
          } else if (
            typeof flaresolverr.url === 'string' &&
            flaresolverr.url.trim().length > 0 &&
            !isCustomApiUrlValid(flaresolverr.url.trim())
          ) {
            errors.push('Адрес FlareSolverr должен быть http(s)-адресом без пробелов');
          }
          if (flaresolverr.enabled !== undefined && typeof flaresolverr.enabled !== 'boolean') {
            errors.push('Флаг flaresolverr.enabled должен быть boolean');
          }
        }
      }
    }

    // --- Качество и чат ---
    const watermarkValue = input.watermarkValue?.trim() ?? '';
    if (watermarkValue.length > 120) {
      errors.push('Водяной знак не должен превышать 120 символов');
    }

    // --- Автовосстановление ---
    if (
      input.autoRestorePublishStatus !== undefined &&
      !['last', 'free', 'premium'].includes(input.autoRestorePublishStatus)
    ) {
      errors.push('Статус публикации: допустимы last, free или premium');
    }

    // --- Автоподнятие ---
    if (input.autoBumpMode !== undefined && !['interval', 'position'].includes(input.autoBumpMode)) {
      errors.push('Стратегия поднятия: допустимы interval или position');
    }
    this.requireInteger(errors, 'Интервал автоподнятия', input.autoBumpInterval, 0, 604800, 'с');
    this.requireInteger(errors, 'Позиция автоподнятия', input.autoBumpPosition, 0, 10000);
    this.requireInteger(errors, 'Кулдаун автоподнятия', input.autoBumpCooldown, 0, 86400, 'с');
    this.requireInteger(errors, 'Интервал проверки позиций', input.autoBumpCheckInterval, 1, 86400, 'с');
    if (input.autoBumpNight) {
      const night = input.autoBumpNight;
      this.requireInteger(errors, 'Ночной интервал', night.interval, 0, 604800, 'с');
      this.requireInteger(errors, 'Ночная позиция', night.position, 0, 10000);
      if (night.time_from && !TIME_OF_DAY_PATTERN.test(night.time_from)) {
        errors.push('Начало ночного окна ожидается в формате ЧЧ:ММ');
      }
      if (night.time_to && !TIME_OF_DAY_PATTERN.test(night.time_to)) {
        errors.push('Конец ночного окна ожидается в формате ЧЧ:ММ');
      }
    }

    // --- Автовывод ---
    this.requireInteger(errors, 'Интервал автовывода', input.autoWithdrawalInterval, 1, 2592000, 'с');
    const credentialsType = input.autoWithdrawalCredentialsType;
    if (credentialsType !== undefined && !['', 'card', 'sbp', 'usdt'].includes(credentialsType)) {
      errors.push('Тип реквизитов вывода: допустимы card, sbp или usdt');
    }
    if (credentialsType === 'card' && isBlank(input.autoWithdrawalCardId)) {
      errors.push('Для вывода на карту укажите card_id');
    }
    if (credentialsType === 'sbp') {
      if (isBlank(input.autoWithdrawalSbpBankId)) errors.push('Для СБП укажите bank_id');
      const sbpPhone = input.autoWithdrawalSbpPhoneNumber?.trim() ?? '';
      if (sbpPhone.length === 0 || !PHONE_PATTERN.test(sbpPhone)) {
        errors.push('Телефон СБП ожидается в формате +7XXXXXXXXXX');
      }
    }
    if (credentialsType === 'usdt') {
      const usdtAddress = input.autoWithdrawalUsdtAddress?.trim() ?? '';
      if (usdtAddress.length === 0 || !USDT_ADDRESS_PATTERN.test(usdtAddress)) {
        errors.push('USDT-адрес ожидается в сети TRC20 (34 символа, начинается с T)');
      }
    }

    // --- Уведомления ---
    if (input.notificationEvents) {
      for (const [event, value] of Object.entries(input.notificationEvents)) {
        if (!(NOTIFICATION_EVENTS as readonly string[]).includes(event)) {
          errors.push(`Неизвестное событие уведомлений: ${event}`);
        } else if (typeof value !== 'boolean') {
          errors.push(`Событие уведомлений «${event}» должно быть boolean`);
        }
      }
    }

    // --- Логи и система ---
    if (input.logFormat !== undefined && !['text', 'json'].includes(input.logFormat)) {
      errors.push('Формат логов: допустимы text или json');
    }
    if (
      input.logsMaxFileSize !== undefined &&
      (!Number.isFinite(input.logsMaxFileSize) || input.logsMaxFileSize <= 0 || input.logsMaxFileSize > 1048576)
    ) {
      errors.push('Размер файла лога должен быть числом от 1 до 1048576 КБ');
    }
    if (input.storageBackend !== undefined && !['json', 'sqlite'].includes(input.storageBackend)) {
      errors.push('Хранилище: допустимы json или sqlite');
    }
    if (input.trustedPlugins !== undefined) {
      if (!Array.isArray(input.trustedPlugins)) {
        errors.push('Список доверенных плагинов должен быть массивом строк');
      } else {
        for (const id of input.trustedPlugins) {
          if (typeof id !== 'string' || !PLUGIN_ID_PATTERN.test(id.trim())) {
            errors.push('Идентификатор доверенного плагина содержит недопустимые символы');
            break;
          }
        }
      }
    }

    // --- Web Admin Panel ---
    const webHost = input.webHost?.trim() ?? '';
    if (webHost.length > 0 && !HOST_PATTERN.test(webHost)) {
      errors.push('Хост веб-панели ожидается IP-адресом или именем хоста');
    }
    this.requireInteger(errors, 'Порт веб-панели', input.webPort, 0, 65535);
    const webToken = input.webToken?.trim() ?? '';
    if (webToken.length > 0 && !WEB_TOKEN_PATTERN.test(webToken)) {
      errors.push('Токен веб-панели: 8–128 символов без пробелов');
    }

    return errors;
  }

  /** Общая проверка целочисленного поля с диапазоном и подсказкой единиц. */
  private requireInteger(
    errors: string[],
    label: string,
    value: number | undefined,
    min: number,
    max: number,
    unit?: string,
  ): void {
    if (value === undefined) return;
    if (!Number.isInteger(value) || value < min || value > max) {
      errors.push(`${label}: целое число от ${min} до ${max}${unit ? ' ' + unit : ''}`);
    }
  }

  private readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > maxBytes) {
          reject(new Error('Превышен максимальный размер запроса'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    this.send(res, status, 'application/json; charset=utf-8', `${JSON.stringify(payload)}\n`);
  }

  private send(res: ServerResponse, status: number, contentType: string, body: string): void {
    res.writeHead(status, {
      'Content-Type': contentType,
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }
}
