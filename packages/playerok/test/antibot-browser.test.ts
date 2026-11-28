import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  AntibotManager,
  AntibotUnavailableError,
  BotCheckDetectedError,
  BrowserProvider,
  CdpClient,
  CdpError,
  CdpSessionClosedError,
  CdpTimeoutError,
  DEFAULT_CHROME_PATH_CANDIDATES,
  FALLBACK_CHROME_VERSION,
  MACOS_CHROME_PATH,
  MAX_BROWSER_RESPONSE_BYTES,
  buildChromeUserAgent,
  findChromeExecutable,
  normalizeProxyUrl,
  resolveBrowserProxy,
  type BrowserProviderOptions,
} from '@pkh/adapter';

// --- общие помощники ------------------------------------------------------

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const task of cleanupTasks.splice(0).reverse()) {
    await task().catch(() => {});
  }
});

const REAL_DOCUMENT = {
  readyState: 'complete',
  title: 'PlayerOK',
  html:
    '<!doctype html><html><head><title>PlayerOK</title></head>' +
    '<body><div id="__next">playerok</div><script src="/app.js"></script></body></html>',
};

const CHALLENGE_DOCUMENT = {
  readyState: 'complete',
  title: 'DDoS-Guard',
  html:
    '<html><head><title>DDoS-Guard</title></head><body>Please wait.' +
    '<script src="/.well-known/ddos-guard/js-challenge/abc"></script></body></html>',
};

interface ReceivedCommand {
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
}

interface DocumentPhase {
  readyState: string;
  title: string;
  html: string;
}

interface CookiePhase {
  name: string;
}

/**
 * Фейковый Chrome DevTools Protocol по websocket. Отвечает на те команды, которые
 * реально шлёт BrowserProvider, и запоминает их — тесты проверяют последовательность
 * createTarget → attachToTarget → navigate → evaluate, а не только итоговый Response.
 */
class FakeCdpServer {
  public readonly received: ReceivedCommand[] = [];
  /** Методы, на которые сервер намеренно не отвечает (проверка таймаутов). */
  public readonly silent = new Set<string>();
  /** Методы, на которые сервер отвечает protocol error. */
  public readonly failures = new Map<string, { code: number; message: string }>();

  public cookiePhases: CookiePhase[][] = [[{ name: '__ddg1_' }]];
  public documentPhases: DocumentPhase[] = [REAL_DOCUMENT];
  public pageFetchResponse: Record<string, unknown> = {
    status: 200,
    headers: [['content-type', 'application/json']],
    bodyBytes: 0,
    bodyBase64: '',
  };
  /** Текст исключения для Runtime.evaluate вне чтения документа (null — без исключения). */
  public evaluateException: string | null = null;
  /** Сколько ближайших fetch-evaluate отклонить кодом -32000 (гонка навигации). */
  public failFetchEvaluations = 0;
  /** Задержка ответа на fetch-evaluate: нужна, чтобы проверить сериализацию page-операций. */
  public evaluateDelayMs = 0;
  public activeFetchEvaluates = 0;
  public maxActiveFetchEvaluates = 0;

  public port = 0;

  private readonly sockets = new Set<import('ws').WebSocket>();
  private readonly callCounts = new Map<string, number>();
  private server: WebSocketServer | null = null;

  public async start(): Promise<void> {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('listening', () => resolve());
      server.once('error', reject);
    });
    const address = server.address() as AddressInfo;
    this.port = address.port;
    server.on('connection', (socket) => {
      this.attach(socket);
    });
    cleanupTasks.push(() => this.stop());
  }

  /** Отправить CDP-событие всем подключённым клиентам. */
  public broadcast(message: Record<string, unknown>): void {
    const payload = JSON.stringify(message);
    for (const socket of this.sockets) {
      if (socket.readyState === socket.OPEN) socket.send(payload);
    }
  }

  public commands(method: string): ReceivedCommand[] {
    return this.received.filter((command) => command.method === method);
  }

  public pageFetchExpressions(): string[] {
    return this.commands('Runtime.evaluate')
      .map((command) => String(command.params.expression ?? ''))
      .filter((expression) => expression.includes('fetch(request.url'));
  }

  /** Сбросить фазовые счётчики, чтобы задать новое поведение «страницы» после прогрева. */
  public resetPhaseCounters(): void {
    this.callCounts.clear();
  }

  public async stop(): Promise<void> {
    for (const socket of this.sockets) {
      try {
        socket.terminate();
      } catch {
        // сокет уже закрыт
      }
    }
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private attach(socket: import('ws').WebSocket): void {
    this.sockets.add(socket);
    socket.on('message', (raw) => {
      let command: { id?: number; method?: string; params?: Record<string, unknown>; sessionId?: string };
      try {
        command = JSON.parse(raw.toString()) as typeof command;
      } catch {
        return;
      }
      if (typeof command.id !== 'number' || typeof command.method !== 'string') return;
      const method = command.method;
      const commandId = command.id;
      const params = command.params ?? {};
      this.received.push({
        method,
        params,
        ...(command.sessionId ? { sessionId: command.sessionId } : {}),
      });
      if (this.silent.has(method)) return;
      const failure = this.failures.get(method);
      if (failure) {
        this.replyError(socket, commandId, failure);
        return;
      }
      const isPageFetch =
        method === 'Runtime.evaluate' &&
        !String(params.expression ?? '').includes('document.readyState');
      if (isPageFetch && this.failFetchEvaluations > 0) {
        this.failFetchEvaluations -= 1;
        this.replyError(socket, commandId, {
          code: -32000,
          message: 'Inspected target navigated or closed',
        });
        return;
      }
      const result = this.respond(method, params);
      if (isPageFetch && this.evaluateDelayMs > 0) {
        this.activeFetchEvaluates += 1;
        this.maxActiveFetchEvaluates = Math.max(
          this.maxActiveFetchEvaluates,
          this.activeFetchEvaluates,
        );
        setTimeout(() => {
          this.activeFetchEvaluates -= 1;
          this.reply(socket, commandId, result);
        }, this.evaluateDelayMs);
        return;
      }
      this.reply(socket, commandId, result);
    });
    socket.on('error', () => {
      // обрыв тестового клиента не должен ронять сервер
    });
    socket.on('close', () => {
      this.sockets.delete(socket);
    });
  }

  private reply(socket: import('ws').WebSocket, id: number, result: unknown): void {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(JSON.stringify({ id, result }));
  }

  private replyError(
    socket: import('ws').WebSocket,
    id: number,
    error: { code: number; message: string },
  ): void {
    if (socket.readyState !== socket.OPEN) return;
    socket.send(JSON.stringify({ id, error }));
  }

  private respond(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case 'Target.createTarget':
        return { targetId: 'target-1' };
      case 'Target.attachToTarget':
        return { sessionId: 'session-1' };
      case 'Page.enable':
      case 'Network.enable':
      case 'Page.addScriptToEvaluateOnNewDocument':
      case 'Page.navigate':
        return {};
      case 'Storage.getCookies':
        return { cookies: this.next('cookies', this.cookiePhases) };
      case 'Runtime.evaluate':
        return this.evaluate(String(params.expression ?? ''));
      default:
        return {};
    }
  }

  private evaluate(expression: string): unknown {
    if (expression.includes('document.readyState')) {
      return { result: { type: 'object', value: this.next('document', this.documentPhases) } };
    }
    if (this.evaluateException !== null) {
      return { exceptionDetails: { text: this.evaluateException } };
    }
    return { result: { type: 'object', value: this.pageFetchResponse } };
  }

  /** Фазовый ответ: первая фаза, вторая фаза, дальше — последняя. */
  private next<T>(key: string, phases: T[]): T {
    const index = this.callCounts.get(key) ?? 0;
    this.callCounts.set(key, index + 1);
    const bounded = Math.min(index, phases.length - 1);
    return phases[bounded] as T;
  }
}

async function startServer(): Promise<FakeCdpServer> {
  const server = new FakeCdpServer();
  await server.start();
  return server;
}

let tempRoot = '';
let fakeChromePath = '';

/**
 * Исполняемый «Chrome» для тестов: на `--version` печатает версию, а при обычном
 * запуске пишет DevToolsActivePort в свой `--user-data-dir` и живёт до SIGTERM.
 * Так проверяется настоящий жизненный цикл провайдера без реального браузера.
 */
const FAKE_CHROME_SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);

if (args.includes('--version')) {
  process.stdout.write('Fake Chrome 152.0.7000.0\\n');
  process.exit(0);
}

const profileArg = args.find((arg) => arg.startsWith('--user-data-dir='));
const profile = profileArg ? profileArg.slice('--user-data-dir='.length) : '';
if (!profile) process.exit(2);
fs.mkdirSync(profile, { recursive: true });
fs.writeFileSync(path.join(profile, 'chrome-args.json'), JSON.stringify(args));
const port = process.env.PKH_TEST_CDP_PORT;
fs.writeFileSync(path.join(profile, 'DevToolsActivePort'), port + '\\n/devtools/browser/fake\\n');
// PID нужен тестам teardown: профиль удаляется, а процесс обязан быть мёртвым.
if (process.env.PKH_TEST_PID_FILE) {
  fs.appendFileSync(process.env.PKH_TEST_PID_FILE, process.pid + '\\n');
}
setInterval(() => {}, 1000);
`;

beforeAll(async () => {
  tempRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pkh-browser-provider-test-'));
  fakeChromePath = path.join(tempRoot, 'fake-chrome.js');
  await fs.promises.writeFile(fakeChromePath, FAKE_CHROME_SCRIPT, 'utf8');
  await fs.promises.chmod(fakeChromePath, 0o755);
});

afterAll(async () => {
  delete process.env.PKH_TEST_CDP_PORT;
  if (tempRoot) await fs.promises.rm(tempRoot, { recursive: true, force: true });
});

async function createProfileDir(): Promise<string> {
  const directory = await fs.promises.mkdtemp(path.join(tempRoot, 'profile-'));
  cleanupTasks.push(async () => {
    await fs.promises.rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function makeProvider(
  server: FakeCdpServer,
  overrides: Partial<BrowserProviderOptions> = {},
): BrowserProvider {
  process.env.PKH_TEST_CDP_PORT = String(server.port);
  cleanupTasks.push(async () => {
    delete process.env.PKH_TEST_CDP_PORT;
  });
  const provider = new BrowserProvider({
    baseUrl: 'https://playerok.com',
    chromePath: fakeChromePath,
    warmupTimeoutMs: 5000,
    requestTimeoutMs: 5000,
    ...overrides,
  });
  cleanupTasks.push(async () => {
    await provider.close();
  });
  return provider;
}

function base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

/** Ответ страничного fetch в терминах фейкового CDP: JSON-тело + пары заголовков. */
function jsonPageResponse(body: string): Record<string, unknown> {
  return {
    status: 200,
    headers: [['content-type', 'application/json']],
    bodyBytes: Buffer.byteLength(body, 'utf8'),
    bodyBase64: base64(body),
  };
}

const VIEWER_BODY = JSON.stringify({ data: { viewer: null } });

/** Аргументы, с которыми фейковый Chrome реально стартовал в этом профиле. */
async function readChromeArgs(profileDir: string): Promise<string[]> {
  const raw = await fs.promises.readFile(path.join(profileDir, 'chrome-args.json'), 'utf8');
  return JSON.parse(raw) as string[];
}

/** Дождаться условия (опрос раз в 10 мс): нужен для гонок вокруг старта Chrome. */
async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('условие не наступило за отведённое время');
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Переопределить TMPDIR на время теста: временный профиль BrowserProvider ищется там. */
function useTmpDir(directory: string): void {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = directory;
  cleanupTasks.push(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
}

// --- поиск Chrome и UA ----------------------------------------------------

describe('поиск Chrome', () => {
  it('идёт по приоритету: chromePath → PKH_ANTIBOT_CHROME → PKH_CHROME → macOS путь → PATH', () => {
    expect(
      findChromeExecutable({
        chromePath: '/opt/chrome',
        env: { PKH_ANTIBOT_CHROME: '/env/chrome' },
        platform: 'linux',
        fileExists: (candidate) => candidate === '/opt/chrome' || candidate === '/env/chrome',
      }),
    ).toBe('/opt/chrome');

    expect(
      findChromeExecutable({
        env: { PKH_ANTIBOT_CHROME: '/env/chrome', PKH_CHROME: '/other/chrome' },
        platform: 'linux',
        fileExists: (candidate) => candidate === '/other/chrome' || candidate === '/env/chrome',
      }),
    ).toBe('/env/chrome');

    expect(
      findChromeExecutable({
        env: {},
        platform: 'darwin',
        fileExists: (candidate) => candidate === MACOS_CHROME_PATH,
      }),
    ).toBe(MACOS_CHROME_PATH);

    expect(
      findChromeExecutable({
        env: {},
        platform: 'linux',
        pathEnv: '/usr/local/bin:/usr/bin',
        fileExists: (candidate) => candidate === '/usr/bin/chromium',
      }),
    ).toBe('/usr/bin/chromium');
  });

  it('возвращает null, если Chrome нет нигде', () => {
    expect(
      findChromeExecutable({
        env: {},
        platform: 'linux',
        pathEnv: '/usr/local/bin:/usr/bin',
        fileExists: () => false,
      }),
    ).toBeNull();
    expect(DEFAULT_CHROME_PATH_CANDIDATES).toEqual(['google-chrome', 'chromium', 'chrome']);
  });
});

describe('User-Agent', () => {
  it('не содержит HeadlessChrome и берёт реальную версию браузера', () => {
    const userAgent = buildChromeUserAgent('152.0.7000.0');
    expect(userAgent).toContain('Chrome/152.0.7000.0');
    expect(userAgent).toContain('Safari/537.36');
    expect(userAgent).not.toContain('HeadlessChrome');
  });

  it('подставляет безопасный фолбэк без версии', () => {
    expect(buildChromeUserAgent(null)).toContain(`Chrome/${FALLBACK_CHROME_VERSION}`);
    expect(buildChromeUserAgent(null)).not.toContain('HeadlessChrome');
  });
});

// --- прогрев и запросы через фейковый CDP ---------------------------------

describe('BrowserProvider на фейковом Chrome/CDP', () => {
  it('прогревает Chrome, проходит челлендж и выполняет запрос из страницы', async () => {
    const server = await startServer();
    server.documentPhases = [CHALLENGE_DOCUMENT, REAL_DOCUMENT];
    server.cookiePhases = [[], [{ name: '__ddg1_' }, { name: 'cf_clearance' }]];
    server.pageFetchResponse = {
      status: 200,
      headers: [
        ['content-type', 'application/json; charset=utf-8'],
        ['content-encoding', 'gzip'],
        ['content-length', '12345'],
        ['x-request-id', 'req-1'],
      ],
      bodyBytes: VIEWER_BODY.length,
      bodyBase64: base64(VIEWER_BODY),
    };
    const profileDir = await createProfileDir();
    const provider = makeProvider(server, { userDataDir: profileDir });

    expect(await provider.warmup()).toBe(true);

    const response = await provider.send('/graphql', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'token=secret',
        'user-agent': 'PlayerokHarness/2.0',
        origin: 'https://playerok.com',
        referer: 'https://playerok.com/',
        'apollo-require-preflight': 'true',
        'x-apollo-operation-name': 'viewer',
      },
      body: JSON.stringify({ operationName: 'viewer' }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get('x-request-id')).toBe('req-1');
    // Тело уже распаковано браузером, старые метаданные о нём удалены.
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(response.headers.get('content-length')).toBeNull();
    expect(await response.json()).toEqual({ data: { viewer: null } });

    // Последовательность CDP-команд — та же, что в проверенном прототипе.
    expect(server.commands('Target.createTarget')).toHaveLength(1);
    const attach = server.commands('Target.attachToTarget')[0];
    expect(attach?.params.flatten).toBe(true);
    const navigate = server.commands('Page.navigate')[0];
    expect(navigate?.params.url).toBe('https://playerok.com/');
    const patch = server.commands('Page.addScriptToEvaluateOnNewDocument')[0];
    expect(String(patch?.params.source)).toContain('webdriver');
    expect(server.commands('Page.enable')).toHaveLength(1);
    expect(server.commands('Network.enable')).toHaveLength(1);
    // Челлендж ждали опросом cookies и документа, а не одним запросом.
    expect(server.commands('Storage.getCookies').length).toBeGreaterThanOrEqual(2);
    expect(server.commands('Runtime.evaluate').length).toBeGreaterThanOrEqual(3);

    // Аргументы Chrome: UA без HeadlessChrome, анти-автоматизация, свой профиль.
    const chromeArgs = JSON.parse(
      await fs.promises.readFile(path.join(profileDir, 'chrome-args.json'), 'utf8'),
    ) as string[];
    const userAgentArg = chromeArgs.find((arg) => arg.startsWith('--user-agent=')) ?? '';
    expect(userAgentArg).toBe('--user-agent=' + buildChromeUserAgent('152.0.7000.0'));
    expect(userAgentArg).not.toContain('HeadlessChrome');
    expect(chromeArgs).toContain('--disable-blink-features=AutomationControlled');
    expect(chromeArgs).toContain('--remote-debugging-port=0');
    expect(chromeArgs.some((arg) => arg.startsWith('--user-data-dir='))).toBe(true);
    expect(chromeArgs).toContain('--headless=new');

    // Запрос ушёл из контекста страницы: заголовки браузера не перетираются.
    const expression = server.pageFetchExpressions()[0] ?? '';
    expect(expression).toContain('"url":"https://playerok.com/graphql"');
    expect(expression).toContain('"method":"POST"');
    expect(expression).toContain('"credentials":"include"');
    expect(expression).toContain('"bodyText":"{\\"operationName\\":\\"viewer\\"}"');
    expect(expression).toContain('["content-type","application/json"]');
    expect(expression).toContain('["apollo-require-preflight","true"]');
    expect(expression).toContain('["x-apollo-operation-name","viewer"]');
    expect(expression).not.toContain('"cookie"');
    expect(expression).not.toContain('"user-agent"');
    expect(expression).not.toContain('PlayerokHarness');

    expect(provider.health()).toMatchObject({
      available: true,
      attempts: 1,
      successes: 1,
      challenges: 0,
      failures: 0,
    });
    expect(provider.supportsBinary).toBe(true);
    expect(provider.supportsCrossOrigin).toBe(false);
    expect(provider.family).toBe('browser');
    expect(provider.name).toBe('browser');
  });

  it('передаёт бинарное тело байтами в base64', async () => {
    const server = await startServer();
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });
    await provider.warmup();

    const bytes = new Uint8Array([0, 1, 2, 255]);
    await provider.send('https://playerok.com/graphql', { method: 'PUT', body: bytes });

    const expression = server.pageFetchExpressions()[0] ?? '';
    expect(expression).toContain('"bodyBase64":"' + Buffer.from(bytes).toString('base64') + '"');
    expect(expression).toContain('"bodyText":null');
  });

  it('собирает FormData в multipart и отправляет его байтами', async () => {
    const server = await startServer();
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });
    await provider.warmup();

    const form = new FormData();
    form.append('operations', JSON.stringify({ operationName: 'upload' }));
    form.append('map', JSON.stringify({ 0: ['variables.file'] }));
    form.append('0', new Blob([new Uint8Array([9, 8, 7])], { type: 'image/png' }), 'a.png');

    await provider.send('https://playerok.com/graphql', { method: 'POST', body: form });

    const expression = server.pageFetchExpressions()[0] ?? '';
    const match = /"bodyBase64":"([^"]+)"/.exec(expression);
    expect(match).not.toBeNull();
    const multipart = Buffer.from(match?.[1] ?? '', 'base64').toString('latin1');
    expect(multipart).toContain('name="operations"');
    expect(multipart).toContain('name="map"');
    expect(multipart).toContain('filename="a.png"');
    expect(multipart).toContain('Content-Type: image/png');
    expect(expression).toContain('"content-type","multipart/form-data; boundary=----pkh');
    expect(expression).toContain('"bodyText":null');
  });

  it('отклоняет чужой origin до прогрева, не поднимая Chrome', async () => {
    const server = await startServer();
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });

    const error = await provider.send('https://cdn.playerok.com/avatar.png', {}).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AntibotUnavailableError);
    expect((error as Error).message).toContain('supportsCrossOrigin=false');
    expect(server.received).toHaveLength(0);
    expect(provider.health().attempts).toBe(0);
  });

  it('превращает антибот-заглушку в BotCheckDetectedError и пере-навигацию', async () => {
    const server = await startServer();
    server.pageFetchResponse = {
      status: 200,
      headers: [['content-type', 'text/html']],
      bodyBytes: CHALLENGE_DOCUMENT.html.length,
      bodyBase64: base64(CHALLENGE_DOCUMENT.html),
    };
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });
    await provider.warmup();

    const error = await provider.send('/graphql', { method: 'GET' }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(BotCheckDetectedError);
    expect(provider.health().challenges).toBe(1);

    // Следующий запрос сначала пере-открывает страницу PlayerOK.
    server.pageFetchResponse = {
      status: 200,
      headers: [['content-type', 'application/json']],
      bodyBytes: VIEWER_BODY.length,
      bodyBase64: base64(VIEWER_BODY),
    };
    const response = await provider.send('/graphql', { method: 'GET' });
    expect(response.status).toBe(200);
    expect(server.commands('Page.navigate')).toHaveLength(2);
    expect(provider.health().challenges).toBe(1);
    expect(provider.health().successes).toBe(1);
  });

  it('переживает навигацию между evaluate и ответом (CDP -32000)', async () => {
    const server = await startServer();
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });
    await provider.warmup();

    const navigationsBefore = server.commands('Page.navigate').length;
    server.failFetchEvaluations = 1;
    // После гонки документ сначала заглушка, потом настоящая страница: провайдер
    // обязан дождаться нового документа и повторить запрос, а не падать.
    server.documentPhases = [CHALLENGE_DOCUMENT, REAL_DOCUMENT, REAL_DOCUMENT];
    server.resetPhaseCounters();
    server.pageFetchResponse = jsonPageResponse(VIEWER_BODY);

    const response = await provider.send('/graphql', {
      method: 'POST',
      body: '{"operationName":"viewer"}',
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(VIEWER_BODY);
    expect(server.pageFetchExpressions()).toHaveLength(2);
    // Пере-навигацию провайдер не делает: он ждёт документ, созданный самим сайтом.
    expect(server.commands('Page.navigate')).toHaveLength(navigationsBefore);
    expect(provider.health()).toMatchObject({ successes: 1, failures: 0, challenges: 0 });
  });

  it('после двух повторов гонки навигации отдаёт AntibotUnavailableError', async () => {
    const server = await startServer();
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });
    await provider.warmup();

    server.failFetchEvaluations = 99;
    const error = await provider.send('/graphql', { method: 'GET' }).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(AntibotUnavailableError);
    expect((error as Error).message).toContain('Inspected target navigated or closed');
    // Один запрос + два повтора.
    expect(server.pageFetchExpressions()).toHaveLength(3);
    expect(provider.health()).toMatchObject({ successes: 0, failures: 1 });
  });

  it('warmup не отдаёт страницу, которая сразу пере-навигируется', async () => {
    const server = await startServer();
    server.documentPhases = [REAL_DOCUMENT, CHALLENGE_DOCUMENT, REAL_DOCUMENT];
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });

    expect(await provider.warmup()).toBe(true);
    // Первый чистый опрос был до reload, поэтому прогрев обязан опросить ещё раз.
    expect(server.commands('Storage.getCookies').length).toBeGreaterThanOrEqual(4);
    expect(provider.health().challenges).toBe(0);
  });

  it('не выполняет второй запрос страницы, пока первый evaluate в полёте', async () => {
    const server = await startServer();
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });
    await provider.warmup();
    server.evaluateDelayMs = 150;

    const [first, second] = await Promise.all([
      provider.send('/graphql', { method: 'GET' }),
      provider.send('/graphql', { method: 'GET' }),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(server.maxActiveFetchEvaluates).toBe(1);
  });

  it('ошибка выполнения JS на странице — это AntibotUnavailableError', async () => {
    const server = await startServer();
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });
    await provider.warmup();

    server.evaluateException = 'TypeError: Failed to fetch';
    const error = await provider.send('/graphql', { method: 'GET' }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AntibotUnavailableError);
    expect((error as Error).message).toContain('TypeError: Failed to fetch');
  });

  it('ответ больше 25 МиБ отклоняется как неподдерживаемый провайдером', async () => {
    const server = await startServer();
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });
    await provider.warmup();

    server.pageFetchResponse = {
      status: 200,
      headers: [['content-type', 'application/octet-stream']],
      bodyBytes: MAX_BROWSER_RESPONSE_BYTES + 1,
      tooLarge: true,
    };
    const error = await provider.send('/graphql', { method: 'GET' }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(AntibotUnavailableError);
    expect((error as Error).message).toContain('25');
  });

  it('reset останавливает Chrome, а следующий запрос поднимает его заново', async () => {
    const server = await startServer();
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });
    await provider.warmup();

    await provider.reset();
    expect(provider.health().available).toBe(true);

    await provider.send('/graphql', { method: 'GET' });
    expect(server.commands('Target.createTarget')).toHaveLength(2);
  });

  it('без Chrome warmup бросает AntibotUnavailableError с понятным текстом', async () => {
    const provider = new BrowserProvider({
      baseUrl: 'https://playerok.com',
      resolveChrome: () => null,
    });
    cleanupTasks.push(async () => {
      await provider.close();
    });

    const error = await provider.warmup().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AntibotUnavailableError);
    expect((error as Error).message).toContain('Chrome');
    expect((error as Error).message).toContain('PKH_ANTIBOT_CHROME');
    expect(provider.health()).toMatchObject({ available: false, failures: 1, successes: 0 });
  });

  it('молчащий Chrome не вешает прогрев: срабатывает таймаут warmup', async () => {
    const server = await startServer();
    server.silent.add('Page.navigate');
    const provider = makeProvider(server, {
      userDataDir: await createProfileDir(),
      warmupTimeoutMs: 700,
      requestTimeoutMs: 700,
    });

    const startedAt = Date.now();
    const error = await provider.warmup().catch((caught: unknown) => caught);
    const elapsedMs = Date.now() - startedAt;

    expect(error).toBeInstanceOf(AntibotUnavailableError);
    expect(elapsedMs).toBeLessThan(6000);
  });
});

// --- прокси для Chrome ------------------------------------------------------

describe('BrowserProvider: прокси для Chrome', () => {
  it('передаёт прокси в --proxy-server и обходит localhost', async () => {
    const server = await startServer();
    const profileDir = await createProfileDir();
    const provider = makeProvider(server, { userDataDir: profileDir, proxy: '127.0.0.1:8118' });

    expect(await provider.warmup()).toBe(true);

    const args = await readChromeArgs(profileDir);
    // Схема нормализована: Chrome ходит тем же exit-IP, что sidecar и direct.
    expect(args).toContain('--proxy-server=http://127.0.0.1:8118');
    expect(args).toContain('--proxy-bypass-list=localhost;127.0.0.1');
  });

  it('без прокси не добавляет прокси-аргументы', async () => {
    const server = await startServer();
    const profileDir = await createProfileDir();
    const provider = makeProvider(server, { userDataDir: profileDir });
    await provider.warmup();

    const args = await readChromeArgs(profileDir);
    expect(args.some((arg) => arg.startsWith('--proxy-server='))).toBe(false);
    expect(args.some((arg) => arg.startsWith('--proxy-bypass-list='))).toBe(false);
  });

  it('приводит socks5h к socks5 и не пускает логин/пароль в argv', async () => {
    const server = await startServer();
    const profileDir = await createProfileDir();
    const provider = makeProvider(server, {
      userDataDir: profileDir,
      proxy: 'socks5h://user:secret@proxy.local:1080',
    });
    await provider.warmup();

    const args = await readChromeArgs(profileDir);
    expect(args.find((arg) => arg.startsWith('--proxy-server='))).toBe(
      '--proxy-server=socks5://proxy.local:1080',
    );
    // Секрет не должен светиться ни в аргументах процесса, ни в его окружении.
    expect(args.join(' ')).not.toContain('secret');
  });

  it('resolveBrowserProxy нормализует схему и предупреждает об учётных данных', () => {
    expect(resolveBrowserProxy(null)).toBeNull();
    expect(resolveBrowserProxy('   ')).toBeNull();
    expect(resolveBrowserProxy('127.0.0.1:8080')?.server).toBe('http://127.0.0.1:8080');
    // Та же нормализация, что уходит sidecar (--proxy) и direct (ProxyAgent):
    // ip:port → http://ip:port, схема сохраняется. Иначе Chrome и остальные пути
    // выходили бы с разных портов одного и того же прокси.
    expect(resolveBrowserProxy('127.0.0.1:8118')?.server).toBe(normalizeProxyUrl('127.0.0.1:8118'));
    expect(resolveBrowserProxy('socks5://127.0.0.1:1080')?.server).toBe(
      normalizeProxyUrl('socks5://127.0.0.1:1080'),
    );
    expect(resolveBrowserProxy('socks5h://u:p@h:1080')?.server).toBe('socks5://h:1080');
    const authenticated = resolveBrowserProxy('http://user:secret@proxy.local:8080');
    expect(authenticated?.server).toBe('http://proxy.local:8080');
    expect(authenticated?.warning).toContain('curl-cffi');
    expect(authenticated?.warning).not.toContain('secret');
  });

  it('неподдерживаемая схема прокси — ошибка конфигурации, а не тихий direct', () => {
    expect(
      () => new BrowserProvider({ baseUrl: 'https://playerok.com', proxy: 'ftp://proxy.local:21' }),
    ).toThrow(TypeError);
  });

  it('не пишет пароль прокси в логи', async () => {
    const lines: string[] = [];
    const server = await startServer();
    const provider = makeProvider(server, {
      userDataDir: await createProfileDir(),
      proxy: 'http://user:secret@proxy.local:8118',
      logger: {
        debug: (message: string) => lines.push(message),
        info: (message: string) => lines.push(message),
        warn: (message: string) => lines.push(message),
      },
    });

    await provider.warmup();

    expect(lines.some((line) => line.includes('прокси'))).toBe(true);
    expect(lines.join('\n')).not.toContain('secret');
    expect(lines.join('\n')).toContain('proxy.local:8118');
  });
});

// --- teardown и гонки -------------------------------------------------------

describe('BrowserProvider: teardown и гонки', () => {
  it('close() во время запуска гасит Chrome и удаляет временный профиль', async () => {
    const server = await startServer();
    // Навигация «зависает»: close() обязан разбудить pending CDP-команду, а не
    // ждать её таймаут.
    server.silent.add('Page.navigate');
    const tmpRoot = await fs.promises.mkdtemp(path.join(tempRoot, 'close-tmp-'));
    const pidDir = await fs.promises.mkdtemp(path.join(tempRoot, 'close-pids-'));
    useTmpDir(tmpRoot);
    const pidFile = path.join(pidDir, 'chrome-pids.txt');
    const previousPidFile = process.env.PKH_TEST_PID_FILE;
    process.env.PKH_TEST_PID_FILE = pidFile;
    cleanupTasks.push(async () => {
      if (previousPidFile === undefined) delete process.env.PKH_TEST_PID_FILE;
      else process.env.PKH_TEST_PID_FILE = previousPidFile;
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
      await fs.promises.rm(pidDir, { recursive: true, force: true });
    });

    const provider = makeProvider(server, { warmupTimeoutMs: 10_000 });
    // catch сразу: close() оборвёт прогрев, и отклонённый промис не должен
    // оказаться необработанным до конца теста.
    const warming = provider.warmup().catch((caught: unknown) => caught);
    await waitFor(async () => {
      const entries = await fs.promises.readdir(tmpRoot);
      return entries.some((name) => name.startsWith('pkh-antibot-browser-'));
    });
    await waitFor(async () => {
      try {
        return (await fs.promises.readFile(pidFile, 'utf8')).trim().length > 0;
      } catch {
        return false;
      }
    });
    const pids = (await fs.promises.readFile(pidFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map((line) => Number(line))
      .filter((pid) => Number.isInteger(pid) && pid > 0);

    const startedAt = Date.now();
    await provider.close();
    expect(Date.now() - startedAt).toBeLessThan(3000);

    const error = await warming;
    expect(error).toBeInstanceOf(AntibotUnavailableError);
    // Профиль удалён, процесс погашен: иначе повторный запуск поднял бы второй
    // Chrome на тот же профиль, а временный каталог утекал бы на диск.
    expect(await fs.promises.readdir(tmpRoot)).toEqual([]);
    expect(pids.length).toBeGreaterThan(0);
    for (const pid of pids) expect(isProcessAlive(pid)).toBe(false);
  });

  it('reset() во время запроса рвёт его доменной ошибкой и поднимает Chrome заново', async () => {
    const server = await startServer();
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });
    await provider.warmup();

    // evaluate «в полёте»: reset обязан оборвать ожидание, а не ждать таймаут.
    server.evaluateDelayMs = 2000;
    const sending = provider.send('/graphql', { method: 'GET' }).catch((caught: unknown) => caught);
    await waitFor(() => server.activeFetchEvaluates === 1);

    const startedAt = Date.now();
    await provider.reset();
    const error = await sending;
    expect(error).toBeInstanceOf(AntibotUnavailableError);
    expect(Date.now() - startedAt).toBeLessThan(3000);

    server.evaluateDelayMs = 0;
    const response = await provider.send('/graphql', { method: 'GET' });
    expect(response.status).toBe(200);
    expect(server.commands('Target.createTarget')).toHaveLength(2);
  });

  it('параллельные warmup() не поднимают второй Chrome', async () => {
    const server = await startServer();
    const provider = makeProvider(server, { userDataDir: await createProfileDir() });

    const results = await Promise.all([
      provider.warmup(),
      provider.warmup(),
      provider.warmup(),
    ]);

    expect(results).toEqual([true, true, true]);
    expect(server.commands('Target.createTarget')).toHaveLength(1);
    expect(server.commands('Page.navigate')).toHaveLength(1);
  });

  it('параллельные warmup() учитывают сбой запуска один раз', async () => {
    const provider = new BrowserProvider({
      baseUrl: 'https://playerok.com',
      resolveChrome: () => null,
    });
    cleanupTasks.push(async () => {
      await provider.close();
    });

    const results = await Promise.all([
      provider.warmup().catch((caught: unknown) => caught),
      provider.warmup().catch((caught: unknown) => caught),
      provider.warmup().catch((caught: unknown) => caught),
    ]);

    for (const result of results) expect(result).toBeInstanceOf(AntibotUnavailableError);
    // Один реальный сбой запуска — один failure: иначе три параллельных warmup
    // уводили бы провайдера в кулдаун по одному и тому же отказу.
    expect(provider.health()).toMatchObject({ failures: 1, successes: 0 });
  });

  it('reset снимает признак «Chrome не найден»', async () => {
    const server = await startServer();
    process.env.PKH_TEST_CDP_PORT = String(server.port);
    cleanupTasks.push(async () => {
      delete process.env.PKH_TEST_CDP_PORT;
    });
    let chromePath: string | null = null;
    const provider = new BrowserProvider({
      baseUrl: 'https://playerok.com',
      resolveChrome: () => chromePath,
      userDataDir: await createProfileDir(),
    });
    cleanupTasks.push(async () => {
      await provider.close();
    });

    await expect(provider.warmup()).rejects.toBeInstanceOf(AntibotUnavailableError);
    expect(provider.health().available).toBe(false);

    // Chrome «появился» (установили/поменяли PATH): после reset провайдер снова
    // доступен, а не остаётся навсегда помеченным как отсутствующий.
    chromePath = fakeChromePath;
    await provider.reset();
    expect(provider.health().available).toBe(true);
    await expect(provider.warmup()).resolves.toBe(true);
  });

  it('отказ во время кулдауна не считается новым сбоем', async () => {
    const provider = new BrowserProvider({
      baseUrl: 'https://playerok.com',
      resolveChrome: () => null,
    });
    cleanupTasks.push(async () => {
      await provider.close();
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await provider.warmup().catch(() => {});
    }
    const cooling = provider.health();
    expect(cooling.failures).toBe(3);
    expect(cooling.cooldownUntil).not.toBeNull();

    await provider.warmup().catch(() => {});
    const afterRest = provider.health();
    // «Отдыхаю» — не новый сбой: иначе любой прогрев во время паузы продлевал бы
    // её и провайдер не вышел бы из кулдауна никогда.
    expect(afterRest.failures).toBe(3);
    expect(afterRest.cooldownUntil).toBe(cooling.cooldownUntil);
  });
});

// --- менеджер: прокси доезжает до Chrome ------------------------------------

describe('AntibotManager: прокси доезжает до Chrome', () => {
  it('spawn Chrome получает тот же прокси, что sidecar и direct', async () => {
    const server = await startServer();
    process.env.PKH_TEST_CDP_PORT = String(server.port);
    const tmpRoot = await fs.promises.mkdtemp(path.join(tempRoot, 'manager-tmp-'));
    useTmpDir(tmpRoot);

    const manager = new AntibotManager({
      mode: 'always',
      providers: ['browser'],
      pageOrigin: 'https://playerok.com',
      proxy: 'http://127.0.0.1:8118',
      browser: { chromePath: fakeChromePath },
    });
    cleanupTasks.push(async () => {
      delete process.env.PKH_TEST_CDP_PORT;
      await manager.close();
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
    });

    await manager.start();

    const profiles = (await fs.promises.readdir(tmpRoot)).filter((name) =>
      name.startsWith('pkh-antibot-browser-'),
    );
    expect(profiles).toHaveLength(1);
    const args = await readChromeArgs(path.join(tmpRoot, profiles[0] as string));
    expect(args).toContain('--proxy-server=http://127.0.0.1:8118');
  });
});

// --- CdpClient ------------------------------------------------------------

describe('CdpClient', () => {
  it('сопоставляет ответы по id, уважает таймаут и корректно закрывается', async () => {
    const server = await startServer();
    const client = await CdpClient.connect(
      `ws://127.0.0.1:${server.port}/devtools/browser/fake`,
      { timeoutMs: 1000 },
    );
    cleanupTasks.push(async () => {
      await client.close();
    });

    await expect(client.send('Page.enable', {}, { sessionId: 'session-1' })).resolves.toEqual({});
    expect(server.commands('Page.enable')[0]?.sessionId).toBe('session-1');
    expect(client.isClosed).toBe(false);

    server.silent.add('Never.replies');
    await expect(client.send('Never.replies', {}, { timeoutMs: 60 })).rejects.toBeInstanceOf(
      CdpTimeoutError,
    );
    // После таймаута клиент обязан остаться рабочим.
    await expect(client.send('Page.enable')).resolves.toEqual({});

    await client.close();
    expect(client.isClosed).toBe(true);
    await expect(client.send('Page.enable')).rejects.toBeInstanceOf(CdpError);
  });

  it('закрытие сессии отклоняет только её pending-команды', async () => {
    const server = await startServer();
    const client = await CdpClient.connect(
      `ws://127.0.0.1:${server.port}/devtools/browser/fake`,
      { timeoutMs: 5000 },
    );
    cleanupTasks.push(async () => {
      await client.close();
    });

    server.silent.add('Never.replies');
    const detached = client.send(
      'Never.replies',
      {},
      { sessionId: 'session-1', timeoutMs: 5000 },
    );
    const detachedExpectation = expect(detached).rejects.toBeInstanceOf(CdpSessionClosedError);
    const other = client.send('Never.replies', {}, { sessionId: 'session-2', timeoutMs: 5000 });
    const otherExpectation = expect(other).rejects.toBeInstanceOf(CdpError);

    server.broadcast({ method: 'Target.detachedFromTarget', params: { sessionId: 'session-1' } });
    await detachedExpectation;

    const closing = client.close();
    await otherExpectation;
    await closing;
  });
});

// --- live-тест (по умолчанию пропускается) --------------------------------

const liveChromePath = findChromeExecutable();
const liveEnabled = process.env.PKH_LIVE_ANTIBOT === '1' && liveChromePath !== null;

describe.skipIf(!liveEnabled)('живой Chrome и playerok.com (PKH_LIVE_ANTIBOT=1)', () => {
  it(
    'решает JS-челлендж DDoS-Guard и получает 200 от /graphql',
    { timeout: 120_000 },
    async () => {
      const provider = new BrowserProvider({
        baseUrl: 'https://playerok.com',
        chromePath: liveChromePath,
        warmupTimeoutMs: 60_000,
        requestTimeoutMs: 30_000,
      });
      try {
        expect(await provider.warmup()).toBe(true);
        const response = await provider.send('https://playerok.com/graphql', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'apollo-require-preflight': 'true',
            'x-apollo-operation-name': 'viewer',
            'apollographql-client-name': 'web',
          },
          body: JSON.stringify({
            operationName: 'viewer',
            query: 'query viewer { viewer { id username } }',
            variables: {},
          }),
        });
        expect(response.status).toBe(200);
        const payload = (await response.json()) as { data?: { viewer?: unknown } };
        expect(payload).toHaveProperty('data');
      } finally {
        await provider.close();
      }
    },
  );
});
