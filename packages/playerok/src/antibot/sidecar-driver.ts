import { randomBytes } from 'node:crypto';
import { AntibotUnavailableError, BotCheckDetectedError } from '../errors.js';
import type { HttpDriver } from '../http-client.js';
import { logAntibot, type AntibotLogger } from './logger.js';
import {
  SIDECAR_REQUEST_PATH,
  SIDECAR_TOKEN_HEADER,
  normalizeCookieNames,
  parseSidecarError,
  parseSidecarResponse,
  type SidecarEndpoint,
  type SidecarHeaders,
  type SidecarRequest,
  type SidecarResponse,
  type SidecarResultMeta,
} from './protocol.js';

/** Таймаут одного HTTP-запроса через sidecar, если вызывающий не задал свой. */
export const DEFAULT_SIDECAR_REQUEST_TIMEOUT_MS = 30_000;

/** Прогрев главной страницы: тот же sidecar и токен, отдельный дешёвый запрос. */
export const SIDECAR_WARMUP_PATH = '/v1/warmup';

/**
 * Сколько живёт результат прогрева. 10 минут — столько же, сколько sidecar
 * держит понижение деградировавшего curl_cffi-профиля, поэтому повторять
 * прогрев чаще бессмысленно.
 */
export const SIDECAR_WARMUP_TTL_MS = 10 * 60_000;

/** Ограничение sidecar на timeoutMs запроса; больше — протокольная ошибка. */
const SIDECAR_MAX_TIMEOUT_MS = 300_000;

/** Коды sidecar, при которых повтор оправдан (транспортная проблема, а не запрос). */
const RETRYABLE_SIDECAR_CODES = new Set(['busy', 'upstream_timeout', 'upstream_unavailable']);

/** Одна повторная попытка: sidecar сам уже ротирует TLS-профили. */
const SIDECAR_RETRY_ATTEMPTS = 2;
const SIDECAR_RETRY_DELAY_MS = 120;

/**
 * Заголовки, которые нельзя переиспользовать в собранном Response: sidecar
 * отдаёт уже распакованное и материализованное тело, поэтому gzip/длина/chunked
 * от upstream описывали бы байты, которых больше нет.
 */
const DROPPED_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
]);

export interface SidecarDriverOptions {
  /**
   * Адрес и токен работающего sidecar. Функция вызывается на каждый запрос, чтобы
   * драйвер сам мог поднять процесс (и увидеть рестарт/новый порт), не зная о нём.
   */
  endpoint: () => Promise<SidecarEndpoint>;
  /** curl_cffi-профиль, который нужно попросить у sidecar (пусто — авто-ротация). */
  impersonate?: string;
  /** Таймаут одного HTTP-запроса через sidecar. */
  timeoutMs?: number;
  logger?: AntibotLogger;
  /** Cookie-sync: заголовок, который sidecar собрал после ответа PlayerOK, и имена изменившихся cookies. */
  onCookiesUpdated?: (header: string, names: string[]) => void;
  /** Наблюдаемая метрика последнего ответа (impersonate/латентность/challenge). */
  onResult?: (result: SidecarResultMeta) => void;
  /** Освобождение ресурсов sidecar при `close()`; по умолчанию sidecar остаётся жить. */
  onClose?: () => Promise<void>;
}

/**
 * {@link HttpDriver} поверх локального python-sidecar: сериализует RequestInit в
 * JSON-протокол pokshield и собирает ответ обратно в настоящий `Response`,
 * который понимают undici-подобные потребители (включая `.text()` и `.arrayBuffer()`).
 *
 * Тело запроса: строка/URLSearchParams → `bodyText`; FormData → multipart, собранный
 * вручную и отправленный как `bodyBase64` (FormData через JSON не проходит, а бинарные
 * части нельзя испортить перекодировкой в UTF-8).
 */
export class SidecarDriver implements HttpDriver {
  private readonly options: SidecarDriverOptions;
  private closed = false;
  private closeTask: Promise<void> | null = null;
  /** Кеш результата прогрева: успех и пойманный challenge — результат, сбой транспорта — нет. */
  private warmupCache: { value: boolean; expiresAt: number } | null = null;
  /** Общий in-flight прогрев: параллельные вызовы не должны дублировать запрос. */
  private warmupTask: Promise<boolean> | null = null;

  constructor(options: SidecarDriverOptions) {
    this.options = options;
  }

  public async send(url: string, init: RequestInit): Promise<Response> {
    if (this.closed) {
      throw new AntibotUnavailableError('Мост antibot закрыт: запросы через sidecar больше не выполняются');
    }
    const endpoint = await this.options.endpoint();
    const request = await buildSidecarRequest(url, init, this.options.impersonate, this.options.timeoutMs);
    this.dropNodeSideUserAgent(request);
    const payload = await this.requestWithRetry(endpoint, request, init.signal);

    let parsed: SidecarResponse;
    try {
      parsed = parseSidecarResponse(payload);
    } catch (error) {
      throw new AntibotUnavailableError(
        `Некорректный ответ sidecar pokshield: ${errorMessage(error)}`,
      );
    }

    // Cookie-sync и метрику обновляем даже при challenge: sidecar мог получить
    // от DDoS-Guard свежие __ddg* / cf_clearance, и их нельзя потерять.
    this.emitCookies(parsed);
    this.emitResult(url, parsed);

    if (parsed.challenge) {
      // HTTP-ответ sidecar при этом 200: признак проверки — поле challenge,
      // а не статус прокси-ответа. Дальше идти некуда: обход не сработал.
      throw new BotCheckDetectedError(
        `Sidecar pokshield не прошёл антибот-проверку PlayerOK${parsed.challengeKind ? ` (${parsed.challengeKind})` : ''}`,
      );
    }
    return buildResponse(parsed);
  }

  /**
   * Прогревает главную страницу PlayerOK через sidecar: GET https://playerok.com/
   * тем же curl_cffi-профилем, что и рабочие запросы.
   *
   * Смысл — дешёвый слой обхода: DDoS-Guard ставит свои __ddg* и cf_clearance
   * cookies уже на первый заход, sidecar оставляет их в cookie-банке сессии
   * профиля, и следующие API-запросы не тратят попытки на challenge.
   *
   * Никогда не бросает: любой сбой означает `false` («прогрев не удался»).
   * Результат (и успех, и пойманный challenge) кешируется на
   * {@link SIDECAR_WARMUP_TTL_MS}; сетевые и протокольные ошибки не кешируются,
   * чтобы sidecar успел подняться и прогрев повторился.
   *
   * @returns `true`, если главная открылась без антибот-проверки.
   */
  public async warmup(): Promise<boolean> {
    if (this.closed) return false;
    const cached = this.warmupCache;
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    if (this.warmupTask) return this.warmupTask;
    this.warmupTask = this.runWarmup().finally(() => {
      this.warmupTask = null;
    });
    return this.warmupTask;
  }

  /** Один прогревочный запрос; все ошибки превращаются в `false`. */
  private async runWarmup(): Promise<boolean> {
    if (this.closed) return false;

    let endpoint: SidecarEndpoint;
    try {
      endpoint = await this.options.endpoint();
    } catch (error) {
      logAntibot(
        this.options.logger,
        'debug',
        `Прогрев через sidecar pokshield не удался: ${errorMessage(error)}`,
      );
      return false;
    }

    const body: Record<string, string> = {};
    if (this.options.impersonate) body.impersonate = this.options.impersonate;
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_SIDECAR_REQUEST_TIMEOUT_MS;

    let rawText: string;
    try {
      const response = await fetch(`${endpoint.baseUrl}${SIDECAR_WARMUP_PATH}`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          [SIDECAR_TOKEN_HEADER]: endpoint.token,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      rawText = await response.text();
      if (!response.ok) {
        logAntibot(
          this.options.logger,
          'warn',
          `Sidecar pokshield отклонил прогрев (HTTP ${response.status}): ${rawText.slice(0, 200)}`,
        );
        return false;
      }
    } catch (error) {
      logAntibot(
        this.options.logger,
        'warn',
        `Прогрев через sidecar pokshield не выполнен (${endpoint.baseUrl}): ${errorMessage(error)}`,
      );
      return false;
    }

    let parsed: SidecarResponse;
    let payload: Record<string, unknown>;
    try {
      const json: unknown = JSON.parse(rawText);
      if (typeof json !== 'object' || json === null) throw new Error('ответ не JSON-объект');
      payload = json as Record<string, unknown>;
      parsed = parseSidecarResponse(payload);
    } catch (error) {
      logAntibot(
        this.options.logger,
        'warn',
        `Некорректный ответ sidecar pokshield на прогрев: ${errorMessage(error)}`,
      );
      return false;
    }

    // Решённые на главной cookies (__ddg*/cf_clearance) отдаём в cookie-sync:
    // дальше их подхватит менеджер antibot'а, и API-запросы пойдут уже с ними.
    this.emitCookies(parsed);

    const accepted = payload.ok === true && !parsed.challenge;
    this.warmupCache = { value: accepted, expiresAt: Date.now() + SIDECAR_WARMUP_TTL_MS };
    const profile = typeof payload.profile === 'string' ? payload.profile : (this.options.impersonate ?? 'auto');
    logAntibot(
      this.options.logger,
      accepted ? 'debug' : 'warn',
      accepted
        ? `Прогрев PlayerOK через sidecar: HTTP ${parsed.status}, профиль ${profile}, ${Math.round(parsed.elapsedMs)} мс`
        : `Прогрев PlayerOK через sidecar упёрся в антибот-проверку (${parsed.challengeKind ?? 'unknown'}, HTTP ${parsed.status})`,
    );
    return accepted;
  }

  /**
   * Через sidecar UA не отправляем никогда: TLS/HTTP2-отпечаток задаёт curl_cffi, и
   * любой присланный Node-слоем UA с ним рассогласован. DDoS-Guard ловит именно это:
   * замерено 2026-11-25 — Chrome-отпечаток + Firefox-UA → 403 и challenge на всех
   * профилях ротации, Chrome-отпечаток без UA → 200. Поэтому UA выбирает сам curl_cffi
   * под текущий профиль (в healthz это тот же `impersonate`). На прямом HTTP/WS-пути
   * транспорт всегда шлёт только внутреннюю константу DEFAULT_PLAYEROK_USER_AGENT.
   */
  private dropNodeSideUserAgent(request: SidecarRequest): void {
    if (!request.headers['user-agent']) return;
    delete request.headers['user-agent'];
    logAntibot(
      this.options.logger,
      'debug',
      'UA из Node-слоя не отправляю через sidecar: curl_cffi подставит UA выбранного профиля',
    );
  }

  public async close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    this.closed = true;
    this.closeTask = (async () => {
      try {
        await this.options.onClose?.();
      } catch (error) {
        logAntibot(
          this.options.logger,
          'warn',
          `Не удалось корректно остановить sidecar pokshield: ${errorMessage(error)}`,
        );
      }
    })();
    return this.closeTask;
  }

  private async requestWithRetry(
    endpoint: SidecarEndpoint,
    request: SidecarRequest,
    callerSignal: AbortSignal | null | undefined,
  ): Promise<unknown> {
    let lastError: SidecarCallError | null = null;
    for (let attempt = 1; attempt <= SIDECAR_RETRY_ATTEMPTS; attempt += 1) {
      try {
        return await this.sendOnce(endpoint, request, callerSignal);
      } catch (error) {
        if (!(error instanceof SidecarCallError)) throw error;
        lastError = error;
        const canRetry = error.retryable && attempt === 1 && !callerSignal?.aborted;
        if (!canRetry) throw error;
        logAntibot(
          this.options.logger,
          'debug',
          `Sidecar pokshield ответил ${error.code}; повторяю запрос один раз`,
        );
        await delay(SIDECAR_RETRY_DELAY_MS);
      }
    }
    throw lastError ?? new AntibotUnavailableError('Sidecar pokshield не выполнил запрос');
  }

  private async sendOnce(
    endpoint: SidecarEndpoint,
    request: SidecarRequest,
    callerSignal: AbortSignal | null | undefined,
  ): Promise<unknown> {
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_SIDECAR_REQUEST_TIMEOUT_MS;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;

    let response: Response;
    try {
      response = await fetch(`${endpoint.baseUrl}${SIDECAR_REQUEST_PATH}`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          [SIDECAR_TOKEN_HEADER]: endpoint.token,
        },
        body: JSON.stringify(request),
        signal,
      });
    } catch (error) {
      // Отмену вызывающего (таймаут транспорта) пробрасываем как есть: её классифицирует metrics.
      if (isAbortError(error) || callerSignal?.aborted) throw error;
      throw new SidecarCallError(
        `Sidecar pokshield недоступен (${endpoint.baseUrl}): ${errorMessage(error)}`,
        'unavailable',
        true,
      );
    }

    const rawText = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(rawText);
    } catch {
      payload = null;
    }

    if (!response.ok) {
      const info = parseSidecarError(payload);
      const code = info?.code ?? `http_${response.status}`;
      const message = info?.message ?? rawText.slice(0, 300);
      throw new SidecarCallError(
        `Sidecar pokshield отклонил запрос (${code}, HTTP ${response.status}): ${message}`,
        code,
        RETRYABLE_SIDECAR_CODES.has(code),
      );
    }
    if (payload === null) {
      throw new SidecarCallError(
        `Sidecar pokshield вернул не JSON: ${rawText.slice(0, 300)}`,
        'bad_json',
        false,
      );
    }
    if (typeof payload !== 'object' || !('status' in payload)) {
      const info = parseSidecarError(payload);
      if (info) {
        throw new SidecarCallError(
          `Sidecar pokshield вернул ошибку (${info.code}): ${info.message}`,
          info.code,
          RETRYABLE_SIDECAR_CODES.has(info.code),
        );
      }
      throw new SidecarCallError(
        `Неожиданный ответ sidecar pokshield: ${rawText.slice(0, 300)}`,
        'bad_shape',
        false,
      );
    }
    return payload;
  }

  private emitCookies(parsed: SidecarResponse): void {
    const cookies = parsed.cookies;
    if (!cookies) return;
    const names = normalizeCookieNames(cookies.updated);
    if (names.length === 0) return;
    try {
      this.options.onCookiesUpdated?.(cookies.header, names);
    } catch (error) {
      logAntibot(
        this.options.logger,
        'warn',
        `Обработчик cookie-sync упал: ${errorMessage(error)}`,
      );
    }
  }

  private emitResult(url: string, parsed: SidecarResponse): void {
    const result: SidecarResultMeta = {
      url,
      status: parsed.status,
      elapsedMs: parsed.elapsedMs,
      impersonate: parsed.impersonate,
      challenge: parsed.challenge,
      challengeKind: parsed.challengeKind,
      at: new Date().toISOString(),
    };
    try {
      this.options.onResult?.(result);
    } catch (error) {
      logAntibot(
        this.options.logger,
        'warn',
        `Обработчик результата antibot упал: ${errorMessage(error)}`,
      );
    }
  }
}

/** Ошибка уровня sidecar с кодом протокола; retryable — можно повторить один раз. */
class SidecarCallError extends AntibotUnavailableError {
  public readonly code: string;
  public readonly retryable: boolean;

  constructor(message: string, code: string, retryable: boolean) {
    super(message);
    this.name = 'SidecarCallError';
    this.code = code;
    this.retryable = retryable;
  }
}

/**
 * Собирает тело запроса в терминах протокола sidecar. Возвращает ровно одно из
 * `bodyText`/`bodyBase64`; `contentType` — то, что fetch поставил бы сам.
 */
export interface SerializedRequestBody {
  kind: 'text' | 'binary' | 'multipart';
  contentType: string | null;
  bodyText?: string;
  bodyBase64?: string;
}

export async function serializeBody(body: RequestInit['body']): Promise<SerializedRequestBody> {
  if (body === null || body === undefined) return { kind: 'text', contentType: null };
  if (typeof body === 'string') {
    return { kind: 'text', contentType: 'text/plain;charset=UTF-8', bodyText: body };
  }
  if (body instanceof URLSearchParams) {
    return {
      kind: 'text',
      contentType: 'application/x-www-form-urlencoded;charset=UTF-8',
      bodyText: body.toString(),
    };
  }
  if (body instanceof FormData) {
    const multipart = await encodeMultipart(body);
    return {
      kind: 'multipart',
      contentType: multipart.contentType,
      bodyBase64: Buffer.from(multipart.bytes).toString('base64'),
    };
  }
  if (body instanceof Blob) {
    const bytes = new Uint8Array(await body.arrayBuffer());
    return {
      kind: 'binary',
      contentType: body.type || 'application/octet-stream',
      bodyBase64: Buffer.from(bytes).toString('base64'),
    };
  }
  if (body instanceof ArrayBuffer) {
    return {
      kind: 'binary',
      contentType: null,
      bodyBase64: Buffer.from(new Uint8Array(body)).toString('base64'),
    };
  }
  if (ArrayBuffer.isView(body)) {
    const view = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return { kind: 'binary', contentType: null, bodyBase64: Buffer.from(view).toString('base64') };
  }
  throw new Error(
    `Мост antibot не умеет передавать тело типа ${Object.prototype.toString.call(body)}: ` +
      'используйте string, URLSearchParams, FormData или Uint8Array',
  );
}

/** Собирает RequestInit в запрос протокола pokshield (заголовки, cookie-список, тело). */
export async function buildSidecarRequest(
  url: string,
  init: RequestInit,
  impersonate?: string,
  timeoutMs?: number,
): Promise<SidecarRequest> {
  const headers = collectRequestHeaders(init.headers);
  const serialized = await serializeBody(init.body);
  if (serialized.contentType && (serialized.kind === 'multipart' || !headers['content-type'])) {
    // boundary известен только нам: заголовок от fetch без него бесполезен.
    headers['content-type'] = serialized.contentType;
  }

  const request: SidecarRequest = {
    method: (init.method ?? 'GET').toUpperCase(),
    url,
    headers,
  };
  if (serialized.bodyText !== undefined) request.bodyText = serialized.bodyText;
  if (serialized.bodyBase64 !== undefined) request.bodyBase64 = serialized.bodyBase64;
  if (timeoutMs !== undefined && timeoutMs > 0) {
    request.timeoutMs = Math.min(Math.round(timeoutMs), SIDECAR_MAX_TIMEOUT_MS);
  }
  const cookies = splitCookieHeader(headers['cookie']);
  if (cookies) request.cookies = cookies;
  if (impersonate) request.impersonate = impersonate;
  return request;
}

/** Часть FormData: строка либо файл (в Node — `File`; структурно хватает этого). */
type MultipartPart = string | { name: string; type: string; arrayBuffer(): Promise<ArrayBuffer> };

export interface MultipartBody {
  bytes: Uint8Array;
  contentType: string;
  boundary: string;
}

/**
 * Ручная сборка multipart/form-data. Нужна потому, что sidecar принимает JSON,
 * а FormData живёт только внутри fetch; бинарные части при этом должны остаться
 * байт-в-байт, поэтому весь body уходит base64-строкой.
 */
export async function encodeMultipart(
  form: FormData,
  boundary = createBoundary(),
): Promise<MultipartBody> {
  const chunks: Uint8Array[] = [];
  const encoder = new TextEncoder();
  const pushText = (text: string): void => {
    chunks.push(encoder.encode(text));
  };
  const CRLF = '\r\n';

  const entries: Array<[string, MultipartPart]> = [];
  form.forEach((value, name) => {
    entries.push([name, value]);
  });

  for (const [name, value] of entries) {
    pushText(`--${boundary}${CRLF}`);
    if (typeof value === 'string') {
      pushText(`Content-Disposition: form-data; name="${escapeHeaderValue(name)}"${CRLF}${CRLF}`);
      pushText(value);
      pushText(CRLF);
      continue;
    }
    const filename = escapeHeaderValue(value.name || 'blob');
    const contentType = value.type || 'application/octet-stream';
    pushText(
      `Content-Disposition: form-data; name="${escapeHeaderValue(name)}"; filename="${filename}"${CRLF}`,
    );
    pushText(`Content-Type: ${contentType}${CRLF}${CRLF}`);
    chunks.push(new Uint8Array(await value.arrayBuffer()));
    pushText(CRLF);
  }
  pushText(`--${boundary}--${CRLF}`);

  return {
    bytes: concatChunks(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
    boundary,
  };
}

/** Заголовки sidecar → настоящий Response; уже распакованное тело чистим от старых метаданных. */
function buildResponse(parsed: SidecarResponse): Response {
  if (parsed.status < 200 || parsed.status > 599) {
    throw new AntibotUnavailableError(
      `Sidecar pokshield вернул недопустимый HTTP-статус ${parsed.status}`,
    );
  }
  const headers = toResponseHeaders(parsed.headers);
  if (parsed.status === 204 || parsed.status === 205 || parsed.status === 304) {
    return new Response(null, { status: parsed.status, headers });
  }
  return new Response(readBody(parsed), { status: parsed.status, headers });
}

function readBody(parsed: SidecarResponse): Uint8Array {
  if (parsed.bodyBase64 !== undefined && parsed.bodyBase64 !== '') {
    return new Uint8Array(Buffer.from(parsed.bodyBase64, 'base64'));
  }
  return new TextEncoder().encode(parsed.bodyText ?? '');
}

function toResponseHeaders(raw: SidecarHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    const normalizedName = name.toLowerCase().trim();
    if (!normalizedName || DROPPED_RESPONSE_HEADERS.has(normalizedName)) continue;
    try {
      if (Array.isArray(value)) {
        for (const item of value) {
          headers.append(normalizedName, String(item));
        }
      } else {
        headers.set(normalizedName, String(value));
      }
    } catch {
      // битый заголовок upstream не должен ломать ответ целиком
    }
  }
  return headers;
}

function collectRequestHeaders(headers: RequestInit['headers']): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  new Headers(headers).forEach((value, name) => {
    result[name.toLowerCase()] = value;
  });
  return result;
}

/** Заголовок cookie → список `name=value` для cookie-jar sidecar. */
function splitCookieHeader(cookieHeader: string | undefined): string[] | undefined {
  if (!cookieHeader) return undefined;
  const cookies = cookieHeader
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.includes('='));
  return cookies.length > 0 ? cookies : undefined;
}

function createBoundary(): string {
  return `----pkh${randomBytes(12).toString('hex')}`;
}

function escapeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/"/g, '%22');
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
