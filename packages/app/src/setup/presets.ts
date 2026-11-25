import {
  normalizeCustomApiUrl,
  type BotConfig,
  type StorageService,
} from '@pkh/core';

export type SetupMode = 'cli' | 'web' | 'telegram';
export type ControlMode = 'web' | 'telegram' | 'both';
export type SetupPresetId = 'quick' | 'full-shop' | 'monitor' | 'custom';

export interface SetupPresetDefinition {
  id: SetupPresetId;
  label: string;
  description: string;
  apply(cfg: BotConfig): void;
}

export interface SetupFormInput {
  profile?: string;
  preset: SetupPresetId;
  controlMode?: ControlMode;
  telegramEnabled?: boolean;
  telegramToken?: string;
  telegramApiUrl?: string;
  telegramProxy?: string;
  playerokCookies?: string;
  playerokProxy?: string;
  playerokUserAgent?: string;
  watermarkEnabled?: boolean;
  watermarkValue?: string;
  autoRestoreSold?: boolean;
  autoRestoreExpired?: boolean;
  autoCompleteEnabled?: boolean;
  autoBumpEnabled?: boolean;
  blacklistAutoRefund?: boolean;
  notificationsEnabled?: boolean;
  storageBackend?: 'json' | 'sqlite';
  logFormat?: 'text' | 'json';
  webEnabled?: boolean;
  webHost?: string;
  webPort?: number;
  webToken?: string;
  webSecureCookie?: boolean;
  strictPluginIntegrity?: boolean;
}

/**
 * OOP catalog of setup presets and atomic applicator writing structured settings
 * to `settings.yaml`, secrets to `.credentials.yaml`, and optional profile patches
 * to `profiles/<name>/pkh.patch.yaml`.
 */
export class SetupPresetCatalog {
  public static readonly PRESETS: readonly SetupPresetDefinition[] = [
    {
      id: 'quick',
      label: '⚡ Быстрый старт',
      description: 'Уведомления, автовосстановление проданных товаров и базовые ответы в чат',
      apply(cfg) {
        cfg.playerok.auto_restore_items.sold = true;
        cfg.playerok.auto_restore_items.expired = false;
        cfg.playerok.auto_complete_deals.enabled = false;
        cfg.playerok.auto_bump_items.enabled = false;
        cfg.playerok.notifications.enabled = true;
        cfg.web.enabled = true;
        cfg.web.host = '127.0.0.1';
        cfg.web.port = 8787;
      },
    },
    {
      id: 'full-shop',
      label: '🏪 Полная автоматизация магазина',
      description:
        'Автовыдача, автоподтверждение, автовосстановление (sold + expired), автоподнятие, ЧС-возвраты, веб-дашборд и строгая проверка плагинов',
      apply(cfg) {
        cfg.playerok.auto_restore_items.sold = true;
        cfg.playerok.auto_restore_items.expired = true;
        cfg.playerok.auto_complete_deals.enabled = true;
        cfg.playerok.auto_bump_items.enabled = true;
        cfg.playerok.blacklist.auto_refund = true;
        cfg.playerok.notifications.enabled = true;
        cfg.plugins.strict_integrity = true;
        cfg.web.enabled = true;
        cfg.web.host = '127.0.0.1';
        cfg.web.port = 8787;
      },
    },
    {
      id: 'monitor',
      label: '👁️ Только мониторинг и аналитика',
      description: 'Без мутаций на PlayerOK: уведомления в Telegram, аудит и веб-дашборд',
      apply(cfg) {
        cfg.playerok.auto_restore_items.sold = false;
        cfg.playerok.auto_restore_items.expired = false;
        cfg.playerok.auto_complete_deals.enabled = false;
        cfg.playerok.auto_bump_items.enabled = false;
        cfg.playerok.auto_withdrawal.enabled = false;
        cfg.playerok.blacklist.auto_refund = false;
        cfg.playerok.notifications.enabled = true;
        cfg.web.enabled = true;
        cfg.web.host = '127.0.0.1';
        cfg.web.port = 8787;
      },
    },
    {
      id: 'custom',
      label: '🎛️ Кастомная настройка под себя',
      description: 'Ручной выбор каждого модуля, порта веб-панели и параметров безопасности',
      apply() {
        // Explicit user selections apply directly below
      },
    },
  ];

  public static find(id: SetupPresetId): SetupPresetDefinition {
    return this.PRESETS.find((p) => p.id === id) ?? this.PRESETS[0];
  }

  /**
   * Applies preset + custom form inputs to `StorageService` (which automatically
   * separates secrets into `.credentials.yaml` and structural config into `settings.yaml`).
   * If a non-default profile is specified, also creates `profiles/<profile>/pkh.patch.yaml`.
   */
  public static applyToStorage(
    storage: StorageService,
    input: SetupFormInput,
  ): {
    config: BotConfig;
    settingsPath: string;
    credentialsPath: string;
    profilePatchPath?: string;
  } {
    const cfg = storage.getConfig();
    const preset = this.find(input.preset);
    preset.apply(cfg);

    if (input.controlMode === 'web') {
      cfg.web.enabled = true;
      cfg.telegram.enabled = false;
    } else if (input.controlMode === 'telegram') {
      cfg.web.enabled = false;
      cfg.telegram.enabled = true;
    } else if (input.controlMode === 'both') {
      cfg.web.enabled = true;
      cfg.telegram.enabled = true;
    }

    if (input.telegramEnabled !== undefined) cfg.telegram.enabled = input.telegramEnabled;
    if (input.telegramToken?.trim()) cfg.telegram.api.token = input.telegramToken.trim();
    if (input.telegramApiUrl !== undefined) {
      cfg.telegram.api.custom_api_url = input.telegramApiUrl.trim()
        ? normalizeCustomApiUrl(input.telegramApiUrl.trim())
        : '';
    }
    if (input.telegramProxy !== undefined) cfg.telegram.api.proxy = input.telegramProxy.trim();

    if (input.playerokCookies?.trim()) cfg.playerok.api.cookies = input.playerokCookies.trim();
    if (input.playerokProxy !== undefined) cfg.playerok.api.proxy = input.playerokProxy.trim();
    if (input.playerokUserAgent !== undefined) {
      cfg.playerok.api.user_agent = input.playerokUserAgent.trim();
    }

    if (input.watermarkEnabled !== undefined) cfg.playerok.watermark.enabled = input.watermarkEnabled;
    if (input.watermarkValue !== undefined && input.watermarkValue.trim()) {
      cfg.playerok.watermark.value = input.watermarkValue.trim();
    }

    if (input.autoRestoreSold !== undefined) cfg.playerok.auto_restore_items.sold = input.autoRestoreSold;
    if (input.autoRestoreExpired !== undefined) {
      cfg.playerok.auto_restore_items.expired = input.autoRestoreExpired;
    }
    if (input.autoCompleteEnabled !== undefined) {
      cfg.playerok.auto_complete_deals.enabled = input.autoCompleteEnabled;
    }
    if (input.autoBumpEnabled !== undefined) {
      cfg.playerok.auto_bump_items.enabled = input.autoBumpEnabled;
    }
    if (input.blacklistAutoRefund !== undefined) {
      cfg.playerok.blacklist.auto_refund = input.blacklistAutoRefund;
    }
    if (input.notificationsEnabled !== undefined) {
      cfg.playerok.notifications.enabled = input.notificationsEnabled;
    }

    if (input.webEnabled !== undefined) cfg.web.enabled = input.webEnabled;
    if (input.webHost?.trim()) cfg.web.host = input.webHost.trim();
    if (
      input.webPort !== undefined &&
      Number.isInteger(input.webPort) &&
      input.webPort >= 0 &&
      input.webPort <= 65535
    ) {
      cfg.web.port = input.webPort;
    }
    if (input.webToken !== undefined && input.webToken.trim()) {
      cfg.web.token = input.webToken.trim();
    }
    if (input.webSecureCookie !== undefined) cfg.web.secure_cookie = input.webSecureCookie;
    if (input.strictPluginIntegrity !== undefined) {
      cfg.plugins.strict_integrity = input.strictPluginIntegrity;
    }
    if (input.storageBackend === 'sqlite' || input.storageBackend === 'json') {
      cfg.storage.backend = input.storageBackend;
    }
    if (input.logFormat === 'json' || input.logFormat === 'text') {
      cfg.logs.format = input.logFormat;
    }

    const saved = storage.setConfig(cfg);

    let profilePatchPath: string | undefined;
    const profileName = input.profile?.trim();
    if (profileName && profileName !== 'default') {
      profilePatchPath = storage.configManager.profiles.savePatch(profileName, {
        telegram: {
          enabled: saved.telegram.enabled,
        },
        storage: {
          backend: saved.storage.backend,
        },
        logs: {
          format: saved.logs.format,
        },
        playerok: {
          auto_restore_items: {
            sold: saved.playerok.auto_restore_items.sold,
            expired: saved.playerok.auto_restore_items.expired,
          },
          auto_complete_deals: {
            enabled: saved.playerok.auto_complete_deals.enabled,
          },
          auto_bump_items: {
            enabled: saved.playerok.auto_bump_items.enabled,
          },
          blacklist: {
            auto_refund: saved.playerok.blacklist.auto_refund,
          },
          notifications: {
            enabled: saved.playerok.notifications.enabled,
          },
        },
        plugins: {
          strict_integrity: saved.plugins.strict_integrity,
        },
        web: {
          enabled: saved.web.enabled,
          host: saved.web.host,
          port: saved.web.port,
          secure_cookie: saved.web.secure_cookie,
        },
      });
    }

    return {
      config: saved,
      settingsPath: storage.configManager.settingsPath,
      credentialsPath: storage.configManager.credentials.filePath,
      profilePatchPath,
    };
  }
}
