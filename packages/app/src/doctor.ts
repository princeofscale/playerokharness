import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  Context,
  isCookiesValid,
  isTgTokenValid,
  pluginIntegrityManifestPath,
  StorageService,
  VERSION,
  verifyPluginIntegrity,
  type BootMarker,
  type PluginIntegrityResult,
} from '@pkh/core';

export interface DoctorCheck {
  /** Stable id so scripts can key off a check without parsing the Russian label. */
  id: string;
  label: string;
  ok: boolean;
  detail: string;
}

export interface DoctorQueueState {
  pending: number;
  dead: number;
}

export interface DoctorBootMarkerState {
  action: string;
  timestamp: number | null;
}

export interface DoctorWebState {
  enabled: boolean;
  port: string;
  tokenPresent: boolean;
}

export interface DoctorReport {
  version: string;
  nodeVersion: string;
  dataDir: string;
  dataDirExists: boolean;
  checks: DoctorCheck[];
  queue: DoctorQueueState | null;
  bootMarker: DoctorBootMarkerState | null;
  web: DoctorWebState;
  pluginIntegrity: PluginIntegrityResult[];
  /** Aggregate verdict for scripts; the human output does not print it. */
  ok: boolean;
}

/** Reads bot_data/retry_queue.json without booting the app (doctor must stay offline). */
export function readQueueStats(dataDir: string): DoctorQueueState | null {
  try {
    const file = path.join(dataDir, 'bot_data', 'retry_queue.json');
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      tasks?: Array<{ status?: string }>;
    };
    const tasks = parsed.tasks ?? [];
    let dead = 0;
    for (const task of tasks) {
      if (task.status === 'dead') dead += 1;
    }
    return { pending: tasks.length - dead, dead };
  } catch {
    return null;
  }
}

/**
 * Collects everything `pkh doctor` reports as one plain object. Both the human output
 * and `--json` render from this, so the two can never drift apart. Nothing is booted:
 * StorageService only reads/writes the store files, and no plugin, web or Telegram
 * service is ever loaded.
 *
 * `pluginsDir` mirrors `--plugins-dir` / PKH_PLUGINS_DIR so the integrity check looks
 * where the bot actually loads plugins from, not always at <dataDir>/plugins.
 */
function parseNodeSemver(): [number, number, number] {
  const parts = process.versions.node.split('.').map((n) => Number.parseInt(n, 10) || 0);
  return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

function isAtLeastNode(majorReq: number, minorReq: number): boolean {
  const [major, minor] = parseNodeSemver();
  return major > majorReq || (major === majorReq && minor >= minorReq);
}

function resolvePokshieldPython(configuredPython: string, startDir: string): string {
  if (configuredPython.trim()) return configuredPython.trim();
  if (process.env.PKH_PYTHON?.trim()) return process.env.PKH_PYTHON.trim();
  const candidates = [
    path.resolve(startDir, '../venv/bin/python'),
    path.resolve(startDir, '../.venv/bin/python'),
    path.resolve(process.cwd(), '../venv/bin/python'),
    path.resolve(process.cwd(), '../.venv/bin/python'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'python3';
}

export async function buildDoctorReport(
  dataDir: string,
  options: { pluginsDir?: string; profile?: string; live?: boolean } = {},
): Promise<DoctorReport> {
  const resolvedDataDir = path.resolve(dataDir);
  const pluginsDir =
    options.pluginsDir ?? process.env.PKH_PLUGINS_DIR ?? path.join(resolvedDataDir, 'plugins');
  const ctx = new Context();
  await ctx.use(StorageService, { baseDir: resolvedDataDir, profile: options.profile });

  try {
    const config = ctx.storage.getConfig();

    // Deliberately checked after StorageService was constructed: reading a store creates
    // bot_settings/, and the original doctor reported the same post-creation state.
    const dataDirExists = fs.existsSync(resolvedDataDir);
    const nodeSupportsSqlite = isAtLeastNode(22, 13);
    const nodeRecommended = isAtLeastNode(22, 16);
    const sqliteAvailable = nodeSupportsSqlite && (config.storage.backend !== 'sqlite' || ctx.storage.getSqliteBackend() !== null);
    const networkFs = ctx.storage.detectNetworkFilesystem();
    const walStats = ctx.storage.getWalStats();
    const webBindPublicNoToken =
      config.web.enabled &&
      config.web.host !== '127.0.0.1' &&
      config.web.host !== 'localhost' &&
      config.web.host !== '::1' &&
      !config.web.token;

    const pyBin = resolvePokshieldPython(config.playerok.api.antibot.python, resolvedDataDir);
    const curlCffiProbe = config.playerok.api.antibot.enabled
      ? spawnSync(pyBin, ['-c', 'import curl_cffi; print(curl_cffi.__version__)'], {
          encoding: 'utf8',
          timeout: 3_000,
        })
      : null;
    const curlCffiOk = curlCffiProbe ? curlCffiProbe.status === 0 : true;
    const curlCffiVersion = curlCffiProbe?.stdout?.trim() || '';

    const checks: DoctorCheck[] = [
      {
        id: 'node',
        label: 'Node.js >= 22.13',
        ok: nodeSupportsSqlite,
        detail: nodeRecommended
          ? `${process.version} (встроенный node:sqlite + backup/timeout)`
          : nodeSupportsSqlite
            ? `${process.version} (минимум 22.13 соблюдён; для sqlite.backup() рекомендуется >= 22.16)`
            : `${process.version} (требуется >= 22.13.0)`,
      },
      {
        id: 'sqlite-wal',
        label: 'SQLite WAL / Файловая система',
        ok: sqliteAvailable && !networkFs,
        detail: networkFs
          ? `обнаружена сетевая ФС (${networkFs}) — WAL небезопасен, используйте локальный диск`
          : `бэкенд=${config.storage.backend}${walStats ? `, WAL frames=${walStats.log}/${walStats.checkpointed}` : ''}`,
      },
      {
        id: 'pokshield',
        label: 'Антибот pokshield (curl_cffi)',
        ok: !config.playerok.api.antibot.enabled || config.playerok.api.antibot.mode === 'off' || curlCffiOk,
        detail: !config.playerok.api.antibot.enabled || config.playerok.api.antibot.mode === 'off'
          ? 'отключён в настройках'
          : curlCffiOk
            ? `${pyBin} (curl_cffi ${curlCffiVersion || 'ok'})`
            : `${pyBin}: curl_cffi недоступен (бот работает через direct/fallback)`,
      },
      {
        id: 'web-security',
        label: 'Безопасность Web Admin',
        ok: !webBindPublicNoToken,
        detail: webBindPublicNoToken
          ? `host=${config.web.host} требует PKH_WEB_TOKEN / web.token`
          : config.web.enabled
            ? `${config.web.host}:${config.web.port}${config.web.token ? ' (токен задан)' : ' (loopback)'}`
            : 'веб-панель выключена',
      },
      {
        id: 'data-dir',
        label: 'Каталог данных',
        ok: dataDirExists,
        detail: resolvedDataDir,
      },
      {
        id: 'telegram-token',
        label: 'Telegram Token',
        ok: !config.telegram.enabled || isTgTokenValid(config.telegram.api.token),
        detail: !config.telegram.enabled
          ? 'отключён в настройках (режим Web Admin Panel)'
          : config.telegram.api.token
            ? 'валидный формат'
            : 'не задан',
      },
      {
        id: 'playerok-cookies',
        label: 'PlayerOK Cookies',
        ok: isCookiesValid(config.playerok.api.cookies),
        detail: config.playerok.api.cookies
          ? 'валидный формат'
          : 'не заданы (используйте --dry-run для теста)',
      },
      {
        id: 'telegram-owners',
        label: 'Владельцы Telegram',
        ok: !config.telegram.enabled || config.telegram.bot.signed_users.length > 0,
        detail: !config.telegram.enabled
          ? 'отключён в настройках (режим Web Admin Panel)'
          : `авторизовано: ${config.telegram.bot.signed_users.length}`,
      },
    ];

    if (options.live && config.web.enabled && config.web.port > 0) {
      let liveOk = false;
      let liveDetail = 'не отвечает';
      try {
        const probeHost = config.web.host === '0.0.0.0' ? '127.0.0.1' : config.web.host;
        const res = await fetch(`http://${probeHost}:${config.web.port}/healthz`, {
          signal: AbortSignal.timeout(2_500),
        });
        liveOk = res.ok;
        liveDetail = `HTTP ${res.status}`;
      } catch (err) {
        liveDetail = err instanceof Error ? err.message : String(err);
      }
      checks.push({
        id: 'live-healthz',
        label: 'Live /healthz',
        ok: liveOk,
        detail: liveDetail,
      });
    }

    const marker = ctx.storage.get<BootMarker>('boot_marker');
    const bootMarker: DoctorBootMarkerState | null = marker?.action
      ? {
          action: marker.action,
          timestamp: typeof marker.timestamp === 'number' ? marker.timestamp : null,
        }
      : null;

    const queue = readQueueStats(resolvedDataDir);

    const webPort = String(config.web.port);
    const webEnabled = Boolean(config.web.enabled);
    const webTokenPresent = Boolean(config.web.token);

    // Read-only hash check: an offline `doctor` must see a tampered plugin file even
    // when the bot is not running.
    const pluginIntegrity = verifyPluginIntegrity({
      pluginsDir,
      manifestPath: pluginIntegrityManifestPath(resolvedDataDir),
    });

    const ok =
      checks.every((check) => check.ok) &&
      (queue === null || queue.dead === 0) &&
      bootMarker === null &&
      pluginIntegrity.every((result) => result.ok);

    return {
      version: VERSION,
      nodeVersion: process.version,
      dataDir: resolvedDataDir,
      dataDirExists,
      checks,
      queue,
      bootMarker,
      web: { enabled: webEnabled, port: webPort, tokenPresent: webTokenPresent },
      pluginIntegrity,
      ok,
    };
  } finally {
    await ctx.fiber.dispose();
  }
}
