import type { HttpDriver } from '../http-client.js';

/** Имя конкретного способа обхода; пишется в логи, статистику и `lastResult.provider`. */
export type AntibotProviderName = 'curl-cffi' | 'browser' | 'flaresolverr' | 'direct' | string;

/**
 * Семейство провайдера:
 * - `http` — запрос идёт обычным HTTP-клиентом с подменённым TLS-отпечатком;
 * - `browser` — запрос выполняется настоящим браузером (JS-челлендж решается сам);
 * - `solver` — внешний сервис-решатель, возвращающий уже готовый ответ.
 */
export type AntibotProviderFamily = 'http' | 'browser' | 'solver';

/** Снимок состояния провайдера для логов и диагностики (не содержит секретов). */
export interface AntibotProviderHealth {
  /** Готов ли провайдер взять запрос прямо сейчас (настроен и не в кулдауне). */
  available: boolean;
  /** Момент (epoch ms), до которого провайдер отдыхает после серии провалов. */
  cooldownUntil: number | null;
  /** Последняя ошибка словами — для подсказок в UI и логах. */
  lastError: string | null;
  lastSuccessAt: number | null;
  attempts: number;
  successes: number;
  /** Сколько раз провайдер увидел антибот-заглушку вместо ответа PlayerOK. */
  challenges: number;
  /** Отказы по инфраструктуре: не запустился, упал, ответил не по протоколу. */
  failures: number;
}

/**
 * Один способ обхода. `HttpDriver` даёт `send()`, остальное — метаданные для ротации:
 * какие тела провайдер умеет отправлять, умеет ли ходить на чужие origin и здоров ли он.
 *
 * Контракт ошибок (на нём держится ротация в `AntibotChain`):
 * - `BotCheckDetectedError` — PlayerOK отдал антибот-заглушку, провайдер не справился;
 * - `AntibotUnavailableError` — провайдер не может обслужить запрос (нет процесса,
 *   неподдержанное тело, внешний сервис лежит) — это НЕ проблема PlayerOK;
 * - любая другая ошибка — сетевой/протокольный сбой, цепочка вправе попробовать следующего.
 */
export interface AntibotProvider extends HttpDriver {
  readonly name: AntibotProviderName;
  readonly family: AntibotProviderFamily;
  /** Умеет ли провайдер отправлять бинарное тело (multipart-загрузка изображений/файлов). */
  readonly supportsBinary: boolean;
  /** Умеет ли провайдер ходить на origin, отличный от страницы PlayerOK (CDN-загрузки). */
  readonly supportsCrossOrigin: boolean;
  health(): AntibotProviderHealth;
  /**
   * Идемпотентный прогрев: поднять процесс, открыть страницу, проверить сервис.
   * `false` (или исключение) означает «провайдер недоступен», ротация пойдёт дальше.
   */
  warmup?(): Promise<boolean>;
  /** Сбросить залипшее состояние: кулдаун, упавший процесс, протухшие cookies. */
  reset?(): Promise<void>;
}
