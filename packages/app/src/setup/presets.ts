import {
  normalizeCustomApiUrl,
  type BotConfig,
  type StorageService,
} from '@pkh/core';

export type SetupMode = 'cli' | 'web' | 'telegram';
export type ControlMode = 'web' | 'telegram' | 'both';
export type SetupPresetId = 'quick' | 'full-shop' | 'monitor' | 'custom';
export type SetupAntibotMode = 'off' | 'auto' | 'always';
export type SetupPublishStatus = 'last' | 'free' | 'premium';
export type SetupBumpMode = 'interval' | 'position';
export type SetupCredentialsType = '' | 'card' | 'sbp' | 'usdt';
export type SetupStorageBackend = 'json' | 'sqlite';
export type SetupLogFormat = 'text' | 'json';

export type SetupNotificationEvent = keyof BotConfig['playerok']['notifications']['events'];

/** Провайдеры antibot в том виде, в котором их знает цепочка адаптера. */
export const SETUP_ANTIBOT_PROVIDERS = ['curl-cffi', 'browser', 'flaresolverr', 'direct'] as const;
export type SetupAntibotProvider = (typeof SETUP_ANTIBOT_PROVIDERS)[number];

/** Провайдеры, которые реально обходят антибот; `direct` — аварийный прямой HTTP. */
export const SETUP_ANTIBOT_BYPASS_PROVIDERS = ['curl-cffi', 'browser', 'flaresolverr'] as const;
export type SetupAntibotBypassProvider = (typeof SETUP_ANTIBOT_BYPASS_PROVIDERS)[number];

export interface SetupAntibotInput {
  enabled?: boolean;
  mode?: SetupAntibotMode;
  /** Путь к python с curl_cffi; пусто — автопоиск venv/python3. */
  python?: string;
  /** Профиль TLS-отпечатка; пусто — ротация. */
  impersonate?: string;
  /** Порт sidecar на loopback; 0 — авто. */
  port?: number;
  /**
   * Порядок провайдеров обхода. Не передан — настройка не меняется (адаптер возьмёт
   * env `PKH_ANTIBOT_PROVIDERS` или значения по умолчанию).
   */
  providers?: SetupAntibotProvider[];
  /** Сколько провайдеров пробовать на один запрос; 0 — всех подходящих. */
  maxAttempts?: number;
  /** Браузерный провайдер: headless Chrome по CDP. */
  browser?: {
    /** `false` — провайдер не создаётся даже при найденном Chrome. */
    enabled?: boolean;
    /** Путь к Chrome; пусто — автопоиск (`PKH_ANTIBOT_CHROME` → `PKH_CHROME` → системные пути). */
    chrome?: string;
  };
  /** Внешний решатель FlareSolverr. */
  flaresolverr?: {
    /** `false` — провайдер не создаётся даже при заданном адресе. */
    enabled?: boolean;
    /** Адрес сервиса; пусто — env `PKH_ANTIBOT_FLARESOLVERR_URL`. */
    url?: string;
  };
}

export interface SetupNightBumpInput {
  enabled?: boolean;
  interval?: number;
  position?: number;
  time_from?: string;
  time_to?: string;
}

export interface SetupPresetDefinition {
  id: SetupPresetId;
  label: string;
  description: string;
  apply(cfg: BotConfig): void;
}

/**
 * Полный снимок формы Setup Studio (Web/CLI).
 *
 * Поля плоские, кроме трёх вложенных объектов (`antibot`, `autoBumpNight`,
 * `notificationEvents`) — они повторяют форму YAML и держат вместе связанные
 * значения. Все поля, кроме `preset`, необязательные: так CLI-визард может
 * прислать только то, что спросил пользователь, а `applyToStorage` не тронет
 * остальное.
 */
export interface SetupFormInput {
  profile?: string;
  preset: SetupPresetId;
  controlMode?: ControlMode;

  // --- Telegram ---
  telegramEnabled?: boolean;
  telegramToken?: string;
  telegramApiUrl?: string;
  telegramProxy?: string;
  /** `telegram.bot.password` — дополнительный пароль владельца. */
  telegramBotPassword?: string;
  /** `playerok.notifications.chat_id` — куда бот пишет события. */
  telegramChatId?: string;

  // --- PlayerOK ---
  playerokCookies?: string;
  playerokProxy?: string;
  /** Таймаут HTTP-запроса к PlayerOK, секунды (5..300). */
  requestsTimeout?: number;
  antibot?: SetupAntibotInput;

  // --- Качество и чат ---
  watermarkEnabled?: boolean;
  watermarkValue?: string;
  readChat?: boolean;

  // --- Автовосстановление ---
  autoRestoreSold?: boolean;
  autoRestoreExpired?: boolean;
  autoRestoreRecreate?: boolean;
  autoRestorePublishStatus?: SetupPublishStatus;
  autoRestoreAll?: boolean;
  autoRestoreFree?: boolean;
  autoRestorePremium?: boolean;

  // --- Автоподтверждение сделок ---
  autoCompleteEnabled?: boolean;
  autoCompleteAll?: boolean;

  // --- Автоподнятие ---
  autoBumpEnabled?: boolean;
  autoBumpMode?: SetupBumpMode;
  autoBumpInterval?: number;
  autoBumpPosition?: number;
  autoBumpCooldown?: number;
  autoBumpCheckInterval?: number;
  autoBumpAll?: boolean;
  autoBumpNight?: SetupNightBumpInput;

  // --- Автовывод ---
  autoWithdrawalEnabled?: boolean;
  autoWithdrawalInterval?: number;
  autoWithdrawalCredentialsType?: SetupCredentialsType;
  autoWithdrawalCardId?: string;
  autoWithdrawalSbpBankId?: string;
  autoWithdrawalSbpPhoneNumber?: string;
  autoWithdrawalUsdtAddress?: string;

  // --- Чёрный список ---
  blacklistAutoRefund?: boolean;

  // --- Уведомления ---
  notificationsEnabled?: boolean;
  notificationEvents?: Partial<Record<SetupNotificationEvent, boolean>>;

  // --- Обновления и логи ---
  updatesAutoUpdate?: boolean;
  updatesNotify?: boolean;
  logFormat?: SetupLogFormat;
  /** Размер файла лога до ротации, КБ. */
  logsMaxFileSize?: number;

  // --- Система ---
  storageBackend?: SetupStorageBackend;
  strictPluginIntegrity?: boolean;
  trustedPlugins?: string[];

  // --- Web Admin Panel ---
  webEnabled?: boolean;
  webHost?: string;
  webPort?: number;
  webToken?: string;
  webSecureCookie?: boolean;
}

/** Целое в диапазоне или `undefined` — значения вне диапазона молча игнорируются. */
function intInRange(value: number | undefined, min: number, max: number): number | undefined {
  if (value === undefined || !Number.isInteger(value) || value < min || value > max) return undefined;
  return value;
}

/** Строка вида `ЧЧ:ММ` (24 часа) — формат, который ждут планировщики. */
function isTimeOfDay(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

/** Известное имя провайдера antibot — и сужение типа для разбора формы. */
export function isSetupAntibotProvider(value: string): value is SetupAntibotProvider {
  return (SETUP_ANTIBOT_PROVIDERS as readonly string[]).includes(value);
}

/** Провайдер, который действительно обходит антибот (не `direct`). */
export function isSetupAntibotBypassProvider(value: string): value is SetupAntibotBypassProvider {
  return (SETUP_ANTIBOT_BYPASS_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Разбор присланного списка провайдеров: trim, нижний регистр и дедупликация с
 * сохранением порядка (он задаёт приоритет цепочки). Неизвестные имена не
 * отбрасываются — ровно как в схеме `@pkh/core`: менеджер предупредит о них в
 * логе, а тихая потеря провайдера из-за опечатки была бы хуже.
 */
export function normalizeAntibotProviders(value: readonly unknown[] | undefined): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const name = item.trim().toLowerCase();
    if (name === '' || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

/**
 * Провайдеры, которые реально попадут в цепочку при текущих настройках: явный список
 * или значения по умолчанию адаптера. Env `PKH_ANTIBOT_PROVIDERS`/адрес FlareSolverr
 * здесь не видны — это снимок для мастера, а не замена логике адаптера.
 */
export function resolveSetupAntibotProviders(
  antibot: BotConfig['playerok']['api']['antibot'],
): SetupAntibotProvider[] {
  const enabled = (name: SetupAntibotProvider): boolean => {
    if (name === 'browser') return antibot.browser.enabled !== false;
    if (name === 'flaresolverr') return antibot.flaresolverr.enabled !== false;
    return true;
  };
  const explicit = normalizeAntibotProviders(antibot.providers)
    .filter(isSetupAntibotProvider)
    .filter(enabled);
  const providers: SetupAntibotProvider[] =
    explicit.length > 0
      ? [...explicit]
      : [
          'curl-cffi',
          ...(antibot.browser.enabled !== false ? (['browser'] as const) : []),
          'direct',
        ];
  // Адаптер (`resolveProviderOrder`) добавляет FlareSolverr в конец цепочки, если задан
  // его адрес и он не выключен, — даже когда явный список его не содержит. Мастер
  // обязан показывать ту же цепочку, иначе тумблер врёт о реальном состоянии.
  if (
    !providers.includes('flaresolverr') &&
    antibot.flaresolverr.enabled !== false &&
    antibot.flaresolverr.url.trim() !== ''
  ) {
    providers.push('flaresolverr');
  }
  return providers;
}

/**
 * Применяет поля antibot из формы к изменяемому снимку конфигурации.
 *
 * Отдельная функция, потому что тем же кодом пользуются и сохранение мастера, и
 * live-проверка подключения: она обязана пробовать ровно тех провайдеров, которых
 * пользователь только что выбрал в форме, ещё до записи `settings.yaml`.
 * Некорректные значения не пишутся (диапазоны проверяет `#validateInput`), а
 * типы проверяются на месте — форма приходит из JSON и не доверенная.
 */
export function applyAntibotInput(
  target: BotConfig['playerok']['api']['antibot'],
  input: SetupAntibotInput,
): void {
  if (!input || typeof input !== 'object') return;
  if (typeof input.enabled === 'boolean') target.enabled = input.enabled;
  if (input.mode === 'off' || input.mode === 'auto' || input.mode === 'always') {
    target.mode = input.mode;
  }
  if (typeof input.python === 'string') target.python = input.python.trim();
  if (typeof input.impersonate === 'string') target.impersonate = input.impersonate.trim();
  const port = intInRange(input.port, 0, 65535);
  if (port !== undefined) target.port = port;
  // Порядок сохраняем, неизвестные имена не выбрасываем — ровно как схема core.
  // Не массив — не трогаем настройку (мусор из JSON не должен сбрасывать цепочку).
  if (Array.isArray(input.providers)) {
    target.providers = normalizeAntibotProviders(input.providers);
  }
  const maxAttempts = intInRange(input.maxAttempts, 0, 8);
  if (maxAttempts !== undefined) target.max_attempts = maxAttempts;
  const browser = input.browser;
  if (browser && typeof browser === 'object') {
    if (typeof browser.enabled === 'boolean') target.browser.enabled = browser.enabled;
    if (typeof browser.chrome === 'string') target.browser.chrome = browser.chrome.trim();
  }
  const flaresolverr = input.flaresolverr;
  if (flaresolverr && typeof flaresolverr === 'object') {
    if (typeof flaresolverr.enabled === 'boolean') {
      target.flaresolverr.enabled = flaresolverr.enabled;
    }
    if (typeof flaresolverr.url === 'string') target.flaresolverr.url = flaresolverr.url.trim();
  }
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
   *
   * User-Agent здесь сознательно не трогается: его задаёт только sidecar
   * (curl_cffi) под выбранный профиль отпечатка, а в конфигурации такого поля
   * больше нет — иначе браузерный UA рассогласовывался бы с TLS и DDoS-Guard
   * снова показывал проверку.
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

    // --- Telegram ---
    if (input.telegramEnabled !== undefined) cfg.telegram.enabled = input.telegramEnabled;
    if (input.telegramToken?.trim()) cfg.telegram.api.token = input.telegramToken.trim();
    if (input.telegramApiUrl !== undefined) {
      cfg.telegram.api.custom_api_url = input.telegramApiUrl.trim()
        ? normalizeCustomApiUrl(input.telegramApiUrl.trim())
        : '';
    }
    if (input.telegramProxy !== undefined) cfg.telegram.api.proxy = input.telegramProxy.trim();
    if (input.telegramBotPassword !== undefined) {
      cfg.telegram.bot.password = input.telegramBotPassword.trim();
    }
    if (input.telegramChatId !== undefined) {
      const chatId = input.telegramChatId.trim();
      cfg.playerok.notifications.chat_id = chatId === '' ? '' : chatId;
    }

    // --- PlayerOK ---
    if (input.playerokCookies?.trim()) cfg.playerok.api.cookies = input.playerokCookies.trim();
    if (input.playerokProxy !== undefined) cfg.playerok.api.proxy = input.playerokProxy.trim();
    const requestsTimeout = intInRange(input.requestsTimeout, 5, 300);
    if (requestsTimeout !== undefined) cfg.playerok.api.requests_timeout = requestsTimeout;

    if (input.antibot) applyAntibotInput(cfg.playerok.api.antibot, input.antibot);

    // --- Качество и чат ---
    if (input.watermarkEnabled !== undefined) cfg.playerok.watermark.enabled = input.watermarkEnabled;
    if (input.watermarkValue !== undefined && input.watermarkValue.trim()) {
      cfg.playerok.watermark.value = input.watermarkValue.trim();
    }
    if (input.readChat !== undefined) cfg.playerok.read_chat = input.readChat;

    // --- Автовосстановление ---
    if (input.autoRestoreSold !== undefined) cfg.playerok.auto_restore_items.sold = input.autoRestoreSold;
    if (input.autoRestoreExpired !== undefined) {
      cfg.playerok.auto_restore_items.expired = input.autoRestoreExpired;
    }
    if (input.autoRestoreRecreate !== undefined) {
      cfg.playerok.auto_restore_items.recreate = input.autoRestoreRecreate;
    }
    if (
      input.autoRestorePublishStatus === 'last' ||
      input.autoRestorePublishStatus === 'free' ||
      input.autoRestorePublishStatus === 'premium'
    ) {
      cfg.playerok.auto_restore_items.publish_status = input.autoRestorePublishStatus;
    }
    if (input.autoRestoreAll !== undefined) cfg.playerok.auto_restore_items.all = input.autoRestoreAll;
    if (input.autoRestoreFree !== undefined) cfg.playerok.auto_restore_items.free = input.autoRestoreFree;
    if (input.autoRestorePremium !== undefined) {
      cfg.playerok.auto_restore_items.premium = input.autoRestorePremium;
    }

    // --- Автоподтверждение ---
    if (input.autoCompleteEnabled !== undefined) {
      cfg.playerok.auto_complete_deals.enabled = input.autoCompleteEnabled;
    }
    if (input.autoCompleteAll !== undefined) {
      cfg.playerok.auto_complete_deals.all = input.autoCompleteAll;
    }

    // --- Автоподнятие ---
    if (input.autoBumpEnabled !== undefined) {
      cfg.playerok.auto_bump_items.enabled = input.autoBumpEnabled;
    }
    if (input.autoBumpMode === 'interval' || input.autoBumpMode === 'position') {
      cfg.playerok.auto_bump_items.mode = input.autoBumpMode;
    }
    const bumpInterval = intInRange(input.autoBumpInterval, 0, 604800);
    if (bumpInterval !== undefined) cfg.playerok.auto_bump_items.interval = bumpInterval;
    const bumpPosition = intInRange(input.autoBumpPosition, 0, 10000);
    if (bumpPosition !== undefined) cfg.playerok.auto_bump_items.position = bumpPosition;
    const bumpCooldown = intInRange(input.autoBumpCooldown, 0, 86400);
    if (bumpCooldown !== undefined) cfg.playerok.auto_bump_items.cooldown = bumpCooldown;
    const bumpCheck = intInRange(input.autoBumpCheckInterval, 1, 86400);
    if (bumpCheck !== undefined) cfg.playerok.auto_bump_items.check_interval = bumpCheck;
    if (input.autoBumpAll !== undefined) cfg.playerok.auto_bump_items.all = input.autoBumpAll;

    if (input.autoBumpNight) {
      const night = input.autoBumpNight;
      if (night.enabled !== undefined) cfg.playerok.auto_bump_items.night.enabled = night.enabled;
      const nightInterval = intInRange(night.interval, 0, 604800);
      if (nightInterval !== undefined) cfg.playerok.auto_bump_items.night.interval = nightInterval;
      const nightPosition = intInRange(night.position, 0, 10000);
      if (nightPosition !== undefined) cfg.playerok.auto_bump_items.night.position = nightPosition;
      if (night.time_from && isTimeOfDay(night.time_from)) {
        cfg.playerok.auto_bump_items.night.time_from = night.time_from;
      }
      if (night.time_to && isTimeOfDay(night.time_to)) {
        cfg.playerok.auto_bump_items.night.time_to = night.time_to;
      }
    }

    // --- Автовывод ---
    if (input.autoWithdrawalEnabled !== undefined) {
      cfg.playerok.auto_withdrawal.enabled = input.autoWithdrawalEnabled;
    }
    const withdrawalInterval = intInRange(input.autoWithdrawalInterval, 1, 2592000);
    if (withdrawalInterval !== undefined) {
      cfg.playerok.auto_withdrawal.interval = withdrawalInterval;
    }
    if (
      input.autoWithdrawalCredentialsType === '' ||
      input.autoWithdrawalCredentialsType === 'card' ||
      input.autoWithdrawalCredentialsType === 'sbp' ||
      input.autoWithdrawalCredentialsType === 'usdt'
    ) {
      cfg.playerok.auto_withdrawal.credentials_type = input.autoWithdrawalCredentialsType;
    }
    if (input.autoWithdrawalCardId !== undefined) {
      cfg.playerok.auto_withdrawal.card_id = input.autoWithdrawalCardId.trim();
    }
    if (input.autoWithdrawalSbpBankId !== undefined) {
      cfg.playerok.auto_withdrawal.sbp_bank_id = input.autoWithdrawalSbpBankId.trim();
    }
    if (input.autoWithdrawalSbpPhoneNumber !== undefined) {
      cfg.playerok.auto_withdrawal.sbp_phone_number = input.autoWithdrawalSbpPhoneNumber.trim();
    }
    if (input.autoWithdrawalUsdtAddress !== undefined) {
      cfg.playerok.auto_withdrawal.usdt_address = input.autoWithdrawalUsdtAddress.trim();
    }

    // --- Чёрный список ---
    if (input.blacklistAutoRefund !== undefined) {
      cfg.playerok.blacklist.auto_refund = input.blacklistAutoRefund;
    }

    // --- Уведомления ---
    if (input.notificationsEnabled !== undefined) {
      cfg.playerok.notifications.enabled = input.notificationsEnabled;
    }
    if (input.notificationEvents) {
      for (const [event, enabled] of Object.entries(input.notificationEvents)) {
        if (typeof enabled !== 'boolean') continue;
        if (event in cfg.playerok.notifications.events) {
          cfg.playerok.notifications.events[event as SetupNotificationEvent] = enabled;
        }
      }
    }

    // --- Обновления и логи ---
    if (input.updatesAutoUpdate !== undefined) cfg.updates.auto_update = input.updatesAutoUpdate;
    if (input.updatesNotify !== undefined) cfg.updates.notify = input.updatesNotify;
    if (input.logFormat === 'json' || input.logFormat === 'text') {
      cfg.logs.format = input.logFormat;
    }
    if (
      input.logsMaxFileSize !== undefined &&
      Number.isFinite(input.logsMaxFileSize) &&
      input.logsMaxFileSize > 0
    ) {
      cfg.logs.max_file_size = input.logsMaxFileSize;
    }

    // --- Система ---
    if (input.storageBackend === 'sqlite' || input.storageBackend === 'json') {
      cfg.storage.backend = input.storageBackend;
    }
    if (input.strictPluginIntegrity !== undefined) {
      cfg.plugins.strict_integrity = input.strictPluginIntegrity;
    }
    if (input.trustedPlugins !== undefined) {
      const trusted = input.trustedPlugins.map((id) => id.trim()).filter((id) => id.length > 0);
      cfg.plugins.trusted = Array.from(new Set(trusted));
    }

    // --- Web Admin Panel ---
    if (input.webEnabled !== undefined) cfg.web.enabled = input.webEnabled;
    if (input.webHost?.trim()) cfg.web.host = input.webHost.trim();
    const webPort = intInRange(input.webPort, 0, 65535);
    if (webPort !== undefined) cfg.web.port = webPort;
    if (input.webToken !== undefined && input.webToken.trim()) {
      cfg.web.token = input.webToken.trim();
    }
    if (input.webSecureCookie !== undefined) cfg.web.secure_cookie = input.webSecureCookie;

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
          max_file_size: saved.logs.max_file_size,
        },
        updates: {
          auto_update: saved.updates.auto_update,
          notify: saved.updates.notify,
        },
        playerok: {
          read_chat: saved.playerok.read_chat,
          api: {
            requests_timeout: saved.playerok.api.requests_timeout,
            antibot: {
              enabled: saved.playerok.api.antibot.enabled,
              mode: saved.playerok.api.antibot.mode,
              impersonate: saved.playerok.api.antibot.impersonate,
              port: saved.playerok.api.antibot.port,
              // Порядок провайдеров и их настройки — часть профиля: без них профиль
              // унаследовал бы чужую цепочку обхода из базового settings.yaml.
              providers: [...saved.playerok.api.antibot.providers],
              max_attempts: saved.playerok.api.antibot.max_attempts,
              browser: {
                enabled: saved.playerok.api.antibot.browser.enabled,
                chrome: saved.playerok.api.antibot.browser.chrome,
              },
              flaresolverr: {
                enabled: saved.playerok.api.antibot.flaresolverr.enabled,
                url: saved.playerok.api.antibot.flaresolverr.url,
              },
            },
          },
          watermark: {
            enabled: saved.playerok.watermark.enabled,
            value: saved.playerok.watermark.value,
          },
          auto_restore_items: {
            sold: saved.playerok.auto_restore_items.sold,
            expired: saved.playerok.auto_restore_items.expired,
            recreate: saved.playerok.auto_restore_items.recreate,
            publish_status: saved.playerok.auto_restore_items.publish_status,
            all: saved.playerok.auto_restore_items.all,
            free: saved.playerok.auto_restore_items.free,
            premium: saved.playerok.auto_restore_items.premium,
          },
          auto_complete_deals: {
            enabled: saved.playerok.auto_complete_deals.enabled,
            all: saved.playerok.auto_complete_deals.all,
          },
          auto_bump_items: {
            enabled: saved.playerok.auto_bump_items.enabled,
            mode: saved.playerok.auto_bump_items.mode,
            interval: saved.playerok.auto_bump_items.interval,
            position: saved.playerok.auto_bump_items.position,
            cooldown: saved.playerok.auto_bump_items.cooldown,
            check_interval: saved.playerok.auto_bump_items.check_interval,
            all: saved.playerok.auto_bump_items.all,
            night: {
              enabled: saved.playerok.auto_bump_items.night.enabled,
              interval: saved.playerok.auto_bump_items.night.interval,
              position: saved.playerok.auto_bump_items.night.position,
              time_from: saved.playerok.auto_bump_items.night.time_from,
              time_to: saved.playerok.auto_bump_items.night.time_to,
            },
          },
          auto_withdrawal: {
            enabled: saved.playerok.auto_withdrawal.enabled,
            interval: saved.playerok.auto_withdrawal.interval,
            credentials_type: saved.playerok.auto_withdrawal.credentials_type,
          },
          blacklist: {
            auto_refund: saved.playerok.blacklist.auto_refund,
          },
          notifications: {
            enabled: saved.playerok.notifications.enabled,
            chat_id: saved.playerok.notifications.chat_id,
            events: { ...saved.playerok.notifications.events },
          },
        },
        plugins: {
          strict_integrity: saved.plugins.strict_integrity,
          trusted: [...saved.plugins.trusted],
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
