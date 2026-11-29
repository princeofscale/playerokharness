import {
  ChatTypes,
  EventTypes,
  ItemDealStatuses,
  PriorityTypes,
  ReviewStatuses,
  SortDirections,
  TransactionProviderIds,
  parseCookieString,
  z,
  type AccountInfo,
  type Chat,
  type ChatMessage,
  type ItemDeal,
  type ItemPriorityStatus,
  type MyItem,
  type PaginatedList,
  type PlayerokEvent,
  type Review,
  type SbpBankMember,
  type Transaction,
  type UserProfile,
  type VerifiedCard,
} from '@pkh/core';
import { AntibotManager, type AntibotOptions } from './antibot/manager.js';
import { RequestFailedError, UnauthorizedError } from './errors.js';
import { DEFAULT_PLAYEROK_USER_AGENT, GraphQLHttpClient } from './http-client.js';
import {
  ContractDriftGuard,
  mapChat,
  mapDeal,
  mapItem,
  mapMessage,
  mapTransaction,
  mapUser,
  MAX_CONTRACT_ISSUES,
} from './mappers.js';
import { OutboundMetricsTracker } from './metrics-tracker.js';
import { GQL_QUERIES, PERSISTED_QUERIES } from './queries.js';
import { TokenBucket, type RateLimitOptions } from './rate-limit.js';
import { GraphQLWsClient } from './ws-client.js';
import {
  chatMessagesPayloadSchema,
  chatPayloadSchema,
  chatsPayloadSchema,
  createChatMessagePayloadSchema,
  createItemPayloadSchema,
  dealPayloadSchema,
  dealsPayloadSchema,
  increaseItemPriorityStatusPayloadSchema,
  itemPayloadSchema,
  itemPriorityStatusesPayloadSchema,
  itemsPayloadSchema,
  publishItemPayloadSchema,
  removeTransactionPayloadSchema,
  reportDealProblemPayloadSchema,
  requestWithdrawalPayloadSchema,
  reviewsPayloadSchema,
  sbpBankMembersPayloadSchema,
  transactionsPayloadSchema,
  updateDealPayloadSchema,
  updateItemPayloadSchema,
  uploadChatImagePayloadSchema,
  userPayloadSchema,
  verifiedCardsPayloadSchema,
  viewerPayloadSchema,
  wsNextPayloadSchema,
  type ContractIssue,
  type ProfileNode,
  type UserNode,
  type VerifiedCardNode,
} from './schemas.js';
import type {
  BinaryUpload,
  CreateItemParams,
  GetDealsParams,
  GetMyItemsParams,
  GetReviewsParams,
  PlayerokEventHandler,
  PlayerokTransport,
  RequestStats,
  RequestWithdrawalParams,
  SendMessageParams,
  TransportDiagnostics,
  UpdateItemParams,
} from './transport.js';

export { MAX_CONTRACT_ISSUES };

export interface GraphQLTransportOptions {
  baseUrl?: string;
  /** Базовый URL сервиса авторизации (по умолчанию `https://sapi.playerok.com` для playerok.com). */
  authBaseUrl?: string | null;
  wsUrl?: string;
  cookies: string;
  proxy?: string;
  timeoutMs?: number;
  reviewPollIntervalMs?: number;
  newDealsPollIntervalMs?: number;
  wsPingIntervalMs?: number;
  /** Колбэк при автоматическом обновлении cookies (`access`, `refresh`, `__ddg*`). */
  onCookiesUpdated?: (cookieHeader: string, changedNames: string[]) => void;
  /** Логгер транспорта. */
  logger?: {
    info?(message: string): void;
    warn?(message: string): void;
    debug?(message: string): void;
  };
  /**
   * Outbound HTTP throttle (persisted GET, POST mutation, multipart upload,
   * file download). `capacity: 0` disables it, e.g. in tests.
   */
  httpRateLimit?: RateLimitOptions;
  /**
   * Separate, smaller throttle for WS frames (subscriptions, ping, pong).
   * `capacity: 0` disables it.
   */
  wsRateLimit?: RateLimitOptions;
  /**
   * Контролируемый обход DDoS-Guard цепочкой провайдеров: локальный python-sidecar
   * (pokshield / curl_cffi с TLS-отпечатком Chrome), headless Chrome по CDP и
   * внешний FlareSolverr. `off`/отсутствие сохраняют прямой HTTP; `auto`
   * переключается на цепочку при первом `BotCheckDetectedError` (sticky, один
   * ретрай); `always` использует цепочку с первого запроса. WS-подписки слой не
   * затрагивает. Если ни один провайдер не готов, слой деградирует к прямому HTTP
   * и исходный `BotCheckDetectedError` пробрасывается наружу.
   */
  antibot?: AntibotOptions;
}

/** Default HTTP budget: burst 12, sustained 6 requests/second. */
export const DEFAULT_HTTP_RATE_LIMIT: Required<RateLimitOptions> = {
  capacity: 12,
  refillPerSecond: 6,
  maxWaitMs: 30_000,
};

/** WS frames are subscription bookkeeping only: a smaller, separate budget. */
export const DEFAULT_WS_RATE_LIMIT: Required<RateLimitOptions> = {
  capacity: 8,
  refillPerSecond: 4,
  maxWaitMs: 10_000,
};

const MAX_CLAIMED_IDS = 3000;
const CATCH_UP_MAX_AGE_MS = 10 * 60 * 1000;
/**
 * Last messages younger than this stay unclaimed on the initial chat fetch so that
 * `pollNewDeals` can still emit NEW_DEAL/ITEM_PAID for a deal paid right before start-up.
 */
const RECENT_LAST_MESSAGE_MS = 90_000;

function normalizeProxyUrl(proxy?: string): string | null {
  if (!proxy?.trim()) return null;
  const trimmed = proxy.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/**
 * Standards-compliant HTTP GraphQL (persisted queries + mutations + multipart uploads)
 * and WebSocket (`graphql-transport-ws`) transport for PlayerOK.
 *
 * Composes `GraphQLHttpClient` (HTTP/APQ/multipart), `GraphQLWsClient` (WS subscriptions
 * & reconnect), `ContractDriftGuard`, and `OutboundMetricsTracker`.
 */
export class GraphQLPlayerokTransport implements PlayerokTransport {
  public readonly kind = 'graphql';

  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly cookieHeader: string;
  private readonly proxyUrl: string | null;
  private readonly reviewPollIntervalMs: number;
  private readonly newDealsPollIntervalMs: number;
  private readonly wsPingIntervalMs: number;

  private accountId: string | null = null;
  private reviewTimer: NodeJS.Timeout | null = null;
  private dealsPollTimer: NodeJS.Timeout | null = null;

  private readonly knownChats = new Map<string, Chat>();
  private readonly claimedMessageIds = new Set<string>();
  private readonly processedDealIds = new Set<string>();
  private readonly reviewCheckDeals = new Map<string, { lastCheck: number; tries: number }>();
  private readonly contractGuard = new ContractDriftGuard();

  private readonly httpLimiter: TokenBucket;
  private readonly wsLimiter: TokenBucket;
  private readonly metrics: OutboundMetricsTracker;
  private readonly http: GraphQLHttpClient;
  private readonly antibotManager: AntibotManager | null;
  private wsClient: GraphQLWsClient | null = null;
  private driftEventsTotal = 0;
  private safeReadOnlyMode = false;

  constructor(options: GraphQLTransportOptions) {
    this.baseUrl = (options.baseUrl ?? 'https://playerok.com').replace(/\/+$/, '');
    this.wsUrl = options.wsUrl ?? 'wss://ws.playerok.com/graphql';
    const parsedCookies = parseCookieString(options.cookies);
    this.cookieHeader = Object.entries(parsedCookies)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    this.proxyUrl = normalizeProxyUrl(options.proxy);
    const timeoutMs = options.timeoutMs ?? 30_000;
    this.reviewPollIntervalMs = options.reviewPollIntervalMs ?? 30_000;
    this.newDealsPollIntervalMs = options.newDealsPollIntervalMs ?? 15_000;
    this.wsPingIntervalMs = options.wsPingIntervalMs ?? 30_000;
    this.httpLimiter = new TokenBucket({
      ...DEFAULT_HTTP_RATE_LIMIT,
      ...options.httpRateLimit,
      name: 'playerok-http',
    });
    this.wsLimiter = new TokenBucket({
      ...DEFAULT_WS_RATE_LIMIT,
      ...options.wsRateLimit,
      name: 'playerok-ws',
    });
    this.metrics = new OutboundMetricsTracker(this.httpLimiter, this.wsLimiter);
    // Слой не создаётся вовсе, когда выключен настройками: тогда транспорт
    // побайтно ведёт себя как до появления antibot.
    const userOnCookiesUpdated = options.antibot?.onCookiesUpdated;
    this.antibotManager =
      options.antibot &&
      options.antibot.enabled !== false &&
      (options.antibot.mode ?? 'auto') !== 'off'
        ? new AntibotManager({
            ...options.antibot,
            onCookiesUpdated: (header, names) => {
              this.http?.mergeCookies(header, true);
              userOnCookiesUpdated?.(header, names);
            },
          })
        : null;
    this.http = new GraphQLHttpClient({
      baseUrl: this.baseUrl,
      authBaseUrl: options.authBaseUrl,
      cookieHeader: this.cookieHeader,
      proxyUrl: this.proxyUrl,
      timeoutMs,
      limiter: this.httpLimiter,
      metrics: this.metrics,
      antibot: this.antibotManager ?? undefined,
      onCookiesUpdated: options.onCookiesUpdated,
      fullQueries: GQL_QUERIES,
      logger: options.logger ?? options.antibot?.logger,
    });
  }

  /** Проактивно обновляет `access`-токен по `refresh`, если срок его действия подходит к концу. */
  public refreshSession(): Promise<boolean> {
    return this.http.ensureFreshAccess();
  }

  /** Текущая строка cookies клиента (с учётом автоматических обновлений). */
  public getCurrentCookies(): string {
    return this.http.getCookieHeader();
  }

  /** Антибот-слой транспорта (null при `mode: 'off'`): health, impersonate, lastResult. */
  public getAntibotManager(): AntibotManager | null {
    return this.antibotManager;
  }

  private fetchRaw(url: string, init: RequestInit): Promise<Response> {
    return this.http.fetchRaw(url, init);
  }

  private track<T>(operation: string, run: () => Promise<T>): Promise<T> {
    return this.http.track(operation, run);
  }

  public getRequestStats(): RequestStats {
    return this.metrics.snapshot();
  }

  private guard<T>(op: string, schema: z.ZodType<T>, data: unknown): T {
    const before = this.contractGuard.getIssues().length;
    const result = this.contractGuard.guard(op, schema, data);
    const after = this.contractGuard.getIssues().length;
    if (after > before) {
      this.driftEventsTotal += 1;
      if (op === 'updateDeal' || op === 'requestWithdrawal' || op === 'createChatMessage') {
        this.safeReadOnlyMode = true;
      }
    }
    return result;
  }

  public getDiagnostics(): TransportDiagnostics {
    return {
      wsState: this.wsClient?.state ?? 'down',
      safeReadOnly: this.safeReadOnlyMode,
      driftEventsTotal: this.driftEventsTotal,
      antibot: this.antibotManager?.getDiagnostics() ?? null,
    };
  }

  public clearSafeReadOnly(): void {
    this.safeReadOnlyMode = false;
  }

  /** Recent response-contract issues observed at the GraphQL/WS boundary. */
  public getContractIssues(): ContractIssue[] {
    return this.contractGuard.getIssues();
  }

  private persistedQuery<T>(
    operationName: keyof typeof PERSISTED_QUERIES,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    return this.http.persistedQuery<T>(operationName, variables);
  }

  private postQuery<T>(
    operationName: string,
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    return this.http.postQuery<T>(operationName, query, variables);
  }

  private postMultipart<T>(
    operationName: string,
    query: string,
    variables: Record<string, unknown>,
    filesMap: Record<string, { path: string[]; file: BinaryUpload }>,
  ): Promise<T> {
    return this.http.postMultipart<T>(operationName, query, variables, filesMap);
  }

  public async getAccount(): Promise<AccountInfo> {
    const viewerData = this.guard(
      'viewer',
      viewerPayloadSchema,
      await this.postQuery<unknown>('viewer', GQL_QUERIES.viewer, {}),
    );
    const v = viewerData.viewer;
    if (!v) {
      throw new UnauthorizedError('viewer вернул null — проверьте cookies');
    }
    this.accountId = String(v.id);

    let fullUser: UserNode | null = null;
    try {
      const userData = this.guard(
        'user',
        userPayloadSchema,
        await this.persistedQuery<unknown>('user', {
          username: v.username,
          hasSupportAccess: false,
        }),
      );
      fullUser = userData.user;
    } catch {
      // Fallback to viewer-only fields if persisted user query fails
    }

    const profileRaw: ProfileNode = fullUser?.profile ?? v.profile ?? {};
    const balanceRaw = fullUser?.balance ?? v.balance ?? null;
    const statsRaw = fullUser?.stats ?? profileRaw.stats ?? null;

    return {
      id: String(v.id),
      username: String(v.username ?? ''),
      email: v.email ?? null,
      role: v.role ?? null,
      supportChatId: v.supportChatId ?? null,
      systemChatId: v.systemChatId ?? null,
      unreadChatsCounter: v.unreadChatsCounter ?? 0,
      isBlocked: Boolean(v.isBlocked),
      isBlockedFor: v.isBlockedFor ?? null,
      createdAt: v.createdAt ?? null,
      hasFrozenBalance: Boolean(v.hasFrozenBalance),
      hasConfirmedPhoneNumber: Boolean(v.hasConfirmedPhoneNumber),
      canPublishItems: Boolean(v.canPublishItems ?? true),
      profile: {
        id: String(profileRaw.id ?? v.id),
        username: String(fullUser?.username ?? v.username ?? ''),
        avatarUrl: profileRaw.avatarURL ?? null,
        isOnline: Boolean(fullUser?.isOnline ?? true),
        isBlocked: Boolean(fullUser?.isBlocked ?? v.isBlocked),
        rating: profileRaw.rating ?? fullUser?.rating ?? null,
        reviewsCount: profileRaw.testimonialCounter ?? fullUser?.testimonialCounter ?? null,
        balance: balanceRaw
          ? {
              id: String(balanceRaw.id ?? ''),
              value: Number(balanceRaw.value ?? 0),
              frozen: Number(balanceRaw.frozen ?? 0),
              available: Number(balanceRaw.available ?? balanceRaw.value ?? 0),
              withdrawable: Number(balanceRaw.withdrawable ?? balanceRaw.available ?? 0),
              pendingIncome: Number(balanceRaw.pendingIncome ?? 0),
            }
          : null,
        stats: statsRaw ?? null,
      },
    };
  }

  public async getUser(userId: string): Promise<UserProfile> {
    const data = this.guard(
      'user',
      userPayloadSchema,
      await this.persistedQuery<unknown>('user', {
        id: userId,
        username: null,
        hasSupportAccess: false,
      }),
    );
    const raw =
      data.user?.__typename === 'User'
        ? { ...data.user, ...(data.user.profile ?? {}) }
        : data.user;
    // The profile spread may shadow `id` with its nullable twin; runtime ids are
    // identical, and `mapUser` coerces whatever survives with `String()`.
    return mapUser(raw as UserNode | null | undefined);
  }

  public async getChats(count = 24, afterCursor?: string | null): Promise<PaginatedList<Chat>> {
    const safeCount = Math.max(1, Math.min(24, Math.trunc(count || 24)));
    const data = this.guard(
      'userChats',
      chatsPayloadSchema,
      await this.persistedQuery<unknown>('userChats', {
        pagination: { first: safeCount, after: afterCursor ?? null },
        filter: { userId: this.accountId, type: null, status: null },
        hasSupportAccess: false,
      }),
    );
    return {
      items: (data.chats?.edges ?? []).map((e) => mapChat(e.node)),
      pageInfo: {
        endCursor: data.chats?.pageInfo?.endCursor ?? null,
        hasNextPage: Boolean(data.chats?.pageInfo?.hasNextPage),
      },
    };
  }

  public async getChat(chatId: string): Promise<Chat> {
    const data = this.guard(
      'chat',
      chatPayloadSchema,
      await this.persistedQuery<unknown>('chat', {
        id: chatId,
        hasSupportAccess: false,
      }),
    );
    return mapChat(data.chat);
  }

  public async getChatMessages(chatId: string, count = 24): Promise<ChatMessage[]> {
    const page = await this.getChatMessagesPage(chatId, count, null);
    return page.items;
  }

  public async getChatMessagesPage(
    chatId: string,
    count = 24,
    afterCursor?: string | null,
  ): Promise<PaginatedList<ChatMessage>> {
    const safeCount = Math.max(1, Math.min(24, Math.trunc(count || 24)));
    const data = this.guard(
      'chatMessages',
      chatMessagesPayloadSchema,
      await this.persistedQuery<unknown>('chatMessages', {
        pagination: { first: safeCount, after: afterCursor ?? null },
        filter: { chatId },
        hasSupportAccess: false,
        showForbiddenImage: true,
      }),
    );
    return {
      items: (data.chatMessages?.edges ?? []).map((e) => mapMessage(e.node)),
      pageInfo: {
        endCursor: data.chatMessages?.pageInfo?.endCursor ?? null,
        hasNextPage: Boolean(data.chatMessages?.pageInfo?.hasNextPage),
      },
    };
  }

  public async markChatAsRead(chatId: string): Promise<void> {
    await this.postQuery('markChatAsRead', GQL_QUERIES.markChatAsRead, {
      input: { chatId },
    });
  }

  public downloadFile(url: string): Promise<Buffer> {
    return this.track('downloadFile', async () => {
      const resp = await this.fetchRaw(url, {
        method: 'GET',
        headers: { 'user-agent': DEFAULT_PLAYEROK_USER_AGENT },
      });
      if (!resp.ok) {
        throw new RequestFailedError(resp.status, `Не удалось скачать файл ${url}: HTTP ${resp.status}`);
      }
      return Buffer.from(await resp.arrayBuffer());
    });
  }

  private async uploadChatImage(chatId: string, file: BinaryUpload): Promise<string> {
    const data = this.guard(
      'uploadChatImageIntoTemporaryStore',
      uploadChatImagePayloadSchema,
      await this.postMultipart<unknown>(
        'uploadChatImageIntoTemporaryStore',
        GQL_QUERIES.uploadChatImageIntoTemporaryStore,
        {
          file: null,
          input: {
            chatId,
            clientAttachmentId: crypto.randomUUID(),
          },
        },
        { '1': { path: ['variables.file'], file } },
      ),
    );
    const uploadedId = data.uploadChatImageIntoTemporaryStore?.id;
    if (!uploadedId) {
      // No best-effort fallback exists: without an upload id the attachment silently
      // disappears from the message, so the caller must see a real failure.
      throw new RequestFailedError(
        200,
        'PlayerOK не вернул идентификатор загруженного изображения (контракт uploadChatImageIntoTemporaryStore нарушен)',
      );
    }
    return String(uploadedId);
  }

  public async sendMessage(params: SendMessageParams): Promise<ChatMessage> {
    if (params.markChatAsRead) {
      await this.markChatAsRead(params.chatId).catch(() => {});
    }

    const imagesIds: string[] = [];
    for (const img of params.images ?? []) {
      const id = await this.uploadChatImage(params.chatId, img);
      imagesIds.push(id);
    }

    const data = this.guard(
      'createChatMessage',
      createChatMessagePayloadSchema,
      await this.postQuery<unknown>('createChatMessage', GQL_QUERIES.createChatMessage, {
        input: {
          chatId: params.chatId,
          imagesIds,
          text: params.text ?? '',
        },
      }),
    );
    return mapMessage(data.createChatMessage);
  }

  public async getMyItems(params: GetMyItemsParams = {}): Promise<PaginatedList<MyItem>> {
    const filter: Record<string, unknown> = {
      userId: this.accountId,
      status: params.statuses && params.statuses.length > 0 ? params.statuses : null,
    };
    if (params.gameId) filter.gameId = params.gameId;
    else if (params.categoryId) filter.gameCategoryId = params.categoryId;
    if (params.obtainingTypeId) filter.obtainingTypeId = params.obtainingTypeId;

    const data = this.guard(
      'items',
      itemsPayloadSchema,
      await this.persistedQuery<unknown>('items', {
        pagination: { first: params.count ?? 24, after: params.afterCursor ?? null },
        filter,
        showForbiddenImage: true,
      }),
    );
    return {
      items: (data.items?.edges ?? []).map((e) => mapItem(e.node)),
      pageInfo: {
        endCursor: data.items?.pageInfo?.endCursor ?? null,
        hasNextPage: Boolean(data.items?.pageInfo?.hasNextPage),
      },
    };
  }

  public async getItem(ref: { id?: string; slug?: string }): Promise<MyItem> {
    const data = this.guard(
      'item',
      itemPayloadSchema,
      await this.persistedQuery<unknown>('item', {
        id: ref.id ?? null,
        slug: ref.slug ?? null,
        hasSupportAccess: false,
        showForbiddenImage: true,
      }),
    );
    return mapItem(data.item);
  }

  public async getItemPriorityStatuses(itemId: string, rawPrice: number): Promise<ItemPriorityStatus[]> {
    const data = this.guard(
      'itemPriorityStatuses',
      itemPriorityStatusesPayloadSchema,
      await this.persistedQuery<unknown>('itemPriorityStatuses', {
        itemId,
        price: Math.trunc(rawPrice),
      }),
    );
    return (data.itemPriorityStatuses ?? []).map((st) => ({
      id: String(st.id),
      name: String(st.name ?? ''),
      price: Number(st.price ?? 0),
      type: (st.type as PriorityTypes) ?? PriorityTypes.DEFAULT,
      period: st.period ?? undefined,
    }));
  }

  public async increaseItemPriorityStatus(itemId: string, priorityStatusId: string): Promise<MyItem> {
    const data = this.guard(
      'increaseItemPriorityStatus',
      increaseItemPriorityStatusPayloadSchema,
      await this.postQuery<unknown>('increaseItemPriorityStatus', GQL_QUERIES.increaseItemPriorityStatus, {
        input: {
          itemId,
          priorityStatuses: [priorityStatusId],
          transactionProviderData: { paymentMethodId: null },
          transactionProviderId: TransactionProviderIds.LOCAL,
        },
      }),
    );
    return mapItem(data.increaseItemPriorityStatus);
  }

  public async publishItem(itemId: string, priorityStatusId: string): Promise<MyItem> {
    const data = this.guard(
      'publishItem',
      publishItemPayloadSchema,
      await this.postQuery<unknown>('publishItem', GQL_QUERIES.publishItem, {
        input: {
          transactionProviderId: TransactionProviderIds.LOCAL,
          priorityStatuses: [priorityStatusId],
          itemId,
        },
      }),
    );
    return mapItem(data.publishItem);
  }

  public async createItem(params: CreateItemParams): Promise<MyItem> {
    const attachments = params.attachments ?? [];
    const variables = {
      input: {
        gameCategoryId: params.gameCategoryId,
        obtainingTypeId: params.obtainingTypeId,
        name: params.name,
        price: params.price,
        description: params.description,
        attributes: params.options ?? {},
        dataFields: (params.dataFields ?? []).map((f) => ({ fieldId: f.id, value: f.value })),
      },
      attachments: attachments.map(() => null),
    };

    if (attachments.length > 0) {
      const filesMap: Record<string, { path: string[]; file: BinaryUpload }> = {};
      attachments.forEach((file, idx) => {
        filesMap[String(idx + 1)] = { path: [`variables.attachments.${idx}`], file };
      });
      const data = this.guard(
        'createItem',
        createItemPayloadSchema,
        await this.postMultipart<unknown>('createItem', GQL_QUERIES.createItem, variables, filesMap),
      );
      return mapItem(data.createItem);
    }

    const data = this.guard(
      'createItem',
      createItemPayloadSchema,
      await this.postQuery<unknown>('createItem', GQL_QUERIES.createItem, variables),
    );
    return mapItem(data.createItem);
  }

  public async updateItem(itemId: string, params: UpdateItemParams): Promise<MyItem> {
    const input: Record<string, unknown> = { id: itemId };
    if (params.name !== undefined) input.name = params.name;
    if (params.price !== undefined) input.price = params.price;
    if (params.description !== undefined) input.description = params.description;
    if (params.dataFields !== undefined) {
      input.dataFields = params.dataFields.map((f) => ({ fieldId: f.id, value: f.value }));
    }
    const data = this.guard(
      'updateItem',
      updateItemPayloadSchema,
      await this.postQuery<unknown>('updateItem', GQL_QUERIES.updateItem, { input }),
    );
    return mapItem(data.updateItem);
  }

  public async removeItem(itemId: string): Promise<boolean> {
    await this.postQuery('removeItem', GQL_QUERIES.removeItem, { id: itemId });
    return true;
  }

  public async getDeals(params: GetDealsParams = {}): Promise<PaginatedList<ItemDeal>> {
    const data = this.guard(
      'deals',
      dealsPayloadSchema,
      await this.persistedQuery<unknown>('deals', {
        pagination: { first: params.count ?? 24, after: params.afterCursor ?? null },
        filter: {
          userId: this.accountId,
          direction: params.direction ?? null,
          status: params.statuses && params.statuses.length > 0 ? params.statuses : null,
        },
        showForbiddenImage: true,
      }),
    );
    return {
      items: (data.deals?.edges ?? []).map((e) => mapDeal(e.node)),
      pageInfo: {
        endCursor: data.deals?.pageInfo?.endCursor ?? null,
        hasNextPage: Boolean(data.deals?.pageInfo?.hasNextPage),
      },
    };
  }

  public async getDeal(dealId: string): Promise<ItemDeal> {
    const data = this.guard(
      'deal',
      dealPayloadSchema,
      await this.persistedQuery<unknown>('deal', {
        id: dealId,
        hasSupportAccess: false,
        showForbiddenImage: true,
      }),
    );
    return mapDeal(data.deal);
  }

  public async updateDeal(dealId: string, status: ItemDealStatuses): Promise<ItemDeal> {
    const data = this.guard(
      'updateDeal',
      updateDealPayloadSchema,
      await this.postQuery<unknown>('updateDeal', GQL_QUERIES.updateDeal, {
        input: { id: dealId, status },
      }),
    );
    return mapDeal(data.updateDeal);
  }

  public async reportDealProblem(dealId: string, description: string, problemTypeId: string): Promise<ItemDeal> {
    const data = this.guard(
      'reportDealProblem',
      reportDealProblemPayloadSchema,
      await this.postQuery<unknown>('reportDealProblem', GQL_QUERIES.reportDealProblem, {
        input: { dealId, description, problemTypeId },
      }),
    );
    return mapDeal(data.reportDealProblem);
  }

  public async getReviews(params: GetReviewsParams = {}): Promise<PaginatedList<Review>> {
    const filter: Record<string, unknown> = {
      userId: this.accountId,
      hasComment: Boolean(params.commentRequired),
      status: [ReviewStatuses.APPROVED],
    };
    if (params.rating) filter.rating = params.rating;

    const data = this.guard(
      'testimonials',
      reviewsPayloadSchema,
      await this.persistedQuery<unknown>('testimonials', {
        pagination: { first: params.count ?? 24, after: params.afterCursor ?? null },
        filter,
        sort: { direction: SortDirections.DESC, field: 'createdAt' },
        hasSupportAccess: false,
      }),
    );
    return {
      items: (data.testimonials?.edges ?? [])
        .filter((e) => Boolean(e?.node))
        .map((e) => ({
          id: String(e.node.id),
          rating: Number(e.node.rating ?? 5),
          text: e.node.text ?? null,
          createdAt: String(e.node.createdAt ?? new Date().toISOString()),
          status: (e.node.status ?? null) as ReviewStatuses | null,
          creator: mapUser(e.node.creator),
        })),
      pageInfo: {
        endCursor: data.testimonials?.pageInfo?.endCursor ?? null,
        hasNextPage: Boolean(data.testimonials?.pageInfo?.hasNextPage),
      },
    };
  }

  public async getTransactions(count = 24, afterCursor?: string | null): Promise<PaginatedList<Transaction>> {
    const data = this.guard(
      'transactions',
      transactionsPayloadSchema,
      await this.persistedQuery<unknown>('transactions', {
        pagination: { first: count, after: afterCursor ?? null },
        filter: { userId: this.accountId },
        hasSupportAccess: false,
      }),
    );
    return {
      items: (data.transactions?.edges ?? []).map((e) => mapTransaction(e.node)),
      pageInfo: {
        endCursor: data.transactions?.pageInfo?.endCursor ?? null,
        hasNextPage: Boolean(data.transactions?.pageInfo?.hasNextPage),
      },
    };
  }

  public async getSbpBankMembers(): Promise<SbpBankMember[]> {
    const data = this.guard(
      'SbpBankMembers',
      sbpBankMembersPayloadSchema,
      await this.persistedQuery<unknown>('SbpBankMembers', {}),
    );
    return (data.sbpBankMembers ?? []).map((m) => ({
      id: String(m.id),
      name: String(m.name ?? ''),
      icon: m.icon ?? null,
    }));
  }

  public async getVerifiedCards(): Promise<VerifiedCard[]> {
    const data = this.guard(
      'verifiedCards',
      verifiedCardsPayloadSchema,
      await this.persistedQuery<unknown>('verifiedCards', {
        pagination: { first: 24, after: null },
        sort: { direction: SortDirections.ASC },
        field: 'createdAt',
      }),
    );
    const payload = data.verifiedCards;
    // Both shapes the mapper has always accepted: a paginated connection and a bare array.
    const nodes: VerifiedCardNode[] = Array.isArray(payload)
      ? payload
      : payload && Array.isArray(payload.edges)
        ? payload.edges.map((edge) => edge.node)
        : [];
    return nodes.map((c) => ({
      id: String(c.id),
      cardFirstSix: String(c.cardFirstSix ?? ''),
      cardLastFour: String(c.cardLastFour ?? ''),
      cardType: c.cardType ?? null,
      isChosen: Boolean(c.isChosen),
    }));
  }

  public async requestWithdrawal(params: RequestWithdrawalParams): Promise<Transaction> {
    const data = this.guard(
      'requestWithdrawal',
      requestWithdrawalPayloadSchema,
      await this.postQuery<unknown>('requestWithdrawal', GQL_QUERIES.requestWithdrawal, {
        input: {
          provider: params.provider,
          account: params.account,
          value: params.value,
          providerData: {
            paymentMethodId: null,
            sbpBankMemberId: params.sbpBankMemberId ?? null,
          },
        },
      }),
    );
    return mapTransaction(data.requestWithdrawal);
  }

  public async removeTransaction(transactionId: string): Promise<Transaction> {
    const data = this.guard(
      'removeTransaction',
      removeTransactionPayloadSchema,
      await this.postQuery<unknown>('removeTransaction', GQL_QUERIES.removeTransaction, {
        id: transactionId,
      }),
    );
    return mapTransaction(data.removeTransaction);
  }

  private claimMessageId(id: string): boolean {
    if (!id || this.claimedMessageIds.has(id)) return false;
    this.claimedMessageIds.add(id);
    if (this.claimedMessageIds.size > MAX_CLAIMED_IDS) {
      const oldest = this.claimedMessageIds.values().next().value;
      if (oldest) this.claimedMessageIds.delete(oldest);
    }
    return true;
  }

  /**
   * Remembers a deal that already produced NEW_DEAL/ITEM_PAID events.
   * Bounded like `claimedMessageIds` so a long-running bot does not grow this set forever.
   */
  private claimDealId(dealId: string): boolean {
    if (!dealId || this.processedDealIds.has(dealId)) return false;
    this.processedDealIds.add(dealId);
    if (this.processedDealIds.size > MAX_CLAIMED_IDS) {
      const oldest = this.processedDealIds.values().next().value;
      if (oldest) this.processedDealIds.delete(oldest);
    }
    return true;
  }

  private async mapMessageToEvents(message: ChatMessage, chat: Chat): Promise<PlayerokEvent[]> {
    const now = Date.now();
    if (!message.text) {
      if (!message.images || message.images.length === 0) return [];
      return [{ type: EventTypes.NEW_MESSAGE, chat, message: { ...message, text: null }, timestamp: now }];
    }

    const token = message.text.trim();
    if (token === '{{ITEM_PAID}}' && message.deal?.id) {
      const deal = await this.getDeal(message.deal.id).catch(() => message.deal!);
      if (!this.claimDealId(deal.id)) return [];
      if (!this.reviewCheckDeals.has(deal.id)) {
        this.reviewCheckDeals.set(deal.id, { lastCheck: 0, tries: 0 });
      }
      return [
        { type: EventTypes.NEW_DEAL, chat, deal, timestamp: now },
        { type: EventTypes.ITEM_PAID, chat, deal, timestamp: now },
      ];
    }
    if (token === '{{ITEM_SENT}}' && message.deal?.id) {
      const deal = await this.getDeal(message.deal.id).catch(() => message.deal!);
      return [
        { type: EventTypes.ITEM_SENT, chat, deal, timestamp: now },
        { type: EventTypes.DEAL_STATUS_CHANGED, chat, deal, timestamp: now },
      ];
    }
    if (token === '{{DEAL_CONFIRMED}}' && message.deal?.id) {
      const deal = await this.getDeal(message.deal.id).catch(() => message.deal!);
      return [
        { type: EventTypes.DEAL_CONFIRMED, chat, deal, timestamp: now },
        { type: EventTypes.DEAL_STATUS_CHANGED, chat, deal, timestamp: now },
      ];
    }
    if (token === '{{DEAL_CONFIRMED_AUTOMATICALLY}}' && message.deal?.id) {
      const deal = await this.getDeal(message.deal.id).catch(() => message.deal!);
      return [
        { type: EventTypes.DEAL_CONFIRMED_AUTOMATICALLY, chat, deal, timestamp: now },
        { type: EventTypes.DEAL_STATUS_CHANGED, chat, deal, timestamp: now },
      ];
    }
    if (token === '{{DEAL_ROLLED_BACK}}' && message.deal?.id) {
      const deal = await this.getDeal(message.deal.id).catch(() => message.deal!);
      return [
        { type: EventTypes.DEAL_ROLLED_BACK, chat, deal, timestamp: now },
        { type: EventTypes.DEAL_STATUS_CHANGED, chat, deal, timestamp: now },
      ];
    }
    if (token === '{{DEAL_HAS_PROBLEM}}' && message.deal?.id) {
      const deal = await this.getDeal(message.deal.id).catch(() => message.deal!);
      return [{ type: EventTypes.DEAL_HAS_PROBLEM, chat, deal, timestamp: now }];
    }
    if (token === '{{DEAL_PROBLEM_RESOLVED}}' && message.deal?.id) {
      const deal = await this.getDeal(message.deal.id).catch(() => message.deal!);
      return [{ type: EventTypes.DEAL_PROBLEM_RESOLVED, chat, deal, timestamp: now }];
    }

    return [{ type: EventTypes.NEW_MESSAGE, chat, message, timestamp: now }];
  }

  private async subscribeChatMessages(chatId: string): Promise<void> {
    await this.wsClient?.subscribeChatMessages(chatId);
  }

  /**
   * Catches up messages that arrived during a WebSocket disconnect window (up to 10 minutes).
   *
   * @returns `false` when the chat list could not be fetched — the caller must then keep the
   * disconnect window armed so the catch-up is retried on the next reconnect instead of being
   * silently lost.
   */
  public async catchUpMessages(sinceMs: number, handler: PlayerokEventHandler): Promise<boolean> {
    const cutoff = Math.max(sinceMs, Date.now() - CATCH_UP_MAX_AGE_MS);
    let list: PaginatedList<Chat>;
    try {
      list = await this.getChats(15);
    } catch {
      return false;
    }
    for (const chat of list.items) {
      this.knownChats.set(chat.id, chat);
      let messages: ChatMessage[];
      try {
        messages = await this.getChatMessages(chat.id, 12);
      } catch {
        continue;
      }
      const chronological = [...messages].sort(
        (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
      );
      for (const msg of chronological) {
        const ts = Date.parse(msg.createdAt);
        if (Number.isNaN(ts) || ts < cutoff) continue;
        // Our own outgoing messages are not incoming events (deal placeholders excepted).
        if (this.accountId && msg.user?.id === this.accountId && !(msg.text ?? '').startsWith('{{')) {
          continue;
        }
        if (!this.claimMessageId(msg.id)) continue;
        const events = await this.mapMessageToEvents(msg, chat);
        for (const ev of events) {
          try {
            await handler(ev);
          } catch {
            // a failing handler must not abort the rest of the catch-up
          }
        }
      }
    }
    return true;
  }

  /**
   * Polls recently paid deals in case a buyer message overwrote `lastMessage` before WS subscribed.
   */
  public async pollNewDeals(handler: PlayerokEventHandler): Promise<void> {
    const cutoff = Date.now() - RECENT_LAST_MESSAGE_MS;
    try {
      const list = await this.getChats(15);
      for (const chat of list.items) {
        const isKnown = this.knownChats.has(chat.id);
        this.knownChats.set(chat.id, chat);
        if (!isKnown) {
          void this.subscribeChatMessages(chat.id).catch(() => {});
        }
        const last = chat.lastMessage;
        if (!last) continue;
        const lastTs = Date.parse(last.createdAt);
        const token = last.text?.trim() ?? '';
        const isTrackedToken =
          token === '{{ITEM_PAID}}' ||
          token === '{{ITEM_SENT}}' ||
          token === '{{DEAL_CONFIRMED}}' ||
          token === '{{DEAL_CONFIRMED_AUTOMATICALLY}}' ||
          token === '{{DEAL_ROLLED_BACK}}' ||
          token === '{{DEAL_HAS_PROBLEM}}' ||
          token === '{{DEAL_PROBLEM_RESOLVED}}';
        if (!Number.isNaN(lastTs) && lastTs >= cutoff && isTrackedToken) {
          if (this.claimMessageId(last.id)) {
            const events = await this.mapMessageToEvents(last, chat);
            for (const ev of events) await handler(ev);
          }
        }
      }
    } catch {
      // non-fatal poll
    }
  }

  /**
   * Periodically inspects deals awaiting buyer reviews and emits NEW_REVIEW when a review appears.
   */
  public async pollPendingReviews(handler: PlayerokEventHandler): Promise<void> {
    const now = Date.now();
    for (const [dealId, info] of Array.from(this.reviewCheckDeals.entries())) {
      if (now - info.lastCheck < this.reviewPollIntervalMs) continue;
      if (info.tries >= 30) {
        this.reviewCheckDeals.delete(dealId);
        continue;
      }
      info.lastCheck = now;
      info.tries += 1;

      try {
        const deal = await this.getDeal(dealId);
        if (deal.review) {
          this.reviewCheckDeals.delete(dealId);
          const chat =
            (deal.chatId && this.knownChats.get(deal.chatId)) ||
            (deal.chatId ? await this.getChat(deal.chatId).catch(() => null) : null) || {
              id: deal.chatId ?? '',
              type: ChatTypes.PM,
              users: [deal.user],
            };
          await handler({
            type: EventTypes.NEW_REVIEW,
            chat,
            deal,
            timestamp: Date.now(),
          });
        }
      } catch {
        // retry on next tick
      }
    }
  }

  public async subscribe(handler: PlayerokEventHandler): Promise<() => void> {
    this.httpLimiter.reopen();
    this.wsLimiter.reopen();

    try {
      const initial = await this.getChats(24);
      const recentCutoff = Date.now() - RECENT_LAST_MESSAGE_MS;
      for (const chat of initial.items) {
        this.knownChats.set(chat.id, chat);
        if (chat.lastMessage?.id) {
          const lastTs = Date.parse(chat.lastMessage.createdAt);
          if (!(lastTs >= recentCutoff)) this.claimMessageId(chat.lastMessage.id);
        }
        await handler({
          type: EventTypes.CHAT_INITIALIZED,
          chat,
          timestamp: Date.now(),
        });
      }
    } catch {
      // continue to WS even if initial chat list fails
    }

    this.wsClient?.close();
    this.wsClient = new GraphQLWsClient({
      wsUrl: this.wsUrl,
      baseUrl: this.baseUrl,
      cookieHeader: () => this.http.getCookieHeader(),
      proxyUrl: this.proxyUrl,
      pingIntervalMs: this.wsPingIntervalMs,
      limiter: this.wsLimiter,
      metrics: this.metrics,
      getAccountId: () => this.accountId,
      getKnownChatIds: () => this.knownChats.keys(),
      onReconnectCatchUp: (lostAt) => this.catchUpMessages(lostAt, handler),
      onNextData: async (frameId, rawData) => {
        const data = this.guard('ws:next', wsNextPayloadSchema, rawData);

        if ((data.userUpdated?.unreadChatsCounter ?? 0) > 0) {
          void this.pollNewDeals(handler);
        }

        if (data.chatUpdated) {
          const chat = mapChat(data.chatUpdated);
          const existed = this.knownChats.has(chat.id);
          this.knownChats.set(chat.id, chat);
          if (!existed) {
            void this.subscribeChatMessages(chat.id).catch(() => {});
            await handler({ type: EventTypes.CHAT_INITIALIZED, chat, timestamp: Date.now() });
          }
          if (chat.lastMessage && this.claimMessageId(chat.lastMessage.id)) {
            const msgTs = Date.parse(chat.lastMessage.createdAt);
            const isStalePaidPlaceholder =
              chat.lastMessage.text?.trim() === '{{ITEM_PAID}}' &&
              !Number.isNaN(msgTs) &&
              Date.now() - msgTs > CATCH_UP_MAX_AGE_MS;
            if (!isStalePaidPlaceholder) {
              const events = await this.mapMessageToEvents(chat.lastMessage, chat);
              for (const ev of events) await handler(ev);
            }
          }
        }

        if (data.chatMessageCreated && frameId) {
          const chatId = this.wsClient?.getChatIdForSubscription(frameId);
          const chat = chatId ? this.knownChats.get(chatId) : undefined;
          const chatMsg = mapMessage(data.chatMessageCreated);
          if (chat && this.claimMessageId(chatMsg.id)) {
            const events = await this.mapMessageToEvents(chatMsg, chat);
            for (const ev of events) await handler(ev);
          }
        }
      },
    });
    this.wsClient.start();

    this.reviewTimer = setInterval(() => {
      void this.pollPendingReviews(handler);
    }, Math.min(this.reviewPollIntervalMs, 5_000));
    this.reviewTimer.unref?.();

    this.dealsPollTimer = setInterval(() => {
      void this.pollNewDeals(handler);
    }, this.newDealsPollIntervalMs);
    this.dealsPollTimer.unref?.();

    return () => {
      void this.close();
    };
  }

  public async close(): Promise<void> {
    this.httpLimiter.close();
    this.wsLimiter.close();
    if (this.reviewTimer) {
      clearInterval(this.reviewTimer);
      this.reviewTimer = null;
    }
    if (this.dealsPollTimer) {
      clearInterval(this.dealsPollTimer);
      this.dealsPollTimer = null;
    }
    this.wsClient?.close();
    this.wsClient = null;
    await this.http.close();
    if (this.antibotManager) await this.antibotManager.close();
  }
}
