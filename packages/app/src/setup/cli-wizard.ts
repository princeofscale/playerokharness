import * as p from '@clack/prompts';
import pc from 'picocolors';
import {
  AccessService,
  Context,
  isCookiesValid,
  isProxyValid,
  isTgTokenValid,
  StorageService,
  VERSION,
} from '@pkh/core';
import { createApplication } from '../bootstrap.js';
import {
  SetupPresetCatalog,
  type ControlMode,
  type SetupFormInput,
  type SetupMode,
  type SetupPresetId,
} from './presets.js';
import { buildAntibotOptions } from './antibot-options.js';
import { bypassProviderLabel, SetupConnectionTester } from './connection-tester.js';
import { WebSetupServer } from './web-setup-server.js';

export interface SetupWizardOptions {
  dataDir: string;
  profile?: string;
  mode?: SetupMode;
  setupPort?: number;
}

/**
 * Unified OOP Setup Wizard orchestrator letting the operator choose WHERE and HOW
 * to configure PlayerOK Harness on first launch:
 * - `cli`: styled interactive terminal wizard (`@clack/prompts`)
 * - `web`: localhost browser setup wizard (`http://127.0.0.1:8788`)
 * - `telegram`: minimal Telegram token bootstrap -> full configuration inside Telegram Setup Mode
 */
export class SetupWizard {
  constructor(private readonly options: SetupWizardOptions) {}

  public async run(): Promise<void> {
    p.intro(pc.bgCyan(pc.black(` PlayerOK Harness (pkh) v${VERSION} — Мастер настройки `)));

    let mode = this.options.mode;
    if (!mode) {
      const selected = await p.select({
        message: 'Где и как вы хотите настроить бота?',
        options: [
          {
            value: 'cli' as const,
            label: '🖥️  В терминале (интерактивный CLI-мастер)',
            hint: 'Пошаговая настройка с пресетами и проверкой формата',
          },
          {
            value: 'web' as const,
            label: '🌐 В браузере (локальный Web-мастер на localhost)',
            hint: `Откроет локальную страницу http://127.0.0.1:${this.options.setupPort ?? 8788}`,
          },
          {
            value: 'telegram' as const,
            label: '🤖 Через Telegram-бота (Setup Mode)',
            hint: 'Введите только токен бота и завершите настройку кнопками в Telegram',
          },
        ],
      });
      if (p.isCancel(selected)) {
        p.cancel('Настройка отменена.');
        return;
      }
      mode = selected;
    }

    if (mode === 'web') {
      await this.runWebWizard();
      return;
    }
    if (mode === 'telegram') {
      await this.runTelegramWizard();
      return;
    }
    await this.runCliWizard();
  }

  private async runCliWizard(): Promise<void> {
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: this.options.dataDir, profile: this.options.profile });
    await ctx.use(AccessService);

    try {
      const current = ctx.storage.getConfig();

      const profileRaw = await p.text({
        message: 'Имя профиля конфигурации',
        placeholder: 'default',
        defaultValue: this.options.profile ?? 'default',
        validate: (v) =>
          v && !/^[a-zA-Z0-9_-]+$/.test(v.trim())
            ? 'Допустимы только латинские буквы, цифры, - и _'
            : undefined,
      });
      if (p.isCancel(profileRaw)) {
        p.cancel('Настройка отменена.');
        return;
      }

      const defaultControlMode: ControlMode =
        current.telegram.enabled && current.web.enabled
          ? 'both'
          : current.telegram.enabled
            ? 'telegram'
            : 'web';

      const controlMode = await p.select({
        message: 'Как вы хотите управлять PlayerOK Harness?',
        initialValue: defaultControlMode,
        options: [
          {
            value: 'both' as const,
            label: 'Web Admin Panel + Telegram-бот (Рекомендуется)',
            hint: 'Полное управление в браузере и через Telegram одновременно',
          },
          {
            value: 'web' as const,
            label: 'Только Web Admin Panel (без Telegram)',
            hint: 'Telegram-бот отключён, управление только через локальный веб-интерфейс',
          },
          {
            value: 'telegram' as const,
            label: 'Только Telegram-бот',
            hint: 'Веб-интерфейс отключён, управление через Telegram',
          },
        ],
      });
      if (p.isCancel(controlMode)) {
        p.cancel('Настройка отменена.');
        return;
      }

      const preset = await p.select({
        message: 'Выберите стартовый пресет под ваш сценарий',
        options: SetupPresetCatalog.PRESETS.map((pr) => ({
          value: pr.id,
          label: pr.label,
          hint: pr.description,
        })),
      });
      if (p.isCancel(preset)) {
        p.cancel('Настройка отменена.');
        return;
      }

      let tgToken = '';
      if (controlMode !== 'web') {
        const enteredTg = await p.password({
          message: `Telegram Bot Token ${current.telegram.api.token ? pc.dim('(Enter — оставить текущий)') : ''}`,
          validate: (v) =>
            v && v.trim() && !isTgTokenValid(v.trim())
              ? 'Ожидается формат <digits>:<35 символов> (от @BotFather)'
              : undefined,
        });
        if (p.isCancel(enteredTg)) {
          p.cancel('Настройка отменена.');
          return;
        }
        tgToken = enteredTg?.trim() ?? '';
      } else {
        p.log.info('Режим «Только Web Admin Panel»: настройка Telegram пропущена.');
      }

      const cookies = await p.password({
        message: `PlayerOK Cookies (token=...; cf_clearance=...) ${current.playerok.api.cookies ? pc.dim('(Enter — оставить текущие)') : pc.dim('(Enter — пропустить для --dry-run)')}`,
        validate: (v) =>
          v && v.trim() && !isCookiesValid(v.trim())
            ? 'Cookies должны содержать пары key=value'
            : undefined,
      });
      if (p.isCancel(cookies)) {
        p.cancel('Настройка отменена.');
        return;
      }

      const effectiveCookies = cookies?.trim() || current.playerok.api.cookies;
      if (effectiveCookies) {
        const wantCheck = await p.confirm({
          message: 'Проверить рабочие ли PlayerOK cookies прямо сейчас (read-only запрос)?',
          initialValue: true,
        });
        if (p.isCancel(wantCheck)) {
          p.cancel('Настройка отменена.');
          return;
        }
        if (wantCheck) {
          const spin = p.spinner();
          spin.start('Проверяю cookies через PlayerOK GraphQL (при 403 — цепочка antibot)...');
          const antibot = buildAntibotOptions(current.playerok.api);
          const probe = await SetupConnectionTester.testPlayerokCookies({
            cookies: effectiveCookies,
            proxy: current.playerok.api.proxy,
            antibot,
          });
          spin.stop(
            probe.ok
              ? pc.green(`Подключено (${probe.latencyMs} мс)`)
              : pc.yellow(`Проверка не пройдена (${probe.status}, ${probe.latencyMs} мс)`),
          );
          p.log.message(`${probe.message}${probe.hint ? `\n${pc.dim(probe.hint)}` : ''}`);
          if (probe.bypass) {
            p.log.success(
              `DDoS-Guard обойдён через ${bypassProviderLabel(probe.bypass)}${probe.antibot ? ` (отпечаток ${probe.antibot.impersonate}, +${probe.antibot.latencyMs} мс)` : ''}`,
            );
          }
        }
      }

      const configureNetwork = await p.confirm({
        message: 'Настроить прокси или Cloudflare Worker для Telegram/PlayerOK?',
        initialValue: false,
      });
      if (p.isCancel(configureNetwork)) {
        p.cancel('Настройка отменена.');
        return;
      }

      let telegramApiUrl = current.telegram.api.custom_api_url;
      let telegramProxy = current.telegram.api.proxy;
      let playerokProxy = current.playerok.api.proxy;

      if (configureNetwork) {
        const apiUrlAns = await p.text({
          message: 'Кастомный Telegram API URL / Cloudflare Worker (Enter — пропустить)',
          defaultValue: telegramApiUrl,
        });
        if (p.isCancel(apiUrlAns)) return p.cancel('Настройка отменена.');
        telegramApiUrl = apiUrlAns.trim();

        const tgProxyAns = await p.text({
          message: 'Прокси для Telegram (ip:port или user:pass@ip:port)',
          defaultValue: telegramProxy,
          validate: (v) => (v && v.trim() && !isProxyValid(v.trim()) ? 'Некорректный формат прокси' : undefined),
        });
        if (p.isCancel(tgProxyAns)) return p.cancel('Настройка отменена.');
        telegramProxy = tgProxyAns.trim();

        const plProxyAns = await p.text({
          message: 'Прокси для PlayerOK (ip:port или user:pass@ip:port)',
          defaultValue: playerokProxy,
          validate: (v) => (v && v.trim() && !isProxyValid(v.trim()) ? 'Некорректный формат прокси' : undefined),
        });
        if (p.isCancel(plProxyAns)) return p.cancel('Настройка отменена.');
        playerokProxy = plProxyAns.trim();
      }

      const input: SetupFormInput = {
        profile: profileRaw.trim() || 'default',
        preset: preset as SetupPresetId,
        controlMode: controlMode as ControlMode,
        telegramEnabled: controlMode !== 'web',
        webEnabled: controlMode !== 'telegram',
        telegramToken: tgToken || undefined,
        telegramApiUrl,
        telegramProxy,
        playerokCookies: cookies?.trim() || undefined,
        playerokProxy,
      };

      if (preset === 'custom') {
        const modules = await p.multiselect({
          message: 'Выберите активные модули (пробел — отметить, Enter — подтвердить)',
          required: false,
          options: [
            { value: 'restore_sold', label: 'Автовосстановление проданных товаров' },
            { value: 'restore_expired', label: 'Автовосстановление истёкших товаров' },
            { value: 'auto_complete', label: 'Автоподтверждение сделок' },
            { value: 'auto_bump', label: 'Автоподнятие товаров' },
            { value: 'bl_refund', label: 'Автовозврат сделок покупателям из ЧС' },
            ...(controlMode !== 'web'
              ? [{ value: 'notifications', label: 'Уведомления в Telegram' }]
              : []),
            { value: 'strict_integrity', label: 'Строгая проверка SHA-256 плагинов' },
          ],
          initialValues:
            controlMode !== 'web' ? ['restore_sold', 'notifications'] : ['restore_sold'],
        });
        if (p.isCancel(modules)) return p.cancel('Настройка отменена.');
        const picked = new Set(modules);
        input.autoRestoreSold = picked.has('restore_sold');
        input.autoRestoreExpired = picked.has('restore_expired');
        input.autoCompleteEnabled = picked.has('auto_complete');
        input.autoBumpEnabled = picked.has('auto_bump');
        input.blacklistAutoRefund = picked.has('bl_refund');
        if (controlMode !== 'web') {
          input.notificationsEnabled = picked.has('notifications');
        }
        input.strictPluginIntegrity = picked.has('strict_integrity');
      }

      const applied = SetupPresetCatalog.applyToStorage(ctx.storage, input);
      const savedCfg = ctx.storage.getConfig();
      const ownerCode = ctx.access.getOwnerCode();

      const summaryLines = [
        `${pc.green('settings.yaml')}:     ${applied.settingsPath}`,
        `${pc.yellow('.credentials.yaml')}: ${applied.credentialsPath} ${pc.dim('(chmod 0600)')}`,
        ...(applied.profilePatchPath ? [`${pc.cyan('Профиль')}:           ${applied.profilePatchPath}`] : []),
        `Режим управления:  ${controlMode === 'web' ? 'Только Web Admin Panel' : controlMode === 'telegram' ? 'Только Telegram-бот' : 'Web Admin Panel + Telegram-бот'}`,
      ];
      if (savedCfg.web.enabled) {
        summaryLines.push(
          '',
          `Web Admin Panel:   ${pc.cyan(`http://${savedCfg.web.host}:${savedCfg.web.port}/admin`)}`,
        );
      }
      if (savedCfg.telegram.enabled) {
        summaryLines.push(
          '',
          `Код владельца Telegram: ${pc.bold(`owner_${ownerCode}`)}`,
          `Отправьте боту: ${pc.cyan(`/start owner_${ownerCode}`)}`,
        );
      }

      p.note(summaryLines.join('\n'), 'Конфигурация сохранена');

      p.outro(
        pc.green(
          `Готово! Запустите бота командой: pkh start${input.profile !== 'default' ? ` --profile ${input.profile}` : ''}`,
        ),
      );
    } finally {
      await ctx.fiber.dispose();
    }
  }

  private async runWebWizard(): Promise<void> {
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const server = new WebSetupServer({
      dataDir: this.options.dataDir,
      profile: this.options.profile,
      port: this.options.setupPort ?? 8788,
      onCompleted: (result) => {
        p.note(
          [
            `Настройки: ${result.settingsPath}`,
            `Секреты:   ${result.credentialsPath}`,
            ...(result.profilePatchPath ? [`Профиль:   ${result.profilePatchPath}`] : []),
            `Код владельца: /start owner_${result.ownerCode}`,
          ].join('\n'),
          '✅ Сохранено из веб-мастера',
        );
        setTimeout(() => resolveDone(), 800);
      },
    });

    const url = await server.start();
    p.note(
      [
        `Откройте в браузере: ${pc.cyan(pc.bold(url))}`,
        pc.dim('После сохранения настроек мастер автоматически завершится (или нажмите Ctrl+C).'),
      ].join('\n'),
      '🌐 Локальный Web-мастер запущен',
    );

    const onSigint = () => resolveDone();
    process.once('SIGINT', onSigint);
    try {
      await donePromise;
    } finally {
      process.off('SIGINT', onSigint);
      await server.stop();
    }
    p.outro(pc.green('Web-мастер завершил работу. Запустите бота: pkh start'));
  }

  private async runTelegramWizard(): Promise<void> {
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: this.options.dataDir, profile: this.options.profile });
    await ctx.use(AccessService);

    let token = ctx.storage.getConfig().telegram.api.token;
    try {
      if (!token) {
        const entered = await p.password({
          message: 'Введите Telegram Bot Token (от @BotFather) для запуска Setup Mode в Telegram',
          validate: (v) =>
            !v || !isTgTokenValid(v.trim())
              ? 'Ожидается корректный токен <digits>:<35 символов>'
              : undefined,
        });
        if (p.isCancel(entered)) {
          p.cancel('Настройка отменена.');
          return;
        }
        token = entered.trim();
        ctx.storage.updateConfig((cfg) => {
          cfg.telegram.api.token = token;
        });
      }
      const ownerCode = ctx.access.getOwnerCode();
      p.note(
        [
          `Токен сохранён в ${ctx.storage.configManager.credentials.filePath} (chmod 0600).`,
          `Одноразовый код владельца: ${pc.bold(`/start owner_${ownerCode}`)}`,
          'Запускаю Telegram-бота в Setup Mode — настройте PlayerOK и модули прямо в Telegram.',
        ].join('\n'),
        '🤖 Настройка через Telegram',
      );
    } finally {
      await ctx.fiber.dispose();
    }

    const app = await createApplication({
      dataDir: this.options.dataDir,
      profile: this.options.profile,
      enableSetupMode: true,
      enableTelegram: true,
    });
    await app.start();
    const shutdown = async () => {
      await app.stop();
      process.exit(0);
    };
    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
  }
}
