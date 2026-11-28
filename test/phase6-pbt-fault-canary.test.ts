import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BlacklistService,
  ChatTypes,
  Context,
  EventTypes,
  ExtensionRegistryService,
  ItemDealStatuses,
  LogSinkService,
  PluginManagerService,
  StorageService,
  YamlConfigManager,
} from '@pkh/core';
import {
  BotCheckDetectedError,
  GraphQLHttpClient,
  MockPlayerokTransport,
  OutboundMetricsTracker,
  PlayerokService,
  TokenBucket,
} from '@pkh/adapter';
import { AnalyticsService } from '@pkh/plugin-analytics';
import { AutoDeliveryService } from '@pkh/plugin-automation';
import { RetryQueueService } from '@pkh/plugin-retry-queue';
import { RetryLeaseManager } from '../packages/plugin-retry-queue/src/lease-manager.js';
import { WebDashboardService } from '@pkh/plugin-web';
import { buildDoctorReport } from '../packages/app/src/doctor.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-phase6-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 6: Fault Injection, Fast-Check PBT (SQLite WAL), Canary Matrix & Scrub CLI', () => {
  it('handles APQ miss fallback and DDoS-Guard HTML challenge against FakePlayerOkServer', async () => {
    let sawFullPostFallback = false;
    let mode: 'apq_then_ok' | 'ddos_guard' = 'apq_then_ok';

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        if (mode === 'ddos_guard') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            Server: 'ddos-guard',
          });
          res.end('<html><script>ddg_challenge()</script>Checking your browser</html>');
          return;
        }
        if (req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              errors: [{ message: 'PersistedQueryNotFound', extensions: { code: 'PERSISTED_QUERY_NOT_FOUND' } }],
            }),
          );
          return;
        }
        sawFullPostFallback = true;
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { query?: string };
        expect(parsed.query).toContain('query user');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { viewer: { id: 'acc-fake', username: 'fakeSeller' } } }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as import('node:net').AddressInfo;
    const limiter = new TokenBucket({ capacity: 0, refillPerSecond: 1, maxWaitMs: 1_000 });
    const metrics = new OutboundMetricsTracker(limiter, limiter);
    const client = new GraphQLHttpClient({
      baseUrl: `http://127.0.0.1:${addr.port}`,
      cookieHeader: 'golden_key=test',
      proxyUrl: null,
      timeoutMs: 2_000,
      limiter,
      metrics,
      fullQueries: { user: 'query user { viewer { id username } }' },
    });
    try {
      const data = await client.persistedQuery<{ viewer: { id: string; username: string } }>('user', {});
      expect(sawFullPostFallback).toBe(true);
      expect(data.viewer.username).toBe('fakeSeller');

      mode = 'ddos_guard';
      await expect(client.postQuery('user', 'query user { viewer { id } }', {})).rejects.toBeInstanceOf(
        BotCheckDetectedError,
      );
    } finally {
      await client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('prevents duplicate delivery on duplicate dealPaid & quarantines indeterminate timeouts', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir, backend: 'sqlite' });
    await ctx.use(ExtensionRegistryService);
    const mock = new MockPlayerokTransport();
    const sent: string[] = [];
    let failMode: 'none' | 'timeout' = 'none';
    mock.sendMessage = async (params) => {
      if (failMode === 'timeout') {
        const err = new Error('socket hang up / ETIMEDOUT') as Error & { code?: string };
        err.code = 'ETIMEDOUT';
        throw err;
      }
      sent.push(params.text ?? '');
      return {
        id: `msg-${sent.length}`,
        text: params.text ?? null,
        createdAt: new Date().toISOString(),
        user: { id: 'u-1', username: 'seller' },
      };
    };

    await ctx.use(PlayerokService, { transport: mock, enableMaintenanceLoops: false });
    await ctx.use(BlacklistService);
    await ctx.use(RetryQueueService);
    await ctx.use(AutoDeliveryService);

    ctx.storage.update<Array<Record<string, unknown>>>('auto_deliveries', (rules) => {
      rules.push({
        keyphrases: ['Steam Key'],
        piece: true,
        goods: ['KEY-1', 'KEY-2', 'KEY-3'],
      });
    });

    const dealEvent = {
      type: EventTypes.NEW_DEAL as const,
      timestamp: Date.now(),
      deal: {
        id: 'deal-dup-1',
        status: ItemDealStatuses.PAID,
        item: { id: 'item-1', name: 'Steam Key', price: 100, slug: 'steam-key', rawPrice: 100 },
        user: { id: 'buyer-1', username: 'buyer1' },
      },
      chat: { id: 'chat-1', type: ChatTypes.PM, users: [] },
    };
    await ctx.parallel('playerok/new-deal', dealEvent);
    await ctx.parallel('playerok/new-deal', dealEvent);
    expect(sent).toHaveLength(1);
    expect(ctx.storage.getAutoDeliveries()[0].goods).toHaveLength(2);

    // Indeterminate network timeout with RetryQueue -> key stays reserved & task enqueued
    failMode = 'timeout';
    await ctx.parallel('playerok/new-deal', {
      type: EventTypes.NEW_DEAL as const,
      timestamp: Date.now(),
      deal: {
        id: 'deal-timeout-2',
        status: ItemDealStatuses.PAID,
        item: { id: 'item-1', name: 'Steam Key', price: 100, slug: 'steam-key', rawPrice: 100 },
        user: { id: 'buyer-2', username: 'buyer2' },
      },
      chat: { id: 'chat-2', type: ChatTypes.PM, users: [] },
    });
    const rule = ctx.storage.getAutoDeliveries()[0];
    expect(rule.goods).toHaveLength(1);
    expect(rule.reserved).toHaveLength(1);
    expect(ctx.retryQueue.list()).toHaveLength(1);
    await ctx.fiber.dispose();

    // Without RetryQueue, indeterminate timeout quarantines key immediately
    const qDir = makeTempDir();
    const qCtx = new Context();
    await qCtx.use(StorageService, { baseDir: qDir, backend: 'sqlite' });
    await qCtx.use(ExtensionRegistryService);
    const qMock = new MockPlayerokTransport();
    qMock.sendMessage = async () => {
      const err = new Error('ETIMEDOUT') as Error & { code?: string };
      err.code = 'ETIMEDOUT';
      throw err;
    };
    await qCtx.use(PlayerokService, { transport: qMock, enableMaintenanceLoops: false });
    await qCtx.use(BlacklistService);
    await qCtx.use(AutoDeliveryService);
    qCtx.storage.update<Array<Record<string, unknown>>>('auto_deliveries', (rules) => {
      rules.push({ keyphrases: ['Steam Key'], piece: true, goods: ['KEY-QUAR-1'] });
    });
    await qCtx.parallel('playerok/new-deal', {
      type: EventTypes.NEW_DEAL as const,
      timestamp: Date.now(),
      deal: {
        id: 'deal-quar-3',
        status: ItemDealStatuses.PAID,
        item: { id: 'item-1', name: 'Steam Key', price: 100, slug: 'steam-key', rawPrice: 100 },
        user: { id: 'buyer-3', username: 'buyer3' },
      },
      chat: { id: 'chat-3', type: ChatTypes.PM, users: [] },
    });
    const qRule = qCtx.storage.getAutoDeliveries()[0];
    expect(qRule.goods).toHaveLength(0);
    expect(qRule.quarantined).toHaveLength(1);
    await qCtx.fiber.dispose();
  });

  it('fast-check PBT preserves key uniqueness & conservation on SQLite WAL under interleaved schedules', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(
          fc.record({
            dealSlot: fc.integer({ min: 1, max: 6 }),
            shouldFail: fc.boolean(),
          }),
          { minLength: 4, maxLength: 10 },
        ),
        async (s, ops) => {
          const dir = makeTempDir();
          const ctx = new Context();
          await ctx.use(StorageService, { baseDir: dir, backend: 'sqlite' });
          await ctx.use(ExtensionRegistryService);

          const deliveredKeys: string[] = [];
          const mock = new MockPlayerokTransport();
          let nextFail = false;
          mock.sendMessage = async (params) => {
            if (nextFail) throw new Error('400 transient');
            const text = params.text ?? '';
            deliveredKeys.push(text.trim());
            return {
              id: `m-${deliveredKeys.length}`,
              text,
              createdAt: new Date().toISOString(),
              user: { id: 's', username: 'seller' },
            };
          };

          await ctx.use(PlayerokService, { transport: mock, enableMaintenanceLoops: false });
          await ctx.use(BlacklistService);
          await ctx.use(AutoDeliveryService);

          const initialKeys = ['K-1', 'K-2', 'K-3', 'K-4', 'K-5'];
          ctx.storage.update<Array<Record<string, unknown>>>('auto_deliveries', (rules) => {
            rules.push({ keyphrases: ['GameKey'], piece: true, goods: [...initialKeys] });
          });

          for (const op of ops) {
            s.scheduleFunction(async () => {
              nextFail = op.shouldFail;
              await ctx.parallel('playerok/new-deal', {
                type: EventTypes.NEW_DEAL as const,
                timestamp: Date.now(),
                deal: {
                  id: `pbt-deal-${op.dealSlot}`,
                  status: ItemDealStatuses.PAID,
                  item: { id: 'item-pbt', name: 'GameKey', price: 50, slug: 'gamekey', rawPrice: 50 },
                  user: { id: `u-${op.dealSlot}`, username: `buyer_${op.dealSlot}` },
                },
                chat: { id: `c-${op.dealSlot}`, type: ChatTypes.PM, users: [] },
              });
            })();
          }
          await s.waitAll();

          const rule = ctx.storage.getAutoDeliveries()[0];
          const remaining = rule.goods?.length ?? 0;
          const reserved = rule.reserved?.length ?? 0;
          const quarantined = rule.quarantined?.length ?? 0;
          expect(new Set(deliveredKeys).size).toBe(deliveredKeys.length);
          expect(remaining + reserved + quarantined + deliveredKeys.length).toBe(initialKeys.length);

          await ctx.fiber.dispose();
        },
      ),
      { numRuns: 10 },
    );
  });

  it('fast-check PBT enforces monotonic RetryQueue leaseEpoch and rejects stale renewals', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.constantFrom<'claim' | 'renew_current' | 'renew_stale'>('claim', 'renew_current', 'renew_stale'),
          { minLength: 3, maxLength: 15 },
        ),
        async (actions) => {
          const dir = makeTempDir();
          const ctx = new Context();
          await ctx.use(StorageService, { baseDir: dir, backend: 'sqlite' });
          await ctx.use(PlayerokService, { transport: new MockPlayerokTransport(), enableMaintenanceLoops: false });
          await ctx.use(RetryQueueService);

          await ctx.retryQueue.enqueue({ kind: 'bump_item', payload: { itemId: 'i1' }, initialDelayMs: 0 });
          const taskId = ctx.retryQueue.list()[0].id;
          const leaseMgr = new RetryLeaseManager(ctx.storage, {
            workerId: 'w-pbt',
            leaseMs: 1_000,
            baseDelayMs: 500,
            maxDelayMs: 10_000,
            deadRetentionDays: 7,
            maxTasks: 100,
          });
          let maxEpochSeen = 0;

          for (const act of actions) {
            if (act === 'claim') {
              ctx.storage.update<{ tasks: Array<{ id: string; leaseUntil?: string; status: string }> }>('retry_queue', (st) => {
                const target = st.tasks.find((t) => t.id === taskId);
                if (target) {
                  target.leaseUntil = new Date(Date.now() - 5_000).toISOString();
                  target.status = 'pending';
                }
              });
              await leaseMgr.claimTask(taskId, new Date());
            } else if (act === 'renew_current' && maxEpochSeen > 0) {
              await leaseMgr.renewLease(taskId, maxEpochSeen);
            } else if (act === 'renew_stale' && maxEpochSeen > 0) {
              await expect(leaseMgr.renewLease(taskId, maxEpochSeen - 1)).resolves.toBe(false);
            }
            const t = ctx.storage.get<{ tasks: Array<{ id: string; leaseEpoch?: number }> }>('retry_queue').tasks[0];
            const epoch = t?.leaseEpoch ?? 0;
            expect(epoch).toBeGreaterThanOrEqual(maxEpochSeen);
            maxEpochSeen = Math.max(maxEpochSeen, epoch);
          }

          await ctx.fiber.dispose();
        },
      ),
      { numRuns: 8 },
    );
  });

  it('9-Channel Canary Secret Matrix leaks zero secrets across logs, HTTP, SSE, Prometheus, snapshots, YAML, doctor & scrub CLI', async () => {
    const CANARIES = [
      'CANARY_COOKIES_998877',
      'CANARY_TG_TOKEN_665544',
      'CANARY_WEB_TOKEN_332211',
      'canary_proxy_pass_110099',
    ];

    const dir = makeTempDir();
    const mgr = new YamlConfigManager(dir, 'canary');
    const cfg = mgr.load({ includeEnv: false });
    cfg.playerok.api.cookies = `golden_key=${CANARIES[0]}`;
    cfg.playerok.api.proxy = `https://op:${CANARIES[3]}@127.0.0.1:9999`;
    cfg.telegram.api.token = `123456:${CANARIES[1]}`;
    cfg.web.enabled = true;
    cfg.web.host = '127.0.0.1';
    cfg.web.port = 0;
    cfg.web.token = CANARIES[2];
    cfg.logs.format = 'json';
    mgr.saveProfilePatchDiff(cfg);

    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir, profile: 'canary', backend: 'sqlite' });
    await ctx.use(LogSinkService, { silentConsole: true, format: 'json' });
    await ctx.use(ExtensionRegistryService);
    await ctx.use(PluginManagerService, { pluginsDir: path.join(dir, 'plugins') });
    await ctx.use(PlayerokService, { transport: new MockPlayerokTransport(), enableMaintenanceLoops: false });
    await ctx.use(AnalyticsService);
    await ctx.use(RetryQueueService);
    await ctx.use(WebDashboardService, { enabled: true, host: '127.0.0.1', port: 0, token: CANARIES[2] });
    await ctx.webDashboard.ready;

    ctx.logger('canary').error(`Proxy connection failed https://op:${CANARIES[3]}@127.0.0.1:9999 token=${CANARIES[1]}`);
    await ctx.retryQueue.enqueue({
      kind: 'send_message',
      payload: { chatId: 'c1', text: CANARIES[0] },
      initialDelayMs: 60_000,
    });

    const baseUrl = ctx.webDashboard.url!;
    const authHeader = { Authorization: `Bearer ${CANARIES[2]}` };

    const channelPayloads: Array<{ name: string; content: string }> = [];

    const logFiles = fs.readdirSync(path.join(dir, 'logs')).map((f) => fs.readFileSync(path.join(dir, 'logs', f), 'utf8'));
    channelPayloads.push({ name: 'pino_logs_disk', content: logFiles.join('\n') });
    channelPayloads.push({ name: 'log_sink_buffer', content: ctx.logSink.getRecentLines(100).join('\n') });

    for (const p of ['/', '/logs', '/deals', '/analytics', '/queue', '/admin', '/audit']) {
      const r = await fetch(`${baseUrl}${p}`, { headers: authHeader });
      channelPayloads.push({ name: `ssr_${p}`, content: await r.text() });
    }

    const ac = new AbortController();
    const sse = await fetch(`${baseUrl}/events`, { headers: authHeader, signal: ac.signal });
    const reader = sse.body!.getReader();
    const chunk = await reader.read();
    ac.abort();
    channelPayloads.push({ name: 'sse_events', content: new TextDecoder().decode(chunk.value) });

    channelPayloads.push({ name: 'metrics', content: await (await fetch(`${baseUrl}/metrics`, { headers: authHeader })).text() });
    channelPayloads.push({ name: 'api_queue', content: await (await fetch(`${baseUrl}/api/queue`, { headers: authHeader })).text() });
    channelPayloads.push({ name: 'api_admin_state', content: await (await fetch(`${baseUrl}/api/admin/state`, { headers: authHeader })).text() });

    channelPayloads.push({ name: 'yaml_dump', content: mgr.dumpCompiledYaml() });
    channelPayloads.push({ name: 'config_provenance', content: JSON.stringify(mgr.getConfigProvenance()) });

    channelPayloads.push({ name: 'settings_yaml', content: fs.readFileSync(path.join(dir, 'settings.yaml'), 'utf8') });
    channelPayloads.push({
      name: 'profile_patch',
      content: fs.readFileSync(path.join(dir, 'profiles', 'canary', 'pkh.patch.yaml'), 'utf8'),
    });

    const docReport = await buildDoctorReport(dir, { profile: 'canary' });
    channelPayloads.push({ name: 'doctor_json', content: JSON.stringify(docReport) });

    const rawFixPath = path.join(dir, 'raw-fixture.json');
    fs.writeFileSync(
      rawFixPath,
      JSON.stringify({ cookie: `golden_key=${CANARIES[0]}`, proxy: `https://op:${CANARIES[3]}@proxy.local:8080`, email: 'leak@example.com' }),
      'utf8',
    );
    const cliRes = spawnSync(
      process.execPath,
      ['packages/app/dist/cli.js', 'dev', 'scrub-fixture', rawFixPath],
      { encoding: 'utf8' },
    );
    expect(cliRes.status).toBe(0);
    expect(cliRes.stdout).not.toContain('leak@example.com');
    channelPayloads.push({ name: 'scrub_cli', content: cliRes.stdout });

    for (const { name, content } of channelPayloads) {
      for (const canary of CANARIES) {
        expect(content, `Canary ${canary} leaked into channel ${name}`).not.toContain(canary);
      }
    }

    await ctx.fiber.dispose();
  });
});
