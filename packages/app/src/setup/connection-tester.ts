import {
  isCookiesValid,
  isProxyValid,
  isTgTokenValid,
  normalizeCookieInput,
  normalizeCustomApiUrl,
  parseCookieString,
} from '@pkh/core';
import {
  BotCheckDetectedError,
  GraphQLPlayerokTransport,
  RequestFailedError,
  UnauthorizedError,
} from '@pkh/adapter';

export interface CookieInspectionSummary {
  totalKeys: number;
  hasToken: boolean;
  hasCfClearance: boolean;
  hasDdg: boolean;
  keyNames: string[];
}

export interface CookieTestResult {
  ok: boolean;
  status: 'connected' | 'bot-check' | 'unauthorized' | 'network' | 'invalid';
  latencyMs: number;
  message: string;
  hint?: string;
  cookieSummary: CookieInspectionSummary;
  account?: {
    id: string;
    username: string;
    rating: number | null;
    reviewsCount: number | null;
    balanceAvailable: number | null;
    balanceWithdrawable: number | null;
  };
}

export interface TelegramTestResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  hint?: string;
  bot?: {
    id: number;
    username: string;
    firstName: string;
  };
}

export function inspectCookieString(raw: string): CookieInspectionSummary {
  const parsed = parseCookieString(raw);
  const keys = Object.keys(parsed);
  const lower = new Set(keys.map((k) => k.toLowerCase()));
  return {
    totalKeys: keys.length,
    hasToken: lower.has('token') || lower.has('access_token') || lower.has('session'),
    hasCfClearance: lower.has('cf_clearance'),
    hasDdg: keys.some((k) => k.toLowerCase().startsWith('__ddg')),
    keyNames: keys.slice(0, 12),
  };
}

/**
 * Live read-only connection validator used by the Web & CLI Setup Wizards.
 * Never mutates account state and never attempts to bypass anti-bot challenges.
 */
export class SetupConnectionTester {
  public static async testPlayerokCookies(params: {
    cookies: string;
    proxy?: string;
    userAgent?: string;
    timeoutMs?: number;
  }): Promise<CookieTestResult> {
    const started = performance.now();
    const normalized = normalizeCookieInput(params.cookies);
    const rawCookies = normalized.cookies;
    const effectiveUserAgent = params.userAgent?.trim() || normalized.userAgent;
    const cookieSummary = inspectCookieString(rawCookies);

    if (!rawCookies || !isCookiesValid(rawCookies)) {
      return {
        ok: false,
        status: 'invalid',
        latencyMs: Math.round(performance.now() - started),
        message: 'Строка cookies пуста или имеет неверный формат',
        hint: 'Поддерживаются: Cookie-Editor (Export → Header String или JSON), заголовок Cookie из DevTools Network и Copy as cURL.',
        cookieSummary,
      };
    }

    if (params.proxy?.trim() && !isProxyValid(params.proxy.trim())) {
      return {
        ok: false,
        status: 'invalid',
        latencyMs: Math.round(performance.now() - started),
        message: 'Некорректный формат прокси PlayerOK',
        hint: 'Используйте ip:port или user:pass@ip:port.',
        cookieSummary,
      };
    }

    const transport = new GraphQLPlayerokTransport({
      cookies: rawCookies,
      proxy: params.proxy?.trim() || undefined,
      userAgent: effectiveUserAgent || undefined,
      timeoutMs: params.timeoutMs ?? 12_000,
    });

    try {
      const acc = await transport.getAccount();
      return {
        ok: true,
        status: 'connected',
        latencyMs: Math.round(performance.now() - started),
        message: `Подключение успешно: аккаунт ${acc.username}`,
        cookieSummary,
        account: {
          id: acc.id,
          username: acc.username,
          rating: acc.profile?.rating ?? null,
          reviewsCount: acc.profile?.reviewsCount ?? null,
          balanceAvailable: acc.profile?.balance?.available ?? null,
          balanceWithdrawable: acc.profile?.balance?.withdrawable ?? null,
        },
      };
    } catch (err) {
      const latencyMs = Math.round(performance.now() - started);
      if (err instanceof BotCheckDetectedError) {
        return {
          ok: false,
          status: 'bot-check',
          latencyMs,
          message: 'PlayerOK вернул антибот-проверку (Cloudflare / DDoS-Guard)',
          hint:
            'Формат ваших cookies распознан, но Cloudflare / DDoS-Guard ограничил стандартный Node.js HTTP-запрос (даже со свежими cookies из Cookie-Editor). Проверьте совпадение IP и User-Agent; для локальной проверки панели без запросов к PlayerOK используйте pkh start --dry-run.',
          cookieSummary,
        };
      }
      if (err instanceof UnauthorizedError) {
        return {
          ok: false,
          status: 'unauthorized',
          latencyMs,
          message: 'Cookies отклонены или сессия истекла (401 / UNAUTHENTICATED)',
          hint: cookieSummary.hasToken
            ? 'Похоже, сессия устарела — перезайдите на playerok.com и скопируйте новый заголовок Cookie из вкладки Network.'
            : 'В строке не найдена cookie «token» — скопируйте полный заголовок Cookie из DevTools → Network → graphql (document.cookie не видит HttpOnly-токены).',
          cookieSummary,
        };
      }
      if (err instanceof RequestFailedError) {
        return {
          ok: false,
          status: 'network',
          latencyMs,
          message: err.message,
          hint: 'Проверьте доступность playerok.com и настройки прокси.',
          cookieSummary,
        };
      }
      return {
        ok: false,
        status: 'network',
        latencyMs,
        message: err instanceof Error ? err.message : String(err),
        hint: 'Не удалось установить соединение с playerok.com. Проверьте интернет или прокси.',
        cookieSummary,
      };
    } finally {
      await transport.close();
    }
  }

  public static async testTelegramToken(params: {
    token: string;
    customApiUrl?: string;
    timeoutMs?: number;
  }): Promise<TelegramTestResult> {
    const started = performance.now();
    const token = params.token.trim();
    if (!token || !isTgTokenValid(token)) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        message: 'Некорректный формат Telegram Bot Token',
        hint: 'Токен от @BotFather имеет вид 123456789:ABCdef... (цифры, двоеточие и 35 символов).',
      };
    }

    const base = params.customApiUrl?.trim()
      ? normalizeCustomApiUrl(params.customApiUrl.trim()).replace(/\/+$/, '')
      : 'https://api.telegram.org';

    try {
      const resp = await fetch(`${base}/bot${token}/getMe`, {
        signal: AbortSignal.timeout(params.timeoutMs ?? 8_000),
      });
      const json = (await resp.json()) as {
        ok?: boolean;
        description?: string;
        result?: { id: number; username?: string; first_name?: string };
      };
      const latencyMs = Math.round(performance.now() - started);
      if (json.ok && json.result) {
        return {
          ok: true,
          latencyMs,
          message: `Бот подключён: @${json.result.username ?? json.result.id}`,
          bot: {
            id: json.result.id,
            username: json.result.username ?? '',
            firstName: json.result.first_name ?? '',
          },
        };
      }
      return {
        ok: false,
        latencyMs,
        message: json.description || `Telegram API HTTP ${resp.status}`,
        hint: 'Проверьте, что токен скопирован полностью и не был отозван в @BotFather.',
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        message: err instanceof Error ? err.message : String(err),
        hint: 'Не удалось достучаться до api.telegram.org. При блокировке укажите Custom API URL или прокси.',
      };
    }
  }
}
