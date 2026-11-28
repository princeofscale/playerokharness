import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Context, Service, type Component, type Fiber } from 'cordis';
import type { z } from 'zod';
import type {
  ExternalPluginMeta,
  LoadedPluginRecord,
  PluginCheckResult,
  PluginIntegrityResult,
} from '../types/models.js';
import {
  baselinePluginIntegrity,
  forgetPluginIntegrity,
  hashPluginFile,
  PLUGIN_INTEGRITY_MANIFEST_PATH,
  readPluginIntegrityManifest,
  recordPluginIntegrity,
  verifyPluginIntegrity as verifyIntegrityOnDisk,
} from './plugin-integrity.js';
import { PluginPermissionError, PluginSandbox } from './plugin-sandbox.js';
import { createIpcPluginComponent } from './plugin-ipc.js';
import { assertNoSymlinks, PluginSubprocessVerifier, safePluginId } from './plugin-verifier.js';

export { PluginPermissionError };

export interface PluginManagerConfig {
  pluginsDir?: string;
  isolateUntrusted?: boolean;
}

export interface ExternalPluginModule {
  meta?: Partial<ExternalPluginMeta>;
  Config?: z.ZodType<any>;
  default?: Component;
  apply?: (ctx: Context, config?: unknown) => void | Promise<void>;
  inject?: string[];
  name?: string;
}

export class PluginConfigValidationError extends Error {
  constructor(pluginId: string, details: string) {
    super(`Некорректная конфигурация плагина «${pluginId}»: ${details}`);
    this.name = 'PluginConfigValidationError';
  }
}

interface ManagedPluginEntry {
  record: LoadedPluginRecord;
  component: Component | null;
  configSchema?: z.ZodType<any>;
  trusted: boolean;
  isolated?: boolean;
  fiber: Fiber | null;
}

const isClassComponent = (value: unknown): boolean =>
  typeof value === 'function' && /^class\b/.test(Function.prototype.toString.call(value));

export class PluginManagerService extends Service {
  static provide = 'plugins';
  static inject = ['storage'];

  public readonly pluginsDir: string;
  public readonly backupDir: string;
  /** `bot_data/plugin_integrity.json` — the operator-visible pin of every plugin hash. */
  public readonly integrityManifestPath: string;
  private readonly log;
  private readonly entries = new Map<string, ManagedPluginEntry>();
  private readonly sandbox = new PluginSandbox();
  private readonly verifier: PluginSubprocessVerifier;
  private readonly isolateUntrustedOverride?: boolean;

  constructor(ctx: Context, config: PluginManagerConfig = {}) {
    super(ctx, 'plugins');
    this.log = ctx.logger('plugins');
    this.isolateUntrustedOverride = config.isolateUntrusted;
    this.pluginsDir = config.pluginsDir
      ? path.resolve(config.pluginsDir)
      : ctx.storage.resolvePath('plugins');
    this.backupDir = ctx.storage.resolvePath('bot_data/.plugins_backup');
    this.integrityManifestPath = ctx.storage.resolvePath(PLUGIN_INTEGRITY_MANIFEST_PATH);
    this.verifier = new PluginSubprocessVerifier(this.backupDir);

    ctx.effect(() => {
      return async () => {
        for (const entry of this.entries.values()) {
          if (entry.fiber) {
            await entry.fiber.dispose();
            entry.fiber = null;
            entry.record.enabled = false;
          }
        }
      };
    }, 'plugins:disposeAll');
  }

  public list(): LoadedPluginRecord[] {
    return Array.from(this.entries.values()).map((e) => ({ ...e.record }));
  }

  public get(id: string): LoadedPluginRecord | null {
    const entry = this.entries.get(id);
    return entry ? { ...entry.record } : null;
  }

  public isTrusted(id: string): boolean {
    const trusted = this.ctx.storage.getConfig().plugins.trusted;
    return trusted.includes(id) || trusted.includes('*');
  }

  public isStrictIntegrity(): boolean {
    const envVal = (process.env.PKH_PLUGINS_STRICT_INTEGRITY ?? '').trim().toLowerCase();
    if (envVal === '1' || envVal === 'true' || envVal === 'yes' || envVal === 'on') return true;
    if (envVal === '0' || envVal === 'false' || envVal === 'no' || envVal === 'off') return false;
    return Boolean(this.ctx.storage.getConfig().plugins.strict_integrity);
  }

  /**
   * Generates a ready-to-run OOP plugin file extending `BasePlugin` inside `pluginsDir`.
   */
  public scaffoldPlugin(rawName: string): { id: string; filePath: string } {
    fs.mkdirSync(this.pluginsDir, { recursive: true });
    const id = safePluginId(rawName);
    const className =
      id
        .split(/[_-]+/)
        .filter(Boolean)
        .map((part) => part[0].toUpperCase() + part.slice(1))
        .join('') + 'Plugin';
    const filePath = path.join(this.pluginsDir, `${id}.mjs`);
    if (fs.existsSync(filePath)) {
      throw new Error(`Плагин «${id}» уже существует: ${filePath}`);
    }
    const template = `// Автономный OOP-плагин для PlayerOK Harness (работает из любой директории --data-dir).
// Для TypeScript / workspace-плагинов можно также наследоваться от BasePlugin из '@pkh/core'.

export const meta = {
  id: ${JSON.stringify(id)},
  name: ${JSON.stringify(className)},
  version: '1.0.0',
  description: 'Пользовательский OOP-плагин для PlayerOK Harness',
};

export default class ${className} {
  static meta = meta;
  static inject = ['storage', 'extensions'];

  constructor(ctx, config = {}) {
    this.ctx = ctx;
    this.config = { greeting: 'Привет от плагина ${id}!', ...config };
    this.log = ctx.logger('plugin.${id}');
    this.onStart();
  }

  onStart() {
    this.log.info('Плагин ${id} запущен');
    const ext = this.ctx.get('extensions', false);
    if (!ext) return;

    // 1. Пользовательская чат-команда для покупателей
    ext.registerChatCommand(this.ctx, {
      pluginId: meta.id,
      trigger: '!${id}',
      description: 'Ответ от плагина ${id}',
      handler: async ({ reply }) => {
        await reply(this.config.greeting);
      },
    });

    // 2. Виджет для веб-дашборда (/ и /api/widgets)
    ext.registerWebWidget(this.ctx, {
      pluginId: meta.id,
      id: 'status',
      title: '${className}',
      render: () => ({
        summary: this.config.greeting,
        metrics: { status: 'active' },
      }),
    });

    // 3. Кнопка действия в Telegram-панели («Расширения»)
    ext.registerTelegramAction(this.ctx, {
      pluginId: meta.id,
      id: 'ping',
      label: '🧩 ${className}: статус',
      execute: () => '✅ Плагин ${id} активен: ' + this.config.greeting,
    });
  }
}
`;
    fs.writeFileSync(filePath, template, 'utf8');
    this.recordIntegrityHash(id, filePath);
    return { id, filePath };
  }

  private detectIntegrityMismatch(
    id: string,
    entryFile: string,
  ): { expected: string; actual: string } | null {
    try {
      const manifest = readPluginIntegrityManifest(this.integrityManifestPath);
      const entry = manifest.plugins[id];
      if (!entry) return null;
      const digest = hashPluginFile(entryFile);
      if (digest.sha256 === entry.sha256) return null;
      return { expected: entry.sha256, actual: digest.sha256 };
    } catch {
      return null;
    }
  }

  private loadPluginConfig(id: string, schema?: z.ZodType<any>): unknown {
    const cfgPath = this.ctx.storage.resolvePath(`bot_settings/plugins/${id}.json`);
    let raw: unknown = {};
    if (fs.existsSync(cfgPath)) {
      try {
        raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      } catch (err) {
        throw new PluginConfigValidationError(
          id,
          `некорректный JSON в ${cfgPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (!schema) return raw;
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ');
      throw new PluginConfigValidationError(id, details);
    }
    return parsed.data;
  }

  public async register(
    meta: ExternalPluginMeta,
    component: Component,
    sourcePath = 'builtin',
    options: { trusted?: boolean; configSchema?: z.ZodType<any> } = {},
  ): Promise<LoadedPluginRecord> {
    const record: LoadedPluginRecord = {
      id: meta.id,
      meta,
      enabled: false,
      sourcePath,
    };
    const trusted = options.trusted ?? (sourcePath === 'builtin' || this.isTrusted(meta.id));
    this.entries.set(meta.id, {
      record,
      component,
      configSchema: options.configSchema,
      trusted,
      fiber: null,
    });

    const disabled = this.ctx.storage.getDisabledModules();
    if (!disabled.includes(meta.id)) {
      await this.enable(meta.id, false);
    }
    return { ...record };
  }

  private async importPluginFile(
    id: string,
    entryFile: string,
    bustCache = false,
  ): Promise<LoadedPluginRecord> {
    const disabled = this.ctx.storage.getDisabledModules();
    const url = pathToFileURL(entryFile).href + (bustCache ? `?t=${Date.now()}` : '');

    try {
      const mod = (await import(url)) as ExternalPluginModule;
      const defaultMeta =
        mod.default && typeof mod.default === 'function'
          ? ((mod.default as unknown as { meta?: Partial<ExternalPluginMeta> }).meta ?? undefined)
          : undefined;
      const mergedMeta = mod.meta ?? defaultMeta;

      const component: Component | null =
        mod.default ??
        (typeof mod.apply === 'function'
          ? ({
              name: mergedMeta?.name ?? mod.name ?? id,
              inject: mod.inject,
              apply: (c: Context, cfg: unknown) => mod.apply!(c, cfg),
            } as unknown as Component)
          : null);

      if (!component) {
        throw new Error('Plugin must export default component/class or apply(ctx) function');
      }

      const meta: ExternalPluginMeta = {
        id,
        name: mergedMeta?.name ?? mod.name ?? id,
        version: mergedMeta?.version ?? '1.0.0',
        description: mergedMeta?.description ?? '',
        authors: mergedMeta?.authors ?? '',
        links: mergedMeta?.links ?? '',
        prefix: mergedMeta?.prefix ?? `[${id}]`,
      };

      const record: LoadedPluginRecord = {
        id,
        meta,
        enabled: false,
        sourcePath: entryFile,
      };
      this.entries.set(id, {
        record,
        component,
        configSchema: mod.Config,
        trusted: this.isTrusted(id),
        fiber: null,
      });

      if (!disabled.includes(id)) {
        await this.enable(id, false);
      } else {
        this.log.info(`Плагин ${meta.name} выключен в настройках — пропускаю`);
      }
      return { ...record };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const trace = err instanceof Error ? err.stack || message : message;
      this.log.error(`Ошибка загрузки плагина ${id}: ${message}`);
      this.ctx.get('bootReport', false)?.addError(id, 'load', trace);
      const failedRecord: LoadedPluginRecord = {
        id,
        meta: { id, name: id, version: '—' },
        enabled: false,
        sourcePath: entryFile,
        error: message,
      };
      this.entries.set(id, {
        record: failedRecord,
        component: null,
        trusted: false,
        fiber: null,
      });
      return failedRecord;
    }
  }

  public async discoverAndLoad(): Promise<LoadedPluginRecord[]> {
    fs.mkdirSync(this.pluginsDir, { recursive: true });
    const dirEntries = fs.readdirSync(this.pluginsDir, { withFileTypes: true });

    for (const dirent of dirEntries) {
      if (dirent.name.startsWith('.') || dirent.name === 'node_modules') continue;

      if (dirent.isSymbolicLink()) {
        const id = dirent.name.replace(/\.(mjs|js)$/, '');
        const linkPath = path.join(this.pluginsDir, dirent.name);
        const message = `Symlinks are forbidden in plugin directory: ${linkPath}`;
        this.log.error(`Плагин «${id}» отклонён (symlink check): ${message}`);
        this.ctx.get('bootReport', false)?.addError(id, 'load', message);
        this.entries.set(id, {
          record: { id, meta: { id, name: id, version: '—' }, enabled: false, sourcePath: linkPath, error: message },
          component: null,
          trusted: false,
          fiber: null,
        });
        continue;
      }

      let entryFile: string | null = null;
      let id: string;

      if (dirent.isDirectory()) {
        id = dirent.name;
        for (const candidate of ['index.mjs', 'index.js']) {
          const full = path.join(this.pluginsDir, dirent.name, candidate);
          if (fs.existsSync(full)) {
            entryFile = full;
            break;
          }
        }
      } else if (dirent.isFile() && /\.(mjs|js)$/.test(dirent.name)) {
        id = dirent.name.replace(/\.(mjs|js)$/, '');
        entryFile = path.join(this.pluginsDir, dirent.name);
      } else {
        continue;
      }

      if (!entryFile || this.entries.has(id)) continue;

      try {
        assertNoSymlinks(path.join(this.pluginsDir, dirent.name));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.log.error(`Плагин «${id}» отклонён (symlink check): ${message}`);
        this.ctx.get('bootReport', false)?.addError(id, 'load', message);
        this.entries.set(id, {
          record: { id, meta: { id, name: id, version: '—' }, enabled: false, sourcePath: entryFile, error: message },
          component: null,
          trusted: false,
          fiber: null,
        });
        continue;
      }

      this.pinIntegrityBaseline(id, entryFile);

      const mismatch = this.detectIntegrityMismatch(id, entryFile);
      if (mismatch && this.isStrictIntegrity()) {
        const short = (hash: string): string => `${hash.slice(0, 12)}…`;
        const message = `Загрузка плагина «${id}» заблокирована (strict_integrity): sha256 ${short(mismatch.expected)} → ${short(mismatch.actual)}`;
        const trace = [
          `Целостность плагина «${id}» нарушена: хэш файла не совпадает с зафиксированным в манифесте.`,
          `  файл:       ${entryFile}`,
          `  ожидалось:  ${mismatch.expected}`,
          `  фактически: ${mismatch.actual}`,
          `  манифест:   ${this.integrityManifestPath}`,
          'Режим strict_integrity активен — выполнение плагина заблокировано.',
        ].join('\n');
        this.log.error(message);
        this.ctx.get('bootReport', false)?.addError(id, 'load', trace, message);
        this.entries.set(id, {
          record: {
            id,
            meta: { id, name: id, version: '—' },
            enabled: false,
            sourcePath: entryFile,
            error: message,
          },
          component: null,
          trusted: false,
          fiber: null,
        });
        continue;
      }

      await this.importPluginFile(id, entryFile);
    }

    this.verifyPluginIntegrity();
    return this.list();
  }

  public verifyRequiredPlugins(): void {
    const required = this.ctx.storage.getConfig().plugins.required;
    const problems: string[] = [];

    for (const id of required) {
      const entry = this.entries.get(id);
      if (!entry) {
        problems.push(`${id}: плагин не найден в ${this.pluginsDir}`);
      } else if (entry.record.error) {
        problems.push(`${id}: ${entry.record.error}`);
      } else if (!entry.record.enabled) {
        problems.push(`${id}: плагин не активен`);
      }
    }

    if (problems.length > 0) {
      throw new Error(`Не загружены обязательные плагины: ${problems.join(' | ')}`);
    }
  }

  public checkPluginFile(filePath: string, timeoutMs = 15_000): Promise<PluginCheckResult> {
    return this.verifier.verify(filePath, timeoutMs);
  }

  public verifyPluginIntegrity(): PluginIntegrityResult[] {
    let results: PluginIntegrityResult[];
    try {
      results = verifyIntegrityOnDisk({
        pluginsDir: this.pluginsDir,
        manifestPath: this.integrityManifestPath,
      });
    } catch (err) {
      this.log.warn(
        `Не удалось проверить целостность плагинов: ${err instanceof Error ? err.message : String(err)}`,
      );
      return [];
    }

    const short = (hash: string | null): string => (hash ? `${hash.slice(0, 12)}…` : '—');

    for (const result of results) {
      if (result.state === 'mismatch') {
        const text = `Файл плагина «${result.id}» изменён после установки (sha256 ${short(result.expected)} → ${short(result.actual)})`;
        const trace = [
          `Целостность плагина «${result.id}» нарушена: хэш файла не совпадает с зафиксированным в манифесте.`,
          `  файл:       ${result.path ?? '—'}`,
          `  ожидалось:  ${result.expected ?? '—'}`,
          `  фактически: ${result.actual ?? '—'}`,
          `  манифест:   ${this.integrityManifestPath}`,
          'Загрузка плагина не блокируется, но файл мог быть подменён — проверьте его источник.',
        ].join('\n');
        this.log.warn(`${text}. Загрузка не блокируется, проверьте источник файла.`);
        this.ctx.get('bootReport', false)?.addError(result.id, 'load', trace, text);
      } else if (result.state === 'missing') {
        this.log.warn(
          `Файл плагина «${result.id}» исчез с диска, хотя его хэш зафиксирован в манифесте`,
        );
      } else if (result.state === 'unknown') {
        this.log.info(
          `Плагин «${result.id}» не имеет зафиксированного хэша — baseline будет записан при следующей загрузке`,
        );
      }
    }

    return results;
  }

  private pinIntegrityBaseline(id: string, filePath: string): void {
    this.safeIntegrityWrite(id, () =>
      baselinePluginIntegrity(this.integrityManifestPath, id, filePath),
    );
  }

  private recordIntegrityHash(id: string, filePath: string): void {
    this.safeIntegrityWrite(id, () =>
      recordPluginIntegrity(this.integrityManifestPath, id, filePath),
    );
  }

  private forgetIntegrityHash(id: string): void {
    this.safeIntegrityWrite(id, () => forgetPluginIntegrity(this.integrityManifestPath, id));
  }

  private safeIntegrityWrite(id: string, action: () => unknown): void {
    try {
      action();
    } catch (err) {
      this.log.warn(
        `Не удалось обновить манифест целостности плагина ${id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  public async installPluginFile(
    filename: string,
    content: Buffer | string,
  ): Promise<{ id: string; check: PluginCheckResult; record?: LoadedPluginRecord }> {
    if (!/\.(mjs|js)$/i.test(filename)) {
      throw new Error('Поддерживаются только файлы плагинов .mjs или .js');
    }

    fs.mkdirSync(this.pluginsDir, { recursive: true });
    fs.mkdirSync(this.backupDir, { recursive: true });

    const id = safePluginId(filename);
    const ext = filename.toLowerCase().endsWith('.js') ? '.js' : '.mjs';
    const destPath = path.join(this.pluginsDir, `${id}${ext}`);
    const backupPath = path.join(this.backupDir, `${id}.mjs`);

    const existed = fs.existsSync(destPath);
    if (existed) {
      fs.copyFileSync(destPath, backupPath);
    }

    const prevEntry = this.entries.get(id);
    if (prevEntry?.fiber) {
      await prevEntry.fiber.dispose();
      prevEntry.fiber = null;
      prevEntry.record.enabled = false;
    }

    fs.writeFileSync(destPath, content);
    const check = await this.checkPluginFile(destPath);

    if (check.status !== 'ok') {
      if (existed && fs.existsSync(backupPath)) {
        fs.copyFileSync(backupPath, destPath);
        this.recordIntegrityHash(id, destPath);
        await this.importPluginFile(id, destPath, true);
      } else {
        fs.rmSync(destPath, { force: true });
        this.forgetIntegrityHash(id);
      }
      return { id, check };
    }

    if (fs.existsSync(backupPath)) {
      fs.rmSync(backupPath, { force: true });
    }

    this.recordIntegrityHash(id, destPath);
    this.setPersistedDisabled(id, false);
    const record = await this.importPluginFile(id, destPath, true);
    return { id, check, record };
  }

  public async removePlugin(id: string): Promise<boolean> {
    const entry = this.entries.get(id);
    if (entry?.fiber) {
      await entry.fiber.dispose();
    }
    this.entries.delete(id);
    this.forgetIntegrityHash(id);
    this.setPersistedDisabled(id, false);

    const candidates = [
      path.join(this.pluginsDir, `${id}.mjs`),
      path.join(this.pluginsDir, `${id}.js`),
      path.join(this.pluginsDir, id),
    ].map((candidate) => path.resolve(candidate));
    const insidePluginsDir = (candidate: string): boolean =>
      candidate === this.pluginsDir || candidate.startsWith(`${this.pluginsDir}${path.sep}`);

    let removed = false;
    for (const candidate of candidates) {
      if (!insidePluginsDir(candidate)) continue;
      if (fs.existsSync(candidate)) {
        fs.rmSync(candidate, { recursive: true, force: true });
        removed = true;
      }
    }
    return removed || Boolean(entry);
  }

  private isIsolateUntrusted(): boolean {
    if (this.isolateUntrustedOverride !== undefined) return this.isolateUntrustedOverride;
    try {
      return Boolean(this.ctx.storage.getConfig().plugins.isolate_untrusted);
    } catch {
      return false;
    }
  }

  private wrapWithPermissions(
    id: string,
    component: Component,
    trusted: boolean,
    entry?: ManagedPluginEntry,
  ): Component {
    if (trusted) return component;
    const useIpc =
      Boolean(entry?.isolated || this.isIsolateUntrusted()) &&
      Boolean(entry?.record.sourcePath && entry.record.sourcePath !== 'builtin');
    if (useIpc && entry) {
      return createIpcPluginComponent(id, entry.record.sourcePath, {
        onUnexpectedExit: (code, signal, stderr) => {
          entry.record.enabled = false;
          entry.record.error = `IPC process exited (${code ?? signal ?? 'unknown'})`;
          this.log.error(`IPC-плагин «${id}» аварийно завершился: ${entry.record.error}`);
          if (stderr) this.log.debug(stderr.slice(-300));
        },
      });
    }
    const raw = component as Component.Object &
      Component.Function & { inject?: string[]; name?: string };
    const rootStorage = this.ctx.storage;
    return {
      name: raw.name ?? id,
      inject: raw.inject,
      apply: (childCtx: Context, cfg: unknown) => {
        const restrictedCtx = this.sandbox.createRestrictedContext(id, childCtx, rootStorage);
        if (isClassComponent(component)) {
          const Ctor = component as unknown as new (ctx: Context, cfg: unknown) => unknown;
          new Ctor(restrictedCtx, cfg);
          return;
        }
        if (typeof component === 'function') {
          return (component as (ctx: Context, cfg: unknown) => unknown)(restrictedCtx, cfg);
        }
        return (component as Component.Object).apply(restrictedCtx, cfg);
      },
    };
  }

  public async enable(id: string, persist = true): Promise<boolean> {
    const entry = this.entries.get(id);
    if (!entry || !entry.component) return false;
    if (entry.record.enabled && entry.fiber) return true;

    try {
      const validatedConfig = this.loadPluginConfig(id, entry.configSchema);
      const wrapped = this.wrapWithPermissions(
        id,
        entry.component,
        entry.trusted || this.isTrusted(id),
        entry,
      );
      const fiber = this.ctx.use(wrapped, validatedConfig);
      await fiber;
      entry.fiber = fiber;
      entry.record.enabled = true;
      entry.record.error = undefined;

      if (persist) {
        this.setPersistedDisabled(id, false);
      }

      this.log.info(
        `Плагин ${entry.record.meta.name} v${entry.record.meta.version} включён (${entry.trusted ? 'trusted' : 'restricted'})`,
      );
      await this.ctx.parallel('bot/module-enabled', { ...entry.record });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const trace = err instanceof Error ? err.stack || message : message;
      entry.record.error = message;
      this.log.error(`Не удалось включить плагин ${id}: ${message}`);
      this.ctx.get('bootReport', false)?.addError(id, 'start', trace);
      return false;
    }
  }

  public async disable(id: string, persist = true): Promise<boolean> {
    const entry = this.entries.get(id);
    if (!entry) return false;

    if (entry.fiber) {
      await entry.fiber.dispose();
      entry.fiber = null;
    }
    entry.record.enabled = false;

    if (persist) {
      this.setPersistedDisabled(id, true);
    }

    this.log.info(`Плагин ${entry.record.meta.name} выключен`);
    await this.ctx.parallel('bot/module-disabled', { ...entry.record });
    return true;
  }

  private setPersistedDisabled(id: string, disabled: boolean): void {
    this.ctx.storage.update<string[]>('disabled_modules', (current) => {
      const has = current.includes(id);
      if (disabled && !has) return [...current, id];
      if (!disabled && has) return current.filter((x) => x !== id);
      return current;
    });
  }
}
