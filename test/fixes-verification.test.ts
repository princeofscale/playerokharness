import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuditService,
  BlacklistService,
  Context,
  EventTypes,
  ItemStatuses,
  LogSinkService,
  PluginManagerService,
  PriorityTypes,
  StorageService,
} from '@pkh/core';
import {
  GQL_QUERIES,
  GraphQLPlayerokTransport,
  MockPlayerokTransport,
  PlayerokService,
  RequestFailedError,
} from '@pkh/adapter';
import { RetryQueueService } from '@pkh/plugin-retry-queue';
import { AutoBumpService, AutoRestoreService } from '@pkh/plugin-automation';
import { WebDashboardService } from '@pkh/plugin-web';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-fixes-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Fixes: GraphQL Item fragments, auto-restore, auto-bump, retry-queue & /queue UI', () => {
  it('wraps MyItem-only fields inside inline fragments in GraphQL mutations', () => {
    for (const op of ['publishItem', 'increaseItemPriorityStatus', 'createItem', 'updateItem'] as const) {
      expect(GQL_QUERIES[op]).toContain('... on MyItem');
    }
    expect(GQL_QUERIES.updateDeal).toContain('... on MyItem { priority }');
  });

  it('skips ancient sold deals and ancient/failing expired items without spamming retryQueue', async () => {
    const dir = makeTempDir();
    const oldExpiredId = '11111111-1111-1111-1111-111111111112';
    const oldCreatedOnlyId = '11111111-1111-1111-1111-111111111114';
    const recentExpiredId = '11111111-1111-1111-1111-111111111113';
    const mock = new MockPlayerokTransport({
      items: [
        {
          id: oldExpiredId,
          slug: 'old-expired',
          name: 'Древний истёкший лот 2023',
          price: 100,
          rawPrice: 100,
          priority: PriorityTypes.DEFAULT,
          status: ItemStatuses.EXPIRED,
          mayBePublished: true,
          statusExpirationDate: '2023-11-01T00:00:00.000Z',
        },
        {
          id: oldCreatedOnlyId,
          slug: 'old-created-only',
          name: 'Архивный лот без updatedAt 2025',
          price: 100,
          rawPrice: 100,
          priority: PriorityTypes.DEFAULT,
          status: ItemStatuses.EXPIRED,
          mayBePublished: true,
          createdAt: '2025-01-08T18:07:58.084Z',
          updatedAt: null,
          statusExpirationDate: null,
        },
        {
          id: recentExpiredId,
          slug: 'recent-expired',
          name: 'Свежий истёкший лот',
          price: 100,
          rawPrice: 100,
          priority: PriorityTypes.DEFAULT,
          status: ItemStatuses.EXPIRED,
          mayBePublished: true,
          statusExpirationDate: new Date(Date.now() - 60_000).toISOString(),
        },
      ],
    });

    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(LogSinkService, { silentConsole: true });
    await ctx.use(PlayerokService, { transport: mock, enableMaintenanceLoops: false });
    await ctx.use(RetryQueueService, { enableTimer: false });
    await ctx.use(AutoRestoreService, { enableTimer: false });
    await ctx.playerok.connect();
    await ctx.playerok.startListening();

    ctx.storage.updateConfig((cfg) => {
      cfg.playerok.auto_restore_items.sold = true;
      cfg.playerok.auto_restore_items.expired = true;
      cfg.playerok.auto_restore_items.all = true;
    });

    // 1. An ancient ITEM_PAID event must NOT trigger restore
    const chat = await mock.getChat('chat-demo-1');
    await mock.emitEvent({
      type: EventTypes.ITEM_PAID,
      chat,
      timestamp: Date.now(),
      deal: {
        id: 'deal-ancient-1',
        status: 'PAID' as never,
        createdAt: '2024-01-01T00:00:00.000Z',
        user: { id: 'buyer-1', username: 'OldBuyer' },
        item: {
          id: recentExpiredId,
          slug: 'recent-expired',
          name: 'Свежий истёкший лот',
          price: 100,
          rawPrice: 100,
        },
      },
    });
    expect(mock.publishedItems).toHaveLength(0);

    // 2. Expired sweep skips 2023 item, tries recent item; when publishItem fails it does NOT spam retryQueue
    let publishCalls = 0;
    mock.publishItem = async () => {
      publishCalls += 1;
      throw new RequestFailedError(500, 'GraphQL HTTP 500 (publishItem)');
    };

    const restored1 = await ctx.autoRestore.restoreExpiredItems();
    expect(restored1).toBe(0);
    // Called for free + premium fallback on the 1 recent item only (not the 2023 one)
    expect(publishCalls).toBe(2);
    expect(ctx.retryQueue.list()).toHaveLength(0);

    // Second sweep immediately after must respect cooldown and make 0 publish calls
    await ctx.autoRestore.restoreExpiredItems();
    expect(publishCalls).toBe(2);

    await ctx.fiber.dispose();
  });

  it('does not run autoBump tick or stamp last_time before PlayerOK account is connected', async () => {
    const dir = makeTempDir();
    const mock = new MockPlayerokTransport();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(PlayerokService, { transport: mock, enableMaintenanceLoops: false });
    await ctx.use(AutoBumpService, { enableTimer: false });

    ctx.storage.updateConfig((cfg) => {
      cfg.playerok.auto_bump_items.enabled = true;
      cfg.playerok.auto_bump_items.all = true;
      cfg.playerok.auto_bump_items.last_time = '';
    });

    // Before connect(): account is null -> tick must be a no-op
    await ctx.autoBump.tick();
    expect(ctx.storage.getConfig().playerok.auto_bump_items.last_time).toBe('');

    // After connect(): tick runs and stamps last_time
    await ctx.playerok.connect();
    await ctx.autoBump.tick();
    expect(ctx.storage.getConfig().playerok.auto_bump_items.last_time).not.toBe('');

    await ctx.fiber.dispose();
  });

  it('supports pause, resume, update, run-now, and delete on /queue via CSRF-protected API', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(BlacklistService);
    await ctx.use(AuditService);
    await ctx.use(PluginManagerService, { pluginsDir: path.join(dir, 'plugins') });
    await ctx.use(PlayerokService, { transport: new MockPlayerokTransport(), enableMaintenanceLoops: false });
    await ctx.use(RetryQueueService, { enableTimer: false });
    await ctx.use(WebDashboardService, { enabled: true, host: '127.0.0.1', port: 0, token: 'q-tok' });
    await ctx.webDashboard.ready;

    let ranCount = 0;
    ctx.retryQueue.registerHandler('test_job', async () => {
      ranCount += 1;
    });

    const task = await ctx.retryQueue.enqueue({
      kind: 'test_job',
      payload: { itemName: 'Тестовый лот' },
      initialDelayMs: 60_000,
    });

    const base = ctx.webDashboard.url!;
    const csrf = ctx.webDashboard.csrfToken;
    const headers = { 'content-type': 'application/json', 'x-pkh-csrf': csrf };

    // /queue renders interactive controls with CSP nonce
    const page = await fetch(`${base}/queue?token=q-tok`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain('nonce-');
    const html = await page.text();
    expect(html).toContain('Приостановить очередь');
    expect(html).toContain('Тестовый лот');

    // Pause whole queue
    const pauseQ = await fetch(`${base}/api/admin/retry-queue/pause-queue?token=q-tok`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(pauseQ.status).toBe(200);
    expect(ctx.retryQueue.isQueuePaused()).toBe(true);

    // Pause task
    const pauseT = await fetch(`${base}/api/admin/retry-queue/task/pause?token=q-tok`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: task.id }),
    });
    expect(pauseT.status).toBe(200);
    expect(ctx.retryQueue.list('paused')).toHaveLength(1);

    // Update task maxAttempts
    const updateT = await fetch(`${base}/api/admin/retry-queue/task/update?token=q-tok`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: task.id, maxAttempts: 9, delaySeconds: 120 }),
    });
    expect(updateT.status).toBe(200);
    expect(ctx.retryQueue.list()[0]?.maxAttempts).toBe(9);

    // Resume task & queue
    await fetch(`${base}/api/admin/retry-queue/task/resume?token=q-tok`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: task.id }),
    });
    await fetch(`${base}/api/admin/retry-queue/resume-queue?token=q-tok`, {
      method: 'POST',
      headers,
      body: '{}',
    });
    expect(ctx.retryQueue.isQueuePaused()).toBe(false);

    // Run task immediately
    const runT = await fetch(`${base}/api/admin/retry-queue/task/run?token=q-tok`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: task.id }),
    });
    expect(runT.status).toBe(200);
    expect(ranCount).toBe(1);
    expect(ctx.retryQueue.list()).toHaveLength(0);

    // Permanent 4xx error goes straight to dead without retrying 5 times
    ctx.retryQueue.registerHandler('bad_req', async () => {
      throw new RequestFailedError(400, 'Bad Request');
    });
    const badTask = await ctx.retryQueue.enqueue({
      kind: 'bad_req',
      payload: {},
      initialDelayMs: 0,
      maxAttempts: 5,
    });
    await ctx.retryQueue.processDue(new Date(Date.now() + 1000));
    expect(ctx.retryQueue.list('dead').map((t) => t.id)).toContain(badTask.id);

    // Delete task via API
    const delT = await fetch(`${base}/api/admin/retry-queue/task/delete?token=q-tok`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: badTask.id }),
    });
    expect(delT.status).toBe(200);
    expect(ctx.retryQueue.list()).toHaveLength(0);

    await ctx.fiber.dispose();
  });

  it('automatically refreshes expired 15-minute access cookie via /auth/v1/auth/refresh and persists cookies', async () => {
    const makeJwt = (expSec: number): string => {
      const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const p = Buffer.from(JSON.stringify({ sub: 'u1', iat: expSec - 900, exp: expSec })).toString('base64url');
      return `${h}.${p}.sig`;
    };
    const expiredAccess = makeJwt(Math.floor(Date.now() / 1000) - 600);
    const freshExp = Math.floor(Date.now() / 1000) + 900;
    const freshAccess = makeJwt(freshExp);
    const freshRefresh = makeJwt(Math.floor(Date.now() / 1000) + 86_400 * 365);

    let refreshCalls = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const cookieHdr = req.headers.cookie ?? '';
        if (req.url === '/auth/v1/auth/refresh' && req.method === 'POST') {
          refreshCalls += 1;
          res.writeHead(204, {
            'x-auth-access-expires-at': String(freshExp),
            'set-cookie': [
              `access=${freshAccess}; Path=/; HttpOnly`,
              `refresh=${freshRefresh}; Path=/; HttpOnly`,
              `token=${freshRefresh}; Path=/; HttpOnly`,
            ],
          });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        if (cookieHdr.includes(`access=${freshAccess}`)) {
          res.end(
            JSON.stringify({
              data: {
                viewer: { id: 'acc-refreshed', username: 'AutoRefreshedUser', isBlocked: false },
              },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ data: { viewer: null } }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    let updatedHeader = '';
    let updatedNames: string[] = [];
    const transport = new GraphQLPlayerokTransport({
      baseUrl,
      authBaseUrl: baseUrl,
      cookies: `access=${expiredAccess}; refresh=old-refresh; token=old-refresh`,
      onCookiesUpdated: (header, names) => {
        updatedHeader = header;
        updatedNames = names;
      },
    });

    try {
      const account = await transport.getAccount();
      expect(account.username).toBe('AutoRefreshedUser');
      expect(refreshCalls).toBe(1);
      expect(updatedNames).toContain('access');
      expect(updatedNames).toContain('refresh');
      expect(updatedHeader).toContain(`access=${freshAccess}`);
    } finally {
      await transport.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reactively refreshes cookies on HTTP 401 and retries the GraphQL request once', async () => {
    const freshExp = Math.floor(Date.now() / 1000) + 900;
    const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify({ sub: 'u2', exp: freshExp })).toString('base64url');
    const freshAccess = `${h}.${p}.sig`;

    let refreshCalls = 0;
    let viewerCalls = 0;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const cookieHdr = req.headers.cookie ?? '';
        if (req.url === '/auth/v1/auth/refresh' && req.method === 'POST') {
          refreshCalls += 1;
          res.writeHead(204, {
            'x-auth-access-expires-at': String(freshExp),
            'set-cookie': [
              `access=${freshAccess}; Path=/; HttpOnly`,
              `refresh=rotated-refresh; Path=/; HttpOnly`,
            ],
          });
          res.end();
          return;
        }
        const body = Buffer.concat(chunks).toString('utf8');
        if (body.includes('"operationName":"viewer"')) viewerCalls += 1;
        if (!cookieHdr.includes(`access=${freshAccess}`)) {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ errors: [{ message: 'Unauthorized' }] }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: {
              viewer: { id: 'acc-401', username: 'RecoveredFrom401', isBlocked: false },
            },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    const transport = new GraphQLPlayerokTransport({
      baseUrl,
      authBaseUrl: baseUrl,
      cookies: 'access=opaque-stale-token; refresh=valid-refresh',
    });

    try {
      const account = await transport.getAccount();
      expect(account.username).toBe('RecoveredFrom401');
      expect(refreshCalls).toBe(1);
      expect(viewerCalls).toBe(2);
    } finally {
      await transport.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
