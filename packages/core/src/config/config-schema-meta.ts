import { z } from 'zod';
import { BotConfigSchema } from '../schemas/settings.js';

export type ConfigControlType = 'toggle' | 'number' | 'text' | 'select' | 'secret' | 'list';

export interface PkhFieldMeta {
  path: string;
  uiSection: 'playerok' | 'antibot' | 'automation' | 'notifications' | 'telegram' | 'storage' | 'logs' | 'plugins' | 'web' | 'updates';
  label: string;
  description: string;
  control: ConfigControlType;
  sensitive?: boolean;
  hotReload?: boolean;
  envVar?: string;
  order?: number;
}

export const pkhFieldRegistry = z.registry<PkhFieldMeta>();

export const PKH_CONFIG_FIELD_META: Readonly<Record<string, PkhFieldMeta>> = {
  'playerok.api.cookies': {
    path: 'playerok.api.cookies',
    uiSection: 'playerok',
    label: 'Cookies PlayerOK',
    description: 'Токен сессии и cf/ddg-cookies аккаунта PlayerOK',
    control: 'secret',
    sensitive: true,
    hotReload: false,
    envVar: 'PKH_PLAYEROK_COOKIES',
    order: 10,
  },
  'playerok.api.proxy': {
    path: 'playerok.api.proxy',
    uiSection: 'playerok',
    label: 'Прокси PlayerOK',
    description: 'HTTP/SOCKS5-прокси для запросов к PlayerOK',
    control: 'secret',
    sensitive: true,
    hotReload: false,
    envVar: 'PKH_PLAYEROK_PROXY',
    order: 20,
  },
  'playerok.api.requests_timeout': {
    path: 'playerok.api.requests_timeout',
    uiSection: 'playerok',
    label: 'Таймаут запросов (сек)',
    description: 'Максимальное ожидание ответа GraphQL API',
    control: 'number',
    hotReload: true,
    order: 30,
  },
  'playerok.api.antibot.enabled': {
    path: 'playerok.api.antibot.enabled',
    uiSection: 'antibot',
    label: 'Антибот-слой включён',
    description: 'Разрешает обход DDoS-Guard через цепочку провайдеров',
    control: 'toggle',
    hotReload: false,
    envVar: 'PKH_ANTIBOT_ENABLED',
    order: 40,
  },
  'playerok.api.antibot.mode': {
    path: 'playerok.api.antibot.mode',
    uiSection: 'antibot',
    label: 'Режим антибота',
    description: 'auto (при challenge), always (через sidecar) или off',
    control: 'select',
    hotReload: false,
    envVar: 'PKH_ANTIBOT_MODE',
    order: 50,
  },
  'playerok.api.antibot.python': {
    path: 'playerok.api.antibot.python',
    uiSection: 'antibot',
    label: 'Путь к Python',
    description: 'Интерпретатор Python с установленным curl_cffi',
    control: 'text',
    hotReload: false,
    envVar: 'PKH_ANTIBOT_PYTHON',
    order: 60,
  },
  'playerok.api.antibot.impersonate': {
    path: 'playerok.api.antibot.impersonate',
    uiSection: 'antibot',
    label: 'Профиль TLS',
    description: 'Профиль браузера для curl_cffi',
    control: 'text',
    hotReload: false,
    envVar: 'PKH_ANTIBOT_IMPERSONATE',
    order: 65,
  },
  'playerok.api.antibot.port': {
    path: 'playerok.api.antibot.port',
    uiSection: 'antibot',
    label: 'Порт sidecar',
    description: 'Локальный порт pokshield (0 = автовыбор)',
    control: 'number',
    hotReload: false,
    envVar: 'PKH_ANTIBOT_PORT',
    order: 70,
  },
  'playerok.api.antibot.providers': {
    path: 'playerok.api.antibot.providers',
    uiSection: 'antibot',
    label: 'Цепочка провайдеров',
    description: 'Порядок провайдеров: curl-cffi, browser, flaresolverr, direct',
    control: 'list',
    hotReload: false,
    envVar: 'PKH_ANTIBOT_PROVIDERS',
    order: 75,
  },
  'playerok.api.antibot.max_attempts': {
    path: 'playerok.api.antibot.max_attempts',
    uiSection: 'antibot',
    label: 'Макс. попыток',
    description: 'Сколько провайдеров пробовать на запрос (0 = все)',
    control: 'number',
    hotReload: false,
    envVar: 'PKH_ANTIBOT_MAX_ATTEMPTS',
    order: 80,
  },
  'playerok.api.antibot.browser.enabled': {
    path: 'playerok.api.antibot.browser.enabled',
    uiSection: 'antibot',
    label: 'Браузерный провайдер (CDP)',
    description: 'Использовать локальный Chrome при сбое curl-cffi',
    control: 'toggle',
    hotReload: false,
    envVar: 'PKH_ANTIBOT_BROWSER_ENABLED',
    order: 85,
  },
  'playerok.api.antibot.browser.chrome': {
    path: 'playerok.api.antibot.browser.chrome',
    uiSection: 'antibot',
    label: 'Путь к Chrome',
    description: 'Исполняемый файл Chrome/Chromium',
    control: 'text',
    hotReload: false,
    envVar: 'PKH_ANTIBOT_CHROME',
    order: 88,
  },
  'playerok.api.antibot.flaresolverr.enabled': {
    path: 'playerok.api.antibot.flaresolverr.enabled',
    uiSection: 'antibot',
    label: 'FlareSolverr включён',
    description: 'Подключать внешний FlareSolverr как fallback',
    control: 'toggle',
    hotReload: false,
    envVar: 'PKH_ANTIBOT_FLARESOLVERR_ENABLED',
    order: 90,
  },
  'playerok.api.antibot.flaresolverr.url': {
    path: 'playerok.api.antibot.flaresolverr.url',
    uiSection: 'antibot',
    label: 'URL FlareSolverr',
    description: 'HTTP-адрес сервиса FlareSolverr',
    control: 'text',
    hotReload: false,
    envVar: 'PKH_ANTIBOT_FLARESOLVERR_URL',
    order: 92,
  },
  'playerok.watermark.enabled': {
    path: 'playerok.watermark.enabled',
    uiSection: 'playerok',
    label: 'Водяной знак в чате',
    description: 'Добавлять подпись в исходящие сообщения',
    control: 'toggle',
    hotReload: true,
    order: 100,
  },
  'playerok.watermark.value': {
    path: 'playerok.watermark.value',
    uiSection: 'playerok',
    label: 'Текст водяного знака',
    description: 'Подпись, добавляемая в конец исходящих сообщений бота',
    control: 'text',
    hotReload: true,
    order: 105,
  },
  'playerok.read_chat': {
    path: 'playerok.read_chat',
    uiSection: 'automation',
    label: 'Отмечать чат прочитанным',
    description: 'Автоматически помечать входящие чаты прочитанными',
    control: 'toggle',
    hotReload: true,
    order: 110,
  },
  'playerok.keep_unread': {
    path: 'playerok.keep_unread',
    uiSection: 'automation',
    label: 'Оставлять чаты непрочитанными',
    description: 'В админ-панели чаты будут отображаться прочитанными, а на PlayerOK останутся непрочитанными',
    control: 'toggle',
    hotReload: true,
    order: 112,
  },
  'playerok.auto_restore_items.sold': {
    path: 'playerok.auto_restore_items.sold',
    uiSection: 'automation',
    label: 'Авто-восстановление проданных',
    description: 'Переопубликовать лоты после продажи',
    control: 'toggle',
    hotReload: true,
    order: 120,
  },
  'playerok.auto_restore_items.expired': {
    path: 'playerok.auto_restore_items.expired',
    uiSection: 'automation',
    label: 'Авто-восстановление истёкших',
    description: 'Переопубликовать истёкшие лоты',
    control: 'toggle',
    hotReload: true,
    order: 130,
  },
  'playerok.auto_complete_deals.enabled': {
    path: 'playerok.auto_complete_deals.enabled',
    uiSection: 'automation',
    label: 'Авто-подтверждение сделок',
    description: 'Подтверждать выполнение сделки со стороны продавца',
    control: 'toggle',
    hotReload: true,
    order: 140,
  },
  'playerok.blacklist.auto_refund': {
    path: 'playerok.blacklist.auto_refund',
    uiSection: 'automation',
    label: 'Авто-возврат для ЧС',
    description: 'Отменять заказы покупателей из чёрного списка',
    control: 'toggle',
    hotReload: true,
    order: 150,
  },
  'playerok.auto_bump_items.enabled': {
    path: 'playerok.auto_bump_items.enabled',
    uiSection: 'automation',
    label: 'Авто-поднятие лотов',
    description: 'Поднимать лоты по интервалу или позиции в выдаче',
    control: 'toggle',
    hotReload: true,
    order: 160,
  },
  'playerok.notifications.enabled': {
    path: 'playerok.notifications.enabled',
    uiSection: 'notifications',
    label: 'Уведомления в Telegram',
    description: 'Отправка событий сделок, чатов и проблем в Telegram',
    control: 'toggle',
    hotReload: true,
    order: 170,
  },
  'playerok.notifications.review_ratings': {
    path: 'playerok.notifications.review_ratings',
    uiSection: 'notifications',
    label: 'Оценки отзывов для уведомлений',
    description: 'Список звёзд (1–5), при которых приходят уведомления о новых отзывах',
    control: 'list',
    hotReload: true,
    order: 175,
  },
  'telegram.enabled': {
    path: 'telegram.enabled',
    uiSection: 'telegram',
    label: 'Telegram-бот включён',
    description: 'Запуск Telegram-интерфейса управления',
    control: 'toggle',
    hotReload: false,
    envVar: 'PKH_TELEGRAM_ENABLED',
    order: 180,
  },
  'telegram.api.token': {
    path: 'telegram.api.token',
    uiSection: 'telegram',
    label: 'Bot Token Telegram',
    description: 'Секретный токен BotFather',
    control: 'secret',
    sensitive: true,
    hotReload: false,
    envVar: 'PKH_TELEGRAM_TOKEN',
    order: 190,
  },
  'telegram.api.proxy': {
    path: 'telegram.api.proxy',
    uiSection: 'telegram',
    label: 'Прокси Telegram',
    description: 'Прокси для запросов к api.telegram.org',
    control: 'secret',
    sensitive: true,
    hotReload: false,
    envVar: 'PKH_TELEGRAM_PROXY',
    order: 200,
  },
  'telegram.api.custom_api_url': {
    path: 'telegram.api.custom_api_url',
    uiSection: 'telegram',
    label: 'Custom Telegram API URL',
    description: 'Локальный Bot API сервер или зеркало',
    control: 'text',
    hotReload: false,
    envVar: 'PKH_TELEGRAM_API_URL',
    order: 210,
  },
  'telegram.bot.password': {
    path: 'telegram.bot.password',
    uiSection: 'telegram',
    label: 'Пароль администратора Telegram',
    description: 'Пароль для команды авторизации в боте',
    control: 'secret',
    sensitive: true,
    hotReload: true,
    order: 220,
  },
  'logs.format': {
    path: 'logs.format',
    uiSection: 'logs',
    label: 'Формат логов',
    description: 'text (читаемый) или json (pino NDJSON)',
    control: 'select',
    hotReload: true,
    envVar: 'PKH_LOG_FORMAT',
    order: 230,
  },
  'logs.max_file_size': {
    path: 'logs.max_file_size',
    uiSection: 'logs',
    label: 'Макс. размер лог-файла (МБ)',
    description: 'Ротация текстовых/NDJSON логов',
    control: 'number',
    hotReload: false,
    order: 240,
  },
  'storage.backend': {
    path: 'storage.backend',
    uiSection: 'storage',
    label: 'Бэкенд хранилища',
    description: 'sqlite (рекомендуется, WAL + транзакции) или json',
    control: 'select',
    hotReload: false,
    envVar: 'PKH_STORAGE_BACKEND',
    order: 250,
  },
  'plugins.strict_integrity': {
    path: 'plugins.strict_integrity',
    uiSection: 'plugins',
    label: 'Строгая проверка SHA-256 плагинов',
    description: 'Блокирует загрузку плагинов при несовпадении хэша в манифесте',
    control: 'toggle',
    hotReload: false,
    envVar: 'PKH_PLUGINS_STRICT_INTEGRITY',
    order: 260,
  },
  'plugins.isolate_untrusted': {
    path: 'plugins.isolate_untrusted',
    uiSection: 'plugins',
    label: 'Изоляция недоверенных плагинов в IPC',
    description: 'Запускает внешние недоверенные плагины в отдельном процессе с --permission',
    control: 'toggle',
    hotReload: false,
    order: 265,
  },
  'web.enabled': {
    path: 'web.enabled',
    uiSection: 'web',
    label: 'Веб-панель включена',
    description: 'HTTP-панель наблюдаемости и управления',
    control: 'toggle',
    hotReload: false,
    envVar: 'PKH_WEB_ENABLED',
    order: 270,
  },
  'web.host': {
    path: 'web.host',
    uiSection: 'web',
    label: 'Хост веб-панели',
    description: 'По умолчанию 127.0.0.1 (для 0.0.0.0 обязателен web.token)',
    control: 'text',
    hotReload: false,
    envVar: 'PKH_WEB_HOST',
    order: 280,
  },
  'web.port': {
    path: 'web.port',
    uiSection: 'web',
    label: 'Порт веб-панели',
    description: 'TCP-порт HTTP-сервера (0 = случайный свободный)',
    control: 'number',
    hotReload: false,
    envVar: 'PKH_WEB_PORT',
    order: 290,
  },
  'web.token': {
    path: 'web.token',
    uiSection: 'web',
    label: 'Токен веб-панели',
    description: 'Bearer / login-токен для доступа к веб-интерфейсу',
    control: 'secret',
    sensitive: true,
    hotReload: false,
    envVar: 'PKH_WEB_TOKEN',
    order: 300,
  },
  'web.secure_cookie': {
    path: 'web.secure_cookie',
    uiSection: 'web',
    label: 'Secure Cookie',
    description: 'Выставлять флаг Secure на auth cookie (для HTTPS reverse-proxy)',
    control: 'toggle',
    hotReload: false,
    envVar: 'PKH_WEB_SECURE_COOKIE',
    order: 310,
  },
};

export const PKH_ENV_VAR_PATH_MAP: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(
    Object.values(PKH_CONFIG_FIELD_META)
      .filter((m) => m.envVar)
      .map((m) => [m.path, m.envVar!]),
  ),
);

function patchUnrepresentableNodes(node: Record<string, unknown>, prefix = ''): void {
  const props = node.properties as Record<string, Record<string, unknown>> | undefined;
  if (!props || typeof props !== 'object') return;

  for (const [key, child] of Object.entries(props)) {
    const fullPath = prefix ? `${prefix}.${key}` : key;
    if (fullPath === 'playerok.api.antibot.mode') {
      child.type = 'string';
      child.enum = ['auto', 'always', 'off'];
    } else if (fullPath === 'playerok.api.antibot.providers') {
      child.type = 'array';
      child.items = { type: 'string' };
    } else if (fullPath === 'playerok.api.antibot.max_attempts') {
      child.type = 'integer';
      child.minimum = 0;
      child.maximum = 8;
    } else if (
      fullPath === 'playerok.api.antibot.browser.enabled' ||
      fullPath === 'playerok.api.antibot.flaresolverr.enabled'
    ) {
      child.type = 'boolean';
    }

    const meta = PKH_CONFIG_FIELD_META[fullPath];
    if (meta) {
      child['x-pkh'] = {
        uiSection: meta.uiSection,
        label: meta.label,
        description: meta.description,
        control: meta.control,
        sensitive: Boolean(meta.sensitive),
        hotReload: Boolean(meta.hotReload),
        envVar: meta.envVar ?? null,
        order: meta.order ?? 999,
      };
    }

    if (child.properties) {
      patchUnrepresentableNodes(child, fullPath);
    }
  }
}

export function exportConfigJsonSchema(): Record<string, unknown> {
  const raw = z.toJSONSchema(BotConfigSchema, {
    reused: 'inline',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
  patchUnrepresentableNodes(raw);
  return raw;
}

export function listConfigFieldMeta(): PkhFieldMeta[] {
  return Object.values(PKH_CONFIG_FIELD_META).sort((a, b) => (a.order ?? 999) - (b.order ?? 999));
}
