import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AccessService,
  BlacklistService,
  ChatTypes,
  Context,
  EventTypes,
  ExtensionRegistryService,
  ItemDealStatuses,
  LogSinkService,
  PluginManagerService,
  StorageService,
} from '@pkh/core';
import { MockPlayerokTransport, PlayerokService } from '@pkh/adapter';
import { AnalyticsService } from '@pkh/plugin-analytics';
import { OrdersCachePlugin } from '@pkh/plugin-automation';
import { RetryQueueService } from '@pkh/plugin-retry-queue';
import { TelegramService } from '@pkh/plugin-telegram';
import { renderPrometheusMetrics, WebDashboardService } from '@pkh/plugin-web';
import { buildDoctorReport } from '../packages/app/src/doctor.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-phase5-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 5: Web Live SSE, Zero-Policy Trusted Types, Analytics, DLQ & Doctor', () => {
  it('serves Zero-Policy Trusted Types CSP, resync-required SSE, redacted DLQ, analytics & Prometheus telemetry', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir, backend: 'sqlite' });
    await ctx.use(LogSinkService, { silentConsole: true });
    await ctx.use(ExtensionRegistryService);
    await ctx.use(PluginManagerService, { pluginsDir: path.join(dir, 'plugins') });
    await ctx.use(PlayerokService, { transport: new MockPlayerokTransport(), enableMaintenanceLoops: false });
    await ctx.use(AnalyticsService);
    await ctx.use(RetryQueueService);

    ctx.storage.update<Array<Record<string, unknown>>>('auto_deliveries', (list) => {
      list.push({
        keyphrases: ['Steam Key'],
        piece: true,
        goods: ['SECRET-KEY-AAA', 'SECRET-KEY-BBB'],
      });
    });

    await ctx.analytics.recordNewDeal({
      id: 'd-live-1',
      status: ItemDealStatuses.CONFIRMED,
      item: { id: 'i-1', name: 'Steam Key', price: 500, slug: 'steam-key', rawPrice: 500 },
      user: { id: 'u-alice', username: 'alice' },
      createdAt: new Date().toISOString(),
    });

    await ctx.retryQueue.enqueue({
      kind: 'publish_item',
      payload: { itemName: 'SecretLot', secretToken: 'SHOULD_NOT_APPEAR_IN_QUEUE_HTML' },
      initialDelayMs: 60_000,
    });
    const t = ctx.retryQueue.list()[0];
    await ctx.retryQueue.pauseTask(t.id);

    ctx.logger('auto-delivery').info('Выдан тестовый ключ');
    ctx.logger('pokshield').warn('Warmup jitter applied');

    await ctx.use(WebDashboardService, {
      enabled: true,
      host: '127.0.0.1',
      port: 0,
      token: '',
    });
    await ctx.webDashboard.ready;
    const baseUrl = ctx.webDashboard.url;
    if (!baseUrl) throw new Error('webDashboard url missing');

    // 1. Check Zero-Policy Trusted Types CSP + live SSE scripts on interactive pages
    for (const p of ['/', '/logs', '/analytics', '/queue', '/admin']) {
      const resp = await fetch(`${baseUrl}${p}`);
      expect(resp.status).toBe(200);
      const csp = resp.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("require-trusted-types-for 'script'");
      expect(csp).toContain("trusted-types 'none'");
    }

    // 2. Check /logs archive filtering & <template id="tpl-log-row">
    const logsHtml = await (await fetch(`${baseUrl}/logs?module=pokshield`)).text();
    expect(logsHtml).toContain('Warmup jitter applied');
    expect(logsHtml).not.toContain('Выдан тестовый ключ');
    expect(logsHtml).toContain('id="tpl-log-row"');
    expect(logsHtml).toContain('navigator.locks');

    // 3. Check /analytics rendered Russian financial ledger + period chart + stock forecasts + popover
    const analyticsHtml = await (await fetch(`${baseUrl}/analytics?period=30d`)).text();
    expect(analyticsHtml).toContain('Подтверждённая выручка');
    expect(analyticsHtml).toContain('График доходов за период');
    expect(analyticsHtml).toContain('Выручка за 30 дн.');
    expect(analyticsHtml).toContain('class="read-sparkline"');
    expect(analyticsHtml).toContain('popovertarget="forecast-pop-0"');
    expect(analyticsHtml).not.toContain('Realized Gross');
    expect(analyticsHtml).not.toContain('Pending Gross');
    expect(analyticsHtml).not.toContain('Safety Stock');

    // 4. Check /queue redacted payload + no raw secret leak
    const queueHtml = await (await fetch(`${baseUrl}/queue`)).text();
    expect(queueHtml).toContain('[REDACTED:len=');
    expect(queueHtml).not.toContain('SHOULD_NOT_APPEAR_IN_QUEUE_HTML');

    // 5. Check /metrics includes antibot, wsState, drift, WAL frames & reconciliation drift
    const metricsText = await (await fetch(`${baseUrl}/metrics`)).text();
    expect(metricsText).toContain('pkh_antibot_cookie_age_seconds');
    expect(metricsText).toContain('pkh_ws_connection_state');
    expect(metricsText).toContain('pkh_graphql_drift_events_total');
    expect(metricsText).toContain('pkh_sqlite_wal_frames');
    expect(metricsText).toContain('pkh_analytics_reconciliation_drift_total');

    // Also sanity-check pure renderer with minimal MetricsView
    const minimalProm = renderPrometheusMetrics({
      version: '1.0.0',
      uptimeSeconds: 1,
      residentMemoryBytes: 100,
      heapUsedBytes: 50,
      eventLoopLagSeconds: 0.001,
      retryQueue: null,
      cachedOrders: 0,
      dealsRevenueRub: 0,
      pluginsEnabled: 0,
      sseClients: 0,
      accessTokens: 0,
    });
    expect(minimalProm).not.toContain('pkh_antibot_cookie_age_seconds');

    // 6. Check SSE resync-required on epoch mismatch
    const ac = new AbortController();
    const sseResp = await fetch(`${baseUrl}/events`, {
      headers: { 'last-event-id': 'deadbeef:12' },
      signal: ac.signal,
    });
    const reader = sseResp.body!.getReader();
    const firstChunk = await reader.read();
    const decoded = new TextDecoder().decode(firstChunk.value);
    const secondChunk = decoded.includes('resync-required') ? decoded : decoded + new TextDecoder().decode((await reader.read()).value);
    ac.abort();
    expect(secondChunk).toContain('event: resync-required');

    await ctx.fiber.dispose();
  });

  it('reports Node, SQLite WAL, pokshield, and web-security checks in buildDoctorReport', async () => {
    const dir = makeTempDir();
    const report = await buildDoctorReport(dir);
    expect(report.checks.some((c) => c.id === 'node' && c.ok)).toBe(true);
    expect(report.checks.some((c) => c.id === 'sqlite-wal')).toBe(true);
    expect(report.checks.some((c) => c.id === 'pokshield')).toBe(true);
    expect(report.checks.some((c) => c.id === 'web-security' && c.ok)).toBe(true);

    // Public bind without token must fail web-security check
    const mgrDir = makeTempDir();
    fs.writeFileSync(
      path.join(mgrDir, 'settings.yaml'),
      'web:\n  enabled: true\n  host: 0.0.0.0\n  port: 8787\n',
      'utf8',
    );
    const unsafeReport = await buildDoctorReport(mgrDir);
    const secCheck = unsafeReport.checks.find((c) => c.id === 'web-security');
    expect(secCheck?.ok).toBe(false);
  });

  it('marks deals with hasProblem as PROBLEM instead of PAID and supports web watermark/message editing', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir, backend: 'sqlite' });
    await ctx.use(ExtensionRegistryService);
    await ctx.use(PluginManagerService, { pluginsDir: path.join(dir, 'plugins') });

    const mock = new MockPlayerokTransport();
    const targetDealId = '1f1eb314-596e-6d80-044f-e30f73ce7fa5';
    mock.getDeals = async () => ({
      items: [
        {
          id: targetDealId,
          status: ItemDealStatuses.PAID,
          hasProblem: true,
          item: { id: 'i-kimi', name: 'Доступ к Kimi', price: 90, slug: 'kimi', rawPrice: 90 },
          user: { id: 'u-harb', username: 'Harbuzilia' },
          createdAt: '2026-11-28T13:40:34.011Z',
        },
      ],
      pageInfo: { hasNextPage: false, endCursor: null, startCursor: null },
      totalCount: 1,
    });

    await ctx.use(PlayerokService, { transport: mock, enableMaintenanceLoops: false });
    await ctx.playerok.connect();
    await ctx.use(OrdersCachePlugin);
    await ctx.use(WebDashboardService, { enabled: true, host: '127.0.0.1', port: 0, token: '' });
    await ctx.webDashboard.ready;

    // 1. Live DEAL_HAS_PROBLEM sets status = PROBLEM even if upstream status is PAID
    await ctx.parallel('playerok/new-deal', {
      type: EventTypes.NEW_DEAL,
      timestamp: Date.now(),
      deal: {
        id: 'deal-live-prob',
        status: ItemDealStatuses.PAID,
        hasProblem: false,
        item: { id: 'i-1', name: 'Kimi Pro', price: 90, slug: 'kimi', rawPrice: 90 },
        user: { id: 'u-1', username: 'buyer' },
      },
      chat: { id: 'c-1', type: ChatTypes.PM, users: [] },
    });
    expect(ctx.storage.getCachedOrders()['deal-live-prob']?.status).toBe('PAID');

    await ctx.parallel('playerok/deal-has-problem', {
      type: EventTypes.DEAL_HAS_PROBLEM,
      timestamp: Date.now(),
      deal: {
        id: 'deal-live-prob',
        status: ItemDealStatuses.PAID,
        hasProblem: true,
        item: { id: 'i-1', name: 'Kimi Pro', price: 90, slug: 'kimi', rawPrice: 90 },
        user: { id: 'u-1', username: 'buyer' },
      },
      chat: { id: 'c-1', type: ChatTypes.PM, users: [] },
    });
    expect(ctx.storage.getCachedOrders()['deal-live-prob']?.status).toBe('PROBLEM');
    expect(ctx.storage.getCachedOrders()['deal-live-prob']?.hasProblem).toBe(true);

    // 2. Existing stale PAID entry is healed on bot/ready syncOpenOrders() -> PROBLEM
    ctx.storage.update<Record<string, Record<string, unknown>>>('cached_orders', (orders) => {
      orders[targetDealId] = {
        id: targetDealId,
        price: 90,
        status: 'PAID',
        date: '2026-11-28T13:40:34.011Z',
        item_id: 'i-kimi',
        item_name: 'Доступ к Kimi',
      };
    });
    await ctx.parallel('bot/ready');
    // wait microtask/tick for async bot/ready syncOpenOrders
    for (let i = 0; i < 20 && ctx.storage.getCachedOrders()[targetDealId]?.status === 'PAID'; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(ctx.storage.getCachedOrders()[targetDealId]?.status).toBe('PROBLEM');

    const baseUrl = ctx.webDashboard.url!;
    const dealsHtml = await (await fetch(`${baseUrl}/deals`)).text();
    expect(dealsHtml).toContain('PROBLEM');

    // 3. /admin renders Telegram connection form, separate texts tab (watermark/messages/commands/fast-replies), and schema table overflow wrapper
    const adminHtml = await (await fetch(`${baseUrl}/admin`)).text();
    expect(adminHtml).toContain('adm-table-schema');
    expect(adminHtml).toContain('telegram-connection-form');
    expect(adminHtml).toContain('id="tab-texts"');
    expect(adminHtml).toContain('id="tab-panel-texts"');
    expect(adminHtml).toContain('watermark-form');
    expect(adminHtml).toContain('data-msg-key="first_message"');
    expect(adminHtml).toContain('id="add-cmd-form"');
    expect(adminHtml).toContain('id="add-fr-form"');

    const csrfMatch = /name="pkh-admin-csrf" content="([^"]+)"/.exec(adminHtml);
    const csrfToken = csrfMatch?.[1] ?? '';

    // Invalid Telegram token is rejected
    const badTgRes = await fetch(`${baseUrl}/api/admin/telegram/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ enabled: true, token: 'not-a-valid-token' }),
    });
    expect(badTgRes.status).toBe(400);

    // Valid Telegram settings persist without leaking secrets in state or HTML
    const tgSecretToken = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
    const tgSecretProxy = 'user1:passSecret1@10.20.30.40:8080';
    const tgSaveRes = await fetch(`${baseUrl}/api/admin/telegram/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({
        enabled: true,
        token: tgSecretToken,
        proxy: tgSecretProxy,
        customApiUrl: 'https://tg-mirror.example.com/',
        notificationChatId: '-1001234567890',
        password: 'superSecretPassword99',
      }),
    });
    expect(tgSaveRes.status).toBe(200);
    const tgSavedJson = (await tgSaveRes.json()) as {
      ok: boolean;
      telegram: { enabled: boolean; hasToken: boolean; hasProxy: boolean; hasPassword: boolean; customApiUrl: string; notificationChatId: string };
    };
    expect(tgSavedJson.telegram.enabled).toBe(true);
    expect(tgSavedJson.telegram.hasToken).toBe(true);
    expect(tgSavedJson.telegram.hasProxy).toBe(true);
    expect(tgSavedJson.telegram.hasPassword).toBe(true);
    expect(tgSavedJson.telegram.customApiUrl).toBe('https://tg-mirror.example.com');
    expect(tgSavedJson.telegram.notificationChatId).toBe('-1001234567890');

    const stateJsonText = await (await fetch(`${baseUrl}/api/admin/state`)).text();
    const adminHtmlAfter = await (await fetch(`${baseUrl}/admin`)).text();
    for (const secret of [tgSecretToken, tgSecretProxy, 'superSecretPassword99']) {
      expect(stateJsonText).not.toContain(secret);
      expect(adminHtmlAfter).not.toContain(secret);
    }

    // Env lock check on Telegram save
    const prevEnvToken = process.env.PKH_TELEGRAM_TOKEN;
    process.env.PKH_TELEGRAM_TOKEN = tgSecretToken;
    try {
      const envLockedRes = await fetch(`${baseUrl}/api/admin/telegram/save`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
        body: JSON.stringify({ clearToken: true }),
      });
      expect(envLockedRes.status).toBe(409);
    } finally {
      if (prevEnvToken === undefined) delete process.env.PKH_TELEGRAM_TOKEN;
      else process.env.PKH_TELEGRAM_TOKEN = prevEnvToken;
    }

    const wmRes = await fetch(`${baseUrl}/api/admin/settings/watermark`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ enabled: false, value: 'Custom Tag' }),
    });
    expect(wmRes.status).toBe(200);
    expect(ctx.storage.getConfig().playerok.watermark).toEqual({ enabled: false, value: 'Custom Tag' });

    const msgRes = await fetch(`${baseUrl}/api/admin/messages/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ key: 'first_message', enabled: false, text: 'Line 1\nLine 2' }),
    });
    expect(msgRes.status).toBe(200);
    expect(ctx.storage.getMessages().first_message.enabled).toBe(false);
    expect(ctx.storage.getMessages().first_message.text).toEqual(['Line 1', 'Line 2']);

    // Custom commands CRUD via /api/admin/commands/*
    const cmdCreate = await fetch(`${baseUrl}/api/admin/commands/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ trigger: '!цены', text: 'Прайс от 100₽' }),
    });
    expect(cmdCreate.status).toBe(200);
    expect(ctx.storage.getCustomCommands()['!цены']).toEqual(['Прайс от 100₽']);

    const cmdRename = await fetch(`${baseUrl}/api/admin/commands/save`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ previousTrigger: '!цены', trigger: '!прайс', text: 'Строка 1\nСтрока 2' }),
    });
    expect(cmdRename.status).toBe(200);
    expect(ctx.storage.getCustomCommands()['!цены']).toBeUndefined();
    expect(ctx.storage.getCustomCommands()['!прайс']).toEqual(['Строка 1', 'Строка 2']);

    const cmdDelete = await fetch(`${baseUrl}/api/admin/commands/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ trigger: '!прайс' }),
    });
    expect(cmdDelete.status).toBe(200);
    expect(ctx.storage.getCustomCommands()['!прайс']).toBeUndefined();

    // Fast replies CRUD via /api/admin/fast-replies/*
    const frAdd = await fetch(`${baseUrl}/api/admin/fast-replies/add`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ name: 'Ожидание', text: 'Скоро отвечу!' }),
    });
    expect(frAdd.status).toBe(200);
    expect(ctx.storage.getFastReplies()).toEqual([{ name: 'Ожидание', text: ['Скоро отвечу!'] }]);

    const frUpdate = await fetch(`${baseUrl}/api/admin/fast-replies/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ index: 0, name: 'Пауза', text: 'Сейчас проверю' }),
    });
    expect(frUpdate.status).toBe(200);
    expect(ctx.storage.getFastReplies()).toEqual([{ name: 'Пауза', text: ['Сейчас проверю'] }]);

    const frDel = await fetch(`${baseUrl}/api/admin/fast-replies/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ index: 0 }),
    });
    expect(frDel.status).toBe(200);
    expect(ctx.storage.getFastReplies()).toEqual([]);

    // 4. Web /deals supports pagination and searching by buyer nickname
    ctx.storage.update<Record<string, Record<string, unknown>>>('cached_orders', (orders) => {
      for (let i = 1; i <= 30; i += 1) {
        orders[`deal-page-${i}`] = {
          id: `deal-page-${i}`,
          price: 100 + i,
          status: 'CONFIRMED',
          date: new Date(Date.UTC(2026, 10, 28, 10, i)).toISOString(),
          item_id: `item-${i}`,
          item_name: `Лот ${i}`,
          username: i === 29 ? 'TargetNickname99' : `User_${i}`,
        };
      }
    });
    const dealsPage1Html = await (await fetch(`${baseUrl}/deals?pageSize=25&page=1`)).text();
    expect(dealsPage1Html).toContain('Страница 1 из 2');
    expect(dealsPage1Html).toContain('Следующая →');
    const dealsPage2Html = await (await fetch(`${baseUrl}/deals?pageSize=25&page=2`)).text();
    expect(dealsPage2Html).toContain('Страница 2 из 2');
    expect(dealsPage2Html).toContain('← Предыдущая');

    const dealsSearchHtml = await (await fetch(`${baseUrl}/deals?q=TargetNickname99`)).text();
    expect(dealsSearchHtml).toContain('TargetNickname99');
    expect(dealsSearchHtml).not.toContain('User_1');

    // 5. Items export & import API endpoints work end-to-end
    const exportRes = await fetch(`${baseUrl}/api/admin/items/export`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ statuses: ['APPROVED', 'EXPIRED'] }),
    });
    expect(exportRes.status).toBe(200);
    const exportedPayload = (await exportRes.json()) as {
      ok: boolean;
      count: number;
      bundle: { version: number; items: Array<Record<string, unknown>> };
    };
    expect(exportedPayload.ok).toBe(true);
    expect(exportedPayload.count).toBeGreaterThanOrEqual(2);
    expect(exportedPayload.bundle.version).toBe(1);

    // Import into a clean bundle with a new item name
    const importBundle = {
      version: 1,
      items: [
        {
          ...exportedPayload.bundle.items[0],
          name: 'Copied Cross-Account Item',
          price: 777,
          rawPrice: 700,
        },
        exportedPayload.bundle.items[0], // duplicate of existing item -> skipped
      ],
    };
    const importRes = await fetch(`${baseUrl}/api/admin/items/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ bundle: importBundle, skipDuplicates: true, publish: false, includeAttachments: false }),
    });
    expect(importRes.status).toBe(200);
    const importedJson = (await importRes.json()) as {
      ok: boolean;
      result: { total: number; imported: number; skipped: number; failed: number };
    };
    expect(importedJson.result.total).toBe(2);
    expect(importedJson.result.imported).toBe(1);
    expect(importedJson.result.skipped).toBe(1);
    expect(importedJson.result.failed).toBe(0);

    await ctx.fiber.dispose();
  });

  it('verifies and loads items-transfer plugin, registers Web sidebar nav & Telegram actions, and toggles review ratings', async () => {
    const dir = makeTempDir();
    const pluginsDir = path.join(dir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.copyFileSync(
      path.resolve('plugins-example/items-transfer.mjs'),
      path.join(pluginsDir, 'items-transfer.mjs'),
    );

    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(AccessService);
    await ctx.use(BlacklistService);
    await ctx.use(ExtensionRegistryService);
    await ctx.use(PluginManagerService, { pluginsDir });
    await ctx.use(PlayerokService, { transport: new MockPlayerokTransport(), enableMaintenanceLoops: false });
    await ctx.use(TelegramService, { token: '' });
    await ctx.use(WebDashboardService, { enabled: true, host: '127.0.0.1', port: 0 });
    await ctx.playerok.connect();

    const loaded = await ctx.plugins.discoverAndLoad();
    const rec = loaded.find((p) => p.id === 'items-transfer');
    expect(rec?.enabled).toBe(true);
    expect(rec?.error).toBeUndefined();
    expect(ctx.extensions.listWebWidgets().some((w) => w.pluginId === 'items-transfer')).toBe(true);
    expect(ctx.extensions.listTelegramActions().some((a) => a.pluginId === 'items-transfer')).toBe(true);
    expect(ctx.extensions.listWebNavItems().some((n) => n.pluginId === 'items-transfer')).toBe(true);

    const webUrl = ctx.webDashboard.url!;
    const csrfToken = ctx.webDashboard.csrfToken;

    // Review rating toggles via Web Admin API
    const ratingRes = await fetch(`${webUrl}/api/admin/settings/review-ratings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ rating: 3 }),
    });
    expect(ratingRes.status).toBe(200);
    const ratingJson = (await ratingRes.json()) as { ok: boolean; reviewRatings: number[] };
    expect(ratingJson.reviewRatings).toEqual([1, 2, 4, 5]);
    expect(ctx.storage.getConfig().playerok.notifications.review_ratings).toEqual([1, 2, 4, 5]);

    // Left sidebar shows plugin buttons & custom /ext page renders
    const adminHtml = await (await fetch(`${webUrl}/admin`)).text();
    expect(adminHtml).toContain('Плагины');
    expect(adminHtml).toContain('Импорт / Экспорт');
    expect(adminHtml).toContain('/admin?tab=plugins#items-transfer-card');
    expect(adminHtml).toContain('Копирование товаров');
    expect(adminHtml).toContain('/ext/items-transfer/guide');

    const guideRes = await fetch(`${webUrl}/ext/items-transfer/guide`);
    expect(guideRes.status).toBe(200);
    const guideHtml = await guideRes.text();
    expect(guideHtml).toContain('Копирование и перенос товаров');

    // Disabling the plugin removes both Telegram actions and Web sidebar buttons automatically
    await ctx.plugins.disable('items-transfer');
    expect(ctx.extensions.listTelegramActions().some((a) => a.pluginId === 'items-transfer')).toBe(false);
    expect(ctx.extensions.listWebNavItems().some((n) => n.pluginId === 'items-transfer')).toBe(false);
    const adminAfterDisable = await (await fetch(`${webUrl}/admin`)).text();
    expect(adminAfterDisable).not.toContain('/ext/items-transfer/guide');

    await ctx.fiber.dispose();
  });

  it('loads admin-chats plugin, transfers chats into Web Admin Chats tab, and exposes plugin chat API (pin, color, helpers, actions)', async () => {
    const dir = makeTempDir();
    const pluginsDir = path.join(dir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    fs.copyFileSync(
      path.resolve('plugins-example/admin-chats.mjs'),
      path.join(pluginsDir, 'admin-chats.mjs'),
    );

    const mock = new MockPlayerokTransport();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(AccessService);
    await ctx.use(BlacklistService);
    await ctx.use(ExtensionRegistryService);
    await ctx.use(PluginManagerService, { pluginsDir });
    await ctx.use(PlayerokService, { transport: mock, enableMaintenanceLoops: false });
    await ctx.use(TelegramService, { token: '' });
    await ctx.use(WebDashboardService, { enabled: true, host: '127.0.0.1', port: 0 });
    await ctx.playerok.connect();

    const loaded = await ctx.plugins.discoverAndLoad();
    const rec = loaded.find((p) => p.id === 'admin-chats');
    expect(rec?.enabled).toBe(true);
    expect(rec?.error).toBeUndefined();

    const webUrl = ctx.webDashboard.url!;
    const csrfToken = ctx.webDashboard.csrfToken;

    const adminHtml = await (await fetch(`${webUrl}/admin`)).text();
    expect(adminHtml).not.toContain('id="tab-panel-chats"');
    expect(adminHtml).toContain('href="/chats"');
    expect(adminHtml).not.toContain('/chats?filter=pinned');

    const chatsHtml = await (await fetch(`${webUrl}/chats`)).text();
    expect(chatsHtml).toContain('id="chats-app"');
    expect(chatsHtml).toContain('Чаты PlayerOK');
    expect(chatsHtml).toContain('aria-current="page"');
    expect(chatsHtml).toContain('id="chats-wm-btn"');
    expect(chatsHtml).toContain('id="chats-keep-unread-btn"');

    // Another plugin / child fiber decorates a specific chat (pin, color, note, helper text)
    const demoChats = await ctx.playerok.getChats(10);
    const targetChatId = demoChats.items[0]!.id;
    const childFiber = ctx.fiber.ctx.extend();
    const disposePin = ctx.extensions.pinChat(childFiber, targetChatId, 'other-plugin', true, 'VIP из стороннего плагина');
    const disposeColor = ctx.extensions.setChatColor(childFiber, targetChatId, 'other-plugin', 'teal');
    const disposeHelper = ctx.extensions.registerChatHelperText(childFiber, {
      pluginId: 'other-plugin',
      id: 'vip-offer',
      label: '🎁 Скидка 10%',
      text: 'Дарю скидку 10%, {user.username}!',
    });

    const listRes = await fetch(`${webUrl}/api/admin/chats`);
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      ok: boolean;
      connected: boolean;
      cacheStats: { hits: number; networkCalls: number; fromCache: boolean };
      chats: Array<{
        id: string;
        pinned: boolean;
        color: string | null;
        chatKind: string;
        canSend?: boolean;
        unreadCount?: number;
        username: string;
      }>;
      globalHelpers: Array<{ pluginId: string; label: string }>;
    };
    expect(listJson.ok).toBe(true);
    expect(listJson.connected).toBe(true);
    const found = listJson.chats.find((c) => c.id === targetChatId);
    expect(found?.pinned).toBe(true);
    expect(found?.color).toBe('teal');
    expect(listJson.globalHelpers.some((h) => h.pluginId === 'admin-chats')).toBe(true);
    expect(listJson.globalHelpers.some((h) => h.pluginId === 'other-plugin')).toBe(true);

    // Cached repeat call hits memory without extra PlayerOK network calls
    const cachedListRes = await fetch(`${webUrl}/api/admin/chats?q=Demo`);
    const cachedListJson = (await cachedListRes.json()) as typeof listJson;
    expect(cachedListJson.cacheStats.fromCache).toBe(true);
    expect(cachedListJson.cacheStats.networkCalls).toBe(listJson.cacheStats.networkCalls);

    // Messages + plugin actions + helper texts endpoint
    const detailRes = await fetch(`${webUrl}/api/admin/chats/messages?chatId=${encodeURIComponent(targetChatId)}`);
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as {
      ok: boolean;
      messages: unknown[];
      actions: Array<{ key: string }>;
      helperTexts: Array<{ pluginId: string }>;
    };
    expect(detailJson.ok).toBe(true);
    expect(detailJson.actions.some((a) => a.key === 'admin-chats:plugin-pin')).toBe(true);
    expect(detailJson.actions.some((a) => a.key === 'admin-chats:toggle-blacklist')).toBe(true);
    expect(detailJson.helperTexts.some((h) => h.pluginId === 'other-plugin')).toBe(true);

    // Send a message directly from Admin Chats tab
    const sendRes = await fetch(`${webUrl}/api/admin/chats/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ chatId: targetChatId, text: 'Ответ из вкладки чатов', excludeWatermark: true }),
    });
    expect(sendRes.status).toBe(200);
    expect(mock.sentMessages.some((m) => m.chatId === targetChatId && m.text === 'Ответ из вкладки чатов')).toBe(true);

    // Manual override (meta) & custom plugin action execution
    const metaRes = await fetch(`${webUrl}/api/admin/chats/meta`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ chatId: targetChatId, pinned: true, color: 'purple', note: 'Проверено', tags: ['vip'] }),
    });
    expect(metaRes.status).toBe(200);
    expect(ctx.storage.get<Record<string, { color?: string }>>('chat_meta')[targetChatId]?.color).toBe('purple');

    const actionRes = await fetch(`${webUrl}/api/admin/chats/action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ chatId: targetChatId, actionKey: 'admin-chats:insert-template' }),
    });
    expect(actionRes.status).toBe(200);
    const actionJson = (await actionRes.json()) as { ok: boolean; insertText?: string };
    expect(actionJson.ok).toBe(true);
    expect(actionJson.insertText).toContain('Здравствуйте');

    // Disposing plugin effects removes plugin decorations automatically
    await disposePin();
    await disposeColor();
    await disposeHelper();
    expect(ctx.extensions.listChatHelperTexts().some((h) => h.pluginId === 'other-plugin')).toBe(false);

    // Keep-unread mode: markRead locally clears unread count in panel WITHOUT calling upstream markChatAsRead
    let upstreamReadCalls = 0;
    const origMarkRead = mock.markChatAsRead.bind(mock);
    mock.markChatAsRead = async (chatId: string) => {
      upstreamReadCalls += 1;
      await origMarkRead(chatId);
    };
    const fixedUnreadAt = new Date().toISOString();
    mock.getChats = async () => ({
      items: [
        {
          id: targetChatId,
          type: ChatTypes.PM,
          unreadMessagesCounter: 2,
          users: [{ id: 'u-buyer', username: 'BuyerReal', isOnline: true }],
          lastMessage: {
            id: 'msg-unread-1',
            text: 'Жду ответ',
            createdAt: fixedUnreadAt,
            user: { id: 'u-buyer', username: 'BuyerReal' },
          },
        },
        {
          id: 'sys-notif-chat',
          type: ChatTypes.NOTIFICATIONS,
          unreadMessagesCounter: 1,
          users: [],
          lastMessage: {
            id: 'msg-sys-1',
            text: 'Новости площадки',
            createdAt: fixedUnreadAt,
            user: { id: 'u-admin', username: '🔰 Admin' },
          },
        },
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    });

    const toggleKeepRes = await fetch(`${webUrl}/api/admin/settings/toggle`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ key: 'keep_unread' }),
    });
    expect(toggleKeepRes.status).toBe(200);
    expect(ctx.storage.getConfig().playerok.keep_unread).toBe(true);

    // Read chat while keep_unread is ON -> upstream markChatAsRead NOT called, panel unread becomes 0
    const detailReadRes = await fetch(
      `${webUrl}/api/admin/chats/messages?chatId=${encodeURIComponent(targetChatId)}&markRead=1&refresh=1`,
    );
    expect(detailReadRes.status).toBe(200);
    expect(upstreamReadCalls).toBe(0);

    const listAfterLocalRead = (await (
      await fetch(`${webUrl}/api/admin/chats?refresh=1`)
    ).json()) as typeof listJson;
    const readItem = listAfterLocalRead.chats.find((c) => c.id === targetChatId);
    expect(readItem?.unreadCount).toBe(0);

    // Notifications channel is read-only: cannot send messages there
    const notifItem = listAfterLocalRead.chats.find((c) => c.id === 'sys-notif-chat');
    expect(notifItem?.chatKind).toBe('notifications');
    expect(notifItem?.canSend).toBe(false);
    const blockedSendRes = await fetch(`${webUrl}/api/admin/chats/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ chatId: 'sys-notif-chat', text: 'test' }),
    });
    expect(blockedSendRes.status).toBe(400);

    // Send base64 screenshot attachment in /api/admin/chats/send
    const imgSendRes = await fetch(`${webUrl}/api/admin/chats/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({
        chatId: targetChatId,
        text: '',
        images: [{ base64: 'data:image/png;base64,iVBORw0KGgo=', contentType: 'image/png', filename: 'screen.png' }],
      }),
    });
    expect(imgSendRes.status).toBe(200);
    expect(mock.sentMessages.some((m) => m.chatId === targetChatId && (m.images?.length ?? 0) === 1)).toBe(true);

    // Chat event mapping (CHAT_FINISHED) and pagination fields in /api/admin/chats & messages
    const demoChatObj = mock.chats.get(targetChatId)!;
    const demoItem = mock.items.values().next().value!;
    const dealObj = {
      id: 'deal-web-action-1',
      status: ItemDealStatuses.PAID,
      user: { id: 'buyer-001', username: 'DemoBuyer' },
      item: demoItem,
    };
    demoChatObj.deals = [dealObj];
    mock.deals.set('deal-web-action-1', dealObj);
    mock.messagesByChat.set(targetChatId, [
      ...(mock.messagesByChat.get(targetChatId) ?? []),
      {
        id: 'msg-chat-finished',
        text: '',
        event: 'CHAT_FINISHED',
        createdAt: new Date(Date.now() + 1000).toISOString(),
        user: { id: 'sys', username: 'PlayerOK' },
      },
    ]);

    const detailWithEventRes = await fetch(
      `${webUrl}/api/admin/chats/messages?chatId=${encodeURIComponent(targetChatId)}&refresh=1`,
    );
    expect(detailWithEventRes.status).toBe(200);
    const detailWithEventJson = (await detailWithEventRes.json()) as {
      ok: boolean;
      hasMoreMessages: boolean;
      nextMessagesCursor: string | null;
      messages: Array<{ id: string; text: string; isSystem: boolean }>;
    };
    expect(detailWithEventJson.ok).toBe(true);
    expect(detailWithEventJson.hasMoreMessages).toBe(false);
    expect(detailWithEventJson.nextMessagesCursor).toBeNull();
    const finishedMsg = detailWithEventJson.messages.find((m) => m.id === 'msg-chat-finished');
    expect(finishedMsg?.isSystem).toBe(true);
    expect(finishedMsg?.text).toContain('Диалог с поддержкой завершён');

    // Filters: support / pm / needs_reply
    const supportFilterJson = (await (
      await fetch(`${webUrl}/api/admin/chats?filter=support&refresh=1`)
    ).json()) as { ok: boolean; hasMoreChats: boolean; chats: Array<{ id: string }> };
    expect(supportFilterJson.ok).toBe(true);
    expect(supportFilterJson.chats.some((c) => c.id === 'sys-notif-chat')).toBe(true);
    expect(supportFilterJson.chats.some((c) => c.id === targetChatId)).toBe(false);

    const pmFilterJson = (await (
      await fetch(`${webUrl}/api/admin/chats?filter=pm`)
    ).json()) as { ok: boolean; chats: Array<{ id: string }> };
    expect(pmFilterJson.chats.some((c) => c.id === targetChatId)).toBe(true);
    expect(pmFilterJson.chats.some((c) => c.id === 'sys-notif-chat')).toBe(false);

    // Inline deal action endpoint
    const badActionRes = await fetch(`${webUrl}/api/admin/chats/deal-action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ dealId: 'deal-web-action-1', action: 'unknown', chatId: targetChatId }),
    });
    expect(badActionRes.status).toBe(400);

    const dealConfirmRes = await fetch(`${webUrl}/api/admin/chats/deal-action`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrfToken },
      body: JSON.stringify({ dealId: 'deal-web-action-1', action: 'confirm', chatId: targetChatId }),
    });
    expect(dealConfirmRes.status).toBe(200);
    const dealConfirmJson = (await dealConfirmRes.json()) as { ok: boolean; deal: { status: string } };
    expect(dealConfirmJson.ok).toBe(true);
    expect(dealConfirmJson.deal.status).toBe(ItemDealStatuses.SENT);
    expect(mock.updatedDeals.some((d) => d.dealId === 'deal-web-action-1' && d.status === ItemDealStatuses.SENT)).toBe(true);

    await ctx.fiber.dispose();
  });
});
