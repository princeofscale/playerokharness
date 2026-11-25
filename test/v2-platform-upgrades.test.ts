import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuditService,
  BackupService,
  BlacklistService,
  ConfigWatcher,
  Context,
  LogSinkService,
  normalizeCookieInput,
  parseSha256Sums,
  PluginManagerService,
  SchedulerService,
  SqliteKeyValueBackend,
  StorageService,
  verifyArtifactChecksum,
  YamlConfigManager,
} from '@pkh/core';
import { MockPlayerokTransport, PlayerokService } from '@pkh/adapter';
import { RetryQueueService } from '@pkh/plugin-retry-queue';
import { WebDashboardService } from '@pkh/plugin-web';
import {
  buildDoctorReport,
  createApplication,
  inspectCookieString,
  SetupConnectionTester,
  WebSetupServer,
} from '@pkh/app';
import { InputStateStore } from '../packages/plugin-telegram/src/fsm.js';
import { TelegramSetupWizardController } from '../packages/plugin-telegram/src/handlers/setup-wizard.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-platform-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Built-in node:sqlite WAL backend & migration', () => {
  it('enables WAL mode, executes atomic transactions with rollback, and migrates JSON stores', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'bot_data', 'test.sqlite');
    const backend = new SqliteKeyValueBackend(dbPath);
    expect(backend.getJournalMode()).toBe('wal');

    backend.runTransaction(() => {
      backend.set('k1', { a: 1 });
      backend.set('k2', { b: 2 });
    });
    expect(backend.get('k1')).toEqual({ a: 1 });

    expect(() =>
      backend.runTransaction(() => {
        backend.set('k1', { a: 999 });
        throw new Error('forced rollback');
      }),
    ).toThrow('forced rollback');
    expect(backend.get('k1')).toEqual({ a: 1 });
    backend.close();

    // End-to-end StorageService JSON -> SQLite migration
    const ctx1 = new Context();
    await ctx1.use(StorageService, { baseDir: dir });
    ctx1.storage.set('auto_deliveries', [
      { keyphrases: ['SQLite Item'], piece: true, goods: ['KEY-SQL-1'] },
    ]);
    ctx1.storage.markDealDelivered('deal-sql-1');
    const report = ctx1.storage.migrateJsonToSqlite(true);
    expect(report.imported).toContain('auto_deliveries');
    expect(report.imported).toContain('idempotency');
    expect(report.errors).toEqual([]);
    await ctx1.fiber.dispose();

    const ctx2 = new Context();
    await ctx2.use(StorageService, { baseDir: dir, backend: 'sqlite' });
    expect(ctx2.storage.getBackendType()).toBe('sqlite');
    expect(ctx2.storage.getAutoDeliveries()[0]?.goods).toEqual(['KEY-SQL-1']);
    expect(ctx2.storage.isDealDelivered('deal-sql-1')).toBe(true);
    ctx2.storage.markDealCompleted('deal-sql-2');
    expect(ctx2.storage.isDealCompleted('deal-sql-2')).toBe(true);
    await ctx2.fiber.dispose();
  });
});

describe('SchedulerService (croner), BackupService, ConfigWatcher, Pino JSON & Checksums', () => {
  it('schedules cron jobs, triggers manually, isolates errors, and cleans up on dispose', async () => {
    const ctx = new Context();
    await ctx.use(SchedulerService);

    let runs = 0;
    ctx.scheduler.schedule(ctx, {
      id: 'demo-job',
      pattern: '0 0 1 1 *',
      description: 'Annual job',
      task: () => {
        runs += 1;
      },
    });
    ctx.scheduler.schedule(ctx, {
      id: 'failing-job',
      pattern: '0 0 1 1 *',
      task: () => {
        throw new Error('boom');
      },
    });

    const scheduler = ctx.scheduler;
    expect(scheduler.listJobs()).toHaveLength(2);
    expect(await scheduler.triggerNow('demo-job')).toBe(true);
    expect(runs).toBe(1);
    expect(await scheduler.triggerNow('failing-job')).toBe(false);
    expect(scheduler.listJobs().find((j) => j.id === 'failing-job')?.lastError).toBe('boom');

    await ctx.fiber.dispose();
    expect(scheduler.listJobs()).toHaveLength(0);
  });

  it('creates and restores SHA-256 verified backups excluding credentials by default and rejects tampering', async () => {
    const srcDir = makeTempDir();
    const dstDir = makeTempDir();
    const mgr = new YamlConfigManager(srcDir);
    const cfg = mgr.load({ includeEnv: false });
    cfg.logs.max_file_size = 256;
    cfg.telegram.api.token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
    mgr.save(cfg);

    const created = BackupService.createBackup({ dataDir: srcDir });
    expect(fs.existsSync(created.archivePath)).toBe(true);
    expect(created.includesCredentials).toBe(false);

    const restored = BackupService.restoreBackup({ archivePath: created.archivePath, dataDir: dstDir });
    expect(restored.restoredFiles).toContain('settings.yaml');
    expect(fs.existsSync(path.join(dstDir, '.credentials.yaml'))).toBe(false);
    expect(new YamlConfigManager(dstDir).load({ includeEnv: false }).logs.max_file_size).toBe(256);

    // Tamper with archive checksum -> must reject before writing
    const raw = JSON.parse(zlib.gunzipSync(fs.readFileSync(created.archivePath)).toString('utf8')) as {
      files: Array<{ sha256: string }>;
    };
    raw.files[0].sha256 = '0'.repeat(64);
    const badPath = path.join(srcDir, 'tampered.pkhbackup.gz');
    fs.writeFileSync(badPath, zlib.gzipSync(Buffer.from(JSON.stringify(raw), 'utf8')));
    expect(() => BackupService.restoreBackup({ archivePath: badPath, dataDir: dstDir })).toThrow(
      /контрольная сумма/i,
    );
  });

  it('validates config, computes redacted profile diffs, reloads via ConfigWatcher, logs pino JSON, and verifies checksums', async () => {
    const dir = makeTempDir();
    const mgr = new YamlConfigManager(dir);
    const base = mgr.load({ includeEnv: false });
    base.logs.format = 'json';
    mgr.save(base);
    mgr.profiles.savePatch('prod', {
      web: { enabled: true, port: 9090 },
      logs: { max_file_size: 1024 },
    });

    const prodMgr = new YamlConfigManager(dir, 'prod');
    expect(prodMgr.validate().ok).toBe(true);
    const diffs = prodMgr.diffProfile('prod');
    expect(diffs.some((d) => d.path === 'web.port' && d.profile === 9090)).toBe(true);

    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir, profile: 'prod' });
    await ctx.use(LogSinkService, { silentConsole: true, format: 'json' });

    let reloadedEvents = 0;
    ctx.on('config/reloaded', () => {
      reloadedEvents += 1;
    });
    const watcher = new ConfigWatcher(ctx, ctx.storage);
    await watcher.triggerReload('settings.yaml');
    expect(reloadedEvents).toBe(1);

    ctx.logger('test').info('secret token=123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi');
    const jsonLine = JSON.parse(ctx.logSink.getLastJsonLine()) as { scope: string; msg: string };
    expect(jsonLine.scope).toBe('test');
    expect(jsonLine.msg).toContain('[REDACTED');
    expect(jsonLine.msg).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZ');

    const payload = Buffer.from('release-binary-bytes');
    const goodHash = verifyArtifactChecksum(payload, '0'.repeat(64));
    expect(goodHash.ok).toBe(false);
    expect(verifyArtifactChecksum(payload, goodHash.actual).ok).toBe(true);
    const parsedSums = parseSha256Sums(`${goodHash.actual}  playerokharness-v1.0.0.tar.gz\n`);
    expect(parsedSums.get('playerokharness-v1.0.0.tar.gz')).toBe(goodHash.actual);

    await ctx.fiber.dispose();
  });
});

describe('Web Admin Panel (/admin, /api/admin/*, CSRF, CSP) & Telegram /wizard', () => {
  it('serves /admin with CSP nonce + Trusted Types + dialog/popover and enforces CSRF on mutations', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(BlacklistService);
    await ctx.use(AuditService);
    await ctx.use(PluginManagerService, { pluginsDir: path.join(dir, 'plugins') });
    await ctx.use(PlayerokService, { transport: new MockPlayerokTransport() });
    await ctx.use(RetryQueueService, { enableTimer: false });
    await ctx.use(WebDashboardService, { enabled: true, host: '127.0.0.1', port: 0, token: 'adm-tok' });
    await ctx.webDashboard.ready;

    const baseUrl = ctx.webDashboard.url!;

    // Read-only route still rejects POST with 405
    const postRoot = await fetch(`${baseUrl}/?token=adm-tok`, { method: 'POST' });
    expect(postRoot.status).toBe(405);

    // /admin returns modern HTML with CSP nonce + Trusted Types + <dialog> + popover="manual"
    const adminResp = await fetch(`${baseUrl}/admin?token=adm-tok`);
    expect(adminResp.status).toBe(200);
    const csp = adminResp.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("require-trusted-types-for 'script'");
    expect(csp).toContain('nonce-');
    const adminHtml = await adminResp.text();
    expect(adminHtml).toContain('<dialog id="confirm-dialog"');
    expect(adminHtml).toContain("setAttribute('popover', 'manual')");

    // POST /api/admin/* without CSRF is rejected with 403
    const noCsrf = await fetch(`${baseUrl}/api/admin/blacklist/add?token=adm-tok`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'Scammer1' }),
    });
    expect(noCsrf.status).toBe(403);

    // Valid CSRF mutations succeed and persist
    const csrf = ctx.webDashboard.csrfToken;
    const addBl = await fetch(`${baseUrl}/api/admin/blacklist/add?token=adm-tok`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrf },
      body: JSON.stringify({ username: 'Scammer1', reason: 'chargeback' }),
    });
    expect(addBl.status).toBe(200);
    expect(ctx.blacklist.isBlacklisted('Scammer1')).toBe(true);

    const toggleSetting = await fetch(`${baseUrl}/api/admin/settings/toggle?token=adm-tok`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrf },
      body: JSON.stringify({ key: 'auto_bump' }),
    });
    expect(toggleSetting.status).toBe(200);
    expect(ctx.storage.getConfig().playerok.auto_bump_items.enabled).toBe(true);

    const addRule = await fetch(`${baseUrl}/api/admin/delivery-rules/add?token=adm-tok`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrf },
      body: JSON.stringify({ keyphrase: 'Steam VIP', piece: true, goods: 'K1\nK2' }),
    });
    expect(addRule.status).toBe(200);
    expect(ctx.storage.getAutoDeliveries()[0]?.goods).toEqual(['K1', 'K2']);

    // /assets/motion.js serves local motion.dev bundle
    const motionResp = await fetch(`${baseUrl}/assets/motion.js`);
    expect(motionResp.status).toBe(200);
    expect(motionResp.headers.get('content-type')).toContain('javascript');
    expect((await motionResp.text()).length).toBeGreaterThan(5000);

    // telegram_enabled toggle works cleanly from Web Admin Panel
    expect(ctx.storage.getConfig().telegram.enabled).toBe(true);
    const toggleTg = await fetch(`${baseUrl}/api/admin/settings/toggle?token=adm-tok`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrf },
      body: JSON.stringify({ key: 'telegram_enabled' }),
    });
    expect(toggleTg.status).toBe(200);
    expect(ctx.storage.getConfig().telegram.enabled).toBe(false);

    await ctx.fiber.dispose();
  });

  it('supports Web Setup Studio with motion.dev, cookie tester endpoints, and optional Telegram mode', async () => {
    const dir = makeTempDir();

    // Unit-level cookie inspector, Cookie-Editor formats & cURL extraction
    const headerNorm = normalizeCookieInput('Cookie: token=abc123; empty_flag=; cf_clearance=xyz; __ddg1_=def');
    expect(headerNorm.format).toBe('header-string');
    expect(headerNorm.pairs.token).toBe('abc123');
    expect(headerNorm.pairs.cf_clearance).toBe('xyz');

    const jsonNorm = normalizeCookieInput(
      JSON.stringify([
        { name: 'token', value: 'tok_json_1', httpOnly: true },
        { name: 'cf_clearance', value: 'cf_json_1' },
      ]),
    );
    expect(jsonNorm.format).toBe('cookie-editor-json');
    expect(jsonNorm.cookies).toBe('token=tok_json_1; cf_clearance=cf_json_1');

    const curlNorm = normalizeCookieInput(
      `curl 'https://playerok.com/graphql' -H 'user-agent: Mozilla/5.0 TestChrome' -b 'token=curl_tok; __ddg5_=curl_ddg'`,
    );
    expect(curlNorm.format).toBe('curl');
    expect(curlNorm.cookies).toBe('token=curl_tok; __ddg5_=curl_ddg');
    expect(curlNorm.userAgent).toBe('Mozilla/5.0 TestChrome');

    const summary = inspectCookieString('token=abc123; cf_clearance=xyz; __ddg1_=def; theme=dark');
    expect(summary.hasToken).toBe(true);
    expect(summary.hasCfClearance).toBe(true);
    expect(summary.hasDdg).toBe(true);
    expect(summary.totalKeys).toBe(4);

    const invalidCookiesProbe = await SetupConnectionTester.testPlayerokCookies({ cookies: 'broken' });
    expect(invalidCookiesProbe.ok).toBe(false);
    expect(invalidCookiesProbe.status).toBe('invalid');

    const invalidTgProbe = await SetupConnectionTester.testTelegramToken({ token: 'not-a-token' });
    expect(invalidTgProbe.ok).toBe(false);
    expect(invalidTgProbe.message.length).toBeGreaterThan(0);

    // Web Setup Studio server
    const server = new WebSetupServer({ dataDir: dir, port: 0 });
    const baseUrl = await server.start();
    try {
      const pageResp = await fetch(baseUrl);
      expect(pageResp.status).toBe(200);
      const html = await pageResp.text();
      expect(html).toContain('/assets/motion.js');
      expect(html).toContain('name="controlMode" value="web"');
      expect(html).toContain('id="test-cookies-btn"');
      expect(html).toContain('/api/test-telegram');
      expect(html).toContain('<details');

      const motionResp = await fetch(`${baseUrl}/assets/motion.js`);
      expect(motionResp.status).toBe(200);
      expect((await motionResp.text()).length).toBeGreaterThan(5000);

      // CSRF protection on live test endpoints
      const noCsrfCookies = await fetch(`${baseUrl}/api/test-cookies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cookies: 'token=123' }),
      });
      expect(noCsrfCookies.status).toBe(403);

      const csrfMatch = html.match(/const CSRF = "([^"]+)"/);
      expect(csrfMatch).not.toBeNull();
      const csrf = csrfMatch![1];

      const testCookiesResp = await fetch(`${baseUrl}/api/test-cookies`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ csrfToken: csrf, cookies: 'broken' }),
      });
      expect(testCookiesResp.status).toBe(200);
      const testCookiesJson = (await testCookiesResp.json()) as { ok: boolean; status: string };
      expect(testCookiesJson.ok).toBe(false);
      expect(testCookiesJson.status).toBe('invalid');

      const testTgResp = await fetch(`${baseUrl}/api/test-telegram`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ csrfToken: csrf, token: 'bad' }),
      });
      expect(testTgResp.status).toBe(200);
      const testTgJson = (await testTgResp.json()) as { ok: boolean; message: string };
      expect(testTgJson.ok).toBe(false);
      expect(testTgJson.message.length).toBeGreaterThan(0);

      // Save Web-only control mode (Telegram disabled) + SQLite + Cookie-Editor JSON auto-normalization
      const saveResp = await fetch(`${baseUrl}/api/save`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          csrfToken: csrf,
          input: {
            profile: 'default',
            preset: 'balanced',
            controlMode: 'web',
            playerokCookies: JSON.stringify([
              { name: 'token', value: 'sample_token_value' },
              { name: 'cf_clearance', value: 'sample_cf' },
            ]),
            storageBackend: 'sqlite',
            webPort: 0,
          },
        }),
      });
      expect(saveResp.status).toBe(200);
    } finally {
      await server.stop();
    }

    // Verify saved config disables Telegram, enables Web Admin Panel, and normalized cookies to Header String
    const mgr = new YamlConfigManager(dir);
    const saved = mgr.load({ includeEnv: false });
    expect(saved.telegram.enabled).toBe(false);
    expect(saved.web.enabled).toBe(true);
    expect(saved.storage.backend).toBe('sqlite');
    expect(saved.playerok.api.cookies).toBe('token=sample_token_value; cf_clearance=sample_cf');

    // Doctor reports Telegram checks as ok when disabled
    const report = await buildDoctorReport(dir);
    const tgTokenCheck = report.checks.find((c) => c.id === 'telegram-token');
    const tgOwnersCheck = report.checks.find((c) => c.id === 'telegram-owners');
    expect(tgTokenCheck?.ok).toBe(true);
    expect(tgTokenCheck?.detail).toContain('отключён');
    expect(tgOwnersCheck?.ok).toBe(true);

    // Application boots in Web-only mode without Telegram service
    const app = await createApplication({
      dataDir: dir,
      dryRun: true,
      silentConsole: true,
    });
    expect(app.ctx.get('telegram', false)).toBeUndefined();
    expect(app.ctx.get('webDashboard', false)).toBeDefined();
    await app.stop();
  });

  it('handles Telegram /wizard preset & web toggle actions cleanly', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(PlayerokService, { transport: new MockPlayerokTransport() });

    const shown: string[] = [];
    const answers: string[] = [];
    const wizard = new TelegramSetupWizardController({
      ctx,
      fsm: new InputStateStore(),
      getPlayerok: () => ctx.playerok,
      showView: async (_gctx, view) => {
        shown.push(view.text);
      },
    });
    const fakeGctx = {
      answerCallbackQuery: async (opts?: { text?: string }) => {
        if (opts?.text) answers.push(opts.text);
      },
      reply: async () => {},
    } as unknown as Parameters<TelegramSetupWizardController['handle']>[0];

    expect(await wizard.handle(fakeGctx, 1, 'preset', 'full-shop')).toBe(true);
    expect(ctx.storage.getConfig().playerok.auto_bump_items.enabled).toBe(true);
    expect(ctx.storage.getConfig().web.enabled).toBe(true);
    expect(await wizard.handle(fakeGctx, 1, 'toggle_web', '')).toBe(true);
    expect(ctx.storage.getConfig().web.enabled).toBe(false);
    expect(await wizard.handle(fakeGctx, 1, 'test', '')).toBe(true);
    expect(answers.some((a) => a.includes('Подключено'))).toBe(true);
    expect(shown.length).toBeGreaterThanOrEqual(3);

    await ctx.fiber.dispose();
  });
});
