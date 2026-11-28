import type { BotConfig } from '@pkh/core';
import type { AntibotLogger, AntibotOptions } from '@pkh/adapter';
import { normalizeAntibotProviders } from './presets.js';

export type PlayerokApiConfig = BotConfig['playerok']['api'];

/**
 * Maps `playerok.api.antibot` (settings.yaml) onto the `@pkh/adapter` contract used by
 * the setup wizards, so CLI / Web / Telegram probes all share one interpretation.
 *
 * Returns `undefined` when the bypass is disabled or the mode is `off` — callers must
 * then keep the direct HTTP path and surface `BotCheckDetectedError` as before.
 *
 * `playerok.api.proxy` is forwarded as the sidecar's `--proxy` startup argument so the
 * sidecar keeps the same exit IP as the direct undici path (and therefore matches cookies).
 *
 * Провайдеры и их настройки пробрасываются целиком: без этого мастер проверки
 * молча игнорировал бы `providers`, `browser` и `flaresolverr` из конфигурации.
 */
export function buildAntibotOptions(
  api: PlayerokApiConfig,
  logger?: AntibotLogger,
): AntibotOptions | undefined {
  const antibot = api.antibot;
  if (!antibot.enabled || antibot.mode === 'off') return undefined;

  const providers = normalizeAntibotProviders(antibot.providers);
  const options: AntibotOptions = {
    enabled: true,
    mode: antibot.mode,
    pythonPath: antibot.python.trim() || undefined,
    impersonate: antibot.impersonate.trim() || undefined,
    proxy: api.proxy.trim() || null,
    port: antibot.port || undefined,
    timeoutMs: api.requests_timeout * 1000,
    browser: {
      enabled: antibot.browser.enabled !== false,
      chromePath: antibot.browser.chrome.trim() || undefined,
    },
    flaresolverr: {
      enabled: antibot.flaresolverr.enabled !== false,
      url: antibot.flaresolverr.url.trim() || undefined,
    },
  };
  // Пустой список — не «провайдеров нет», а «взять env/умолчания адаптера»: не
  // перетираем его пустым массивом. `0` у max_attempts значит «пробовать всех».
  if (providers.length > 0) options.providers = providers;
  if (antibot.max_attempts > 0) options.maxAttempts = antibot.max_attempts;
  if (logger) options.logger = logger;
  return options;
}
