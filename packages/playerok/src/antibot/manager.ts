import { ProxyAgent } from 'undici';
import { AntibotUnavailableError } from '../errors.js';
import type { AntibotMode, AntibotRuntime } from '../http-client.js';
import { UndiciHttpDriver } from '../http-client.js';
import { BrowserProvider } from './browser-provider.js';
import {
  AntibotChain,
  DEFAULT_PAGE_ORIGIN,
  HttpDriverProvider,
  resolveProviderOrder,
  type AntibotChainAttempt,
} from './chain.js';
import { FlareSolverrProvider } from './flaresolverr-provider.js';
import { logAntibot, type AntibotLogger } from './logger.js';
import {
  PokshieldProcessManager,
  maskProxyUrl,
  normalizeProxyUrl,
  type SidecarController,
  type SidecarRuntime,
} from './process-manager.js';
import type { AntibotProvider, AntibotProviderHealth } from './provider.js';
import type { SidecarEndpoint, SidecarHealth, SidecarResultMeta } from './protocol.js';
import { SidecarDriver } from './sidecar-driver.js';

/** Жизненный цикл antibot-слоя: от «ещё не трогали» до «сдались и ходим напрямую». */
export type AntibotStatus = 'idle' | 'starting' | 'ready' | 'degraded' | 'closed';

/** Soft TTL для упреждающего прогрева __ddg*-cookies (15 минут). */
export const DEFAULT_COOKIE_SOFT_TTL_MS = 15 * 60 * 1000;
/** Разброс Soft TTL (±90 с), чтобы клиенты не прогревались синхронно. */
export const COOKIE_SOFT_TTL_JITTER_MS = 90 * 1000;

export interface AntibotDiagnostics {
  enabled: boolean;
  mode: AntibotMode;
  status: AntibotStatus;
  activeProvider: string | null;
  impersonate: string | null;
  challenges: number;
  singleflightSaved: number;
  cookieAgeSeconds: number | null;
  lastError: string | null;
  providers: Record<string, AntibotProviderHealth>;
}

/**
 * Настройки antibot-слоя — то, что приходит из `playerok.api.antibot`.
 * Слой выключен либо явным `enabled: false`, либо `mode: 'off'`.
 */
export interface AntibotOptions {
  /** Полный выключатель слоя; `false` эквивалентен `mode: 'off'`. */
  enabled?: boolean;
  /** `off` — только прямой HTTP; `auto` — включаться по challenge; `always` — сразу цепочка. */
  mode?: AntibotMode;
  /**
   * Порядок провайдеров обхода. Пусто — env `PKH_ANTIBOT_PROVIDERS`, затем
   * `['curl-cffi', 'browser', 'direct']`; `flaresolverr` добавляется, если задан
   * его адрес. Неизвестные имена пропускаются с предупреждением в лог.
   */
  providers?: readonly string[];
  /** Сколько провайдеров максимум пробовать на один запрос; пусто — всех подходящих. */
  maxAttempts?: number;
  /** Настройки браузерного провайдера (headless Chrome по CDP). */
  browser?: {
    /**
     * Явный путь к Chrome. В настройках это `playerok.api.antibot.browser.chrome`
     * (env-переопределение — PKH_ANTIBOT_CHROME); иначе PKH_CHROME → системные пути.
     */
    chromePath?: string;
    /** `false` — не создавать провайдера вовсе. */
    enabled?: boolean;
  };
  /** Настройки внешнего решателя FlareSolverr. */
  flaresolverr?: {
    /** Адрес сервиса; пусто — env `PKH_ANTIBOT_FLARESOLVERR_URL`. */
    url?: string;
    /** `false` — не создавать провайдера вовсе. */
    enabled?: boolean;
  };
  /**
   * Origin страницы PlayerOK: относительно него проверяется «чужой» запрос и из него
   * выполняется браузерный провайдер. По умолчанию `https://playerok.com`.
   */
  pageOrigin?: string;
  /** Явный путь к python-интерпретатору (иначе PKH_PYTHON → venv → python3). */
  pythonPath?: string;
  /** Желаемый curl_cffi-профиль (`chrome`, `chrome124`, ...); пусто — авто-ротация sidecar. */
  impersonate?: string;
  /**
   * Прокси для всех путей обхода: sidecar (`--proxy`), прямой HTTP (`ProxyAgent`)
   * и Chrome (`--proxy-server`). Один прокси на всех обязателен: иначе exit-IP
   * браузера отличается от IP sidecar/direct, cookies и сессия рассогласованы, а
   * DDoS-Guard чаще показывает challenge вместо страницы.
   * Без схемы нормализуется в `http://`. Смена прокси требует нового менеджера:
   * транспорт пересоздаётся в `PlayerokService.reconfigureTransport()`, и старый
   * процесс гасится вместе с драйвером.
   */
  proxy?: string | null;
  /** Предпочтительный порт sidecar; 0 — любой свободный. */
  port?: number;
  /**
   * Таймаут одного HTTP-запроса через sidecar и общий бюджет времени на цепочку
   * провайдеров, мс (по умолчанию 30 000). Это тот же `requests_timeout`, которым
   * ограничен транспорт: без общего бюджета цепочка могла бы потратить таймаут
   * дважды (sidecar + браузер) и превысить таймаут вызывающего.
   */
  timeoutMs?: number;
  /** Ожидание /healthz при старте, мс (по умолчанию 8 000). */
  healthTimeoutMs?: number;
  /** Каталог python-пакета `pokshield`; по умолчанию ищется рядом с `v2/`. */
  sidecarDir?: string;
  /** Логгер; подходит cordis `ctx.logger('playerok.antibot')`. */
  logger?: AntibotLogger;
  /**
   * PlayerOK прислал новые cookies (например, обновил сессию в ответе): заголовок
   * целиком и имена изменившихся cookies. Вызывается только если строка изменилась.
   */
  onCookiesUpdated?: (header: string, names: string[]) => void;
  /** Подмена запуска sidecar (тесты или внешний supervisor). */
  controller?: SidecarController;
}

/**
 * Единственная точка, которая знает про режимы antibot, порядок провайдеров и деградацию:
 * - лениво поднимает первого готового провайдера цепочки (только когда реально понадобился);
 * - отдаёт {@link AntibotChain} для {@link GraphQLHttpClient} и считает challenge'и;
 * - при полном отсутствии провайдеров обхода выключает себя (`enabled = false`), логирует
 *   warn и возвращает `null`, чтобы транспорт пробросил исходную ошибку PlayerOK.
 */
export class AntibotManager implements AntibotRuntime {
  public readonly mode: AntibotMode;
  /** Становится `false` после деградации — слой больше не пытается подниматься. */
  public enabled: boolean;
  public lastError: string | null = null;
  /** Метрика последней попытки цепочки: провайдер, статус, impersonate и латентность. */
  public lastResult: SidecarResultMeta | null = null;
  /** Последний выбранный curl_cffi-профиль (из /healthz или из ответа на запрос). */
  public impersonate: string | null = null;
  public readonly logger?: AntibotLogger;

  private readonly options: AntibotOptions;
  private readonly controller: SidecarController;
  private driverInstance: SidecarDriver | null = null;
  private directDriverInstance: UndiciHttpDriver | null = null;
  private chainInstance: AntibotChain | null = null;
  private startPromise: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private statusValue: AntibotStatus = 'idle';
  private closed = false;
  private lastCookiesHeader = '';
  private challengeCountValue = 0;
  private lastChallengeAtValue: string | null = null;
  private pendingSidecarMeta: SidecarResultMeta | null = null;
  private lastProviderName: string | null = null;
  private warmupInFlight: Promise<void> | null = null;
  private singleflightSavedValue = 0;
  private lastWarmupAtMs: number | null = null;
  private nextSoftWarmupAtMs: number | null = null;

  constructor(options: AntibotOptions = {}) {
    this.options = options;
    this.mode = options.mode ?? 'auto';
    this.enabled = options.enabled !== false && this.mode !== 'off';
    this.logger = options.logger;
    this.controller =
      options.controller ??
      new PokshieldProcessManager({
        pythonPath: options.pythonPath,
        impersonate: options.impersonate,
        proxy: options.proxy,
        port: options.port,
        sidecarDir: options.sidecarDir,
        healthTimeoutMs: options.healthTimeoutMs,
        logger: options.logger,
      });
  }

  public get status(): AntibotStatus {
    return this.statusValue;
  }

  /** Сколько раз PlayerOK ответил антибот-проверкой. */
  public get challenges(): number {
    return this.challengeCountValue;
  }

  public get lastChallengeAt(): string | null {
    return this.lastChallengeAtValue;
  }

  /** Провайдер, который последним успешно выполнил запрос (sticky-выбор цепочки). */
  public get lastProvider(): string | null {
    return this.lastProviderName;
  }

  /** Число параллельных обращений, объединённых через Singleflight при прогреве сессии. */
  public get singleflightSaved(): number {
    return this.singleflightSavedValue;
  }

  /** Возраст последнего прогрева cookies (секунд), или `null`, если прогрева ещё не было. */
  public get cookieAgeSeconds(): number | null {
    if (this.lastWarmupAtMs === null) return null;
    return Math.max(0, Math.round((Date.now() - this.lastWarmupAtMs) / 1000));
  }

  public isAvailable(): boolean {
    return this.enabled && this.statusValue === 'ready';
  }

  /**
   * Singleflight-обновление сессии: параллельные вызовы объединяются в один реальный
   * прогрев активного провайдера (и учитываются в `singleflightSaved`).
   */
  public async refreshSessionSingleflight(): Promise<void> {
    if (!this.enabled || this.closed) return;
    if (this.warmupInFlight) {
      this.singleflightSavedValue += 1;
      return this.warmupInFlight;
    }
    let run: Promise<void> | null = null;
    run = (async () => {
      try {
        await this.ensureStarted();
        const chain = this.chain();
        const targetName = this.lastProviderName;
        const provider =
          (targetName ? chain.providers.find((p) => p.name === targetName) : undefined) ??
          chain.providers.find((p) => p.name !== 'direct');
        if (provider && typeof provider.warmup === 'function') {
          await provider.warmup();
          this.markWarmupTimestamp();
        }
      } catch {
        // non-fatal: regular chain handles fallback per request
      } finally {
        if (this.warmupInFlight === run) this.warmupInFlight = null;
      }
    })();
    this.warmupInFlight = run;
    return run;
  }

  /** Упреждающий Soft-TTL прогрев до истечения ~20-минутной куки DDoS-Guard. */
  public async ensureSessionFresh(): Promise<void> {
    if (!this.enabled || this.closed || this.statusValue !== 'ready') return;
    if (this.nextSoftWarmupAtMs === null || Date.now() < this.nextSoftWarmupAtMs) return;
    await this.refreshSessionSingleflight();
  }

  public getDiagnostics(): AntibotDiagnostics {
    return {
      enabled: this.enabled,
      mode: this.mode,
      status: this.statusValue,
      activeProvider: this.lastProviderName,
      impersonate: this.impersonate,
      challenges: this.challengeCountValue,
      singleflightSaved: this.singleflightSavedValue,
      cookieAgeSeconds: this.cookieAgeSeconds,
      lastError: this.lastError,
      providers: this.providersHealth(),
    };
  }

  private markWarmupTimestamp(): void {
    const now = Date.now();
    this.lastWarmupAtMs = now;
    const jitter = Math.round((Math.random() * 2 - 1) * COOKIE_SOFT_TTL_JITTER_MS);
    this.nextSoftWarmupAtMs = now + DEFAULT_COOKIE_SOFT_TTL_MS + jitter;
  }

  /**
   * Цепочка провайдеров — то, что получает {@link GraphQLHttpClient}. Синхронная:
   * sidecar и Chrome поднимаются лениво, при первом `send`, поэтому режим `always`
   * не требует async-конструктора у транспорта.
   */
  public driver(): AntibotChain {
    return this.chain();
  }

  /** Цепочка провайдеров; создаётся один раз и живёт до `close()`. */
  public chain(): AntibotChain {
    if (!this.chainInstance) {
      const chain = this.buildChain();
      this.chainInstance = chain;
      if (this.closed) {
        // Менеджер уже закрыт: не оставляем за собой поднятых процессов.
        void chain.close();
      }
    }
    return this.chainInstance;
  }

  /**
   * Поднимает первого готового провайдера цепочки и отдаёт её. `null` означает
   * деградацию — она уже залогирована, вызывающий обязан пробросить исходную
   * ошибку PlayerOK.
   */
  public async acquire(): Promise<AntibotChain | null> {
    if (!this.enabled || this.closed) return null;
    try {
      await this.ensureStarted();
    } catch {
      return null;
    }
    return this.chain();
  }

  /** Явный старт (doctor, мастера настройки): бросает ошибку, если провайдеров нет. */
  public async start(): Promise<void> {
    if (!this.enabled) {
      throw new AntibotUnavailableError(
        'Антибот-слой отключён настройками (playerok.api.antibot: enabled=false или mode=off)',
      );
    }
    try {
      await this.ensureStarted();
    } catch (error) {
      // Публичный контракт start() — AntibotUnavailableError с причиной запуска;
      // в auto/always-режимах исходная ошибка PlayerOK пробрасывается отдельно.
      if (error instanceof AntibotUnavailableError) throw error;
      throw new AntibotUnavailableError(
        `Не удалось поднять провайдеров antibot: ${errorMessage(error)}`,
      );
    }
  }

  /** `null` — слой выключен, деградировал, не содержит curl-cffi или sidecar не ответил. */
  public async health(): Promise<SidecarHealth | null> {
    if (!this.enabled || this.closed) return null;
    try {
      await this.ensureStarted();
    } catch {
      return null;
    }
    if (!this.hasProvider('curl-cffi')) return null;
    try {
      return await this.controller.health();
    } catch (error) {
      this.lastError = errorMessage(error);
      return null;
    }
  }

  /** Состояние каждого провайдера по имени — для doctor'а и диагностики. */
  public providersHealth(): Record<string, AntibotProviderHealth> {
    const chain = this.chain();
    const snapshot = chain.snapshot();
    const health: Record<string, AntibotProviderHealth> = {};
    chain.names.forEach((name, index) => {
      const item = snapshot[index];
      if (item) health[name] = item;
    });
    return health;
  }

  /** Снимок health по провайдерам в порядке цепочки. */
  public providersSnapshot(): AntibotProviderHealth[] {
    return this.chain().snapshot();
  }

  /** PlayerOK ответил challenge: включаем цепочку (auto) и фиксируем событие. */
  public notifyChallenge(): void {
    this.challengeCountValue += 1;
    this.lastChallengeAtValue = new Date().toISOString();
    logAntibot(
      this.logger,
      'warn',
      `PlayerOK ответил антибот-проверкой (${this.challengeCountValue}); переключаюсь на цепочку провайдеров antibot`,
    );
  }

  /**
   * Cookie-sync от провайдера. Дубли одной и той же строки не пробрасываем: иначе
   * каждый ответ писал бы конфиг на диск без реального изменения.
   */
  public onCookiesUpdated(header: string, names: string[]): void {
    const normalized = header.trim();
    if (!normalized || names.length === 0) return;
    if (normalized === this.lastCookiesHeader) return;
    this.lastCookiesHeader = normalized;
    try {
      this.options.onCookiesUpdated?.(normalized, names);
    } catch (error) {
      logAntibot(
        this.logger,
        'warn',
        `Обработчик обновлённых cookies упал: ${errorMessage(error)}`,
      );
    }
  }

  public async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      // Цепочка закрывает всех провайдеров, а curl-cffi-провайдер — сам SidecarDriver,
      // который уже гасит процесс контроллера через onClose. Контроллер зовём напрямую
      // только если цепочка так и не понадобилась: иначе close() был бы неидемпотентным
      // для кастомных контроллеров.
      try {
        if (this.chainInstance) await this.chainInstance.close();
        else await this.controller.close();
      } catch {
        // процесс мог уже умереть — это не ошибка закрытия
      }
      if (this.statusValue !== 'degraded') this.statusValue = 'closed';
    })();
    return this.closePromise;
  }

  private hasProvider(name: string): boolean {
    return this.chain().names.includes(name);
  }

  /** Собирает провайдеров в порядке из настроек/env и оборачивает их в цепочку. */
  private buildChain(): AntibotChain {
    const order = resolveProviderOrder({
      providers: this.options.providers,
      flaresolverr: this.options.flaresolverr,
    });
    const providers: AntibotProvider[] = [];
    for (const name of order) {
      const provider = this.createProvider(name);
      if (provider) providers.push(provider);
    }
    logAntibot(
      this.logger,
      'debug',
      `Цепочка antibot собрана: ${providers.map((provider) => provider.name).join(' → ') || 'пусто'}`,
    );
    return new AntibotChain({
      providers,
      pageOrigin: this.options.pageOrigin ?? DEFAULT_PAGE_ORIGIN,
      maxAttempts: this.options.maxAttempts,
      // Тот же таймаут, что у транспорта: сумма попыток по цепочке не должна
      // превысить бюджет одного запроса (см. AntibotChainOptions.requestTimeoutMs).
      ...(this.options.timeoutMs !== undefined ? { requestTimeoutMs: this.options.timeoutMs } : {}),
      // Прямой HTTP — аварийный выход, а не доказательство обхода: его ответ
      // (часто 403-заглушка) не должен закреплять его первым в цепочке.
      nonStickyProviders: ['direct'],
      logger: this.logger,
      onResult: (attempt) => {
        this.recordChainAttempt(attempt);
      },
    });
  }

  private createProvider(name: string): AntibotProvider | null {
    switch (name) {
      case 'curl-cffi':
        return this.createSidecarProvider();
      case 'browser':
        return this.createBrowserProvider();
      case 'flaresolverr':
        return this.createFlareSolverrProvider();
      case 'direct':
        return this.createDirectProvider();
      default:
        logAntibot(
          this.logger,
          'warn',
          `Неизвестный провайдер antibot «${name}»: пропускаю (доступны curl-cffi, browser, flaresolverr, direct)`,
        );
        return null;
    }
  }

  /** curl_cffi через локальный python-sidecar pokshield. */
  private createSidecarProvider(): AntibotProvider {
    return new HttpDriverProvider({
      name: 'curl-cffi',
      family: 'http',
      driver: this.sidecarDriver(),
      supportsBinary: true,
      supportsCrossOrigin: true,
      warmup: () => this.warmupSidecar(),
      logger: this.logger,
    });
  }

  /** Headless Chrome по CDP: решает JS-челлендж и делает запрос из контекста страницы. */
  private createBrowserProvider(): AntibotProvider | null {
    if (this.options.browser?.enabled === false) {
      logAntibot(this.logger, 'debug', 'Браузерный провайдер antibot выключен настройками');
      return null;
    }
    const chromePath = this.options.browser?.chromePath?.trim();
    const proxy = this.options.proxy?.trim();
    if (proxy) {
      logAntibot(
        this.logger,
        'debug',
        `Браузерный провайдер antibot ходит через прокси ${maskProxyUrl(proxy) ?? '***'}: ` +
          'exit-IP совпадает со sidecar и direct',
      );
    }
    try {
      return new BrowserProvider({
        baseUrl: this.options.pageOrigin ?? DEFAULT_PAGE_ORIGIN,
        ...(chromePath ? { chromePath } : {}),
        // Один и тот же прокси у sidecar, direct и Chrome: иначе браузер выходит
        // с другого exit-IP, чем сторона, получившая cookies, и DDoS-Guard видит
        // смену адреса. Маскированный адрес — только для лога, без секретов.
        proxy: this.options.proxy ?? null,
        logger: this.logger,
      });
    } catch (error) {
      logAntibot(
        this.logger,
        'warn',
        `Браузерный провайдер antibot не создан: ${errorMessage(error)}`,
      );
      return null;
    }
  }

  /** Внешний сервис-решатель FlareSolverr. */
  private createFlareSolverrProvider(): AntibotProvider | null {
    const settings = this.options.flaresolverr;
    if (settings?.enabled === false) {
      logAntibot(this.logger, 'debug', 'FlareSolverr-провайдер antibot выключен настройками');
      return null;
    }
    const url = settings?.url?.trim();
    try {
      return new FlareSolverrProvider({
        ...(url ? { url } : {}),
        logger: this.logger,
        // Cookie-sync решателя идёт тем же путём, что и у sidecar: обновлённые
        // cf_clearance/__ddg* нельзя терять между запросами.
        onCookiesUpdated: (header, names) => {
          this.onCookiesUpdated(header, names);
        },
      });
    } catch (error) {
      logAntibot(
        this.logger,
        'warn',
        `FlareSolverr-провайдер antibot не создан: ${errorMessage(error)}`,
      );
      return null;
    }
  }

  /** Прямой HTTP-путь: последний рубеж, когда все способы обхода отказали. */
  private createDirectProvider(): AntibotProvider {
    return new HttpDriverProvider({
      name: 'direct',
      family: 'http',
      driver: this.directDriver(),
      supportsBinary: true,
      supportsCrossOrigin: true,
      logger: this.logger,
    });
  }

  private sidecarDriver(): SidecarDriver {
    this.driverInstance ??= new SidecarDriver({
      endpoint: () => this.endpoint(),
      impersonate: this.options.impersonate,
      timeoutMs: this.options.timeoutMs,
      logger: this.logger,
      onCookiesUpdated: (header, names) => {
        this.onCookiesUpdated(header, names);
      },
      onResult: (result) => {
        this.recordSidecarResult(result);
      },
      onClose: async () => {
        await this.controller.close();
      },
    });
    return this.driverInstance;
  }

  private directDriver(): UndiciHttpDriver {
    if (this.directDriverInstance) return this.directDriverInstance;
    const proxyUrl = normalizeProxyUrl(this.options.proxy);
    if (!proxyUrl) {
      this.directDriverInstance = new UndiciHttpDriver();
      return this.directDriverInstance;
    }
    try {
      this.directDriverInstance = new UndiciHttpDriver(new ProxyAgent(proxyUrl));
    } catch (error) {
      logAntibot(
        this.logger,
        'warn',
        `Прокси для прямого провайдера antibot не принят (${errorMessage(error)}): хожу без прокси`,
      );
      this.directDriverInstance = new UndiciHttpDriver();
    }
    return this.directDriverInstance;
  }

  /** Прогрев curl-cffi: поднять sidecar и убедиться, что в нём есть рабочий curl_cffi. */
  private async warmupSidecar(): Promise<boolean> {
    const runtime = await this.ensureSidecar();
    if (runtime.health.impersonate) this.impersonate = runtime.health.impersonate;
    if (!isCurlCffiAvailable(runtime.health)) {
      throw new AntibotUnavailableError(
        `curl_cffi недоступен в sidecar (python=${runtime.health.python || '?'}): установите curl_cffi или задайте playerok.api.antibot.python`,
      );
    }
    // Дешёвый слой обхода: sidecar открывает главную PlayerOK тем же профилем и
    // забирает __ddg*/cf_clearance в cookie-банк сессии, чтобы первый же GraphQL-
    // запрос не тратил попытку на challenge. Сбой прогрева (он никогда не бросает)
    // готовность провайдера не отменяет: запросы всё равно имеют смысл.
    const warmed = await this.sidecarDriver().warmup();
    logAntibot(
      this.logger,
      'debug',
      `Прогрев главной страницы через sidecar: ${warmed ? 'антибот-проверки нет' : 'не удался или поймал challenge'}`,
    );
    return true;
  }

  /** Метрика последнего ответа sidecar: кладём «в стойло» до попытки цепочки. */
  private recordSidecarResult(result: SidecarResultMeta): void {
    if (result.impersonate) this.impersonate = result.impersonate;
    this.pendingSidecarMeta = result;
    if (result.challenge) {
      logAntibot(
        this.logger,
        'warn',
        `Sidecar получил антибот-проверку (${result.challengeKind ?? 'unknown'}) на ${result.url}`,
      );
    }
  }

  /**
   * Метрика одной попытки цепочки. Для curl-cffi подмешиваем детали sidecar
   * (impersonate и его собственная латентность), но только если они относятся к этой
   * же попытке: успех ↔ успешный ответ, challenge ↔ challenge. Иначе остаётся
   * измерение цепочки — иначе протухшая метрика выдала бы чужой ответ за этот.
   */
  private recordChainAttempt(attempt: AntibotChainAttempt): void {
    if (attempt.ok) this.lastProviderName = attempt.provider;
    const pending = attempt.provider === 'curl-cffi' ? this.pendingSidecarMeta : null;
    this.pendingSidecarMeta = null;
    const merge =
      pending !== null &&
      ((attempt.ok && !pending.challenge) || (attempt.challenge && pending.challenge));
    this.lastResult =
      merge && pending
        ? { ...pending, provider: attempt.provider }
        : {
            url: attempt.url,
            status: attempt.status ?? 0,
            elapsedMs: attempt.elapsedMs,
            impersonate: null,
            challenge: attempt.challenge,
            challengeKind: attempt.challengeKind,
            at: new Date().toISOString(),
            provider: attempt.provider,
          };
    if (!merge && attempt.challenge) {
      logAntibot(
        this.logger,
        'warn',
        `Провайдер ${attempt.provider} получил антибот-проверку на ${attempt.url}`,
      );
    }
  }

  /**
   * Поднимает sidecar и переводит любую ошибку запуска в `AntibotUnavailableError`:
   * контракт провайдера требует, чтобы «инфраструктура не поднялась» была отдельным
   * классом ошибки, иначе цепочка сочла бы это логическим сбоем и не перешла к
   * следующему провайдеру.
   */
  private async ensureSidecar(): Promise<SidecarRuntime> {
    try {
      return await this.controller.ensureRunning();
    } catch (error) {
      throw new AntibotUnavailableError(
        `Sidecar pokshield не запустился: ${errorMessage(error)}`,
      );
    }
  }

  private async endpoint(): Promise<SidecarEndpoint> {
    const runtime = await this.ensureSidecar();
    if (runtime.health.impersonate) this.impersonate = runtime.health.impersonate;
    if (!isCurlCffiAvailable(runtime.health)) {
      throw new AntibotUnavailableError(
        'curl_cffi не установлен в python-sidecar pokshield — обход антибота невозможен',
      );
    }
    return { baseUrl: runtime.baseUrl, token: runtime.token };
  }

  private ensureStarted(): Promise<void> {
    if (this.statusValue === 'ready') return Promise.resolve();
    this.startPromise ??= this.startInternal();
    return this.startPromise;
  }

  /**
   * Прогрев цепочки: идём по провайдерам обхода по порядку и останавливаемся на первом
   * готовом — поднимать Chrome, когда работает curl_cffi, незачем. Прямой HTTP
   * (`direct`) прогревом не считается: когда все способы обхода отвалились, слой
   * деградирует ровно как раньше, а не притворяется работающим.
   */
  private async startInternal(): Promise<void> {
    if (this.closed) {
      throw new AntibotUnavailableError('Антибот-слой уже закрыт');
    }
    this.statusValue = 'starting';
    const chain = this.chain();
    logAntibot(
      this.logger,
      'info',
      `Готовлю цепочку провайдеров antibot: ${chain.names.join(' → ') || 'пусто'}`,
    );
    try {
      const bypass = chain.providers.filter((provider) => provider.name !== 'direct');
      if (bypass.length === 0) {
        throw new AntibotUnavailableError(
          'В цепочке antibot нет ни одного провайдера обхода (кроме прямого HTTP): обходить антибот нечем',
        );
      }
      const reasons: string[] = [];
      let ready: string | null = null;
      for (const provider of bypass) {
        if (typeof provider.warmup !== 'function') {
          // Драйверу без прогрева (например, внешнему) доверяем сразу.
          ready = provider.name;
          break;
        }
        logAntibot(this.logger, 'debug', `Прогреваю провайдера antibot ${provider.name}`);
        try {
          if (await provider.warmup()) {
            ready = provider.name;
            break;
          }
        } catch (error) {
          reasons.push(`${provider.name}: ${errorMessage(error)}`);
          continue;
        }
        reasons.push(`${provider.name}: ${providerHealthMessage(provider)}`);
      }
      if (ready === null) {
        throw new AntibotUnavailableError(
          `Ни один провайдер antibot не готов: ${reasons.join('; ') || 'причины не сообщены'}`,
        );
      }
      if (this.closed) {
        throw new AntibotUnavailableError('Антибот-слой закрыт во время прогрева провайдеров');
      }
      this.statusValue = 'ready';
      this.lastError = null;
      this.markWarmupTimestamp();
      logAntibot(
        this.logger,
        'info',
        `Цепочка antibot готова (первый провайдер: ${ready}, impersonate=${this.impersonate ?? 'auto'})`,
      );
    } catch (error) {
      this.degrade(error);
      throw error;
    }
  }

  private degrade(error: unknown): void {
    this.enabled = false;
    this.lastError = errorMessage(error);
    if (!this.closed) this.statusValue = 'degraded';
    logAntibot(
      this.logger,
      'warn',
      `Антибот-обход недоступен, запросы PlayerOK пойдут напрямую: ${this.lastError}`,
    );
  }
}

/**
 * Есть ли в /healthz рабочий curl_cffi. Строковые «none/not installed» из
 * разных версий sidecar трактуем как отсутствие так же, как `null`.
 */
export function isCurlCffiAvailable(health: SidecarHealth): boolean {
  const value = health.curl_cffi;
  if (value === null) return false;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return (
      normalized !== '' &&
      !['none', 'null', 'false', 'not installed', 'missing', 'absent'].includes(normalized)
    );
  }
  return true;
}

function providerHealthMessage(provider: AntibotProvider): string {
  try {
    return provider.health().lastError ?? 'недоступен';
  } catch {
    return 'недоступен';
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
