import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { AntibotUnavailableError } from '../errors.js';
import { logAntibot, type AntibotLogger } from './logger.js';
import {
  SIDECAR_HEALTH_PATH,
  SIDECAR_TOKEN_HEADER,
  parseSidecarHealth,
  type SidecarEndpoint,
  type SidecarHealth,
} from './protocol.js';

/** Первый запуск + максимум один рестарт: sidecar — вспомогательный процесс, а не супервизор. */
export const MAX_SIDECAR_SPAWN_ATTEMPTS = 2;

/** Сколько ждём /healthz после spawn, прежде чем считать запуск неудачным. */
export const SIDECAR_HEALTH_TIMEOUT_MS = 8_000;

const HEALTH_POLL_INTERVAL_MS = 120;
const HEALTH_PROBE_TIMEOUT_MS = 1_500;
const SIGTERM_GRACE_MS = 3_000;
const SIGKILL_GRACE_MS = 1_000;
const STDERR_TAIL_LIMIT = 4_000;

/** Запущенный sidecar вместе со снимком /healthz на момент старта. */
export interface SidecarRuntime extends SidecarEndpoint {
  health: SidecarHealth;
}

/**
 * Контракт запуска sidecar. Реализацию по умолчанию даёт {@link PokshieldProcessManager};
 * тесты подменяют контроллер целиком, чтобы не поднимать python.
 */
export interface SidecarController {
  ensureRunning(): Promise<SidecarRuntime>;
  health(): Promise<SidecarHealth>;
  isRunning(): boolean;
  close(): Promise<void>;
}

export interface PokshieldProcessManagerOptions {
  /** Явный python-интерпретатор; иначе PKH_PYTHON → `<repo>/venv` → `<repo>/.venv` → python3. */
  pythonPath?: string;
  /** Желаемый curl_cffi-профиль; не задан — sidecar ротирует профили сам. */
  impersonate?: string;
  /**
   * Прокси для upstream-запросов sidecar. Протокол /v1/request прокси не принимает,
   * поэтому он передаётся только аргументом запуска `--proxy`. Смена прокси требует
   * нового менеджера (транспорт пересоздаётся в `reconfigureTransport`).
   */
  proxy?: string | null;
  /** Предпочтительный порт; 0/undefined — любой свободный. */
  port?: number;
  /** Каталог python-пакета `pokshield` (по умолчанию `<repo>/v2/tools/pokshield`). */
  sidecarDir?: string;
  /** Корень репозитория (каталог выше `v2/`); по умолчанию вычисляется. */
  repoRoot?: string;
  /** Ожидание /healthz при старте, мс. */
  healthTimeoutMs?: number;
  logger?: AntibotLogger;
  /** Окружение дочернего процесса (по умолчанию `process.env`). */
  env?: NodeJS.ProcessEnv;
}

/** Схема прокси в записи вида `user:pass@host:port` — иначе sidecar не примет URL. */
export function normalizeProxyUrl(proxy?: string | null): string | null {
  const trimmed = proxy?.trim();
  if (!trimmed) return null;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/** Прокси для логов: логин и пароль заменяются на `***`. */
export function maskProxyUrl(proxy?: string | null): string | null {
  const normalized = normalizeProxyUrl(proxy);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    if (parsed.username || parsed.password) {
      parsed.username = '***';
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return '<некорректный прокси>';
  }
}

/** Каталоги, от которых ищем `v2/` и `tools/pokshield`: место сборки и текущий cwd. */
function defaultStartDirs(): string[] {
  return [path.dirname(fileURLToPath(import.meta.url)), process.cwd()];
}

/**
 * Корень репозитория = каталог выше `v2/`. Ищем предка с именем `v2`, содержащего
 * `packages`, чтобы не зависеть от cwd (dist живёт в `v2/packages/playerok/dist/antibot`).
 */
export function findRepoRoot(startDirs: string[] = defaultStartDirs()): string {
  const starts = startDirs.filter(Boolean).map((dir) => path.resolve(dir));
  for (const start of starts) {
    let current = start;
    for (;;) {
      if (path.basename(current) === 'v2' && fs.existsSync(path.join(current, 'packages'))) {
        return path.dirname(current);
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  for (const start of starts) {
    let current = start;
    for (;;) {
      if (fs.existsSync(path.join(current, 'v2', 'packages'))) return current;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return process.cwd();
}

/**
 * Ищет каталог python-пакета, поднимаясь вверх от стартовых каталогов до
 * `tools/pokshield/pokshield/__main__.py`. Возвращает именно `tools/pokshield`,
 * потому что именно он должен быть cwd для `python -m pokshield`.
 */
export function findSidecarDir(startDirs: string[] = defaultStartDirs()): string | null {
  const relative = path.join('tools', 'pokshield', 'pokshield', '__main__.py');
  for (const start of startDirs.filter(Boolean).map((dir) => path.resolve(dir))) {
    let current = start;
    for (;;) {
      if (fs.existsSync(path.join(current, relative))) {
        return path.join(current, 'tools', 'pokshield');
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return null;
}

function isExecutableFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function venvPython(repoRoot: string, dir: string): string {
  return process.platform === 'win32'
    ? path.join(repoRoot, dir, 'Scripts', 'python.exe')
    : path.join(repoRoot, dir, 'bin', 'python');
}

/**
 * Порядок поиска интерпретатора: options.pythonPath → env PKH_PYTHON →
 * `<repo>/venv/bin/python` → `<repo>/.venv/bin/python` → `python3`.
 * Явно заданный путь не проверяем: если он битый, spawn честно упадёт с ENOENT.
 */
export function resolvePythonPath(options: {
  pythonPath?: string;
  repoRoot: string;
  env: NodeJS.ProcessEnv;
}): string {
  const explicit = options.pythonPath?.trim();
  if (explicit) return explicit;
  const fromEnv = options.env.PKH_PYTHON?.trim();
  if (fromEnv) return fromEnv;
  for (const dir of ['venv', '.venv']) {
    const candidate = venvPython(options.repoRoot, dir);
    if (isExecutableFile(candidate)) return candidate;
  }
  return 'python3';
}

/** Свободный порт на loopback: сначала предпочтительный, иначе любой выданный ОС. */
export async function findFreePort(preferredPort = 0): Promise<number> {
  if (preferredPort > 0) {
    try {
      return await bindPort(preferredPort);
    } catch {
      // порт занят — падать из-за этого незачем, берём любой свободный
    }
  }
  return bindPort(0);
}

function bindPort(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', (error) => reject(error));
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new AntibotUnavailableError('Не удалось определить свободный порт для sidecar'));
        return;
      }
      const assigned = address.port;
      server.close(() => resolve(assigned));
    });
  });
}

/** GET /healthz с токеном: единственный способ убедиться, что процесс реально готов. */
export async function fetchSidecarHealth(
  endpoint: SidecarEndpoint,
  timeoutMs = HEALTH_PROBE_TIMEOUT_MS,
): Promise<SidecarHealth> {
  const url = `${endpoint.baseUrl}${SIDECAR_HEALTH_PATH}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json', [SIDECAR_TOKEN_HEADER]: endpoint.token },
      signal: AbortSignal.timeout(Math.max(50, timeoutMs)),
    });
  } catch (error) {
    throw new AntibotUnavailableError(`Sidecar не отвечает на /healthz: ${errorMessage(error)}`);
  }
  const text = await response.text();
  if (!response.ok) {
    throw new AntibotUnavailableError(
      `Sidecar /healthz вернул HTTP ${response.status}: ${text.slice(0, 300)}`,
    );
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new AntibotUnavailableError(`Sidecar /healthz вернул не JSON: ${text.slice(0, 300)}`);
  }
  try {
    return parseSidecarHealth(payload);
  } catch (error) {
    throw new AntibotUnavailableError(`Некорректный /healthz sidecar: ${errorMessage(error)}`);
  }
}

/**
 * Владеет жизненным циклом python-sidecar `pokshield`: находит интерпретатор и пакет,
 * выбирает свободный порт, поднимает процесс с одноразовым токеном, ждёт /healthz,
 * максимум один раз перезапускает и гасит SIGTERM → SIGKILL.
 *
 * Всё, что делает этот класс, логируется через переданный logger: sidecar — python,
 * и без логов его падение выглядит как «PlayerOK внезапно не отвечает».
 */
export class PokshieldProcessManager implements SidecarController {
  private readonly pythonPathOption?: string;
  private readonly impersonate?: string;
  private readonly proxyUrl: string | null;
  private readonly requestedPort: number;
  private readonly healthTimeoutMs: number;
  private readonly logger?: AntibotLogger;
  private readonly env: NodeJS.ProcessEnv;
  private readonly repoRoot: string;
  private readonly sidecarDir: string | null;

  private child: ChildProcess | null = null;
  private runtime: SidecarRuntime | null = null;
  private startTask: Promise<SidecarRuntime> | null = null;
  private spawnError: Error | null = null;
  private spawnAttempts = 0;
  private closed = false;
  private shuttingDown = false;
  private stderrTail = '';

  constructor(options: PokshieldProcessManagerOptions = {}) {
    this.pythonPathOption = options.pythonPath?.trim() || undefined;
    this.impersonate = options.impersonate?.trim() || undefined;
    this.proxyUrl = normalizeProxyUrl(options.proxy);
    const requestedPort = options.port ?? 0;
    this.requestedPort = Number.isInteger(requestedPort) && requestedPort > 0 ? requestedPort : 0;
    this.healthTimeoutMs = options.healthTimeoutMs ?? SIDECAR_HEALTH_TIMEOUT_MS;
    this.logger = options.logger;
    this.env = options.env ?? process.env;
    this.repoRoot = options.repoRoot ?? findRepoRoot();
    this.sidecarDir =
      options.sidecarDir ?? findSidecarDir([...defaultStartDirs(), path.join(this.repoRoot, 'v2')]);
  }

  /** Адрес работающего sidecar (null, пока процесс не поднят). */
  public get baseUrl(): string | null {
    return this.runtime?.baseUrl ?? null;
  }

  /** Каким интерпретатором будет запущен sidecar — для логов и `pkh doctor`. */
  public get pythonPath(): string {
    return resolvePythonPath({
      pythonPath: this.pythonPathOption,
      repoRoot: this.repoRoot,
      env: this.env,
    });
  }

  /** Найденный каталог пакета pokshield (null — пакет не установлен). */
  public get sidecarDirectory(): string | null {
    return this.sidecarDir;
  }

  public isRunning(): boolean {
    return Boolean(this.runtime && this.child && this.child.exitCode === null && !this.shuttingDown);
  }

  /** Идемпотентный старт: параллельные вызовы делят одну попытку запуска. */
  public ensureRunning(): Promise<SidecarRuntime> {
    if (this.closed) {
      return Promise.reject(new AntibotUnavailableError('Sidecar pokshield уже закрыт'));
    }
    if (this.runtime && this.isRunning()) return Promise.resolve(this.runtime);
    if (!this.startTask) {
      const task = this.startWithRestart().finally(() => {
        if (this.startTask === task) this.startTask = null;
      });
      this.startTask = task;
    }
    return this.startTask;
  }

  /** Свежий /healthz у работающего sidecar (запускает его, если нужно). */
  public async health(): Promise<SidecarHealth> {
    const runtime = await this.ensureRunning();
    const health = await fetchSidecarHealth(runtime);
    runtime.health = health;
    this.runtime = runtime;
    return health;
  }

  public async close(): Promise<void> {
    this.closed = true;
    this.startTask = null;
    this.runtime = null;
    await this.terminateChild();
  }

  private async startWithRestart(): Promise<SidecarRuntime> {
    if (this.spawnAttempts >= MAX_SIDECAR_SPAWN_ATTEMPTS) {
      throw new AntibotUnavailableError(
        `Sidecar pokshield не запускается: исчерпан лимит попыток (${MAX_SIDECAR_SPAWN_ATTEMPTS}).${this.stderrTail ? ` stderr: ${this.stderrTail}` : ''}`,
      );
    }
    let lastError: Error | null = null;
    while (this.spawnAttempts < MAX_SIDECAR_SPAWN_ATTEMPTS) {
      this.spawnAttempts += 1;
      const attempt = this.spawnAttempts;
      if (attempt > 1) {
        logAntibot(
          this.logger,
          'warn',
          `Перезапускаю sidecar pokshield (попытка ${attempt}/${MAX_SIDECAR_SPAWN_ATTEMPTS})`,
        );
      }
      try {
        return await this.spawnOnce();
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        logAntibot(
          this.logger,
          'warn',
          `Sidecar pokshield не поднялся (попытка ${attempt}/${MAX_SIDECAR_SPAWN_ATTEMPTS}): ${lastError.message}`,
        );
        await this.terminateChild();
      }
    }
    throw new AntibotUnavailableError(
      `Не удалось запустить sidecar pokshield: ${lastError?.message ?? 'неизвестная ошибка'}`,
    );
  }

  private async spawnOnce(): Promise<SidecarRuntime> {
    if (!this.sidecarDir) {
      throw new AntibotUnavailableError(
        `Не найден каталог sidecar pokshield: ожидался tools/pokshield/pokshield/__main__.py рядом с ${this.repoRoot}/v2. Положите пакет pokshield на место (каталог tools/pokshield рядом с v2/).`,
      );
    }
    const python = this.pythonPath;
    const port = await findFreePort(this.requestedPort);
    const token = randomBytes(24).toString('hex');
    const baseUrl = `http://127.0.0.1:${port}`;
    const childEnv: NodeJS.ProcessEnv = {
      ...this.env,
      PKSHIELD_TOKEN: token,
      PYTHONUNBUFFERED: '1',
    };
    // Прокси и профиль sidecar принимает только аргументами запуска: в теле
    // /v1/request их нет, а exit-IP должен совпадать с браузерным.
    const args = ['-m', 'pokshield', '--port', String(port)];
    if (this.proxyUrl) args.push('--proxy', this.proxyUrl);
    if (this.impersonate) args.push('--impersonate', this.impersonate);

    logAntibot(
      this.logger,
      'info',
      `Запускаю sidecar pokshield: ${python} -m pokshield --port ${port}${this.proxyUrl ? ` --proxy ${maskProxyUrl(this.proxyUrl) ?? '***'}` : ''} (cwd=${this.sidecarDir})`,
    );
    this.spawnError = null;
    this.stderrTail = '';
    this.shuttingDown = false;
    const child = spawn(python, args, {
      cwd: this.sidecarDir,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.attachOutput(child);

    const endpoint: SidecarEndpoint = { baseUrl, token };
    const health = await this.waitForHealth(endpoint, child);
    const runtime: SidecarRuntime = { ...endpoint, health };
    this.runtime = runtime;
    logAntibot(
      this.logger,
      'info',
      `Sidecar pokshield готов: ${baseUrl}, python=${health.python || '?'}, curl_cffi=${formatCurlCffi(health.curl_cffi)}, impersonate=${health.impersonate ?? 'auto'}`,
    );
    return runtime;
  }

  private attachOutput(child: ChildProcess): void {
    child.once('error', (error) => {
      this.spawnError = error;
      logAntibot(this.logger, 'error', `Не удалось запустить sidecar pokshield: ${error.message}`);
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.runtime = null;
      }
      if (!this.shuttingDown) {
        logAntibot(
          this.logger,
          'warn',
          `Sidecar pokshield завершился (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
        );
      }
    });
    // python пишет в stderr не только ошибки (logging.basicConfig → stderr), поэтому
    // уровень выбираем по тексту строки, иначе INFO выглядит как WARNING в логах бота.
    this.consumeStream(child.stdout, 'stdout');
    this.consumeStream(child.stderr, 'stderr');
  }

  private consumeStream(stream: Readable | null, channel: 'stdout' | 'stderr'): void {
    if (!stream) return;
    stream.setEncoding('utf8');
    stream.on('data', (chunk: string) => {
      if (channel === 'stderr') {
        this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
      }
      for (const line of chunk.split(/\r?\n/)) {
        const text = line.trim();
        if (!text) continue;
        const level = channel === 'stdout' ? 'debug' : classifySidecarLogLevel(text);
        logAntibot(this.logger, level, `[pokshield] ${text}`);
      }
    });
    stream.on('error', () => {
      // поток ушёл вместе с процессом — это не ошибка моста
    });
  }

  private async waitForHealth(
    endpoint: SidecarEndpoint,
    child: ChildProcess,
  ): Promise<SidecarHealth> {
    const deadline = Date.now() + this.healthTimeoutMs;
    let lastError: Error | null = null;
    for (;;) {
      if (this.spawnError) {
        throw new AntibotUnavailableError(
          `Не удалось запустить sidecar pokshield (${this.pythonPath}): ${this.spawnError.message}`,
        );
      }
      if (child.exitCode !== null) {
        throw new AntibotUnavailableError(
          `Sidecar pokshield завершился с кодом ${child.exitCode} до готовности.${this.stderrTail ? ` stderr: ${this.stderrTail}` : ''}`,
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new AntibotUnavailableError(
          `Sidecar pokshield не ответил на /healthz за ${this.healthTimeoutMs} мс${lastError ? `: ${lastError.message}` : ''}`,
        );
      }
      try {
        const health = await fetchSidecarHealth(endpoint, Math.min(HEALTH_PROBE_TIMEOUT_MS, remaining));
        if (health.ok) return health;
        lastError = new Error(
          `/healthz сообщает ok=false${health.lastError ? `: ${health.lastError}` : ''}`,
        );
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
      await delay(HEALTH_POLL_INTERVAL_MS);
    }
  }

  private async terminateChild(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.runtime = null;
    if (!child || child.exitCode !== null) return;
    this.shuttingDown = true;
    logAntibot(this.logger, 'debug', 'Останавливаю sidecar pokshield (SIGTERM)');
    child.kill('SIGTERM');
    const exitedGracefully = await waitForChildExit(child, SIGTERM_GRACE_MS);
    if (!exitedGracefully && child.exitCode === null) {
      logAntibot(
        this.logger,
        'warn',
        `Sidecar pokshield не завершился по SIGTERM за ${SIGTERM_GRACE_MS / 1000} с — отправляю SIGKILL`,
      );
      child.kill('SIGKILL');
      await waitForChildExit(child, SIGKILL_GRACE_MS);
    }
    this.shuttingDown = false;
  }
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    child.once('exit', onExit);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Уровень для строки stderr sidecar: python-логгер пишет туда и INFO, и трейсбеки. */
function classifySidecarLogLevel(line: string): 'debug' | 'warn' | 'error' {
  if (/traceback|critical|fatal|\berror\b|exception/i.test(line)) return 'error';
  if (/\bwarning\b|\bwarn\b/i.test(line)) return 'warn';
  return 'debug';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatCurlCffi(value: SidecarHealth['curl_cffi']): string {
  if (value === null) return 'отсутствует';
  if (typeof value === 'string') return value;
  const version = value.version;
  return typeof version === 'string' ? version : 'объект';
}
