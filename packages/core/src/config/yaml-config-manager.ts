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
  clean.playerok.api.user_agent = '';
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
      user_agent: keepIfNotEnv(cfg.playerok.api.user_agent, env.PKH_PLAYEROK_USER_AGENT),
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
  if (env.PKH_PLAYEROK_USER_AGENT && next.playerok.api.user_agent === env.PKH_PLAYEROK_USER_AGENT) {
    next.playerok.api.user_agent = '';
  }
  if (env.PKH_WEB_TOKEN && next.web.token === env.PKH_WEB_TOKEN) {
    next.web.token = '';
  }
  return next;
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
        this.credentials.load();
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
    if (creds.playerok.user_agent) next.playerok.api.user_agent = creds.playerok.user_agent;
    if (creds.web.token) next.web.token = creds.web.token;
    return next;
  }

  public applyEnvOverrides(config: BotConfig, env: NodeJS.ProcessEnv = process.env): BotConfig {
    const isTruthy = (v: string | undefined): boolean | undefined => {
      if (!v) return undefined;
      const n = v.trim().toLowerCase();
      if (['1', 'true', 'yes', 'on'].includes(n)) return true;
      if (['0', 'false', 'no', 'off'].includes(n)) return false;
      return undefined;
    };

    const next = structuredClone(config);
    const tgEnabled = isTruthy(env.PKH_TELEGRAM_ENABLED);
    if (tgEnabled !== undefined) next.telegram.enabled = tgEnabled;
    if (env.PKH_TELEGRAM_TOKEN) next.telegram.api.token = env.PKH_TELEGRAM_TOKEN;
    if (env.PKH_TELEGRAM_API_URL) next.telegram.api.custom_api_url = env.PKH_TELEGRAM_API_URL;
    if (env.PKH_TELEGRAM_PROXY) next.telegram.api.proxy = env.PKH_TELEGRAM_PROXY;
    if (env.PKH_PLAYEROK_COOKIES) next.playerok.api.cookies = env.PKH_PLAYEROK_COOKIES;
    if (env.PKH_PLAYEROK_PROXY) next.playerok.api.proxy = env.PKH_PLAYEROK_PROXY;
    if (env.PKH_PLAYEROK_USER_AGENT) next.playerok.api.user_agent = env.PKH_PLAYEROK_USER_AGENT;

    const webEnabled = isTruthy(env.PKH_WEB_ENABLED);
    if (webEnabled !== undefined) next.web.enabled = webEnabled;
    if (env.PKH_WEB_HOST) next.web.host = env.PKH_WEB_HOST;
    if (env.PKH_WEB_PORT && Number.isInteger(Number(env.PKH_WEB_PORT))) {
      next.web.port = Number(env.PKH_WEB_PORT);
    }
    if (env.PKH_WEB_TOKEN) next.web.token = env.PKH_WEB_TOKEN;
    const webSecure = isTruthy(env.PKH_WEB_SECURE_COOKIE);
    if (webSecure !== undefined) next.web.secure_cookie = webSecure;

    const strictInt = isTruthy(env.PKH_PLUGINS_STRICT_INTEGRITY);
    if (strictInt !== undefined) next.plugins.strict_integrity = strictInt;
    if (env.PKH_LOG_FORMAT === 'json' || env.PKH_LOG_FORMAT === 'text') {
      next.logs.format = env.PKH_LOG_FORMAT;
    }
    if (env.PKH_STORAGE_BACKEND === 'sqlite' || env.PKH_STORAGE_BACKEND === 'json') {
      next.storage.backend = env.PKH_STORAGE_BACKEND;
    }
    return next;
  }

  /** Helper for tests/setup to build an empty credentials object. */
  public static emptyCredentials(): CredentialsConfig {
    return emptyCredentials();
  }
}
