import fs from 'node:fs';
import path from 'node:path';
import { Context, Service } from 'cordis';
import { z } from 'zod';
import {
  AccessRequestsSchema,
  AutoDeliveriesSchema,
  BlacklistSettingsSchema,
  BootMarkerSchema,
  BotConfigSchema,
  BumpedItemsSchema,
  CachedOrdersSchema,
  ChatAdminMetaMapSchema,
  CustomCommandsSchema,
  DataReplacementSchema,
  DEFAULT_CONFIG,
  DEFAULT_MESSAGES,
  FastRepliesSchema,
  IdempotencyStoreSchema,
  IncludeExcludeSchema,
  MessagesSettingsSchema,
  OwnerLinkSchema,
  type AccessRequests,
  type AutoDeliveryRule,
  type BlacklistSettings,
  type BootMarker,
  type BotConfig,
  type BoundItem,
  type BumpedItems,
  type CachedOrders,
  type ChatAdminMetaMap,
  type CustomCommandsSettings,
  type DataReplacementRule,
  type FastReply,
  type IdempotencyStore,
  type IncludeExcludeSettings,
  type MessagesSettings,
  type OwnerLink,
} from '../schemas/settings.js';
import { rebindInObject } from '../utils/bindings.js';
import {
  stripEnvOwnedFromConfig,
  stripSecretsFromConfig,
  YamlConfigManager,
} from '../config/yaml-config-manager.js';
import {
  JsonStoreRepository,
  readJsonSafe,
  writeJsonAtomic,
  type StoreCacheMetrics,
} from '../storage/json-store-repository.js';
import {
  IdempotencyLedger,
  pruneIdempotencyMarkers,
} from '../storage/idempotency-ledger.js';
import {
  SqliteKeyValueBackend,
  type SqliteMigrationReport,
} from '../storage/sqlite-backend.js';

export { pruneIdempotencyMarkers, readJsonSafe, writeJsonAtomic };

export interface StorageConfig {
  baseDir: string;
  /** Optional profile name loaded from `<baseDir>/profiles/<profile>/pkh.patch.yaml`. */
  profile?: string;
  /** Override storage backend (`'json'` | `'sqlite'`). Defaults to `settings.yaml` (`storage.backend`). */
  backend?: 'json' | 'sqlite';
}

export interface StoreSpec<T> {
  name: string;
  relativePath: string;
  schema: z.ZodType<T>;
  defaultValue: () => T;
  restoreMissing: boolean;
  exportable: boolean;
}

const clone = <T>(value: T): T => structuredClone(value);

export const BINDING_STORE_NAMES = [
  'auto_deliveries',
  'data_replacement',
  'auto_bump_items',
  'auto_restore_items',
  'auto_complete_deals',
] as const;

export class StorageService extends Service {
  static provide = 'storage';

  public readonly baseDir: string;
  /** Layered YAML configuration manager (`settings.yaml` + `.credentials.yaml` + `profiles/`). */
  public readonly configManager: YamlConfigManager;
  /** Parsed-store cache metrics (shared with `JsonStoreRepository`). */
  public readonly storeCache: StoreCacheMetrics;

  private readonly jsonRepo = new JsonStoreRepository();
  private readonly idempotency: IdempotencyLedger;
  private readonly specs: Map<string, StoreSpec<unknown>> = new Map();
  private readonly queues: Map<string, Promise<unknown>> = new Map();
  private readonly recoveredStores = new Set<string>();
  private readonly configCache = {
    mtimeNs: 0n,
    size: 0n,
    revision: -1,
    hasValue: false,
    value: null as BotConfig | null,
  };
  private configRevision = 0;
  private sqlite: SqliteKeyValueBackend | null = null;
  private backendType: 'json' | 'sqlite' = 'json';

  constructor(ctx: Context, config: StorageConfig) {
    super(ctx, 'storage');
    this.baseDir = path.resolve(config.baseDir);
    this.configManager = new YamlConfigManager(this.baseDir, config.profile);
    this.storeCache = this.jsonRepo.cacheMetrics;
    this.idempotency = new IdempotencyLedger({
      getIdempotencyStore: () => this.get<IdempotencyStore>('idempotency'),
      updateIdempotencyStore: (updater) => this.update<IdempotencyStore>('idempotency', updater),
      getSqliteBackend: () => this.sqlite,
    });

    this.registerBuiltInStores();

    const envBackend = process.env.PKH_STORAGE_BACKEND;
    const configuredBackend: 'json' | 'sqlite' =
      config.backend ??
      (envBackend === 'sqlite' || envBackend === 'json'
        ? envBackend
        : this.configManager.isConfigured()
          ? this.configManager.load({ includeEnv: false }).storage.backend
          : 'json');

    if (configuredBackend === 'sqlite') {
      this.enableSqliteBackend();
    }

    ctx.effect(() => {
      return () => {
        this.sqlite?.close();
        this.sqlite = null;
      };
    }, 'storage:sqliteClose');
  }

  public getBackendType(): 'json' | 'sqlite' {
    return this.backendType;
  }

  public getSqliteBackend(): SqliteKeyValueBackend | null {
    return this.sqlite;
  }

  public getWalStats(): { busy: number; log: number; checkpointed: number } | null {
    if (!this.sqlite) return null;
    try {
      return this.sqlite.pragmaWalCheckpoint('NOOP');
    } catch {
      return null;
    }
  }

  public checkpointWal(mode: 'NOOP' | 'PASSIVE' | 'TRUNCATE' = 'TRUNCATE'): {
    busy: number;
    log: number;
    checkpointed: number;
  } | null {
    if (!this.sqlite) return null;
    return this.sqlite.pragmaWalCheckpoint(mode);
  }

  public detectNetworkFilesystem(): string | null {
    if (process.platform !== 'linux') return null;
    try {
      const mounts = fs.readFileSync('/proc/mounts', 'utf8').split('\n');
      const target = path.resolve(this.baseDir);
      let bestMount = '';
      let bestType = '';
      for (const line of mounts) {
        if (!line) continue;
        const parts = line.split(' ');
        const mountPoint = parts[1];
        const fsType = parts[2]?.toLowerCase() ?? '';
        if (!mountPoint || !fsType) continue;
        if (
          (target === mountPoint || target.startsWith(mountPoint === '/' ? '/' : `${mountPoint}/`)) &&
          mountPoint.length >= bestMount.length
        ) {
          bestMount = mountPoint;
          bestType = fsType;
        }
      }
      if (/^(nfs|nfs4|cifs|smbfs|smb|fuse\.sshfs|9p)$/.test(bestType)) {
        return bestType;
      }
    } catch {
      // ignore on restricted procfs
    }
    return null;
  }

  public getSqlitePath(): string {
    return this.resolvePath('bot_data/playerok.sqlite');
  }

  public enableSqliteBackend(): SqliteKeyValueBackend {
    if (!this.sqlite) {
      this.sqlite = new SqliteKeyValueBackend(this.getSqlitePath());
      this.backendType = 'sqlite';
      // One-time import of existing JSON files when switching to SQLite WAL
      this.migrateJsonToSqlite(false);
    }
    return this.sqlite;
  }

  public migrateJsonToSqlite(overwrite = false): SqliteMigrationReport {
    const db = this.sqlite ?? new SqliteKeyValueBackend(this.getSqlitePath());
    const shouldClose = !this.sqlite;
    try {
      const entries: Array<{ name: string; filePath: string }> = [];
      for (const [name, spec] of this.specs.entries()) {
        if (name === 'config') continue;
        entries.push({ name, filePath: this.resolvePath(spec.relativePath) });
      }
      return db.importJsonStores(entries, overwrite);
    } finally {
      if (shouldClose) db.close();
    }
  }

  /**
   * Executes a synchronous unit of work inside a SQLite ACID transaction when the SQLite
   * backend is enabled, or runs directly in JSON mode.
   */
  public runTransaction<R>(fn: () => R): R {
    if (this.sqlite) {
      return this.sqlite.runTransaction(fn);
    }
    return fn();
  }

  /**
   * Serializes read-modify-write operations on a given store key to prevent race conditions
   * when multiple order/message events are handled concurrently.
   */
  public async runExclusive<T>(storeKey: string, task: () => Promise<T> | T): Promise<T> {
    const prev = this.queues.get(storeKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => gate);
    this.queues.set(storeKey, chained);

    await prev;
    try {
      return await task();
    } finally {
      release();
      if (this.queues.get(storeKey) === chained) {
        this.queues.delete(storeKey);
      }
    }
  }

  private registerBuiltInStores(): void {
    this.registerStore<BotConfig>({
      name: 'config',
      relativePath: 'bot_settings/config.json',
      schema: BotConfigSchema,
      defaultValue: () => clone(DEFAULT_CONFIG),
      restoreMissing: true,
      exportable: true,
    });
    this.registerStore<MessagesSettings>({
      name: 'messages',
      relativePath: 'bot_settings/messages.json',
      schema: MessagesSettingsSchema,
      defaultValue: () => clone(DEFAULT_MESSAGES),
      restoreMissing: true,
      exportable: true,
    });
    this.registerStore<CustomCommandsSettings>({
      name: 'custom_commands',
      relativePath: 'bot_settings/custom_commands.json',
      schema: CustomCommandsSchema,
      defaultValue: () => ({}),
      restoreMissing: false,
      exportable: true,
    });
    this.registerStore<AutoDeliveryRule[]>({
      name: 'auto_deliveries',
      relativePath: 'bot_settings/auto_deliveries.json',
      schema: AutoDeliveriesSchema,
      defaultValue: () => [],
      restoreMissing: false,
      exportable: true,
    });
    this.registerStore<IncludeExcludeSettings>({
      name: 'auto_restore_items',
      relativePath: 'bot_settings/auto_restore_items.json',
      schema: IncludeExcludeSchema,
      defaultValue: () => ({ included: [], excluded: [] }),
      restoreMissing: false,
      exportable: true,
    });
    this.registerStore<IncludeExcludeSettings>({
      name: 'auto_complete_deals',
      relativePath: 'bot_settings/auto_complete_deals.json',
      schema: IncludeExcludeSchema,
      defaultValue: () => ({ included: [], excluded: [] }),
      restoreMissing: false,
      exportable: true,
    });
    this.registerStore<IncludeExcludeSettings>({
      name: 'auto_bump_items',
      relativePath: 'bot_settings/auto_bump_items.json',
      schema: IncludeExcludeSchema,
      defaultValue: () => ({ included: [], excluded: [] }),
      restoreMissing: false,
      exportable: true,
    });
    this.registerStore<FastReply[]>({
      name: 'fast_replies',
      relativePath: 'bot_settings/fast_replies.json',
      schema: FastRepliesSchema,
      defaultValue: () => [],
      restoreMissing: false,
      exportable: true,
    });
    this.registerStore<DataReplacementRule[]>({
      name: 'data_replacement',
      relativePath: 'bot_settings/data_replacement.json',
      schema: DataReplacementSchema,
      defaultValue: () => [],
      restoreMissing: false,
      exportable: true,
    });
    this.registerStore<BlacklistSettings>({
      name: 'blacklist',
      relativePath: 'bot_settings/blacklist.json',
      schema: BlacklistSettingsSchema,
      defaultValue: () => ({ users: {} }),
      restoreMissing: true,
      exportable: true,
    });
    this.registerStore<string[]>({
      name: 'initialized_users',
      relativePath: 'bot_data/initialized_users.json',
      schema: z.array(z.string()),
      defaultValue: () => [],
      restoreMissing: false,
      exportable: true,
    });
    this.registerStore<unknown[]>({
      name: 'saved_items',
      relativePath: 'bot_data/saved_items.json',
      schema: z.array(z.unknown()),
      defaultValue: () => [],
      restoreMissing: false,
      exportable: true,
    });
    this.registerStore<CachedOrders>({
      name: 'cached_orders',
      relativePath: 'bot_data/cached_orders.json',
      schema: CachedOrdersSchema,
      defaultValue: () => ({}),
      restoreMissing: false,
      exportable: true,
    });
    this.registerStore<BumpedItems>({
      name: 'bumped_items',
      relativePath: 'bot_data/bumped_items.json',
      schema: BumpedItemsSchema,
      defaultValue: () => ({}),
      restoreMissing: false,
      exportable: true,
    });
    this.registerStore<BootMarker>({
      name: 'boot_marker',
      relativePath: 'bot_data/boot_marker.json',
      schema: BootMarkerSchema,
      defaultValue: () => ({}),
      restoreMissing: false,
      exportable: false,
    });
    this.registerStore<OwnerLink>({
      name: 'owner_link',
      relativePath: 'bot_data/owner_link.json',
      schema: OwnerLinkSchema,
      defaultValue: () => ({}),
      restoreMissing: false,
      exportable: false,
    });
    this.registerStore<AccessRequests>({
      name: 'access_requests',
      relativePath: 'bot_data/access_requests.json',
      schema: AccessRequestsSchema,
      defaultValue: () => ({}),
      restoreMissing: false,
      exportable: false,
    });
    this.registerStore<string[]>({
      name: 'disabled_modules',
      relativePath: 'bot_data/disabled_modules.json',
      schema: z.array(z.string()),
      defaultValue: () => [],
      restoreMissing: false,
      exportable: false,
    });
    this.registerStore<IdempotencyStore>({
      name: 'idempotency',
      relativePath: 'bot_data/idempotency.json',
      schema: IdempotencyStoreSchema,
      defaultValue: () => ({ delivered_deals: {}, completed_deals: {} }),
      restoreMissing: true,
      exportable: false,
    });
    this.registerStore<ChatAdminMetaMap>({
      name: 'chat_meta',
      relativePath: 'bot_data/chat_meta.json',
      schema: ChatAdminMetaMapSchema,
      defaultValue: () => ({}),
      restoreMissing: false,
      exportable: true,
    });
  }

  public registerStore<T>(spec: StoreSpec<T>): void {
    this.specs.set(spec.name, spec as StoreSpec<unknown>);
  }

  public resolvePath(relativePath: string): string {
    const resolved = path.resolve(this.baseDir, relativePath);
    const prefix = this.baseDir.endsWith(path.sep) ? this.baseDir : `${this.baseDir}${path.sep}`;
    if (resolved !== this.baseDir && !resolved.startsWith(prefix)) {
      throw new Error(`Путь «${relativePath}» выходит за пределы каталога данных`);
    }
    return resolved;
  }

  public getStorePath(name: string): string {
    if (name === 'config') return this.configManager.settingsPath;
    const spec = this.specs.get(name);
    if (!spec) throw new Error(`Unknown storage key: ${name}`);
    return this.resolvePath(spec.relativePath);
  }

  public invalidateConfigCache(): void {
    this.configCache.hasValue = false;
    this.configCache.value = null;
    this.configRevision += 1;
  }

  private statSignature(filePath: string): { mtimeNs: bigint; size: bigint } | null {
    try {
      const stat = fs.statSync(filePath, { bigint: true });
      return { mtimeNs: stat.mtimeNs, size: stat.size };
    } catch {
      return null;
    }
  }

  private configFilesSignature(): { mtimeNs: bigint; size: bigint } | null {
    const s = this.statSignature(this.configManager.settingsPath);
    if (!s) return null;
    const c = this.statSignature(this.configManager.credentials.filePath);
    const p = this.configManager.activeProfile
      ? this.statSignature(this.configManager.profiles.getPatchPath(this.configManager.activeProfile))
      : null;
    return {
      mtimeNs: s.mtimeNs ^ (c?.mtimeNs ?? 0n) ^ (p?.mtimeNs ?? 0n),
      size: s.size + (c?.size ?? 0n) + (p?.size ?? 0n),
    };
  }

  public get<T>(name: string): T {
    if (name === 'config') {
      const signature = this.configFilesSignature();
      if (
        this.configCache.hasValue &&
        signature &&
        this.configCache.revision === this.configRevision &&
        this.configCache.mtimeNs === signature.mtimeNs &&
        this.configCache.size === signature.size
      ) {
        this.storeCache.hits += 1;
        return clone(this.configCache.value) as unknown as T;
      }
      this.storeCache.misses += 1;
      const loaded = this.configManager.load({
        includeEnv: false,
        onRecover: (reason) => this.reportRecovery('config', reason),
      });
      const finalSig = this.configFilesSignature();
      if (finalSig) {
        this.configCache.mtimeNs = finalSig.mtimeNs;
        this.configCache.size = finalSig.size;
        this.configCache.revision = this.configRevision;
        this.configCache.hasValue = true;
        this.configCache.value = clone(loaded);
      }
      return loaded as unknown as T;
    }

    const spec = this.specs.get(name);
    if (!spec) throw new Error(`Unknown storage key: ${name}`);

    if (this.sqlite) {
      const raw = this.sqlite.get<unknown>(name);
      if (raw !== undefined) {
        const res = (spec.schema as z.ZodType<T>).safeParse(raw);
        if (res.success) return clone(res.data);
        this.reportRecovery(name, 'схема в SQLite не совпала');
      }
      const fallback = spec.defaultValue() as T;
      this.sqlite.set(name, fallback);
      return clone(fallback);
    }

    const filePath = this.resolvePath(spec.relativePath);
    const cached = this.jsonRepo.readCached<T>(name, filePath);
    if (cached !== undefined) return cached;

    this.jsonRepo.recordMiss();
    const parsed = readJsonSafe(
      filePath,
      spec.schema as z.ZodType<T>,
      spec.defaultValue as () => T,
      spec.restoreMissing,
      (reason) => this.reportRecovery(name, reason),
    );
    this.jsonRepo.remember(name, filePath, clone(parsed));
    return parsed;
  }

  private reportRecovery(storeName: string, reason: string): void {
    if (this.recoveredStores.has(storeName)) return;
    this.recoveredStores.add(storeName);
    this.ctx
      .logger('storage')
      .warn(
        `Хранилище «${storeName}» восстановлено значениями по умолчанию (${reason}); старая копия — ${storeName}.bak`,
      );
    this.ctx.get('bootReport', false)?.addError(storeName, 'recover', reason);
  }

  public set<T>(name: string, value: T): T {
    if (name === 'config') {
      const saved = this.configManager.save(stripEnvOwnedFromConfig(value as BotConfig));
      this.configRevision += 1;
      this.storeCache.writes += 1;
      const sig = this.configFilesSignature();
      if (sig) {
        this.configCache.mtimeNs = sig.mtimeNs;
        this.configCache.size = sig.size;
        this.configCache.revision = this.configRevision;
        this.configCache.hasValue = true;
        this.configCache.value = clone(saved);
      }
      return saved as unknown as T;
    }

    const spec = this.specs.get(name);
    if (!spec) throw new Error(`Unknown storage key: ${name}`);
    const parsed = (spec.schema as z.ZodType<T>).parse(value);

    if (this.sqlite) {
      this.sqlite.set(name, parsed);
      this.storeCache.writes += 1;
      return clone(parsed);
    }

    const filePath = this.resolvePath(spec.relativePath);
    writeJsonAtomic(filePath, parsed);
    this.jsonRepo.bumpWrite(name);
    this.jsonRepo.remember(name, filePath, clone(parsed));
    return parsed;
  }

  public update<T>(name: string, updater: (current: T) => T | void): T {
    const current = this.get<T>(name);
    const next = updater(current);
    return this.set<T>(name, next === undefined ? current : next);
  }

  public getConfig(): BotConfig {
    const stored = this.get<BotConfig>('config');
    return this.configManager.applyEnvOverrides(stored);
  }

  public isDealDelivered(dealId: string): boolean {
    return this.idempotency.isDealDelivered(dealId);
  }

  public markDealDelivered(dealId: string): void {
    this.idempotency.markDealDelivered(dealId);
  }

  public isDealCompleted(dealId: string): boolean {
    return this.idempotency.isDealCompleted(dealId);
  }

  public markDealCompleted(dealId: string): void {
    this.idempotency.markDealCompleted(dealId);
  }

  public claimOperationIntent(
    opType: string,
    externalId: string,
    leaseEpoch: number,
    detail = '',
  ): 'claimed' | 'already_completed' | 'in_flight' {
    return this.idempotency.claimIntent(opType, externalId, leaseEpoch, detail);
  }

  public completeOperationIntent(
    opType: string,
    externalId: string,
    leaseEpoch: number,
    detail = '',
  ): boolean {
    return this.idempotency.completeIntent(opType, externalId, leaseEpoch, detail);
  }

  public failOperationIntent(
    opType: string,
    externalId: string,
    leaseEpoch: number,
    detail = '',
  ): boolean {
    return this.idempotency.failIntent(opType, externalId, leaseEpoch, detail);
  }

  public getOperationIntent(opType: string, externalId: string) {
    return this.idempotency.getIntent(opType, externalId);
  }

  public setConfig(config: BotConfig): BotConfig {
    return this.set<BotConfig>('config', config);
  }

  public updateConfig(updater: (cfg: BotConfig) => BotConfig | void): BotConfig {
    return this.update<BotConfig>('config', updater);
  }

  public getMessages(): MessagesSettings {
    return this.get<MessagesSettings>('messages');
  }

  public getCustomCommands(): CustomCommandsSettings {
    return this.get<CustomCommandsSettings>('custom_commands');
  }

  public getAutoDeliveries(): AutoDeliveryRule[] {
    return this.get<AutoDeliveryRule[]>('auto_deliveries');
  }

  public getAutoRestoreItems(): IncludeExcludeSettings {
    return this.get<IncludeExcludeSettings>('auto_restore_items');
  }

  public getAutoCompleteDeals(): IncludeExcludeSettings {
    return this.get<IncludeExcludeSettings>('auto_complete_deals');
  }

  public getAutoBumpItems(): IncludeExcludeSettings {
    return this.get<IncludeExcludeSettings>('auto_bump_items');
  }

  public getFastReplies(): FastReply[] {
    return this.get<FastReply[]>('fast_replies');
  }

  public getDataReplacement(): DataReplacementRule[] {
    return this.get<DataReplacementRule[]>('data_replacement');
  }

  public getBlacklist(): BlacklistSettings {
    return this.get<BlacklistSettings>('blacklist');
  }

  public getInitializedUsers(): string[] {
    return this.get<string[]>('initialized_users');
  }

  public getCachedOrders(): CachedOrders {
    return this.get<CachedOrders>('cached_orders');
  }

  public getBumpedItems(): BumpedItems {
    return this.get<BumpedItems>('bumped_items');
  }

  public getDisabledModules(): string[] {
    return this.get<string[]>('disabled_modules');
  }

  public rebindItem(oldId: string, next: BoundItem): number {
    if (!oldId || !next.id || oldId === next.id) return 0;
    let total = 0;
    for (const storeName of BINDING_STORE_NAMES) {
      const value = this.get<unknown>(storeName);
      const count = rebindInObject(value, oldId, next);
      if (count > 0) {
        this.set(storeName, value);
        total += count;
      }
    }
    return total;
  }

  public exportSnapshot(): Record<string, unknown> {
    const snapshot: Record<string, unknown> = {};
    for (const [name, spec] of this.specs.entries()) {
      if (!spec.exportable) continue;
      snapshot[name] =
        name === 'config' ? stripSecretsFromConfig(this.get<BotConfig>('config')) : this.get(name);
    }
    return snapshot;
  }
}
