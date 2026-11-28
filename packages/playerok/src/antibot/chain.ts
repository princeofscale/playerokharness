import { AntibotUnavailableError, BotCheckDetectedError } from '../errors.js';
import type { HttpDriver } from '../http-client.js';
import { logAntibot, type AntibotLogger } from './logger.js';
import type {
  AntibotProvider,
  AntibotProviderFamily,
  AntibotProviderHealth,
  AntibotProviderName,
} from './provider.js';

/** Порядок провайдеров по умолчанию: дешёвый локальный, затем браузер, последним — прямой HTTP. */
export const DEFAULT_ANTIBOT_PROVIDERS: readonly string[] = ['curl-cffi', 'browser', 'direct'];

/** Список провайдеров через запятую: `PKH_ANTIBOT_PROVIDERS=browser,curl-cffi` (побеждает порядок по умолчанию). */
export const ANTIBOT_PROVIDERS_ENV = 'PKH_ANTIBOT_PROVIDERS';

/**
 * Адрес FlareSolverr. Константа названа иначе, чем `FLARESOLVERR_URL_ENV` в
 * `flaresolverr-provider.ts`, чтобы два `export *` не столкнулись в индексе пакета.
 */
export const ANTIBOT_FLARESOLVERR_URL_ENV = 'PKH_ANTIBOT_FLARESOLVERR_URL';

/** Origin страницы, относительно которой проверяется «чужой» запрос (PlayerOK). */
export const DEFAULT_PAGE_ORIGIN = 'https://playerok.com';

/** База кулдауна провайдера после первой же неудачи: 20 секунд. */
export const CHAIN_COOLDOWN_BASE_MS = 20_000;

/** Потолок кулдауна: 5 минут — дальше держать провайдера «вечно мёртвым» бессмысленно. */
export const CHAIN_COOLDOWN_MAX_MS = 300_000;

/** Разброс кулдауна (±20 %): пачка клиентов не должна бить по провайдеру синхронно. */
export const CHAIN_COOLDOWN_JITTER_RATIO = 0.2;

/**
 * Бюджет одного `send()` по всей цепочке: 30 секунд — столько же, сколько транспорт
 * (`GraphQLHttpClient`) даёт на запрос. Сумма таймаутов провайдеров может быть
 * больше (sidecar + браузер + решатель), поэтому без общего дедлайна цепочка
 * превышала бы таймаут вызывающего: запрос уходил бы браузеру уже после того,
 * как вызывающий сдался.
 */
export const DEFAULT_CHAIN_REQUEST_TIMEOUT_MS = 30_000;

/** Описание FlareSolverr для резолва порядка провайдеров. */
export interface FlareSolverrOrderOptions {
  /** Адрес сервиса; пусто — `PKH_ANTIBOT_FLARESOLVERR_URL`. */
  url?: string | null;
  /** `false` выключает провайдера даже при заданном адресе и в явном списке. */
  enabled?: boolean;
}

/** Входные данные для {@link resolveProviderOrder}: те же поля, что приходят из настроек. */
export interface ResolveProviderOrderOptions {
  /** Явный список из `AntibotOptions.providers` (массив имён или строка через запятую). */
  providers?: readonly string[] | string | null;
  /** Окружение; по умолчанию `process.env` (подменяется в тестах). */
  env?: NodeJS.ProcessEnv;
  /** Настройки FlareSolverr: адрес включает провайдера, `enabled: false` выключает. */
  flaresolverr?: FlareSolverrOrderOptions | null;
}

/**
 * Порядок провайдеров для цепочки:
 * `options.providers` → env `PKH_ANTIBOT_PROVIDERS` → {@link DEFAULT_ANTIBOT_PROVIDERS}.
 * `flaresolverr` добавляется в конец, если он уже в списке ИЛИ задан его адрес
 * (env `PKH_ANTIBOT_FLARESOLVERR_URL` или `flaresolverr.url`) и он не выключен.
 */
export function resolveProviderOrder(options: ResolveProviderOrderOptions = {}): string[] {
  const env = options.env ?? process.env;
  const explicit = normalizeNameList(options.providers);
  const fromEnv = parseProviderList(env[ANTIBOT_PROVIDERS_ENV]);
  const ordered = uniqueNames(
    explicit.length > 0 ? explicit : fromEnv.length > 0 ? fromEnv : DEFAULT_ANTIBOT_PROVIDERS,
  );

  if (options.flaresolverr?.enabled === false) {
    // Явное «выключено» сильнее списка: иначе провайдер ожил бы из env.
    return ordered.filter((name) => name !== 'flaresolverr');
  }
  if (ordered.includes('flaresolverr')) return ordered;

  const url =
    (options.flaresolverr?.url ?? '').trim() || (env[ANTIBOT_FLARESOLVERR_URL_ENV] ?? '').trim();
  if (url !== '') ordered.push('flaresolverr');
  return ordered;
}

/**
 * CSV-список имён провайдеров → нормализованный массив без пустых и дублей.
 * Имена приводятся к нижнему регистру: `browser`, `Browser` и ` BROWSER ` — одно и то же.
 */
export function parseProviderList(value: string | null | undefined): string[] {
  if (!value) return [];
  return uniqueNames(
    value
      .split(',')
      .map((name) => normalizeName(name))
      .filter((name) => name !== ''),
  );
}

/** Тело, для которого нужен провайдер с `supportsBinary`: FormData, Blob, байты, поток. */
export function isBinaryRequestBody(body: RequestInit['body']): boolean {
  if (body === null || body === undefined) return false;
  if (typeof body === 'string') return false;
  if (body instanceof URLSearchParams) return false;
  // FormData/Blob/ArrayBuffer/TypedArray/ReadableStream — всё, где текст не гарантирован.
  return true;
}

/** true, если `url` ведёт на тот же origin, что и страница PlayerOK. */
export function isSameOrigin(url: string, pageOrigin: string): boolean {
  try {
    return new URL(url, pageOrigin).origin === new URL(pageOrigin).origin;
  } catch {
    // Неразборчивый адрес считаем чужим: безопаснее не отдавать его браузерному провайдеру.
    return false;
  }
}

/** Маркеры сетевого сбоя: только их цепочка считает поводом идти к следующему провайдеру. */
const NETWORK_ERROR_MARKERS = [
  'fetch failed',
  'econnreset',
  'econnrefused',
  'econnaborted',
  'etimedout',
  'enotfound',
  'eai_again',
  'ehostunreach',
  'enetunreach',
  'socket hang up',
  'network',
  'timeout',
  'timed out',
  'aborted',
  'und_err',
  'tls',
  'certificate',
];

/**
 * Похожа ли ошибка на сетевую (обрыв, DNS, TLS, таймаут). Только для таких ошибок
 * цепочка пробует следующего провайдера: логические ошибки (неверное тело, отмена
 * вызывающим) должны дойти до вызывающего без «пережёвывания» всеми провайдерами.
 */
export function isNetworkError(error: unknown): boolean {
  if (!error) return false;
  const candidate = error as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    cause?: { code?: unknown; message?: unknown } | null;
  };
  const name = typeof candidate.name === 'string' ? candidate.name.toLowerCase() : '';
  if (name === 'aborterror' || name === 'timeouterror') return true;
  const code = typeof candidate.code === 'string' ? candidate.code : '';
  const causeCode = candidate.cause && typeof candidate.cause.code === 'string' ? candidate.cause.code : '';
  const message = typeof candidate.message === 'string' ? candidate.message : '';
  const causeMessage =
    candidate.cause && typeof candidate.cause.message === 'string' ? candidate.cause.message : '';
  const text = `${message} ${causeMessage} ${code} ${causeCode}`.toLowerCase();
  if (text.trim() === '') return false;
  return NETWORK_ERROR_MARKERS.some((marker) => text.includes(marker));
}

/** Опции обёртки «готовый HTTP-драйвер → AntibotProvider». */
export interface HttpDriverProviderOptions {
  /** Имя провайдера: попадает в логи, статистику и `lastResult.provider`. */
  name: AntibotProviderName;
  /** Драйвер, который реально выполняет запрос. */
  driver: HttpDriver;
  /** Семейство; по умолчанию `http`. */
  family?: AntibotProviderFamily;
  /** Умеет бинарные тела; по умолчанию `true` (переопределяется на деле). */
  supportsBinary?: boolean;
  /** Умеет ходить на чужой origin; по умолчанию `true`. */
  supportsCrossOrigin?: boolean;
  /** Идемпотентный прогрев (поднять процесс/сервис); отсутствие — провайдер всегда готов. */
  warmup?: () => Promise<boolean>;
  /** Сброс залипшего состояния драйвера. */
  reset?: () => Promise<void>;
  logger?: AntibotLogger;
  /** Часы для `lastSuccessAt` (подменяются в тестах). */
  now?: () => number;
}

/**
 * {@link AntibotProvider} поверх обычного {@link HttpDriver}: нужен, чтобы
 * `SidecarDriver` (curl_cffi) и `UndiciHttpDriver` (прямой путь) встали в цепочку
 * на равных правах с браузерным и solver-провайдерами. Счётчики health() ведутся
 * здесь же: сам драйвер о своих ошибках ничего не знает.
 */
export class HttpDriverProvider implements AntibotProvider {
  public readonly name: AntibotProviderName;
  public readonly family: AntibotProviderFamily;
  public readonly supportsBinary: boolean;
  public readonly supportsCrossOrigin: boolean;

  private readonly driver: HttpDriver;
  private readonly now: () => number;
  private readonly logger: AntibotLogger | undefined;
  private readonly warmupHook: (() => Promise<boolean>) | undefined;
  private readonly resetHook: (() => Promise<void>) | undefined;

  private lastErrorValue: string | null = null;
  private lastSuccessAtValue: number | null = null;
  private attemptsValue = 0;
  private successesValue = 0;
  private challengesValue = 0;
  private failuresValue = 0;
  private closed = false;

  constructor(options: HttpDriverProviderOptions) {
    this.name = options.name;
    this.family = options.family ?? 'http';
    this.driver = options.driver;
    this.supportsBinary = options.supportsBinary ?? true;
    this.supportsCrossOrigin = options.supportsCrossOrigin ?? true;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger;
    this.warmupHook = options.warmup;
    this.resetHook = options.reset;
  }

  public async send(url: string, init: RequestInit = {}): Promise<Response> {
    if (this.closed) {
      throw new AntibotUnavailableError(`Провайдер ${this.name} закрыт: запросы больше не выполняются`);
    }
    this.attemptsValue += 1;
    try {
      const response = await this.driver.send(url, init);
      this.successesValue += 1;
      this.lastSuccessAtValue = this.now();
      this.lastErrorValue = null;
      return response;
    } catch (error) {
      if (error instanceof BotCheckDetectedError) this.challengesValue += 1;
      else this.failuresValue += 1;
      this.lastErrorValue = errorMessage(error);
      throw error;
    }
  }

  public health(): AntibotProviderHealth {
    return {
      available: !this.closed,
      cooldownUntil: null,
      lastError: this.lastErrorValue,
      lastSuccessAt: this.lastSuccessAtValue,
      attempts: this.attemptsValue,
      successes: this.successesValue,
      challenges: this.challengesValue,
      failures: this.failuresValue,
    };
  }

  public async warmup(): Promise<boolean> {
    if (this.closed) return false;
    if (!this.warmupHook) return true;
    try {
      const ready = await this.warmupHook();
      if (!ready) this.lastErrorValue ??= `Провайдер ${this.name} не прошёл прогрев`;
      return ready;
    } catch (error) {
      // Причина прогрева нужна менеджеру для деградации: не глотаем её молча.
      this.lastErrorValue = errorMessage(error);
      this.failuresValue += 1;
      logAntibot(this.logger, 'debug', `Прогрев провайдера ${this.name} упал: ${this.lastErrorValue}`);
      return false;
    }
  }

  public async reset(): Promise<void> {
    this.lastErrorValue = null;
    this.lastSuccessAtValue = null;
    try {
      await this.resetHook?.();
    } catch (error) {
      logAntibot(this.logger, 'warn', `Сброс провайдера ${this.name} упал: ${errorMessage(error)}`);
    }
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.driver.close?.();
    } catch (error) {
      logAntibot(this.logger, 'warn', `Закрытие провайдера ${this.name} упало: ${errorMessage(error)}`);
    }
  }
}

/** Что цепочка запомнила об одной попытке: уходит в метрики менеджера и в doctor. */
export interface AntibotChainAttempt {
  /** Имя провайдера, который делал попытку. */
  provider: AntibotProviderName;
  url: string;
  /** HTTP-статус ответа; `null` — провайдер не дошёл до ответа (ошибка/челлендж). */
  status: number | null;
  elapsedMs: number;
  /** Провайдер увидел антибот-заглушку PlayerOK. */
  challenge: boolean;
  challengeKind: string | null;
  /** Текст ошибки; `null` при успехе. */
  error: string | null;
  /** Попытка закончилась ответом, который отдан вызывающему. */
  ok: boolean;
}

/** Настройки цепочки: провайдеры уже созданы и упорядочены менеджером. */
export interface AntibotChainOptions {
  /** Провайдеры в желаемом порядке: первый — самый предпочтительный. */
  providers: readonly AntibotProvider[];
  /** Origin страницы PlayerOK для проверки cross-origin; по умолчанию {@link DEFAULT_PAGE_ORIGIN}. */
  pageOrigin?: string;
  /** Сколько провайдеров максимум пробовать на один запрос; пусто — всех подходящих. */
  maxAttempts?: number;
  /**
   * Бюджет времени на один `send()` всей цепочкой, мс. По умолчанию
   * {@link DEFAULT_CHAIN_REQUEST_TIMEOUT_MS} (30 с — как таймаут транспорта);
   * `null` — без общего бюджета (не рекомендуется: сумма таймаутов провайдеров
   * превысит таймаут вызывающего).
   *
   * Бюджет соблюдается двумя способами: до каждой попытки проверяется остаток, а
   * провайдер получает сигнал, который абортится по исчерпании бюджета (вместе с
   * сигналом вызывающего через `AbortSignal.any`). Менеджер передаёт сюда тот же
   * `requests_timeout`, которым ограничен транспорт.
   */
  requestTimeoutMs?: number | null;
  /**
   * Провайдеры, ответ которых не доказывает проход антибота: прямой HTTP отдаёт
   * challenge-заглушку обычным `Response`, а не ошибкой. Такие провайдеры не
   * закрепляются первыми, иначе один удачный ответ «прямого» навсегда закрыл бы
   * дорогу настоящему обходу.
   */
  nonStickyProviders?: readonly AntibotProviderName[];
  /** База кулдауна, мс (по умолчанию 20 000). */
  cooldownBaseMs?: number;
  /** Потолок кулдауна, мс (по умолчанию 300 000). */
  cooldownMaxMs?: number;
  /** Джиттер кулдауна, доля от задержки (по умолчанию 0.2). */
  cooldownJitterRatio?: number;
  /** Часы, мс (подменяются в тестах). */
  now?: () => number;
  /** Источник случайности для джиттера (подменяется в тестах). */
  random?: () => number;
  logger?: AntibotLogger;
  /** Наблюдаемая метрика каждой попытки. */
  onResult?: (attempt: AntibotChainAttempt) => void;
}

/** Состояние провайдера глазами цепочки: кулдаун, счётчики и последняя ошибка. */
interface ProviderEntry {
  readonly provider: AntibotProvider;
  cooldownUntil: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  lastSuccessAt: number | null;
  attempts: number;
  successes: number;
  challenges: number;
  failures: number;
}

/**
 * Цепочка провайдеров обхода антибота: сама притворяется провайдером и умеет
 * ровно то, что обещает {@link AntibotProvider}, но решение о том, кто выполняет
 * запрос, принимается по правилам ротации.
 *
 * Правила:
 * - **sticky** — последний успешный провайдер пробуется первым (он только что доказал,
 *   что работает с этим IP и этими cookies);
 * - **ротация** — `BotCheckDetectedError`/`AntibotUnavailableError` и сетевые ошибки
 *   отправляют провайдера в кулдаун, запрос уходит следующему;
 * - **кулдаун** — база 20 с, x2 за каждую следующую ошибку подряд, потолок 5 минут и
 *   jitter; успех сбрасывает и кулдаун, и серию ошибок;
 * - **скип** — провайдер не получает запрос, если тело бинарное и у него нет
 *   `supportsBinary`, или адрес ведёт на чужой origin при `supportsCrossOrigin = false`;
 * - **отказ** — если не подошёл никто, наружу уходит последняя ошибка провайдера или
 *   `AntibotUnavailableError` с причиной (все на паузе / нет подходящих провайдеров).
 *
 * `warmup()` ленивый: греет провайдеров по порядку и останавливается на первом готовом.
 * `close()` закрывает всех.
 */
export class AntibotChain implements AntibotProvider {
  public readonly name: AntibotProviderName = 'chain';
  /** Цепочка — это HTTP-путь с ротацией; семьи провайдеров внутри сохраняются. */
  public readonly family: AntibotProviderFamily = 'http';
  /** Ограничения проверяются на каждом провайдере внутри, поэтому на уровне цепочки их нет. */
  public readonly supportsBinary = true;
  public readonly supportsCrossOrigin = true;

  private readonly entries: ProviderEntry[];
  private readonly providerList: readonly AntibotProvider[];
  private readonly pageOrigin: string;
  private readonly maxAttempts: number | null;
  private readonly requestTimeoutMs: number | null;
  private readonly nonSticky: ReadonlySet<string>;
  private readonly cooldownBaseMs: number;
  private readonly cooldownMaxMs: number;
  private readonly cooldownJitterRatio: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly logger: AntibotLogger | undefined;
  private readonly onResult: ((attempt: AntibotChainAttempt) => void) | undefined;

  private stickyProvider: AntibotProviderName | null = null;
  private lastProviderValue: AntibotProviderName | null = null;
  private lastErrorValue: string | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: AntibotChainOptions) {
    this.providerList = [...options.providers];
    this.entries = options.providers.map((provider) => ({
      provider,
      cooldownUntil: null,
      consecutiveFailures: 0,
      lastError: null,
      lastSuccessAt: null,
      attempts: 0,
      successes: 0,
      challenges: 0,
      failures: 0,
    }));
    this.pageOrigin = options.pageOrigin?.trim() || DEFAULT_PAGE_ORIGIN;
    this.maxAttempts = normalizeMaxAttempts(options.maxAttempts);
    this.requestTimeoutMs =
      options.requestTimeoutMs === null
        ? null
        : positiveOr(options.requestTimeoutMs, DEFAULT_CHAIN_REQUEST_TIMEOUT_MS);
    this.nonSticky = new Set<string>(options.nonStickyProviders ?? []);
    this.cooldownBaseMs = positiveOr(options.cooldownBaseMs, CHAIN_COOLDOWN_BASE_MS);
    this.cooldownMaxMs = positiveOr(options.cooldownMaxMs, CHAIN_COOLDOWN_MAX_MS);
    this.cooldownJitterRatio = clampRatio(options.cooldownJitterRatio ?? CHAIN_COOLDOWN_JITTER_RATIO);
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.logger = options.logger;
    this.onResult = options.onResult;
  }

  /** Провайдеры в настроенном порядке (без учёта sticky). */
  public get providers(): readonly AntibotProvider[] {
    return this.providerList;
  }

  /** Имена провайдеров в настроенном порядке — для `providersHealth()` менеджера. */
  public get names(): AntibotProviderName[] {
    return this.entries.map((entry) => entry.provider.name);
  }

  /** Провайдер, который последним успешно выполнил запрос; `null` — успехов ещё не было. */
  public get lastProvider(): AntibotProviderName | null {
    return this.lastProviderValue;
  }

  /** Последняя ошибка ротации; успех её сбрасывает. */
  public get lastError(): string | null {
    return this.lastErrorValue;
  }

  public get size(): number {
    return this.entries.length;
  }

  /**
   * Один запрос по цепочке: sticky-порядок, скипы, ротация, кулдауны.
   *
   * Время запроса ограничено бюджетом `requestTimeoutMs`: до каждой попытки
   * проверяется остаток, а провайдер получает сигнал с оставшимся временем,
   * объединённый с сигналом вызывающего. Поэтому сумма таймаутов провайдеров не
   * превышает таймаут транспорта.
   */
  public async send(url: string, init: RequestInit = {}): Promise<Response> {
    if (this.closed) {
      throw new AntibotUnavailableError(
        'Цепочка провайдеров antibot закрыта: запросы больше не выполняются',
      );
    }
    if (this.entries.length === 0) {
      throw new AntibotUnavailableError('В цепочке antibot нет ни одного провайдера');
    }
    if (init.signal?.aborted) throw abortReason(init.signal);

    const deadline =
      this.requestTimeoutMs === null ? null : performance.now() + this.requestTimeoutMs;
    const binary = isBinaryRequestBody(init.body);
    const crossOrigin = !isSameOrigin(url, this.pageOrigin);
    const candidates: ProviderEntry[] = [];
    const skipped: string[] = [];
    for (const entry of this.attemptOrder()) {
      const reason = providerSkipReason(entry.provider, binary, crossOrigin);
      if (reason) {
        skipped.push(`${entry.provider.name}: ${reason}`);
        continue;
      }
      candidates.push(entry);
    }
    if (skipped.length > 0) {
      logAntibot(
        this.logger,
        'debug',
        `Цепочка antibot не отдаёт запрос ${url} части провайдеров — ${skipped.join('; ')}`,
      );
    }
    if (candidates.length === 0) {
      throw new AntibotUnavailableError(
        `Ни один провайдер antibot не может выполнить запрос ${url}` +
          ` (${skipped.join('; ') || 'провайдеры не настроены'})`,
      );
    }

    const limit =
      this.maxAttempts === null ? candidates.length : Math.min(this.maxAttempts, candidates.length);
    const cooling: string[] = [];
    let attempts = 0;
    let lastError: unknown = null;
    let failed = false;

    for (const entry of candidates) {
      if (attempts >= limit) break;
      // Отмена вызывающим: следующий провайдер упрётся в тот же уже отменённый
      // сигнал, поэтому не начинаем новую попытку.
      if (init.signal?.aborted) throw abortReason(init.signal);
      if (deadline !== null && performance.now() >= deadline) {
        throw this.budgetExhaustedError(url, attempts, lastError);
      }
      if (this.isCoolingDown(entry)) {
        cooling.push(`${entry.provider.name} до ${formatTime(entry.cooldownUntil)}`);
        continue;
      }
      attempts += 1;
      entry.attempts += 1;
      const startedAt = performance.now();
      // Бюджет передаём провайдеру сигналом: так он обрывает своё ожидание сам,
      // а не только между попытками (браузер может быть занят прогревом).
      const attemptInit = withRemainingBudget(init, deadline);
      try {
        const response = await entry.provider.send(url, attemptInit);
        const elapsedMs = Math.round(performance.now() - startedAt);
        this.recordSuccess(entry, elapsedMs);
        this.emitAttempt({
          provider: entry.provider.name,
          url,
          status: response.status,
          elapsedMs,
          challenge: false,
          challengeKind: null,
          error: null,
          ok: true,
        });
        return response;
      } catch (error) {
        const elapsedMs = Math.round(performance.now() - startedAt);
        // Сигнал попытки, а не исходный: обрыв по бюджету — не сбой провайдера и
        // не повод для кулдауна/ротации.
        const rotate = this.recordFailure(entry, error, attemptInit.signal ?? init.signal);
        this.emitAttempt({
          provider: entry.provider.name,
          url,
          status: null,
          elapsedMs,
          challenge: error instanceof BotCheckDetectedError,
          challengeKind: null,
          error: errorMessage(error),
          ok: false,
        });
        if (!rotate) {
          if (attemptInit.signal?.aborted) {
            // Отмена вызывающим — его собственная ошибка; исчерпание бюджета —
            // доменная причина, по которой цепочка перестала пробовать. AbortError
            // от собственного таймаута бюджета причиной отказа провайдера не отдаём.
            if (init.signal?.aborted) throw error;
            throw this.budgetExhaustedError(
              url,
              attempts,
              isAbortErrorLike(error) ? null : error,
            );
          }
          throw error;
        }
        lastError = error;
        failed = true;
      }
    }

    if (deadline !== null && performance.now() >= deadline && lastError !== null) {
      throw this.budgetExhaustedError(url, attempts, lastError);
    }
    if (failed) throw lastError;
    if (cooling.length > 0) {
      throw new AntibotUnavailableError(
        `Все провайдеры antibot на паузе после ошибок: ${cooling.join(', ')}`,
      );
    }
    throw new AntibotUnavailableError(
      `Провайдеры antibot не смогли выполнить запрос ${url} (попыток: ${attempts})`,
    );
  }

  /** Ленивый прогрев: по порядку, до первого готового провайдера. */
  public async warmup(): Promise<boolean> {
    if (this.closed) return false;
    for (const entry of this.entries) {
      if (this.isCoolingDown(entry)) continue;
      const provider = entry.provider;
      if (typeof provider.warmup !== 'function') return true;
      try {
        if (await provider.warmup()) {
          logAntibot(this.logger, 'debug', `Провайдер ${provider.name} прогрет`);
          return true;
        }
        entry.lastError =
          readProviderHealth(provider)?.lastError ?? `Провайдер ${provider.name} не прошёл прогрев`;
        logAntibot(this.logger, 'warn', `Прогрев провайдера ${provider.name} не удался: ${entry.lastError}`);
      } catch (error) {
        entry.lastError = errorMessage(error);
        logAntibot(
          this.logger,
          'warn',
          `Прогрев провайдера ${provider.name} упал: ${entry.lastError}`,
        );
      }
    }
    return false;
  }

  /** Сброс залипшего состояния: кулдауны, серии ошибок, sticky и внутреннее состояние провайдеров. */
  public async reset(): Promise<void> {
    for (const entry of this.entries) {
      entry.cooldownUntil = null;
      entry.consecutiveFailures = 0;
      entry.lastError = null;
      if (typeof entry.provider.reset !== 'function') continue;
      try {
        await entry.provider.reset();
      } catch (error) {
        logAntibot(
          this.logger,
          'warn',
          `Сброс провайдера ${entry.provider.name} упал: ${errorMessage(error)}`,
        );
      }
    }
    this.stickyProvider = null;
    this.lastErrorValue = null;
  }

  /** Снимок по провайдерам в настроенном порядке. */
  public snapshot(): AntibotProviderHealth[] {
    return this.entries.map((entry) => {
      const own = readProviderHealth(entry.provider);
      const cooling = this.isCoolingDown(entry);
      return {
        available: !this.closed && !cooling && (own?.available ?? true),
        cooldownUntil: laterTime(own?.cooldownUntil ?? null, entry.cooldownUntil),
        lastError: entry.lastError ?? own?.lastError ?? null,
        lastSuccessAt: laterTime(own?.lastSuccessAt ?? null, entry.lastSuccessAt),
        attempts: entry.attempts,
        successes: entry.successes,
        challenges: entry.challenges,
        failures: entry.failures,
      };
    });
  }

  /** Агрегированный health цепочки: доступна, если доступен хоть один провайдер. */
  public health(): AntibotProviderHealth {
    const snapshot = this.snapshot();
    let cooldownUntil: number | null = null;
    let lastSuccessAt: number | null = null;
    let attempts = 0;
    let successes = 0;
    let challenges = 0;
    let failures = 0;
    for (const item of snapshot) {
      cooldownUntil = laterTime(cooldownUntil, item.cooldownUntil);
      lastSuccessAt = laterTime(lastSuccessAt, item.lastSuccessAt);
      attempts += item.attempts;
      successes += item.successes;
      challenges += item.challenges;
      failures += item.failures;
    }
    return {
      available: snapshot.some((item) => item.available),
      cooldownUntil,
      lastError: this.lastErrorValue,
      lastSuccessAt,
      attempts,
      successes,
      challenges,
      failures,
    };
  }

  /** Закрывает всех провайдеров; повторный вызов отдаёт тот же промис. */
  public async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      for (const entry of this.entries) {
        if (typeof entry.provider.close !== 'function') continue;
        try {
          await entry.provider.close();
        } catch (error) {
          logAntibot(
            this.logger,
            'warn',
            `Не удалось закрыть провайдера ${entry.provider.name}: ${errorMessage(error)}`,
          );
        }
      }
    })();
    return this.closePromise;
  }

  /** Порядок попыток: sticky-провайдер первым, остальные — в настроенном порядке. */
  private attemptOrder(): ProviderEntry[] {
    const sticky = this.stickyProvider;
    if (sticky === null) return [...this.entries];
    const index = this.entries.findIndex((entry) => entry.provider.name === sticky);
    if (index <= 0) return [...this.entries];
    const rest = this.entries.filter((_, position) => position !== index);
    return [this.entries[index], ...rest];
  }

  private isCoolingDown(entry: ProviderEntry): boolean {
    if (entry.cooldownUntil === null) return false;
    if (entry.cooldownUntil <= this.now()) {
      // Кулдаун истёк — снимаем, иначе провайдер остался бы в паузе навсегда.
      entry.cooldownUntil = null;
      return false;
    }
    return true;
  }

  private recordSuccess(entry: ProviderEntry, elapsedMs: number): void {
    entry.successes += 1;
    entry.consecutiveFailures = 0;
    entry.cooldownUntil = null;
    entry.lastError = null;
    entry.lastSuccessAt = this.now();
    this.lastProviderValue = entry.provider.name;
    this.lastErrorValue = null;
    if (this.nonSticky.has(entry.provider.name)) {
      // Ответ «прямого» провайдера не доказывает, что антибот пройден: закреплять
      // его первым — значит навсегда отрезать настоящий обход от запросов.
      logAntibot(
        this.logger,
        'debug',
        `Провайдер ${entry.provider.name} ответил за ${elapsedMs} мс, но не закрепляется: его ответ не доказывает проход антибота`,
      );
      return;
    }
    this.stickyProvider = entry.provider.name;
    logAntibot(
      this.logger,
      'debug',
      `Провайдер ${entry.provider.name} выполнил запрос за ${elapsedMs} мс — закрепляю его первым`,
    );
  }

  /**
   * Учитывает ошибку попытки и решает, идти ли к следующему провайдеру.
   * `false` — ошибка не наша (логическая или отмена вызывающим), её надо пробросить.
   */
  private recordFailure(
    entry: ProviderEntry,
    error: unknown,
    signal: AbortSignal | null | undefined,
  ): boolean {
    // Отмена вызывающим (таймаут транспорта) — не вина провайдера: следующий
    // провайдер упрётся в тот же уже отменённый сигнал.
    if (signal?.aborted) return false;
    const message = errorMessage(error);
    entry.lastError = message;
    this.lastErrorValue = message;
    if (error instanceof BotCheckDetectedError) {
      entry.challenges += 1;
      this.applyCooldown(entry);
      return true;
    }
    if (error instanceof AntibotUnavailableError) {
      entry.failures += 1;
      this.applyCooldown(entry);
      return true;
    }
    if (isNetworkError(error)) {
      entry.failures += 1;
      this.applyCooldown(entry);
      return true;
    }
    return false;
  }

  /**
   * Бюджет цепочки исчерпан. Если была хотя бы одна неудачная попытка, отдаём её
   * ошибку: вызывающему важнее причина отказа провайдера, чем факт дедлайна.
   */
  private budgetExhaustedError(url: string, attempts: number, lastError: unknown): Error {
    logAntibot(
      this.logger,
      'warn',
      `Цепочка antibot: бюджет ${this.requestTimeoutMs} мс исчерпан за ${attempts} попыток на ${url}`,
    );
    if (lastError instanceof Error) return lastError;
    return new AntibotUnavailableError(
      `Бюджет времени цепочки antibot (${this.requestTimeoutMs} мс) исчерпан на ${url} ` +
        (attempts > 0 ? `после ${attempts} попыток` : 'до первой попытки'),
    );
  }

  /** Экспоненциальный кулдаун с потолком и джиттером. */
  private applyCooldown(entry: ProviderEntry): void {
    entry.consecutiveFailures += 1;
    const exponent = Math.min(entry.consecutiveFailures - 1, 8);
    const raw = Math.min(this.cooldownBaseMs * 2 ** exponent, this.cooldownMaxMs);
    const jitter = raw * this.cooldownJitterRatio * (this.random() * 2 - 1);
    const delay = Math.max(0, Math.round(raw + jitter));
    entry.cooldownUntil = this.now() + delay;
    logAntibot(
      this.logger,
      'debug',
      `Провайдер ${entry.provider.name} на паузе ${delay} мс (${entry.consecutiveFailures} ошибок подряд)`,
    );
  }

  private emitAttempt(attempt: AntibotChainAttempt): void {
    if (!this.onResult) return;
    try {
      this.onResult(attempt);
    } catch (error) {
      logAntibot(this.logger, 'warn', `Обработчик результата цепочки упал: ${errorMessage(error)}`);
    }
  }
}

/** Почему провайдер не может взять этот запрос; `null` — может. */
function providerSkipReason(
  provider: AntibotProvider,
  binary: boolean,
  crossOrigin: boolean,
): string | null {
  if (binary && !provider.supportsBinary) {
    return 'не умеет бинарное тело (supportsBinary=false)';
  }
  if (crossOrigin && !provider.supportsCrossOrigin) {
    return 'не ходит на чужой origin (supportsCrossOrigin=false)';
  }
  return null;
}

function readProviderHealth(provider: AntibotProvider): AntibotProviderHealth | null {
  try {
    return provider.health();
  } catch {
    // Провайдер не обязан быть устойчивым к вызову health() в любой момент.
    return null;
  }
}

function laterTime(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  if (right === null) return left;
  return Math.max(left, right);
}

function normalizeMaxAttempts(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null;
  return Math.max(1, Math.floor(value));
}

function positiveOr(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return CHAIN_COOLDOWN_JITTER_RATIO;
  return Math.min(1, Math.max(0, value));
}

function normalizeName(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeNameList(value: readonly string[] | string | null | undefined): string[] {
  if (!value) return [];
  if (typeof value === 'string') return parseProviderList(value);
  return uniqueNames(value.map((name) => normalizeName(name)).filter((name) => name !== ''));
}

function uniqueNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

function formatTime(value: number | null): string {
  return value === null ? 'неизвестно' : new Date(value).toISOString();
}

/**
 * Копия init с сигналом, ограниченным остатком бюджета цепочки. Сигнал вызывающего
 * не подменяется, а объединяется: отмена любого из них обрывает попытку.
 */
function withRemainingBudget(init: RequestInit, deadline: number | null): RequestInit {
  if (deadline === null) return init;
  const remainingMs = Math.max(1, Math.ceil(deadline - performance.now()));
  const timeoutSignal = AbortSignal.timeout(remainingMs);
  const callerSignal = init.signal ?? null;
  return {
    ...init,
    signal: callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal,
  };
}

/** Отмена браузерным/undici-таймаутом: имя AbortError или TimeoutError. */
function isAbortErrorLike(error: unknown): boolean {
  return (
    error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

/** Причина отмены вызывающим: исходная (если это Error), иначе AbortError. */
function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('Запрос через цепочку antibot отменён вызывающим кодом');
  error.name = 'AbortError';
  return error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
