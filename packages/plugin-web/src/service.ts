import crypto from 'node:crypto';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Logger } from 'cordis';
import { type Context, Service, VERSION } from '@pkh/core';
import { WebAdminController } from './admin-controller.js';
import { renderAdminPanel } from './admin-render.js';
import { renderChatsPage } from './chats-render.js';
import {
  ACCESS_TOKEN_TTL_MS,
  isLoopbackHost,
  MAX_ACCESS_TOKENS,
  TOKEN_COOKIE_NAME,
  WebAuthManager,
} from './auth.js';
import { DashboardDataCollector, EVENT_LOOP_LAG_RESOLUTION_MS } from './collectors.js';
import { PROMETHEUS_CONTENT_TYPE, renderPrometheusMetrics } from './metrics.js';
import {
  renderAnalytics,
  renderAudit,
  renderDeals,
  renderExtensionPage,
  renderLogs,
  renderNotFound,
  renderOverview,
  renderQueue,
  renderUnauthorized,
} from './render.js';
import {
  type BufferedEventFrame,
  MAX_EVENT_BUFFER,
  SSE_HEARTBEAT_MS,
  SseEventHub,
} from './sse-hub.js';
import { WEB_THEME_INIT } from './ui-theme.js';

export {
  ACCESS_TOKEN_TTL_MS,
  type BufferedEventFrame,
  EVENT_LOOP_LAG_RESOLUTION_MS,
  MAX_ACCESS_TOKENS,
  MAX_EVENT_BUFFER,
  SSE_HEARTBEAT_MS,
  TOKEN_COOKIE_NAME,
};

export interface WebDashboardConfig {
  /** When false the service stays mounted (and injectable) but never opens a socket. */
  enabled?: boolean;
  /** Listen address. A non-loopback address is only allowed together with a token. */
  host?: string;
  /** TCP port; 0 asks the OS for a free port (used by tests). */
  port?: number;
  /** Shared access token; defaults to the PKH_WEB_TOKEN environment variable. */
  token?: string;
  /** SSE keep-alive interval in milliseconds; defaults to {@link SSE_HEARTBEAT_MS}. */
  heartbeatMs?: number;
  /** Force the `Secure` attribute on auth cookies (`pkh_web_token`). */
  secureCookie?: boolean;
}

export const DEFAULT_WEB_HOST = '127.0.0.1';
export const DEFAULT_WEB_PORT = 8787;

export class WebDashboardSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebDashboardSecurityError';
  }
}

function resolveToken(configToken?: string): string {
  if (configToken !== undefined) return configToken.trim();
  return (process.env.PKH_WEB_TOKEN ?? '').trim();
}

function resolveSecureCookie(configValue?: boolean): boolean {
  if (configValue !== undefined) return Boolean(configValue);
  const env = (process.env.PKH_WEB_SECURE_COOKIE ?? '').trim().toLowerCase();
  return env === '1' || env === 'true' || env === 'yes' || env === 'on';
}

function parsePeriodDays(raw: string | null): number {
  const clean = (raw ?? '').trim().toLowerCase();
  if (clean === '7' || clean === '7d') return 7;
  if (clean === '30' || clean === '30d') return 30;
  if (clean === '90' || clean === '90d') return 90;
  return 14;
}

function parseDealsQuery(url: URL): { page: number; pageSize?: number; q: string; status: string } {
  const pageRaw = Number(url.searchParams.get('page') ?? '1');
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? Math.trunc(pageRaw) : 1;
  const sizeRaw = url.searchParams.get('pageSize');
  const sizeNum = sizeRaw !== null ? Number(sizeRaw) : Number.NaN;
  const pageSize = Number.isFinite(sizeNum) && sizeNum >= 5 ? Math.trunc(sizeNum) : undefined;
  const q = url.searchParams.get('q') ?? '';
  const status = url.searchParams.get('status') ?? '';
  return { page, pageSize, q, status };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseRequestUrl(req: IncomingMessage, host: string, port: number): URL {
  const hostHeader = req.headers.host;
  const base =
    hostHeader && hostHeader.length > 0 ? `http://${hostHeader}` : `http://${host}:${port}`;
  try {
    return new URL(req.url ?? '/', base);
  } catch {
    return new URL('/', `http://${host}:${port}`);
  }
}

const THEME_SCRIPT_SOURCE = `'sha256-${crypto.createHash('sha256').update(WEB_THEME_INIT).digest('base64')}'`;

function applySecurityHeaders(res: ServerResponse, scriptNonce?: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Security-Policy',
    scriptNonce
      ? `default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; script-src ${THEME_SCRIPT_SOURCE} 'nonce-${scriptNonce}'; connect-src 'self'; require-trusted-types-for 'script'; trusted-types 'none'`
      : `default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; script-src ${THEME_SCRIPT_SOURCE}; connect-src 'self'`,
  );
}

/**
 * Read-only observability dashboard: a dependency-free `node:http` server composed
 * from {@link WebAuthManager}, {@link SseEventHub}, and {@link DashboardDataCollector}.
 */
export class WebDashboardService extends Service {
  static provide = 'webDashboard';
  static inject = ['storage', 'playerok', 'plugins'];

  public readonly enabled: boolean;
  public readonly host: string;
  public readonly configuredPort: number;
  public readonly startedAt: number = Date.now();
  public readonly heartbeatMs: number;
  public readonly ready: Promise<void>;
  public startupError: Error | null = null;

  private readonly log: Logger;
  private readonly auth: WebAuthManager;
  private readonly sse: SseEventHub;
  private readonly collector: DashboardDataCollector;
  private readonly admin: WebAdminController;
  private boundPort: number | null = null;
  private resolveReady!: () => void;
  private readonly sockets = new Set<Socket>();

  constructor(ctx: Context, config: WebDashboardConfig = {}) {
    super(ctx, 'webDashboard');
    this.log = ctx.logger('webDashboard');
    this.ready = new Promise<void>((resolve) => {
      this.resolveReady = resolve;
    });
    this.enabled = config.enabled !== false;
    this.host = config.host ?? DEFAULT_WEB_HOST;
    this.configuredPort = config.port ?? DEFAULT_WEB_PORT;

    const token = resolveToken(config.token);
    const configuredHeartbeat = config.heartbeatMs;
    this.heartbeatMs =
      typeof configuredHeartbeat === 'number' &&
      Number.isFinite(configuredHeartbeat) &&
      configuredHeartbeat > 0
        ? Math.floor(configuredHeartbeat)
        : SSE_HEARTBEAT_MS;

    if (
      !Number.isInteger(this.configuredPort) ||
      this.configuredPort < 0 ||
      this.configuredPort > 65535
    ) {
      throw new RangeError(`Некорректный порт веб-панели: ${String(config.port)}`);
    }

    if (!isLoopbackHost(this.host) && token.length === 0) {
      throw new WebDashboardSecurityError(
        `Веб-панель не может слушать ${this.host} без токена: укажите token в конфиге или задайте PKH_WEB_TOKEN`,
      );
    }

    this.auth = new WebAuthManager(token, resolveSecureCookie(config.secureCookie));
    this.sse = new SseEventHub(this.heartbeatMs, this.log);
    this.collector = new DashboardDataCollector(ctx, this.log, this.startedAt);
    this.admin = new WebAdminController(ctx, this.log);

    ctx.effect(() => this.startHttpServer(), 'webDashboard:http');
    ctx.effect(() => this.subscribeEvents(), 'webDashboard:events');
    ctx.effect(() => this.collector.startEventLoopLagSampler(), 'webDashboard:lag');
  }

  public get address(): { host: string; port: number } | null {
    return this.boundPort === null ? null : { host: this.host, port: this.boundPort };
  }

  public get url(): string | null {
    return this.boundPort === null ? null : `http://${this.host}:${this.boundPort}`;
  }

  public get openStreams(): number {
    return this.sse.openStreams;
  }

  public get heartbeatTimers(): number {
    return this.sse.heartbeatTimers;
  }

  public get lastEventId(): number {
    return this.sse.lastEventId;
  }

  public get bufferedEvents(): readonly BufferedEventFrame[] {
    return this.sse.bufferedEvents;
  }

  public get accessTokenCount(): number {
    return this.auth.accessTokenCount;
  }

  public get csrfToken(): string {
    return this.admin.csrfToken;
  }

  public mintAccessToken(ttlMs: number = ACCESS_TOKEN_TTL_MS): string | null {
    if (!this.enabled) return null;
    return this.auth.mintAccessToken(ttlMs);
  }

  private async startHttpServer(): Promise<() => Promise<void>> {
    if (!this.enabled) {
      this.log.info('Веб-панель отключена в конфиге');
      this.resolveReady();
      return async () => {};
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });

    server.on('clientError', (error, socket) => {
      this.log.debug(`Ошибка HTTP-клиента: ${describeError(error)}`);
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.configuredPort, this.host);
      });
    } catch (error) {
      const message = describeError(error);
      this.log.error(
        `Не удалось запустить веб-панель на ${this.host}:${this.configuredPort}: ${message}`,
      );
      this.startupError = new Error(
        `Веб-панель не смогла занять ${this.host}:${this.configuredPort}: ${message}`,
        { cause: error },
      );
      this.resolveReady();
      throw this.startupError;
    }

    const address = server.address();
    if (address !== null && typeof address === 'object') {
      this.boundPort = (address as AddressInfo).port;
    }
    this.log.info(
      `Веб-панель слушает ${this.url} ${this.auth.token.length > 0 ? '(доступ по токену)' : '(без токена, только loopback)'}`,
    );
    this.resolveReady();

    return async () => this.stopHttpServer(server);
  }

  private async stopHttpServer(server: Server): Promise<void> {
    this.boundPort = null;
    this.auth.clearMintedTokens();
    this.sse.closeAll();
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    if (!server.listening) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private subscribeEvents(): () => void {
    const disposers: Array<() => boolean> = [
      this.ctx.on('playerok/new-deal', (event) => {
        this.sse.broadcast('playerok/new-deal', event);
      }),
      this.ctx.on('playerok/new-message', (event) => {
        this.sse.broadcast('playerok/new-message', {
          chatId: event.chat.id,
          username: event.message.user?.username ?? null,
          text: event.message.text ?? '',
        });
      }),
      this.ctx.on('playerok/deal-has-problem', (event) => {
        this.sse.broadcast('playerok/deal-has-problem', {
          chatId: event.chat.id,
          dealId: event.deal.id,
        });
      }),
      this.ctx.on('playerok/deal-status-changed', (event) => {
        this.sse.broadcast('playerok/deal-status-changed', {
          chatId: event.chat.id,
          dealId: event.deal.id,
          status: event.deal.status,
        });
      }),
      this.ctx.on('notify/log', (payload) => {
        this.sse.broadcast('notify/log', payload);
      }),
      this.onBus('retry/enqueued', (payload) => {
        this.sse.broadcast('retry/enqueued', payload);
      }),
      this.onBus('retry/dead-letter', (payload) => {
        this.sse.broadcast('retry/dead-letter', payload);
      }),
    ];

    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // shared bus may already be gone during shutdown
        }
      }
      this.sse.closeAll();
    };
  }

  private onBus(event: string, listener: (payload: unknown) => void): () => boolean {
    const register = this.ctx.on.bind(this.ctx) as unknown as (
      name: string,
      handler: (payload: unknown) => void,
    ) => () => boolean;
    return register(event, listener);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = parseRequestUrl(req, this.host, this.boundPort ?? this.configuredPort);
      const isInteractivePage =
        req.method === 'GET' &&
        (url.pathname === '/' ||
          url.pathname === '/chats' ||
          url.pathname === '/logs' ||
          url.pathname === '/deals' ||
          url.pathname === '/analytics' ||
          url.pathname === '/admin' ||
          url.pathname === '/queue');
      const scriptNonce = isInteractivePage ? crypto.randomBytes(16).toString('base64') : undefined;
      applySecurityHeaders(res, scriptNonce);

      const isAdminPost = req.method === 'POST' && url.pathname.startsWith('/api/admin/');
      if (req.method !== 'GET' && !isAdminPost) {
        this.sendText(res, 405, 'Метод не поддерживается: используйте GET или POST /api/admin/*');
        return;
      }

      if (url.pathname === '/healthz') {
        this.sendJson(res, 200, {
          ok: true,
          uptime: Math.round((Date.now() - this.startedAt) / 1000),
          version: VERSION,
        });
        return;
      }

      const authResult = this.auth.evaluateRequest(req, url);
      if (!authResult.authorized) {
        if (isAdminPost) {
          this.sendJson(res, 401, { ok: false, error: 'Требуется токен доступа' });
        } else {
          this.sendHtml(res, 401, renderUnauthorized());
        }
        return;
      }
      if (authResult.setCookie) {
        res.setHeader('Set-Cookie', authResult.setCookie);
      }

      if (isAdminPost) {
        const result = await this.admin.handlePost(req, url.pathname);
        this.sendJson(res, result.status, result.body);
        return;
      }

      await this.route(req, res, url, scriptNonce);
    } catch (error) {
      this.log.error(
        `Ошибка обработки запроса ${req.method ?? 'GET'} ${req.url ?? '/'}: ${describeError(error)}`,
      );
      if (!res.headersSent) {
        this.sendText(res, 500, 'Внутренняя ошибка веб-панели');
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  private async route(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    scriptNonce?: string,
  ): Promise<void> {
    const port = this.boundPort ?? this.configuredPort;
    const navItems = this.collector.listNavItems();
    switch (url.pathname) {
      case '/':
        this.sendHtml(
          res,
          200,
          renderOverview(await this.collector.buildOverview(this.host, port), {
            nonce: scriptNonce,
            sseEpoch: this.sse.epoch,
            navItems,
          }),
        );
        return;
      case '/admin':
        this.sendHtml(res, 200, renderAdminPanel(this.admin.collectState(), scriptNonce ?? ''));
        return;
      case '/chats': {
        const cfg = this.ctx.storage.getConfig();
        this.sendHtml(
          res,
          200,
          renderChatsPage({
            csrfToken: this.admin.csrfToken,
            nonce: scriptNonce ?? '',
            sseEpoch: this.sse.epoch,
            navItems,
            unreadCount: this.admin.collectState().unreadChatsCount,
            initialFilter: url.searchParams.get('filter') ?? 'all',
            initialChatId: url.searchParams.get('chatId') ?? '',
            watermarkEnabled: cfg.playerok.watermark.enabled,
            keepUnread: cfg.playerok.keep_unread,
          }),
        );
        return;
      }
      case '/api/admin/state':
        this.sendJson(res, 200, { ok: true, state: this.admin.collectState() });
        return;
      case '/api/admin/chats': {
        const result = await this.admin.collectChats(url);
        this.sendJson(res, result.ok ? 200 : 502, result);
        return;
      }
      case '/api/admin/chats/messages': {
        const result = await this.admin.collectChatMessages(url);
        this.sendJson(res, result.ok ? 200 : 400, result);
        return;
      }
      case '/analytics': {
        const periodDays = parsePeriodDays(url.searchParams.get('period'));
        this.sendHtml(
          res,
          200,
          renderAnalytics(this.collector.collectAnalytics(periodDays), {
            nonce: scriptNonce,
            sseEpoch: this.sse.epoch,
            navItems,
          }),
        );
        return;
      }
      case '/deals':
        this.sendHtml(
          res,
          200,
          renderDeals(this.collector.collectDeals(parseDealsQuery(url)), { navItems }),
        );
        return;
      case '/queue':
        this.sendHtml(
          res,
          200,
          renderQueue(this.collector.collectQueue(), {
            csrfToken: this.admin.csrfToken,
            nonce: scriptNonce ?? '',
            sseEpoch: this.sse.epoch,
            navItems,
          }),
        );
        return;
      case '/logs': {
        const order = url.searchParams.get('order') === 'asc' ? 'asc' : 'desc';
        const q = url.searchParams.get('q') ?? '';
        const level = url.searchParams.get('level') ?? '';
        const module = url.searchParams.get('module') ?? '';
        this.sendHtml(
          res,
          200,
          renderLogs(this.collector.readLogLines(order, { q, level, module }), order, {
            nonce: scriptNonce,
            sseEpoch: this.sse.epoch,
            q,
            level,
            module,
            navItems,
          }),
        );
        return;
      }
      case '/metrics':
        this.send(
          res,
          200,
          PROMETHEUS_CONTENT_TYPE,
          renderPrometheusMetrics(
            this.collector.collectMetrics(this.sse.openStreams, this.auth.accessTokenCount),
          ),
        );
        return;
      case '/audit':
        this.sendHtml(
          res,
          200,
          renderAudit(this.collector.collectAudit(url), { navItems }),
        );
        return;
      case '/api/audit':
        this.sendJson(res, 200, this.collector.collectAudit(url));
        return;
      case '/api/status':
        this.sendJson(res, 200, { ok: true, ...(await this.collector.buildOverview(this.host, port)) });
        return;
      case '/api/analytics':
        this.sendJson(res, 200, this.collector.collectAnalytics(parsePeriodDays(url.searchParams.get('period'))));
        return;
      case '/api/deals':
        this.sendJson(res, 200, this.collector.collectDeals(parseDealsQuery(url)));
        return;
      case '/api/queue':
        this.sendJson(res, 200, this.collector.collectQueue());
        return;
      case '/api/widgets':
        this.sendJson(res, 200, { widgets: await this.collector.collectWidgets() });
        return;
      case '/events':
        this.sse.attachClient(req, res, url);
        return;
      default: {
        if (url.pathname.startsWith('/ext/')) {
          const parts = url.pathname.slice(5).split('/');
          if (parts.length === 2 && parts[0] && parts[1]) {
            try {
              const pluginId = decodeURIComponent(parts[0]);
              const id = decodeURIComponent(parts[1]);
              const page = await this.collector.resolveExtensionPage(pluginId, id);
              if (page) {
                this.sendHtml(
                  res,
                  200,
                  renderExtensionPage(page, url.pathname, {
                    nonce: scriptNonce,
                    sseEpoch: this.sse.epoch,
                    navItems,
                  }),
                );
                return;
              }
            } catch {
              // invalid percent encoding -> fall through to 404
            }
          }
        }
        this.sendHtml(res, 404, renderNotFound({ navItems }));
      }
    }
  }

  private sendHtml(res: ServerResponse, status: number, body: string): void {
    this.send(res, status, 'text/html; charset=utf-8', body);
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    this.send(res, status, 'application/json; charset=utf-8', `${JSON.stringify(payload)}\n`);
  }

  private sendText(res: ServerResponse, status: number, body: string): void {
    this.send(res, status, 'text/plain; charset=utf-8', `${body}\n`);
  }

  private send(res: ServerResponse, status: number, contentType: string, body: string): void {
    if (res.headersSent) {
      if (!res.writableEnded) res.end();
      return;
    }
    res.writeHead(status, {
      'Content-Type': contentType,
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }
}

declare module 'cordis' {
  interface Context {
    webDashboard: WebDashboardService;
  }
}
