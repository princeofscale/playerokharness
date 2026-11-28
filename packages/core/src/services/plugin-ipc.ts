import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Context, Component } from 'cordis';
import { assertNoSymlinks } from './plugin-verifier.js';

export const IPC_PLUGIN_DEFAULT_RPC_TIMEOUT_MS = 3_000;
export const IPC_PLUGIN_DEFAULT_MEMORY_MB = 64;
export const IPC_PLUGIN_RATE_LIMIT_MAX_PER_WINDOW = 120;
export const IPC_PLUGIN_RATE_LIMIT_WINDOW_MS = 2_000;

const SAFE_EVENTS = new Set([
  'bot/init',
  'bot/ready',
  'playerok/new-message',
  'playerok/new-deal',
  'playerok/deal-status-changed',
]);

type IpcRequestToChild =
  | { type: 'init'; id: string; fileUrl: string; config: unknown; rpcTimeoutMs: number }
  | { type: 'event'; event: string; payload: unknown }
  | { type: 'rpc:cmd'; reqId: string; trigger: string; cmdCtx: Record<string, unknown> }
  | { type: 'rpc:widget'; reqId: string; widgetId: string }
  | { type: 'rpc:tg'; reqId: string; actionId: string }
  | { type: 'shutdown' };

type IpcMessageFromChild =
  | { type: 'ready'; ok: boolean; error?: string }
  | { type: 'log'; level: 'debug' | 'info' | 'warn' | 'error'; scope: string; message: string }
  | { type: 'subscribe'; event: string }
  | { type: 'ext:register-cmd'; trigger: string; description?: string }
  | { type: 'ext:register-widget'; id: string; title: string; order?: number }
  | { type: 'ext:register-tg'; id: string; label: string; description?: string }
  | { type: 'replyChat'; reqId: string; chatId: string; text: string }
  | { type: 'rpc:res'; reqId: string; ok: boolean; result?: unknown; error?: string };

const WORKER_BOOTSTRAP_SCRIPT = `
import process from 'node:process';

const cmdHandlers = new Map();
const widgetRenderers = new Map();
const tgActions = new Map();
const eventHandlers = new Map();
const disposers = [];
const pendingReplies = new Map();
let pluginId = 'unknown';
let seq = 0;

function safeSend(msg) {
  if (typeof process.send === 'function' && process.connected) {
    process.send(msg);
  }
}

function callReplyChat(chatId, text, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const reqId = 'host_' + (++seq);
    const timer = setTimeout(() => {
      pendingReplies.delete(reqId);
      reject(new Error('replyChat RPC timeout'));
    }, timeoutMs);
    pendingReplies.set(reqId, {
      resolve: (v) => { clearTimeout(timer); resolve(v); },
      reject: (e) => { clearTimeout(timer); reject(e); },
    });
    safeSend({ type: 'replyChat', reqId, chatId, text });
  });
}

function createWorkerCtx(cfg) {
  const logger = (scope = pluginId) => ({
    debug: (m) => safeSend({ type: 'log', level: 'debug', scope: String(scope), message: String(m) }),
    info: (m) => safeSend({ type: 'log', level: 'info', scope: String(scope), message: String(m) }),
    warn: (m) => safeSend({ type: 'log', level: 'warn', scope: String(scope), message: String(m) }),
    error: (m) => safeSend({ type: 'log', level: 'error', scope: String(scope), message: String(m) }),
  });

  const ctx = {
    config: cfg,
    logger,
    on(event, fn) {
      if (typeof fn !== 'function') return () => false;
      const key = String(event);
      if (!eventHandlers.has(key)) {
        eventHandlers.set(key, new Set());
        safeSend({ type: 'subscribe', event: key });
      }
      eventHandlers.get(key).add(fn);
      return () => eventHandlers.get(key)?.delete(fn) ?? false;
    },
    effect(fn) {
      if (typeof fn === 'function') {
        const res = fn();
        if (typeof res === 'function') disposers.push(res);
      }
      return async () => {};
    },
    get() {
      return undefined;
    },
    extensions: {
      registerChatCommand(_ownerCtx, def) {
        const key = String(def.trigger || '').trim().toLowerCase();
        cmdHandlers.set(key, def.handler);
        safeSend({ type: 'ext:register-cmd', trigger: key, description: def.description });
        return async () => { cmdHandlers.delete(key); };
      },
      registerWebWidget(_ownerCtx, def) {
        widgetRenderers.set(String(def.id), def.render);
        safeSend({ type: 'ext:register-widget', id: String(def.id), title: String(def.title || def.id), order: def.order });
        return async () => { widgetRenderers.delete(String(def.id)); };
      },
      registerTelegramAction(_ownerCtx, def) {
        tgActions.set(String(def.id), def.execute);
        safeSend({ type: 'ext:register-tg', id: String(def.id), label: String(def.label || def.id), description: def.description });
        return async () => { tgActions.delete(String(def.id)); };
      },
    },
    storage: Object.freeze({
      getConfig: () => structuredClone(cfg),
    }),
  };
  return ctx;
}

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;
  try {
    if (msg.type === 'init') {
      pluginId = msg.id;
      const mod = await import(msg.fileUrl);
      const workerCtx = createWorkerCtx(msg.config || {});
      const comp = mod.default ?? mod.apply;
      if (typeof comp === 'function') {
        if (/^class\\b/.test(Function.prototype.toString.call(comp))) {
          new comp(workerCtx, msg.config);
        } else {
          await comp(workerCtx, msg.config);
        }
      } else if (comp && typeof comp.apply === 'function') {
        await comp.apply(workerCtx, msg.config);
      } else {
        throw new Error('Plugin missing default export or apply(ctx)');
      }
      safeSend({ type: 'ready', ok: true });
      return;
    }

    if (msg.type === 'event') {
      const fns = eventHandlers.get(msg.event);
      if (fns) {
        for (const fn of [...fns]) {
          await fn(msg.payload);
        }
      }
      return;
    }

    if (msg.type === 'rpc:res') {
      const pending = pendingReplies.get(msg.reqId);
      if (pending) {
        pendingReplies.delete(msg.reqId);
        if (msg.ok) pending.resolve(msg.result);
        else pending.reject(new Error(msg.error || 'Host RPC error'));
      }
      return;
    }

    if (msg.type === 'rpc:cmd') {
      const handler = cmdHandlers.get(String(msg.trigger || '').toLowerCase());
      if (!handler) {
        safeSend({ type: 'rpc:res', reqId: msg.reqId, ok: false, error: 'Command not found' });
        return;
      }
      const chatId = msg.cmdCtx?.event?.chatId;
      await handler({
        ...msg.cmdCtx,
        reply: (text) => callReplyChat(String(chatId || ''), String(text || '')),
      });
      safeSend({ type: 'rpc:res', reqId: msg.reqId, ok: true });
      return;
    }

    if (msg.type === 'rpc:widget') {
      const render = widgetRenderers.get(String(msg.widgetId));
      if (!render) {
        safeSend({ type: 'rpc:res', reqId: msg.reqId, ok: false, error: 'Widget not found' });
        return;
      }
      const result = await render();
      safeSend({ type: 'rpc:res', reqId: msg.reqId, ok: true, result });
      return;
    }

    if (msg.type === 'rpc:tg') {
      const execute = tgActions.get(String(msg.actionId));
      if (!execute) {
        safeSend({ type: 'rpc:res', reqId: msg.reqId, ok: false, error: 'Action not found' });
        return;
      }
      const result = await execute();
      safeSend({ type: 'rpc:res', reqId: msg.reqId, ok: true, result: String(result ?? '') });
      return;
    }

    if (msg.type === 'shutdown') {
      for (const dispose of disposers.splice(0)) {
        try { await dispose(); } catch {}
      }
      process.exit(0);
    }
  } catch (err) {
    if (msg.type === 'init') {
      safeSend({ type: 'ready', ok: false, error: err instanceof Error ? err.message : String(err) });
      process.exit(1);
    } else if (msg.reqId) {
      safeSend({ type: 'rpc:res', reqId: msg.reqId, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
});
`;

export interface PluginIpcOptions {
  rpcTimeoutMs?: number;
  maxMemoryMb?: number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  onUnexpectedExit?: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void;
}

export class PluginIpcHost {
  private child: ChildProcess | null = null;
  private reqSeq = 0;
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly subscribedEvents = new Set<string>();
  private msgWindowStart = Date.now();
  private msgCountInWindow = 0;
  private disposed = false;
  private stderrBuf = '';

  constructor(
    private readonly ownerCtx: Context,
    private readonly pluginId: string,
    private readonly entryFile: string,
    private readonly pluginConfig: unknown,
    private readonly options: PluginIpcOptions = {},
  ) {}

  public async start(): Promise<void> {
    const resolvedFile = path.resolve(this.entryFile);
    const resolvedDir = path.dirname(resolvedFile);
    assertNoSymlinks(resolvedFile);
    assertNoSymlinks(resolvedDir);
    const realFile = fs.realpathSync(resolvedFile);
    const realDir = fs.realpathSync(resolvedDir);

    const log = this.ownerCtx.logger(`plugin-ipc:${this.pluginId}`);
    const memoryMb = this.options.maxMemoryMb ?? IPC_PLUGIN_DEFAULT_MEMORY_MB;
    const rpcTimeoutMs = this.options.rpcTimeoutMs ?? IPC_PLUGIN_DEFAULT_RPC_TIMEOUT_MS;
    const nodeArgs: string[] = [`--max-old-space-size=${memoryMb}`];
    const hasPermFlag =
      typeof process.allowedNodeEnvironmentFlags?.has === 'function' &&
      process.allowedNodeEnvironmentFlags.has('--permission');
    if (hasPermFlag) {
      nodeArgs.push('--permission', `--allow-fs-read=${realDir}/`);
    }
    nodeArgs.push('--input-type=module', '-e', WORKER_BOOTSTRAP_SCRIPT);

    const child = spawn(process.execPath, nodeArgs, {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { NODE_ENV: 'production' },
    });
    this.child = child;

    child.stdout?.on('data', (chunk: Buffer) => {
      const line = chunk.toString('utf8').trim();
      if (line) log.debug(line.slice(0, 500));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      this.stderrBuf = (this.stderrBuf + text).slice(-2_000);
      const line = text.trim();
      if (line) log.warn(line.slice(0, 500));
    });

    const readyPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Таймаут запуска IPC-плагина «${this.pluginId}»`));
      }, rpcTimeoutMs * 2);

      const onMessage = (raw: unknown) => {
        if (!this.checkRateLimit()) {
          log.warn(`IPC rate-limit exceeded for plugin ${this.pluginId}; terminating worker`);
          void this.stop();
          return;
        }
        const msg = raw as IpcMessageFromChild;
        if (!msg || typeof msg !== 'object') return;

        if (msg.type === 'ready') {
          clearTimeout(timer);
          if (msg.ok) resolve();
          else reject(new Error(msg.error || `IPC plugin ${this.pluginId} failed to initialize`));
          return;
        }
        this.handleWorkerMessage(msg, log);
      };

      child.on('message', onMessage);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        for (const [reqId, waiter] of this.pending.entries()) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`IPC plugin ${this.pluginId} exited (${code ?? signal ?? 'unknown'})`));
          this.pending.delete(reqId);
        }
        if (!this.disposed) {
          const reason = `IPC-процесс плагина «${this.pluginId}» завершился (code=${code}, signal=${signal ?? 'none'})`;
          log.error(reason);
          this.options.onUnexpectedExit?.(code, signal, this.stderrBuf);
          reject(new Error(reason));
        }
      });
    });

    child.send({
      type: 'init',
      id: this.pluginId,
      fileUrl: pathToFileURL(realFile).href,
      config: this.pluginConfig,
      rpcTimeoutMs,
    } satisfies IpcRequestToChild);

    await readyPromise;

    this.ownerCtx.effect(() => {
      return async () => {
        await this.stop();
      };
    }, `ipc:${this.pluginId}`);
  }

  public async stop(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const child = this.child;
    this.child = null;
    if (!child || child.killed || child.exitCode !== null) return;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };

      child.once('exit', finish);
      try {
        if (child.connected) {
          child.send({ type: 'shutdown' } satisfies IpcRequestToChild);
        }
      } catch {
        // ignore broken pipe
      }

      const termTimer = setTimeout(() => {
        if (done) return;
        try {
          child.kill('SIGTERM');
        } catch {
          finish();
          return;
        }
        const killTimer = setTimeout(() => {
          if (done) return;
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish();
        }, 500);
        killTimer.unref();
      }, 1_500);
      termTimer.unref();
    });
  }

  private checkRateLimit(): boolean {
    const now = Date.now();
    const win = this.options.rateLimitWindowMs ?? IPC_PLUGIN_RATE_LIMIT_WINDOW_MS;
    const max = this.options.rateLimitMax ?? IPC_PLUGIN_RATE_LIMIT_MAX_PER_WINDOW;
    if (now - this.msgWindowStart >= win) {
      this.msgWindowStart = now;
      this.msgCountInWindow = 0;
    }
    this.msgCountInWindow += 1;
    return this.msgCountInWindow <= max;
  }

  private handleWorkerMessage(
    msg: IpcMessageFromChild,
    log: ReturnType<Context['logger']>,
  ): void {
    const ext = this.ownerCtx.get('extensions', false);

    if (msg.type === 'log') {
      const fn = log[msg.level] ?? log.info;
      fn.call(log, `[${msg.scope}] ${msg.message.slice(0, 1_000)}`);
      return;
    }

    if (msg.type === 'subscribe') {
      if (!SAFE_EVENTS.has(msg.event) || this.subscribedEvents.has(msg.event)) return;
      this.subscribedEvents.add(msg.event);
      const onEvent = this.ownerCtx.on.bind(this.ownerCtx) as (
        event: string,
        listener: (payload?: unknown) => void,
      ) => () => boolean;
      onEvent(msg.event, (payload?: unknown) => {
        if (this.disposed || !this.child?.connected) return;
        try {
          this.child.send({
            type: 'event',
            event: msg.event,
            payload: JSON.parse(JSON.stringify(payload ?? null)),
          } satisfies IpcRequestToChild);
        } catch {
          // ignore non-serializable or closed pipe
        }
      });
      return;
    }

    if (msg.type === 'ext:register-cmd' && ext) {
      ext.registerChatCommand(this.ownerCtx, {
        pluginId: this.pluginId,
        trigger: msg.trigger,
        description: msg.description,
        handler: async (cmdCtx) => {
          await this.callChild('rpc:cmd', {
            trigger: msg.trigger,
            cmdCtx: {
              args: cmdCtx.args,
              rawText: cmdCtx.rawText,
              event: cmdCtx.event,
            },
          });
        },
      });
      return;
    }

    if (msg.type === 'ext:register-widget' && ext) {
      ext.registerWebWidget(this.ownerCtx, {
        pluginId: this.pluginId,
        id: msg.id,
        title: msg.title,
        order: msg.order,
        render: async () => {
          const result = await this.callChild('rpc:widget', { widgetId: msg.id });
          if (result && typeof result === 'object' && 'summary' in result) {
            return result as { summary: string; metrics?: Record<string, string | number> };
          }
          return { summary: String(result ?? '') };
        },
      });
      return;
    }

    if (msg.type === 'ext:register-tg' && ext) {
      ext.registerTelegramAction(this.ownerCtx, {
        pluginId: this.pluginId,
        id: msg.id,
        label: msg.label,
        description: msg.description,
        execute: async () => {
          const result = await this.callChild('rpc:tg', { actionId: msg.id });
          return String(result ?? 'OK');
        },
      });
      return;
    }

    if (msg.type === 'replyChat') {
      void this.handleReplyChat(msg.reqId, msg.chatId, msg.text);
      return;
    }

    if (msg.type === 'rpc:res') {
      const waiter = this.pending.get(msg.reqId);
      if (!waiter) return;
      this.pending.delete(msg.reqId);
      clearTimeout(waiter.timer);
      if (msg.ok) waiter.resolve(msg.result);
      else waiter.reject(new Error(msg.error || 'Plugin RPC failed'));
    }
  }

  private async handleReplyChat(reqId: string, chatId: string, text: string): Promise<void> {
    try {
      const playerok = this.ownerCtx.get('playerok' as keyof Context & string, false) as
        | { sendMessage?: (chatId: string, text: string, watermark?: boolean) => Promise<unknown> }
        | undefined;
      if (!playerok?.sendMessage) {
        throw new Error('PlayerOK adapter unavailable');
      }
      await playerok.sendMessage(chatId, text);
      if (this.child?.connected) {
        this.child.send({ type: 'rpc:res', reqId, ok: true });
      }
    } catch (err) {
      if (this.child?.connected) {
        this.child.send({
          type: 'rpc:res',
          reqId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private callChild(
    type: 'rpc:cmd' | 'rpc:widget' | 'rpc:tg',
    payload: Record<string, unknown>,
  ): Promise<unknown> {
    if (this.disposed || !this.child?.connected) {
      return Promise.reject(new Error(`IPC plugin ${this.pluginId} is not connected`));
    }
    const rpcTimeoutMs = this.options.rpcTimeoutMs ?? IPC_PLUGIN_DEFAULT_RPC_TIMEOUT_MS;
    const reqId = `host_${++this.reqSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`IPC plugin ${this.pluginId} RPC timeout (${rpcTimeoutMs}ms)`));
      }, rpcTimeoutMs);
      this.pending.set(reqId, { resolve, reject, timer });
      try {
        this.child!.send({ type, reqId, ...payload } as IpcRequestToChild);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
}

export function createIpcPluginComponent(
  id: string,
  entryFile: string,
  options: PluginIpcOptions = {},
): Component {
  const applyIpc = (childCtx: Context, cfg: unknown): Promise<void> => {
    const host = new PluginIpcHost(childCtx, id, entryFile, cfg, options);
    return host.start();
  };
  Object.defineProperty(applyIpc, 'name', { value: `ipc:${id}` });
  return applyIpc as unknown as Component;
}
