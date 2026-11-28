import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SIDECAR_WARMUP_PATH,
  SIDECAR_WARMUP_TTL_MS,
  SidecarDriver,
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
        reject(new Error('не удалось получить порт fake sidecar'));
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

// --- fake sidecar: только POST /v1/warmup, как у tools/pokshield --------

interface WarmupCall {
  token: string;
  path: string;
  body: Record<string, unknown>;
}

interface FakeReply {
  status: number;
  body: unknown;
}

interface FakeSidecar {
  baseUrl: string;
  token: string;
  calls: WarmupCall[];
  setReply(reply: FakeReply): void;
  close(): Promise<void>;
}

function warmupReply(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    status: 200,
    profile: 'chrome',
    challenge: false,
    elapsedMs: 12.5,
    cookies: {
      header: '__ddg5_=abc; cf_clearance=token',
      map: { __ddg5_: 'abc', cf_clearance: 'token' },
      updated: ['__ddg5_', 'cf_clearance'],
    },
    ...overrides,
  };
}

async function startFakeSidecar(token = 'test-token'): Promise<FakeSidecar> {
  const calls: WarmupCall[] = [];
  let reply: FakeReply = { status: 200, body: warmupReply() };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(raw);
        if (typeof parsed === 'object' && parsed !== null) body = parsed as Record<string, unknown>;
      } catch {
        // пустое или битое тело не должно ломать fake sidecar
      }
      calls.push({
        token: String(req.headers['x-pokshield-token'] ?? ''),
        path: req.url ?? '',
        body,
      });
      if (calls[calls.length - 1].token !== token) {
        const unauthorized = JSON.stringify({ error: { code: 'unauthorized', message: 'bad token' } });
        res.writeHead(401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(unauthorized) });
        res.end(unauthorized);
        return;
      }
      const payload = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
      res.writeHead(reply.status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      });
      res.end(payload);
    });
  });
  const port = await listen(server);
  cleanupTasks.push(() => closeServer(server));
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    calls,
    setReply: (next: FakeReply) => {
      reply = next;
    },
    close: () => closeServer(server),
  };
}

function createDriver(
  sidecar: FakeSidecar,
  overrides: Partial<ConstructorParameters<typeof SidecarDriver>[0]> = {},
): SidecarDriver {
  const driver = new SidecarDriver({
    endpoint: async () => ({ baseUrl: sidecar.baseUrl, token: sidecar.token }),
    ...overrides,
  });
  cleanupTasks.push(() => driver.close());
  return driver;
}

// --- тесты ----------------------------------------------------------------

describe('SidecarDriver.warmup', () => {
  it('прогревает главную через тот же endpoint и токен', async () => {
    const sidecar = await startFakeSidecar();
    const driver = createDriver(sidecar, { impersonate: 'safari' });

    await expect(driver.warmup()).resolves.toBe(true);

    expect(sidecar.calls).toHaveLength(1);
    expect(sidecar.calls[0].path).toBe(SIDECAR_WARMUP_PATH);
    expect(sidecar.calls[0].token).toBe(sidecar.token);
    expect(sidecar.calls[0].body).toEqual({ impersonate: 'safari' });
  });

  it('кеширует результат на SIDECAR_WARMUP_TTL_MS и не дёргает сервер повторно', async () => {
    const sidecar = await startFakeSidecar();
    const driver = createDriver(sidecar);

    expect(await driver.warmup()).toBe(true);
    expect(await driver.warmup()).toBe(true);

    expect(sidecar.calls).toHaveLength(1);
    expect(SIDECAR_WARMUP_TTL_MS).toBe(10 * 60_000);
  });

  it('отдаёт false, если пришёл challenge, и тоже кеширует его', async () => {
    const sidecar = await startFakeSidecar();
    sidecar.setReply({
      status: 200,
      body: warmupReply({
        ok: false,
        status: 403,
        profile: 'chrome120',
        challenge: true,
        challengeKind: 'ddos-guard',
      }),
    });
    const driver = createDriver(sidecar);

    expect(await driver.warmup()).toBe(false);
    expect(await driver.warmup()).toBe(false);

    expect(sidecar.calls).toHaveLength(1);
  });

  it('никогда не бросает: сбой HTTP -> false, ошибка не кешируется', async () => {
    const sidecar = await startFakeSidecar();
    sidecar.setReply({
      status: 500,
      body: { error: { code: 'upstream_unavailable', message: 'sidecar недоступен' } },
    });
    const driver = createDriver(sidecar);

    await expect(driver.warmup()).resolves.toBe(false);
    expect(sidecar.calls).toHaveLength(1);

    sidecar.setReply({ status: 200, body: warmupReply() });
    await expect(driver.warmup()).resolves.toBe(true);
    expect(sidecar.calls).toHaveLength(2);
  });

  it('битый ответ sidecar -> false без исключения', async () => {
    const sidecar = await startFakeSidecar();
    sidecar.setReply({ status: 200, body: 'не json' });
    const driver = createDriver(sidecar);

    await expect(driver.warmup()).resolves.toBe(false);
    expect(sidecar.calls).toHaveLength(1);
  });

  it('недоступный endpoint -> false', async () => {
    const driver = new SidecarDriver({
      endpoint: async () => {
        throw new Error('sidecar не запущен');
      },
    });
    cleanupTasks.push(() => driver.close());

    await expect(driver.warmup()).resolves.toBe(false);
  });

  it('закрытый драйвер не ходит в сеть и отвечает false', async () => {
    const sidecar = await startFakeSidecar();
    const driver = createDriver(sidecar);
    await driver.close();

    await expect(driver.warmup()).resolves.toBe(false);
    expect(sidecar.calls).toHaveLength(0);
  });

  it('пробрасывает решённые cookies в cookie-sync', async () => {
    const sidecar = await startFakeSidecar();
    const updates: Array<{ header: string; names: string[] }> = [];
    const driver = createDriver(sidecar, {
      onCookiesUpdated: (header, names) => {
        updates.push({ header, names });
      },
    });

    expect(await driver.warmup()).toBe(true);
    expect(updates).toEqual([
      { header: '__ddg5_=abc; cf_clearance=token', names: ['__ddg5_', 'cf_clearance'] },
    ]);
  });
});
