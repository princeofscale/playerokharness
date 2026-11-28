import { z } from '@pkh/core';

/** Заголовок, которым TS-мост доказывает sidecar, что он свой: общий секрет из PKSHIELD_TOKEN. */
export const SIDECAR_TOKEN_HEADER = 'x-pokshield-token';

/** Ожидаемое значение поля `service` в /healthz: защита от «на этом порту кто-то другой». */
export const SIDECAR_SERVICE_NAME = 'pokshield';

export const SIDECAR_HEALTH_PATH = '/healthz';
export const SIDECAR_REQUEST_PATH = '/v1/request';

/** Адрес уже запущенного sidecar и токен доступа к нему. */
export interface SidecarEndpoint {
  baseUrl: string;
  token: string;
}

/** Значение заголовка в ответе sidecar: `set-cookie` законно приходит массивом. */
export const sidecarHeaderValueSchema = z.union([z.string(), z.number(), z.array(z.string())]);

export const sidecarHeadersSchema = z.record(z.string(), sidecarHeaderValueSchema);
export type SidecarHeaders = z.infer<typeof sidecarHeadersSchema>;

/**
 * Запрос к upstream через sidecar: ровно один HTTP-вызов и никакой логики PlayerOK.
 * Тело передаётся либо текстом (`bodyText`), либо base64 (`bodyBase64`) — второе нужно
 * для бинарных данных и multipart, которые нельзя провести через JSON как строку.
 */
export const sidecarRequestSchema = z.looseObject({
  method: z.string().min(1),
  url: z.string().min(1),
  headers: z.record(z.string(), z.string()).default({}),
  bodyText: z.string().optional(),
  bodyBase64: z.string().optional(),
  timeoutMs: z.number().int().positive().optional(),
  impersonate: z.string().min(1).optional(),
  cookies: z.array(z.string()).optional(),
});
export type SidecarRequest = z.infer<typeof sidecarRequestSchema>;

/** Cookie-состояние, которое sidecar ведёт сам и возвращает после запроса. */
export const sidecarCookieStateSchema = z.looseObject({
  /** Готовый заголовок `cookie` для следующих запросов. */
  header: z.string().default(''),
  map: z.record(z.string(), z.string()).default({}),
  /** Имена cookies, которые изменились именно этим ответом. */
  updated: z
    .array(z.union([z.string(), z.looseObject({ name: z.string() })]))
    .default([]),
});
export type SidecarCookieState = z.infer<typeof sidecarCookieStateSchema>;

/**
 * В протоколе `challenge` — флаг, но sidecar может прислать строковый kind.
 * Нормализуем к boolean здесь, чтобы вызывающий код не разбирал варианты.
 */
const sidecarChallengeFlagSchema = z
  .union([z.boolean(), z.string(), z.null()])
  .transform((value) => {
    if (typeof value === 'boolean') return value;
    if (value === null) return false;
    const normalized = value.trim().toLowerCase();
    return normalized !== '' && normalized !== 'false' && normalized !== 'none' && normalized !== 'ok';
  })
  .default(false);

/** Ответ sidecar: HTTP-статус, заголовки, уже распакованное тело и cookie-дельта. */
export const sidecarResponseSchema = z.looseObject({
  status: z.number().int().min(100).max(599),
  headers: sidecarHeadersSchema.default({}),
  bodyText: z.string().optional(),
  bodyBase64: z.string().optional(),
  challenge: sidecarChallengeFlagSchema,
  challengeKind: z.string().nullable().default(null),
  impersonate: z.string().nullable().default(null),
  elapsedMs: z.number().nonnegative().default(0),
  cookies: sidecarCookieStateSchema.optional(),
});
export type SidecarResponse = z.infer<typeof sidecarResponseSchema>;

/** Детали ошибки sidecar (конверт `{error:{code,message}}`). */
export const sidecarErrorDetailSchema = z.looseObject({
  code: z.string().default('unknown'),
  message: z.string().default(''),
});
export type SidecarErrorDetail = z.infer<typeof sidecarErrorDetailSchema>;

/** Тело ошибки sidecar: /v1/request и /healthz отвечают `{error:{code,message}}` на 4xx/5xx. */
export const sidecarErrorSchema = z.looseObject({
  error: z.union([z.string(), sidecarErrorDetailSchema]).optional(),
  message: z.string().optional(),
  detail: z.string().optional(),
});
export type SidecarError = z.infer<typeof sidecarErrorSchema>;

/** Разобранный код/сообщение ошибки sidecar (null — это не конверт ошибки). */
export interface SidecarErrorInfo {
  code: string;
  message: string;
}

export function parseSidecarError(payload: unknown): SidecarErrorInfo | null {
  const parsed = sidecarErrorSchema.safeParse(payload);
  if (!parsed.success) return null;
  const { error, message, detail } = parsed.data;
  if (typeof error === 'string') {
    return { code: error, message: message ?? detail ?? error };
  }
  if (error) {
    return {
      code: error.code,
      message: error.message || message || detail || error.code,
    };
  }
  if (message) return { code: 'unknown', message };
  if (detail) return { code: 'unknown', message: detail };
  return null;
}

/** /healthz: чем именно запущен sidecar и какой профиль curl_cffi выиграл ротацию. */
export const sidecarHealthSchema = z.looseObject({
  ok: z.boolean(),
  service: z.string().default(SIDECAR_SERVICE_NAME),
  version: z.string().default('0.0.0'),
  python: z.string().default(''),
  /** Версия curl_cffi: строка, объект с версией или null, если модуля нет. */
  curl_cffi: z
    .union([z.string(), z.record(z.string(), z.unknown())])
    .nullable()
    .default(null),
  impersonate: z.string().nullable().default(null),
  profiles: z.array(z.string()).default([]),
  requests: z.number().int().nonnegative().default(0),
  challenges: z.number().int().nonnegative().default(0),
  lastError: z.string().nullable().default(null),
});
export type SidecarHealth = z.infer<typeof sidecarHealthSchema>;

/**
 * Что TS-мост запомнил о последнем ответе sidecar. Это не часть wire-протокола,
 * а наблюдаемая метрика для doctor'а и мастеров настройки (impersonate + latency).
 */
export interface SidecarResultMeta {
  url: string;
  status: number;
  elapsedMs: number;
  impersonate: string | null;
  challenge: boolean;
  challengeKind: string | null;
  /** ISO-время получения ответа. */
  at: string;
  /**
   * Имя провайдера, которым получен ответ. Заполняет цепочка (`AntibotChain`);
   * `undefined` остаётся у чистого sidecar-пути, где провайдер не выбирался.
   */
  provider?: string;
}

export function parseSidecarRequest(payload: unknown): SidecarRequest {
  return sidecarRequestSchema.parse(payload);
}

export function parseSidecarResponse(payload: unknown): SidecarResponse {
  return sidecarResponseSchema.parse(payload);
}

export function parseSidecarHealth(payload: unknown): SidecarHealth {
  return sidecarHealthSchema.parse(payload);
}

/** Приводит заголовки ответа к виду, пригодному для `new Headers(...)`. */
export function normalizeSidecarHeaders(headers: SidecarHeaders): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    normalized[name] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return normalized;
}

/** Имена изменившихся cookies: sidecar вправе прислать строки или объекты `{name}`. */
export function normalizeCookieNames(updated: SidecarCookieState['updated']): string[] {
  const names = new Set<string>();
  for (const entry of updated) {
    const rawName = typeof entry === 'string' ? entry : entry.name;
    const name = rawName.trim();
    if (name) names.add(name);
  }
  return [...names];
}
