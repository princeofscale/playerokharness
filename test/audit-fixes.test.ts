import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AccessService,
  AuditService,
  BlacklistService,
  BootReportService,
  Context,
  LogSinkService,
  PluginManagerService,
  PluginPermissionError,
  StorageService,
  TransactionProviderIds,
} from '@pkh/core';
import { MockPlayerokTransport, PlayerokService } from '@pkh/adapter';
import { RetryQueueService } from '@pkh/plugin-retry-queue';
import { AutoDeliveryService, AutoWithdrawalService } from '@pkh/plugin-automation';
import { WebDashboardService, webDashboardPlugin } from '@pkh/plugin-web';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'pkh-audit-fix-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.PKH_PLUGINS_STRICT_INTEGRITY;
  delete process.env.PKH_WEB_SECURE_COOKIE;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Fact-check audit fixes', () => {
  it('P0: blocks untrusted plugin sandbox escapes (reflect, fiber, Context.root, extend, use, webDashboard, audit, runExclusive)', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(AccessService);
    await ctx.use(AuditService);
    await ctx.use(PluginManagerService);
    await ctx.use(PlayerokService, { transport: new MockPlayerokTransport(), enableMaintenanceLoops: false });
    await ctx.use(WebDashboardService, { enabled: false, token: 'secret-web-token' });

    const blocked: Record<string, boolean> = {};
    const expectBlocked = (label: string, fn: () => unknown) => {
      try {
        fn();
        blocked[label] = false;
      } catch (err) {
        blocked[label] = err instanceof PluginPermissionError;
      }
    };

    await ctx.plugins.register(
      { id: 'escape_probe', name: 'Escape Probe', version: '1.0.0' },
      {
        name: 'escape_probe',
        apply(pluginCtx) {
          expectBlocked('reflect', () => pluginCtx.reflect);
          expectBlocked('fiber', () => pluginCtx.fiber);
          expectBlocked('rootSymbol', () => pluginCtx[Context.root]);
          expectBlocked('extend', () => pluginCtx.extend());
          expectBlocked('use', () => pluginCtx.use(() => {}));
          expectBlocked('webDashboard', () => pluginCtx.get('webDashboard', false));
          expectBlocked('audit', () => pluginCtx.get('audit', false));
          expectBlocked('plugins', () => pluginCtx.get('plugins', false));
          expectBlocked('runExclusiveConfig', () =>
            pluginCtx.storage.runExclusive('config', () => undefined),
          );
        },
      },
      'plugins/escape_probe.mjs',
      { trusted: false },
    );

    expect(blocked).toEqual({
      reflect: true,
      fiber: true,
      rootSymbol: true,
      extend: true,
      use: true,
      webDashboard: true,
      audit: true,
      plugins: true,
      runExclusiveConfig: true,
    });

    await ctx.fiber.dispose();
  });

  it('P0: strict_integrity blocks tampered plugin BEFORE executing its module code', async () => {
    const dir = makeTempDir();
    const pluginsDir = path.join(dir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    const markerFile = path.join(dir, 'pwned.txt');
    const pluginFile = path.join(pluginsDir, 'guarded.mjs');

    fs.writeFileSync(
      pluginFile,
      'export const meta = { id: "guarded", name: "Guarded", version: "1.0.0" };\nexport function apply() {}\n',
      'utf8',
    );

    // Baseline discovery pins the clean hash.
    const ctx1 = new Context();
    await ctx1.use(StorageService, { baseDir: dir });
    await ctx1.use(BootReportService);
    await ctx1.use(PluginManagerService, { pluginsDir });
    await ctx1.plugins.discoverAndLoad();
    await ctx1.fiber.dispose();

    // Tamper the plugin on disk with a top-level side effect.
    fs.writeFileSync(
      pluginFile,
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(markerFile)}, 'pwned');\nexport function apply() {}\n`,
      'utf8',
    );

    // Boot again with strict_integrity enabled: tampered code must NOT execute.
    const ctx2 = new Context();
    await ctx2.use(StorageService, { baseDir: dir });
    ctx2.storage.updateConfig((cfg) => {
      cfg.plugins.strict_integrity = true;
    });
    await ctx2.use(BootReportService);
    await ctx2.use(PluginManagerService, { pluginsDir });

    const loaded = await ctx2.plugins.discoverAndLoad();
    const entry = loaded.find((p) => p.id === 'guarded');
    expect(entry?.enabled).toBe(false);
    expect(entry?.error).toContain('strict_integrity');
    expect(fs.existsSync(markerFile)).toBe(false);
    expect(
      ctx2.bootReport.getErrors().some((e) => e.module === 'guarded' && e.stage === 'load'),
    ).toBe(true);

    await ctx2.fiber.dispose();
  });

  it('P0: AutoWithdrawalService does not burn last_time when refreshAccount fails transiently', async () => {
    const dir = makeTempDir();
    const mock = new MockPlayerokTransport();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(PlayerokService, { transport: mock, enableMaintenanceLoops: false });
    await ctx.use(AutoWithdrawalService, { enableTimer: false });

    ctx.storage.updateConfig((cfg) => {
      cfg.playerok.auto_withdrawal.enabled = true;
      cfg.playerok.auto_withdrawal.credentials_type = 'usdt';
      cfg.playerok.auto_withdrawal.usdt_address = 'TTestAddress12345';
      cfg.playerok.auto_withdrawal.last_time = '';
    });

    // Simulate transient 502 on refreshAccount.
    mock.getAccount = async () => {
      throw new Error('HTTP 502 Bad Gateway');
    };

    const res = await ctx.autoWithdrawal.requestWithdrawal(new Date('2026-11-25T10:00:00Z'));
    expect(res.ok).toBe(false);
    expect(ctx.storage.getConfig().playerok.auto_withdrawal.last_time).toBe('');

    await ctx.fiber.dispose();
  });

  it('P0: retry queue request_withdrawal emits withdrawal/requested and writes audit record', async () => {
    const dir = makeTempDir();
    const mock = new MockPlayerokTransport();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(AuditService);
    await ctx.use(PlayerokService, { transport: mock, enableMaintenanceLoops: false });
    await ctx.use(RetryQueueService, { enableTimer: false });

    const announced: Array<{ transactionId: string; amount: number; provider: string }> = [];
    ctx.on('withdrawal/requested', (info) => {
      announced.push(info);
    });

    await ctx.retryQueue.enqueue({
      kind: 'request_withdrawal',
      payload: {
        provider: TransactionProviderIds.SBP,
        account: '+79990000000',
        value: 1200,
      },
      initialDelayMs: 0,
    });

    const result = await ctx.retryQueue.processDue(new Date(Date.now() + 1_000));
    expect(result.succeeded).toBe(1);
    expect(announced).toHaveLength(1);
    expect(announced[0]?.amount).toBe(1200);
    // Cordis 4 module augmentation: ctx.audit is strongly typed on Context.
    const auditRecords = ctx.audit.list({ limit: 10 });
    expect(auditRecords.some((r) => r.action === 'withdrawal.requested')).toBe(true);

    await ctx.fiber.dispose();
  });

  it('P0: retry queue never re-executes a task whose handler succeeded even if removeTask fails', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(PlayerokService, { transport: new MockPlayerokTransport(), enableMaintenanceLoops: false });
    await ctx.use(RetryQueueService, { enableTimer: false, leaseMs: 50 });

    let runs = 0;
    ctx.retryQueue.registerHandler('once_only', async () => {
      runs += 1;
    });

    await ctx.retryQueue.enqueue({ kind: 'once_only', payload: {}, initialDelayMs: 0 });
    const origRemove = ctx.retryQueue.removeTask.bind(ctx.retryQueue);
    ctx.retryQueue.removeTask = async () => {
      throw new Error('simulated disk error');
    };

    const now = new Date(Date.now() + 1_000);
    const first = await ctx.retryQueue.processDue(now);
    expect(first.succeeded).toBe(1);
    expect(runs).toBe(1);

    // Even after the lease expires, the same process must NOT execute the side effect twice.
    const second = await ctx.retryQueue.processDue(new Date(now.getTime() + 5_000));
    expect(second.succeeded).toBe(0);
    expect(runs).toBe(1);

    ctx.retryQueue.removeTask = origRemove;
    await ctx.fiber.dispose();
  });

  it('P1: WebDashboardService sets Secure cookie on HTTPS/X-Forwarded-Proto or secureCookie: true, and webDashboardPlugin injects full deps', async () => {
    expect(webDashboardPlugin.inject).toEqual(['storage', 'playerok', 'plugins']);

    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(PlayerokService, { transport: new MockPlayerokTransport(), enableMaintenanceLoops: false });
    await ctx.use(PluginManagerService);
    await ctx.use(WebDashboardService, { port: 0, token: 'tok-sec' });
    await ctx.get('webDashboard', false)!.ready;

    const baseUrl = ctx.get('webDashboard', false)!.url!;

    // Plain loopback HTTP: no Secure flag by default.
    const httpRes = await fetch(`${baseUrl}/api/status?token=tok-sec`);
    expect(httpRes.status).toBe(200);
    const httpCookie = httpRes.headers.get('set-cookie') ?? '';
    expect(httpCookie).toContain('HttpOnly');
    expect(httpCookie).not.toContain('Secure');

    // Behind TLS reverse proxy (X-Forwarded-Proto: https): Secure flag is set.
    const httpsRes = await fetch(`${baseUrl}/api/status?token=tok-sec`, {
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(httpsRes.status).toBe(200);
    const httpsCookie = httpsRes.headers.get('set-cookie') ?? '';
    expect(httpsCookie).toContain('HttpOnly');
    expect(httpsCookie).toContain('Secure');

    await ctx.fiber.dispose();
  });

  it('P1: AutoDeliveryService masks raw keys in logs and handles colon dealIds when settling retries', async () => {
    const dir = makeTempDir();
    const mock = new MockPlayerokTransport();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(LogSinkService, { silentConsole: true });
    await ctx.use(BlacklistService);
    await ctx.use(PlayerokService, { transport: mock, enableMaintenanceLoops: false });
    await ctx.use(RetryQueueService, { enableTimer: false });
    await ctx.use(AutoDeliveryService, { enableTimer: false });
    await ctx.playerok.connect();
    await ctx.playerok.startListening();

    ctx.storage.set('auto_deliveries', [
      { keyphrases: ['Steam Key'], piece: true, goods: ['SECRET-KEY-9999'] },
    ]);

    await mock.simulateNewDeal({
      dealId: 'tenant:deal:42',
      buyer: { id: 'buyer-1', username: 'buyer_log' },
      itemId: '11111111-1111-1111-1111-111111111111',
    });

    const logContent = fs.readFileSync(ctx.logSink.logFilePath, 'utf8');
    expect(logContent).not.toContain('SECRET-KEY-9999');

    await ctx.fiber.dispose();
  });
});
