import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  BotConfigSchema,
  DEFAULT_CONFIG,
  type BotConfig,
} from '../schemas/settings.js';
import {
  CredentialsStore,
  emptyCredentials,
  writeTextAtomic,
  type CredentialsConfig,
} from './credentials-store.js';
import { deepMergePlain, ProfilePatchLoader } from './profile-loader.js';
import { PKH_CONFIG_FIELD_META, PKH_ENV_VAR_PATH_MAP } from './config-schema-meta.js';
import {
  ANTIBOT_MAX_ATTEMPTS_LIMIT,
  isAntibotMode,
  normalizeAntibotProviders,
  parseBooleanFlag,
  parseBoundedInt,
} from '../utils/validators.js';

export const SETTINGS_YAML_FILENAME = 'settings.yaml';
export const LEGACY_CONFIG_JSON_RELATIVE = 'bot_settings/config.json';

/**
 * Strips all secrets from a BotConfig object so structural YAML files and dumps
 * never contain tokens, cookies, or passwords.
 */
export function stripSecretsFromConfig(cfg: BotConfig): BotConfig {
  const clean = structuredClone(cfg);
  clean.telegram.api.token = '';
  clean.telegram.api.proxy = '';
  clean.telegram.bot.password = '';
  clean.playerok.api.cookies = '';
  clean.playerok.api.proxy = '';
  clean.web.token = '';
  return clean;
}

/**
 * Extracts credentials fields from a full BotConfig into a CredentialsConfig object,
 * ignoring values that match active PKH_* environment overrides so env secrets
 * are never accidentally persisted to disk.
 */
export function extractCredentialsFromConfig(
  cfg: BotConfig,
  env: NodeJS.ProcessEnv = process.env,
): CredentialsConfig {
  const keepIfNotEnv = (value: string, envValue: string | undefined): string =>
    envValue && value === envValue ? '' : value;

  return {
    version: 1,
    telegram: {
      token: keepIfNotEnv(cfg.telegram.api.token, env.PKH_TELEGRAM_TOKEN),
      password: cfg.telegram.bot.password,
      proxy: keepIfNotEnv(cfg.telegram.api.proxy, env.PKH_TELEGRAM_PROXY),
    },
    playerok: {
      cookies: keepIfNotEnv(cfg.playerok.api.cookies, env.PKH_PLAYEROK_COOKIES),
      proxy: keepIfNotEnv(cfg.playerok.api.proxy, env.PKH_PLAYEROK_PROXY),
    },
    web: {
      token: keepIfNotEnv(cfg.web.token, env.PKH_WEB_TOKEN),
    },
  };
}

export function stripEnvOwnedFromConfig(
  cfg: BotConfig,
  env: NodeJS.ProcessEnv = process.env,
): BotConfig {
  const next = structuredClone(cfg);
  if (env.PKH_TELEGRAM_TOKEN && next.telegram.api.token === env.PKH_TELEGRAM_TOKEN) {
    next.telegram.api.token = '';
  }
  if (env.PKH_PLAYEROK_COOKIES && next.playerok.api.cookies === env.PKH_PLAYEROK_COOKIES) {
    next.playerok.api.cookies = '';
  }
  if (env.PKH_TELEGRAM_PROXY && next.telegram.api.proxy === env.PKH_TELEGRAM_PROXY) {
    next.telegram.api.proxy = '';
  }
  if (env.PKH_PLAYEROK_PROXY && next.playerok.api.proxy === env.PKH_PLAYEROK_PROXY) {
    next.playerok.api.proxy = '';
  }
  if (env.PKH_WEB_TOKEN && next.web.token === env.PKH_WEB_TOKEN) {
    next.web.token = '';
  }
  return next;
}

export type ConfigSourceLayer = 'default' | 'settings.yaml' | 'profile' | '.credentials.yaml' | 'env';

export interface ConfigProvenanceEntry {
  path: string;
  value: unknown;
  source: ConfigSourceLayer;
  lockedByEnv: boolean;
  envVar?: string;
  sensitive: boolean;
  hotReload: boolean;
}

function getNestedValue(obj: unknown, dotPath: string): unknown {
  let cur = obj;
  for (const seg of dotPath.split('.')) {
    if (!cur || typeof cur !== 'object' || !(seg in (cur as Record<string, unknown>))) {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function setNestedValue(obj: Record<string, unknown>, dotPath: string, value: unknown): void {
  const parts = dotPath.split('.');
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (!cur[key] || typeof cur[key] !== 'object') cur[key] = {};
    cur = cur[key] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

function collectLeafPaths(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return prefix ? [prefix] : [];
  }
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafPaths(v, next));
    } else {
      out.push(next);
    }
  }
  return out;
}

export interface ConfigValidationReport {
  ok: boolean;
  activeProfile: string;
  settingsPath: string;
  credentialsPath: string;
  errors: string[];
  warnings: string[];
}

export interface ConfigDiffEntry {
  path: string;
  base: unknown;
  profile: unknown;
}

/**
 * Orchestrates layered DeepSeek-Harness-style configuration for PlayerOK Harness:
 *
 *   DEFAULT_CONFIG
 *     -> settings.yaml                     (structural settings, safe to share/version)
 *     -> profiles/<profile>/pkh.patch.yaml (optional per-profile YAML overlay)
 *     -> .credentials.yaml                 (chmod 0600 secrets store)
 *     -> PKH_* env overrides               (optional container/CI overrides, never written back)
 *
 * Automatically migrates legacy `bot_settings/config.json` on first load if `settings.yaml`
 * does not exist yet.
 */
export class YamlConfigManager {
  public readonly baseDir: string;
  public readonly settingsPath: string;
  public readonly legacyJsonPath: string;
  public readonly credentials: CredentialsStore;
  public readonly profiles: ProfilePatchLoader;
  public activeProfile: string | undefined;

  constructor(baseDir: string, profile?: string) {
    this.baseDir = path.resolve(baseDir);
    this.settingsPath = path.resolve(this.baseDir, SETTINGS_YAML_FILENAME);
    this.legacyJsonPath = path.resolve(this.baseDir, LEGACY_CONFIG_JSON_RELATIVE);
    this.credentials = new CredentialsStore(this.baseDir);
    this.profiles = new ProfilePatchLoader(this.baseDir);
    const resolvedProfile = (profile ?? process.env.PKH_PROFILE ?? '').trim();
    this.activeProfile = resolvedProfile || undefined;
  }

  public isConfigured(): boolean {
    return fs.existsSync(this.settingsPath) || fs.existsSync(this.legacyJsonPath);
  }

  /**
   * Migrates a legacy `bot_settings/config.json` into `settings.yaml` + `.credentials.yaml`
   * when `settings.yaml` does not yet exist.
   */
  public migrateLegacyIfNeeded(): boolean {
    if (fs.existsSync(this.settingsPath) || !fs.existsSync(this.legacyJsonPath)) {
      return false;
    }
    try {
      const rawJson = JSON.parse(fs.readFileSync(this.legacyJsonPath, 'utf8'));
      const merged = deepMergePlain(structuredClone(DEFAULT_CONFIG), rawJson);
      const validated = BotConfigSchema.parse(merged);
      this.save(validated);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Loads the compiled effective configuration across all layers.
   */
  public load(options: { includeEnv?: boolean; onRecover?: (reason: string) => void } = {}): BotConfig {
    this.migrateLegacyIfNeeded();

    let structuralRaw: Record<string, unknown> = {};
    let recovered = false;
    if (fs.existsSync(this.settingsPath)) {
      try {
        const parsed = YAML.parse(fs.readFileSync(this.settingsPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          structuralRaw = parsed as Record<string, unknown>;
        } else {
          options.onRecover?.('некорректная структура settings.yaml');
          this.backupCorruptSettings();
          this.writeStructuralSettings(stripSecretsFromConfig(structuredClone(DEFAULT_CONFIG)));
          recovered = true;
        }
      } catch (err) {
        options.onRecover?.(
          `некорректный YAML в settings.yaml: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.backupCorruptSettings();
        this.writeStructuralSettings(stripSecretsFromConfig(structuredClone(DEFAULT_CONFIG)));
        recovered = true;
      }
    } else {
      // Ensure settings.yaml exists on first access for predictable operator UX
      this.writeStructuralSettings(stripSecretsFromConfig(structuredClone(DEFAULT_CONFIG)));
    }

    let merged: unknown = deepMergePlain(structuredClone(DEFAULT_CONFIG), structuralRaw);

    if (this.activeProfile) {
      const patch = this.profiles.loadPatch(this.activeProfile);
      merged = deepMergePlain(merged, patch);
    }

    const parsed = BotConfigSchema.safeParse(merged);
    let config: BotConfig;
    if (parsed.success) {
      config = parsed.data;
    } else {
      const firstIssue = parsed.error.issues[0];
      if (!recovered) {
        options.onRecover?.(
          `схема не совпала: ${firstIssue ? `${firstIssue.path.join('.') || '<root>'}: ${firstIssue.message}` : 'unknown'}`,
        );
        this.backupCorruptSettings();
      }
      config = structuredClone(DEFAULT_CONFIG);
      this.writeStructuralSettings(stripSecretsFromConfig(config));
    }

    // Merge secrets from .credentials.yaml (never stored in settings.yaml)
    const creds = this.credentials.load();
    config = this.applyCredentials(config, creds);

    if (options.includeEnv !== false) {
      config = this.applyEnvOverrides(config);
    }
    return config;
  }

  /**
   * Splits and persists configuration:
   * - non-secret structural fields -> `settings.yaml`
   * - secrets -> `.credentials.yaml` (chmod 0600)
   */
  public save(config: BotConfig): BotConfig {
    const validated = BotConfigSchema.parse(config);
    const extracted = extractCredentialsFromConfig(validated);
    const structural = stripSecretsFromConfig(validated);

    this.writeStructuralSettings(structural);

    // Only write .credentials.yaml if there are secrets or the file already exists
    if (this.credentials.hasAnySecret(extracted) || this.credentials.exists()) {
      this.credentials.save(extracted);
    }

    return this.applyCredentials(structural, extracted);
  }

  /**
   * Produces a redacted, human-readable YAML dump of the compiled configuration
   * (equivalent to `dsh --dump-config`).
   */
  public dumpCompiledYaml(): string {
    const effective = this.load({ includeEnv: true });
    const redacted = structuredClone(effective);
    if (redacted.telegram.api.token) redacted.telegram.api.token = '[REDACTED]';
    if (redacted.telegram.bot.password) redacted.telegram.bot.password = '[REDACTED]';
    if (redacted.playerok.api.cookies) redacted.playerok.api.cookies = '[REDACTED]';
    if (redacted.web.token) redacted.web.token = '[REDACTED]';
    // Прокси живут в .credentials.yaml и часто содержат «user:pass@host:port»:
    // без редактирования дамп утекал бы в логи/баг-репорты вместе с паролем.
    if (redacted.telegram.api.proxy) redacted.telegram.api.proxy = '[REDACTED]';
    if (redacted.playerok.api.proxy) redacted.playerok.api.proxy = '[REDACTED]';

    const meta = [
      `# Compiled PlayerOK Harness configuration`,
      `# Base: ${this.settingsPath}`,
      `# Credentials: ${this.credentials.filePath} (${this.credentials.exists() ? 'present' : 'not created'})`,
      `# Profile: ${this.activeProfile ?? 'default'}`,
      '',
    ].join('\n');
    return `${meta}${YAML.stringify(redacted, { indent: 2 })}`;
  }

  /**
   * Validates `settings.yaml`, active profile patch, and `.credentials.yaml` without mutating disk.
   */
  public validate(): ConfigValidationReport {
    const errors: string[] = [];
    const warnings: string[] = [];

    let structuralRaw: Record<string, unknown> = {};
    if (!fs.existsSync(this.settingsPath)) {
      warnings.push(`Файл ${this.settingsPath} ещё не создан (используются значения по умолчанию)`);
    } else {
      try {
        const parsed = YAML.parse(fs.readFileSync(this.settingsPath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          errors.push('settings.yaml должен содержать YAML-объект верхнего уровня');
        } else {
          structuralRaw = parsed as Record<string, unknown>;
        }
      } catch (err) {
        errors.push(`Ошибка синтаксиса YAML в settings.yaml: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    let merged: unknown = deepMergePlain(structuredClone(DEFAULT_CONFIG), structuralRaw);
    if (this.activeProfile) {
      const patchPath = this.profiles.getPatchPath(this.activeProfile);
      if (!fs.existsSync(patchPath)) {
        warnings.push(`Профиль «${this.activeProfile}» не имеет файла патча: ${patchPath}`);
      } else {
        try {
          const patch = this.profiles.loadPatch(this.activeProfile);
          merged = deepMergePlain(merged, patch);
        } catch (err) {
          errors.push(
            `Ошибка синтаксиса YAML в профиле «${this.activeProfile}»: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const schemaCheck = BotConfigSchema.safeParse(merged);
    if (!schemaCheck.success) {
      for (const issue of schemaCheck.error.issues) {
        errors.push(`${issue.path.join('.') || '<root>'}: ${issue.message}`);
      }
    }

    if (this.credentials.exists()) {
      try {
        // loadStrict(), а не load(): последний глотает ошибки и всегда успешен,
        // из-за чего повреждённый файл секретов раньше проходил валидацию молча.
        this.credentials.loadStrict();
      } catch (err) {
        errors.push(
          `Ошибка чтения .credentials.yaml: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return {
      ok: errors.length === 0,
      activeProfile: this.activeProfile ?? 'default',
      settingsPath: this.settingsPath,
      credentialsPath: this.credentials.filePath,
      errors,
      warnings,
    };
  }

  /**
   * Computes a redacted leaf-level diff between the base `settings.yaml` and a target profile overlay.
   */
  public diffProfile(profileName: string): ConfigDiffEntry[] {
    const baseMgr = new YamlConfigManager(this.baseDir);
    const profMgr = new YamlConfigManager(this.baseDir, profileName);
    const baseCfg = stripSecretsFromConfig(baseMgr.load({ includeEnv: false }));
    const profCfg = stripSecretsFromConfig(profMgr.load({ includeEnv: false }));

    const diffs: ConfigDiffEntry[] = [];
    const walk = (a: unknown, b: unknown, prefix: string): void => {
      if (
        a &&
        b &&
        typeof a === 'object' &&
        typeof b === 'object' &&
        !Array.isArray(a) &&
        !Array.isArray(b)
      ) {
        const keys = new Set([
          ...Object.keys(a as Record<string, unknown>),
          ...Object.keys(b as Record<string, unknown>),
        ]);
        for (const key of [...keys].sort()) {
          walk(
            (a as Record<string, unknown>)[key],
            (b as Record<string, unknown>)[key],
            prefix ? `${prefix}.${key}` : key,
          );
        }
        return;
      }
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        diffs.push({ path: prefix, base: a, profile: b });
      }
    };
    walk(baseCfg, profCfg, '');
    return diffs;
  }

  private writeStructuralSettings(structural: BotConfig): void {
    const header = [
      '# PlayerOK Harness (pkh) — Основная конфигурация',
      '# Секреты (токены, cookies, пароли) хранятся отдельно в .credentials.yaml (chmod 0600).',
      '# Профильные оверлеи: profiles/<name>/pkh.patch.yaml (запуск: pkh start --profile <name>).',
      '',
    ].join('\n');
    writeTextAtomic(this.settingsPath, `${header}${YAML.stringify(structural, { indent: 2 })}`, 0o600);
  }

  private backupCorruptSettings(): void {
    try {
      if (fs.existsSync(this.settingsPath)) {
        fs.copyFileSync(this.settingsPath, `${this.settingsPath}.bak`);
      }
    } catch {
      // ignore backup error
    }
  }

  private applyCredentials(config: BotConfig, creds: CredentialsConfig): BotConfig {
    const next = structuredClone(config);
    if (creds.telegram.token) next.telegram.api.token = creds.telegram.token;
    if (creds.telegram.password) next.telegram.bot.password = creds.telegram.password;
    if (creds.telegram.proxy) next.telegram.api.proxy = creds.telegram.proxy;
    if (creds.playerok.cookies) next.playerok.api.cookies = creds.playerok.cookies;
    if (creds.playerok.proxy) next.playerok.api.proxy = creds.playerok.proxy;
    if (creds.web.token) next.web.token = creds.web.token;
    return next;
  }

  public applyEnvOverrides(config: BotConfig, env: NodeJS.ProcessEnv = process.env): BotConfig {
    const next = structuredClone(config);

    const tgEnabled = parseBooleanFlag(env.PKH_TELEGRAM_ENABLED);
    if (tgEnabled !== undefined) next.telegram.enabled = tgEnabled;
    if (env.PKH_TELEGRAM_TOKEN) next.telegram.api.token = env.PKH_TELEGRAM_TOKEN;
    if (env.PKH_TELEGRAM_API_URL) next.telegram.api.custom_api_url = env.PKH_TELEGRAM_API_URL;
    if (env.PKH_TELEGRAM_PROXY) next.telegram.api.proxy = env.PKH_TELEGRAM_PROXY;
    if (env.PKH_PLAYEROK_COOKIES) next.playerok.api.cookies = env.PKH_PLAYEROK_COOKIES;
    if (env.PKH_PLAYEROK_PROXY) next.playerok.api.proxy = env.PKH_PLAYEROK_PROXY;

    // Антибот-обход (curl_cffi sidecar): контейнер/CI может переопределять без правки settings.yaml.
    const antibotEnabled = parseBooleanFlag(env.PKH_ANTIBOT_ENABLED);
    if (antibotEnabled !== undefined) next.playerok.api.antibot.enabled = antibotEnabled;
    if (env.PKH_ANTIBOT_MODE) {
      // Валидный режим применяем, мусор — игнорируем: опечатка в env не должна молча
      // перетирать mode из settings.yaml (раньше «bogus» подменял его на auto).
      const mode = env.PKH_ANTIBOT_MODE.trim().toLowerCase();
      if (isAntibotMode(mode)) next.playerok.api.antibot.mode = mode;
    }
    if (env.PKH_ANTIBOT_PYTHON) next.playerok.api.antibot.python = env.PKH_ANTIBOT_PYTHON;
    if (env.PKH_ANTIBOT_IMPERSONATE) {
      next.playerok.api.antibot.impersonate = env.PKH_ANTIBOT_IMPERSONATE;
    }
    // Порт проверяем по контракту схемы (0..65535): раньше «70000» проходил как
    // целое и попадал в конфиг в обход валидации.
    const antibotPort = parseBoundedInt(env.PKH_ANTIBOT_PORT, 0, 65535);
    if (antibotPort !== undefined) next.playerok.api.antibot.port = antibotPort;
    if (env.PKH_ANTIBOT_PROVIDERS) {
      const providers = normalizeAntibotProviders(env.PKH_ANTIBOT_PROVIDERS);
      // Пустой список ничего не переопределяет: иначе «PKH_ANTIBOT_PROVIDERS=,»
      // незаметно сбрасывал бы настроенный порядок в дефолтную цепочку.
      if (providers.length > 0) next.playerok.api.antibot.providers = providers;
    }
    const antibotMaxAttempts = parseBoundedInt(env.PKH_ANTIBOT_MAX_ATTEMPTS, 0, ANTIBOT_MAX_ATTEMPTS_LIMIT);
    if (antibotMaxAttempts !== undefined) next.playerok.api.antibot.max_attempts = antibotMaxAttempts;
    const browserEnabled = parseBooleanFlag(env.PKH_ANTIBOT_BROWSER_ENABLED);
    if (browserEnabled !== undefined) next.playerok.api.antibot.browser.enabled = browserEnabled;
    if (env.PKH_ANTIBOT_CHROME) next.playerok.api.antibot.browser.chrome = env.PKH_ANTIBOT_CHROME;
    const flaresolverrEnabled = parseBooleanFlag(env.PKH_ANTIBOT_FLARESOLVERR_ENABLED);
    if (flaresolverrEnabled !== undefined) next.playerok.api.antibot.flaresolverr.enabled = flaresolverrEnabled;
    if (env.PKH_ANTIBOT_FLARESOLVERR_URL) {
      next.playerok.api.antibot.flaresolverr.url = env.PKH_ANTIBOT_FLARESOLVERR_URL;
    }

    const webEnabled = parseBooleanFlag(env.PKH_WEB_ENABLED);
    if (webEnabled !== undefined) next.web.enabled = webEnabled;
    if (env.PKH_WEB_HOST) next.web.host = env.PKH_WEB_HOST;
    const webPort = parseBoundedInt(env.PKH_WEB_PORT, 0, 65535);
    if (webPort !== undefined) next.web.port = webPort;
    if (env.PKH_WEB_TOKEN) next.web.token = env.PKH_WEB_TOKEN;
    const webSecure = parseBooleanFlag(env.PKH_WEB_SECURE_COOKIE);
    if (webSecure !== undefined) next.web.secure_cookie = webSecure;

    const strictInt = parseBooleanFlag(env.PKH_PLUGINS_STRICT_INTEGRITY);
    if (strictInt !== undefined) next.plugins.strict_integrity = strictInt;
    if (env.PKH_LOG_FORMAT === 'json' || env.PKH_LOG_FORMAT === 'text') {
      next.logs.format = env.PKH_LOG_FORMAT;
    }
    if (env.PKH_STORAGE_BACKEND === 'sqlite' || env.PKH_STORAGE_BACKEND === 'json') {
      next.storage.backend = env.PKH_STORAGE_BACKEND;
    }
    return next;
  }

  /**
   * Computes layer provenance (`default` | `settings.yaml` | `profile` | `.credentials.yaml` | `env`),
   * env-lock state, and metadata flags for every scalar/array setting path.
   */
  public getConfigProvenance(env: NodeJS.ProcessEnv = process.env): ConfigProvenanceEntry[] {
    let structuralRaw: Record<string, unknown> = {};
    if (fs.existsSync(this.settingsPath)) {
      try {
        const parsed = YAML.parse(fs.readFileSync(this.settingsPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          structuralRaw = parsed as Record<string, unknown>;
        }
      } catch {
        // ignore invalid YAML here; validate() surfaces errors
      }
    }
    const profileRaw = this.activeProfile ? this.profiles.loadPatch(this.activeProfile) : {};
    const creds = this.credentials.load();
    const effectiveNoEnv = this.load({ includeEnv: false });
    const effective = this.applyEnvOverrides(effectiveNoEnv, env);
    const paths = Array.from(
      new Set([...collectLeafPaths(effective), ...Object.keys(PKH_CONFIG_FIELD_META)]),
    ).sort();

    return paths.map((dotPath) => {
      const meta = PKH_CONFIG_FIELD_META[dotPath];
      const envVar = PKH_ENV_VAR_PATH_MAP[dotPath];
      const sensitive = Boolean(meta?.sensitive);
      const hotReload = Boolean(meta?.hotReload);
      let source: ConfigSourceLayer = 'default';

      if (
        getNestedValue(structuralRaw, dotPath) !== undefined &&
        JSON.stringify(getNestedValue(structuralRaw, dotPath)) !==
          JSON.stringify(getNestedValue(DEFAULT_CONFIG, dotPath))
      ) {
        source = 'settings.yaml';
      }
      if (this.activeProfile && getNestedValue(profileRaw, dotPath) !== undefined) {
        source = 'profile';
      }
      const credVal = getNestedValue(
        {
          telegram: { api: { token: creds.telegram.token, proxy: creds.telegram.proxy }, bot: { password: creds.telegram.password } },
          playerok: { api: { cookies: creds.playerok.cookies, proxy: creds.playerok.proxy } },
          web: { token: creds.web.token },
        },
        dotPath,
      );
      if (typeof credVal === 'string' && credVal.length > 0) {
        source = '.credentials.yaml';
      }

      let lockedByEnv = false;
      if (envVar && env[envVar] !== undefined && String(env[envVar]).trim().length > 0) {
        // Verify env var is actually honored (not ignored like bogus antibot mode/int)
        const probe = structuredClone(effectiveNoEnv) as Record<string, unknown>;
        const curVal = getNestedValue(probe, dotPath);
        const sentinel =
          typeof curVal === 'boolean'
            ? !curVal
            : typeof curVal === 'number'
              ? curVal + 1
              : Array.isArray(curVal)
                ? ['__probe__']
                : '__probe_sentinel__';
        setNestedValue(probe, dotPath, sentinel);
        const applied = this.applyEnvOverrides(probe as BotConfig, env);
        if (JSON.stringify(getNestedValue(applied, dotPath)) !== JSON.stringify(sentinel)) {
          lockedByEnv = true;
          source = 'env';
        }
      }

      const rawVal = getNestedValue(effective, dotPath);
      const maskedVal =
        sensitive && typeof rawVal === 'string' && rawVal.length > 0 ? '***' : rawVal;

      return {
        path: dotPath,
        value: maskedVal,
        source,
        lockedByEnv,
        ...(envVar ? { envVar } : {}),
        sensitive,
        hotReload,
      };
    });
  }

  /**
   * Writes only the minimal diff between `nextConfig` and the base `settings.yaml`
   * into `profiles/<activeProfile>/pkh.patch.yaml` (secrets stripped to `.credentials.yaml`).
   */
  public saveProfilePatchDiff(nextConfig: BotConfig): Record<string, unknown> {
    if (!this.activeProfile) {
      throw new Error('Активный профиль не задан — нечего записывать в pkh.patch.yaml');
    }
    const validated = BotConfigSchema.parse(nextConfig);
    const extracted = extractCredentialsFromConfig(validated);
    if (this.credentials.hasAnySecret(extracted) || this.credentials.exists()) {
      this.credentials.save(extracted);
    }

    const baseMgr = new YamlConfigManager(this.baseDir);
    const baseClean = stripSecretsFromConfig(baseMgr.load({ includeEnv: false }));
    const nextClean = stripSecretsFromConfig(validated);

    const diffTree = (baseObj: unknown, nextObj: unknown): unknown => {
      if (nextObj === null || typeof nextObj !== 'object' || Array.isArray(nextObj)) {
        return JSON.stringify(baseObj) === JSON.stringify(nextObj) ? undefined : structuredClone(nextObj);
      }
      const b = baseObj && typeof baseObj === 'object' && !Array.isArray(baseObj) ? (baseObj as Record<string, unknown>) : {};
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(nextObj as Record<string, unknown>)) {
        const sub = diffTree(b[k], v);
        if (sub !== undefined) out[k] = sub;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };

    const patch = (diffTree(baseClean, nextClean) as Record<string, unknown> | undefined) ?? {};
    this.profiles.savePatch(this.activeProfile, patch);
    return patch;
  }

  /** Helper for tests/setup to build an empty credentials object. */
  public static emptyCredentials(): CredentialsConfig {
    return emptyCredentials();
  }
}
