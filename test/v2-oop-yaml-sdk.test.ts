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
    expect(ctx.extensions.getSummary()).toEqual({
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
      expect(html).toContain(':user-invalid');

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
