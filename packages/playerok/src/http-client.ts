import { fetch as undiciFetch, ProxyAgent } from 'undici';
import { parseCookieString } from '@pkh/core';
import {
  BotCheckDetectedError,
  RequestFailedError,
  UnauthorizedError,
} from './errors.js';
import type { OutboundMetricsTracker } from './metrics-tracker.js';
import { PERSISTED_QUERIES } from './queries.js';
import type { TokenBucket } from './rate-limit.js';
import type { BinaryUpload } from './transport.js';

/** Дефолтный auth-сервис PlayerOK для обновления 15-минутного `access` по `refresh`. */
export const DEFAULT_PLAYEROK_AUTH_URL = 'https://sapi.playerok.com';
/** Обновляем `access` заранее, за 2 минуты до истечения. */
const ACCESS_REFRESH_LEEWAY_MS = 2 * 60 * 1000;
/** Пауза после неудачного обновления, чтобы не спамить auth-сервис. */
const REFRESH_FAILURE_COOLDOWN_MS = 15_000;

export interface HttpClientLogger {
  info?(message: string): void;
  warn?(message: string): void;
  debug?(message: string): void;
}

/** Извлекает время истечения `exp` (мс) из JWT-строки без валидации подписи. */
export function parseJwtExpMs(token: string | undefined): number | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    const payload = JSON.parse(json) as { exp?: unknown };
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp) && payload.exp > 0) {
      return payload.exp * 1000;
    }
  } catch {
    // не JWT
  }
  return null;
}

/** Извлекает пары `name=value` из всех заголовков `Set-Cookie` ответа. */
export function extractSetCookiePairs(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  const rawList: string[] =
    typeof headers.getSetCookie === 'function'
      ? headers.getSetCookie()
      : (() => {
          const single = headers.get('set-cookie');
          return single ? [single] : [];
        })();

  for (const raw of rawList) {
    const firstPart = raw.split(';', 1)[0]?.trim() ?? '';
    const eq = firstPart.indexOf('=');
    if (eq <= 0) continue;
    const name = firstPart.slice(0, eq).trim();
    const value = firstPart.slice(eq + 1).trim();
    if (!name || !value) continue;
    result[name] = value;
  }
  return result;
}

function resolveDefaultAuthBaseUrl(baseUrl: string): string | null {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === 'playerok.com' || host.endsWith('.playerok.com')) {
      return DEFAULT_PLAYEROK_AUTH_URL;
    }
  } catch {
    // invalid url
  }
  return null;
}

/**
 * UA прямого HTTP-пути. Через sidecar он НЕ отправляется: TLS-отпечаток Chrome
 * с UA харнесса — очевидное рассогласование, и DDoS-Guard отвечает challenge
 * (замерено 2026-11-25: тот же запрос без UA проходит 200). `SidecarDriver`
 * поэтому вырезает именно это значение и оставляет curl_cffi подставить UA профиля.
 */
export const DEFAULT_PLAYEROK_USER_AGENT =
  'PlayerokHarness/2.0 (Node.js; standard HTTP/GraphQL client)';

/**
 * Признаки антибот-заголовков в теле ответа. Cloudflare и DDoS-Guard — единственные
 * два реально встречающихся шлюза PlayerOK, поэтому список закрытый и проверяется
 * подстрокой: тело challenge приходит HTML-ом с рандомизированными атрибутами.
 */
export const CHALLENGE_SIGNATURES = [
  '<title>Just a moment...</title>',
  'window._cf_chl_opt',
  'Enable JavaScript and cookies to continue',
  'Checking your browser before accessing',
  'cf-browser-verification',
  'Cloudflare Ray ID',
  '/.well-known/ddos-guard/js-challenge/',
  'ddos-guard',
  '<title>DDoS-Guard</title>',
];

/**
 * true, если тело — HTML-заглушка антибота, а не ответ PlayerOK.
 *
 * JSON-ответы не считаем проверкой: настоящий GraphQL мог бы упомянуть вендора
 * в данных, и это не должно включать обход. Так же поступает и sidecar
 * (`challenge.py`: маркеры ищутся только вне `application/json`).
 */
export function detectChallenge(
  bodyText: string,
  contentType?: string | null,
  headers?: Headers | null,
): boolean {
  if (contentType && /json/i.test(contentType)) return false;
  const server = (headers?.get('server') ?? '').toLowerCase();
  if (server.includes('ddos-guard') && contentType && /html/i.test(contentType)) {
    return true;
  }
  return CHALLENGE_SIGNATURES.some((signature) => bodyText.includes(signature));
}

export class ApqCacheMissError extends Error {
  public readonly code: 'PERSISTED_QUERY_NOT_FOUND' | 'PERSISTED_QUERY_NOT_SUPPORTED';
  constructor(code: 'PERSISTED_QUERY_NOT_FOUND' | 'PERSISTED_QUERY_NOT_SUPPORTED', message: string) {
    super(message);
    this.name = 'ApqCacheMissError';
    this.code = code;
  }
}

/**
 * Транспорт одного HTTP-запроса. Абстракция нужна, чтобы GraphQL-клиент не знал,
 * ходит он напрямую (undici/fetch) или через локальный python-sidecar с
 * curl_cffi-отпечатком браузера.
 */
export interface HttpDriver {
  send(url: string, init: RequestInit): Promise<Response>;
  close?(): Promise<void>;
}

/** Режим работы antibot-слоя: `off` — только напрямую, `auto` — по challenge, `always` — сразу sidecar. */
export type AntibotMode = 'off' | 'auto' | 'always';

/**
 * То, что нужно HTTP-клиенту от antibot-менеджера. Интерфейс намеренно узкий:
 * `acquire()` поднимает sidecar и отдаёт драйвер (или `null` после деградации),
 * `notifyChallenge()` фиксирует событие для статистики и логов.
 */
export interface AntibotRuntime {
  readonly mode: AntibotMode;
  acquire(): Promise<HttpDriver | null>;
  notifyChallenge(): void;
  ensureSessionFresh?(): Promise<void>;
}

/** Драйвер по умолчанию: тот же undici/fetch, что был до появления sidecar. */
export class UndiciHttpDriver implements HttpDriver {
  private readonly dispatcher?: ProxyAgent;

  constructor(dispatcher?: ProxyAgent) {
    this.dispatcher = dispatcher;
  }

  public async send(url: string, init: RequestInit): Promise<Response> {
    if (this.dispatcher) {
      const response = await undiciFetch(url, {
        ...(init as unknown as Parameters<typeof undiciFetch>[1]),
        dispatcher: this.dispatcher,
      });
      return response as unknown as Response;
    }
    return await fetch(url, init);
  }

  public async close(): Promise<void> {
    await this.dispatcher?.close().catch(() => {});
  }
}

export interface GraphQLHttpClientOptions {
  baseUrl: string;
  /** Базовый URL сервиса авторизации (`https://sapi.playerok.com`). `null` отключает автообновление токена. */
  authBaseUrl?: string | null;
  cookieHeader: string;
  proxyUrl: string | null;
  timeoutMs: number;
  limiter: TokenBucket;
  metrics: OutboundMetricsTracker;
  /** Внешний драйвер вместо undici (например, sidecar с curl_cffi). */
  driver?: HttpDriver;
  /** Антибот-слой: режим и ленивый sidecar-драйвер. Без него поведение прежнее. */
  antibot?: AntibotRuntime;
  /** Колбэк при обновлении cookies (например, после refresh или Set-Cookie от PlayerOK). */
  onCookiesUpdated?: (cookieHeader: string, changedNames: string[]) => void;
  /** Опциональные полные тексты GraphQL-запросов для прозрачного fallback при PERSISTED_QUERY_NOT_FOUND. */
  fullQueries?: Record<string, string>;
  /** Логгер для сообщений об автообновлении сессии. */
  logger?: HttpClientLogger;
}

/**
 * Handles all outbound HTTP GraphQL calls (Apollo APQ GET, POST mutations, multipart uploads,
 * and binary file downloads) with proxy support, token-bucket throttling, metrics,
 * automatic `access` token refresh via `refresh` cookie, and anti-bot challenge detection.
 */
export class GraphQLHttpClient {
  public readonly baseUrl: string;
  private readonly authBaseUrl: string | null;
  private readonly cookies = new Map<string, string>();
  private readonly timeoutMs: number;
  private readonly limiter: TokenBucket;
  private readonly metrics: OutboundMetricsTracker;
  private readonly antibot?: AntibotRuntime;
  private readonly onCookiesUpdated?: (cookieHeader: string, changedNames: string[]) => void;
  private readonly fullQueries: Record<string, string>;
  private readonly apqDisabledOps = new Set<string>();
  private readonly logger?: HttpClientLogger;
  private readonly defaultDriver: HttpDriver;
  private driver: HttpDriver;
  private antibotAttempt: Promise<boolean> | null = null;
  private antibotActive = false;
  private accessExpiresAtMs: number | null = null;
  private refreshInFlight: Promise<boolean> | null = null;
  private lastRefreshFailureAt = 0;

  constructor(options: GraphQLHttpClientOptions) {
    this.baseUrl = options.baseUrl;
    this.authBaseUrl =
      options.authBaseUrl !== undefined
        ? options.authBaseUrl
          ? options.authBaseUrl.replace(/\/+$/, '')
          : null
        : resolveDefaultAuthBaseUrl(options.baseUrl);
    for (const [k, v] of Object.entries(parseCookieString(options.cookieHeader))) {
      this.cookies.set(k, v);
    }
    this.accessExpiresAtMs = parseJwtExpMs(this.cookies.get('access'));
    this.timeoutMs = options.timeoutMs;
    this.limiter = options.limiter;
    this.metrics = options.metrics;
    this.antibot = options.antibot;
    this.onCookiesUpdated = options.onCookiesUpdated;
    this.fullQueries = options.fullQueries ?? {};
    this.logger = options.logger;
    this.defaultDriver =
      options.driver ??
      new UndiciHttpDriver(options.proxyUrl ? new ProxyAgent(options.proxyUrl) : undefined);
    this.driver = this.defaultDriver;
  }

  public getCookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  public hasRefreshToken(): boolean {
    return Boolean(this.cookies.get('refresh') || this.cookies.get('token'));
  }

  /** Сливает новые cookies в текущую банку клиента, не удаляя существующие auth-cookies. */
  public mergeCookies(input: string | Record<string, string>, notify = true): string[] {
    const incoming = typeof input === 'string' ? parseCookieString(input) : input;
    const changed: string[] = [];
    for (const [name, value] of Object.entries(incoming)) {
      if (!name || !value) continue;
      if (this.cookies.get(name) !== value) {
        this.cookies.set(name, value);
        changed.push(name);
      }
    }
    if (changed.includes('access')) {
      const parsedExp = parseJwtExpMs(this.cookies.get('access'));
      if (parsedExp !== null) this.accessExpiresAtMs = parsedExp;
    }
    if (changed.length > 0 && notify) {
      try {
        this.onCookiesUpdated?.(this.getCookieHeader(), changed);
      } catch {
        // ошибка сохранения cookies не должна ломать активный запрос
      }
    }
    return changed;
  }

  private applyResponseSetCookies(resp: Response): string[] {
    const pairs = extractSetCookiePairs(resp.headers);
    const expiresHeader = resp.headers.get('x-auth-access-expires-at');
    if (expiresHeader) {
      const sec = Number(expiresHeader);
      if (Number.isFinite(sec) && sec > 0) {
        this.accessExpiresAtMs = sec * 1000;
      }
    }
    return this.mergeCookies(pairs, true);
  }

  /** Проактивно обновляет `access`-токен, если он отсутствует или истекает в ближайшие 2 минуты. */
  public async ensureFreshAccess(): Promise<boolean> {
    if (!this.authBaseUrl || !this.hasRefreshToken()) return false;
    const access = this.cookies.get('access');
    const now = Date.now();
    const needsRefresh =
      !access ||
      (this.accessExpiresAtMs !== null && now >= this.accessExpiresAtMs - ACCESS_REFRESH_LEEWAY_MS);
    if (!needsRefresh) return false;
    return this.refreshAccessToken();
  }

  /** Вызывает `POST /auth/v1/auth/refresh` на `sapi.playerok.com` и сохраняет свежую пару cookies. */
  public async refreshAccessToken(): Promise<boolean> {
    if (!this.authBaseUrl || !this.hasRefreshToken()) return false;
    if (this.refreshInFlight) return this.refreshInFlight;
    if (
      this.lastRefreshFailureAt > 0 &&
      Date.now() - this.lastRefreshFailureAt < REFRESH_FAILURE_COOLDOWN_MS
    ) {
      return false;
    }

    this.refreshInFlight = this.executeRefresh().finally(() => {
      this.refreshInFlight = null;
    });
    return this.refreshInFlight;
  }

  private async executeRefresh(): Promise<boolean> {
    const refreshUrl = `${this.authBaseUrl}/auth/v1/auth/refresh`;
    try {
      const resp = await this.runWithAntibot('auth:refresh', async () => {
        const response = await this.fetchRaw(refreshUrl, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            cookie: this.getCookieHeader(),
            origin: this.baseUrl,
            referer: `${this.baseUrl}/`,
            'user-agent': DEFAULT_PLAYEROK_USER_AGENT,
          },
        });
        const cfMitigated = (response.headers.get('cf-mitigated') ?? '').toLowerCase();
        const contentType = response.headers.get('content-type');
        if (cfMitigated === 'challenge' || (!response.ok && response.status !== 401 && response.status !== 204)) {
          const text = await response.text();
          if (cfMitigated === 'challenge' || detectChallenge(text, contentType)) {
            throw new BotCheckDetectedError();
          }
        }
        return response;
      });

      const changed = this.applyResponseSetCookies(resp);
      if (resp.status === 204 || resp.ok) {
        this.lastRefreshFailureAt = 0;
        const ttlMin =
          this.accessExpiresAtMs !== null
            ? Math.max(1, Math.round((this.accessExpiresAtMs - Date.now()) / 60_000))
            : 15;
        this.logger?.info?.(
          `Сессия PlayerOK автоматически обновлена (${changed.filter((n) => n === 'access' || n === 'refresh' || n === 'token').join(', ') || 'access'}, действует ~${ttlMin} мин)`,
        );
        return true;
      }

      this.lastRefreshFailureAt = Date.now();
      const skipHeader = (resp.headers.get('x-auth-refresh') ?? '').toLowerCase();
      this.logger?.warn?.(
        `Не удалось обновить сессию PlayerOK (HTTP ${resp.status}${skipHeader ? `, X-Auth-Refresh=${skipHeader}` : ''}) — проверьте актуальность cookies`,
      );
      return false;
    } catch (error) {
      this.lastRefreshFailureAt = Date.now();
      this.logger?.warn?.(
        `Ошибка автообновления сессии PlayerOK: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }

  public baseHeaders(operationName: string): Record<string, string> {
    return {
      accept: '*/*',
      cookie: this.getCookieHeader(),
      origin: this.baseUrl,
      referer: `${this.baseUrl}/`,
      'user-agent': DEFAULT_PLAYEROK_USER_AGENT,
      'apollographql-client-name': 'web',
      'apollo-require-preflight': 'true',
      'x-apollo-operation-name': operationName,
      'x-gql-op': operationName,
      'x-gql-path': '/',
    };
  }

  /** Подмена драйвера на лету: так `auto`-режим переключается на sidecar. */
  public setDriver(driver: HttpDriver): void {
    this.driver = driver;
  }

  public async fetchRaw(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await this.driver.send(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  public async track<T>(operation: string, run: () => Promise<T>): Promise<T> {
    await this.limiter.acquire();
    const startedAt = performance.now();
    try {
      const result = await run();
      this.metrics.record(operation, startedAt, null);
      return result;
    } catch (error) {
      this.metrics.record(operation, startedAt, error);
      throw error;
    }
  }

  /**
   * Оборачивает одну HTTP-операцию антибот-логикой:
   * - `always` — сначала sidecar, даже до первого запроса;
   * - `auto` — прямой запрос, и только при BotCheckDetectedError один ретрай через sidecar.
   *
   * Деградация (нет python/curl_cffi) не подменяет ошибку: наружу уходит исходный
   * `BotCheckDetectedError`, а менеджер уже залогировал warn.
   *
   * Ретрай обёрнут вокруг `track`, а не внутри него, чтобы каждая реальная HTTP-попытка
   * попала в статистику: challenge засчитывается как `failures['bot-check']`, а удачный
   * повтор — как обычный запрос (в `getRequestStats()` их будет видно по отдельности).
   */
  private async runWithAntibot<T>(operation: string, run: () => Promise<T>): Promise<T> {
    const antibot = this.antibot;
    if (!antibot || antibot.mode === 'off') return this.track(operation, run);

    if (antibot.mode === 'always') {
      await this.activateAntibot();
      await antibot.ensureSessionFresh?.();
      return this.track(operation, run);
    }

    if (this.antibotActive) {
      await antibot.ensureSessionFresh?.();
    }

    try {
      return await this.track(operation, run);
    } catch (error) {
      if (!(error instanceof BotCheckDetectedError)) throw error;
      antibot.notifyChallenge();
      const activated = await this.activateAntibot();
      if (!activated) throw error;
      return this.track(operation, run);
    }
  }

  /** Ровно одна попытка активации за жизнь клиента: после деградации не повторяем. */
  private activateAntibot(): Promise<boolean> {
    if (this.antibotActive) return Promise.resolve(true);
    if (this.antibotAttempt) return this.antibotAttempt;
    const runtime = this.antibot;
    if (!runtime) return Promise.resolve(false);
    this.antibotAttempt = (async () => {
      try {
        const driver = await runtime.acquire();
        if (!driver) return false;
        this.setDriver(driver);
        this.antibotActive = true;
        return true;
      } catch {
        // AntibotManager логирует деградацию сам; здесь важен только исходный путь ошибки.
        return false;
      }
    })();
    return this.antibotAttempt;
  }

  private parseGraphqlResponse<T>(resp: Response, bodyText: string, operationName: string): T {
    const cfMitigated = (resp.headers.get('cf-mitigated') ?? '').toLowerCase();
    const contentType = resp.headers.get('content-type');
    if (cfMitigated === 'challenge' || detectChallenge(bodyText, contentType, resp.headers)) {
      throw new BotCheckDetectedError();
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new UnauthorizedError(`HTTP ${resp.status} при запросе ${operationName}`);
    }
    if (!resp.ok) {
      let detail = '';
      try {
        const parsed = JSON.parse(bodyText) as {
          errors?: Array<{ message?: string }>;
          message?: string;
        };
        const firstMsg = parsed.errors?.[0]?.message || parsed.message;
        if (typeof firstMsg === 'string' && firstMsg.trim()) {
          detail = `: ${firstMsg.trim().slice(0, 200)}`;
        }
      } catch {
        // Non-JSON error body
      }
      throw new RequestFailedError(
        resp.status,
        `GraphQL HTTP ${resp.status} (${operationName})${detail}`,
        bodyText,
      );
    }

    let json: { data?: T; errors?: Array<{ message: string; extensions?: { code?: string } }> };
    try {
      json = JSON.parse(bodyText);
    } catch {
      throw new RequestFailedError(
        resp.status,
        `Некорректный JSON от PlayerOK (${operationName})`,
        bodyText,
      );
    }

    if (json.errors && json.errors.length > 0) {
      const first = json.errors[0];
      const errCode = first.extensions?.code;
      if (errCode === 'UNAUTHENTICATED') {
        throw new UnauthorizedError(first.message);
      }
      if (errCode === 'PERSISTED_QUERY_NOT_FOUND' || errCode === 'PERSISTED_QUERY_NOT_SUPPORTED') {
        throw new ApqCacheMissError(errCode, first.message);
      }
      throw new RequestFailedError(
        resp.status,
        `GraphQL error (${operationName}): ${first.message}`,
      );
    }
    if (!json.data) {
      throw new RequestFailedError(resp.status, `Пустой ответ GraphQL (${operationName})`);
    }
    return json.data;
  }

  private canRefreshSession(): boolean {
    return Boolean(this.authBaseUrl) && this.hasRefreshToken();
  }

  private async runGraphqlWithRefresh<T>(
    operationName: string,
    sendOnce: () => Promise<{ resp: Response; bodyText: string }>,
  ): Promise<T> {
    await this.ensureFreshAccess();

    let lastStatus = 0;
    let lastSkipRefresh = false;

    const executeAttempt = async (): Promise<{ data: T; shouldRefreshViewer: boolean }> =>
      this.runWithAntibot(operationName, async () => {
        const { resp, bodyText } = await sendOnce();
        this.applyResponseSetCookies(resp);
        lastStatus = resp.status;
        lastSkipRefresh = (resp.headers.get('x-auth-refresh') ?? '').toLowerCase() === 'skip';
        const data = this.parseGraphqlResponse<T>(resp, bodyText, operationName);
        const viewerNull =
          operationName === 'viewer' &&
          typeof data === 'object' &&
          data !== null &&
          'viewer' in data &&
          (data as { viewer?: unknown }).viewer === null;
        return {
          data,
          shouldRefreshViewer: viewerNull && !lastSkipRefresh,
        };
      });

    try {
      const first = await executeAttempt();
      if (first.shouldRefreshViewer && this.canRefreshSession()) {
        const refreshed = await this.refreshAccessToken();
        if (refreshed) {
          const retry = await executeAttempt();
          return retry.data;
        }
      }
      return first.data;
    } catch (error) {
      if (
        error instanceof UnauthorizedError &&
        !lastSkipRefresh &&
        lastStatus !== 403 &&
        this.canRefreshSession()
      ) {
        const refreshed = await this.refreshAccessToken();
        if (refreshed) {
          const retry = await executeAttempt();
          return retry.data;
        }
      }
      throw error;
    }
  }

  public async persistedQuery<T>(
    operationName: keyof typeof PERSISTED_QUERIES,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    const fullQuery = this.fullQueries[operationName];
    if (this.apqDisabledOps.has(operationName) && fullQuery) {
      return this.postQuery<T>(operationName, fullQuery, variables);
    }
    try {
      return await this.runGraphqlWithRefresh<T>(operationName, async () => {
        const params = new URLSearchParams({
          operationName,
          variables: JSON.stringify(variables),
          extensions: JSON.stringify({
            persistedQuery: {
              version: 1,
              sha256Hash: PERSISTED_QUERIES[operationName],
            },
          }),
        });
        const url = `${this.baseUrl}/graphql?${params.toString()}`;
        const resp = await this.fetchRaw(url, {
          method: 'GET',
          headers: this.baseHeaders(operationName),
        });
        const bodyText = await resp.text();
        return { resp, bodyText };
      });
    } catch (error) {
      if (error instanceof ApqCacheMissError) {
        if (error.code === 'PERSISTED_QUERY_NOT_SUPPORTED') {
          this.apqDisabledOps.add(operationName);
        }
        if (fullQuery) {
          return this.postQuery<T>(operationName, fullQuery, variables);
        }
        throw new RequestFailedError(200, `GraphQL APQ error (${operationName}): ${error.message}`);
      }
      throw error;
    }
  }

  public postQuery<T>(
    operationName: string,
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    return this.runGraphqlWithRefresh<T>(operationName, async () => {
      const resp = await this.fetchRaw(`${this.baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          ...this.baseHeaders(operationName),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ operationName, query, variables }),
      });
      const bodyText = await resp.text();
      return { resp, bodyText };
    });
  }

  public postMultipart<T>(
    operationName: string,
    query: string,
    variables: Record<string, unknown>,
    filesMap: Record<string, { path: string[]; file: BinaryUpload }>,
  ): Promise<T> {
    return this.runGraphqlWithRefresh<T>(operationName, async () => {
      const form = new FormData();
      const map: Record<string, string[]> = {};
      for (const [fieldKey, entry] of Object.entries(filesMap)) {
        map[fieldKey] = entry.path;
      }
      form.append('operations', JSON.stringify({ operationName, query, variables }));
      form.append('map', JSON.stringify(map));

      for (const [fieldKey, entry] of Object.entries(filesMap)) {
        const blob = new Blob([new Uint8Array(entry.file.data)], {
          type: entry.file.contentType || 'application/octet-stream',
        });
        form.append(fieldKey, blob, entry.file.filename);
      }

      const resp = await this.fetchRaw(`${this.baseUrl}/graphql`, {
        method: 'POST',
        headers: this.baseHeaders(operationName),
        body: form,
      });
      const bodyText = await resp.text();
      return { resp, bodyText };
    });
  }

  public async close(): Promise<void> {
    // Драйвер мог быть заменён в auto-режиме: закрываем и текущий, и дефолтный,
    // иначе ProxyAgent останется висеть после sticky-переключения на sidecar.
    const drivers = new Set<HttpDriver>([this.driver, this.defaultDriver]);
    for (const driver of drivers) {
      if (!driver.close) continue;
      try {
        await driver.close();
      } catch {
        // закрытие соединений не должно мешать shutdown
      }
    }
  }
}
