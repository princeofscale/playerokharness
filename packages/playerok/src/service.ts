import {
  Context,
  EventTypes,
  ItemStatuses,
  safeInterval,
  Service,
  type AccountInfo,
  type Chat,
  type ChatMessage,
  type DealEvent,
  type ItemDeal,
  type ItemDealStatuses,
  type ItemPriorityStatus,
  type ItemProfile,
  type MyItem,
  type PaginatedList,
  type PlayerokEvent,
  type Review,
  type SbpBankMember,
  type SetupProblem,
  type Transaction,
  type UserProfile,
  type VerifiedCard,
} from '@pkh/core';
import {
  AccountBlockedError,
  BotCheckDetectedError,
  UnauthorizedError,
} from './errors.js';
import { GraphQLPlayerokTransport } from './graphql-transport.js';
import { MockPlayerokTransport, type MockTransportSeed } from './mock-transport.js';
import type { ContractIssue } from './schemas.js';
import { emptyRequestStats } from './transport.js';
import type {
  BinaryUpload,
  CreateItemParams,
  GetDealsParams,
  GetMyItemsParams,
  GetReviewsParams,
  PlayerokTransport,
  RequestStats,
  RequestWithdrawalParams,
  TransportDiagnostics,
  UpdateItemParams,
} from './transport.js';

export interface PlayerokServiceConfig {
  dryRun?: boolean;
  transport?: PlayerokTransport;
  mockSeed?: MockTransportSeed;
  enableMaintenanceLoops?: boolean;
}

const EVENT_TYPE_TO_CORDIS: Record<EventTypes, keyof import('cordis').Events> = {
  [EventTypes.CHAT_INITIALIZED]: 'playerok/chat-initialized',
  [EventTypes.NEW_MESSAGE]: 'playerok/new-message',
  [EventTypes.NEW_DEAL]: 'playerok/new-deal',
  [EventTypes.NEW_REVIEW]: 'playerok/new-review',
  [EventTypes.DEAL_CONFIRMED]: 'playerok/deal-confirmed',
  [EventTypes.DEAL_CONFIRMED_AUTOMATICALLY]: 'playerok/deal-confirmed-automatically',
  [EventTypes.DEAL_ROLLED_BACK]: 'playerok/deal-rolled-back',
  [EventTypes.DEAL_HAS_PROBLEM]: 'playerok/deal-has-problem',
  [EventTypes.DEAL_PROBLEM_RESOLVED]: 'playerok/deal-problem-resolved',
  [EventTypes.DEAL_STATUS_CHANGED]: 'playerok/deal-status-changed',
  [EventTypes.ITEM_PAID]: 'playerok/item-paid',
  [EventTypes.ITEM_SENT]: 'playerok/item-sent',
};

const SERIAL_EVENTS = new Set<keyof import('cordis').Events>([
  'playerok/new-deal',
  'playerok/item-paid',
]);

/**
 * Нормализация списка провайдеров antibot из конфигурации: trim, нижний регистр и
 * дедупликация с сохранением порядка — порядок в списке задаёт приоритет цепочки.
 * Неизвестные имена не отбрасываем: менеджер сам предупредит о них в логе, а тихая
 * потеря провайдера из-за опечатки хуже, чем warn при старте.
 */
function normalizeAntibotProviders(value: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value) {
    const name = raw.trim().toLowerCase();
    if (name === '' || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

export class PlayerokService extends Service {
  static provide = 'playerok';
  static inject = ['storage'];

  public readonly isDryRun: boolean;
  public transport: PlayerokTransport;
  public account: AccountInfo | null = null;
  public setupProblem: SetupProblem | null = null;

  private readonly log;
  private readonly customTransport: boolean;
  private unsubscribeFn: (() => void) | null = null;
  private listeningPromise: Promise<void> | null = null;
  private readonly chatCache = new Map<string, Chat>();

  constructor(ctx: Context, config: PlayerokServiceConfig = {}) {
    super(ctx, 'playerok');
    this.log = ctx.logger('playerok');
    this.isDryRun = Boolean(config.dryRun);
    this.customTransport = Boolean(config.transport);

    if (config.transport) {
      this.transport = config.transport;
    } else if (this.isDryRun) {
      this.transport = new MockPlayerokTransport(config.mockSeed);
    } else {
      this.transport = this.buildLiveTransport();
    }

    if (config.enableMaintenanceLoops !== false) {
      safeInterval(
        ctx,
        async () => {
          if (this.account) await this.transport.refreshSession?.();
        },
        5 * 60 * 1000,
        'playerok:refreshSession',
      );

      safeInterval(
        ctx,
        async () => {
          if (this.account) await this.refreshAccount();
        },
        30 * 60 * 1000,
        'playerok:refreshAccount',
      );

      safeInterval(
        ctx,
        async () => {
          if (this.account) await this.checkBanned();
        },
        15 * 60 * 1000,
        'playerok:checkBanned',
      );
    }

    ctx.effect(() => {
      return async () => {
        await this.stopListening();
        await this.transport.close();
      };
    }, 'playerok:lifecycle');
  }

  private buildLiveTransport(): GraphQLPlayerokTransport {
    const apiCfg = this.ctx.storage.getConfig().playerok.api;
    const antibotCfg = apiCfg.antibot;
    const providers = normalizeAntibotProviders(antibotCfg.providers);
    return new GraphQLPlayerokTransport({
      cookies: apiCfg.cookies,
      proxy: apiCfg.proxy || undefined,
      timeoutMs: apiCfg.requests_timeout * 1000,
      logger: this.log,
      onCookiesUpdated: (header, names) => {
        this.persistUpdatedCookies(header, names);
      },
      // Контролируемый обход DDoS-Guard: тот же конфиг, что и у мастеров настройки
      // (playerok.api.antibot). Прокси уходит в spawn, чтобы exit-IP sidecar
      // совпадал с exit-IP браузера. Провайдеры и их настройки обязаны доезжать
      // до менеджера целиком: иначе всё, что выбрано в мастере, живёт только в
      // settings.yaml и в бою не применяется.
      antibot: {
        enabled: antibotCfg.enabled,
        mode: antibotCfg.mode,
        ...(providers.length > 0 ? { providers } : {}),
        // 0 в конфиге — «пробовать всех провайдеров цепочки» (контракт адаптера).
        ...(antibotCfg.max_attempts > 0 ? { maxAttempts: antibotCfg.max_attempts } : {}),
        browser: {
          enabled: antibotCfg.browser.enabled,
          chromePath: antibotCfg.browser.chrome.trim() || undefined,
        },
        flaresolverr: {
          enabled: antibotCfg.flaresolverr.enabled,
          url: antibotCfg.flaresolverr.url.trim() || undefined,
        },
        pythonPath: antibotCfg.python || undefined,
        impersonate: antibotCfg.impersonate || undefined,
        proxy: apiCfg.proxy || null,
        port: antibotCfg.port,
        timeoutMs: apiCfg.requests_timeout * 1000,
        logger: this.log,
      },
    });
  }

  /**
   * Сохраняет автоматически обновлённые auth/clearance cookies (`access`, `refresh`, `token`, `cf_clearance`)
   * в `.credentials.yaml`, чтобы сессия не сбрасывалась после перезапуска.
   * Служебные `__ddg*` обновляются в памяти на каждом запросе, но сами по себе не инициируют запись на диск.
   * Не перезаписывает диск, если cookies заданы через переменную окружения `PKH_PLAYEROK_COOKIES`.
   */
  private persistUpdatedCookies(header: string, names: string[]): void {
    const trimmed = header.trim();
    if (!trimmed) return;
    if (process.env.PKH_PLAYEROK_COOKIES?.trim()) return;
    const hasAuthCookie = names.some(
      (n) => n === 'access' || n === 'refresh' || n === 'token' || n === 'cf_clearance',
    );
    if (!hasAuthCookie) return;
    try {
      const current = this.ctx.storage.getConfig().playerok.api.cookies.trim();
      if (current === trimmed) return;
      this.ctx.storage.updateConfig((cfg) => {
        cfg.playerok.api.cookies = trimmed;
      });
    } catch (err) {
      this.log.warn(
        `Не удалось сохранить обновлённые cookies: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Rebuilds the live GraphQL transport after cookies/proxy were updated in Telegram.
   */
  public async reconfigureTransport(): Promise<void> {
    if (this.isDryRun || this.customTransport) return;
    // Wait for an in-flight subscription so `wasListening` reflects reality.
    if (this.listeningPromise) await this.listeningPromise.catch(() => {});
    const wasListening = Boolean(this.unsubscribeFn);
    await this.stopListening();
    await this.transport.close().catch(() => {});
    this.transport = this.buildLiveTransport();
    if (wasListening) {
      // The old listener chain (WS + timers) died with the old transport; without this the bot
      // silently stops receiving messages and deals after cookies/proxy are changed.
      try {
        await this.startListening();
      } catch (err) {
        this.log.error(
          `Не удалось возобновить прослушивание событий PlayerOK: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Classifies any connectivity or auth issue into a structured SetupProblem
   * so the bot can enter setup mode instead of crashing.
   */
  public async diagnose(): Promise<SetupProblem | null> {
    if (!this.isDryRun && !this.customTransport) {
      const cookies = this.ctx.storage.getConfig().playerok.api.cookies.trim();
      if (!cookies) {
        const problem: SetupProblem = {
          code: 'missing_cookies',
          text: 'Не указаны cookies аккаунта PlayerOK. Укажите их в настройках подключения.',
          transient: false,
        };
        this.setupProblem = problem;
        return problem;
      }
    }

    try {
      const account = await this.transport.getAccount();
      if (account.isBlocked) {
        const problem: SetupProblem = {
          code: 'blocked',
          text: `Аккаунт PlayerOK заблокирован${account.isBlockedFor ? `: ${account.isBlockedFor}` : ''}`,
          transient: false,
        };
        this.setupProblem = problem;
        return problem;
      }
      this.account = account;
      this.setupProblem = null;
      return null;
    } catch (err) {
      let problem: SetupProblem;
      if (err instanceof BotCheckDetectedError) {
        problem = {
          code: 'bot_check',
          text: err.message,
          transient: false,
        };
      } else if (err instanceof UnauthorizedError) {
        problem = {
          code: 'unauthorized',
          text: `Ошибка авторизации PlayerOK: ${err.message}`,
          transient: false,
        };
      } else if (err instanceof AccountBlockedError) {
        problem = {
          code: 'blocked',
          text: err.message,
          transient: false,
        };
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        const transient = /abort|timeout|ECONN|ENOTFOUND|fetch failed|502|503|504/i.test(msg);
        problem = {
          code: transient ? 'network' : 'unknown',
          text: msg,
          transient,
        };
      }
      this.setupProblem = problem;
      return problem;
    }
  }

  public async connect(): Promise<AccountInfo> {
    this.account = await this.transport.getAccount();
    if (this.account.isBlocked) {
      throw new AccountBlockedError(this.account.isBlockedFor);
    }
    this.setupProblem = null;
    this.log.info(
      `Подключен аккаунт PlayerOK: ${this.account.username} (ID: ${this.account.id}, режим: ${this.isDryRun ? 'DRY-RUN' : this.transport.kind})`,
    );
    return this.account;
  }

  public async refreshAccount(): Promise<AccountInfo | null> {
    try {
      this.account = await this.transport.getAccount();
      return this.account;
    } catch (err) {
      this.log.error(`Ошибка при обновлении аккаунта: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  public async checkBanned(): Promise<boolean> {
    if (!this.account) return false;
    try {
      const user = await this.transport.getUser(this.account.id);
      if (user.isBlocked) {
        this.log.error('Аккаунт PlayerOK заблокирован!');
        return true;
      }
      return false;
    } catch (err) {
      this.log.error(`Ошибка проверки блокировки: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  public async startListening(): Promise<void> {
    if (this.unsubscribeFn) return;
    this.listeningPromise ??= this.beginListening().finally(() => {
      this.listeningPromise = null;
    });
    await this.listeningPromise;
  }

  private async beginListening(): Promise<void> {
    if (!this.account) {
      await this.connect();
    }
    const transport = this.transport;
    const unsubscribe = await transport.subscribe(async (event) => {
      await this.dispatchEvent(event);
    });
    if (this.transport !== transport) {
      // The transport was rebuilt while we were subscribing — never keep a stale listener.
      unsubscribe();
      return;
    }
    this.unsubscribeFn = unsubscribe;
    this.log.info('Слушатель событий PlayerOK запущен');
  }

  public async stopListening(): Promise<void> {
    if (this.unsubscribeFn) {
      this.unsubscribeFn();
      this.unsubscribeFn = null;
    }
  }

  public async dispatchEvent(event: PlayerokEvent): Promise<void> {
    const cordisEvent = EVENT_TYPE_TO_CORDIS[event.type];
    if (!cordisEvent) return;
    const hooks = [...(this.ctx.events._hooks[cordisEvent] ?? [])];

    const runHook = async (hook: (typeof hooks)[number]) => {
      if (hook.removed) return;
      try {
        await hook.callback(event);
      } catch (err) {
        this.log.error(
          `Ошибка в обработчике события ${String(cordisEvent)}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    if (SERIAL_EVENTS.has(cordisEvent)) {
      for (const hook of hooks) {
        await runHook(hook);
      }
      return;
    }

    await Promise.all(hooks.map(runHook));
  }

  public isSupportOrSystemChat(chatId: string): boolean {
    if (!this.account) return false;
    return chatId === this.account.supportChatId || chatId === this.account.systemChatId;
  }

  public getChatOtherUser(chat: Chat): UserProfile | null {
    const myId = this.account?.id;
    return chat.users.find((u) => u.id !== myId) ?? chat.users[0] ?? null;
  }

  public getDealUsername(event: Pick<DealEvent, 'deal' | 'chat'>): string | null {
    return event.deal.user?.username || this.getChatOtherUser(event.chat)?.username || null;
  }

  private lastSendError: unknown = null;

  public getLastSendError(): unknown {
    return this.lastSendError;
  }

  public async sendMessage(
    chatId: string,
    text: string | null | undefined,
    options: {
      images?: BinaryUpload[];
      markChatAsRead?: boolean;
      excludeWatermark?: boolean;
      maxAttempts?: number;
    } = {},
  ): Promise<ChatMessage | null> {
    if (!text && (!options.images || options.images.length === 0)) return null;
    this.lastSendError = null;

    const cfg = this.ctx.storage.getConfig().playerok;
    let finalText = text ?? null;
    if (finalText && cfg.watermark.enabled && cfg.watermark.value && !options.excludeWatermark) {
      finalText += `\n${cfg.watermark.value}`;
    }

    const markChatAsRead = options.markChatAsRead ?? (cfg.keep_unread ? false : cfg.read_chat);
    // createChatMessage is NOT idempotent: a timeout after the server accepted the
    // message would re-send the goods key to the buyer. Retries are opt-in and belong
    // to the persistent retry queue, which knows the deal/rule it is retrying.
    const attempts = Math.max(1, options.maxAttempts ?? 1);
    let lastError: unknown;

    for (let i = 0; i < attempts; i++) {
      try {
        const res = await this.transport.sendMessage({
          chatId,
          text: finalText,
          images: options.images,
          markChatAsRead,
        });
        this.lastSendError = null;
        return res;
      } catch (err) {
        lastError = err;
        this.lastSendError = err;
        // Permanent auth / anti-bot failures are not fixed by hammering the API again.
        if (err instanceof UnauthorizedError || err instanceof BotCheckDetectedError) break;
      }
    }

    this.log.error(
      `Не удалось отправить сообщение в чат ${chatId}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
    return null;
  }

  public async getMyItems(params: GetMyItemsParams = {}): Promise<MyItem[]> {
    const statuses = params.statuses ?? [ItemStatuses.APPROVED];
    const requestedCount = params.count ?? -1;
    const result: ItemProfile[] = [];
    let cursor: string | null | undefined = params.afterCursor;

    try {
      while (true) {
        const page = await this.transport.getMyItems({
          ...params,
          statuses,
          afterCursor: cursor,
          count: requestedCount !== -1 ? requestedCount : 24,
        });
        for (const item of page.items) {
          result.push(item);
          if (requestedCount !== -1 && result.length >= requestedCount) {
            return result;
          }
        }
        if (!page.pageInfo.hasNextPage || !page.pageInfo.endCursor) {
          break;
        }
        cursor = page.pageInfo.endCursor;
      }

      if (requestedCount === -1) {
        this.ctx.storage.set('saved_items', result);
      }
      return result;
    } catch (err) {
      const cached = this.ctx.storage.get<ItemProfile[]>('saved_items');
      const filtered = cached.filter((it) => !statuses || (it.status && statuses.includes(it.status)));
      if (filtered.length > 0) {
        this.log.warn('Использован кэш saved_items из-за ошибки получения списка товаров');
        return requestedCount !== -1 ? filtered.slice(0, requestedCount) : filtered;
      }
      throw err;
    }
  }

  public async getChat(chatId: string, useCache = true): Promise<Chat> {
    if (useCache && this.chatCache.has(chatId)) {
      return this.chatCache.get(chatId)!;
    }
    const chat = await this.transport.getChat(chatId);
    this.chatCache.set(chatId, chat);
    return chat;
  }

  public getChats(count = 24, afterCursor?: string | null): Promise<PaginatedList<Chat>> {
    return this.transport.getChats(count, afterCursor);
  }

  public getChatMessages(chatId: string, count = 24): Promise<ChatMessage[]> {
    return this.transport.getChatMessages(chatId, count);
  }

  public async getChatMessagesPage(
    chatId: string,
    count = 24,
    afterCursor?: string | null,
  ): Promise<PaginatedList<ChatMessage>> {
    if (this.transport.getChatMessagesPage) {
      return this.transport.getChatMessagesPage(chatId, count, afterCursor);
    }
    const items = await this.transport.getChatMessages(chatId, count);
    return { items, pageInfo: { hasNextPage: false, endCursor: null } };
  }

  public markChatAsRead(chatId: string): Promise<void> {
    return this.transport.markChatAsRead(chatId);
  }

  public downloadFile(url: string): Promise<Buffer> {
    return this.transport.downloadFile(url);
  }

  public getItem(ref: { id?: string; slug?: string }): Promise<MyItem> {
    return this.transport.getItem(ref);
  }

  public getItemPriorityStatuses(itemId: string, rawPrice: number): Promise<ItemPriorityStatus[]> {
    return this.transport.getItemPriorityStatuses(itemId, rawPrice);
  }

  public increaseItemPriorityStatus(itemId: string, priorityStatusId: string): Promise<MyItem> {
    return this.transport.increaseItemPriorityStatus(itemId, priorityStatusId);
  }

  public publishItem(itemId: string, priorityStatusId: string): Promise<MyItem> {
    return this.transport.publishItem(itemId, priorityStatusId);
  }

  public createItem(params: CreateItemParams): Promise<MyItem> {
    return this.transport.createItem(params);
  }

  public updateItem(itemId: string, params: UpdateItemParams): Promise<MyItem> {
    return this.transport.updateItem(itemId, params);
  }

  public removeItem(itemId: string): Promise<boolean> {
    return this.transport.removeItem(itemId);
  }

  public getDeals(params?: GetDealsParams): Promise<PaginatedList<ItemDeal>> {
    return this.transport.getDeals(params);
  }

  public getDeal(dealId: string): Promise<ItemDeal> {
    return this.transport.getDeal(dealId);
  }

  public updateDeal(dealId: string, status: ItemDealStatuses): Promise<ItemDeal> {
    return this.transport.updateDeal(dealId, status);
  }

  public reportDealProblem(dealId: string, description: string, problemTypeId: string): Promise<ItemDeal> {
    return this.transport.reportDealProblem(dealId, description, problemTypeId);
  }

  public getReviews(params?: GetReviewsParams): Promise<PaginatedList<Review>> {
    return this.transport.getReviews(params);
  }

  public getTransactions(count = 24, afterCursor?: string | null): Promise<PaginatedList<Transaction>> {
    return this.transport.getTransactions(count, afterCursor);
  }

  public getSbpBankMembers(): Promise<SbpBankMember[]> {
    return this.transport.getSbpBankMembers();
  }

  public getVerifiedCards(): Promise<VerifiedCard[]> {
    return this.transport.getVerifiedCards();
  }

  public requestWithdrawal(params: RequestWithdrawalParams): Promise<Transaction> {
    return this.transport.requestWithdrawal(params);
  }

  public removeTransaction(transactionId: string): Promise<Transaction> {
    return this.transport.removeTransaction(transactionId);
  }

  /**
   * Recent response-contract issues reported by the transport.
   *
   * Empty when the active transport does not validate payloads (the mock transport)
   * or when no field drift has been observed yet.
   */
  public getContractIssues(): ContractIssue[] {
    return this.transport.getContractIssues?.() ?? [];
  }

  /**
   * Outbound observability: requests per operation, failures per class, latency
   * and the live throttle state. Zeroed when the active transport does not
   * instrument itself (the mock used by `--dry-run` and tests).
   */
  public getRequestStats(): RequestStats {
    return this.transport.getRequestStats?.() ?? emptyRequestStats();
  }

  public getDiagnostics(): TransportDiagnostics {
    return (
      this.transport.getDiagnostics?.() ?? {
        wsState: 'down',
        safeReadOnly: false,
        driftEventsTotal: 0,
        antibot: null,
      }
    );
  }

  public isSafeReadOnly(): boolean {
    return this.getDiagnostics().safeReadOnly;
  }
}

declare module 'cordis' {
  interface Context {
    playerok: PlayerokService;
  }
}
