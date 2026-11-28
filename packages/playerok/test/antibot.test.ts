import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AntibotManager,
  AntibotUnavailableError,
  BotCheckDetectedError,
  CHALLENGE_SIGNATURES,
  DEFAULT_PLAYEROK_USER_AGENT,
  GraphQLHttpClient,
  GraphQLPlayerokTransport,
  OutboundMetricsTracker,
  PokshieldProcessManager,
  SidecarDriver,
  TokenBucket,
  detectChallenge,
  fetchSidecarHealth,
  maskProxyUrl,
  normalizeProxyUrl,
  type AntibotRuntime,
  type SidecarController,
  type SidecarHealth,
  type SidecarRuntime,
} from '@pkh/adapter';

// --- общие помощники ------------------------------------------------------

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const task of cleanupTasks.splice(0).reverse()) {
    await task().catch(() => {});
  }
});

interface CaptureLogger {
  logger: {
    debug(message: string): void;
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
  };
  lines: { debug: string[]; info: string[]; warn: string[]; error: string[] };
}

function createCaptureLogger(): CaptureLogger {
  const lines = { debug: [] as string[], info: [] as string[], warn: [] as string[], error: [] as string[] };
  return {
    lines,
    logger: {
      debug: (message: string) => lines.debug.push(message),
      info: (message: string) => lines.info.push(message),
      warn: (message: string) => lines.warn.push(message),
      error: (message: string) => lines.error.push(message),
    },
  };
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('не удалось получить порт fake server'));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        resolve(null);
      }
    });
  });
}

/**
 * Тесты sidecar-пути изолируют его от остальных провайдеров: браузерный провайдер
 * поднимает настоящий Chrome, а FlareSolverr ходит во внешний сервис. Здесь важно,
 * что делает именно curl-cffi-цепочка, поэтому остальные явно выключены.
 */
const ONLY_SIDECAR = {
  browser: { enabled: false },
  flaresolverr: { enabled: false },
} as const;

// --- fake sidecar (точная копия протокола tools/pokshield) -----------------

interface RecordedSidecarRequest {
  token: string;
  body: Record<string, unknown>;
}

type SidecarReply = Record<string, unknown>;

interface FakeSidecar {
  baseUrl: string;
  token: string;
  requests: RecordedSidecarRequest[];
  healthHits(): number;
  setHealth(health: Record<string, unknown>): void;
  setResponder(responder: (request: RecordedSidecarRequest) => SidecarReply): void;
  close(): Promise<void>;
}

function defaultHealth(): Record<string, unknown> {
  return {
    ok: true,
    service: 'pokshield',
    version: '1.0.0',
    python: '3.12.13',
    curl_cffi: '0.13.0',
    impersonate: 'chrome',
    profiles: ['chrome', 'chrome124', 'chrome120', 'safari'],
    requests: 0,
    challenges: 0,
    lastError: null,
  };
}

function jsonReply(bodyText: string, extra: Record<string, unknown> = {}): SidecarReply {
  return {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
    bodyText,
    bodyBase64: Buffer.from(bodyText, 'utf8').toString('base64'),
    challenge: false,
    impersonate: 'chrome',
    elapsedMs: 12,
    cookies: { header: '', map: {}, updated: [] },
    ...extra,
  };
}

async function createFakeSidecar(options: {
  health?: Record<string, unknown>;
  responder?: (request: RecordedSidecarRequest) => SidecarReply;
} = {}): Promise<FakeSidecar> {
  const token = 'test-token';
  const requests: RecordedSidecarRequest[] = [];
  let health = options.health ?? defaultHealth();
  let responder = options.responder ?? (() => jsonReply('{"data":{"viewer":{"id":"42"}}}'));
  let healthHits = 0;

  const server = http.createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && req.url === '/healthz') {
        // /healthz доступен без токена — так же, как в реальном sidecar.
        healthHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(health));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/request') {
        const body = (await readJsonBody(req)) as Record<string, unknown> | null;
        if (req.headers['x-pokshield-token'] !== token) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'неверный токен' } }));
          return;
        }
        if (!body) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'bad_json', message: 'тело не JSON' } }));
          return;
        }
        const recorded: RecordedSidecarRequest = { token: String(req.headers['x-pokshield-token']), body };
        requests.push(recorded);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(responder(recorded)));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'not_found', message: 'нет маршрута' } }));
    })();
  });

  const port = await listen(server);
  cleanupTasks.push(() => closeServer(server));
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    requests,
    healthHits: () => healthHits,
    setHealth: (value) => {
      health = value;
    },
    setResponder: (value) => {
      responder = value;
    },
    close: () => closeServer(server),
  };
}

// --- fake PlayerOK и GraphQL-клиент ---------------------------------------

interface PlayerokStub {
  baseUrl: string;
  hits(): number;
  setChallenge(value: boolean): void;
  close(): Promise<void>;
}

async function createPlayerokStub(): Promise<PlayerokStub> {
  let hitCount = 0;
  let challenge = true;
  const server = http.createServer((req, res) => {
    hitCount += 1;
    req.resume();
    if (challenge) {
      // DDoS-Guard отдаёт HTML-заглушку; server-заголовок есть и на успешных 200,
      // поэтому детект обязан опираться на тело, а не на него.
      res.writeHead(403, { 'content-type': 'text/html', server: 'ddos-guard' });
      res.end('<html><head><title>DDoS-Guard</title></head><body>checking</body></html>');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: { viewer: { id: '42', username: 'tester' } } }));
  });
  const port = await listen(server);
  cleanupTasks.push(() => closeServer(server));
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    hits: () => hitCount,
    setChallenge: (value) => {
      challenge = value;
    },
    close: () => closeServer(server),
  };
}

function createTokenBucket(): TokenBucket {
  return new TokenBucket({ capacity: 0, refillPerSecond: 0, maxWaitMs: 0, name: 'test' });
}

function createClient(baseUrl: string, antibot?: AntibotRuntime) {
  const limiter = createTokenBucket();
  const metrics = new OutboundMetricsTracker(limiter, createTokenBucket());
  const client = new GraphQLHttpClient({
    baseUrl,
    cookieHeader: 'session=test',
    proxyUrl: null,
    timeoutMs: 5_000,
    limiter,
    metrics,
    ...(antibot ? { antibot } : {}),
  });
  return { client, metrics };
}

interface FakeController {
  controller: SidecarController;
  acquires(): number;
  closes(): number;
}

function createFakeController(sidecar: FakeSidecar, health: SidecarHealth): FakeController {
  let acquires = 0;
  let closes = 0;
  // Как и настоящий PokshieldProcessManager: повторный ensureRunning не поднимает
  // процесс заново, поэтому считаем именно старты, а не вызовы.
  let started = false;
  const runtime: SidecarRuntime = { baseUrl: sidecar.baseUrl, token: sidecar.token, health };
  const controller: SidecarController = {
    ensureRunning: async () => {
      if (!started) {
        started = true;
        acquires += 1;
      }
      return runtime;
    },
    health: async () => health,
    isRunning: () => true,
    close: async () => {
      closes += 1;
    },
  };
  return { controller, acquires: () => acquires, closes: () => closes };
}

function createFailingController(error: Error): FakeController {
  let acquires = 0;
  let closes = 0;
  const controller: SidecarController = {
    ensureRunning: async () => {
      acquires += 1;
      throw error;
    },
    health: async () => {
      throw error;
    },
    isRunning: () => false,
    close: async () => {
      closes += 1;
    },
  };
  return { controller, acquires: () => acquires, closes: () => closes };
}

function toHealth(payload: Record<string, unknown>): SidecarHealth {
  return {
    ok: Boolean(payload.ok),
    service: String(payload.service ?? 'pokshield'),
    version: String(payload.version ?? '0.0.0'),
    python: String(payload.python ?? ''),
    curl_cffi: (payload.curl_cffi as string | null | undefined) ?? null,
    impersonate: (payload.impersonate as string | null | undefined) ?? null,
    profiles: (payload.profiles as string[] | undefined) ?? [],
    requests: Number(payload.requests ?? 0),
    challenges: Number(payload.challenges ?? 0),
    lastError: (payload.lastError as string | null | undefined) ?? null,
  };
}

// --- тесты ----------------------------------------------------------------

describe('antibot: протокол sidecar', () => {
  it('парсит /healthz реального формата и заполняет умолчания', async () => {
    const sidecar = await createFakeSidecar();
    const health = await fetchSidecarHealth({ baseUrl: sidecar.baseUrl, token: sidecar.token });
    expect(health.ok).toBe(true);
    expect(health.service).toBe('pokshield');
    expect(health.curl_cffi).toBe('0.13.0');
    expect(health.impersonate).toBe('chrome');
    expect(health.profiles).toEqual(['chrome', 'chrome124', 'chrome120', 'safari']);
    expect(sidecar.healthHits()).toBe(1);

    sidecar.setHealth({ ok: true });
    const minimal = await fetchSidecarHealth({ baseUrl: sidecar.baseUrl, token: sidecar.token });
    expect(minimal.curl_cffi).toBeNull();
    expect(minimal.profiles).toEqual([]);
    expect(minimal.requests).toBe(0);
  });

  it('считает некорректный /healthz ошибкой sidecar', async () => {
    const sidecar = await createFakeSidecar();
    sidecar.setHealth({ ok: 'конечно' });
    await expect(
      fetchSidecarHealth({ baseUrl: sidecar.baseUrl, token: sidecar.token }),
    ).rejects.toThrow(/healthz/);
  });

  it('детектирует Cloudflare и DDoS-Guard, но не JSON-ответ', () => {
    expect(CHALLENGE_SIGNATURES.some((signature) => signature.includes('ddos-guard'))).toBe(true);
    expect(detectChallenge('<html><title>Just a moment...</title></html>')).toBe(true);
    expect(
      detectChallenge('<html><title>DDoS-Guard</title><script src="/.well-known/ddos-guard/js-challenge/"></script></html>'),
    ).toBe(true);
    expect(detectChallenge('{"data":{"viewer":null}}', 'application/json')).toBe(false);
    expect(detectChallenge('{"data":{"viewer":null}}')).toBe(false);
  });
});

describe('antibot: режим auto', () => {
  it('переключается на sidecar ровно один раз и остаётся на нём (sticky)', async () => {
    const playerok = await createPlayerokStub();
    const sidecar = await createFakeSidecar();
    const health = toHealth(defaultHealth());
    const fake = createFakeController(sidecar, health);
    const capture = createCaptureLogger();
    const manager = new AntibotManager({
      mode: 'auto',
      controller: fake.controller,
      logger: capture.logger,
      ...ONLY_SIDECAR,
    });
    cleanupTasks.push(() => manager.close());
    const { client, metrics } = createClient(playerok.baseUrl, manager);
    cleanupTasks.push(() => client.close());

    const first = await client.postQuery<{ viewer: { id: string } }>(
      'viewer',
      'query Viewer { viewer { id } }',
    );
    expect(first.viewer.id).toBe('42');
    // Прямой запрос получил challenge, ровно одна повторная попытка ушла в sidecar.
    // Прогрев главной идёт отдельным маршрутом sidecar и в /v1/request не попадает.
    expect(playerok.hits()).toBe(1);
    expect(sidecar.requests).toHaveLength(1);
    expect(fake.acquires()).toBe(1);
    expect(manager.challenges).toBe(1);
    expect(manager.isAvailable()).toBe(true);
    expect(manager.lastResult?.impersonate).toBe('chrome');

    const stats = metrics.snapshot();
    expect(stats.requests.viewer).toBe(2);
    expect(stats.failures['bot-check']).toBe(1);

    // Sticky: следующий запрос идёт сразу через sidecar, напрямую PlayerOK не трогаем.
    await client.postQuery('viewer', 'query Viewer { viewer { id } }');
    expect(playerok.hits()).toBe(1);
    expect(sidecar.requests).toHaveLength(2);
    expect(fake.acquires()).toBe(1);
    expect(metrics.snapshot().failures['bot-check']).toBe(1);
  });

  it('успешный прямой запрос не поднимает sidecar вовсе', async () => {
    const playerok = await createPlayerokStub();
    playerok.setChallenge(false);
    const sidecar = await createFakeSidecar();
    const fake = createFakeController(sidecar, toHealth(defaultHealth()));
    const manager = new AntibotManager({ mode: 'auto', controller: fake.controller, ...ONLY_SIDECAR });
    cleanupTasks.push(() => manager.close());
    const { client } = createClient(playerok.baseUrl, manager);
    cleanupTasks.push(() => client.close());

    await client.postQuery('viewer', 'query Viewer { viewer { id } }');
    expect(playerok.hits()).toBe(1);
    expect(sidecar.requests).toHaveLength(0);
    expect(fake.acquires()).toBe(0);
    expect(manager.status).toBe('idle');
    expect(manager.lastResult).toBeNull();
  });

  it('после challenge sidecar уходит в кулдаун, а цепочка пробует следующего', async () => {
    const playerok = await createPlayerokStub();
    const sidecar = await createFakeSidecar({
      responder: () => ({
        status: 403,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        bodyText: '<html><title>Just a moment...</title></html>',
        bodyBase64: '',
        challenge: true,
        challengeKind: 'ddos-guard',
        impersonate: 'chrome',
        elapsedMs: 4,
        cookies: { header: '', map: {}, updated: [] },
      }),
    });
    const fake = createFakeController(sidecar, toHealth(defaultHealth()));
    const manager = new AntibotManager({ mode: 'auto', controller: fake.controller, ...ONLY_SIDECAR });
    cleanupTasks.push(() => manager.close());
    const { client } = createClient(playerok.baseUrl, manager);
    cleanupTasks.push(() => client.close());

    await expect(
      client.postQuery('viewer', 'query Viewer { viewer { id } }'),
    ).rejects.toBeInstanceOf(BotCheckDetectedError);
    // Прямой запрос → 403 challenge, одна попытка через sidecar → тоже challenge.
    // Дальше цепочка честно ротируется к следующему провайдеру (в изолированной
    // цепочке это direct), тот снова получает заглушку, и наружу уходит
    // BotCheckDetectedError. Третьего ретрая на уровне HTTP-клиента нет.
    expect(playerok.hits()).toBe(2);
    expect(sidecar.requests).toHaveLength(1);
    expect(manager.challenges).toBe(1);
    // «Прямой» провайдер ответил 403-заглушкой и запомнен последним, но sticky он
    // не становится: следующий запрос снова начнётся с провайдеров обхода.
    expect(manager.lastProvider).toBe('direct');
    expect(manager.lastResult?.provider).toBe('direct');
    expect(manager.lastResult?.challenge).toBe(false);
    // curl-cffi получил challenge и сидит в кулдауне — его health это показывает.
    const health = manager.providersHealth();
    expect(health['curl-cffi']?.challenges).toBe(1);
    expect(health['curl-cffi']?.available).toBe(false);
    expect(health['direct']?.attempts).toBe(1);
  });
});

describe('antibot: режим always', () => {
  it('первый же запрос идёт через sidecar, прямой PlayerOK не трогается', async () => {
    const playerok = await createPlayerokStub();
    const sidecar = await createFakeSidecar();
    const fake = createFakeController(sidecar, toHealth(defaultHealth()));
    const manager = new AntibotManager({ mode: 'always', controller: fake.controller, ...ONLY_SIDECAR });
    cleanupTasks.push(() => manager.close());
    const { client } = createClient(playerok.baseUrl, manager);
    cleanupTasks.push(() => client.close());

    await client.postQuery('viewer', 'query Viewer { viewer { id } }');
    expect(playerok.hits()).toBe(0);
    expect(sidecar.requests).toHaveLength(1);
    expect(manager.challenges).toBe(0);
  });

  it('mode off не создаёт менеджер и не поднимает sidecar', async () => {
    const playerok = await createPlayerokStub();
    const fake = createFailingController(new Error('sidecar не должен запускаться'));
    const transport = new GraphQLPlayerokTransport({
      baseUrl: playerok.baseUrl,
      cookies: 'session=test',
      httpRateLimit: { capacity: 0 },
      wsRateLimit: { capacity: 0 },
      antibot: { mode: 'off', controller: fake.controller },
    });
    cleanupTasks.push(() => transport.close());

    expect(transport.getAntibotManager()).toBeNull();
    await expect(transport.getAccount()).rejects.toBeInstanceOf(BotCheckDetectedError);
    expect(fake.acquires()).toBe(0);
  });
});

describe('antibot: деградация', () => {
  it('недоступный sidecar: исходная BotCheckDetectedError и enabled=false', async () => {
    const playerok = await createPlayerokStub();
    const failure = new Error('python3: No module named pokshield');
    const fake = createFailingController(failure);
    const capture = createCaptureLogger();
    const manager = new AntibotManager({
      mode: 'auto',
      controller: fake.controller,
      logger: capture.logger,
      ...ONLY_SIDECAR,
    });
    cleanupTasks.push(() => manager.close());
    const { client } = createClient(playerok.baseUrl, manager);
    cleanupTasks.push(() => client.close());

    await expect(
      client.postQuery('viewer', 'query Viewer { viewer { id } }'),
    ).rejects.toBeInstanceOf(BotCheckDetectedError);
    expect(playerok.hits()).toBe(1); // второго ретрая нет
    expect(manager.enabled).toBe(false);
    expect(manager.isAvailable()).toBe(false);
    expect(manager.lastError).toContain('pokshield');
    expect(capture.lines.warn.some((line) => line.includes('Антибот-обход недоступен'))).toBe(true);
  });

  it('режим always при отсутствии python ходит напрямую и пробрасывает BotCheckDetectedError', async () => {
    const playerok = await createPlayerokStub();
    const fake = createFailingController(new Error('нет curl_cffi'));
    const manager = new AntibotManager({ mode: 'always', controller: fake.controller, ...ONLY_SIDECAR });
    cleanupTasks.push(() => manager.close());

    await expect(manager.start()).rejects.toBeInstanceOf(AntibotUnavailableError);
    expect(manager.enabled).toBe(false);

    const { client } = createClient(playerok.baseUrl, manager);
    cleanupTasks.push(() => client.close());
    await expect(
      client.postQuery('viewer', 'query Viewer { viewer { id } }'),
    ).rejects.toBeInstanceOf(BotCheckDetectedError);
    expect(playerok.hits()).toBe(1);
  });
});

describe('antibot: multipart и cookies', () => {
  it('собирает multipart вручную и передаёт файл байт-в-байт', async () => {
    const sidecar = await createFakeSidecar({
      responder: () => jsonReply('{"data":{"uploadChatImageIntoTemporaryStore":{"id":"img-1"}}}'),
    });
    const driver = new SidecarDriver({
      endpoint: async () => ({ baseUrl: sidecar.baseUrl, token: sidecar.token }),
      timeoutMs: 30_000,
    });
    cleanupTasks.push(() => driver.close());

    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0x7f]);
    const form = new FormData();
    form.append('operations', JSON.stringify({ operationName: 'createItem', variables: { attachments: [null] } }));
    form.append('map', JSON.stringify({ '1': ['variables.attachments.0'] }));
    form.append('1', new Blob([png], { type: 'image/png' }), 'pic.png');

    const response = await driver.send('https://playerok.com/graphql', {
      method: 'POST',
      headers: { cookie: 'session=old', origin: 'https://playerok.com' },
      body: form,
    });

    // Ответ — настоящий Response, а не самодельный объект.
    expect(response).toBeInstanceOf(Response);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await response.text()).toContain('uploadChatImageIntoTemporaryStore');

    expect(sidecar.requests).toHaveLength(1);
    const sent = sidecar.requests[0].body;
    expect(sent.method).toBe('POST');
    expect(sent.url).toBe('https://playerok.com/graphql');
    expect(sent.bodyText).toBeUndefined();
    expect(sent.bodyBase64).toBeTypeOf('string');
    expect(sent.timeoutMs).toBe(30_000);
    expect(sent.cookies).toEqual(['session=old']);

    const headers = sent.headers as Record<string, string>;
    expect(headers['content-type']).toMatch(/^multipart\/form-data; boundary=.+$/);
    const boundary = /boundary=(.+)$/.exec(headers['content-type'])?.[1];
    expect(boundary).toBeTruthy();

    const raw = Buffer.from(String(sent.bodyBase64), 'base64');
    const text = raw.toString('utf8');
    expect(text).toContain(`--${boundary}`);
    expect(text).toContain('name="operations"');
    expect(text).toContain('name="map"');
    expect(text).toContain(`name="1"; filename="pic.png"`);
    expect(text).toContain('Content-Type: image/png');
    expect(text).toContain(`--${boundary}--`);
    expect(raw.includes(Buffer.from(png))).toBe(true);
  });

  it('никогда не отправляет через sidecar UA из Node-слоя (дефолтный и пользовательский)', async () => {
    const sidecar = await createFakeSidecar();
    const driver = new SidecarDriver({
      endpoint: async () => ({ baseUrl: sidecar.baseUrl, token: sidecar.token }),
    });
    cleanupTasks.push(() => driver.close());

    await driver.send('https://playerok.com/graphql', {
      method: 'POST',
      headers: { 'user-agent': DEFAULT_PLAYEROK_USER_AGENT, cookie: 'a=b' },
      body: '{}',
    });
    await driver.send('https://playerok.com/graphql', {
      method: 'POST',
      headers: {
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:160.0) Gecko/20100101 Firefox/160.0',
      },
      body: '{}',
    });

    const first = sidecar.requests[0].body.headers as Record<string, string>;
    const second = sidecar.requests[1].body.headers as Record<string, string>;
    // UA обязан совпадать с TLS-отпечатком профиля curl_cffi. Замерено 2026-11-25:
    // Chrome-отпечаток + Firefox-UA → 403 challenge, без UA → 200. Поэтому UA из
    // Node-слоя не отправляется никогда — его подставляет сам curl_cffi.
    expect(first['user-agent']).toBeUndefined();
    expect(second['user-agent']).toBeUndefined();
    // Остальные заголовки не задеты.
    expect(first.cookie).toBe('a=b');
  });

  it('cookie-sync вызывает onCookiesUpdated, дедуплицирует и пишет lastResult', async () => {
    const sidecar = await createFakeSidecar({
      responder: () => ({
        ...jsonReply('{"data":{}}', { elapsedMs: 7 }),
        cookies: {
          header: 'session=fresh; token=abc',
          map: { session: 'fresh', token: 'abc' },
          updated: ['session'],
        },
      }),
    });
    const fake = createFakeController(sidecar, toHealth(defaultHealth()));
    const updates: Array<{ header: string; names: string[] }> = [];
    const manager = new AntibotManager({
      mode: 'always',
      controller: fake.controller,
      onCookiesUpdated: (header, names) => updates.push({ header, names }),
      ...ONLY_SIDECAR,
    });
    cleanupTasks.push(() => manager.close());
    const driver = manager.driver();

    const response = await driver.send('https://playerok.com/graphql', {
      method: 'POST',
      headers: { cookie: 'session=old' },
      body: '{}',
    });
    expect(await response.text()).toBe('{"data":{}}');
    expect(updates).toEqual([{ header: 'session=fresh; token=abc', names: ['session'] }]);
    expect(manager.lastResult?.impersonate).toBe('chrome');
    expect(manager.lastResult?.elapsedMs).toBe(7);
    expect(manager.impersonate).toBe('chrome');
    expect(sidecar.requests[0].body.cookies).toEqual(['session=old']);

    // Та же cookie-строка повторно — конфиг не перезаписываем.
    await driver.send('https://playerok.com/graphql', {
      method: 'POST',
      headers: { cookie: 'session=old' },
      body: '{}',
    });
    expect(updates).toHaveLength(1);
  });
});

describe('antibot: закрытие sidecar', () => {
  it('transport.close() гасит sidecar вместе с драйвером', async () => {
    const playerok = await createPlayerokStub();
    playerok.setChallenge(false);
    const sidecar = await createFakeSidecar({
      responder: () =>
        jsonReply(
          JSON.stringify({
            data: {
              viewer: { id: '1', username: 'tester', profile: {}, balance: null, stats: null },
            },
          }),
        ),
    });
    const fake = createFakeController(sidecar, toHealth(defaultHealth()));
    const transport = new GraphQLPlayerokTransport({
      baseUrl: playerok.baseUrl,
      cookies: 'session=test',
      httpRateLimit: { capacity: 0 },
      wsRateLimit: { capacity: 0 },
      antibot: { mode: 'always', controller: fake.controller, ...ONLY_SIDECAR },
    });
    cleanupTasks.push(() => transport.close());

    const account = await transport.getAccount();
    expect(account.username).toBe('tester');
    expect(fake.acquires()).toBe(1);
    expect(fake.closes()).toBe(0);

    await transport.close();
    expect(fake.closes()).toBe(1);
    expect(transport.getAntibotManager()?.status).toBe('closed');
  });

  it('normalizeProxyUrl и maskProxyUrl не пропускают пустой прокси и скрывают пароль', () => {
    expect(normalizeProxyUrl(undefined)).toBeNull();
    expect(normalizeProxyUrl('   ')).toBeNull();
    expect(normalizeProxyUrl('127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(normalizeProxyUrl('socks5://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080');
    expect(maskProxyUrl('http://user:secret@proxy.local:8080')).toBe('http://***:***@proxy.local:8080/');
    expect(maskProxyUrl('')).toBeNull();
  });
});

// --- интеграция с реальным python-sidecar ---------------------------------

const repoRoot = path.resolve(process.cwd(), '..');
const venvPython =
  process.platform === 'win32'
    ? path.join(repoRoot, 'venv', 'Scripts', 'python.exe')
    : path.join(repoRoot, 'venv', 'bin', 'python');
const sidecarMain = path.join(repoRoot, 'v2', 'tools', 'pokshield', 'pokshield', '__main__.py');
const hasRealSidecar = fs.existsSync(venvPython) && fs.existsSync(sidecarMain);

describe.skipIf(!hasRealSidecar)('antibot: реальный pokshield на venv', () => {
  it('находит интерпретатор, поднимает процесс, ходит запросом и убивает по close()', async () => {
    const prevAllowedHosts = process.env.PKSHIELD_ALLOWED_HOSTS;
    process.env.PKSHIELD_ALLOWED_HOSTS = '127.0.0.1,playerok.com,.playerok.com';
    cleanupTasks.push(async () => {
      if (prevAllowedHosts === undefined) delete process.env.PKSHIELD_ALLOWED_HOSTS;
      else process.env.PKSHIELD_ALLOWED_HOSTS = prevAllowedHosts;
    });
    const upstream = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: { viewer: null } }));
    });
    const upstreamPort = await listen(upstream);
    cleanupTasks.push(() => closeServer(upstream));

    const capture = createCaptureLogger();
    const manager = new PokshieldProcessManager({
      pythonPath: venvPython,
      logger: capture.logger,
      healthTimeoutMs: 15_000,
    });
    cleanupTasks.push(() => manager.close());

    const runtime = await manager.ensureRunning();
    expect(runtime.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(runtime.health.ok).toBe(true);
    expect(runtime.health.service).toBe('pokshield');
    expect(runtime.health.curl_cffi).toBeTruthy();
    expect(manager.isRunning()).toBe(true);
    expect(capture.lines.info.some((line) => line.includes('Sidecar pokshield готов'))).toBe(true);

    const driver = new SidecarDriver({
      endpoint: async () => ({ baseUrl: runtime.baseUrl, token: runtime.token }),
      timeoutMs: 15_000,
    });
    cleanupTasks.push(() => driver.close());
    const response = await driver.send(`http://127.0.0.1:${upstreamPort}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"operationName":"viewer"}',
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('"viewer"');

    await manager.close();
    expect(manager.isRunning()).toBe(false);
    await expect(manager.ensureRunning()).rejects.toBeInstanceOf(AntibotUnavailableError);
  }, 30_000);

  it('передаёт прокси аргументом --proxy и не падает без него', async () => {
    const withProxy = new PokshieldProcessManager({
      pythonPath: venvPython,
      proxy: '127.0.0.1:9',
      healthTimeoutMs: 15_000,
    });
    cleanupTasks.push(() => withProxy.close());
    const runtime = await withProxy.ensureRunning();
    expect(runtime.health.ok).toBe(true);
    await withProxy.close();
    expect(withProxy.isRunning()).toBe(false);

    const withoutProxy = new PokshieldProcessManager({
      pythonPath: venvPython,
      proxy: '',
      healthTimeoutMs: 15_000,
    });
    cleanupTasks.push(() => withoutProxy.close());
    const plain = await withoutProxy.ensureRunning();
    expect(plain.health.ok).toBe(true);
    await withoutProxy.close();
  }, 45_000);
});

describe('antibot: singleflight, ddos-guard HTML и APQ fallback', () => {
  it('объединяет конкурентные прогревы через refreshSessionSingleflight', async () => {
    const sidecar = await createFakeSidecar();
    const fake = createFakeController(sidecar, toHealth(defaultHealth()));
    const manager = new AntibotManager({
      mode: 'always',
      controller: fake.controller,
      ...ONLY_SIDECAR,
    });
    cleanupTasks.push(() => manager.close());

    await Promise.all(Array.from({ length: 10 }, () => manager.refreshSessionSingleflight()));
    expect(manager.singleflightSaved).toBe(9);
    expect(manager.cookieAgeSeconds).not.toBeNull();
  });

  it('детектирует HTTP 200 HTML с server=ddos-guard, не принимая за JSON-ответ', () => {
    const headers = new Headers({ server: 'ddos-guard', 'content-type': 'text/html; charset=utf-8' });
    expect(detectChallenge('<html><body>wait</body></html>', 'text/html', headers)).toBe(true);
    expect(detectChallenge('{"data":{"viewer":null}}', 'application/json', headers)).toBe(false);
  });

  it('повторяет PERSISTED_QUERY_NOT_FOUND через POST с полным query', async () => {
    const methodSeen: string[] = [];
    const server = http.createServer(async (req, res) => {
      methodSeen.push(req.method ?? 'GET');
      await readJsonBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'GET') {
        res.end(
          JSON.stringify({
            errors: [{ message: 'PersistedQueryNotFound', extensions: { code: 'PERSISTED_QUERY_NOT_FOUND' } }],
          }),
        );
        return;
      }
      res.end(JSON.stringify({ data: { user: { id: 'u-1', username: 'Ok' } } }));
    });
    const port = await listen(server);
    cleanupTasks.push(() => closeServer(server));

    const limiter = new TokenBucket({ capacity: 0, refillPerSecond: 1, maxWaitMs: 1000 });
    const metrics = new OutboundMetricsTracker(limiter, limiter);
    const client = new GraphQLHttpClient({
      baseUrl: `http://127.0.0.1:${port}`,
      cookieHeader: '',
      proxyUrl: null,
      timeoutMs: 5000,
      limiter,
      metrics,
      fullQueries: { user: 'query user { user { id username } }' },
    });
    cleanupTasks.push(() => client.close());

    const data = await client.persistedQuery<{ user: { id: string; username: string } }>('user', {});
    expect(data.user.username).toBe('Ok');
    expect(methodSeen).toEqual(['GET', 'POST']);
  });
});
