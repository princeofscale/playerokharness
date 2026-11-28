import WebSocket from 'ws';
import { logAntibot, type AntibotLogger } from './logger.js';

/** Таймаут одной CDP-команды по умолчанию: 30 секунд. */
export const DEFAULT_CDP_TIMEOUT_MS = 30_000;

/** Сколько ждать штатного закрытия websocket, прежде чем оборвать его терминально. */
const CDP_CLOSE_GRACE_MS = 500;

/**
 * Ошибка транспорта CDP: соединение не открылось, оборвалось или Chrome ответил
 * не по протоколу. Для вызывающего кода это инфраструктурный сбой Chrome, а не
 * проблема PlayerOK — провайдер обязан превратить её в `AntibotUnavailableError`.
 */
export class CdpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CdpError';
  }
}

/** Chrome не ответил на CDP-команду за отведённое время. */
export class CdpTimeoutError extends CdpError {
  constructor(message: string) {
    super(message);
    this.name = 'CdpTimeoutError';
  }
}

/** Chrome вернул protocol error (`error.code`/`error.message`) вместо результата. */
export class CdpCommandError extends CdpError {
  public readonly method: string;
  public readonly code: number | null;

  constructor(method: string, message: string, code: number | null = null) {
    super(message);
    this.name = 'CdpCommandError';
    this.method = method;
    this.code = code;
  }
}

/** Цель (target) или её плоская сессия закрылась: pending-команды этой сессии уже некому выполнить. */
export class CdpSessionClosedError extends CdpError {
  public readonly sessionId: string | null;

  constructor(message: string, sessionId: string | null = null) {
    super(message);
    this.name = 'CdpSessionClosedError';
    this.sessionId = sessionId;
  }
}

/** Параметры одной CDP-команды. */
export interface CdpSendOptions {
  /** Плоская сессия цели (после `Target.attachToTarget` с `flatten: true`). */
  sessionId?: string;
  /** Собственный таймаут команды; иначе — таймаут клиента. */
  timeoutMs?: number;
}

export interface CdpClientOptions {
  /** Таймаут CDP-команды по умолчанию. */
  timeoutMs?: number;
  /** Таймаут открытия websocket-соединения. */
  connectTimeoutMs?: number;
  logger?: AntibotLogger;
}

/** Подписчик CDP-события: параметры события и сессия, в которой оно произошло. */
export type CdpEventListener = (
  params: Record<string, unknown>,
  sessionId: string | null,
) => void;

/** Ответ/событие CDP: либо `id + result|error`, либо `method + params`. */
interface CdpReply {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface PendingCommand {
  method: string;
  sessionId: string | null;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Минимальный CDP-клиент поверх `ws`: один websocket к `/devtools/browser/...`,
 * команды сопоставляются по `id`, плоские сессии передаются полем `sessionId`.
 *
 * Зачем свой, а не puppeteer/playwright: провайдеру нужны ровно пять команд
 * (Target.createTarget/attachToTarget, Page.enable/navigate, Runtime.evaluate,
 * Storage.getCookies), а тяжёлые обёртки тянут браузерные бинарники и свой
 * жизненный цикл. Этот класс намеренно ничего не знает про PlayerOK.
 */
export class CdpClient {
  /** Подключиться к уже запущенному Chrome по его websocket-URL. */
  public static async connect(
    wsUrl: string,
    options: CdpClientOptions = {},
  ): Promise<CdpClient> {
    const connectTimeoutMs =
      options.connectTimeoutMs && options.connectTimeoutMs > 0
        ? options.connectTimeoutMs
        : DEFAULT_CDP_TIMEOUT_MS;
    const socket = await openSocket(wsUrl, connectTimeoutMs);
    return new CdpClient(socket, options);
  }

  private readonly socket: WebSocket;
  private readonly timeoutMs: number;
  private readonly logger?: AntibotLogger;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly listeners = new Map<string, Set<CdpEventListener>>();
  private nextId = 0;
  private disposed = false;
  private closeTask: Promise<void> | null = null;

  private constructor(socket: WebSocket, options: CdpClientOptions) {
    this.socket = socket;
    this.timeoutMs =
      options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_CDP_TIMEOUT_MS;
    if (options.logger) this.logger = options.logger;

    socket.on('message', (raw) => {
      this.handleMessage(raw);
    });
    socket.on('error', (error: Error) => {
      // Ошибка сокета не должна всплывать необработанным событием: все ожидающие
      // команды получают внятный CdpError, а решение о рестарте принимает провайдер.
      this.failPending(
        new CdpError(`CDP-соединение с Chrome сломалось: ${error.message}`),
      );
    });
    socket.on('close', () => {
      this.disposed = true;
      this.failPending(new CdpError('CDP-соединение с Chrome закрыто'));
      this.listeners.clear();
    });
  }

  /** false после `close()` или обрыва соединения. */
  public get isClosed(): boolean {
    return this.disposed || this.socket.readyState === WebSocket.CLOSED;
  }

  /**
   * Выполнить одну CDP-команду и дождаться её результата.
   * Таймаут команды локальный: по его истечении promise отклоняется, а поздний
   * ответ Chrome просто игнорируется (id уже удалён из pending).
   */
  public send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    options: CdpSendOptions = {},
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new CdpError('CDP-клиент закрыт: команды больше не отправляются'));
    }
    if (this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new CdpError('CDP-соединение не открыто: команда не отправлена'));
    }

    const timeoutMs =
      options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : this.timeoutMs;
    const sessionId = options.sessionId ?? null;
    this.nextId += 1;
    const id = this.nextId;
    const message: Record<string, unknown> = { id, method };
    if (Object.keys(params).length > 0) message.params = params;
    if (sessionId) message.sessionId = sessionId;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new CdpTimeoutError(`CDP-команда ${method} не ответила за ${timeoutMs} мс`),
        );
      }, timeoutMs);
      this.pending.set(id, {
        method,
        sessionId,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      try {
        this.socket.send(JSON.stringify(message), (error?: Error) => {
          if (!error) return;
          const pending = this.pending.get(id);
          if (!pending) return;
          this.pending.delete(id);
          clearTimeout(pending.timer);
          pending.reject(
            new CdpError(`Не удалось отправить CDP-команду ${method}: ${error.message}`),
          );
        });
      } catch (error) {
        const pending = this.pending.get(id);
        if (pending) {
          this.pending.delete(id);
          clearTimeout(pending.timer);
        }
        reject(
          new CdpError(
            `Не удалось отправить CDP-команду ${method}: ${errorMessage(error)}`,
          ),
        );
      }
    });
  }

  /**
   * Подписка на CDP-событие (например, `Page.loadEventFired`). Возвращает функцию
   * отписки; исключение в обработчике логируется и не рвёт общий цикл сообщений.
   */
  public on(method: string, listener: CdpEventListener): () => void {
    let listeners = this.listeners.get(method);
    if (!listeners) {
      listeners = new Set<CdpEventListener>();
      this.listeners.set(method, listeners);
    }
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
    };
  }

  /** Корректно закрыть соединение: снять pending, дождаться закрытия сокета. */
  public async close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    this.closeTask = this.dispose();
    return this.closeTask;
  }

  private async dispose(): Promise<void> {
    if (this.disposed && this.socket.readyState === WebSocket.CLOSED) return;
    this.disposed = true;
    this.failPending(new CdpError('CDP-соединение закрыто'));
    this.listeners.clear();

    const socket = this.socket;
    if (socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        try {
          socket.terminate();
        } catch {
          // сокет уже мёртв — закрывать нечего
        }
        finish();
      }, CDP_CLOSE_GRACE_MS);
      socket.once('close', finish);
      try {
        socket.close(1000, 'pkh antibot shutdown');
      } catch {
        try {
          socket.terminate();
        } catch {
          // сокет уже мёртв
        }
        finish();
      }
    });
  }

  private handleMessage(raw: WebSocket.RawData): void {
    let message: CdpReply;
    try {
      message = JSON.parse(raw.toString()) as CdpReply;
    } catch {
      logAntibot(this.logger, 'debug', 'CDP прислал сообщение, которое не является JSON');
      return;
    }

    if (typeof message.id === 'number') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.error) {
        pending.reject(
          new CdpCommandError(
            pending.method,
            `CDP-команда ${pending.method} отклонена Chrome: ` +
              `${message.error.message ?? 'без описания'} (code ${message.error.code ?? 'n/a'})`,
            typeof message.error.code === 'number' ? message.error.code : null,
          ),
        );
        return;
      }
      pending.resolve(message.result);
      return;
    }

    if (typeof message.method === 'string') {
      this.dispatchEvent(message.method, message.params ?? {}, message.sessionId ?? null);
    }
  }

  private dispatchEvent(
    method: string,
    params: Record<string, unknown>,
    sessionId: string | null,
  ): void {
    if (method === 'Target.detachedFromTarget' || method === 'Inspector.detached') {
      const detached = typeof params.sessionId === 'string' ? params.sessionId : sessionId;
      if (detached) {
        this.rejectSession(
          detached,
          new CdpSessionClosedError(
            `CDP-сессия ${detached} закрыта (${describeDetachReason(params)})`,
            detached,
          ),
        );
      }
    }

    const listeners = this.listeners.get(method);
    if (!listeners) return;
    for (const listener of listeners) {
      try {
        listener(params, sessionId);
      } catch (error) {
        logAntibot(
          this.logger,
          'warn',
          `Обработчик CDP-события ${method} упал: ${errorMessage(error)}`,
        );
      }
    }
  }

  private failPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }

  private rejectSession(sessionId: string, error: Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.sessionId !== sessionId) continue;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

/** Открыть websocket к Chrome и дождаться `open` (или внятной ошибки/таймаута). */
function openSocket(wsUrl: string, timeoutMs: number): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket(wsUrl, {
      handshakeTimeout: timeoutMs,
      perMessageDeflate: false,
    });
    let settled = false;
    let timer: NodeJS.Timeout | null = null;

    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      socket.removeListener('open', onOpen);
      socket.removeListener('error', onError);
      socket.removeListener('unexpected-response', onUnexpectedResponse);
    };
    const settle = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (!error) {
        // Ошибки после open обрабатывает уже сам клиент; пустой листенер нужен,
        // чтобы событие 'error' не осталось без подписчика в момент передачи.
        socket.on('error', () => {});
        resolve(socket);
        return;
      }
      try {
        socket.terminate();
      } catch {
        // сокет так и не открылся
      }
      reject(error);
    };
    const onOpen = (): void => settle(null);
    const onError = (error: Error): void =>
      settle(
        new CdpError(`Не удалось подключиться к Chrome по CDP (${wsUrl}): ${error.message}`),
      );
    const onUnexpectedResponse = (
      _request: unknown,
      response: { statusCode?: number },
    ): void =>
      settle(
        new CdpError(
          `Chrome ответил HTTP ${response.statusCode ?? '?'} на CDP-подключение (${wsUrl})`,
        ),
      );

    timer = setTimeout(() => {
      settle(
        new CdpTimeoutError(
          `CDP-соединение не открылось за ${timeoutMs} мс (${wsUrl})`,
        ),
      );
    }, timeoutMs);
    socket.once('open', onOpen);
    socket.once('error', onError);
    socket.once('unexpected-response', onUnexpectedResponse);
  });
}

function describeDetachReason(params: Record<string, unknown>): string {
  const reason = params.reason ?? params.detachReason;
  return typeof reason === 'string' && reason.length > 0 ? reason : 'target detached';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
