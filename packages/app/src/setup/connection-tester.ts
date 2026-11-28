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
  type AntibotManager,
  type AntibotOptions,
  type SidecarResultMeta,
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
  /**
   * Каким провайдером antibot-слоя ответ пришёл: `curl-cffi`, `browser` или
   * `flaresolverr`. `direct` сюда не попадает — это прямой путь без обхода.
   */
  bypass?: BypassProvider;
  /** Профиль TLS-отпечатка и чистое время запроса через провайдера обхода. */
  antibot?: {
    impersonate: string;
    latencyMs: number;
  };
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

/** Провайдеры обхода, для которых у мастера есть отдельная подсказка. */
const BYPASS_PROVIDER_LABELS = {
  'curl-cffi': 'curl_cffi',
  browser: 'браузер (Chrome)',
  flaresolverr: 'FlareSolverr',
} as const;

export type BypassProvider = keyof typeof BYPASS_PROVIDER_LABELS;

/** Человекочитаемое имя провайдера обхода: одно и то же в баннерах Web и CLI. */
export function bypassProviderLabel(provider: BypassProvider): string {
  return BYPASS_PROVIDER_LABELS[provider];
}

/** Что нужно провайдеру и как его выключить — единый текст для hint'ов мастера. */
function providerRequirementHint(provider: string): string {
  switch (provider) {
    case 'curl-cffi':
      return 'python >= 3.10 с пакетом curl_cffi (pip install -r tools/pokshield/requirements.txt) и playerok.api.antibot.python (пусто — автопоиск venv/python3)';
    case 'browser':
      return 'Google Chrome и путь playerok.api.antibot.browser.chrome (пусто — PKH_ANTIBOT_CHROME, PKH_CHROME или системные пути); провайдер отключается через playerok.api.antibot.browser.enabled: false';
    case 'flaresolverr':
      return 'запущенный FlareSolverr и адрес playerok.api.antibot.flaresolverr.url (пусто — env PKH_ANTIBOT_FLARESOLVERR_URL); провайдер отключается через playerok.api.antibot.flaresolverr.enabled: false';
    default:
      return provider;
  }
}

/**
 * Провайдеры обхода, которые реально будут пробоваться: явный список из настроек
 * (с учётом `enabled`-флагов) либо умолчания адаптера. Env-оверрайды здесь не видны —
 * это снимок для hint'ов мастера, а не замена логике цепочки.
 */
export function configuredBypassProviders(antibot?: AntibotOptions): string[] {
  const explicit = (antibot?.providers ?? []).map((name) => name.trim().toLowerCase());
  const usable = explicit.filter((name) => {
    if (name === '' || name === 'direct') return false;
    if (name === 'browser') return antibot?.browser?.enabled !== false;
    if (name === 'flaresolverr') return antibot?.flaresolverr?.enabled !== false;
    return true;
  });
  const providers = [...new Set(usable)];
  if (providers.length === 0) {
    providers.push('curl-cffi');
    if (antibot?.browser?.enabled !== false) providers.push('browser');
  }
  // `resolveProviderOrder` дописывает FlareSolverr по адресу даже без явного списка —
  // hint должен называть то, что реально будет пробоваться.
  if (
    !providers.includes('flaresolverr') &&
    antibot?.flaresolverr?.enabled !== false &&
    (antibot?.flaresolverr?.url ?? '').trim() !== ''
  ) {
    providers.push('flaresolverr');
  }
  return providers;
}

/** Цепочка провайдеров в виде «curl_cffi → браузер (Chrome)» для сообщений мастера. */
function describeProviderChain(providers: readonly string[]): string {
  const labels = providers.map((provider) => {
    const label = (BYPASS_PROVIDER_LABELS as Record<string, string | undefined>)[provider];
    return label ?? provider;
  });
  return labels.length > 0 ? labels.join(' → ') : 'провайдеры antibot';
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
 * Ошибка probe вместе с метрикой sidecar, снятой **до** `transport.close()`:
 * `AntibotManager.lastResult` живёт, только пока транспорт открыт, а мастеру нужно
 * показать «антибот пройден», даже когда PlayerOK затем отклонил cookies.
 */
class ProbeFailure extends Error {
  public readonly reason: unknown;
  public readonly meta: SidecarResultMeta | null;

  constructor(reason: unknown, meta: SidecarResultMeta | null) {
    super(reason instanceof Error ? reason.message : String(reason));
    this.name = 'ProbeFailure';
    this.reason = reason;
    this.meta = meta;
  }
}

/**
 * Live read-only connection validator used by the Web & CLI Setup Wizards.
 * Never mutates account state. When PlayerOK answers with a DDoS-Guard bot check,
 * the probe retries once through the local curl_cffi sidecar
 * (`playerok.api.antibot`) and reports the bypass, its TLS profile and latency.
 */
export class SetupConnectionTester {
  public static async testPlayerokCookies(params: {
    cookies: string;
    proxy?: string;
    timeoutMs?: number;
    /** Настройки контролируемого обхода DDoS-Guard через curl_cffi-sidecar. */
    antibot?: AntibotOptions;
  }): Promise<CookieTestResult> {
    const started = performance.now();
    const normalized = normalizeCookieInput(params.cookies);
    const rawCookies = normalized.cookies;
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

    const buildTransport = (antibot?: AntibotOptions): GraphQLPlayerokTransport =>
      new GraphQLPlayerokTransport({
        cookies: rawCookies,
        proxy: params.proxy?.trim() || undefined,
        timeoutMs: params.timeoutMs ?? 12_000,
        ...(antibot ? { antibot } : {}),
      });

    type ProbeOutcome = {
      account: Awaited<ReturnType<GraphQLPlayerokTransport['getAccount']>>;
      meta: SidecarResultMeta | null;
    };

    const probe = async (antibot?: AntibotOptions): Promise<ProbeOutcome> => {
      const transport = buildTransport(antibot);
      try {
        const account = await transport.getAccount();
        const manager: AntibotManager | null = transport.getAntibotManager();
        return { account, meta: manager?.lastResult ?? null };
      } catch (reason) {
        // lastResult заполняется менеджером и обнуляется при close(): снимаем его here,
        // иначе мастер не узнает, что sidecar реально ответил (например, 200 + UNAUTHENTICATED).
        const manager: AntibotManager | null = transport.getAntibotManager();
        throw new ProbeFailure(reason, manager?.lastResult ?? null);
      } finally {
        await transport.close();
      }
    };

    // Настройки обхода, которые реально уйдут в цепочку: выключенный слой и mode=off
    // эквивалентны прямому HTTP, поэтому не передаём их в probe.
    const antibot =
      params.antibot && params.antibot.enabled !== false && params.antibot.mode !== 'off'
        ? params.antibot
        : undefined;
    // Что будет пробоваться и что нужно каждому провайдеру — для hint'ов при отказе.
    const chainProviders = configuredBypassProviders(antibot);
    const chainLabel = describeProviderChain(chainProviders);
    const chainRequirements = chainProviders.map(providerRequirementHint).join('; ');

    /**
     * Провайдер, которым реально был получен ответ, или null для прямого пути.
     * `direct` намеренно не даёт бейдж «обход сработал»: это обычный HTTP, который
     * DDoS-Guard как раз и режет. `impersonate` без provider — старый sidecar-путь.
     */
    const bypassProvider = (meta: SidecarResultMeta | null): BypassProvider | null => {
      const provider = meta?.provider ?? (meta?.impersonate ? 'curl-cffi' : null);
      if (provider === 'curl-cffi' || provider === 'browser' || provider === 'flaresolverr') {
        return provider;
      }
      return null;
    };

    const connected = ({ account, meta }: ProbeOutcome): CookieTestResult => {
      const provider = bypassProvider(meta);
      const providerName = provider ? bypassProviderLabel(provider) : null;
      const result: CookieTestResult = {
        ok: true,
        status: 'connected',
        latencyMs: Math.round(performance.now() - started),
        // Раньше сообщение всегда говорило «через curl_cffi», даже когда ответ дал
        // браузер/FlareSolverr или прямой HTTP — называем фактического провайдера.
        message: providerName
          ? `Подключение успешно: аккаунт ${account.username} — DDoS-Guard обойдён через ${providerName}`
          : `Подключение успешно: аккаунт ${account.username}`,
        cookieSummary,
        account: {
          id: account.id,
          username: account.username,
          rating: account.profile?.rating ?? null,
          reviewsCount: account.profile?.reviewsCount ?? null,
          balanceAvailable: account.profile?.balance?.available ?? null,
          balanceWithdrawable: account.profile?.balance?.withdrawable ?? null,
        },
      };
      if (provider && meta) {
        result.bypass = provider;
        if (meta.impersonate) {
          result.antibot = {
            impersonate: meta.impersonate,
            latencyMs: Math.round(meta.elapsedMs),
          };
        }
      }
      return result;
    };

    /**
     * Отказ probe. `bypassAttempted` — цепочка обхода реально запускалась (что-то
     * ответило или деградировало): это выбор текста hint'а. Бейдж `bypass` ставится
     * только когда есть `lastResult` конкретного провайдера, иначе он был бы ложью.
     */
    const failure = (
      thrown: unknown,
      bypassAttempted: { notes: string[] } | null,
    ): CookieTestResult => {
      const probeFailure = thrown instanceof ProbeFailure ? thrown : null;
      const err = probeFailure?.reason ?? thrown;
      const meta = bypassAttempted ? (probeFailure?.meta ?? null) : null;
      const provider = bypassProvider(meta);
      const providerName = provider ? bypassProviderLabel(provider) : null;
      const viaProvider = Boolean(bypassAttempted && providerName);
      const attemptedLabel = providerName ?? chainLabel;
      const note = bypassAttempted?.notes[0];
      const latencyMs = Math.round(performance.now() - started);
      const requirements = chainRequirements || 'настройки провайдеров antibot';
      let result: CookieTestResult;
      if (err instanceof BotCheckDetectedError) {
        result = {
          ok: false,
          status: 'bot-check',
          latencyMs,
          message: 'PlayerOK вернул антибот-проверку (Cloudflare / DDoS-Guard)',
          hint: bypassAttempted
            ? `Формат cookies распознан, но DDoS-Guard не пропустил запрос через цепочку обхода (${attemptedLabel})${note ? `: ${note}` : ''}. Проверьте: ${requirements}; playerok.api.antibot.mode = auto | always и доступность playerok.com. Провайдера можно выключить (playerok.api.antibot.providers или browser.enabled/flaresolverr.enabled: false) — тогда запросы пойдут напрямую. Для проверки панели без запросов к PlayerOK используйте pkh start --dry-run.`
            : 'Формат ваших cookies распознан, но Cloudflare / DDoS-Guard ограничил стандартный Node.js HTTP-запрос (даже со свежими cookies из Cookie-Editor). Включите контролируемый обход: playerok.api.antibot.enabled: true и mode: auto (по умолчанию), затем выберите провайдера — curl-cffi (python >= 3.10 + curl_cffi), browser (Chrome) или flaresolverr (внешний решатель). UA здесь ни при чём: в мастере он не запрашивается. Для локальной проверки панели без запросов к PlayerOK используйте pkh start --dry-run.',
          cookieSummary,
        };
      } else if (err instanceof UnauthorizedError) {
        const cookieHint = cookieSummary.hasToken
          ? 'Похоже, сессия устарела — перезайдите на playerok.com и скопируйте новый заголовок Cookie из вкладки Network.'
          : 'В строке не найдена cookie «token» — скопируйте полный заголовок Cookie из DevTools → Network → graphql (document.cookie не видит HttpOnly-токены).';
        result = {
          ok: false,
          status: 'unauthorized',
          latencyMs,
          message: viaProvider
            ? `Антибот DDoS-Guard пройден через ${providerName}, но PlayerOK отклонил cookies (сессия истекла)`
            : 'Cookies отклонены или сессия истекла (401 / UNAUTHENTICATED)',
          hint: viaProvider
            ? `Антибот DDoS-Guard пройден через ${providerName}, но PlayerOK не принял cookies: сессия устарела — перезайдите на playerok.com и скопируйте новый заголовок Cookie из вкладки Network.`
            : bypassAttempted
              ? `Обход через ${chainLabel} не дал ответа${note ? `: ${note}` : ''}. ${cookieHint}`
              : cookieHint,
          cookieSummary,
        };
      } else if (err instanceof RequestFailedError) {
        result = {
          ok: false,
          status: 'network',
          latencyMs,
          message: err.message,
          hint: bypassAttempted
            ? `Запрос через цепочку обхода (${attemptedLabel}) завершился сетевой ошибкой${note ? `: ${note}` : ''}. Проверьте доступность playerok.com, настройки прокси и провайдеров: ${requirements}.`
            : 'Проверьте доступность playerok.com и настройки прокси.',
          cookieSummary,
        };
      } else {
        result = {
          ok: false,
          status: 'network',
          latencyMs,
          message: err instanceof Error ? err.message : String(err),
          hint: bypassAttempted
            ? `Запрос через цепочку обхода (${attemptedLabel}) завершился ошибкой${note ? `: ${note}` : ''}. Проверьте настройки провайдеров: ${requirements}.`
            : 'Не удалось установить соединение с playerok.com. Проверьте интернет или прокси.',
          cookieSummary,
        };
      }
      if (provider && meta) {
        result.bypass = provider;
        if (meta.impersonate) {
          result.antibot = {
            impersonate: meta.impersonate,
            latencyMs: Math.round(meta.elapsedMs),
          };
        }
      }
      return result;
    };

    // Диагностика провайдеров (например, «python с curl_cffi не найден») должна попасть
    // в hint при неудаче, а не потеряться в логах.
    const notes: string[] = [];
    const withCapturedNotes = (options: AntibotOptions): AntibotOptions => ({
      ...options,
      logger: {
        ...options.logger,
        warn: (message: string) => {
          notes.push(message);
          options.logger?.warn?.(message);
        },
        error: (message: string) => {
          notes.push(message);
          options.logger?.error?.(message);
        },
      },
    });

    let bypassTried = false;
    try {
      if (antibot?.mode === 'always') {
        // Режим always: не тратим заведомо неудачный прямой 403-запрос.
        bypassTried = true;
        return connected(await probe(withCapturedNotes(antibot)));
      }
      return connected(await probe());
    } catch (thrown) {
      const reason = thrown instanceof ProbeFailure ? thrown.reason : thrown;
      if (reason instanceof BotCheckDetectedError && antibot && !bypassTried) {
        try {
          bypassTried = true;
          return connected(await probe(withCapturedNotes({ ...antibot, mode: 'always' })));
        } catch (retryErr) {
          return failure(retryErr, { notes });
        }
      }
      return failure(thrown, bypassTried ? { notes } : null);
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
