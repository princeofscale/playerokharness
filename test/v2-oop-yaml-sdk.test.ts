import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BasePlugin,
  BlacklistService,
  Context,
  ExtensionRegistryService,
  PluginManagerService,
  StorageService,
  YamlConfigManager,
} from '@pkh/core';
import { MockPlayerokTransport, PlayerokService } from '@pkh/adapter';
import { mountAutomation } from '@pkh/plugin-automation';
import { WebDashboardService } from '@pkh/plugin-web';
import { SetupPresetCatalog, WebSetupServer } from '@pkh/app';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'pkh-oop-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('DeepSeek-Harness-style YAML config, credentials & profiles', () => {
  it('separates structural settings.yaml from chmod-0600 .credentials.yaml and merges profile patches', () => {
    const dir = makeTempDir();
    const mgr = new YamlConfigManager(dir);

    const cfg = mgr.load({ includeEnv: false });
    cfg.telegram.api.token = '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
    cfg.playerok.api.cookies = 'token=secret_cookie; __ddg5_=abc';
    cfg.web.enabled = true;
    cfg.web.token = 'web-secret-token';
    cfg.logs.max_file_size = 256;
    mgr.save(cfg);

    // Secrets must NOT appear in settings.yaml
    const settingsText = fs.readFileSync(mgr.settingsPath, 'utf8');
    expect(settingsText).toContain('max_file_size: 256');
    expect(settingsText).not.toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi');
    expect(settingsText).not.toContain('secret_cookie');
    expect(settingsText).not.toContain('web-secret-token');

    // Secrets live in .credentials.yaml with 0600 mode
    expect(fs.existsSync(mgr.credentials.filePath)).toBe(true);
    const credsText = fs.readFileSync(mgr.credentials.filePath, 'utf8');
    expect(credsText).toContain('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi');
    expect(credsText).toContain('web-secret-token');

    // Profile overlay overrides structural settings without mutating settings.yaml
    mgr.profiles.savePatch('prod', {
      plugins: { strict_integrity: true },
      web: { port: 9090 },
    });
    const prodMgr = new YamlConfigManager(dir, 'prod');
    const prodCfg = prodMgr.load({ includeEnv: false });
    expect(prodCfg.plugins.strict_integrity).toBe(true);
    expect(prodCfg.web.port).toBe(9090);
    expect(prodCfg.telegram.api.token).toBe('123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi');

    // Compiled YAML dump redacts all secrets
    const dump = prodMgr.dumpCompiledYaml();
    expect(dump).toContain('[REDACTED]');
    expect(dump).not.toContain('secret_cookie');
    expect(dump).not.toContain('web-secret-token');
  });

  it('не оставляет возможности задать кастомный User-Agent (schema, credentials, env)', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'settings.yaml'),
      [
        'playerok:',
        '  api:',
        '    cookies: token=abc',
        '    user_agent: Custom/1.0',
        '',
      ].join('\n'),
      'utf8',
    );

    const mgr = new YamlConfigManager(dir);
    const cfg = mgr.load({ includeEnv: false });
    // Поле вырезано схемой: старый settings.yaml с user_agent просто игнорируется.
    expect(cfg.playerok.api).not.toHaveProperty('user_agent');

    // PKH_PLAYEROK_USER_AGENT больше не влияет на конфиг.
    const withEnv = mgr.applyEnvOverrides(cfg, {
      PKH_PLAYEROK_USER_AGENT: 'Custom/1.0',
    } as NodeJS.ProcessEnv);
    expect(withEnv.playerok.api).not.toHaveProperty('user_agent');

    // И в .credentials.yaml лишний ключ не проходит.
    fs.writeFileSync(
      mgr.credentials.filePath,
      ['version: 1', 'playerok:', '  cookies: token=abc', '  user_agent: Custom/1.0', ''].join('\n'),
      'utf8',
    );
    const loaded = mgr.load({ includeEnv: false });
    expect(loaded.playerok.api).not.toHaveProperty('user_agent');
    expect(loaded.playerok.api.cookies).toBe('token=abc');
  });

  it('auto-migrates legacy bot_settings/config.json into settings.yaml + .credentials.yaml', () => {
    const dir = makeTempDir();
    const legacyPath = path.join(dir, 'bot_settings', 'config.json');
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        logs: { max_file_size: 64 },
        telegram: { api: { token: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi' } },
      }),
      'utf8',
    );

    const mgr = new YamlConfigManager(dir);
    const loaded = mgr.load({ includeEnv: false });
    expect(loaded.logs.max_file_size).toBe(64);
    expect(loaded.telegram.api.token).toBe('123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi');
    expect(fs.existsSync(mgr.settingsPath)).toBe(true);
    expect(fs.existsSync(mgr.credentials.filePath)).toBe(true);
  });
});

describe('playerok.api.antibot: контракт, legacy-конфиг и env-переопределения', () => {
  it('доводит legacy settings.yaml до полного контракта, не теряя старые поля', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'settings.yaml'),
      [
        'playerok:',
        '  api:',
        '    cookies: token=abc',
        '    antibot:',
        '      enabled: false',
        '      mode: always',
        '      python: /opt/py',
        '      impersonate: chrome124',
        '      port: 7800',
        'logs:',
        '  max_file_size: 128',
        '',
      ].join('\n'),
      'utf8',
    );

    const cfg = new YamlConfigManager(dir).load({ includeEnv: false });
    expect(cfg.logs.max_file_size).toBe(128);
    expect(cfg.playerok.api.cookies).toBe('token=abc');
    // Отсутствующие в старом файле поля получают дефолты контракта.
    expect(cfg.playerok.api.antibot).toEqual({
      enabled: false,
      mode: 'always',
      python: '/opt/py',
      impersonate: 'chrome124',
      port: 7800,
      providers: [],
      max_attempts: 0,
      browser: { enabled: true, chrome: '' },
      flaresolverr: { enabled: false, url: '' },
    });
  });

  it('читает и нормализует providers/browser/flaresolverr из settings.yaml', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'settings.yaml'),
      [
        'playerok:',
        '  api:',
        '    antibot:',
        '      providers:',
        "        - ' Browser '",
        '        - curl-cffi',
        '        - browser',
        '        - FlareSolverr',
        '        - future-provider',
        '      max_attempts: 3',
        '      browser:',
        '        enabled: no',
        '        chrome: /opt/google/chrome',
        '      flaresolverr:',
        '        enabled: yes',
        '        url: http://127.0.0.1:8191',
        'logs:',
        '  max_file_size: 128',
        '',
      ].join('\n'),
      'utf8',
    );

    const cfg = new YamlConfigManager(dir).load({ includeEnv: false });
    const antibot = cfg.playerok.api.antibot;
    // trim + lower + дедуп с сохранением порядка; неизвестное имя не выброшено.
    expect(antibot.providers).toEqual(['browser', 'curl-cffi', 'flaresolverr', 'future-provider']);
    expect(antibot.max_attempts).toBe(3);
    // YAML 1.2 читает yes/no строками — схема не должна на этом падать.
    expect(antibot.browser).toEqual({ enabled: false, chrome: '/opt/google/chrome' });
    expect(antibot.flaresolverr).toEqual({ enabled: true, url: 'http://127.0.0.1:8191' });
    // Конфиг не ушёл в DEFAULT_CONFIG: чужое поле сохранилось.
    expect(cfg.logs.max_file_size).toBe(128);
  });

  it('невалидные значения antibot не роняют весь settings.yaml', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'settings.yaml'),
      [
        'playerok:',
        '  api:',
        '    antibot:',
        '      providers: browser, direct, browser',
        '      max_attempts: 42',
        '      browser:',
        '        enabled: maybe',
        'logs:',
        '  max_file_size: 128',
        '',
      ].join('\n'),
      'utf8',
    );

    const cfg = new YamlConfigManager(dir).load({ includeEnv: false });
    // Строка вместо массива всё равно разбирается в список провайдеров.
    expect(cfg.playerok.api.antibot.providers).toEqual(['browser', 'direct']);
    // 42 вне 0..8 — откат к 0 («все провайдеры»), а не падение схемы.
    expect(cfg.playerok.api.antibot.max_attempts).toBe(0);
    expect(cfg.playerok.api.antibot.browser.enabled).toBe(true);
    // Главное доказательство: конфиг не заменён дефолтами (там 512).
    expect(cfg.logs.max_file_size).toBe(128);
  });

  it('env переопределяет все новые поля antibot', () => {
    const dir = makeTempDir();
    const mgr = new YamlConfigManager(dir);
    const cfg = mgr.load({ includeEnv: false });

    const overridden = mgr.applyEnvOverrides(cfg, {
      PKH_ANTIBOT_PROVIDERS: ' Browser , direct ,browser',
      PKH_ANTIBOT_MAX_ATTEMPTS: '2',
      PKH_ANTIBOT_BROWSER_ENABLED: 'false',
      PKH_ANTIBOT_CHROME: '/env/chrome',
      PKH_ANTIBOT_FLARESOLVERR_ENABLED: 'true',
      PKH_ANTIBOT_FLARESOLVERR_URL: 'http://solver:8191',
    } as NodeJS.ProcessEnv);

    expect(overridden.playerok.api.antibot).toMatchObject({
      providers: ['browser', 'direct'],
      max_attempts: 2,
      browser: { enabled: false, chrome: '/env/chrome' },
      flaresolverr: { enabled: true, url: 'http://solver:8191' },
    });
    // applyEnvOverrides не мутирует исходный конфиг.
    expect(cfg.playerok.api.antibot.providers).toEqual([]);
    expect(cfg.playerok.api.antibot.browser.chrome).toBe('');
  });

  it('мусор в env не перетирает валидные настройки', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'settings.yaml'),
      [
        'playerok:',
        '  api:',
        '    antibot:',
        '      mode: always',
        '      port: 7800',
        '      providers:',
        '        - direct',
        '      max_attempts: 1',
        '      browser:',
        '        enabled: false',
        '      flaresolverr:',
        '        enabled: true',
        '        url: http://solver:8191',
        'web:',
        '  port: 9090',
        '',
      ].join('\n'),
      'utf8',
    );

    const mgr = new YamlConfigManager(dir);
    const cfg = mgr.load({ includeEnv: false });
    const overridden = mgr.applyEnvOverrides(cfg, {
      PKH_ANTIBOT_MODE: 'always-please',
      PKH_ANTIBOT_PORT: '70000',
      PKH_ANTIBOT_MAX_ATTEMPTS: '99',
      PKH_ANTIBOT_BROWSER_ENABLED: 'maybe',
      PKH_ANTIBOT_FLARESOLVERR_ENABLED: 'perhaps',
      PKH_ANTIBOT_PROVIDERS: ' , , ',
      PKH_WEB_PORT: '-1',
    } as NodeJS.ProcessEnv);

    expect(overridden.playerok.api.antibot).toEqual(cfg.playerok.api.antibot);
    expect(overridden.web.port).toBe(9090);
  });

  it('мигрирует legacy bot_settings/config.json со старым antibot на новый контракт', () => {
    const dir = makeTempDir();
    const legacyPath = path.join(dir, 'bot_settings', 'config.json');
    fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        logs: { max_file_size: 96 },
        playerok: { api: { antibot: { enabled: false, mode: 'always', port: 7801 } } },
      }),
      'utf8',
    );

    const mgr = new YamlConfigManager(dir);
    const loaded = mgr.load({ includeEnv: false });
    expect(fs.existsSync(mgr.settingsPath)).toBe(true);
    expect(loaded.logs.max_file_size).toBe(96);
    expect(loaded.playerok.api.antibot).toEqual({
      enabled: false,
      mode: 'always',
      python: '',
      impersonate: '',
      port: 7801,
      providers: [],
      max_attempts: 0,
      browser: { enabled: true, chrome: '' },
      flaresolverr: { enabled: false, url: '' },
    });

    // Повторная загрузка уже из settings.yaml даёт тот же контракт.
    const reloaded = new YamlConfigManager(dir).load({ includeEnv: false });
    expect(reloaded.playerok.api.antibot).toEqual(loaded.playerok.api.antibot);
  });

  it('dumpCompiledYaml скрывает прокси с учётными данными', () => {
    const dir = makeTempDir();
    const mgr = new YamlConfigManager(dir);
    const cfg = mgr.load({ includeEnv: false });
    cfg.playerok.api.proxy = 'user:supersecret@192.168.1.10:8080';
    cfg.telegram.api.proxy = 'tguser:tgsecret@192.168.1.11:8080';
    mgr.save(cfg);

    const dump = mgr.dumpCompiledYaml();
    expect(dump).not.toContain('supersecret');
    expect(dump).not.toContain('tgsecret');
    expect(dump).toContain('[REDACTED]');
    // Структурный settings.yaml тоже не содержит паролей прокси.
    expect(fs.readFileSync(mgr.settingsPath, 'utf8')).not.toContain('supersecret');
  });

  it('validate() сообщает о повреждённом .credentials.yaml вместо молчания', () => {
    const dir = makeTempDir();
    const mgr = new YamlConfigManager(dir);
    mgr.load({ includeEnv: false });
    fs.writeFileSync(mgr.credentials.filePath, 'version: 1\nplayerok: [broken\n', 'utf8');

    const report = mgr.validate();
    expect(report.ok).toBe(false);
    expect(report.errors.join('\n')).toContain('.credentials.yaml');
  });
});

describe('OOP BasePlugin SDK & ExtensionRegistryService', () => {
  it('registers chat commands, deal hooks, web widgets & telegram actions and auto-cleans on dispose', async () => {
    const dir = makeTempDir();
    const mock = new MockPlayerokTransport();
    const ctx = new Context();

    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(ExtensionRegistryService);
    await ctx.use(BlacklistService);
    await ctx.use(PluginManagerService);
    await ctx.use(PlayerokService, { transport: mock, enableMaintenanceLoops: false });
    mountAutomation(ctx, { enableTimers: false });
    await ctx.use(WebDashboardService, { port: 0, token: 'ext-tok' });
    await ctx.get('webDashboard', false)!.ready;
    await ctx.playerok.connect();
    await ctx.playerok.startListening();

    let blockedByHook = 0;

    class DemoOopPlugin extends BasePlugin {
      static meta = { id: 'demo_oop', name: 'DemoOOP', version: '1.0.0' };
      static inject = ['storage'];

      protected onStart(): void {
        this.registerChatCommand({
          trigger: '!vip',
          description: 'VIP reply',
          handler: async ({ args, reply }) => {
            await reply(`VIP:${args.join(',')}`);
          },
        });
        this.registerDealHook({
          id: 'veto-special',
          beforeDelivery: (event) => {
            if (event.deal.id === 'deal-veto') {
              blockedByHook += 1;
              return { cancel: true, reason: 'manual_review' };
            }
            return { cancel: false };
          },
        });
        this.registerWebWidget({
          id: 'demo-widget',
          title: 'Demo Widget',
          render: () => ({ summary: 'Active OOP Widget', metrics: { hooks: blockedByHook } }),
        });
        this.registerTelegramAction({
          id: 'ping',
          label: 'Ping Demo',
          execute: () => 'PONG_OK',
        });
      }
    }

    await ctx.plugins.register(
      { id: 'demo_oop', name: 'DemoOOP', version: '1.0.0' },
      DemoOopPlugin as unknown as Parameters<typeof ctx.plugins.register>[1],
      'builtin',
      { trusted: true },
    );

    // 1. Custom plugin chat command runs via ChatMessagesPlugin
    await mock.simulateNewMessage('chat-1', { id: 'buyer-1', username: 'Buyer1' }, '!vip gold');
    expect(mock.sentMessages.some((m) => (m.text ?? '').includes('VIP:gold'))).toBe(true);

    // 2. beforeDelivery hook can cancel auto-delivery
    ctx.storage.set('auto_deliveries', [
      { keyphrases: ['Steam Key'], piece: true, goods: ['KEY-NEVER-SENT'] },
    ]);
    await mock.simulateNewDeal({
      dealId: 'deal-veto',
      buyer: { id: 'buyer-2', username: 'Buyer2' },
      itemId: '11111111-1111-1111-1111-111111111111',
    });
    expect(blockedByHook).toBe(1);
    expect(ctx.storage.getAutoDeliveries()[0]?.goods).toEqual(['KEY-NEVER-SENT']);

    // 3. Web Dashboard exposes plugin widget on / and /api/widgets
    const baseUrl = ctx.get('webDashboard', false)!.url!;
    const widgetsResp = await fetch(`${baseUrl}/api/widgets?token=ext-tok`);
    expect(widgetsResp.status).toBe(200);
    const widgetsJson = (await widgetsResp.json()) as {
      widgets: Array<{ id: string; title: string; summary: string }>;
    };
    expect(widgetsJson.widgets).toHaveLength(1);
    expect(widgetsJson.widgets[0]?.title).toBe('Demo Widget');

    // 4. Disabling plugin automatically cleans up ALL extensions via Cordis ctx.effect
    await ctx.plugins.disable('demo_oop');
    expect(ctx.extensions.getSummary()).toMatchObject({
      chatCommands: 0,
      dealHooks: 0,
      webWidgets: 0,
      telegramActions: 0,
      notificationChannels: 0,
    });

    await ctx.fiber.dispose();
  });

  it('scaffolds a valid standalone OOP plugin file via PluginManagerService.scaffoldPlugin and loads it', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(ExtensionRegistryService);
    await ctx.use(PluginManagerService, { pluginsDir: path.join(dir, 'plugins') });

    const created = ctx.plugins.scaffoldPlugin('my-cool-mod');
    expect(fs.existsSync(created.filePath)).toBe(true);
    const source = fs.readFileSync(created.filePath, 'utf8');
    expect(source).toContain('export default class MyCoolModPlugin');
    expect(source).toContain('registerChatCommand');
    expect(source).toContain('registerWebWidget');

    // Must load cleanly even from a temp directory outside node_modules
    await ctx.plugins.discoverAndLoad();
    const loaded = ctx.plugins.list().find((p) => p.id === 'my-cool-mod');
    expect(loaded?.enabled).toBe(true);
    expect(ctx.extensions.findChatCommand('!my-cool-mod')).toBeDefined();
    expect(ctx.extensions.listWebWidgets()).toHaveLength(1);
    expect(ctx.extensions.listTelegramActions()).toHaveLength(1);

    await ctx.fiber.dispose();
  });
});

describe('Multi-mode Setup Wizard (Presets + Localhost WebSetupServer)', () => {
  it('applies presets and persists via WebSetupServer with CSRF protection', async () => {
    const dir = makeTempDir();
    let completedProfile = '';

    const server = new WebSetupServer({
      dataDir: dir,
      port: 0,
      onCompleted: (res) => {
        completedProfile = res.profile;
      },
    });
    const url = await server.start();

    try {
      const pageResp = await fetch(`${url}/`);
      expect(pageResp.status).toBe(200);
      const html = await pageResp.text();
      expect(html).toContain('meta name="color-scheme" content="light dark"');
      expect(html).toContain('.input[aria-invalid="true"]');
      expect(html).toContain('focusInvalid(form)');

      const csrfMatch = html.match(/const CSRF = "([^"]+)"/);
      expect(csrfMatch?.[1]).toBeTruthy();
      const csrfToken = csrfMatch![1];

      // Missing/bad CSRF is rejected
      const badCsrf = await fetch(`${url}/api/save`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ csrfToken: 'wrong', input: { preset: 'quick' } }),
      });
      expect(badCsrf.status).toBe(403);

      // Valid submission saves settings.yaml, .credentials.yaml, and profiles/shop/pkh.patch.yaml
      const saveResp = await fetch(`${url}/api/save`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          csrfToken,
          input: {
            preset: 'full-shop',
            profile: 'shop',
            telegramToken: '123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi',
            webEnabled: true,
            webPort: 8899,
            webToken: 'dash-secret-123',
            strictPluginIntegrity: true,
          },
        }),
      });
      expect(saveResp.status).toBe(200);
      const savedJson = (await saveResp.json()) as {
        ok: boolean;
        result: { ownerCode: string; profilePatchPath?: string };
      };
      expect(savedJson.ok).toBe(true);
      expect(savedJson.result.ownerCode).toBeTruthy();
      expect(savedJson.result.profilePatchPath).toBeTruthy();
      expect(completedProfile).toBe('shop');

      const mgr = new YamlConfigManager(dir, 'shop');
      const loaded = mgr.load({ includeEnv: false });
      expect(loaded.plugins.strict_integrity).toBe(true);
      expect(loaded.web.port).toBe(8899);
      expect(loaded.web.token).toBe('dash-secret-123');
      expect(SetupPresetCatalog.PRESETS.length).toBeGreaterThanOrEqual(4);
    } finally {
      await server.stop();
    }
  });
});
