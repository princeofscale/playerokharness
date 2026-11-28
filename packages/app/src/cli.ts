#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { defineCommand, runMain } from 'citty';
import pc from 'picocolors';
import {
  BackupService,
  Context,
  exportConfigJsonSchema,
  PluginManagerService,
  StorageService,
  VERSION,
  YamlConfigManager,
  type BootMarker,
} from '@pkh/core';
import { createApplication, runDryRunSimulation } from './bootstrap.js';
import { buildDoctorReport } from './doctor.js';
import { SetupWizard } from './setup/cli-wizard.js';
import type { SetupMode } from './setup/presets.js';

function resolveDataDir(raw?: string): string {
  return path.resolve(raw?.trim() || process.env.PKH_DATA_DIR || process.cwd());
}

function resolvePluginsDir(raw?: string): string | undefined {
  return raw?.trim() || process.env.PKH_PLUGINS_DIR || undefined;
}

const commonDataArgs = {
  'data-dir': {
    type: 'string' as const,
    description: 'Каталог данных (settings.yaml, .credentials.yaml, bot_data/, plugins/)',
  },
  profile: {
    type: 'string' as const,
    description: 'Профиль конфигурации (profiles/<имя>/pkh.patch.yaml)',
  },
};

async function executeStart(args: {
  'data-dir'?: string;
  'plugins-dir'?: string;
  profile?: string;
  storage?: string;
  'dry-run'?: boolean;
  simulate?: boolean;
  'no-telegram'?: boolean;
  web?: boolean;
  'web-host'?: string;
  'web-port'?: string;
  'web-token'?: string;
}): Promise<void> {
  const dataDir = resolveDataDir(args['data-dir']);
  const pluginsDir = resolvePluginsDir(args['plugins-dir']);
  const profile = args.profile?.trim() || undefined;
  const storageRaw = args.storage?.trim();
  if (storageRaw && storageRaw !== 'json' && storageRaw !== 'sqlite') {
    throw new Error(`Некорректный --storage «${storageRaw}» (допустимо: json, sqlite)`);
  }

  const dryRun = Boolean(args['dry-run'] || args.simulate);
  const simulate = Boolean(args.simulate);
  const enableTelegram = args['no-telegram'] || simulate ? false : undefined;

  const webPortRaw = args['web-port'] !== undefined ? Number(args['web-port']) : undefined;
  if (
    webPortRaw !== undefined &&
    (!Number.isInteger(webPortRaw) || webPortRaw < 0 || webPortRaw > 65535)
  ) {
    throw new Error(`Некорректный --web-port: ${String(args['web-port'])}`);
  }

  const app = await createApplication({
    dataDir,
    profile,
    storageBackend: storageRaw as 'json' | 'sqlite' | undefined,
    pluginsDir,
    dryRun,
    enableTelegram,
    enableTimers: !simulate,
    enableInstanceLock: !simulate,
    enableWeb: args.web ? true : undefined,
    webHost: args['web-host']?.trim() || undefined,
    webPort: webPortRaw,
    webToken: args['web-token']?.trim() || undefined,
  });

  const dashboard = app.ctx.get('webDashboard', false);
  if (dashboard?.address) {
    const shown = dashboard.address.host === '0.0.0.0' ? '127.0.0.1' : dashboard.address.host;
    app.ctx
      .logger('pkh')
      .info(`Дашборд: http://${shown}:${dashboard.address.port}/ (админка: /admin)`);
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const log = app.ctx.logger('pkh');
    log.info(`Получен сигнал ${signal}, завершаю работу...`);
    try {
      await app.stop();
    } catch (err) {
      log.error(`Ошибка при остановке: ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  app.ctx.on('bot/shutdown', () => {
    const marker = app.ctx.storage.get<BootMarker>('boot_marker');
    if (marker?.action !== 'restart') return;
    void shutdown('telegram /restart');
  });

  await app.start();

  if (simulate) {
    await runDryRunSimulation(app.ctx);
    await app.stop();
  }
}

const startCommand = defineCommand({
  meta: {
    name: 'start',
    description: 'Запустить PlayerOK Harness',
  },
  args: {
    ...commonDataArgs,
    'plugins-dir': { type: 'string', description: 'Каталог внешних плагинов' },
    storage: { type: 'string', description: 'Бэкенд хранилища: json | sqlite (WAL)' },
    'dry-run': { type: 'boolean', description: 'Запуск с MockPlayerokTransport без сети' },
    simulate: { type: 'boolean', description: 'Прогнать демо-сценарий в dry-run и завершиться' },
    'no-telegram': { type: 'boolean', description: 'Отключить Telegram-бота' },
    web: { type: 'boolean', description: 'Включить веб-дашборд и админ-панель' },
    'web-host': { type: 'string', description: 'Хост веб-панели (не-loopback требует токен)' },
    'web-port': { type: 'string', description: 'Порт веб-панели' },
    'web-token': { type: 'string', description: 'Токен доступа к веб-панели' },
  },
  async run({ args }) {
    await executeStart(args);
  },
});

const setupCommand = defineCommand({
  meta: {
    name: 'setup',
    description: 'Мастер первичной настройки (CLI / Web localhost / Telegram)',
  },
  args: {
    ...commonDataArgs,
    mode: { type: 'string', description: 'Режим мастера: cli | web | telegram' },
    'setup-port': { type: 'string', description: 'Порт локального веб-мастера (по умолчанию 8788)' },
  },
  async run({ args }) {
    const rawMode = args.mode?.trim().toLowerCase();
    if (rawMode && !['cli', 'web', 'telegram'].includes(rawMode)) {
      throw new Error(`Некорректный --mode «${rawMode}» (допустимо: cli, web, telegram)`);
    }
    const setupPort = args['setup-port'] !== undefined ? Number(args['setup-port']) : undefined;
    const wizard = new SetupWizard({
      dataDir: resolveDataDir(args['data-dir']),
      profile: args.profile?.trim() || undefined,
      mode: rawMode as SetupMode | undefined,
      setupPort,
    });
    await wizard.run();
  },
});

const configCommand = defineCommand({
  meta: {
    name: 'config',
    description: 'Управление слоистой YAML-конфигурацией (dump, path, profiles, validate, diff)',
  },
  subCommands: {
    dump: defineCommand({
      meta: { name: 'dump', description: 'Вывести скомпилированный YAML-конфиг (секреты скрыты)' },
      args: commonDataArgs,
      run({ args }) {
        const mgr = new YamlConfigManager(resolveDataDir(args['data-dir']), args.profile);
        console.log(mgr.dumpCompiledYaml());
      },
    }),
    path: defineCommand({
      meta: { name: 'path', description: 'Показать пути к settings.yaml, .credentials.yaml и профилю' },
      args: commonDataArgs,
      run({ args }) {
        const mgr = new YamlConfigManager(resolveDataDir(args['data-dir']), args.profile);
        console.log(`settings:    ${mgr.settingsPath}`);
        console.log(`credentials: ${mgr.credentials.filePath}`);
        if (mgr.activeProfile) {
          console.log(`profile:     ${mgr.profiles.getPatchPath(mgr.activeProfile)}`);
        }
      },
    }),
    profiles: defineCommand({
      meta: { name: 'profiles', description: 'Список доступных профилей в profiles/' },
      args: commonDataArgs,
      run({ args }) {
        const mgr = new YamlConfigManager(resolveDataDir(args['data-dir']), args.profile);
        const list = mgr.profiles.listProfiles();
        console.log(
          list.length === 0 ? 'Профили пока не созданы (используется default).' : list.join('\n'),
        );
      },
    }),
    validate: defineCommand({
      meta: { name: 'validate', description: 'Проверить синтаксис и схему settings.yaml / профиля / секретов' },
      args: {
        ...commonDataArgs,
        json: { type: 'boolean', description: 'Вывести отчёт в JSON' },
      },
      run({ args }) {
        const mgr = new YamlConfigManager(resolveDataDir(args['data-dir']), args.profile);
        const report = mgr.validate();
        if (args.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(
            report.ok
              ? pc.green(`✅ Конфигурация валидна (профиль: ${report.activeProfile})`)
              : pc.red(`❌ Найдены ошибки конфигурации (${report.errors.length})`),
          );
          for (const w of report.warnings) console.log(pc.yellow(`  ⚠️ ${w}`));
          for (const e of report.errors) console.log(pc.red(`  ✖ ${e}`));
        }
        if (!report.ok) process.exitCode = 1;
      },
    }),
    diff: defineCommand({
      meta: { name: 'diff', description: 'Показать отличия профиля относительно базового settings.yaml' },
      args: commonDataArgs,
      run({ args }) {
        const profile = args.profile?.trim();
        if (!profile) {
          throw new Error('Укажите профиль через --profile <имя>');
        }
        const mgr = new YamlConfigManager(resolveDataDir(args['data-dir']), profile);
        const diffs = mgr.diffProfile(profile);
        if (diffs.length === 0) {
          console.log(`Профиль «${profile}» не отличается от базового settings.yaml.`);
          return;
        }
        for (const d of diffs) {
          console.log(`${pc.cyan(d.path)}: ${pc.dim(JSON.stringify(d.base))} -> ${pc.green(JSON.stringify(d.profile))}`);
        }
      },
    }),
    show: defineCommand({
      meta: { name: 'show', description: 'Показать эффективную конфигурацию с источниками слоёв (--sources)' },
      args: {
        ...commonDataArgs,
        sources: { type: 'boolean', description: 'Показать источник каждого параметра и блокировку env' },
        json: { type: 'boolean', description: 'Вывести в JSON' },
      },
      run({ args }) {
        const mgr = new YamlConfigManager(resolveDataDir(args['data-dir']), args.profile);
        if (args.sources) {
          const entries = mgr.getConfigProvenance();
          if (args.json) {
            console.log(JSON.stringify(entries, null, 2));
            return;
          }
          for (const entry of entries) {
            const lock = entry.lockedByEnv ? pc.yellow(` [locked:${entry.envVar}]`) : '';
            const val = entry.sensitive && entry.value ? '***' : JSON.stringify(entry.value);
            console.log(`${pc.cyan(entry.path)} = ${val}  ${pc.dim(`(${entry.source})`)}${lock}`);
          }
          return;
        }
        console.log(mgr.dumpCompiledYaml());
      },
    }),
    'export-schema': defineCommand({
      meta: { name: 'export-schema', description: 'Экспортировать JSON Schema конфигурации BotConfigSchema (Zod v4)' },
      args: {},
      run() {
        console.log(JSON.stringify(exportConfigJsonSchema(), null, 2));
      },
    }),
  },
});

const pluginsCommand = defineCommand({
  meta: {
    name: 'plugins',
    description: 'Управление внешними плагинами Cordis 4 (list, create)',
  },
  subCommands: {
    list: defineCommand({
      meta: { name: 'list', description: 'Список установленных внешних плагинов' },
      args: {
        'data-dir': commonDataArgs['data-dir'],
        'plugins-dir': { type: 'string', description: 'Каталог плагинов' },
      },
      run({ args }) {
        const dataDir = resolveDataDir(args['data-dir']);
        const targetDir = path.resolve(resolvePluginsDir(args['plugins-dir']) ?? path.join(dataDir, 'plugins'));
        fs.mkdirSync(targetDir, { recursive: true });
        const entries = fs.readdirSync(targetDir, { withFileTypes: true });
        console.log(`\n🔌 Плагины pkh в ${targetDir}:\n`);
        const filtered = entries.filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules');
        if (filtered.length === 0) {
          console.log('  (пусто — создайте шаблон командой: pkh plugins create my-plugin)');
        } else {
          for (const e of filtered) {
            console.log(`  • ${e.name}${e.isDirectory() ? '/' : ''}`);
          }
        }
        console.log('');
      },
    }),
    create: defineCommand({
      meta: { name: 'create', description: 'Сгенерировать новый автономный OOP-плагин' },
      args: {
        name: { type: 'positional', required: true, description: 'Имя плагина' },
        'data-dir': commonDataArgs['data-dir'],
        'plugins-dir': { type: 'string', description: 'Каталог плагинов' },
      },
      async run({ args }) {
        const dataDir = resolveDataDir(args['data-dir']);
        const pluginsDir = resolvePluginsDir(args['plugins-dir']) ?? path.join(dataDir, 'plugins');
        const ctx = new Context();
        await ctx.use(StorageService, { baseDir: dataDir });
        await ctx.use(PluginManagerService, { pluginsDir });
        try {
          const created = ctx.plugins.scaffoldPlugin(args.name);
          console.log(`✅ Создан OOP-плагин «${created.id}»: ${created.filePath}`);
        } finally {
          await ctx.fiber.dispose();
        }
      },
    }),
  },
});

const backupCommand = defineCommand({
  meta: {
    name: 'backup',
    description: 'Создание и восстановление резервных копий (gzip + SHA-256)',
  },
  subCommands: {
    create: defineCommand({
      meta: { name: 'create', description: 'Создать резервную копию данных и настроек' },
      args: {
        'data-dir': commonDataArgs['data-dir'],
        output: { type: 'string', description: 'Путь к выходному файлу .pkhbackup.gz' },
        'include-credentials': {
          type: 'boolean',
          description: 'Включить .credentials.yaml в архив (по умолчанию исключён)',
        },
      },
      run({ args }) {
        const res = BackupService.createBackup({
          dataDir: resolveDataDir(args['data-dir']),
          outputPath: args.output?.trim() || undefined,
          includeCredentials: Boolean(args['include-credentials']),
        });
        console.log(
          `✅ Резервная копия создана: ${res.archivePath} (${res.fileCount} файлов, ${res.bytes} байт, секреты: ${res.includesCredentials ? 'включены' : 'исключены'})`,
        );
      },
    }),
    restore: defineCommand({
      meta: { name: 'restore', description: 'Восстановить резервную копию с проверкой SHA-256' },
      args: {
        'data-dir': commonDataArgs['data-dir'],
        from: { type: 'string', required: true, description: 'Путь к файлу .pkhbackup.gz' },
        'overwrite-credentials': {
          type: 'boolean',
          description: 'Перезаписать .credentials.yaml, если он есть в архиве',
        },
      },
      run({ args }) {
        const res = BackupService.restoreBackup({
          archivePath: args.from,
          dataDir: resolveDataDir(args['data-dir']),
          overwriteCredentials: Boolean(args['overwrite-credentials']),
        });
        console.log(
          `✅ Восстановлено файлов: ${res.restoredFiles.length} (проверено SHA-256: ${res.verifiedCount})` +
            (res.skippedCredentials ? ' · .credentials.yaml пропущен (используйте --overwrite-credentials)' : ''),
        );
      },
    }),
  },
});

const migrateCommand = defineCommand({
  meta: {
    name: 'migrate',
    description: 'Миграция хранилища (JSON -> встроенный SQLite WAL)',
  },
  subCommands: {
    sqlite: defineCommand({
      meta: { name: 'sqlite', description: 'Импортировать bot_settings/*.json и bot_data/*.json в bot_data/playerok.sqlite (WAL)' },
      args: {
        'data-dir': commonDataArgs['data-dir'],
        overwrite: { type: 'boolean', description: 'Перезаписать существующие ключи в SQLite' },
      },
      async run({ args }) {
        const dataDir = resolveDataDir(args['data-dir']);
        const ctx = new Context();
        await ctx.use(StorageService, { baseDir: dataDir });
        try {
          const report = ctx.storage.migrateJsonToSqlite(Boolean(args.overwrite));
          ctx.storage.updateConfig((cfg) => {
            cfg.storage.backend = 'sqlite';
          });
          console.log(
            `✅ Миграция в SQLite WAL завершена (${ctx.storage.getSqlitePath()}): импортировано ${report.imported.length}, пропущено ${report.skipped.length}, ошибок ${report.errors.length}`,
          );
          if (report.errors.length > 0) {
            for (const e of report.errors) console.error(`  ✖ ${e.store}: ${e.error}`);
            process.exitCode = 1;
          }
        } finally {
          await ctx.fiber.dispose();
        }
      },
    }),
  },
});

const doctorCommand = defineCommand({
  meta: {
    name: 'doctor',
    description: 'Диагностика конфигурации, очереди, целостности плагинов и готовности',
  },
  args: {
    ...commonDataArgs,
    'plugins-dir': { type: 'string', description: 'Каталог плагинов' },
    json: { type: 'boolean', description: 'Вывести отчёт одним JSON-объектом' },
  },
  async run({ args }) {
    const report = await buildDoctorReport(resolveDataDir(args['data-dir']), {
      pluginsDir: resolvePluginsDir(args['plugins-dir']),
      profile: args.profile?.trim() || undefined,
      live: Boolean((args as { live?: boolean }).live),
    });
    if (args.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(`\n🩺 Диагностика PlayerOK Harness (pkh) v${report.version}\n`);
    for (const check of report.checks) {
      console.log(`  ${check.ok ? '✅' : '⚠️'} ${check.label}: ${check.detail}`);
    }
    if (report.queue) {
      console.log(
        `  ${report.queue.dead > 0 ? '⚠️' : '✅'} Очередь повторов: ожидает ${report.queue.pending}, в Dead-Letter ${report.queue.dead}`,
      );
    }
    if (report.bootMarker) {
      console.log(
        `  ⚠️ Boot-маркер: «${report.bootMarker.action}» (прошлый запуск не завершился штатно)`,
      );
    }
    console.log(
      `  ${report.web.enabled ? '✅' : '⚠️'} Веб-панель: ${report.web.enabled ? `включена (порт ${report.web.port})` : 'выключена'}${report.web.enabled && !report.web.tokenPresent ? ' — токен не задан, только loopback' : ''}\n`,
    );
  },
});

const importConfigCommand = defineCommand({
  meta: {
    name: 'import-config',
    description: 'Импортировать legacy JSON-настройки в settings.yaml + .credentials.yaml',
  },
  args: {
    from: { type: 'string', required: true, description: 'Исходный каталог с bot_settings/ и bot_data/' },
    'data-dir': commonDataArgs['data-dir'],
  },
  async run({ args }) {
    const dataDir = resolveDataDir(args['data-dir']);
    const srcRoot = path.resolve(args.from);
    if (!fs.existsSync(srcRoot)) {
      throw new Error(`Исходный каталог не найден: ${srcRoot}`);
    }
    const folders = ['bot_settings', 'bot_data'];
    const backupRoot = path.join(
      dataDir,
      `import-backup-${new Date().toISOString().replace(/[:.]/g, '-')}`,
    );
    let copied = 0;
    let backedUp = 0;

    for (const folder of folders) {
      const srcFolder = path.join(srcRoot, folder);
      if (!fs.existsSync(srcFolder)) continue;
      const dstFolder = path.join(dataDir, folder);
      fs.mkdirSync(dstFolder, { recursive: true });
      for (const file of fs.readdirSync(srcFolder)) {
        if (!file.endsWith('.json')) continue;
        const dstPath = path.join(dstFolder, file);
        if (fs.existsSync(dstPath)) {
          const backupFolder = path.join(backupRoot, folder);
          fs.mkdirSync(backupFolder, { recursive: true });
          fs.copyFileSync(dstPath, path.join(backupFolder, file));
          backedUp += 1;
        }
        fs.copyFileSync(path.join(srcFolder, file), dstPath);
        copied += 1;
      }
    }

    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dataDir });
    ctx.storage.getConfig();
    ctx.storage.getMessages();
    ctx.storage.getBlacklist();
    await ctx.fiber.dispose();

    console.log(
      `✅ Импорт завершён: скопировано и мигрировано в settings.yaml/.credentials.yaml (${copied} JSON-файлов)` +
        (backedUp > 0 ? `\n💾 Резервная копия прежних файлов: ${backupRoot}` : ''),
    );
  },
});

const mainCommand = defineCommand({
  meta: {
    name: 'pkh',
    version: VERSION,
    description: 'PlayerOK Harness (pkh) — Cordis 4 · TypeScript OOP · Layered YAML & SQLite WAL',
  },
  args: {
    ...commonDataArgs,
    'dump-config': { type: 'boolean', description: 'Сокращение для «pkh config dump»' },
  },
  subCommands: {
    start: startCommand,
    setup: setupCommand,
    config: configCommand,
    plugins: pluginsCommand,
    backup: backupCommand,
    migrate: migrateCommand,
    doctor: doctorCommand,
    'import-config': importConfigCommand,
    dev: defineCommand({
      meta: { name: 'dev', description: 'Инструменты разработчика (scrub-fixture)' },
      subCommands: {
        'scrub-fixture': defineCommand({
          meta: { name: 'scrub-fixture', description: 'Обезличить JSON/HAR-фикстуру от токенов, cookie и PII' },
          args: {
            input: { type: 'positional', required: true, description: 'Путь к JSON файлу' },
            output: { type: 'string', description: 'Куда сохранить (по умолчанию stdout)' },
          },
          run({ args }) {
            const raw = fs.readFileSync(path.resolve(args.input), 'utf8');
            const scrubbed = raw
              .replace(/(golden_key|PHPSESSID|sessionid|__ddg[0-9a-z_]*|token|authorization|cookie)\s*[:=]\s*["']?[^"',;\s}]+/gi, '$1=[REDACTED]')
              .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL_REDACTED]')
              .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1[USER]:[PASS]@');
            if (args.output) {
              fs.writeFileSync(path.resolve(args.output), scrubbed, 'utf8');
              console.log(`✅ Обезличенная фикстура сохранена: ${path.resolve(args.output)}`);
            } else {
              console.log(scrubbed);
            }
          },
        }),
      },
    }),
  },
  async run({ args }) {
    if (args['dump-config']) {
      const mgr = new YamlConfigManager(resolveDataDir(args['data-dir']), args.profile);
      console.log(mgr.dumpCompiledYaml());
      return;
    }
    // If invoked with no subcommand (e.g. `pkh`), default to `start`
    if (process.argv.slice(2).every((tok) => tok.startsWith('-'))) {
      await executeStart(args);
    }
  },
});

void runMain(mainCommand);
