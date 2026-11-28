import crypto from 'node:crypto';
import WebSocket from 'ws';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { DEFAULT_PLAYEROK_USER_AGENT } from './http-client.js';
import type { OutboundMetricsTracker } from './metrics-tracker.js';
import { GQL_QUERIES } from './queries.js';
import type { TokenBucket } from './rate-limit.js';

export interface GraphQLWsFrame {
  id?: string;
  type: string;
  payload?: { data?: unknown };
}

export type WsConnectionState = 'down' | 'polling_fallback' | 'ws_ok';

export interface GraphQLWsClientOptions {
  wsUrl: string;
  baseUrl: string;
  cookieHeader: string | (() => string);
  proxyUrl: string | null;
  pingIntervalMs: number;
  limiter: TokenBucket;
  metrics: OutboundMetricsTracker;
  getAccountId: () => string | null;
  getKnownChatIds: () => Iterable<string>;
  onNextData: (frameId: string | undefined, rawData: unknown) => Promise<void>;
  onReconnectCatchUp: (lostAt: number) => Promise<boolean>;
}

/**
 * Manages the `graphql-transport-ws` connection, keepalive pings, per-chat
 * `chatMessageCreated` subscriptions, and exponential backoff reconnection.
 */
export class GraphQLWsClient {
  private readonly wsUrl: string;
  private readonly baseUrl: string;
  private readonly getCookieHeader: () => string;
  private readonly wsAgent?: HttpsProxyAgent<string>;
  private readonly pingIntervalMs: number;
  private readonly limiter: TokenBucket;
  private readonly metrics: OutboundMetricsTracker;
  private readonly callbacks: Pick<
    GraphQLWsClientOptions,
    'getAccountId' | 'getKnownChatIds' | 'onNextData' | 'onReconnectCatchUp'
  >;

  private ws: WebSocket | null = null;
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private lastRecvAt = 0;
  private lostAt: number | null = null;
  private connectionState: WsConnectionState = 'down';
  private readonly chatSubIds = new Map<string, string>();
  private readonly subscribedChatIds = new Set<string>();

  constructor(options: GraphQLWsClientOptions) {
    this.wsUrl = options.wsUrl;
    this.baseUrl = options.baseUrl;
    this.getCookieHeader =
      typeof options.cookieHeader === 'function'
        ? options.cookieHeader
        : () => options.cookieHeader as string;
    this.pingIntervalMs = options.pingIntervalMs;
    this.limiter = options.limiter;
    this.metrics = options.metrics;
    if (options.proxyUrl) {
      this.wsAgent = new HttpsProxyAgent(options.proxyUrl);
    }
    this.callbacks = {
      getAccountId: options.getAccountId,
      getKnownChatIds: options.getKnownChatIds,
      onNextData: options.onNextData,
      onReconnectCatchUp: options.onReconnectCatchUp,
    };
  }

  public get state(): WsConnectionState {
    return this.connectionState;
  }

  public getChatIdForSubscription(subId: string): string | undefined {
    return this.chatSubIds.get(subId);
  }

  public start(): void {
    this.closed = false;
    this.connect();
  }

  public async sendFrame(
    ws: WebSocket,
    payload: Record<string, unknown>,
    operation: string,
  ): Promise<boolean> {
    await this.limiter.acquire();
    if (ws.readyState !== WebSocket.OPEN) return false;
    const startedAt = performance.now();
    try {
      ws.send(JSON.stringify(payload));
      this.metrics.record(operation, startedAt, null);
      return true;
    } catch (error) {
      this.metrics.record(operation, startedAt, error);
      return false;
    }
  }

  public async subscribeChatMessages(chatId: string): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (this.subscribedChatIds.has(chatId)) return;
    const subId = `msg-${chatId}-${crypto.randomUUID().slice(0, 6)}`;
    this.subscribedChatIds.add(chatId);
    this.chatSubIds.set(subId, chatId);
    try {
      const sent = await this.sendFrame(
        ws,
        {
          id: subId,
          type: 'subscribe',
          payload: {
            operationName: 'chatMessageCreated',
            query: GQL_QUERIES.chatMessageCreated,
            variables: { filter: { chatId } },
          },
        },
        'ws:subscribe',
      );
      if (sent) return;
    } catch {
      // Limiter closed or timed out: fall through and roll back.
    }
    this.subscribedChatIds.delete(chatId);
    this.chatSubIds.delete(subId);
  }

  private connect(): void {
    if (this.closed) return;
    this.subscribedChatIds.clear();
    this.chatSubIds.clear();

    const ws = new WebSocket(this.wsUrl, 'graphql-transport-ws', {
      headers: {
        cookie: this.getCookieHeader(),
        origin: this.baseUrl,
        'user-agent': DEFAULT_PLAYEROK_USER_AGENT,
      },
      agent: this.wsAgent,
      handshakeTimeout: 15_000,
    });
    this.ws = ws;

    ws.on('open', () => {
      void this.sendFrame(ws, { type: 'connection_init', payload: {} }, 'ws:connection_init').catch(
        () => {},
      );
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          void this.sendFrame(ws, { type: 'ping' }, 'ws:ping').catch(() => {});
        }
      }, this.pingIntervalMs);
      this.pingTimer.unref?.();
    });

    ws.on('message', (raw) => {
      void this.handleMessage(ws, raw);
    });

    ws.on('close', () => {
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (!this.closed) {
        this.connectionState = 'polling_fallback';
        if (this.lostAt === null) {
          this.lostAt = this.lastRecvAt || Date.now();
        }
        this.reconnectAttempts += 1;
        const delayMs = Math.min(3_000 * this.reconnectAttempts, 30_000);
        this.reconnectTimer = setTimeout(() => this.connect(), delayMs);
        this.reconnectTimer.unref?.();
      }
    });

    ws.on('error', () => {
      // handled by close
    });
  }

  private async handleMessage(ws: WebSocket, raw: WebSocket.RawData): Promise<void> {
    this.lastRecvAt = Date.now();
    try {
      const msg = JSON.parse(raw.toString()) as GraphQLWsFrame;
      if (msg.type === 'ping') {
        await this.sendFrame(ws, { type: 'pong' }, 'ws:pong');
        return;
      }
      if (msg.type === 'pong') return;

      if (msg.type === 'error' || msg.type === 'complete') {
        const chatId = msg.id ? this.chatSubIds.get(msg.id) : undefined;
        if (chatId && msg.id) {
          this.chatSubIds.delete(msg.id);
          this.subscribedChatIds.delete(chatId);
        }
        return;
      }

      if (msg.type === 'connection_ack') {
        this.reconnectAttempts = 0;
        this.connectionState = 'ws_ok';
        const accountId = this.callbacks.getAccountId();

        if (accountId) {
          await this.sendFrame(
            ws,
            {
              id: 'user-updated',
              type: 'subscribe',
              payload: {
                operationName: 'userUpdated',
                query: GQL_QUERIES.userUpdated,
                variables: { userId: accountId },
              },
            },
            'ws:subscribe',
          );
        }
        await this.sendFrame(
          ws,
          {
            id: 'chat-updated',
            type: 'subscribe',
            payload: {
              operationName: 'chatUpdated',
              query: GQL_QUERIES.chatUpdated,
              variables: { filter: accountId ? { userId: accountId } : undefined },
            },
          },
          'ws:subscribe',
        );
        for (const chatId of this.callbacks.getKnownChatIds()) {
          await this.subscribeChatMessages(chatId);
        }

        if (this.lostAt !== null) {
          const lostAt = this.lostAt;
          const caughtUp = await this.callbacks.onReconnectCatchUp(lostAt);
          if (caughtUp && this.lostAt === lostAt) this.lostAt = null;
        }
        return;
      }

      if (msg.type === 'next' && msg.payload?.data !== undefined) {
        await this.callbacks.onNextData(msg.id, msg.payload.data);
      }
    } catch {
      // keep WS loop resilient
    }
  }

  public close(): void {
    this.closed = true;
    this.connectionState = 'down';
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }
}
