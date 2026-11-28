import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AntibotUnavailableError, BotCheckDetectedError } from '../errors.js';
import { detectChallenge } from '../http-client.js';
import {
  CdpClient,
  CdpCommandError,
  CdpError,
  CdpSessionClosedError,
  type CdpClientOptions,
  type CdpSendOptions,
} from './cdp.js';
import { logAntibot, type AntibotLogger } from './logger.js';
import { maskProxyUrl, normalizeProxyUrl } from './process-manager.js';
import type { AntibotProvider, AntibotProviderHealth } from './provider.js';
import { encodeMultipart } from './sidecar-driver.js';

/** Таймаут прогрева по умолчанию: запуск Chrome, открытие страницы и решение JS-челленджа. */
export const DEFAULT_BROWSER_WARMUP_TIMEOUT_MS = 25_000;

/** Таймаут одного запроса, выполняемого из контекста страницы. */
export const DEFAULT_BROWSER_REQUEST_TIMEOUT_MS = 30_000;

/** Потолок ответа PlayerOK: больше браузер не отдаёт через Runtime.evaluate без риска уронить вкладку. */
export const MAX_BROWSER_RESPONSE_BYTES = 25 * 1024 * 1024;

/** Путь установленного Google Chrome на macOS. */
export const MACOS_CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

/** Имена бинарников, которые ищутся в PATH, если явный путь не задан. */
export const DEFAULT_CHROME_PATH_CANDIDATES: readonly string[] = ['google-chrome', 'chromium', 'chrome'];

/** Версия, которую подставляем в UA, если `--version` у Chrome не прочитался. */
export const FALLBACK_CHROME_VERSION = '131.0.0.0';

/**
 * UA-шаблон настоящего Chrome. `HeadlessChrome` здесь появиться не может: DDoS-Guard
 * отличает headless-браузер по этому токену так же уверенно, как по `navigator.webdriver`.
 */
const CHROME_USER_AGENT_TEMPLATE =
  'Mozilla/5.0 (%PLATFORM%) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/%VERSION% Safari/537.36';

/** Интервал опроса челленджа во время прогрева. */
const CHALLENGE_POLL_INTERVAL_MS = 300;

/** Cookies, которые DDoS-Guard/Cloudflare выставляют только после решения проверки. */
const CHALLENGE_COOKIE_PREFIXES: readonly string[] = ['__ddg', 'cf_clearance'];

/** Сколько первых КБ HTML достаточно, чтобы увидеть маркеры заглушки. */
const CHALLENGE_HTML_LIMIT = 32_768;

/** Тело больше этого не декодируем в текст ради поиска маркеров. */
const CHALLENGE_INSPECT_MAX_BYTES = 1024 * 1024;

/** Сколько держим хвост stderr Chrome — только для текста ошибки. */
const CHROME_STDERR_TAIL_LIMIT = 4096;
const CHROME_STDERR_HINT_LIMIT = 300;

/** Минимальный бюджет одной CDP-команды: меньше нет смысла, таймаут уже наступил. */
const MIN_CDP_COMMAND_TIMEOUT_MS = 250;

/**
 * Сколько раз повторять evaluate, если Chrome навигировался посреди запроса
 * (`-32000 Inspected target navigated or closed`). DDoS-Guard перезагружает документ
 * вскоре после выдачи clearance, и первый `send()` может прилететь в старый документ.
 */
const NAVIGATION_RACE_RETRIES = 2;

/** Интервал опроса нового документа после гонки навигации. */
const RECOVERY_POLL_INTERVAL_MS = 250;

/** Сколько подряд «чистых» опросов нужно, чтобы признать новый документ пригодным. */
const RECOVERY_CLEAN_POLLS = 2;

/** Такой HTML — уже не пустой shell документа; заглушка DDoS-Guard заметно больше. */
const RECOVERY_MIN_HTML_BYTES = 1024;

/** Маркеры вытеснения документа в тексте CDP-ошибок. */
const NAVIGATION_RACE_MARKERS = /navigat|closed|destroyed|execution context/i;

/** Сколько ждём штатного завершения Chrome по SIGTERM, прежде чем добить SIGKILL. */
const CHROME_EXIT_GRACE_MS = 1500;

/** Сколько ждём после SIGKILL, если Chrome так и не прислал 'exit'. */
const CHROME_KILL_GRACE_MS = 1500;

/** Сбоев подряд, после которых провайдер уходит в кулдаун, чтобы не спавнить Chrome на каждый запрос. */
const COOLDOWN_FAILURE_THRESHOLD = 3;
const COOLDOWN_MS = 15_000;

const PROFILE_PREFIX = 'pkh-antibot-browser-';
const DEVTOOLS_PORT_FILE = 'DevToolsActivePort';

/**
 * Схемы прокси, которые Chrome понимает в `--proxy-server`. `socks5h` — нотация
 * curl_cffi (DNS резолвит прокси); Chrome делает то же самое для `socks5`,
 * поэтому схема приводится к ней.
 */
const CHROME_PROXY_SCHEMES: ReadonlyMap<string, string> = new Map([
  ['http:', 'http:'],
  ['https:', 'https:'],
  ['socks4:', 'socks4:'],
  ['socks5:', 'socks5:'],
  ['socks5h:', 'socks5:'],
]);

/**
 * Адреса, которые обязаны ходить мимо прокси: сам DevTools-порт и локальные
 * проверки. Chromium и без этого списка не проксирует loopback (неявные правила
 * обхода), но явный список фиксирует поведение и не ломается от версии к версии.
 */
const PROXY_BYPASS_LIST = 'localhost;127.0.0.1';

/**
 * Заголовки, которые нельзя (и не нужно) пробрасывать в `fetch` из страницы:
 * их выставляет сам браузер, а `cookie`/`user-agent` из Node-слоя вообще ломают
 * отпечаток (см. историю с UA в sidecar: чужой UA = 403 у DDoS-Guard).
 */
const DROPPED_REQUEST_HEADERS = new Set([
  'cookie',
  'host',
  'content-length',
  'content-encoding',
  'connection',
  'transfer-encoding',
  'user-agent',
  'origin',
  'referer',
  'accept-encoding',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'upgrade',
]);

/**
 * Заголовки ответа, которые нельзя переносить в собранный `Response`: тело уже
 * материализовано в байтах и распаковано браузером, старые метаданные о нём лгут.
 */
const DROPPED_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
]);

/** Скрипт, который выполняется на каждой новой странице до её собственных скриптов. */
const STEALTH_SCRIPT = [
  '(() => {',
  "  try { Object.defineProperty(Navigator.prototype, 'webdriver', { get: () => undefined, configurable: true }); } catch (error) { /* уже пропатчен */ }",
  "  try { if (!('chrome' in window)) { window.chrome = { runtime: {} }; } } catch (error) { /* chrome есть */ }",
  '})();',
].join('\n');

/** Чтение состояния документа: челлендж-заглушка или уже настоящая страница PlayerOK. */
const DOCUMENT_STATE_EXPRESSION =
  '(() => ({ readyState: document.readyState, title: document.title, ' +
  'html: (document.documentElement ? document.documentElement.outerHTML : "").slice(0, ' +
  `${CHALLENGE_HTML_LIMIT}) }))()`;

/**
 * Тело запроса в терминах страничного `fetch`: либо текст, либо байты в base64.
 * Байты нужны для multipart (FormData с файлами) и бинарных загрузок: браузерный
 * fetch принимает Uint8Array, но CDP передаёт только JSON.
 */
interface SerializedPageBody {
  contentType: string | null;
  bodyText: string | null;
  bodyBase64: string | null;
}

interface PageRequestPayload {
  url: string;
  method: string;
  headers: Array<[string, string]>;
  bodyText: string | null;
  bodyBase64: string | null;
  credentials: 'include' | 'omit' | 'same-origin';
  maxBodyBytes: number;
}

interface PageResponseData {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
}

interface DocumentState {
  readyState: string;
  title: string;
  html: string;
}

interface RuntimeEvaluateReply {
  result?: { type?: string; value?: unknown; description?: string };
  exceptionDetails?: { text?: string; exception?: { description?: string } };
}

interface ProviderStats {
  attempts: number;
  successes: number;
  challenges: number;
  failures: number;
  lastSuccessAt: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  cooldownUntil: number | null;
}

/**
 * Прокси глазами Chrome: ровно то, что можно передать аргументами
 * `--proxy-server`/`--proxy-bypass-list`. Учётных данных здесь нет и быть не
 * может: Chrome не принимает их в этих аргументах, а в argv процесса секрету
 * не место.
 */
export interface BrowserProxySettings {
  /** Значение `--proxy-server`: схема + host:port, без логина и пароля. */
  server: string;
  /** Значение `--proxy-bypass-list`: адреса, которые ходят напрямую. */
  bypassList: string;
  /** Предупреждение о том, что прокси принят не полностью (отброшены учётные данные). */
  warning: string | null;
}

/**
 * Привести прокси из настроек к аргументам Chrome.
 *
 * - без схемы адрес нормализуется в `http://` (так же, как для sidecar и direct);
 * - `socks5h` приводится к `socks5` (Chrome резолвит DNS на стороне прокси);
 * - логин/пароль из URL отбрасываются: Chrome не документирует аутентификацию
 *   через `--proxy-server`, а передавать секрет в argv процесса нельзя. Вместо
 *   тихого похода напрямую (другой exit-IP — ровно тот дефект, который здесь
 *   чинится) возвращается предупреждение, а браузер идёт через прокси без
 *   аутентификации: прокси ответит 407 — это громкий отказ, а не подмена IP;
 * - неподдерживаемая схема — `TypeError` на этапе создания провайдера: молча
 *   ходить напрямую при настроенном прокси недопустимо.
 *
 * `null`/пусто → `null` (Chrome ходит напрямую).
 */
export function resolveBrowserProxy(proxy?: string | null): BrowserProxySettings | null {
  const normalized = normalizeProxyUrl(proxy);
  if (!normalized) return null;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new TypeError(
      `BrowserProvider: некорректный адрес прокси «${maskProxyUrl(normalized) ?? '***'}»`,
    );
  }
  const scheme = CHROME_PROXY_SCHEMES.get(parsed.protocol.toLowerCase());
  if (!scheme) {
    throw new TypeError(
      `BrowserProvider: Chrome не работает через прокси со схемой «${parsed.protocol}»; ` +
        'поддерживаются http, https, socks4, socks5 и socks5h',
    );
  }
  const hasCredentials = parsed.username.length > 0 || parsed.password.length > 0;
  return {
    server: `${scheme}//${parsed.host}`,
    bypassList: PROXY_BYPASS_LIST,
    warning: hasCredentials
      ? 'прокси содержит логин/пароль: Chrome не документирует аутентификацию через ' +
        '--proxy-server, поэтому учётные данные отброшены (в argv процесса секрету не место). ' +
        'Браузер пойдёт через прокси без аутентификации: прокси ответит 407 — это громкий отказ, ' +
        'а не подмена exit-IP. Для прокси с аутентификацией используйте провайдера curl-cffi или привязку по IP'
      : null,
  };
}

export interface BrowserProviderOptions {
  /** Origin PlayerOK, из контекста которого выполняются запросы (например, `https://playerok.com`). */
  baseUrl: string;
  /** Явный путь к Chrome; иначе env и системные пути (см. {@link findChromeExecutable}). */
  chromePath?: string | null;
  /** Подмена поиска браузера — для тестов и нестандартных сборок. */
  resolveChrome?: () => string | null;
  /** Таймаут прогрева (Chrome + страница + JS-челлендж), по умолчанию 25 с. */
  warmupTimeoutMs?: number;
  /** Таймаут одного запроса из страницы, по умолчанию 30 с. */
  requestTimeoutMs?: number;
  /** Дополнительные аргументы командной строки Chrome. */
  chromeArgs?: readonly string[];
  /** Постоянный профиль Chrome; по умолчанию временный каталог, который удаляется на teardown. */
  userDataDir?: string | null;
  /**
   * Прокси, через который ходит Chrome — тот же, что у sidecar (`--proxy`) и
   * прямого HTTP (`ProxyAgent`).
   *
   * Зачем это обязательно при включённом прокси: sidecar и direct выходят в
   * PlayerOK с одного exit-IP, а Chrome без `--proxy-server` — с другого. Тогда
   * cookies/сессия, выданные через прокси, приходят браузеру с чужого IP, а
   * DDoS-Guard видит смену адреса и чаще выдаёт challenge вместо страницы.
   *
   * Схема нормализуется: без схемы → `http://`; поддерживаются http, https,
   * socks4, socks5 и socks5h (→ socks5). Логин/пароль отбрасываются: Chrome не
   * документирует аутентификацию в `--proxy-server`, а секрет в argv процесса
   * недопустим (см. {@link resolveBrowserProxy}); в логи попадает только
   * замаскированный адрес. `null`/пусто — Chrome ходит напрямую.
   */
  proxy?: string | null;
  logger?: AntibotLogger;
}

export interface ChromeLookupOptions {
  /** Явный путь, он проверяется первым. */
  chromePath?: string | null;
  /** Окружение; по умолчанию `process.env` (PKH_ANTIBOT_CHROME, PKH_CHROME, PATH). */
  env?: NodeJS.ProcessEnv;
  /** Платформа; влияет на поиск в PATH (`.exe` на Windows). */
  platform?: NodeJS.Platform;
  /** Значение PATH; `null` — не искать в PATH (нужно тестам). */
  pathEnv?: string | null;
  /** Имена бинарников в PATH, по умолчанию google-chrome/chromium/chrome. */
  pathCandidates?: readonly string[];
  /** Подмена проверки «файл существует и исполняем» — для тестов. */
  fileExists?: (candidate: string) => boolean;
}

/**
 * Найти исполняемый файл Chrome в порядке приоритета:
 * `chromePath` → `PKH_ANTIBOT_CHROME` → `PKH_CHROME` → путь macOS → PATH.
 * Возвращает `null`, если ничего не найдено; текст ошибки с подсказками собирает провайдер.
 */
export function findChromeExecutable(options: ChromeLookupOptions = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const fileExists = options.fileExists ?? isExistingExecutable;
  const candidates: string[] = [];

  if (options.chromePath) candidates.push(options.chromePath);
  for (const envValue of [env.PKH_ANTIBOT_CHROME, env.PKH_CHROME]) {
    if (envValue) candidates.push(envValue);
  }
  candidates.push(MACOS_CHROME_PATH);

  const pathValue = options.pathEnv !== undefined ? options.pathEnv : env.PATH ?? null;
  if (pathValue) {
    const names = options.pathCandidates ?? DEFAULT_CHROME_PATH_CANDIDATES;
    const extensions = platform === 'win32' ? ['', '.exe'] : [''];
    for (const directory of pathValue.split(path.delimiter)) {
      if (!directory) continue;
      for (const name of names) {
        for (const extension of extensions) {
          candidates.push(path.join(directory, name + extension));
        }
      }
    }
  }

  for (const candidate of candidates) {
    if (candidate && fileExists(candidate)) return candidate;
  }
  return null;
}

/**
 * UA настоящего Chrome под текущую платформу. Версия — та, что реально запущена
 * (`--version`), иначе разумный фолбэк: UA с чужим мажором выглядит подозрительнее,
 * чем UA без версии, но никогда не содержит `HeadlessChrome`.
 */
export function buildChromeUserAgent(version?: string | null): string {
  const platformToken =
    process.platform === 'darwin'
      ? 'Macintosh; Intel Mac OS X 10_15_7'
      : process.platform === 'win32'
        ? 'Windows NT 10.0; Win64; x64'
        : 'X11; Linux x86_64';
  const resolved = version && /^[\d.]+$/.test(version) ? version : FALLBACK_CHROME_VERSION;
  return CHROME_USER_AGENT_TEMPLATE.replace('%PLATFORM%', platformToken).replace(
    '%VERSION%',
    resolved,
  );
}

/**
 * Запуск отменён teardown/reset/close. Это не сбой провайдера: счётчик неудач и
 * кулдаун не трогаем. Наследуется от `AntibotUnavailableError`, чтобы внешний
 * контракт провайдера (ротация в цепочке) продолжал работать без изменений.
 */
class BrowserStartCancelledError extends AntibotUnavailableError {
  constructor() {
    super('Запуск Chrome отменён: провайдер закрыт или сбрасывается');
    this.name = 'AntibotUnavailableError';
  }
}

/**
 * Провайдер «на паузе» после серии сбоев. Отдельный тип нужен, чтобы повторный
 * отказ во время кулдауна не продлевал сам кулдаун: иначе warmup во время паузы
 * (менеджер пробует провайдеров на каждом старте) не давал бы ей закончиться.
 */
class BrowserCooldownError extends AntibotUnavailableError {}

/**
 * Провайдер antibot семейства `browser`: настоящий Chrome (headless=new) по CDP.
 *
 * Почему браузер, а не HTTP с отпечатком: DDoS-Guard у PlayerOK выдаёт JS-челлендж,
 * который нельзя пройти только заголовками/TLS — его должен выполнить движок. Chrome
 * решает проверку сам, после чего запрос делается `fetch`-ем ИЗ КОНТЕКСТА страницы
 * playerok.com: origin, cookies и отпечаток при этом совпадают идеально.
 *
 * Контракт ошибок (на нём держится ротация в AntibotChain):
 * - `BotCheckDetectedError` — Chrome увидел антибот-заглушку вместо ответа;
 * - `AntibotUnavailableError` — браузер не найден/не запустился/упал, тело не
 *   поддержано, запрос чужого origin (supportsCrossOrigin = false).
 */
export class BrowserProvider implements AntibotProvider {
  public readonly name = 'browser';
  public readonly family = 'browser';
  /**
   * Бинарные тела уходят байтами в base64 и превращаются в `Uint8Array` внутри
   * страницы — загрузки изображений/файлов работают.
   */
  public readonly supportsBinary = true;
  /**
   * Запрос выполняется страницей playerok.com, поэтому чужой origin (CDN-загрузки
   * напрямую) этот провайдер не обслуживает: цепочка возьмёт другого.
   */
  public readonly supportsCrossOrigin = false;

  private readonly options: BrowserProviderOptions;
  private readonly baseOrigin: string;
  private readonly pageUrl: string;
  private readonly warmupTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly resolveChromePath: () => string | null;
  private readonly logger?: AntibotLogger;
  /** Прокси для Chrome в терминах аргументов запуска; `null` — без прокси. */
  private readonly proxy: BrowserProxySettings | null;

  private client: CdpClient | null = null;
  private child: ChildProcess | null = null;
  private profileDir: string | null = null;
  private sessionId: string | null = null;
  private targetId: string | null = null;
  private debugPort: number | null = null;
  private stderrTail = '';
  /** Ошибка spawn: `waitForDevToolsPort` должен падать сразу, а не ждать дедлайн. */
  private childFailure: string | null = null;
  /** Единственная попытка запуска: параллельные warmup/send ждут её, а не поднимают второй Chrome. */
  private startTask: Promise<void> | null = null;
  /** Отмена текущей попытки запуска (reset/close): Chrome не доходит до CDP-подключения. */
  private startAbort: AbortController | null = null;
  /** Очередь жизненного цикла: запуск, reset и close не пересекаются. */
  private lifecycleTail: Promise<void> = Promise.resolve();
  private closeTask: Promise<void> | null = null;
  /**
   * Поколение teardown'а. Долгие циклы прогрева/восстановления сверяют его с
   * захваченным: если Chrome уже остановили, ждать дедлайн бессмысленно — надо
   * сразу отдать доменную ошибку, а не висеть до таймаута.
   */
  private generation = 0;
  /** Ошибки, уже учтённые в статистике: общий сбой запуска не должен считаться дважды. */
  private readonly observedErrors = new WeakSet<Error>();
  private needsRenavigation = false;
  private chromeMissing = false;
  private closed = false;
  /**
   * Хвост очереди операций со страницей. Навигация и evaluate не пересекаются:
   * `Page.navigate` посреди летящего `Runtime.evaluate` — это и есть гонка, из-за
   * которой Chrome отвечает `-32000 Inspected target navigated or closed`.
   */
  private pageLockTail: Promise<void> = Promise.resolve();
  private readonly stats: ProviderStats = {
    attempts: 0,
    successes: 0,
    challenges: 0,
    failures: 0,
    lastSuccessAt: null,
    lastError: null,
    consecutiveFailures: 0,
    cooldownUntil: null,
  };

  constructor(options: BrowserProviderOptions) {
    let base: URL;
    try {
      base = new URL(options.baseUrl);
    } catch {
      throw new TypeError(`BrowserProvider: некорректный baseUrl «${options.baseUrl}»`);
    }
    if (base.protocol !== 'http:' && base.protocol !== 'https:') {
      throw new TypeError(
        `BrowserProvider: baseUrl должен быть http(s), получено «${base.protocol}»`,
      );
    }

    this.options = options;
    this.baseOrigin = base.origin;
    this.pageUrl = new URL('/', base).toString();
    this.warmupTimeoutMs =
      options.warmupTimeoutMs && options.warmupTimeoutMs > 0
        ? options.warmupTimeoutMs
        : DEFAULT_BROWSER_WARMUP_TIMEOUT_MS;
    this.requestTimeoutMs =
      options.requestTimeoutMs && options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : DEFAULT_BROWSER_REQUEST_TIMEOUT_MS;
    this.resolveChromePath =
      options.resolveChrome ??
      (() => findChromeExecutable({ chromePath: options.chromePath ?? null }));
    if (options.logger) this.logger = options.logger;
    // Ошибка конфигурации прокси должна быть видна сразу (провайдер не создаётся),
    // а не превращаться в тихий поход напрямую с чужим exit-IP.
    this.proxy = resolveBrowserProxy(options.proxy);
    if (this.proxy?.warning) {
      logAntibot(this.logger, 'warn', `BrowserProvider: ${this.proxy.warning}`);
    }
  }

  /** Снимок состояния для логов, статистики и диагностики (без секретов). */
  public health(): AntibotProviderHealth {
    const now = Date.now();
    const cooling = this.stats.cooldownUntil !== null && this.stats.cooldownUntil > now;
    return {
      available: !this.closed && !cooling && !this.chromeMissing,
      cooldownUntil: cooling ? this.stats.cooldownUntil : null,
      lastError: this.stats.lastError,
      lastSuccessAt: this.stats.lastSuccessAt,
      attempts: this.stats.attempts,
      successes: this.stats.successes,
      challenges: this.stats.challenges,
      failures: this.stats.failures,
    };
  }

  /**
   * Идемпотентный прогрев: поднять Chrome, открыть страницу PlayerOK и дождаться,
   * пока DDoS-Guard выдаст `__ddg*`/`cf_clearance`. Бросает
   * `AntibotUnavailableError` (нет/упал браузер) или `BotCheckDetectedError`
   * (челлендж не решён) — контракт провайдера допускает оба исхода.
   */
  public async warmup(): Promise<boolean> {
    try {
      await this.ensureReady(null);
      return true;
    } catch (error) {
      const mapped = this.asStartupError(error);
      // Сбой общей попытки запуска уже учтён один раз в startIfNeeded: параллельный
      // warmup не должен накручивать счётчик неудач и уводить провайдера в кулдаун.
      this.observeOnce(mapped);
      logAntibot(this.logger, 'warn', `BrowserProvider: прогрев не удался — ${mapped.message}`);
      throw mapped;
    }
  }

  /**
   * Сбросить залипшее состояние: остановить Chrome, удалить временный профиль и
   * снять кулдаун. Отменяет и дожидается незавершённого запуска, чтобы teardown не
   * гонялся с ещё не поднятым Chrome. Повторный вызов безопасен.
   */
  public async reset(): Promise<void> {
    this.cancelStart();
    this.unblockPendingWork();
    const startTask = this.startTask;
    if (startTask) await startTask.catch(() => {});
    await this.withLifecycle(async () => {
      await this.teardown();
    });
    this.stats.cooldownUntil = null;
    this.stats.consecutiveFailures = 0;
    this.needsRenavigation = false;
    // Chrome мог «появиться» после установки: снимаем и признак «браузера нет».
    this.chromeMissing = false;
    logAntibot(
      this.logger,
      'info',
      'BrowserProvider сброшен: Chrome остановлен, следующая попытка поднимет его заново',
    );
  }

  /**
   * Завершение работы: остановить Chrome и удалить временный профиль. Идемпотентно:
   * отменяет незавершённый запуск и дожидается его, чтобы не оставить процесс,
   * поднятый уже после teardown.
   */
  public async close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    this.closed = true;
    this.closeTask = (async () => {
      this.cancelStart();
      this.unblockPendingWork();
      const startTask = this.startTask;
      if (startTask) await startTask.catch(() => {});
      await this.withLifecycle(async () => {
        await this.teardown();
      });
    })();
    return this.closeTask;
  }

  /**
   * Выполнить запрос из контекста страницы playerok.com. Чужой origin отклоняется
   * ДО прогрева (`supportsCrossOrigin = false`), чтобы цепочка не поднимала Chrome
   * зря на CDN-загрузки. `init.signal` уважается на всех стадиях: разбор тела,
   * ожидание прогрева, очередь страницы и восстановление после навигации.
   */
  public async send(url: string, init: RequestInit): Promise<Response> {
    const target = this.resolveTarget(url);
    this.assertUsable();
    const signal = init.signal ?? null;
    if (signal?.aborted) throw createAbortError();
    this.stats.attempts += 1;

    try {
      // Тело разбираем до прогрева: неподдерживаемое тело не должно поднимать Chrome.
      const payload = await buildPageRequest(target, init);
      await this.ensureReady(signal);
      if (signal?.aborted) throw createAbortError();
      const data = await this.fetchWithNavigationRetry(payload, signal);
      const challenge = inspectChallengeResponse(data);
      if (challenge) {
        // Страница «залипла» на заглушке: следующий запрос сначала пере-откроет её.
        this.needsRenavigation = true;
        throw new BotCheckDetectedError(challenge);
      }
      const response = toPageResponse(data);
      this.recordSuccess();
      return response;
    } catch (error) {
      const mapped = this.asSendError(error);
      this.observeOnce(mapped);
      throw mapped;
    }
  }

  private resolveTarget(url: string): string {
    let target: URL;
    try {
      target = new URL(url, this.pageUrl);
    } catch {
      throw new AntibotUnavailableError(
        `BrowserProvider не может разобрать URL «${url}» относительно ${this.baseOrigin}`,
      );
    }
    if (target.origin !== this.baseOrigin) {
      throw new AntibotUnavailableError(
        `BrowserProvider выполняет запросы только из контекста ${this.baseOrigin}: ` +
          `${target.origin} — чужой origin (supportsCrossOrigin=false), нужен другой провайдер`,
      );
    }
    return target.toString();
  }

  private assertUsable(): void {
    if (this.closed) {
      throw new AntibotUnavailableError('BrowserProvider закрыт: Chrome остановлен');
    }
    const cooldownUntil = this.stats.cooldownUntil;
    if (cooldownUntil !== null && cooldownUntil > Date.now()) {
      throw new BrowserCooldownError(
        `BrowserProvider отдыхает после серии сбоев до ${new Date(cooldownUntil).toISOString()}` +
          (this.stats.lastError ? `: ${this.stats.lastError}` : ''),
      );
    }
  }

  /**
   * Прогрев «ленивый»: запрос сам поднимает Chrome, если тот ещё не запущен.
   * Запуск один на всех (общий `startTask`), поэтому параллельные warmup/send не
   * поднимают два Chrome. Отмена вызывающим рвёт только ожидание: сам прогон
   * продолжается в фоне, и его результат достанется следующему запросу.
   */
  private async ensureReady(signal: AbortSignal | null): Promise<void> {
    this.assertUsable();
    if (this.isReady() && !this.needsRenavigation) return;
    await waitForAbortable(this.startIfNeeded(), signal);
  }

  /**
   * Единственная попытка запуска. Ошибка провайдера здесь обрабатывается и
   * учитывается ровно один раз, сколько бы вызывающих её ни ждали.
   */
  private startIfNeeded(): Promise<void> {
    if (this.startTask) return this.startTask;
    if (this.closed) {
      return Promise.reject(
        new AntibotUnavailableError('BrowserProvider закрыт: Chrome остановлен'),
      );
    }
    const task = this.withLifecycle(() => this.startSession())
      .catch((error: unknown) => {
        const mapped = this.asStartupError(error);
        this.observeOnce(mapped);
        throw mapped;
      })
      .finally(() => {
        if (this.startTask === task) this.startTask = null;
      });
    this.startTask = task;
    return task;
  }

  private isReady(): boolean {
    const client = this.client;
    if (!client || client.isClosed || !this.sessionId) return false;
    const child = this.child;
    return child !== null && child.exitCode === null && child.signalCode === null;
  }

  private async startSession(): Promise<void> {
    if (this.closed) {
      throw new AntibotUnavailableError('BrowserProvider закрыт: Chrome остановлен');
    }
    const deadline = Date.now() + this.warmupTimeoutMs;
    const controller = new AbortController();
    this.startAbort = controller;

    try {
      this.assertStartAlive(controller, null);

      // Живой Chrome, но страница осталась на заглушке: пере-навигация намного дешевле
      // перезапуска процесса, а cookies профиля при этом сохраняются.
      if (this.isReady() && this.needsRenavigation) {
        const generation = this.generation;
        try {
          await this.openPage(
            deadline,
            () => this.assertStartAlive(controller, generation),
            controller.signal,
          );
          return;
        } catch (error) {
          if (controller.signal.aborted || this.closed) throw error;
          logAntibot(
            this.logger,
            'warn',
            `BrowserProvider: пере-навигация не удалась (${errorMessage(error)}), перезапускаю Chrome`,
          );
          await this.teardown();
        }
      }

      await this.teardown();
      const generation = this.generation;
      const alive = (): void => this.assertStartAlive(controller, generation);
      alive();
      await this.launchChrome(deadline, alive, controller.signal);
      alive();
      await this.attachAndNavigate(deadline, alive, controller.signal);
      alive();
      logAntibot(
        this.logger,
        'info',
        `BrowserProvider: Chrome готов (порт отладки ${this.debugPort ?? '?'}), страница ${this.pageUrl} открыта`,
      );
    } catch (error) {
      await this.teardown();
      // Отмена нашим же reset/close (в том числе через отклонённую pending-команду)
      // — не сбой провайдера: статистику и кулдаун она не трогает.
      if (controller.signal.aborted || this.closed) throw new BrowserStartCancelledError();
      throw this.asStartupError(error);
    } finally {
      if (this.startAbort === controller) this.startAbort = null;
    }
  }

  /**
   * «Запуск ещё нужен?»: провайдер не закрыт/сброшен и поколение teardown'а не
   * менялось. Бросает доменный отказ, который не считается сбоем провайдера.
   */
  private assertStartAlive(controller: AbortController, generation: number | null): void {
    if (controller.signal.aborted || this.closed) {
      throw new BrowserStartCancelledError();
    }
    if (generation !== null && this.generation !== generation) {
      throw new BrowserStartCancelledError();
    }
  }

  /** Отменить незавершённый запуск: следующий шаг startSession увидит отмену. */
  private cancelStart(): void {
    this.startAbort?.abort();
  }

  /**
   * Разбудить незавершённую работу: pending CDP-команда (например, `Page.navigate`
   * молчащего Chrome) иначе ждала бы своего таймаута, и close()/reset() висели бы
   * весь warmupTimeout. Закрытие клиента отклоняет pending-команды сразу.
   */
  private unblockPendingWork(): void {
    const client = this.client;
    if (client) void client.close().catch(() => {});
  }

  /**
   * Сериализация жизненного цикла: startSession, reset и close не пересекаются.
   * Без этого teardown мог удалить профиль, который параллельный запуск только что
   * создал, или убить Chrome, поднятый уже после проверки `this.child`.
   */
  private async withLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.lifecycleTail;
    let release: () => void = () => {};
    this.lifecycleTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async launchChrome(
    deadline: number,
    alive: () => void,
    signal: AbortSignal,
  ): Promise<void> {
    const chromePath = this.resolveChromePath();
    if (!chromePath) {
      this.chromeMissing = true;
      throw new AntibotUnavailableError(CHROME_NOT_FOUND_MESSAGE);
    }
    this.chromeMissing = false;
    alive();

    const profileDir =
      this.options.userDataDir ??
      (await fs.promises.mkdtemp(path.join(os.tmpdir(), PROFILE_PREFIX)));
    // Каталог фиксируем сразу после создания: если mkdir ниже упадёт, teardown всё
    // равно обязан удалить уже созданный временный профиль.
    this.profileDir = profileDir;
    await fs.promises.mkdir(profileDir, { recursive: true });
    alive();

    // В постоянном профиле мог остаться DevToolsActivePort от прошлого запуска
    // (например, после SIGKILL): без удаления провайдер подключился бы к чужому
    // или мёртвому порту ещё до того, как Chrome запишет свой.
    await fs.promises.rm(path.join(profileDir, DEVTOOLS_PORT_FILE), { force: true });
    alive();

    const userAgent = buildChromeUserAgent(probeChromeVersion(chromePath));
    logAntibot(
      this.logger,
      'debug',
      `BrowserProvider: запускаю Chrome ${chromePath} (UA: ${userAgent}, ` +
        `прокси: ${this.proxy ? (maskProxyUrl(this.options.proxy ?? null) ?? this.proxy.server) : 'нет'})`,
    );
    const args = buildChromeArguments(profileDir, userAgent, this.options.chromeArgs, this.proxy);
    const child = spawn(chromePath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    this.child = child;
    this.captureChild(child);
    alive();

    const devtools = await this.waitForDevToolsPort(deadline, alive);
    this.debugPort = devtools.port;

    const clientOptions: CdpClientOptions = {
      connectTimeoutMs: Math.max(MIN_CDP_COMMAND_TIMEOUT_MS, deadline - Date.now()),
      timeoutMs: this.requestTimeoutMs,
    };
    if (this.logger) clientOptions.logger = this.logger;
    const connectTask = CdpClient.connect(
      `ws://127.0.0.1:${devtools.port}${devtools.wsPath}`,
      clientOptions,
    );
    let client: CdpClient;
    try {
      // Подключение тоже уважает отмену: иначе close()/reset() ждали бы
      // connectTimeout, если Chrome объявил порт, но не принимает соединения.
      client = await waitForAbortable(connectTask, signal);
    } catch (error) {
      // Отменённое подключение не должно оставить открытый websocket, если оно
      // всё-таки состоится уже после отмены.
      void connectTask.then((lateClient) => lateClient.close()).catch(() => {});
      throw error;
    }
    // Клиент публикуем до проверки отмены: иначе teardown не закроет websocket,
    // поднятый уже после отмены запуска.
    this.client = client;
    alive();
  }

  private async attachAndNavigate(
    deadline: number,
    alive: () => void,
    signal: AbortSignal,
  ): Promise<void> {
    const created = await this.sendCdp<{ targetId?: string }>(
      'Target.createTarget',
      { url: 'about:blank' },
      deadline,
    );
    if (typeof created.targetId !== 'string' || created.targetId.length === 0) {
      throw new AntibotUnavailableError('Chrome не создал target для страницы PlayerOK');
    }
    this.targetId = created.targetId;
    alive();

    const attached = await this.sendCdp<{ sessionId?: string }>(
      'Target.attachToTarget',
      { targetId: created.targetId, flatten: true },
      deadline,
    );
    if (typeof attached.sessionId !== 'string' || attached.sessionId.length === 0) {
      throw new AntibotUnavailableError('Chrome не открыл плоскую CDP-сессию для target');
    }
    this.sessionId = attached.sessionId;
    alive();

    await this.sendCdp('Page.enable', {}, deadline, this.sessionId);
    await this.sendCdp('Network.enable', {}, deadline, this.sessionId);
    // Патч navigator.webdriver должен ставиться до скриптов страницы, иначе
    // DDoS-Guard успевает прочитать настоящий флаг headless-браузера.
    await this.sendCdp(
      'Page.addScriptToEvaluateOnNewDocument',
      { source: STEALTH_SCRIPT },
      deadline,
      this.sessionId,
    );

    await this.openPage(deadline, alive, signal);
  }

  /**
   * Открыть страницу PlayerOK и дождаться прохождения челленджа.
   *
   * `alive` — проверка «запуск ещё нужен» (см. {@link assertStartAlive});
   * `signal` рвёт ожидание страничной блокировки, если провайдера закрывают или
   * вызывающий уже отменил запрос.
   */
  private async openPage(
    deadline: number,
    alive?: (() => void) | null,
    signal?: AbortSignal | null,
  ): Promise<void> {
    // Навигация берёт страничную блокировку: если сейчас в полёте evaluate другого
    // запроса, Page.navigate его не оборвёт, а подождёт.
    await this.withPageLock(
      async () => {
        alive?.();
        const sessionId = this.requireSession();
        const navigation = await this.sendCdp<{ errorText?: string }>(
          'Page.navigate',
          { url: this.pageUrl },
          deadline,
          sessionId,
        );
        if (typeof navigation.errorText === 'string' && navigation.errorText.length > 0) {
          throw new AntibotUnavailableError(
            `Chrome не смог открыть ${this.pageUrl}: ${navigation.errorText}`,
          );
        }
        await this.waitForChallengeSolved(deadline, alive);
        this.needsRenavigation = false;
      },
      signal,
    );
  }

  /**
   * Ждём, пока документ перестанет быть заглушкой и DDoS-Guard выдаст clearance.
   *
   * Правило успеха: в документе уже есть содержимое, он НЕ является челленджем и
   * DDoS-Guard выдал cookies `__ddg*`/`cf_clearance` (проверка пройдена). Cookie
   * обязательны: без них первый же запрос может уйти на заглушку. Опрос cookies идёт
   * на каждой итерации — по нему видно прогресс и он же ждёт редиректа после challenge.
   *
   * Полной загрузки (`readyState === 'complete'`) НЕ ждём: SPA PlayerOK догружается
   * десятками секунд, а замерено (2026-11-25), что запрос из страницы в это время
   * уже проходит за сотни миллисекунд; ожидание complete, наоборот, попадает в окно
   * повторной проверки DDoS-Guard и растягивает первый запрос до 15-55 с.
   */
  private async waitForChallengeSolved(
    deadline: number,
    alive?: (() => void) | null,
  ): Promise<void> {
    let sawChallengePage = false;
    let sawDocument = false;
    let lastProblem: string | null = null;
    let cleanPolls = 0;

    while (Date.now() < deadline) {
      alive?.();
      // Chrome мог быть остановлен reset/close: без этой проверки цикл висел бы
      // весь warmupTimeout, хотя отвечать уже некому.
      this.assertSessionAlive();
      await delay(CHALLENGE_POLL_INTERVAL_MS);

      let cookieNames: string[];
      try {
        cookieNames = await this.readCookieNames(deadline);
      } catch (error) {
        lastProblem = errorMessage(error);
        cleanPolls = 0;
        continue;
      }

      let state: DocumentState;
      try {
        state = await this.readDocumentState(deadline);
      } catch (error) {
        lastProblem = errorMessage(error);
        cleanPolls = 0;
        continue;
      }

      if (state.html.length > 0) sawDocument = true;
      if (state.html.length > 0 && detectChallenge(state.html, 'text/html')) {
        sawChallengePage = true;
        cleanPolls = 0;
        continue;
      }

      // Двух подряд чистых опросов достаточно, чтобы не принять промежуточный shell
      // за готовую страницу: после clearance DDoS-Guard успевает пере-навигировать,
      // и одиночная проверка отдаёт наружу страницу, которая вот-вот исчезнет.
      cleanPolls = isDocumentReadyForRequests(state, cookieNames) ? cleanPolls + 1 : 0;
      if (cleanPolls >= RECOVERY_CLEAN_POLLS) {
        logAntibot(
          this.logger,
          'debug',
          `BrowserProvider: страница готова (readyState=${state.readyState}, title=«${truncate(state.title, 80)}», cookies: ${cookieNames.join(', ') || 'нет'})`,
        );
        return;
      }
    }

    if (sawChallengePage) {
      throw new BotCheckDetectedError(
        `Chrome не прошёл JS-челлендж PlayerOK за ${this.warmupTimeoutMs} мс: ` +
          `DDoS-Guard не выдал __ddg*/cf_clearance` +
          (lastProblem ? ` (${lastProblem})` : ''),
      );
    }
    if (!sawDocument) {
      throw new AntibotUnavailableError(
        `Chrome не загрузил ${this.pageUrl} за ${this.warmupTimeoutMs} мс` +
          (lastProblem ? `: ${lastProblem}` : ''),
      );
    }
    throw new AntibotUnavailableError(
      `Chrome открыл ${this.pageUrl}, но cookies DDoS-Guard (__ddg*/cf_clearance) не появились` +
        (lastProblem ? `: ${lastProblem}` : ''),
    );
  }

  private async readCookieNames(deadline: number): Promise<string[]> {
    const reply = await this.sendCdp<{ cookies?: Array<{ name?: unknown }> }>(
      'Storage.getCookies',
      {},
      deadline,
      this.requireSession(),
    );
    const cookies = Array.isArray(reply.cookies) ? reply.cookies : [];
    const names: string[] = [];
    for (const cookie of cookies) {
      if (typeof cookie?.name === 'string' && cookie.name.length > 0) names.push(cookie.name);
    }
    return names;
  }

  private async readDocumentState(deadline: number): Promise<DocumentState> {
    const value = await this.evaluateWithinDeadline(DOCUMENT_STATE_EXPRESSION, deadline);
    return {
      readyState: typeof value.readyState === 'string' ? value.readyState : 'loading',
      title: typeof value.title === 'string' ? value.title : '',
      html: typeof value.html === 'string' ? value.html : '',
    };
  }

  private async evaluateWithinDeadline(
    expression: string,
    deadline: number,
  ): Promise<Record<string, unknown>> {
    const reply = await this.sendCdp<RuntimeEvaluateReply>(
      'Runtime.evaluate',
      runtimeEvaluateParams(expression),
      deadline,
      this.requireSession(),
    );
    return parseEvaluateReply(reply);
  }

  private async evaluateWithTimeout(
    expression: string,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const client = this.requireClient();
    const sessionId = this.requireSession();
    const reply = await client.send<RuntimeEvaluateReply>(
      'Runtime.evaluate',
      runtimeEvaluateParams(expression),
      { sessionId, timeoutMs },
    );
    return parseEvaluateReply(reply);
  }

  /**
   * Запрос из контекста страницы. Сама выборка выполняется в браузере, поэтому
   * сюда попадают только байты ответа и заголовки; отмена вызывающим кодом
   * рвёт ожидание, а зависший `Runtime.evaluate` добивается таймаутом CDP.
   */
  private async runPageFetch(
    payload: PageRequestPayload,
    signal: AbortSignal | null | undefined,
  ): Promise<PageResponseData> {
    // evaluate выполняется под той же блокировкой, что и навигация: провайдер не
    // должен сам навигировать страницу, пока его же запрос ещё летит. Сигнал рвёт и
    // ожидание блокировки: иначе отменённый запрос стоял бы в очереди до таймаута.
    return this.withPageLock(async () => {
      const expression = `(${PAGE_FETCH_SCRIPT})(${JSON.stringify(payload)})`;
      const evaluation = this.evaluateWithTimeout(expression, this.requestTimeoutMs);
      const parsed = (value: Record<string, unknown>): PageResponseData =>
        parsePageFetchResult(value);

      if (!signal) return parsed(await evaluation);
      if (signal.aborted) {
        void evaluation.catch(() => {});
        throw createAbortError();
      }

      let onAbort: (() => void) | null = null;
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(createAbortError());
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        return parsed(await Promise.race([evaluation, aborted]));
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
      }
    }, signal);
  }

  /**
   * Повтор evaluate после гонки навигации. Chrome отвечает `-32000 Inspected target
   * navigated or closed`, когда документ сменился между отправкой и выполнением
   * `Runtime.evaluate`: для вызывающего это ещё не повод сдаваться — нужно дождаться
   * нового документа и один раз повторить запрос.
   */
  private async fetchWithNavigationRetry(
    payload: PageRequestPayload,
    signal: AbortSignal | null | undefined,
  ): Promise<PageResponseData> {
    let retries = 0;
    for (;;) {
      try {
        return await this.runPageFetch(payload, signal);
      } catch (error) {
        if (retries >= NAVIGATION_RACE_RETRIES || !isNavigationRaceError(error)) throw error;
        if (signal?.aborted) throw createAbortError();
        retries += 1;
        logAntibot(
          this.logger,
          'debug',
          `BrowserProvider: документ сменился во время запроса (${errorMessage(error)}), ` +
            `жду новый документ и повторяю (${retries}/${NAVIGATION_RACE_RETRIES})`,
        );
        await this.waitForPageAfterNavigation(Date.now() + this.warmupTimeoutMs, signal);
      }
    }
  }

  /**
   * Дождаться нового документа после гонки навигации: clearance-cookie на месте,
   * документ не заглушка и уже успел стать пригодным (два чистых опроса подряд).
   * Если вместо страницы PlayerOK пришёл челлендж — это BotCheckDetectedError,
   * чтобы цепочка могла взять другого провайдера.
   */
  private async waitForPageAfterNavigation(
    deadline: number,
    signal: AbortSignal | null | undefined,
  ): Promise<void> {
    await this.withPageLock(
      async () => {
        let sawChallengePage = false;
        let lastProblem: string | null = null;
        let cleanPolls = 0;

        while (Date.now() < deadline) {
          if (signal?.aborted) throw createAbortError();
          // Chrome мог быть остановлен reset/close: ждать дедлайн некому.
          this.assertSessionAlive();
          await delay(RECOVERY_POLL_INTERVAL_MS);

          let cookieNames: string[];
          let state: DocumentState;
          try {
            cookieNames = await this.readCookieNames(deadline);
            state = await this.readDocumentState(deadline);
          } catch (error) {
            lastProblem = errorMessage(error);
            cleanPolls = 0;
            continue;
          }

          if (state.html.length > 0 && detectChallenge(state.html, 'text/html')) {
            sawChallengePage = true;
            cleanPolls = 0;
            continue;
          }

          cleanPolls = isDocumentReadyForRequests(state, cookieNames) ? cleanPolls + 1 : 0;
          if (cleanPolls >= RECOVERY_CLEAN_POLLS) {
            this.needsRenavigation = false;
            logAntibot(
              this.logger,
              'debug',
              `BrowserProvider: новый документ после навигации готов (readyState=${state.readyState})`,
            );
            return;
          }
        }

        this.needsRenavigation = true;
        if (sawChallengePage) {
          throw new BotCheckDetectedError(
            `Chrome не прошёл JS-челлендж PlayerOK после навигации за ${this.warmupTimeoutMs} мс` +
              (lastProblem ? ` (${lastProblem})` : ''),
          );
        }
        throw new AntibotUnavailableError(
          `Документ PlayerOK навигировался во время запроса и не стал пригодным за ${this.warmupTimeoutMs} мс` +
            (lastProblem ? `: ${lastProblem}` : ''),
        );
      },
      signal,
    );
  }

  /**
   * Сериализует операции со страницей: вторая ждёт завершения первой, не обрывая её.
   * `signal` рвёт только ожидание очереди; место в очереди при этом освобождается
   * после текущего владельца — иначе следующий ждущий стартовал бы параллельно.
   */
  private async withPageLock<T>(
    operation: () => Promise<T>,
    signal?: AbortSignal | null,
  ): Promise<T> {
    const previous = this.pageLockTail;
    let release: () => void = () => {};
    this.pageLockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await waitForAbortable(previous, signal ?? null);
    } catch (error) {
      // Отмена в очереди: своё место отдаём только когда отработает предыдущий.
      void previous.then(
        () => release(),
        () => release(),
      );
      throw error;
    }
    try {
      return await operation();
    } finally {
      release();
    }
  }

  /**
   * Проверка, что сессия ещё жива: после reset/close долгие циклы опроса обязаны
   * упасть сразу доменной ошибкой, а не ждать дедлайн (десятки секунд) впустую.
   */
  private assertSessionAlive(): void {
    if (this.closed) {
      throw new AntibotUnavailableError('BrowserProvider закрыт: Chrome остановлен');
    }
    const client = this.client;
    if (!client || client.isClosed || !this.sessionId) {
      throw new AntibotUnavailableError('Chrome останавливается: CDP-сессия недоступна');
    }
  }

  private async sendCdp<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown>,
    deadline: number,
    sessionId?: string,
  ): Promise<T> {
    const client = this.requireClient();
    const options: CdpSendOptions = {
      timeoutMs: Math.max(MIN_CDP_COMMAND_TIMEOUT_MS, deadline - Date.now()),
    };
    if (sessionId) options.sessionId = sessionId;
    return client.send<T>(method, params, options);
  }

  private requireClient(): CdpClient {
    const client = this.client;
    if (!client || client.isClosed) {
      throw new AntibotUnavailableError('Chrome не запущен: CDP-соединение недоступно');
    }
    return client;
  }

  private requireSession(): string {
    if (!this.sessionId) {
      throw new AntibotUnavailableError('Chrome не открыл страницу: CDP-сессия недоступна');
    }
    return this.sessionId;
  }

  /** Дождаться DevToolsActivePort, который Chrome пишет в профиль при `--remote-debugging-port=0`. */
  private async waitForDevToolsPort(
    deadline: number,
    alive: () => void,
  ): Promise<{ port: number; wsPath: string }> {
    const profileDir = this.profileDir;
    if (!profileDir) {
      throw new AntibotUnavailableError('BrowserProvider: временный профиль Chrome не создан');
    }
    const portFile = path.join(profileDir, DEVTOOLS_PORT_FILE);
    let lastProblem: string | null = null;

    while (Date.now() < deadline) {
      alive();
      const child = this.child;
      // spawn мог упасть (ENOENT/EACCES): ждать дедлайн бессмысленно, процесса нет.
      if (this.childFailure) {
        throw new AntibotUnavailableError(this.childFailure + this.stderrHint());
      }
      // handle 'exit' обнуляет this.child: процесс умер, порта уже не будет.
      if (!child) {
        throw new AntibotUnavailableError(
          `Chrome завершился, не открыв порт отладки${this.stderrHint()}`,
        );
      }
      if (child && child.signalCode !== null) {
        throw new AntibotUnavailableError(
          `Chrome завершился по сигналу ${child.signalCode}, не открыв порт отладки${this.stderrHint()}`,
        );
      }
      if (child && child.exitCode !== null) {
        throw new AntibotUnavailableError(
          `Chrome завершился с кодом ${child.exitCode}, не открыв порт отладки${this.stderrHint()}`,
        );
      }
      try {
        const raw = await fs.promises.readFile(portFile, 'utf8');
        const lines = raw.trim().split(/\r?\n/);
        const port = Number(lines[0]);
        const wsPath = (lines[1] ?? '').trim();
        if (Number.isInteger(port) && port > 0 && wsPath.startsWith('/')) {
          return { port, wsPath };
        }
        lastProblem = `файл ${DEVTOOLS_PORT_FILE} заполнен не полностью`;
      } catch (error) {
        lastProblem = errorMessage(error);
      }
      await delay(100);
    }

    throw new AntibotUnavailableError(
      `Chrome не открыл порт отладки за ${this.warmupTimeoutMs} мс` +
        (lastProblem ? ` (${lastProblem})` : '') +
        this.stderrHint(),
    );
  }

  private captureChild(child: ChildProcess): void {
    this.stderrTail = '';
    this.childFailure = null;
    child.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(
        -CHROME_STDERR_TAIL_LIMIT,
      );
    });
    child.once('error', (error: Error) => {
      this.childFailure = `Chrome не запустился: ${error.message}`;
      this.stats.lastError = this.childFailure;
      logAntibot(this.logger, 'warn', this.stats.lastError);
    });
    child.once('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.sessionId = null;
        this.targetId = null;
      }
      logAntibot(
        this.logger,
        'debug',
        `BrowserProvider: Chrome завершился (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
      );
    });
  }

  private stderrHint(): string {
    const tail = this.stderrTail.replace(/\s+/g, ' ').trim();
    if (!tail) return '';
    return `; stderr Chrome: ${truncate(tail, CHROME_STDERR_HINT_LIMIT)}`;
  }

  /**
   * Остановить Chrome и убрать за ним: CDP-соединение, процесс (SIGTERM → SIGKILL)
   * и временный профиль. Новое поколение заставляет долгие циклы прогрева/запроса
   * немедленно сдаться. Вызывается только под `withLifecycle` (кроме startSession,
   * который сам держит этот замок).
   */
  private async teardown(): Promise<void> {
    this.generation += 1;
    this.needsRenavigation = false;
    const client = this.client;
    this.client = null;
    this.sessionId = null;
    this.targetId = null;
    this.debugPort = null;

    if (client) {
      try {
        // Закрываем первым: pending CDP-команды получат внятную ошибку и
        // отпустят страничную блокировку, иначе teardown ждал бы их таймауты.
        await client.close();
      } catch (error) {
        logAntibot(
          this.logger,
          'debug',
          `BrowserProvider: CDP-соединение закрылось с ошибкой: ${errorMessage(error)}`,
        );
      }
    }

    await this.stopChrome();
    await this.removeProfile();
  }

  /**
   * Гарантированно погасить Chrome: SIGTERM → ожидание exit → SIGKILL → ожидание exit.
   * Ожидание `exit` обязательно: без него нельзя удалять профиль (Chrome ещё держит
   * файлы) и можно оставить два процесса на один профиль при повторном запуске.
   */
  private async stopChrome(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) return;
    // spawn не состоялся — процесса нет, убивать нечего.
    if (child.pid === undefined) return;
    if (child.exitCode !== null || child.signalCode !== null) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      let termTimer: NodeJS.Timeout | null = null;
      let killTimer: NodeJS.Timeout | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (termTimer) clearTimeout(termTimer);
        if (killTimer) clearTimeout(killTimer);
        resolve();
      };

      child.once('exit', finish);
      // Процесс мог умереть между проверкой выше и подпиской — 'exit' уже не придёт.
      if (child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }
      termTimer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill('SIGKILL');
        } catch {
          // процесс уже мёртв — finish придёт по событию exit или по killTimer
        }
        killTimer = setTimeout(() => {
          if (settled) return;
          // Chrome не отдал exit даже после SIGKILL: ждать дольше нельзя, иначе
          // reset/close повиснут навсегда. Профиль ниже удаляется с ретраями.
          logAntibot(
            this.logger,
            'warn',
            'BrowserProvider: Chrome не прислал exit даже после SIGKILL, продолжаю teardown',
          );
          finish();
        }, CHROME_KILL_GRACE_MS);
      }, CHROME_EXIT_GRACE_MS);

      try {
        child.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }

  private async removeProfile(): Promise<void> {
    const profileDir = this.profileDir;
    this.profileDir = null;
    if (!profileDir) return;
    // Постоянный профиль принадлежит вызывающему: его нельзя удалять.
    if (this.options.userDataDir) return;
    try {
      await fs.promises.rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (error) {
      logAntibot(
        this.logger,
        'warn',
        `BrowserProvider: не удалось удалить временный профиль Chrome ${profileDir}: ${errorMessage(error)}`,
      );
    }
  }

  private recordSuccess(): void {
    this.stats.successes += 1;
    this.stats.lastSuccessAt = Date.now();
    this.stats.lastError = null;
    this.stats.consecutiveFailures = 0;
    this.stats.cooldownUntil = null;
  }

  /** Учесть ошибку ровно один раз, даже если её ждали несколько вызывающих. */
  private observeOnce(error: Error): void {
    if (this.observedErrors.has(error)) return;
    this.observedErrors.add(error);
    this.observeError(error);
  }

  private observeError(error: Error): void {
    // Отмена запуска (reset/close) — не сбой: иначе закрытие провайдера
    // накручивало бы failures и кулдаун на ровном месте.
    if (error instanceof BrowserStartCancelledError) return;
    // «Отдыхаю после серии сбоев» — не новый сбой: повторный запрос не должен
    // продлевать кулдаун, иначе провайдер не выйдет из паузы никогда.
    if (error instanceof BrowserCooldownError) return;
    if (error instanceof BotCheckDetectedError) {
      this.stats.challenges += 1;
      this.stats.lastError = error.message;
      return;
    }
    if (error instanceof AntibotUnavailableError) {
      this.recordFailure(error.message);
      return;
    }
    // Отмена вызывающим кодом — не сбой провайдера, статистику не портит.
    if (isAbortError(error)) return;
    this.recordFailure(error.message);
  }

  private recordFailure(message: string): void {
    this.stats.failures += 1;
    this.stats.consecutiveFailures += 1;
    this.stats.lastError = message;
    if (this.stats.consecutiveFailures >= COOLDOWN_FAILURE_THRESHOLD) {
      this.stats.consecutiveFailures = 0;
      this.stats.cooldownUntil = Date.now() + COOLDOWN_MS;
      logAntibot(
        this.logger,
        'warn',
        `BrowserProvider: ${COOLDOWN_FAILURE_THRESHOLD} сбоя подряд, пауза ${COOLDOWN_MS} мс (${message})`,
      );
    }
  }

  private asStartupError(error: unknown): Error {
    if (error instanceof BotCheckDetectedError || error instanceof AntibotUnavailableError) {
      return error;
    }
    if (error instanceof CdpError) {
      return new AntibotUnavailableError(`Chrome/CDP: ${error.message}`);
    }
    return new AntibotUnavailableError(`Не удалось поднять Chrome: ${errorMessage(error)}`);
  }

  private asSendError(error: unknown): Error {
    if (error instanceof BotCheckDetectedError || error instanceof AntibotUnavailableError) {
      return error;
    }
    if (error instanceof CdpError) {
      return new AntibotUnavailableError(`Chrome/CDP: ${error.message}`);
    }
    if (error instanceof Error) return error;
    return new Error(String(error));
  }
}

/** Текст ошибки «браузера нет»: перечисляет всё, что было проверено. */
const CHROME_NOT_FOUND_MESSAGE =
  'Chrome для antibot-провайдера browser не найден. Укажите путь в ' +
  'playerok.api.antibot.browser.chrome или env PKH_ANTIBOT_CHROME / PKH_CHROME, ' +
  `либо установите Google Chrome (${MACOS_CHROME_PATH}) или один из ` +
  `${DEFAULT_CHROME_PATH_CANDIDATES.join('/')} в PATH.`;

/**
 * Скрипт, который браузер выполняет в контексте страницы: настоящий `fetch` с
 * cookies страницы. Возвращает статус, заголовки и тело в base64 — CDP JSON не
 * умеет бинарные строки, а base64 переживает любые байты.
 */
const PAGE_FETCH_SCRIPT = `async (request) => {
  const decodeBase64 = (base64) => {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return bytes;
  };
  const init = {
    method: request.method,
    headers: request.headers,
    credentials: request.credentials,
    redirect: 'follow',
  };
  if (typeof request.bodyBase64 === 'string') init.body = decodeBase64(request.bodyBase64);
  else if (typeof request.bodyText === 'string') init.body = request.bodyText;
  const response = await fetch(request.url, init);
  const headers = [];
  response.headers.forEach((value, name) => { headers.push([name, value]); });
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > request.maxBodyBytes) {
    return { status: response.status, headers, bodyBytes: bytes.byteLength, tooLarge: true };
  }
  const chunks = [];
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunkSize)));
  }
  return { status: response.status, headers, bodyBytes: bytes.byteLength, bodyBase64: btoa(chunks.join('')) };
}`;

/**
 * Аргументы запуска Chrome: headless без следов автоматизации, свой UA, временный
 * профиль и — если настроен — тот же прокси, что у sidecar/direct. Прокси ставится
 * до `extraArgs`, чтобы явный `--proxy-server` из настроек мог его переопределить.
 */
function buildChromeArguments(
  profileDir: string,
  userAgent: string,
  extraArgs: readonly string[] | undefined,
  proxy: BrowserProxySettings | null,
): string[] {
  return [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-blink-features=AutomationControlled',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    `--user-agent=${userAgent}`,
    '--window-size=1280,900',
    ...(proxy
      ? [`--proxy-server=${proxy.server}`, `--proxy-bypass-list=${proxy.bypassList}`]
      : []),
    ...(extraArgs ?? []),
  ];
}

/** Версия Chrome через `--version`; `null`, если бинарник не ответил. */
function probeChromeVersion(chromePath: string): string | null {
  try {
    const output = execFileSync(chromePath, ['--version'], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = /(\d+\.\d+\.\d+\.\d+)/.exec(output);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function isExistingExecutable(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function buildPageRequest(
  url: string,
  init: RequestInit,
): Promise<PageRequestPayload> {
  const body = await serializePageBody(init.body ?? null);
  const headers = collectRequestHeaders(init.headers);
  if (body.contentType && !headers.some(([name]) => name === 'content-type')) {
    headers.push(['content-type', body.contentType]);
  }
  const credentials: PageRequestPayload['credentials'] =
    init.credentials === 'omit'
      ? 'omit'
      : init.credentials === 'same-origin'
        ? 'same-origin'
        : 'include';
  return {
    url,
    method: (init.method ?? 'GET').toUpperCase(),
    headers,
    bodyText: body.bodyText,
    bodyBase64: body.bodyBase64,
    credentials,
    maxBodyBytes: MAX_BROWSER_RESPONSE_BYTES,
  };
}

async function serializePageBody(body: RequestInit['body'] | null): Promise<SerializedPageBody> {
  if (body === null || body === undefined) {
    return { contentType: null, bodyText: null, bodyBase64: null };
  }
  if (typeof body === 'string') {
    return { contentType: null, bodyText: body, bodyBase64: null };
  }
  if (body instanceof URLSearchParams) {
    return {
      contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
      bodyText: body.toString(),
      bodyBase64: null,
    };
  }
  if (body instanceof FormData) {
    // FormData нельзя передать через JSON: собираем multipart руками и шлём байтами,
    // иначе бинарные части можно испортить перекодировкой в UTF-8.
    const multipart = await encodeMultipart(body);
    return {
      contentType: multipart.contentType,
      bodyText: null,
      bodyBase64: Buffer.from(multipart.bytes).toString('base64'),
    };
  }
  if (body instanceof Blob) {
    const bytes = new Uint8Array(await body.arrayBuffer());
    return {
      contentType: body.type.length > 0 ? body.type : 'application/octet-stream',
      bodyText: null,
      bodyBase64: Buffer.from(bytes).toString('base64'),
    };
  }
  if (body instanceof ArrayBuffer) {
    return {
      contentType: null,
      bodyText: null,
      bodyBase64: Buffer.from(new Uint8Array(body)).toString('base64'),
    };
  }
  if (ArrayBuffer.isView(body)) {
    const view = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return {
      contentType: null,
      bodyText: null,
      bodyBase64: Buffer.from(view).toString('base64'),
    };
  }
  throw new AntibotUnavailableError(
    `BrowserProvider не умеет отправлять тело типа ${Object.prototype.toString.call(body)}: ` +
      'используйте string, URLSearchParams, FormData, Blob или Uint8Array',
  );
}

function collectRequestHeaders(headers: RequestInit['headers']): Array<[string, string]> {
  const result: Array<[string, string]> = [];
  if (!headers) return result;
  let normalized: Headers;
  try {
    normalized = new Headers(headers);
  } catch (error) {
    throw new AntibotUnavailableError(
      `BrowserProvider не смог разобрать заголовки запроса: ${errorMessage(error)}`,
    );
  }
  normalized.forEach((value, name) => {
    const lowerName = name.toLowerCase().trim();
    if (!lowerName || DROPPED_REQUEST_HEADERS.has(lowerName)) return;
    result.push([lowerName, value]);
  });
  return result;
}

function runtimeEvaluateParams(expression: string): Record<string, unknown> {
  return { expression, awaitPromise: true, returnByValue: true };
}

/**
 * Пригоден ли документ для запроса из страницы: есть содержимое, нет признаков
 * заглушки, на месте clearance-cookie и DOM либо уже разобран, либо документ
 * заведомо не пустой shell (заглушка DDoS-Guard больше этого порога).
 */
function isDocumentReadyForRequests(
  state: DocumentState,
  cookieNames: readonly string[],
): boolean {
  if (state.html.length === 0) return false;
  if (detectChallenge(state.html, 'text/html')) return false;
  const clearance = cookieNames.some((name) =>
    CHALLENGE_COOKIE_PREFIXES.some((prefix) => name.startsWith(prefix)),
  );
  if (!clearance) return false;
  const domReady = state.readyState === 'interactive' || state.readyState === 'complete';
  return domReady || state.html.length >= RECOVERY_MIN_HTML_BYTES;
}

/**
 * true, если Chrome отказал потому, что документ сменился: target закрылся,
 * сессия отвалилась или контекст выполнения был вытеснен навигацией. Это не сбой
 * провайдера — такой evaluate повторяют на новом документе.
 */
function isNavigationRaceError(error: unknown): boolean {
  if (error instanceof CdpSessionClosedError) return true;
  if (error instanceof CdpCommandError) {
    return error.code === -32000 || NAVIGATION_RACE_MARKERS.test(error.message);
  }
  if (error instanceof CdpError) return NAVIGATION_RACE_MARKERS.test(error.message);
  // «Execution context was destroyed» Chrome может прислать и как исключение
  // страницы: parseEvaluateReply уже завернул его в AntibotUnavailableError.
  if (error instanceof AntibotUnavailableError) {
    return /execution context was destroyed|inspected target navigated/i.test(error.message);
  }
  return false;
}

function parseEvaluateReply(reply: RuntimeEvaluateReply): Record<string, unknown> {
  if (reply.exceptionDetails) {
    throw new AntibotUnavailableError(
      `Выполнение JS на странице PlayerOK упало: ${truncate(exceptionText(reply), 400)}`,
    );
  }
  const value = reply.result?.value;
  if (!isPlainRecord(value)) {
    throw new AntibotUnavailableError(
      'Chrome вернул неожиданный результат Runtime.evaluate вместо объекта',
    );
  }
  return value;
}

function exceptionText(reply: RuntimeEvaluateReply): string {
  const description = reply.exceptionDetails?.exception?.description;
  if (typeof description === 'string' && description.length > 0) return description;
  const text = reply.exceptionDetails?.text;
  return typeof text === 'string' && text.length > 0 ? text : 'без описания';
}

function parsePageFetchResult(value: Record<string, unknown>): PageResponseData {
  const status = typeof value.status === 'number' ? value.status : Number.NaN;
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new AntibotUnavailableError(
      `Chrome вернул недопустимый HTTP-статус: ${String(value.status)}`,
    );
  }
  const limitHint = `${MAX_BROWSER_RESPONSE_BYTES / (1024 * 1024)} МиБ (${MAX_BROWSER_RESPONSE_BYTES} байт)`;
  if (value.tooLarge === true) {
    throw new AntibotUnavailableError(`Ответ PlayerOK больше лимита BrowserProvider ${limitHint}`);
  }
  const reportedBytes = typeof value.bodyBytes === 'number' ? value.bodyBytes : null;
  if (reportedBytes !== null && reportedBytes > MAX_BROWSER_RESPONSE_BYTES) {
    throw new AntibotUnavailableError(
      `Ответ PlayerOK больше лимита BrowserProvider ${limitHint}: ${reportedBytes}`,
    );
  }

  const headers = new Headers();
  if (Array.isArray(value.headers)) {
    for (const entry of value.headers) {
      if (!Array.isArray(entry) || entry.length < 2) continue;
      const name = String(entry[0]).toLowerCase().trim();
      if (!name || DROPPED_RESPONSE_HEADERS.has(name)) continue;
      try {
        headers.append(name, String(entry[1]));
      } catch {
        // битый заголовок upstream не должен ломать ответ целиком
      }
    }
  }

  let bytes = new Uint8Array(0);
  if (typeof value.bodyBase64 === 'string' && value.bodyBase64.length > 0) {
    bytes = new Uint8Array(Buffer.from(value.bodyBase64, 'base64'));
  }
  if (bytes.byteLength > MAX_BROWSER_RESPONSE_BYTES) {
    throw new AntibotUnavailableError(`Ответ PlayerOK больше лимита BrowserProvider ${limitHint}`);
  }
  return { status, headers, bytes };
}

/**
 * Признаки антибота в ответе страницы. JSON не проверяем: настоящий GraphQL может
 * упомянуть вендора в данных, и это не должно поднимать challenge (так же поступает
 * sidecar и `GraphQLHttpClient`).
 */
function inspectChallengeResponse(data: PageResponseData): string | null {
  const mitigated = (data.headers.get('cf-mitigated') ?? '').toLowerCase();
  if (mitigated === 'challenge') {
    return 'Chrome получил Cloudflare challenge (cf-mitigated: challenge) вместо ответа PlayerOK';
  }
  const contentType = data.headers.get('content-type');
  if (contentType && /json/i.test(contentType)) return null;
  if (data.bytes.byteLength === 0 || data.bytes.byteLength > CHALLENGE_INSPECT_MAX_BYTES) {
    return null;
  }
  const bodyText = Buffer.from(data.bytes).toString('utf8');
  if (detectChallenge(bodyText, contentType)) {
    return `Chrome получил антибот-заглушку PlayerOK вместо ответа (HTTP ${data.status})`;
  }
  return null;
}

function toPageResponse(data: PageResponseData): Response {
  if (data.status === 204 || data.status === 205 || data.status === 304) {
    return new Response(null, { status: data.status, headers: data.headers });
  }
  return new Response(data.bytes, { status: data.status, headers: data.headers });
}

function createAbortError(): Error {
  const error = new Error('Запрос через BrowserProvider отменён вызывающим кодом');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Дождаться промиса или отмены вызывающим. Отменённый промис не остаётся без
 * обработчика: его отклонение поглощается, а ожидание рвётся `AbortError`-ом.
 */
function waitForAbortable<T>(promise: Promise<T>, signal: AbortSignal | null): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    void promise.catch(() => {});
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(createAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        // Причина отклонения должна быть Error: обёртка сохраняет исходник в `cause`.
        reject(error instanceof Error ? error : new Error(String(error), { cause: error }));
      },
    );
  });
}
