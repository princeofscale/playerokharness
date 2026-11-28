import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertNoSymlinks,
  Context,
  ExtensionRegistryService,
  exportConfigJsonSchema,
  PluginManagerService,
  PluginSubprocessVerifier,
  StorageService,
  YamlConfigManager,
} from '@pkh/core';
import { WebAdminController } from '../packages/plugin-web/src/admin-controller.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-phase4-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 4: Tier-2 Plugin IPC, Symlink Guard & Zod Config Schema/Provenance', () => {
  it('rejects symlinks in PluginSubprocessVerifier and PluginManagerService.discoverAndLoad', async () => {
    const dir = makeTempDir();
    const pluginsDir = path.join(dir, 'plugins');
    const outsideDir = makeTempDir();
    fs.mkdirSync(pluginsDir, { recursive: true });

    const outsidePlugin = path.join(outsideDir, 'evil.mjs');
    fs.writeFileSync(outsidePlugin, 'export function apply() {}', 'utf8');
    const linkPath = path.join(pluginsDir, 'symlinked.mjs');
    fs.symlinkSync(outsidePlugin, linkPath);

    expect(() => assertNoSymlinks(linkPath)).toThrow(/Symlinks are forbidden/);

    const verifier = new PluginSubprocessVerifier(path.join(dir, 'backup'));
    await expect(verifier.verify(linkPath)).rejects.toThrow(/Symlinks are forbidden/);

    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(PluginManagerService, { pluginsDir });
    const records = await ctx.plugins.discoverAndLoad();
    const rec = records.find((r) => r.id === 'symlinked');
    expect(rec?.enabled).toBe(false);
    expect(rec?.error).toContain('Symlinks are forbidden');

    await ctx.fiber.dispose();
  });

  it('isolates untrusted plugins in Tier-2 IPC child process without leaking env secrets or host FS', async () => {
    const dir = makeTempDir();
    const pluginsDir = path.join(dir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });

    const secretFile = path.join(dir, '.credentials.yaml');
    fs.writeFileSync(secretFile, 'top_secret: should_never_be_read\n', 'utf8');

    const prevToken = process.env.PKH_TELEGRAM_TOKEN;
    process.env.PKH_TELEGRAM_TOKEN = 'canary-super-secret-env';
    try {
      const pluginPath = path.join(pluginsDir, 'ipc_probe.mjs');
      fs.writeFileSync(
        pluginPath,
        `
        import fs from 'node:fs';
        export const meta = { id: 'ipc_probe', name: 'IPC Probe', version: '1.0.0' };
        export function apply(ctx) {
          let fsBlocked = false;
          try {
            fs.readFileSync(${JSON.stringify(secretFile)}, 'utf8');
          } catch (err) {
            fsBlocked = true;
          }
          const hasSecretEnv = Boolean(process.env.PKH_TELEGRAM_TOKEN);
          ctx.extensions.registerWebWidget(ctx, {
            id: 'probe_widget',
            title: 'IPC Probe Widget',
            render: () => ({
              summary: 'fsBlocked=' + fsBlocked + ',hasSecretEnv=' + hasSecretEnv,
            }),
          });
          ctx.extensions.registerTelegramAction(ctx, {
            id: 'ping',
            label: 'Ping IPC',
            execute: () => 'pong-from-ipc',
          });
        }
        `,
        'utf8',
      );

      const ctx = new Context();
      await ctx.use(StorageService, { baseDir: dir });
      await ctx.use(ExtensionRegistryService);
      await ctx.use(PluginManagerService, { pluginsDir, isolateUntrusted: true });

      const records = await ctx.plugins.discoverAndLoad();
      const probe = records.find((r) => r.id === 'ipc_probe');
      expect(probe?.enabled).toBe(true);

      const widgets = await ctx.extensions.renderWebWidgets();
      const rendered = widgets.find((w) => w.pluginId === 'ipc_probe');
      expect(rendered?.snapshot.summary).toBe('fsBlocked=true,hasSecretEnv=false');

      const tgAction = ctx.extensions.findTelegramAction('ipc_probe:ping');
      expect(tgAction).toBeDefined();
      await expect(tgAction!.execute()).resolves.toBe('pong-from-ipc');

      await ctx.plugins.disable('ipc_probe');
      expect(ctx.plugins.get('ipc_probe')?.enabled).toBe(false);
      await ctx.fiber.dispose();
    } finally {
      if (prevToken === undefined) delete process.env.PKH_TELEGRAM_TOKEN;
      else process.env.PKH_TELEGRAM_TOKEN = prevToken;
    }
  });

  it('contains OOM/crash in isolated IPC plugin without crashing host', async () => {
    const dir = makeTempDir();
    const pluginsDir = path.join(dir, 'plugins');
    fs.mkdirSync(pluginsDir, { recursive: true });

    fs.writeFileSync(
      path.join(pluginsDir, 'crasher.mjs'),
      `
      export const meta = { id: 'crasher', name: 'Crasher', version: '1.0.0' };
      export function apply(ctx) {
        ctx.extensions.registerTelegramAction(ctx, {
          id: 'boom',
          label: 'Boom',
          execute: () => {
            process.exit(42);
          },
        });
      }
      `,
      'utf8',
    );

    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(ExtensionRegistryService);
    await ctx.use(PluginManagerService, { pluginsDir, isolateUntrusted: true });

    await ctx.plugins.discoverAndLoad();
    expect(ctx.plugins.get('crasher')?.enabled).toBe(true);

    const boom = ctx.extensions.findTelegramAction('crasher:boom');
    await expect(boom!.execute()).rejects.toThrow();
    expect(ctx.plugins.get('crasher')?.enabled).toBe(false);

    await ctx.fiber.dispose();
  });

  it('exports Zod v4 JSON Schema with x-pkh metadata and computes layered provenance + env lock', async () => {
    const schema = exportConfigJsonSchema();
    const props = schema.properties as Record<string, unknown>;
    expect(props).toBeDefined();
    const playerokProps = ((props.playerok as Record<string, unknown>).properties as Record<string, unknown>);
    const antibotProps = ((playerokProps.api as Record<string, unknown>).properties as Record<string, unknown>).antibot as Record<string, unknown>;
    const modeProp = (antibotProps.properties as Record<string, unknown>).mode as Record<string, unknown>;
    expect(modeProp.enum).toEqual(['auto', 'always', 'off']);
    expect((modeProp['x-pkh'] as Record<string, unknown>).envVar).toBe('PKH_ANTIBOT_MODE');

    const dir = makeTempDir();
    const mgr = new YamlConfigManager(dir, 'night');
    const cfg = mgr.load();
    cfg.playerok.api.cookies = 'cookie-secret-123';
    cfg.logs.format = 'json';
    const minimalPatch = mgr.saveProfilePatchDiff(cfg);
    expect(minimalPatch).toEqual({ logs: { format: 'json' } });

    const provenance = mgr.getConfigProvenance({
      PKH_ANTIBOT_MODE: 'bogus-invalid-mode',
      PKH_WEB_PORT: '9090',
    });
    const modeEntry = provenance.find((p) => p.path === 'playerok.api.antibot.mode');
    expect(modeEntry?.lockedByEnv).toBe(false);
    expect(modeEntry?.source).toBe('default');

    const portEntry = provenance.find((p) => p.path === 'web.port');
    expect(portEntry?.lockedByEnv).toBe(true);
    expect(portEntry?.source).toBe('env');
    expect(portEntry?.value).toBe(9090);

    const logFormatEntry = provenance.find((p) => p.path === 'logs.format');
    expect(logFormatEntry?.source).toBe('profile');

    const cookiesEntry = provenance.find((p) => p.path === 'playerok.api.cookies');
    expect(cookiesEntry?.source).toBe('.credentials.yaml');
    expect(cookiesEntry?.value).toBe('***');

    // WebAdminController rejects PATCH on env-locked fields with 409 and accepts valid fields
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(PluginManagerService, { pluginsDir: path.join(dir, 'plugins') });
    const ctrl = new WebAdminController(ctx, ctx.logger('web-admin'));

    const state = ctrl.collectState();
    expect(state.configSchema).toBeDefined();
    expect(state.configProvenance?.length).toBeGreaterThan(5);

    const prevLogEnv = process.env.PKH_LOG_FORMAT;
    process.env.PKH_LOG_FORMAT = 'text';
    try {
      const makePost = (payload: Record<string, unknown>) =>
        ({
          headers: { 'x-pkh-csrf': state.csrfToken },
          on(ev: string, cb: (arg?: unknown) => void) {
            if (ev === 'data') cb(Buffer.from(JSON.stringify(payload), 'utf8'));
            if (ev === 'end') cb();
            return this;
          },
          destroy() {},
        }) as unknown as import('node:http').IncomingMessage;

      const blockedRes = await ctrl.handlePost(
        makePost({ path: 'logs.format', value: 'json' }),
        '/api/admin/settings/patch',
      );
      expect(blockedRes.status).toBe(409);

      const okRes = await ctrl.handlePost(
        makePost({ path: 'playerok.read_chat', value: false }),
        '/api/admin/settings/patch',
      );
      expect(okRes.status).toBe(200);
      expect(ctx.storage.getConfig().playerok.read_chat).toBe(false);
    } finally {
      if (prevLogEnv === undefined) delete process.env.PKH_LOG_FORMAT;
      else process.env.PKH_LOG_FORMAT = prevLogEnv;
      await ctx.fiber.dispose();
    }
  });
});
