import { AntibotUnavailableError, BotCheckDetectedError } from '../errors.js';
import { detectChallenge } from '../http-client.js';
import { logAntibot, type AntibotLogger } from './logger.js';
import type { AntibotProvider, AntibotProviderHealth } from './provider.js';

/** Адрес сервиса по умолчанию: официальный порт FlareSolverr в docker-образе. */
export const DEFAULT_FLARESOLVERR_URL = 'http://127.0.0.1:8191';

/** Env-переопределение адреса (контейнер/CI): связано с настройкой `playerok.api.antibot`. */
export const FLARESOLVERR_URL_ENV = 'PKH_ANTIBOT_FLARESOLVERR_URL';

/** Путь команды FlareSolverr: один эндпоинт на все `cmd`, выбор — в теле запроса. */
export const FLARESOLVERR_REQUEST_PATH = '/v1';

/** Путь проверки живости сервиса. */
export const FLARESOLVERR_HEALTH_PATH = '/health';

/**
 * Таймаут решения по умолчанию, мс. Он же уходит в `maxTimeout`: браузеру под
 * FlareSolverr нужно время на JS-челлендж, и 90 с — практический потолок ожидания
 * для запросов PlayerOK (обычный HTTP-таймаут транспорта заметно меньше).
 */
export const DEFAULT_FLARESOLVERR_TIMEOUT_MS = 90_000;

/**
 * Сколько живёт кеш доступности сервиса. `health()` по контракту синхронный,
 * поэтому сетевую проверку делает только `warmup()` (и сам `send()`), а его
 * результат переиспользуется это время, чтобы цепочка провайдеров не долбила
 * `/health` перед каждым запросом.
 */
export const FLARESOLVERR_HEALTH_CACHE_TTL_MS = 5_000;

/** Сколько подряд идущих инфраструктурных отказов переводят провайдер в кулдаун. */
export const FLARESOLVERR_FAILURE_THRESHOLD = 3;

/** Длительность кулдауна после серии отказов: дальше цепочка идёт без решателя. */
export const FLARESOLVERR_COOLDOWN_MS = 30_000;

/** Проверка живости не должна ждать решение: сервис отвечает на `/health` сразу. */
const FLARESOLVERR_HEALTH_TIMEOUT_MS = 10_000;

/**
 * Заголовки upstream, которые нельзя переиспользовать в собранном Response.
 * FlareSolverr отдаёт уже материализованное браузером тело, поэтому `set-cookie`
 * уходит в cookie-sync, а метаданные транспорта (`content-length`,
 * `content-encoding`, `transfer-encoding`) описывали бы байты, которых больше нет.
 */
const DROPPED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
]);

/** Cookie в том виде, в каком их понимает FlareSolverr: только пара name/value. */
export interface FlareSolverrCookie {
  name: string;
  value: string;
}

/**
 * Тело запроса к FlareSolverr (`POST /v1`). Ровно то, что описано в его API:
 * команда, адрес, таймаут решения, cookies и строка тела для POST.
 * Заголовки upstream через сервис передать нельзя — это его ограничение.
 */
export interface FlareSolverrRequestPayload {
  cmd: 'request.get' | 'request.post';
  url: string;
  maxTimeout: number;
  cookies?: FlareSolverrCookie[];
  postData?: string;
}

export interface FlareSolverrProviderOptions {
  /**
   * Базовый URL сервиса. Пусто/не задано — env `PKH_ANTIBOT_FLARESOLVERR_URL`,
   * затем `http://127.0.0.1:8191`. Некорректный (не http/https) адрес не валит
   * конструктор: провайдер бросает `AntibotUnavailableError` при первом запросе,
   * чтобы цепочка могла просто пойти дальше.
   */
  url?: string | null;
  /**
   * Таймаут решения и всего HTTP-запроса к сервису, мс (по умолчанию 90 000).
   * Уходит в `maxTimeout`; по истечении провайдер считает сервис недоступным.
   */
  timeoutMs?: number;
  logger?: AntibotLogger;
  /**
   * PlayerOK вернул новые cookies (например, `cf_clearance`/`__ddg*` после
   * решения): заголовок целиком и имена изменившихся cookies. Вызывается только
   * когда заголовок реально изменился.
   */
  onCookiesUpdated?: (header: string, names: string[]) => void;
  /** Часы для кулдауна и кеша доступности (подменяются в тестах). */
  now?: () => number;
}

/** Разобранный ответ решателя: то, из чего собирается настоящий `Response`. */
interface SolvedResponse {
  status: number;
  bodyText: string;
  headers: Headers;
  contentType: string | null;
  cookies: unknown;
}

/**
 * Провайдер обхода «последнего рубежа»: внешний сервис **FlareSolverr** сам
 * открывает страницу настоящим браузером, решает JS-челлендж DDoS-Guard/Cloudflare
 * и отдаёт уже готовый HTTP-ответ.
 *
 * Место в ротации: локальные векторы (`curl-cffi`, браузер) дешёвые и не выходят за
 * loopback, поэтому этот провайдер включают последним — когда они не проходят.
 * Он ходит на внешний (по отношению к PlayerOK) сервис, поэтому
 * `supportsCrossOrigin = true`; бинарные тела сюда отправить нельзя
 * (FlareSolverr принимает только строку `postData`), поэтому `supportsBinary = false`,
 * и multipart-загрузки цепочка обязана отдать другому провайдеру.
 *
 * Контракт ошибок соблюдён буквально:
 * - сервис лежит/не ответил/ответил не по протоколу/не смог решить — `AntibotUnavailableError`;
 * - в ответе PlayerOK оказалась антибот-заглушка — `BotCheckDetectedError`
 *   (обход не сработал, но это не проблема инфраструктуры).
 */
export class FlareSolverrProvider implements AntibotProvider {
  public readonly name = 'flaresolverr';
  public readonly family = 'solver';
  public readonly supportsBinary = false;
  public readonly supportsCrossOrigin = true;

  /** Разрешённый адрес сервиса (без хвостового слэша); `null` — адрес настроен с ошибкой. */
  public readonly baseUrl: string | null;
  /** Таймаут решения и запроса к сервису, мс. */
  public readonly timeoutMs: number;

  private readonly options: FlareSolverrProviderOptions;
  private readonly logger: AntibotLogger | undefined;
  private readonly now: () => number;
  private readonly configError: string | null;

  /** Кеш доступности сервиса: значение и момент проверки (`warmup`/`send`). */
  private availability: { value: boolean; at: number } | null = null;
  private cooldownUntil: number | null = null;
  private lastError: string | null = null;
  private lastSuccessAt: number | null = null;
  private attempts = 0;
  private successes = 0;
  private challenges = 0;
  private failures = 0;
  private consecutiveFailures = 0;

  /**
   * Cookies, которые вернул решатель. Транспорт PlayerOK шлёт фиксированный
   * заголовок `cookie`, поэтому `cf_clearance`/`__ddg*` из решения храним здесь
   * и добавляем к следующему запросу, если в заголовке их ещё нет: иначе каждый
   * запрос заново упирался бы в челлендж, который сервис только что прошёл.
   */
  private readonly cookies = new Map<string, string>();
  private lastEmittedCookieHeader = '';

  constructor(options: FlareSolverrProviderOptions = {}) {
    this.options = options;
    this.logger = options.logger;
    this.now = options.now ?? (() => Date.now());
    const resolved = resolveServiceUrl(options.url);
    this.baseUrl = resolved.url;
    this.configError = resolved.error;
    this.timeoutMs = normalizeTimeout(options.timeoutMs);
    if (this.configError) {
      logAntibot(this.logger, 'warn', this.configError);
    } else {
      logAntibot(
        this.logger,
        'debug',
        `FlareSolverr-провайдер настроен на ${this.baseUrl} (maxTimeout=${this.timeoutMs} мс)`,
      );
    }
  }

  /**
   * Один запрос через решатель. GET → `request.get`, любой другой метод →
   * `request.post` с `postData` (FlareSolverr умеет только эти две команды).
   * Бинарное/потоковое тело честно объявляем неподдержанным, не изобретая кодировок.
   */
  public async send(url: string, init: RequestInit = {}): Promise<Response> {
    const baseUrl = this.requireServiceUrl();
    this.assertNotCoolingDown(baseUrl);
    const payload = this.buildPayload(url, init);
    this.attempts += 1;
    logAntibot(
      this.logger,
      'debug',
      `FlareSolverr: ${payload.cmd} ${url} (maxTimeout=${payload.maxTimeout} мс, cookies=${payload.cookies?.length ?? 0})`,
    );

    let raw: unknown;
    try {
      raw = await this.request(baseUrl, payload, init.signal);
    } catch (error) {
      if (error instanceof FlareSolverrCallError) throw this.fail(error.message);
      throw error;
    }

    let solved: SolvedResponse;
    try {
      solved = this.resolveSolution(raw);
    } catch (error) {
      if (error instanceof FlareSolverrCallError) throw this.fail(error.message);
      throw error;
    }

    // Cookie-sync обновляем до проверки challenge: сервис мог получить от
    // DDoS-Guard свежие `__ddg*`/`cf_clearance`, и их нельзя потерять.
    this.emitCookies(solved.cookies);

    if (detectChallenge(solved.bodyText, solved.contentType)) {
      this.challenges += 1;
      this.markAvailability(true);
      const message = `FlareSolverr не прошёл антибот-проверку PlayerOK (${baseUrl}): обход не сработал`;
      logAntibot(this.logger, 'warn', message);
      throw new BotCheckDetectedError(message);
    }

    this.recordSuccess();
    return buildResponse(solved);
  }

  /**
   * Снимок состояния для ротации и диагностики. Синхронный по контракту,
   * поэтому I/O здесь нет: отдаём последний известный результат проверки
   * (обновляют его `warmup()` и `send()`) и кулдаун.
   */
  public health(): AntibotProviderHealth {
    const now = this.now();
    const coolingDown = this.cooldownUntil !== null && this.cooldownUntil > now;
    const known = this.availability?.value ?? true;
    return {
      available: !coolingDown && known,
      cooldownUntil: this.cooldownUntil,
      lastError: this.lastError,
      lastSuccessAt: this.lastSuccessAt,
      attempts: this.attempts,
      successes: this.successes,
      challenges: this.challenges,
      failures: this.failures,
    };
  }

  /**
   * Прогрев: `GET /health`, ожидая `{status:"ok"}`. Результат кешируется на
   * {@link FLARESOLVERR_HEALTH_CACHE_TTL_MS}, поэтому повторный вызов в пределах
   * окна не ходит в сеть. Никогда не бросает: `false` — «провайдера нет».
   */
  public async warmup(): Promise<boolean> {
    const baseUrl = this.baseUrl;
    if (!baseUrl) {
      this.lastError = this.configError ?? 'Адрес FlareSolverr не задан';
      return false;
    }
    if (this.availability && this.now() - this.availability.at < FLARESOLVERR_HEALTH_CACHE_TTL_MS) {
      return this.availability.value;
    }
    return await this.probe(baseUrl);
  }

  /** Сброс залипшего состояния: кеш доступности, кулдаун и cookies, полученные решателем. */
  public async reset(): Promise<void> {
    this.availability = null;
    this.cooldownUntil = null;
    this.consecutiveFailures = 0;
    this.lastError = null;
    this.cookies.clear();
    this.lastEmittedCookieHeader = '';
    logAntibot(
      this.logger,
      'debug',
      'Состояние FlareSolverr-провайдера сброшено: кеш доступности, кулдаун и cookies решения',
    );
  }

  private requireServiceUrl(): string {
    if (this.baseUrl) return this.baseUrl;
    throw new AntibotUnavailableError(
      this.configError ?? 'Адрес FlareSolverr не задан: укажите playerok.api.antibot.flaresolverr.url или ' + FLARESOLVERR_URL_ENV,
    );
  }

  private assertNotCoolingDown(baseUrl: string): void {
    if (this.cooldownUntil === null) return;
    const now = this.now();
    if (this.cooldownUntil <= now) {
      this.cooldownUntil = null;
      return;
    }
    const secondsLeft = Math.ceil((this.cooldownUntil - now) / 1000);
    throw new AntibotUnavailableError(
      `FlareSolverr на паузе после ${this.failures} отказов (${baseUrl}): ещё ${secondsLeft} с`,
    );
  }

  /** RequestInit → тело запроса FlareSolverr (без побочных эффектов и без сети). */
  private buildPayload(url: string, init: RequestInit): FlareSolverrRequestPayload {
    const method = (init.method ?? 'GET').toUpperCase();
    const payload: FlareSolverrRequestPayload = {
      cmd: method === 'GET' ? 'request.get' : 'request.post',
      url,
      maxTimeout: this.timeoutMs,
    };
    const cookies = this.collectCookies(init.headers);
    if (cookies.length > 0) payload.cookies = cookies;
    if (method !== 'GET') {
      const postData = serializePostData(init.body);
      if (postData !== undefined) payload.postData = postData;
    }
    return payload;
  }

  /**
   * Cookies запроса: сначала явный заголовок сессии (он авторитетен), затем
   * cookies предыдущих решений, которых в заголовке нет.
   */
  private collectCookies(headers: RequestInit['headers']): FlareSolverrCookie[] {
    const merged = new Map<string, string>();
    for (const cookie of parseCookieHeader(readCookieHeader(headers))) {
      merged.set(cookie.name, cookie.value);
    }
    for (const [name, value] of this.cookies) {
      if (!merged.has(name)) merged.set(name, value);
    }
    return Array.from(merged, ([name, value]) => ({ name, value }));
  }

  private async probe(baseUrl: string): Promise<boolean> {
    const timeoutMs = Math.min(this.timeoutMs, FLARESOLVERR_HEALTH_TIMEOUT_MS);
    try {
      const response = await fetch(`${baseUrl}${FLARESOLVERR_HEALTH_PATH}`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const rawText = await response.text();
      const payload = tryParseJson(rawText);
      const status = isRecord(payload) && typeof payload.status === 'string' ? payload.status.trim().toLowerCase() : '';
      const healthy = response.ok && status === 'ok';
      if (healthy) {
        this.lastError = null;
      } else {
        const detail = status !== '' ? `status=${status}` : `HTTP ${response.status}`;
        const message = `FlareSolverr не готов (${baseUrl}${FLARESOLVERR_HEALTH_PATH}): ${detail}`;
        this.lastError = message;
        logAntibot(this.logger, 'warn', message);
      }
      this.markAvailability(healthy);
      return healthy;
    } catch (error) {
      const message = `FlareSolverr недоступен (${baseUrl}): ${errorMessage(error)}`;
      this.lastError = message;
      logAntibot(this.logger, 'warn', message);
      this.markAvailability(false);
      return false;
    }
  }

  private async request(
    baseUrl: string,
    payload: FlareSolverrRequestPayload,
    callerSignal: AbortSignal | null | undefined,
  ): Promise<unknown> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await fetch(`${baseUrl}${FLARESOLVERR_REQUEST_PATH}`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (error) {
      // Отмену вызывающего (таймаут транспорта) пробрасываем как есть: её классифицирует metrics.
      if (isAbortError(error) && callerSignal?.aborted) throw error;
      if (isAbortError(error)) {
        throw new FlareSolverrCallError(
          `FlareSolverr не ответил за ${this.timeoutMs} мс (${baseUrl}${FLARESOLVERR_REQUEST_PATH})`,
        );
      }
      throw new FlareSolverrCallError(`FlareSolverr недоступен (${baseUrl}): ${errorMessage(error)}`);
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch (error) {
      if (isAbortError(error) && callerSignal?.aborted) throw error;
      if (isAbortError(error)) {
        throw new FlareSolverrCallError(
          `FlareSolverr не ответил за ${this.timeoutMs} мс (${baseUrl}${FLARESOLVERR_REQUEST_PATH})`,
        );
      }
      throw new FlareSolverrCallError(`Не удалось прочитать ответ FlareSolverr: ${errorMessage(error)}`);
    }

    const parsed = tryParseJson(rawText);

    if (!response.ok) {
      const detail = readServiceMessage(parsed) ?? rawText.slice(0, 300);
      throw new FlareSolverrCallError(
        `FlareSolverr отклонил запрос (HTTP ${response.status}): ${detail}`,
      );
    }
    if (parsed === null) {
      throw new FlareSolverrCallError(`FlareSolverr ответил не JSON: ${rawText.slice(0, 300)}`);
    }
    return parsed;
  }

  /** Конверт FlareSolverr → статус/тело/заголовки/cookies; любое отклонение — ошибка протокола. */
  private resolveSolution(raw: unknown): SolvedResponse {
    if (!isRecord(raw)) {
      throw new FlareSolverrCallError('FlareSolverr вернул не JSON-объект');
    }
    const status = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
    const message = typeof raw.message === 'string' ? raw.message.trim() : '';
    if (status === 'error') {
      throw new FlareSolverrCallError(`FlareSolverr не решил запрос${message !== '' ? `: ${message}` : ''}`);
    }
    const solution = raw.solution;
    if (!isRecord(solution)) {
      throw new FlareSolverrCallError(
        `FlareSolverr вернул ответ без solution${message !== '' ? `: ${message}` : ''}`,
      );
    }
    const httpStatus = typeof solution.status === 'number' ? solution.status : Number(solution.status);
    if (!Number.isInteger(httpStatus) || httpStatus < 100 || httpStatus > 599) {
      throw new FlareSolverrCallError(
        `FlareSolverr вернул недопустимый HTTP-статус «${String(solution.status)}»`,
      );
    }
    const bodyText = typeof solution.response === 'string' ? solution.response : '';
    if (
      typeof solution.response !== 'string' &&
      solution.response !== undefined &&
      solution.response !== null
    ) {
      logAntibot(
        this.logger,
        'warn',
        'FlareSolverr вернул solution.response не строкой — тело ответа проигнорировано',
      );
    }
    const { headers, contentType } = toResponseHeaders(solution.headers);
    return { status: httpStatus, bodyText, headers, contentType, cookies: solution.cookies };
  }

  /** `set-cookie` из решения → cookie-sync вызывающего (заголовок + имена изменившихся). */
  private emitCookies(raw: unknown): void {
    const cookies = normalizeSolutionCookies(raw);
    if (cookies.length === 0) return;
    for (const cookie of cookies) this.cookies.set(cookie.name, cookie.value);
    const header = Array.from(this.cookies, ([name, value]) => `${name}=${value}`).join('; ');
    if (header === '' || header === this.lastEmittedCookieHeader) return;
    this.lastEmittedCookieHeader = header;
    const names = cookies.map((cookie) => cookie.name);
    try {
      this.options.onCookiesUpdated?.(header, names);
    } catch (error) {
      logAntibot(this.logger, 'warn', `Обработчик cookie-sync упал: ${errorMessage(error)}`);
    }
  }

  /** Инфраструктурный отказ: статистика, кеш доступности, при серии — короткий кулдаун. */
  private fail(message: string): AntibotUnavailableError {
    this.failures += 1;
    this.consecutiveFailures += 1;
    this.lastError = message;
    this.markAvailability(false);
    if (this.consecutiveFailures >= FLARESOLVERR_FAILURE_THRESHOLD) {
      this.cooldownUntil = this.now() + FLARESOLVERR_COOLDOWN_MS;
      logAntibot(
        this.logger,
        'warn',
        `${message}; FlareSolverr в кулдауне на ${FLARESOLVERR_COOLDOWN_MS} мс`,
      );
    } else {
      logAntibot(this.logger, 'warn', message);
    }
    return new AntibotUnavailableError(message);
  }

  private recordSuccess(): void {
    this.successes += 1;
    this.consecutiveFailures = 0;
    this.cooldownUntil = null;
    this.lastError = null;
    this.lastSuccessAt = this.now();
    this.markAvailability(true);
  }

  private markAvailability(value: boolean): void {
    this.availability = { value, at: this.now() };
  }
}

/**
 * Внутренняя ошибка похода к FlareSolverr: снаружи она всегда превращается в
 * `AntibotUnavailableError`, но по пути успевает изменить статистику и кулдаун.
 */
class FlareSolverrCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlareSolverrCallError';
  }
}

/** Адрес сервиса: `options.url` → `PKH_ANTIBOT_FLARESOLVERR_URL` → `http://127.0.0.1:8191`. */
function resolveServiceUrl(input?: string | null): { url: string | null; error: string | null } {
  const configured = firstNonEmpty([input, process.env[FLARESOLVERR_URL_ENV], DEFAULT_FLARESOLVERR_URL]);
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    return {
      url: null,
      error: `FlareSolverr: некорректный адрес сервиса «${configured}» (нужен http(s)://host:port)`,
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      url: null,
      error: `FlareSolverr: неподдержанная схема адреса ${parsed.protocol} (нужен http/https): ${configured}`,
    };
  }
  const path = parsed.pathname.replace(/\/+$/, '');
  return { url: `${parsed.origin}${path}`, error: null };
}

function firstNonEmpty(values: ReadonlyArray<string | null | undefined>): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim();
  }
  return DEFAULT_FLARESOLVERR_URL;
}

function normalizeTimeout(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_FLARESOLVERR_TIMEOUT_MS;
  }
  return Math.round(value);
}

/** `postData` — всегда строка: `string` как есть, `URLSearchParams` — формой. */
function serializePostData(body: RequestInit['body']): string | undefined {
  if (body === null || body === undefined) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) return body.toString();
  throw new AntibotUnavailableError(
    'FlareSolverr передаёт только текстовое тело (string или URLSearchParams): ' +
      'FormData, Blob, ReadableStream и бинарные буферы через сервис-решатель не проходят — ' +
      'такую загрузку должен выполнить провайдер с supportsBinary',
  );
}

function readCookieHeader(headers: RequestInit['headers']): string | null {
  if (!headers) return null;
  try {
    const value = new Headers(headers).get('cookie');
    return value !== null && value.trim() !== '' ? value : null;
  } catch {
    return null;
  }
}

/** `a=1; b=2` → список пар; части без `=` игнорируются. */
function parseCookieHeader(header: string | null): FlareSolverrCookie[] {
  if (header === null) return [];
  const result: FlareSolverrCookie[] = [];
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const separator = trimmed.indexOf('=');
    if (separator <= 0) continue;
    const name = trimmed.slice(0, separator).trim();
    if (name === '') continue;
    result.push({ name, value: trimmed.slice(separator + 1).trim() });
  }
  return result;
}

/** `solution.cookies` → пары name/value без дублей (домены/пути решателю не нужны). */
function normalizeSolutionCookies(raw: unknown): FlareSolverrCookie[] {
  if (!Array.isArray(raw)) return [];
  const result: FlareSolverrCookie[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (name === '' || seen.has(name)) continue;
    const value =
      typeof entry.value === 'string' ? entry.value : entry.value === undefined || entry.value === null ? '' : String(entry.value);
    seen.add(name);
    result.push({ name, value });
  }
  return result;
}

/** Заголовки upstream → настоящий `Headers`, без set-cookie и метаданных мёртвого тела. */
function toResponseHeaders(raw: unknown): { headers: Headers; contentType: string | null } {
  const headers = new Headers();
  let contentType: string | null = null;
  if (!isRecord(raw)) return { headers, contentType };
  for (const [name, value] of Object.entries(raw)) {
    const normalizedName = name.toLowerCase().trim();
    if (normalizedName === '' || DROPPED_RESPONSE_HEADERS.has(normalizedName)) continue;
    const text = Array.isArray(value) ? value.join(', ') : value === undefined || value === null ? '' : String(value);
    if (normalizedName === 'content-type') contentType = text;
    try {
      headers.set(normalizedName, text);
    } catch {
      // битый заголовок upstream не должен ломать ответ целиком
    }
  }
  return { headers, contentType };
}

function buildResponse(solved: SolvedResponse): Response {
  if (solved.status === 204 || solved.status === 205 || solved.status === 304) {
    return new Response(null, { status: solved.status, headers: solved.headers });
  }
  return new Response(solved.bodyText, { status: solved.status, headers: solved.headers });
}

function readServiceMessage(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const message = typeof payload.message === 'string' ? payload.message.trim() : '';
  return message !== '' ? message : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** JSON-разбор неJSON-тела как ошибка протокола: `null` вместо исключения. */
function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * Отмена таймаутом приходит DOMException с именем `TimeoutError`, а не всегда
 * `instanceof Error`, поэтому смотрим на имя, а не на прототип.
 */
function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'TimeoutError';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
