import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context, DEFAULT_CONFIG, StorageService, type BotConfig } from '@pkh/core';
import { SetupPresetCatalog, WebSetupServer, renderWebSetupStudio } from '@pkh/app';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-studio-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeConfig(mutate?: (cfg: BotConfig) => void): BotConfig {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as BotConfig;
  mutate?.(cfg);
  return cfg;
}

function render(cfg: BotConfig, overrides?: { profiles?: string[]; activeProfile?: string }): string {
  return renderWebSetupStudio({
    config: cfg,
    activeProfile: overrides?.activeProfile ?? 'default',
    profiles: overrides?.profiles ?? ['default'],
    csrfToken: 'csrf-test-token',
    nonce: 'nonce-test-value',
  });
}

describe('Setup Studio: разметка', () => {
  it('рендерит ровно семь шагов с устойчивыми ключами', () => {
    const html = render(makeConfig());
    const steps = [...html.matchAll(/data-step="(\d)" data-step-key="([a-z]+)"/g)].map((m) => ({
      index: Number(m[1]),
      key: m[2],
    }));

    expect(steps).toHaveLength(7);
    expect(steps.map((s) => s.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(steps.map((s) => s.key)).toEqual([
      'mode',
      'playerok',
      'telegram',
      'automation',
      'notify',
      'system',
      'review',
    ]);
    expect(html).toContain('Шаг 1 из 7');
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
    for (const { index } of steps) {
      expect(html).toContain('aria-controls="setup-step-' + index + '"');
      expect(html).toContain('id="setup-title-' + index + '" tabindex="-1"');
    }
    expect(html).toContain('<progress id="setup-progress"');
    expect(html).toContain('<dl class="summary-grid"');
  });

  it('содержит ключевые поля расширенных настроек', () => {
    const html = render(makeConfig());
    const requiredIds = [
      // шаг 1
      'controlMode',
      'profile',
      'theme',
      // шаг 2
      'playerokCookies',
      'playerokProxy',
      'requestsTimeout',
      'antibotEnabled',
      'antibotMode',
      'antibotImpersonate',
      'antibotPython',
      'antibotPort',
      // шаг 3
      'telegramToken',
      'telegramApiUrl',
      'telegramProxy',
      'botPassword',
      'chatId',
      // шаг 4
      'preset',
      'autoRestoreSold',
      'autoRestorePublishStatus',
      'autoRestoreRecreate',
      'autoCompleteEnabled',
      'autoBumpEnabled',
      'autoBumpMode',
      'autoBumpInterval',
      'autoBumpCooldown',
      'autoBumpNightEnabled',
      'autoBumpNightFrom',
      'withdrawalEnabled',
      'withdrawalType',
      'withdrawalCardId',
      'withdrawalSbpPhone',
      'withdrawalUsdtAddress',
      'blacklistAutoRefund',
      // шаг 5
      'notificationsEnabled',
      'notifNewUserMessage',
      'notifNewDeal',
      'notifItemBumped',
      'notifWithdrawalRequested',
      'watermarkEnabled',
      'watermarkValue',
      'readChat',
      'autoUpdate',
      'updateNotify',
      'logFormat',
      'logsMaxFileSize',
      // шаг 6
      'storageBackend',
      'strictPluginIntegrity',
      'trustedPlugins',
      'webEnabled',
      'webHost',
      'webPort',
      'webToken',
      'webSecureCookie',
      // шаг 7
      'summary-grid',
    ];

    for (const id of requiredIds) {
      const present = html.includes('id="' + id + '"') || html.includes('name="' + id + '"');
      expect(present, 'нет поля #' + id).toBe(true);
    }
  });

  it('использует собственный inline-SVG sprite без внешних ресурсов', () => {
    const html = render(makeConfig());
    const symbols = [...html.matchAll(/<symbol id="i-([a-z-]+)"/g)].map((m) => m[1]);
    expect(symbols.length).toBeGreaterThan(0);

    const uses = [...html.matchAll(/<use href="#i-([a-z-]+)"\/>/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const name of uses) {
      expect(symbols, 'иконка ' + name + ' отсутствует в sprite').toContain(name);
    }

    // CSP страницы запрещает сеть: ни иконочных шрифтов, ни CDN.
    expect(html).not.toMatch(/(src|href)="(https?:)?\/\//);
    expect(html).not.toContain('fonts.googleapis');
  });

  it('не содержит удалённого поля User-Agent', () => {
    const html = render(makeConfig());
    expect(html).not.toContain('user_agent');
    expect(html).not.toContain('playerokUserAgent');
    expect(html).not.toContain('userAgent');
  });

  it('работает без внешнего рантайма и ограничивает оба скрипта CSP-nonce', () => {
    const html = render(makeConfig());
    expect(html).not.toMatch(/<script[^>]*\bsrc=/);
    expect(html).not.toContain('window.Motion');
    expect(html.match(/<script nonce="nonce-test-value">/g)).toHaveLength(2);
    expect(html).toContain('<form id="setup-form" method="post" novalidate>');
    expect(html).toContain('id="save-btn" disabled hidden');
  });

  it('экранирует значения из конфигурации', () => {
    const html = render(
      makeConfig((cfg) => {
        cfg.playerok.watermark.value = '<script>alert(1)</script>';
        cfg.web.host = '"><img src=x onerror=alert(1)>';
      }),
      { activeProfile: 'p"<b>', profiles: ['default', '<svg onload=alert(1)>'] },
    );
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;svg onload=alert(1)&gt;');
  });

  it('не выводит сохранённые cookies в разметку', () => {
    const html = render(
      makeConfig((cfg) => {
        cfg.playerok.api.cookies = 'token=super-secret-session; cf_clearance=zzz';
      }),
    );
    expect(html).not.toContain('super-secret-session');
    expect(html).not.toContain('cf_clearance=zzz');
    expect(html).toContain('Cookies сохранены');
  });

  it('прячет зависимые блоки, когда модуль выключен', () => {
    const off = render(
      makeConfig((cfg) => {
        cfg.playerok.api.antibot.enabled = false;
        cfg.web.enabled = false;
        cfg.playerok.auto_bump_items.enabled = false;
        cfg.playerok.notifications.enabled = false;
      }),
    );
    expect(off).toContain('<div id="antibot-fields" hidden>');
    expect(off).toContain('<div id="web-fields" hidden>');
    expect(off).toContain('<div id="bump-fields" hidden>');
    expect(off).toContain('<div id="notif-events" hidden>');

    const on = render(
      makeConfig((cfg) => {
        cfg.playerok.api.antibot.enabled = true;
        cfg.playerok.api.antibot.mode = 'always';
        cfg.web.enabled = true;
        cfg.playerok.auto_bump_items.enabled = true;
        cfg.playerok.auto_bump_items.night.enabled = true;
        cfg.playerok.notifications.enabled = true;
        cfg.playerok.auto_withdrawal.enabled = true;
        cfg.playerok.auto_withdrawal.credentials_type = 'card';
      }),
    );
    expect(on).toContain('<div id="antibot-fields">');
    expect(on).toContain('<div id="web-fields">');
    expect(on).toContain('<div id="bump-fields">');
    expect(on).toContain('<div id="night-fields">');
    expect(on).toContain('<div id="notif-events">');
    expect(on).toContain('<div id="withdrawal-card-fields">');
    expect(on).toContain('<div id="withdrawal-sbp-fields" hidden>');
    expect(on).toContain('<div id="withdrawal-usdt-fields" hidden>');
  });
});

describe('Setup Studio: модель формы', () => {
  async function withStorage(fn: (ctx: Context) => Promise<void> | void): Promise<void> {
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: makeTempDir() });
    try {
      await fn(ctx);
    } finally {
      await ctx.fiber.dispose();
    }
  }

  it('applyToStorage записывает расширенные поля во все группы', async () => {
    await withStorage((ctx) => {
      const applied = SetupPresetCatalog.applyToStorage(ctx.storage, {
        profile: 'prod',
        preset: 'custom',
        controlMode: 'both',
        telegramToken: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw',
        telegramApiUrl: '',
        telegramProxy: 'user:pass@1.2.3.4:8080',
        telegramBotPassword: 'secret-pass',
        telegramChatId: '-1001234567890',
        playerokCookies: 'token=abc; cf_clearance=xyz',
        playerokProxy: '1.2.3.4:8080',
        requestsTimeout: 45,
        antibot: { enabled: true, mode: 'always', impersonate: 'chrome124', python: '/opt/py', port: 7799 },
        watermarkEnabled: false,
        watermarkValue: 'demo',
        readChat: false,
        autoRestoreSold: true,
        autoRestoreExpired: true,
        autoRestoreRecreate: true,
        autoRestorePublishStatus: 'premium',
        autoRestoreAll: false,
        autoRestoreFree: false,
        autoRestorePremium: true,
        autoCompleteEnabled: true,
        autoCompleteAll: false,
        autoBumpEnabled: true,
        autoBumpMode: 'position',
        autoBumpInterval: 5400,
        autoBumpPosition: 14,
        autoBumpCooldown: 900,
        autoBumpCheckInterval: 240,
        autoBumpAll: true,
        autoBumpNight: { enabled: true, interval: 21600, position: 30, time_from: '22:30', time_to: '07:15' },
        autoWithdrawalEnabled: true,
        autoWithdrawalInterval: 43200,
        autoWithdrawalCredentialsType: 'sbp',
        autoWithdrawalSbpBankId: 'sberbank',
        autoWithdrawalSbpPhoneNumber: '+79001234567',
        blacklistAutoRefund: true,
        notificationsEnabled: true,
        notificationEvents: { new_deal: false, item_bumped: true },
        updatesAutoUpdate: false,
        updatesNotify: false,
        logFormat: 'json',
        logsMaxFileSize: 1024,
        storageBackend: 'sqlite',
        strictPluginIntegrity: true,
        trustedPlugins: ['@pkh/plugin-automation', '  pkh.demo  ', '@pkh/plugin-automation'],
        webEnabled: true,
        webHost: '0.0.0.0',
        webPort: 9090,
        webToken: 'token-1234567890',
        webSecureCookie: true,
      });

      const cfg = ctx.storage.getConfig();
      expect(cfg.playerok.api.requests_timeout).toBe(45);
      expect(cfg.playerok.api.proxy).toBe('1.2.3.4:8080');
      expect(cfg.playerok.api.antibot).toMatchObject({
        enabled: true,
        mode: 'always',
        impersonate: 'chrome124',
        python: '/opt/py',
        port: 7799,
      });
      expect(cfg.telegram.enabled).toBe(true);
      expect(cfg.web.enabled).toBe(true);
      expect(cfg.telegram.bot.password).toBe('secret-pass');
      expect(String(cfg.playerok.notifications.chat_id)).toBe('-1001234567890');
      expect(cfg.playerok.notifications.events.new_deal).toBe(false);
      expect(cfg.playerok.notifications.events.item_bumped).toBe(true);
      expect(cfg.playerok.notifications.events.new_review).toBe(true);
      expect(cfg.playerok.watermark).toEqual({ enabled: false, value: 'demo' });
      expect(cfg.playerok.read_chat).toBe(false);
      expect(cfg.playerok.auto_restore_items).toMatchObject({
        sold: true,
        expired: true,
        recreate: true,
        publish_status: 'premium',
        all: false,
        free: false,
        premium: true,
      });
      expect(cfg.playerok.auto_complete_deals).toEqual({ enabled: true, all: false });
      expect(cfg.playerok.auto_bump_items).toMatchObject({
        enabled: true,
        mode: 'position',
        interval: 5400,
        position: 14,
        cooldown: 900,
        check_interval: 240,
        all: true,
      });
      expect(cfg.playerok.auto_bump_items.night).toMatchObject({
        enabled: true,
        interval: 21600,
        position: 30,
        time_from: '22:30',
        time_to: '07:15',
      });
      expect(cfg.playerok.auto_withdrawal).toMatchObject({
        enabled: true,
        interval: 43200,
        credentials_type: 'sbp',
        sbp_bank_id: 'sberbank',
        sbp_phone_number: '+79001234567',
      });
      expect(cfg.playerok.blacklist.auto_refund).toBe(true);
      expect(cfg.updates).toEqual({ auto_update: false, notify: false });
      expect(cfg.logs).toEqual({ format: 'json', max_file_size: 1024 });
      expect(cfg.storage.backend).toBe('sqlite');
      expect(cfg.plugins.strict_integrity).toBe(true);
      expect(cfg.plugins.trusted).toEqual(['@pkh/plugin-automation', 'pkh.demo']);
      expect(cfg.web).toMatchObject({
        enabled: true,
        host: '0.0.0.0',
        port: 9090,
        token: 'token-1234567890',
        secure_cookie: true,
      });

      expect(applied.profilePatchPath).toBeTruthy();
      expect(fs.existsSync(applied.profilePatchPath as string)).toBe(true);
      const patch = fs.readFileSync(applied.profilePatchPath as string, 'utf8');
      expect(patch).toContain('auto_bump_items');
      expect(patch).toContain('time_from: 22:30');
    });
  });

  it('не пишет User-Agent даже при явной попытке', async () => {
    await withStorage((ctx) => {
      const input = {
        preset: 'custom',
        playerokCookies: 'token=abc',
      } as Parameters<typeof SetupPresetCatalog.applyToStorage>[1];
      SetupPresetCatalog.applyToStorage(ctx.storage, input);

      const cfg = ctx.storage.getConfig() as unknown as Record<string, unknown>;
      expect(JSON.stringify(cfg)).not.toContain('user_agent');
      const settingsPath = ctx.storage.configManager.settingsPath;
      expect(fs.readFileSync(settingsPath, 'utf8')).not.toContain('user_agent');
    });
  });

  it('игнорирует значения вне диапазонов вместо записи мусора', async () => {
    await withStorage((ctx) => {
      const before = ctx.storage.getConfig();
      const timeoutBefore = before.playerok.api.requests_timeout;
      const bumpBefore = before.playerok.auto_bump_items.interval;

      SetupPresetCatalog.applyToStorage(ctx.storage, {
        preset: 'custom',
        requestsTimeout: 500,
        autoBumpInterval: -10,
        autoBumpNight: { time_from: '99:99' },
        webPort: 99999,
      });

      const after = ctx.storage.getConfig();
      expect(after.playerok.api.requests_timeout).toBe(timeoutBefore);
      expect(after.playerok.auto_bump_items.interval).toBe(bumpBefore);
      expect(after.playerok.auto_bump_items.night.time_from).toBe('23:00');
      expect(after.web.port).toBe(before.web.port);
    });
  });
});

describe('Setup Studio: HTTP-контракт', () => {
  async function withServer(fn: (baseUrl: string, csrf: string, html: string) => Promise<void>): Promise<void> {
    const dataDir = makeTempDir();
    const server = new WebSetupServer({ dataDir, port: 0 });
    const baseUrl = await server.start();
    try {
      const page = await fetch(baseUrl + '/');
      expect(page.status).toBe(200);
      const html = await page.text();
      const csrf = /const CSRF = "([^"]+)"/.exec(html)?.[1] ?? '';
      expect(csrf.length).toBeGreaterThan(10);
      await fn(baseUrl, csrf, html);
    } finally {
      await server.stop();
    }
  }

  it('отдаёт страницу с CSP-заголовком без отдельного рантайма', async () => {
    await withServer(async (baseUrl, _csrf, html) => {
      expect(html).toContain('data-step="6" data-step-key="review"');
      const page = await fetch(baseUrl + '/');
      const csp = page.headers.get('content-security-policy') ?? '';
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'nonce-");
      expect(csp).not.toContain("script-src 'self'");
      const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
      expect(nonce).toBeTruthy();
      expect((await page.text()).match(/<script nonce="([^"]+)"/g)).toEqual([
        '<script nonce="' + nonce + '"', '<script nonce="' + nonce + '"',
      ]);
      expect((await fetch(baseUrl + '/assets/motion.js')).status).toBe(404);
    });
  });

  it('отклоняет выход за диапазоны и неверные enum-значения', async () => {
    await withServer(async (baseUrl, csrf) => {
      const response = await fetch(baseUrl + '/api/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          csrfToken: csrf,
          input: {
            preset: 'custom',
            requestsTimeout: 1,
            antibot: { mode: 'bogus', port: 70000, impersonate: 'BAD PROFILE' },
            autoBumpInterval: 1.5,
            autoBumpNight: { time_from: '25:00' },
            notificationsEnabled: true,
            notificationEvents: { unknown_event: true },
            logFormat: 'xml',
            storageBackend: 'mongo',
            trustedPlugins: 'not-an-array',
            webPort: 65536,
            webHost: 'bad host',
            webToken: 'x',
            telegramChatId: 'not-a-chat-id',
            autoWithdrawalEnabled: true,
            autoWithdrawalCredentialsType: 'usdt',
            autoWithdrawalUsdtAddress: 'T-short',
            logsMaxFileSize: -5,
          } as unknown as Record<string, unknown>,
        }),
      });

      expect(response.status).toBe(422);
      const body = (await response.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(/Таймаут запросов PlayerOK/);
      expect(body.error).toMatch(/Режим антибота/);
      expect(body.error).toMatch(/Порт sidecar/);
      expect(body.error).toMatch(/Ночное окно|ночного окна/);
      expect(body.error).toMatch(/Неизвестное событие уведомлений/);
      expect(body.error).toMatch(/Список доверенных плагинов/);
      expect(body.error).toMatch(/USDT/);
      expect(body.error).toMatch(/chat_id/);
    });
  });

  it('сохраняет валидную форму и возвращает пути файлов', async () => {
    await withServer(async (baseUrl, csrf, html) => {
      const response = await fetch(baseUrl + '/api/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          csrfToken: csrf,
          input: {
            preset: 'custom',
            profile: 'default',
            controlMode: 'both',
            requestsTimeout: 30,
            antibot: { enabled: true, mode: 'auto', port: 0 },
            trustedPlugins: ['@pkh/plugin-automation'],
            webPort: 8787,
            logFormat: 'text',
            storageBackend: 'json',
          },
        }),
      });

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        ok: boolean;
        result: { settingsPath: string; credentialsPath: string; ownerCode: string; profile: string };
      };
      expect(body.ok).toBe(true);
      expect(body.result.profile).toBe('default');
      expect(fs.existsSync(body.result.settingsPath)).toBe(true);
      expect(path.isAbsolute(body.result.credentialsPath)).toBe(true);
      expect(body.result.credentialsPath.endsWith('.credentials.yaml')).toBe(true);
      expect(body.result.ownerCode.length).toBeGreaterThan(0);
      expect(html).toContain('id="summary-grid"');
    });
  });

  it('требует CSRF-токен для сохранения', async () => {
    await withServer(async (baseUrl) => {
      const response = await fetch(baseUrl + '/api/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ csrfToken: 'wrong', input: { preset: 'custom' } }),
      });
      expect(response.status).toBe(403);
      const body = (await response.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(/CSRF/);
    });
  });
});
