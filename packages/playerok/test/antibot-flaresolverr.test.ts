import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AntibotUnavailableError,
  BotCheckDetectedError,
  DEFAULT_FLARESOLVERR_TIMEOUT_MS,
  DEFAULT_FLARESOLVERR_URL,
  FLARESOLVERR_COOLDOWN_MS,
  FLARESOLVERR_FAILURE_THRESHOLD,
  FLARESOLVERR_HEALTH_CACHE_TTL_MS,
  FLARESOLVERR_URL_ENV,
  FlareSolverrProvider,
} from '@pkh/adapter';

// --- общие помощники ------------------------------------------------------

const cleanupTasks: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const task of cleanupTasks.splice(0).reverse()) {
    await task().catch(() => {});
  }
});

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('не удалось получить порт фейкового FlareSolverr'));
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

/** Порт, на котором точно никто не слушает: проверка «сервис недоступен». */
async function reserveClosedPort(): Promise<number> {
  const server = http.createServer((_req, res) => {
    res.end();
  });
  const port = await listen(server);
  await closeServer(server);
  return port;
}

// --- фейковый FlareSolverr (контракт `POST /v1` и `GET /health`) --------------

interface FakeReply {
  /** HTTP-статус ответа самого сервиса. */
  status?: number;
  /** JSON-тело ответа. */
  body?: unknown;
  /** Сырой текст вместо JSON (например, страница ошибки за прокси). */
  raw?: string;
  /** Не отвечать вовсе: проверка клиентского таймаута. */
  hang?: boolean;
  /** Задержка ответа, мс. */
  delayMs?: number;
}

interface RecordedCall {
  path: string;
  method: string;
  body: Record<string, unknown> | null;
}

interface FakeFlareSolverr {
  baseUrl: string;
  calls: RecordedCall[];
  healthHits(): number;
  setV1(handler: (payload: Record<string, unknown>) => FakeReply): void;
  setHealth(handler: () => FakeReply): void;
  close(): Promise<void>;
}

function replyWith(res: http.ServerResponse, spec: FakeReply): void {
  if (spec.hang === true) return; // соединение держим открытым до closeAllConnections
  const send = (): void => {
    if (spec.raw !== undefined) {
      res.writeHead(spec.status ?? 200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(spec.raw);
      return;
    }
    const text = JSON.stringify(spec.body ?? {});
    res.writeHead(spec.status ?? 200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
    });
    res.end(text);
  };
  if (spec.delayMs !== undefined && spec.delayMs > 0) setTimeout(send, spec.delayMs);
  else send();
}

function readRequestPayload(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        const parsed: unknown = JSON.parse(text);
        resolve(typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null);
      } catch {
        resolve(null);
      }
    });
  });
}

async function startFakeFlareSolverr(): Promise<FakeFlareSolverr> {
  const calls: RecordedCall[] = [];
  let healthHits = 0;
  let v1Handler: (payload: Record<string, unknown>) => FakeReply = () => ({
    status: 200,
    body: { status: 'error', message: 'фейковый сервер не настроен' },
  });
  let healthHandler: () => FakeReply = () => ({ status: 200, body: { status: 'ok' } });

  const server = http.createServer((req, res) => {
    void (async () => {
      const path = req.url ?? '';
      if (req.method === 'GET' && path === '/health') {
        healthHits += 1;
        replyWith(res, healthHandler());
        return;
      }
      if (req.method === 'POST' && path === '/v1') {
        const payload = await readRequestPayload(req);
        calls.push({ path, method: 'POST', body: payload });
        replyWith(res, v1Handler(payload ?? {}));
        return;
      }
      replyWith(res, { status: 404, body: { status: 'error', message: 'unknown path' } });
    })();
  });

  const port = await listen(server);
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    healthHits: () => healthHits,
    setV1: (handler) => {
      v1Handler = handler;
    },
    setHealth: (handler) => {
      healthHandler = handler;
    },
    close: () => closeServer(server),
  };
}

/** Конверт ответа FlareSolverr, как его отдаёт настоящий сервис. */
function envelope(overrides: {
  status?: string;
  message?: string;
  solution?: Record<string, unknown>;
} = {}): Record<string, unknown> {
  return {
    status: overrides.status ?? 'ok',
    message: overrides.message ?? '',
    solution: {
      url: 'https://playerok.com/graphql',
      status: 200,
      headers: { 'content-type': 'application/json' },
      response: '{"data":{"ok":true}}',
      cookies: [],
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      ...overrides.solution,
    },
    startTimestamp: 1764100000,
    endTimestamp: 1764100002,
    version: '3.3.6',
  };
}

// --- провайдер ------------------------------------------------------------

describe('FlareSolverrProvider', () => {
  it('объявляет семейство solver, адрес по умолчанию и таймаут решения', async () => {
    const fake = await startFakeFlareSolverr();
    cleanupTasks.push(() => fake.close());

    const provider = new FlareSolverrProvider({ url: ` ${fake.baseUrl}/ ` });
    expect(provider.name).toBe('flaresolverr');
    expect(provider.family).toBe('solver');
    expect(provider.supportsBinary).toBe(false);
    expect(provider.supportsCrossOrigin).toBe(true);
    expect(provider.baseUrl).toBe(fake.baseUrl);
    expect(provider.timeoutMs).toBe(DEFAULT_FLARESOLVERR_TIMEOUT_MS);

    const previous = process.env[FLARESOLVERR_URL_ENV];
    delete process.env[FLARESOLVERR_URL_ENV];
    try {
      expect(new FlareSolverrProvider().baseUrl).toBe(DEFAULT_FLARESOLVERR_URL);
      expect(new FlareSolverrProvider({ url: '   ' }).baseUrl).toBe(DEFAULT_FLARESOLVERR_URL);
    } finally {
      if (previous === undefined) delete process.env[FLARESOLVERR_URL_ENV];
      else process.env[FLARESOLVERR_URL_ENV] = previous;
    }
  });

  it('берёт адрес из env PKH_ANTIBOT_FLARESOLVERR_URL, а options.url важнее env', async () => {
    const fromEnv = await startFakeFlareSolverr();
    const explicit = await startFakeFlareSolverr();
    cleanupTasks.push(() => fromEnv.close(), () => explicit.close());

    const previous = process.env[FLARESOLVERR_URL_ENV];
    process.env[FLARESOLVERR_URL_ENV] = fromEnv.baseUrl;
    try {
      expect(new FlareSolverrProvider().baseUrl).toBe(fromEnv.baseUrl);
      expect(new FlareSolverrProvider({ url: explicit.baseUrl }).baseUrl).toBe(explicit.baseUrl);
    } finally {
      if (previous === undefined) delete process.env[FLARESOLVERR_URL_ENV];
      else process.env[FLARESOLVERR_URL_ENV] = previous;
    }
  });

  it('выполняет GET через request.get и отдаёт готовый Response', async () => {
    const fake = await startFakeFlareSolverr();
    cleanupTasks.push(() => fake.close());
    fake.setV1(() => ({
      body: envelope({
        solution: {
          status: 200,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'set-cookie': 'cf_clearance=abc; Path=/',
            'content-length': '999',
          },
          response: '{"data":{"me":{"id":"u1"}}}',
        },
      }),
    }));

    const provider = new FlareSolverrProvider({ url: fake.baseUrl });
    const response = await provider.send('https://playerok.com/graphql?op=Me', {
      method: 'GET',
      headers: { cookie: 'puser=abc; cf_clearance=old', accept: 'application/json' },
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"data":{"me":{"id":"u1"}}}');
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('content-length')).toBeNull();

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.body).toMatchObject({
      cmd: 'request.get',
      url: 'https://playerok.com/graphql?op=Me',
      maxTimeout: DEFAULT_FLARESOLVERR_TIMEOUT_MS,
    });
    expect(fake.calls[0]?.body?.cookies).toEqual([
      { name: 'puser', value: 'abc' },
      { name: 'cf_clearance', value: 'old' },
    ]);

    const health = provider.health();
    expect(health.attempts).toBe(1);
    expect(health.successes).toBe(1);
    expect(health.lastError).toBeNull();
    expect(health.available).toBe(true);
  });

  it('передаёт POST как request.post с postData, а прочие методы — тоже post', async () => {
    const fake = await startFakeFlareSolverr();
    cleanupTasks.push(() => fake.close());
    fake.setV1(() => ({ body: envelope() }));

    const provider = new FlareSolverrProvider({ url: fake.baseUrl, timeoutMs: 1_234 });
    const body = JSON.stringify({ operationName: 'Me', query: 'query Me { me { id } }', variables: {} });
    await provider.send('https://playerok.com/graphql', {
      method: 'POST',
      headers: { cookie: 'sid=s1', 'content-type': 'application/json' },
      body,
    });
    expect(fake.calls[0]?.body).toMatchObject({
      cmd: 'request.post',
      url: 'https://playerok.com/graphql',
      maxTimeout: 1_234,
      postData: body,
      cookies: [{ name: 'sid', value: 's1' }],
    });

    await provider.send('https://playerok.com/graphql', {
      method: 'PUT',
      body: new URLSearchParams({ a: '1', b: '2' }),
    });
    expect(fake.calls[1]?.body).toMatchObject({ cmd: 'request.post', postData: 'a=1&b=2' });
  });

  it('не обещает бинарные тела: FormData и буферы сразу AntibotUnavailableError', async () => {
    const fake = await startFakeFlareSolverr();
    cleanupTasks.push(() => fake.close());
    const provider = new FlareSolverrProvider({ url: fake.baseUrl });

    const form = new FormData();
    form.append('operations', '{}');
    await expect(
      provider.send('https://playerok.com/graphql', { method: 'POST', body: form }),
    ).rejects.toBeInstanceOf(AntibotUnavailableError);
    await expect(
      provider.send('https://playerok.com/graphql', {
        method: 'POST',
        body: new Uint8Array([1, 2, 3]),
      }),
    ).rejects.toBeInstanceOf(AntibotUnavailableError);

    expect(fake.calls).toHaveLength(0);
    expect(provider.health().attempts).toBe(0);
  });

  it('challenge в теле ответа — BotCheckDetectedError, cookies при этом синхронизируются', async () => {
    const fake = await startFakeFlareSolverr();
    cleanupTasks.push(() => fake.close());
    fake.setV1(() => ({
      body: envelope({
        solution: {
          status: 403,
          headers: { 'content-type': 'text/html; charset=UTF-8' },
          response: '<html><head><title>Just a moment...</title></head><body>Checking</body></html>',
          cookies: [{ name: '__ddg1_', value: 'z9', domain: '.playerok.com', path: '/' }],
        },
      }),
    }));

    const syncs: Array<{ header: string; names: string[] }> = [];
    const provider = new FlareSolverrProvider({
      url: fake.baseUrl,
      onCookiesUpdated: (header, names) => syncs.push({ header, names }),
    });

    await expect(provider.send('https://playerok.com/graphql', { method: 'GET' })).rejects.toBeInstanceOf(
      BotCheckDetectedError,
    );
    expect(syncs).toEqual([{ header: '__ddg1_=z9', names: ['__ddg1_'] }]);

    const health = provider.health();
    expect(health.challenges).toBe(1);
    expect(health.successes).toBe(0);
    expect(health.failures).toBe(0);
  });

  it('status:"error" от сервиса — AntibotUnavailableError с message сервиса', async () => {
    const fake = await startFakeFlareSolverr();
    cleanupTasks.push(() => fake.close());
    fake.setV1(() => ({
      body: { status: 'error', message: 'Error solving the challenge. Timeout.', version: '3.3.6' },
    }));

    const provider = new FlareSolverrProvider({ url: fake.baseUrl });
    const error = await provider.send('https://playerok.com/graphql', { method: 'GET' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AntibotUnavailableError);
    expect((error as Error).message).toContain('Error solving the challenge. Timeout.');
    expect(provider.health().failures).toBe(1);
    expect(provider.health().available).toBe(false);
  });

  it('HTTP 500 от сервиса — AntibotUnavailableError, а не сетевой сбой', async () => {
    const fake = await startFakeFlareSolverr();
    cleanupTasks.push(() => fake.close());
    fake.setV1(() => ({ status: 500, raw: 'Internal Server Error' }));

    const provider = new FlareSolverrProvider({ url: fake.baseUrl });
    await expect(provider.send('https://playerok.com/graphql', { method: 'GET' })).rejects.toThrow(
      /HTTP 500/,
    );
    expect(provider.health().failures).toBe(1);
    expect(provider.health().lastError).toContain('HTTP 500');
  });

  it('недоступный сервис и таймаут — AntibotUnavailableError', async () => {
    const deadPort = await reserveClosedPort();
    const dead = new FlareSolverrProvider({ url: `http://127.0.0.1:${deadPort}` });
    await expect(dead.send('https://playerok.com/graphql', { method: 'GET' })).rejects.toThrow(
      /недоступен/,
    );

    const fake = await startFakeFlareSolverr();
    cleanupTasks.push(() => fake.close());
    fake.setV1(() => ({ hang: true }));

    const slow = new FlareSolverrProvider({ url: fake.baseUrl, timeoutMs: 150 });
    await expect(slow.send('https://playerok.com/graphql', { method: 'GET' })).rejects.toThrow(
      /не ответил за 150 мс/,
    );
    expect(slow.health().failures).toBe(1);
  });

  it('health down: warmup() возвращает false, health() честно недоступен', async () => {
    const deadPort = await reserveClosedPort();
    const provider = new FlareSolverrProvider({ url: `http://127.0.0.1:${deadPort}` });

    await expect(provider.warmup()).resolves.toBe(false);
    const health = provider.health();
    expect(health.available).toBe(false);
    expect(health.lastError).toContain('FlareSolverr');
    expect(health.successes).toBe(0);
  });

  it('кеширует доступность сервиса на 5 секунд', async () => {
    const fake = await startFakeFlareSolverr();
    cleanupTasks.push(() => fake.close());
    let clock = 1_000_000;
    const provider = new FlareSolverrProvider({ url: fake.baseUrl, now: () => clock });

    await expect(provider.warmup()).resolves.toBe(true);
    expect(fake.healthHits()).toBe(1);
    await expect(provider.warmup()).resolves.toBe(true);
    expect(fake.healthHits()).toBe(1); // внутри окна кеша в сеть не ходим
    expect(provider.health().available).toBe(true);

    fake.setHealth(() => ({ status: 503, raw: 'down' }));
    clock += FLARESOLVERR_HEALTH_CACHE_TTL_MS + 1;
    await expect(provider.warmup()).resolves.toBe(false);
    expect(fake.healthHits()).toBe(2);
    expect(provider.health().available).toBe(false);
  });

  it('cookie-sync: set-cookie из решения уходит в onCookiesUpdated и дополняет следующие запросы', async () => {
    const fake = await startFakeFlareSolverr();
    cleanupTasks.push(() => fake.close());
    fake.setV1(() => ({
      body: envelope({ solution: { cookies: [{ name: 'cf_clearance', value: 'solved' }] } }),
    }));

    const syncs: Array<{ header: string; names: string[] }> = [];
    const provider = new FlareSolverrProvider({
      url: fake.baseUrl,
      onCookiesUpdated: (header, names) => syncs.push({ header, names }),
    });

    await provider.send('https://playerok.com/graphql', {
      method: 'GET',
      headers: { cookie: 'puser=p1' },
    });
    await provider.send('https://playerok.com/graphql', {
      method: 'GET',
      headers: { cookie: 'puser=p1' },
    });

    // Дубль того же заголовка не пробрасываем: иначе каждый ответ писал бы конфиг.
    expect(syncs).toEqual([{ header: 'cf_clearance=solved', names: ['cf_clearance'] }]);
    // Явный заголовок сессии авторитетен, cookie решения его дополняет.
    expect(fake.calls[1]?.body?.cookies).toEqual([
      { name: 'puser', value: 'p1' },
      { name: 'cf_clearance', value: 'solved' },
    ]);

    await provider.reset();
    expect(provider.health().cooldownUntil).toBeNull();
    await provider.send('https://playerok.com/graphql', {
      method: 'GET',
      headers: { cookie: 'puser=p1' },
    });
    // reset() сбросил cookies-состояние: остался только заголовок сессии.
    expect(fake.calls[2]?.body?.cookies).toEqual([{ name: 'puser', value: 'p1' }]);
  });

  it('после серии отказов уходит в кулдаун и не дёргает сервис, reset() снимает паузу', async () => {
    const fake = await startFakeFlareSolverr();
    cleanupTasks.push(() => fake.close());
    fake.setV1(() => ({ status: 500, raw: 'boom' }));

    let clock = 1_000_000;
    const provider = new FlareSolverrProvider({ url: fake.baseUrl, now: () => clock });
    for (let attempt = 0; attempt < FLARESOLVERR_FAILURE_THRESHOLD; attempt += 1) {
      await expect(provider.send('https://playerok.com/graphql', { method: 'GET' })).rejects.toBeInstanceOf(
        AntibotUnavailableError,
      );
    }
    const health = provider.health();
    expect(health.failures).toBe(FLARESOLVERR_FAILURE_THRESHOLD);
    expect(health.cooldownUntil).toBe(clock + FLARESOLVERR_COOLDOWN_MS);
    expect(health.available).toBe(false);

    clock += 1_000;
    await expect(provider.send('https://playerok.com/graphql', { method: 'GET' })).rejects.toThrow(/паузе/);
    expect(fake.calls).toHaveLength(FLARESOLVERR_FAILURE_THRESHOLD);

    await provider.reset();
    fake.setV1(() => ({ body: envelope() }));
    await expect(provider.send('https://playerok.com/graphql', { method: 'GET' })).resolves.toBeInstanceOf(
      Response,
    );
  });

  it('некорректный адрес сервиса отклоняется как недоступность, а не как падение конструктора', async () => {
    const provider = new FlareSolverrProvider({ url: 'ftp://127.0.0.1:8191' });
    expect(provider.baseUrl).toBeNull();
    await expect(provider.send('https://playerok.com/graphql', { method: 'GET' })).rejects.toBeInstanceOf(
      AntibotUnavailableError,
    );
    await expect(provider.warmup()).resolves.toBe(false);
  });
});
