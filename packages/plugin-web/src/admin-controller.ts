import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Logger } from 'cordis';
import {
  BotConfigSchema,
  CustomCommandsSchema,
  exportConfigJsonSchema,
  FastReplySchema,
  GameCategoryDataFieldTypes,
  isProxyValid,
  isTgTokenValid,
  ItemDealStatuses,
  ItemStatuses,
  listConfigFieldMeta,
  MessageTemplateSchema,
  normalizeCustomApiUrl,
  type AutoDeliveryRule,
  type ChatAdminMetaMap,
  type ConfigProvenanceEntry,
  type Context,
  type CustomCommandsSettings,
  type DataField,
  type FastReply,
  type MessagesSettings,
  type MyItem,
} from '@pkh/core';
import type { BinaryUpload } from '@pkh/adapter';
import {
  collectAdminChatDetail,
  collectAdminChats,
  invalidateAdminChatCache,
  isAdminChatReadOnly,
  isValidChatColor,
  notifyAdminChatRead,
  notifyAdminChatSent,
} from './admin-chats.js';
import { safeEqual } from './auth.js';
import type { WebNavItemView } from './ui-theme.js';

export interface AdminPluginItem {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  error?: string;
}

export interface AdminDeliveryRuleItem {
  index: number;
  label: string;
  piece: boolean;
  stock: number;
  reserved: number;
  hasMessage: boolean;
}

export interface AdminTelegramConnectionView {
  enabled: boolean;
  hasToken: boolean;
  hasProxy: boolean;
  customApiUrl: string;
  hasPassword: boolean;
  notificationChatId: string;
  signedUsers: number[];
  ownerCode: string | null;
  ownerLink: string | null;
  botUsername: string | null;
  botRunning: boolean;
  lastError: string | null;
  lockedFields: {
    enabled?: string;
    token?: string;
    proxy?: string;
    customApiUrl?: string;
  };
}

export interface AdminStateSnapshot {
  csrfToken: string;
  plugins: AdminPluginItem[];
  blacklist: Array<{ username: string; reason: string }>;
  deliveryRules: AdminDeliveryRuleItem[];
  queue: { pending: number; paused?: number; dead: number; total: number; queuePaused?: boolean } | null;
  toggles: Record<string, boolean>;
  reviewRatings: number[];
  navItems: WebNavItemView[];
  unreadChatsCount: number;
  telegram: AdminTelegramConnectionView;
  watermark: { enabled: boolean; value: string };
  messages: MessagesSettings;
  customCommands: CustomCommandsSettings;
  fastReplies: FastReply[];
  storageBackend: string;
  logFormat: string;
  configSchema?: Record<string, unknown>;
  configProvenance?: ConfigProvenanceEntry[];
}

export interface AdminActionResult {
  status: number;
  body: Record<string, unknown>;
}

const MAX_ADMIN_BODY_BYTES = 64 * 1024;
const MAX_ITEMS_IMPORT_BYTES = 2 * 1024 * 1024;
const MAX_CHAT_SEND_BYTES = 8 * 1024 * 1024;
const MAX_ITEM_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_CHAT_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);
const CHAT_ID_PATTERN = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

interface TelegramServiceAdminLike {
  bot: unknown | null;
  username: string | null;
  isRunning?: boolean;
  lastError?: string | null;
}

function isCustomApiUrlValid(value: string): boolean {
  return /^https?:\/\/\S+$/i.test(value);
}

function isTelegramProxyValid(value: string): boolean {
  return isProxyValid(value) || /^https?:\/\/\S+$/i.test(value);
}

function envLockName(envVar: string): string | undefined {
  return process.env[envVar]?.trim() ? envVar : undefined;
}

type ToggleKey =
  | 'telegram_enabled'
  | 'watermark_enabled'
  | 'keep_unread'
  | 'auto_restore_sold'
  | 'auto_restore_expired'
  | 'auto_complete'
  | 'auto_bump'
  | 'blacklist_auto_refund'
  | 'notifications'
  | 'strict_plugin_integrity';

function readJsonBody(req: IncomingMessage, maxBytes = MAX_ADMIN_BODY_BYTES): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        reject(new Error('Превышен максимальный размер тела запроса'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        const parsed = text ? JSON.parse(text) : {};
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('Ожидается JSON-объект'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('Некорректный JSON в теле запроса'));
      }
    });
    req.on('error', reject);
  });
}

function ruleLabel(rule: AutoDeliveryRule): string {
  if (rule.keyphrases?.length) return rule.keyphrases.join(', ');
  if (rule.items?.length) return rule.items.map((i) => i.name || i.id).join(', ');
  return 'Без названия';
}

interface RetryQueueAdminLike {
  getStats?: (detailed?: boolean) => {
    pending: number;
    paused?: number;
    dead: number;
    total: number;
    queuePaused?: boolean;
  };
  list?: (status?: 'pending' | 'processing' | 'paused' | 'dead') => unknown[];
  isQueuePaused?: () => boolean;
  pauseQueue?: () => Promise<boolean>;
  resumeQueue?: () => Promise<boolean>;
  pauseTask?: (taskId: string) => Promise<boolean>;
  resumeTask?: (taskId: string) => Promise<boolean>;
  runTaskNow?: (taskId: string) => Promise<{ ok: boolean; status: string }>;
  updateTask?: (
    taskId: string,
    patch: { maxAttempts?: number; delaySeconds?: number },
  ) => Promise<unknown>;
  removeTask?: (taskId: string) => Promise<boolean>;
  pauseAll?: () => Promise<number>;
  resumeAll?: () => Promise<number>;
  retryAllDead?: () => Promise<number>;
  clearDead?: () => Promise<number>;
  clearPending?: () => Promise<number>;
  clearAll?: () => Promise<number>;
  processDue?: () => Promise<{ succeeded: number; rescheduled: number; deadLettered: number }>;
}

/**
 * CSRF-protected administration controller for `/admin` and `POST /api/admin/*`.
 * Allows operators to toggle plugins, manage blacklist & auto-delivery rules,
 * recover/clear Dead-Letter Queue tasks, and switch automation flags from the browser.
 */
export class WebAdminController {
  public readonly csrfToken: string;

  constructor(
    private readonly ctx: Context,
    private readonly log: Logger,
  ) {
    this.csrfToken = crypto.randomBytes(24).toString('base64url');
  }

  public verifyCsrf(req: IncomingMessage, body: Record<string, unknown>): boolean {
    const headerToken = req.headers['x-pkh-csrf'];
    const candidate =
      typeof headerToken === 'string' && headerToken.trim()
        ? headerToken.trim()
        : typeof body.csrfToken === 'string'
          ? body.csrfToken.trim()
          : '';
    return candidate.length > 0 && safeEqual(candidate, this.csrfToken);
  }

  private collectTelegramState(): AdminTelegramConnectionView {
    const cfg = this.ctx.storage.getConfig();
    const tgSvc = this.ctx.get('telegram' as keyof Context & string, false) as
      | TelegramServiceAdminLike
      | undefined;
    const access = this.ctx.get('access', false);
    const signedUsers = access ? access.getSignedUsers() : [...cfg.telegram.bot.signed_users];
    const botUsername = tgSvc?.username ?? null;
    const ownerCode = signedUsers.length === 0 && access ? access.getOwnerCode() : null;
    const ownerLink =
      ownerCode && botUsername ? `https://t.me/${botUsername}?start=owner_${ownerCode}` : null;

    return {
      enabled: cfg.telegram.enabled,
      hasToken: Boolean(cfg.telegram.api.token.trim()),
      hasProxy: Boolean(cfg.telegram.api.proxy.trim()),
      customApiUrl: cfg.telegram.api.custom_api_url,
      hasPassword: Boolean(cfg.telegram.bot.password),
      notificationChatId: String(cfg.playerok.notifications.chat_id ?? ''),
      signedUsers,
      ownerCode,
      ownerLink,
      botUsername,
      botRunning: Boolean(tgSvc?.isRunning),
      lastError: tgSvc?.lastError ?? null,
      lockedFields: {
        enabled: envLockName('PKH_TELEGRAM_ENABLED'),
        token: envLockName('PKH_TELEGRAM_TOKEN'),
        proxy: envLockName('PKH_TELEGRAM_PROXY'),
        customApiUrl: envLockName('PKH_TELEGRAM_API_URL'),
      },
    };
  }

  public collectState(): AdminStateSnapshot {
    const cfg = this.ctx.storage.getConfig();
    const plugins: AdminPluginItem[] = this.ctx.plugins.list().map((p) => ({
      id: p.id,
      name: p.meta.name,
      version: p.meta.version,
      enabled: p.enabled,
      error: p.error,
    }));

    const blSvc = this.ctx.get('blacklist', false);
    const blacklist = blSvc
      ? blSvc.list().map((e) => ({ username: e.username, reason: e.reason ?? '' }))
      : Object.entries(this.ctx.storage.getBlacklist().users).map(([username, entry]) => ({
          username,
          reason: entry.reason ?? '',
        }));

    const deliveryRules: AdminDeliveryRuleItem[] = this.ctx.storage
      .getAutoDeliveries()
      .map((r, index) => ({
        index,
        label: ruleLabel(r),
        piece: Boolean(r.piece),
        stock: r.goods?.length ?? 0,
        reserved: r.reserved?.length ?? 0,
        hasMessage: Boolean(r.message && r.message.length > 0),
      }));

    const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
      | RetryQueueAdminLike
      | undefined;
    const rawQueue = rq?.getStats ? rq.getStats(true) : null;
    const pausedCount = rq?.list ? rq.list('paused').length : 0;
    const queue = rawQueue
      ? {
          pending: rawQueue.pending,
          paused: rawQueue.paused ?? pausedCount,
          dead: rawQueue.dead,
          total: rawQueue.total,
          queuePaused: Boolean(rawQueue.queuePaused ?? rq?.isQueuePaused?.()),
        }
      : null;

    return {
      csrfToken: this.csrfToken,
      plugins,
      blacklist,
      deliveryRules,
      queue,
      toggles: {
        telegram_enabled: cfg.telegram.enabled,
        watermark_enabled: cfg.playerok.watermark.enabled,
        keep_unread: cfg.playerok.keep_unread,
        auto_restore_sold: cfg.playerok.auto_restore_items.sold,
        auto_restore_expired: cfg.playerok.auto_restore_items.expired,
        auto_complete: cfg.playerok.auto_complete_deals.enabled,
        auto_bump: cfg.playerok.auto_bump_items.enabled,
        blacklist_auto_refund: cfg.playerok.blacklist.auto_refund,
        notifications: cfg.playerok.notifications.enabled,
        strict_plugin_integrity: cfg.plugins.strict_integrity,
      },
      reviewRatings: Array.isArray(cfg.playerok.notifications.review_ratings)
        ? [...cfg.playerok.notifications.review_ratings]
        : [1, 2, 3, 4, 5],
      navItems: (this.ctx.get('extensions', false)?.listWebNavItems() ?? []).map((item) => ({
        pluginId: item.pluginId,
        id: item.id,
        label: item.label,
        href: item.href ?? `/ext/${encodeURIComponent(item.pluginId)}/${encodeURIComponent(item.id)}`,
        icon: item.icon,
      })),
      unreadChatsCount: this.ctx.get('playerok', false)?.account?.unreadChatsCounter ?? 0,
      telegram: this.collectTelegramState(),
      watermark: {
        enabled: cfg.playerok.watermark.enabled,
        value: cfg.playerok.watermark.value,
      },
      messages: this.ctx.storage.getMessages(),
      customCommands: this.ctx.storage.getCustomCommands(),
      fastReplies: this.ctx.storage.getFastReplies(),
      storageBackend: cfg.storage.backend,
      logFormat: cfg.logs.format,
      configSchema: exportConfigJsonSchema(),
      configProvenance: this.ctx.storage.configManager?.getConfigProvenance?.() ?? [],
    };
  }

  public async collectChats(url: URL): Promise<Awaited<ReturnType<typeof collectAdminChats>>> {
    return collectAdminChats(this.ctx, {
      q: url.searchParams.get('q') ?? '',
      filter: url.searchParams.get('filter') ?? 'all',
      color: url.searchParams.get('color') ?? '',
      refresh: url.searchParams.get('refresh') === '1',
      cursor: url.searchParams.get('cursor') ?? '',
    });
  }

  public async collectChatMessages(
    url: URL,
  ): Promise<Awaited<ReturnType<typeof collectAdminChatDetail>>> {
    const chatId = (url.searchParams.get('chatId') ?? '').trim();
    if (!chatId) {
      return { ok: false, error: 'Не указан идентификатор чата (chatId)' };
    }
    const rawCount = Number(url.searchParams.get('count') ?? 24);
    const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(24, Math.trunc(rawCount))) : 24;
    const refresh = url.searchParams.get('refresh') === '1';
    const cursor = (url.searchParams.get('cursor') ?? '').trim();
    const markRead = url.searchParams.get('markRead') === '1';
    const detail = await collectAdminChatDetail(this.ctx, chatId, count, refresh, cursor || undefined);
    if (markRead && detail.ok && detail.chat) {
      const playerok = this.ctx.get('playerok', false);
      const keepUnread = this.ctx.storage.getConfig().playerok.keep_unread;
      if (playerok?.account && !keepUnread && detail.chat.unreadCount > 0) {
        await playerok.markChatAsRead(chatId).catch(() => {});
      }
      notifyAdminChatRead(this.ctx, chatId, true);
      detail.chat.unreadCount = 0;
    }
    return detail;
  }

  public async handlePost(req: IncomingMessage, pathname: string): Promise<AdminActionResult> {
    const maxBody =
      pathname === '/api/admin/items/import'
        ? MAX_ITEMS_IMPORT_BYTES
        : pathname === '/api/admin/chats/send'
          ? MAX_CHAT_SEND_BYTES
          : MAX_ADMIN_BODY_BYTES;
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req, maxBody);
    } catch (err) {
      return { status: 400, body: { ok: false, error: err instanceof Error ? err.message : String(err) } };
    }

    if (!this.verifyCsrf(req, body)) {
      return { status: 403, body: { ok: false, error: 'Недействительный CSRF-токен' } };
    }

    const audit = this.ctx.get('audit', false);

    if (pathname === '/api/admin/plugins/toggle') {
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const rec = id ? this.ctx.plugins.get(id) : undefined;
      if (!rec) {
        return { status: 404, body: { ok: false, error: `Плагин «${id}» не найден` } };
      }
      const nextEnabled = !rec.enabled;
      const changed = nextEnabled
        ? await this.ctx.plugins.enable(id)
        : await this.ctx.plugins.disable(id);
      audit?.record({
        action: 'admin.plugin.toggle',
        actor: 'system',
        outcome: changed ? 'ok' : 'failed',
        title: `Плагин ${id}: ${nextEnabled ? 'включён' : 'отключён'}`,
        details: { id, enabled: nextEnabled },
      });
      return {
        status: changed ? 200 : 500,
        body: { ok: changed, id, enabled: this.ctx.plugins.get(id)?.enabled ?? false },
      };
    }

    if (pathname === '/api/admin/blacklist/add') {
      const username = typeof body.username === 'string' ? body.username.trim() : '';
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
      if (!username) {
        return { status: 400, body: { ok: false, error: 'Укажите никнейм пользователя' } };
      }
      const blSvc = this.ctx.get('blacklist', false);
      if (blSvc) {
        blSvc.add(username, reason || undefined);
      } else {
        this.ctx.storage.update('blacklist', (cur: { users: Record<string, { reason?: string; addedAt: string }> }) => {
          cur.users[username.toLowerCase()] = { reason: reason || undefined, addedAt: new Date().toISOString() };
        });
      }
      audit?.record({
        action: 'admin.blacklist.add',
        actor: 'system',
        title: `Добавлен в ЧС: ${username}`,
        details: { username, reason },
      });
      return { status: 200, body: { ok: true, username } };
    }

    if (pathname === '/api/admin/blacklist/remove') {
      const username = typeof body.username === 'string' ? body.username.trim() : '';
      if (!username) {
        return { status: 400, body: { ok: false, error: 'Укажите никнейм пользователя' } };
      }
      const blSvc = this.ctx.get('blacklist', false);
      const removed = blSvc
        ? blSvc.remove(username)
        : (() => {
            let existed = false;
            this.ctx.storage.update('blacklist', (cur: { users: Record<string, unknown> }) => {
              const key = username.toLowerCase();
              if (key in cur.users) {
                delete cur.users[key];
                existed = true;
              }
            });
            return existed;
          })();
      audit?.record({
        action: 'admin.blacklist.remove',
        actor: 'system',
        outcome: removed ? 'ok' : 'skipped',
        title: `Удалён из ЧС: ${username}`,
        details: { username },
      });
      return { status: 200, body: { ok: true, removed, username } };
    }

    if (pathname === '/api/admin/delivery-rules/add') {
      const keyphrase = typeof body.keyphrase === 'string' ? body.keyphrase.trim() : '';
      const piece = Boolean(body.piece);
      const messageRaw = typeof body.message === 'string' ? body.message : '';
      const goodsRaw = typeof body.goods === 'string' ? body.goods : '';
      if (!keyphrase) {
        return { status: 400, body: { ok: false, error: 'Укажите ключевую фразу товара' } };
      }
      const rule: AutoDeliveryRule = piece
        ? {
            keyphrases: [keyphrase],
            piece: true,
            goods: goodsRaw
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean),
          }
        : {
            keyphrases: [keyphrase],
            piece: false,
            message: messageRaw
              .split(/\r?\n/)
              .map((line) => line.trimEnd())
              .filter(Boolean),
          };
      const updated = this.ctx.storage.update<AutoDeliveryRule[]>('auto_deliveries', (list) => {
        list.push(rule);
      });
      audit?.record({
        action: 'admin.delivery.add',
        actor: 'system',
        title: `Добавлено правило авто-выдачи: ${keyphrase}`,
        details: { keyphrase, piece, count: updated.length },
      });
      return { status: 200, body: { ok: true, count: updated.length } };
    }

    if (pathname === '/api/admin/delivery-rules/restock') {
      const index = Number(body.index);
      const goodsRaw = typeof body.goods === 'string' ? body.goods : '';
      const lines = goodsRaw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (!Number.isInteger(index) || index < 0 || lines.length === 0) {
        return { status: 400, body: { ok: false, error: 'Укажите индекс правила и хотя бы один ключ' } };
      }
      let added = 0;
      await this.ctx.storage.runExclusive('auto_deliveries', () => {
        this.ctx.storage.update<AutoDeliveryRule[]>('auto_deliveries', (list) => {
          const target = list[index];
          if (!target || !target.piece) return;
          if (!target.goods) target.goods = [];
          target.goods.push(...lines);
          added = lines.length;
        });
      });
      if (added === 0) {
        return { status: 404, body: { ok: false, error: 'Поштучное правило не найдено' } };
      }
      audit?.record({
        action: 'admin.delivery.restock',
        actor: 'system',
        title: `Пополнен сток правила #${index + 1} (+${added})`,
        details: { index, added },
      });
      return { status: 200, body: { ok: true, added } };
    }

    if (pathname === '/api/admin/delivery-rules/delete') {
      const index = Number(body.index);
      if (!Number.isInteger(index) || index < 0) {
        return { status: 400, body: { ok: false, error: 'Некорректный индекс правила' } };
      }
      let removed = false;
      await this.ctx.storage.runExclusive('auto_deliveries', () => {
        this.ctx.storage.update<AutoDeliveryRule[]>('auto_deliveries', (list) => {
          if (index < list.length) {
            list.splice(index, 1);
            removed = true;
          }
        });
      });
      if (!removed) {
        return { status: 404, body: { ok: false, error: 'Правило не найдено' } };
      }
      audit?.record({
        action: 'admin.delivery.delete',
        actor: 'system',
        title: `Удалено правило авто-выдачи #${index + 1}`,
        details: { index },
      });
      return { status: 200, body: { ok: true } };
    }

    if (pathname === '/api/admin/retry-queue/recover') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      if (!rq) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const recovered = rq.retryAllDead ? await rq.retryAllDead() : 0;
      const run = rq.processDue ? await rq.processDue() : null;
      audit?.record({
        action: 'admin.queue.recover',
        actor: 'system',
        title: `Восстановлено задач DLQ: ${recovered}`,
        details: { recovered, run },
      });
      return { status: 200, body: { ok: true, recovered, run } };
    }

    if (pathname === '/api/admin/retry-queue/purge-dlq') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      if (!rq?.clearDead) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const cleared = await rq.clearDead();
      audit?.record({
        action: 'admin.queue.purge',
        actor: 'system',
        title: `Очищено задач DLQ: ${cleared}`,
        details: { cleared },
      });
      return { status: 200, body: { ok: true, cleared } };
    }

    if (pathname === '/api/admin/retry-queue/pause-queue') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      if (!rq?.pauseQueue) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      await rq.pauseQueue();
      audit?.record({
        action: 'admin.queue.pause',
        actor: 'system',
        title: 'Очередь повторов поставлена на паузу',
      });
      return { status: 200, body: { ok: true, queuePaused: true } };
    }

    if (pathname === '/api/admin/retry-queue/resume-queue') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      if (!rq?.resumeQueue) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      await rq.resumeQueue();
      audit?.record({
        action: 'admin.queue.resume',
        actor: 'system',
        title: 'Обработка очереди повторов возобновлена',
      });
      return { status: 200, body: { ok: true, queuePaused: false } };
    }

    if (pathname === '/api/admin/retry-queue/process-now') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      if (!rq?.processDue) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const run = await rq.processDue();
      return { status: 200, body: { ok: true, run } };
    }

    if (pathname === '/api/admin/retry-queue/pause-all') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      if (!rq?.pauseAll) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const paused = await rq.pauseAll();
      audit?.record({
        action: 'admin.queue.pause_all',
        actor: 'system',
        title: `Поставлено на паузу задач: ${paused}`,
        details: { paused },
      });
      return { status: 200, body: { ok: true, paused } };
    }

    if (pathname === '/api/admin/retry-queue/resume-all') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      if (!rq?.resumeAll) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const resumed = await rq.resumeAll();
      audit?.record({
        action: 'admin.queue.resume_all',
        actor: 'system',
        title: `Возобновлено задач: ${resumed}`,
        details: { resumed },
      });
      return { status: 200, body: { ok: true, resumed } };
    }

    if (pathname === '/api/admin/retry-queue/clear-pending') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      if (!rq?.clearPending) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const cleared = await rq.clearPending();
      audit?.record({
        action: 'admin.queue.clear_pending',
        actor: 'system',
        title: `Удалено ожидающих задач: ${cleared}`,
        details: { cleared },
      });
      return { status: 200, body: { ok: true, cleared } };
    }

    if (pathname === '/api/admin/retry-queue/clear-all') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      if (!rq?.clearAll) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const cleared = await rq.clearAll();
      audit?.record({
        action: 'admin.queue.clear_all',
        actor: 'system',
        title: `Очищена вся очередь повторов (${cleared})`,
        details: { cleared },
      });
      return { status: 200, body: { ok: true, cleared } };
    }

    if (pathname === '/api/admin/retry-queue/task/pause') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) return { status: 400, body: { ok: false, error: 'Укажите ID задачи' } };
      if (!rq?.pauseTask) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const changed = await rq.pauseTask(id);
      if (!changed) return { status: 404, body: { ok: false, error: 'Задача не найдена или уже остановлена' } };
      audit?.record({
        action: 'admin.queue.task.pause',
        actor: 'system',
        title: `Задача #${id} поставлена на паузу`,
        details: { id },
      });
      return { status: 200, body: { ok: true, id } };
    }

    if (pathname === '/api/admin/retry-queue/task/resume') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) return { status: 400, body: { ok: false, error: 'Укажите ID задачи' } };
      if (!rq?.resumeTask) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const changed = await rq.resumeTask(id);
      if (!changed) return { status: 404, body: { ok: false, error: 'Задача не найдена или уже активна' } };
      audit?.record({
        action: 'admin.queue.task.resume',
        actor: 'system',
        title: `Задача #${id} возобновлена`,
        details: { id },
      });
      return { status: 200, body: { ok: true, id } };
    }

    if (pathname === '/api/admin/retry-queue/task/run') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) return { status: 400, body: { ok: false, error: 'Укажите ID задачи' } };
      if (!rq?.runTaskNow) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const result = await rq.runTaskNow(id);
      if (result.status === 'not_found') {
        return { status: 404, body: { ok: false, error: 'Задача не найдена' } };
      }
      audit?.record({
        action: 'admin.queue.task.run',
        actor: 'system',
        outcome: result.ok ? 'ok' : 'failed',
        title: `Ручной запуск задачи #${id}: ${result.status}`,
        details: { id, status: result.status },
      });
      return { status: 200, body: { ok: true, id, result } };
    }

    if (pathname === '/api/admin/retry-queue/task/update') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) return { status: 400, body: { ok: false, error: 'Укажите ID задачи' } };
      if (!rq?.updateTask) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const patch: { maxAttempts?: number; delaySeconds?: number } = {};
      if (body.maxAttempts !== undefined && body.maxAttempts !== '') {
        const parsed = Number(body.maxAttempts);
        if (!Number.isFinite(parsed) || parsed < 1 || parsed > 50) {
          return { status: 400, body: { ok: false, error: 'Лимит попыток должен быть от 1 до 50' } };
        }
        patch.maxAttempts = Math.trunc(parsed);
      }
      if (body.delaySeconds !== undefined && body.delaySeconds !== '') {
        const parsed = Number(body.delaySeconds);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 86_400) {
          return { status: 400, body: { ok: false, error: 'Задержка должна быть от 0 до 86400 сек.' } };
        }
        patch.delaySeconds = Math.trunc(parsed);
      }
      if (patch.maxAttempts === undefined && patch.delaySeconds === undefined) {
        return { status: 400, body: { ok: false, error: 'Укажите maxAttempts или delaySeconds' } };
      }
      const updated = await rq.updateTask(id, patch);
      if (!updated) return { status: 404, body: { ok: false, error: 'Задача не найдена' } };
      audit?.record({
        action: 'admin.queue.task.update',
        actor: 'system',
        title: `Обновлены параметры задачи #${id}`,
        details: { id, ...patch },
      });
      return { status: 200, body: { ok: true, id, task: updated } };
    }

    if (pathname === '/api/admin/retry-queue/task/delete') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      if (!id) return { status: 400, body: { ok: false, error: 'Укажите ID задачи' } };
      if (!rq?.removeTask) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const removed = await rq.removeTask(id);
      if (!removed) return { status: 404, body: { ok: false, error: 'Задача не найдена' } };
      audit?.record({
        action: 'admin.queue.task.delete',
        actor: 'system',
        title: `Удалена задача #${id}`,
        details: { id },
      });
      return { status: 200, body: { ok: true, id } };
    }

    if (pathname === '/api/admin/retry-queue/task/force-reissue') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      const id = typeof body.id === 'string' ? body.id.trim() : '';
      const confirmed = body.confirmForce === true;
      if (!id) return { status: 400, body: { ok: false, error: 'Укажите ID задачи' } };
      if (!confirmed) {
        return { status: 400, body: { ok: false, error: 'Требуется явное подтверждение Force Re-issue' } };
      }
      if (!rq?.resumeTask || !rq?.runTaskNow) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      await rq.resumeTask(id);
      const runRes = await rq.runTaskNow(id);
      audit?.record({
        action: 'admin.queue.task.force_reissue',
        actor: 'system',
        outcome: runRes.ok ? 'ok' : 'failed',
        title: `Force Re-issue задачи #${id}`,
        details: { id, status: runRes.status },
      });
      return { status: 200, body: { ok: true, id, run: runRes } };
    }

    if (pathname === '/api/admin/retry-queue/bulk') {
      const rq = this.ctx.get('retryQueue' as keyof Context & string, false) as
        | RetryQueueAdminLike
        | undefined;
      if (!rq) {
        return { status: 503, body: { ok: false, error: 'Сервис очереди повторов не подключён' } };
      }
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).slice(0, 50)
        : [];
      const op = typeof body.op === 'string' ? body.op.trim() : '';
      if (ids.length === 0 || !['resume', 'pause', 'delete'].includes(op)) {
        return { status: 400, body: { ok: false, error: 'Укажите список ids (до 50) и операцию resume|pause|delete' } };
      }
      let affected = 0;
      for (let i = 0; i < ids.length; i++) {
        const id = ids[i];
        const changed =
          op === 'resume'
            ? await rq.resumeTask?.(id)
            : op === 'pause'
              ? await rq.pauseTask?.(id)
              : await rq.removeTask?.(id);
        if (changed) affected += 1;
        if (i + 1 < ids.length) {
          await new Promise((r) => setTimeout(r, 5 + (i % 3) * 5));
        }
      }
      audit?.record({
        action: `admin.queue.bulk.${op}`,
        actor: 'system',
        title: `Массовая операция ${op}: ${affected}/${ids.length}`,
        details: { op, requested: ids.length, affected },
      });
      return { status: 200, body: { ok: true, op, affected } };
    }

    if (pathname === '/api/admin/settings/log-format') {
      const format = body.format === 'json' ? 'json' : body.format === 'text' ? 'text' : null;
      if (!format) {
        return { status: 400, body: { ok: false, error: 'Допустимый формат: text или json' } };
      }
      this.ctx.storage.updateConfig((cfg) => {
        cfg.logs.format = format;
      });
      this.log.info(`Web Admin: формат логов изменён на ${format}`);
      audit?.record({
        action: 'admin.settings.log_format',
        actor: 'system',
        title: `Формат логов: ${format}`,
        details: { format },
      });
      return { status: 200, body: { ok: true, format } };
    }

    if (pathname === '/api/admin/settings/toggle') {
      const key = typeof body.key === 'string' ? (body.key.trim() as ToggleKey) : '';
      if (key === 'telegram_enabled' && envLockName('PKH_TELEGRAM_ENABLED')) {
        return {
          status: 409,
          body: {
            ok: false,
            error: 'Параметр «telegram.enabled» заблокирован переменной окружения PKH_TELEGRAM_ENABLED',
          },
        };
      }
      let nextVal: boolean | null = null;
      this.ctx.storage.updateConfig((cfg) => {
        switch (key) {
          case 'telegram_enabled':
            cfg.telegram.enabled = !cfg.telegram.enabled;
            nextVal = cfg.telegram.enabled;
            break;
          case 'watermark_enabled':
            cfg.playerok.watermark.enabled = !cfg.playerok.watermark.enabled;
            nextVal = cfg.playerok.watermark.enabled;
            break;
          case 'keep_unread':
            cfg.playerok.keep_unread = !cfg.playerok.keep_unread;
            nextVal = cfg.playerok.keep_unread;
            break;
          case 'auto_restore_sold':
            cfg.playerok.auto_restore_items.sold = !cfg.playerok.auto_restore_items.sold;
            nextVal = cfg.playerok.auto_restore_items.sold;
            break;
          case 'auto_restore_expired':
            cfg.playerok.auto_restore_items.expired = !cfg.playerok.auto_restore_items.expired;
            nextVal = cfg.playerok.auto_restore_items.expired;
            break;
          case 'auto_complete':
            cfg.playerok.auto_complete_deals.enabled = !cfg.playerok.auto_complete_deals.enabled;
            nextVal = cfg.playerok.auto_complete_deals.enabled;
            break;
          case 'auto_bump':
            cfg.playerok.auto_bump_items.enabled = !cfg.playerok.auto_bump_items.enabled;
            nextVal = cfg.playerok.auto_bump_items.enabled;
            break;
          case 'blacklist_auto_refund':
            cfg.playerok.blacklist.auto_refund = !cfg.playerok.blacklist.auto_refund;
            nextVal = cfg.playerok.blacklist.auto_refund;
            break;
          case 'notifications':
            cfg.playerok.notifications.enabled = !cfg.playerok.notifications.enabled;
            nextVal = cfg.playerok.notifications.enabled;
            break;
          case 'strict_plugin_integrity':
            cfg.plugins.strict_integrity = !cfg.plugins.strict_integrity;
            nextVal = cfg.plugins.strict_integrity;
            break;
          default:
            break;
        }
      });
      if (nextVal === null) {
        return { status: 400, body: { ok: false, error: `Неизвестный флаг: ${key}` } };
      }
      if (key === 'telegram_enabled') {
        await this.ctx.parallel('telegram/reconfigure');
      }
      this.log.info(`Web Admin: переключён параметр ${key} -> ${String(nextVal)}`);
      audit?.record({
        action: 'admin.settings.toggle',
        actor: 'system',
        title: `Настройка ${key}: ${nextVal ? 'вкл' : 'выкл'}`,
        details: { key, value: nextVal },
      });
      return {
        status: 200,
        body:
          key === 'telegram_enabled'
            ? { ok: true, key, value: nextVal, telegram: this.collectTelegramState() }
            : { ok: true, key, value: nextVal },
      };
    }

    if (pathname === '/api/admin/settings/review-ratings') {
      let nextRatings: number[] = [];
      if (Array.isArray(body.ratings)) {
        const clean = new Set(
          body.ratings
            .map((v) => Number(v))
            .filter((n) => Number.isInteger(n) && n >= 1 && n <= 5),
        );
        nextRatings = [...clean].sort((a, b) => a - b);
        this.ctx.storage.updateConfig((cfg) => {
          cfg.playerok.notifications.review_ratings = nextRatings;
        });
      } else {
        const rating = Number(body.rating);
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
          return {
            status: 400,
            body: { ok: false, error: 'Укажите оценку от 1 до 5 или массив оценок ratings' },
          };
        }
        this.ctx.storage.updateConfig((cfg) => {
          const current = new Set(cfg.playerok.notifications.review_ratings ?? [1, 2, 3, 4, 5]);
          if (current.has(rating)) current.delete(rating);
          else current.add(rating);
          nextRatings = [...current].sort((a, b) => a - b);
          cfg.playerok.notifications.review_ratings = nextRatings;
        });
      }
      this.log.info(
        `Web Admin: обновлены оценки отзывов для уведомлений -> [${nextRatings.join(', ')}]`,
      );
      audit?.record({
        action: 'admin.settings.review_ratings',
        actor: 'system',
        title: `Фильтр отзывов: ${nextRatings.length > 0 ? nextRatings.map((r) => `${r}★`).join(', ') : 'выключен'}`,
        details: { reviewRatings: nextRatings },
      });
      return { status: 200, body: { ok: true, reviewRatings: nextRatings } };
    }

    if (pathname === '/api/admin/telegram/test') {
      const cfg = this.ctx.storage.getConfig();
      const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
      const token = rawToken || cfg.telegram.api.token.trim();
      const rawApiUrl =
        typeof body.customApiUrl === 'string'
          ? body.customApiUrl.trim()
          : cfg.telegram.api.custom_api_url.trim();
      const rawProxy =
        typeof body.proxy === 'string' ? body.proxy.trim() : cfg.telegram.api.proxy.trim();

      if (!token) {
        return {
          status: 400,
          body: { ok: false, error: 'Укажите Bot Token от @BotFather или сохраните его заранее' },
        };
      }
      if (!isTgTokenValid(token)) {
        return {
          status: 400,
          body: {
            ok: false,
            error: 'Некорректный формат Telegram Bot Token (<digits>:<35 символов>)',
          },
        };
      }
      if (rawProxy && !isTelegramProxyValid(rawProxy)) {
        return {
          status: 400,
          body: {
            ok: false,
            error: 'Некорректный формат прокси (ожидается ip:port, user:pass@ip:port или http(s)://...)',
          },
        };
      }
      const normalizedApiUrl = rawApiUrl ? normalizeCustomApiUrl(rawApiUrl) : '';
      if (normalizedApiUrl && !isCustomApiUrlValid(normalizedApiUrl)) {
        return {
          status: 400,
          body: { ok: false, error: 'Telegram API URL должен быть http(s)-адресом без пробелов' },
        };
      }
      if (rawProxy) {
        return {
          status: 200,
          body: {
            ok: true,
            proxyDeferred: true,
            message:
              'Формат токена и прокси корректен. Запрос через прокси проверяется при сохранении и запуске бота.',
          },
        };
      }

      const base = normalizedApiUrl || 'https://api.telegram.org';
      const started = performance.now();
      try {
        const resp = await fetch(`${base}/bot${token}/getMe`, {
          signal: AbortSignal.timeout(8_000),
        });
        const json = (await resp.json()) as {
          ok?: boolean;
          description?: string;
          result?: { id: number; username?: string; first_name?: string };
        };
        const latencyMs = Math.round(performance.now() - started);
        if (json.ok && json.result) {
          return {
            status: 200,
            body: {
              ok: true,
              latencyMs,
              message: `Бот подключён: @${json.result.username ?? json.result.id} (${latencyMs} мс)`,
              bot: {
                id: json.result.id,
                username: json.result.username ?? '',
                firstName: json.result.first_name ?? '',
              },
            },
          };
        }
        return {
          status: 502,
          body: {
            ok: false,
            latencyMs,
            error: json.description || `Telegram API вернул HTTP ${resp.status}`,
          },
        };
      } catch (err) {
        return {
          status: 502,
          body: {
            ok: false,
            error: `Не удалось подключиться к Telegram API: ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }
    }

    if (pathname === '/api/admin/telegram/save') {
      const cfg = this.ctx.storage.getConfig();
      const nextEnabled =
        typeof body.enabled === 'boolean' ? body.enabled : cfg.telegram.enabled;
      const tokenInput = typeof body.token === 'string' ? body.token.trim() : '';
      const clearToken = body.clearToken === true;
      const proxyInput = typeof body.proxy === 'string' ? body.proxy.trim() : '';
      const clearProxy = body.clearProxy === true;
      const hasCustomApiUrl = typeof body.customApiUrl === 'string';
      const customApiUrlRaw = hasCustomApiUrl ? (body.customApiUrl as string).trim() : '';
      const passwordInput = typeof body.password === 'string' ? body.password.trim() : '';
      const clearPassword = body.clearPassword === true;
      const hasChatId = typeof body.notificationChatId === 'string';
      const chatIdRaw = hasChatId ? (body.notificationChatId as string).trim() : '';

      if (nextEnabled !== cfg.telegram.enabled && envLockName('PKH_TELEGRAM_ENABLED')) {
        return {
          status: 409,
          body: {
            ok: false,
            error: 'Параметр «telegram.enabled» заблокирован переменной окружения PKH_TELEGRAM_ENABLED',
          },
        };
      }
      if ((tokenInput || clearToken) && envLockName('PKH_TELEGRAM_TOKEN')) {
        return {
          status: 409,
          body: {
            ok: false,
            error: 'Токен Telegram заблокирован переменной окружения PKH_TELEGRAM_TOKEN',
          },
        };
      }
      if ((proxyInput || clearProxy) && envLockName('PKH_TELEGRAM_PROXY')) {
        return {
          status: 409,
          body: {
            ok: false,
            error: 'Прокси Telegram заблокирован переменной окружения PKH_TELEGRAM_PROXY',
          },
        };
      }
      if (
        hasCustomApiUrl &&
        customApiUrlRaw !== cfg.telegram.api.custom_api_url &&
        envLockName('PKH_TELEGRAM_API_URL')
      ) {
        return {
          status: 409,
          body: {
            ok: false,
            error: 'Custom Telegram API URL заблокирован переменной окружения PKH_TELEGRAM_API_URL',
          },
        };
      }

      if (tokenInput && !isTgTokenValid(tokenInput)) {
        return {
          status: 400,
          body: {
            ok: false,
            error: 'Некорректный формат Telegram Bot Token (<digits>:<35 символов>)',
          },
        };
      }
      if (proxyInput && !isTelegramProxyValid(proxyInput)) {
        return {
          status: 400,
          body: {
            ok: false,
            error: 'Некорректный формат прокси Telegram (ip:port, user:pass@ip:port или http(s)://...)',
          },
        };
      }
      const normalizedApiUrl = customApiUrlRaw ? normalizeCustomApiUrl(customApiUrlRaw) : '';
      if (normalizedApiUrl && !isCustomApiUrlValid(normalizedApiUrl)) {
        return {
          status: 400,
          body: { ok: false, error: 'Telegram API URL должен быть http(s)-адресом без пробелов' },
        };
      }
      if (chatIdRaw && !CHAT_ID_PATTERN.test(chatIdRaw)) {
        return {
          status: 400,
          body: { ok: false, error: 'chat_id ожидается числовым (-100…) либо @username канала' },
        };
      }

      this.ctx.storage.updateConfig((next) => {
        next.telegram.enabled = nextEnabled;
        if (clearToken) next.telegram.api.token = '';
        else if (tokenInput) next.telegram.api.token = tokenInput;

        if (clearProxy) next.telegram.api.proxy = '';
        else if (proxyInput) next.telegram.api.proxy = proxyInput;

        if (hasCustomApiUrl) next.telegram.api.custom_api_url = normalizedApiUrl;

        if (clearPassword) next.telegram.bot.password = '';
        else if (passwordInput) next.telegram.bot.password = passwordInput;

        if (hasChatId) next.playerok.notifications.chat_id = chatIdRaw;
      });

      await this.ctx.parallel('telegram/reconfigure');
      const telegram = this.collectTelegramState();
      this.log.info(
        `Web Admin: обновлены настройки Telegram (enabled=${String(telegram.enabled)}, hasToken=${String(telegram.hasToken)})`,
      );
      audit?.record({
        action: 'admin.telegram.update',
        actor: 'system',
        outcome: telegram.lastError ? 'failed' : 'ok',
        title: `Настройки Telegram: ${telegram.enabled ? 'вкл' : 'выкл'}`,
        details: {
          enabled: telegram.enabled,
          hasToken: telegram.hasToken,
          hasProxy: telegram.hasProxy,
          customApiUrl: telegram.customApiUrl,
          notificationChatId: telegram.notificationChatId,
          botRunning: telegram.botRunning,
          botUsername: telegram.botUsername,
        },
      });
      return {
        status: 200,
        body: { ok: true, telegram },
      };
    }

    if (pathname === '/api/admin/telegram/revoke-user') {
      const userId = Number(body.userId);
      if (!Number.isSafeInteger(userId) || userId <= 0) {
        return { status: 400, body: { ok: false, error: 'Укажите корректный числовой Telegram ID' } };
      }
      const access = this.ctx.get('access', false);
      let removed = false;
      if (access) {
        removed = access.removeSignedUser(userId);
      } else {
        this.ctx.storage.updateConfig((cfg) => {
          const idx = cfg.telegram.bot.signed_users.indexOf(userId);
          if (idx !== -1) {
            cfg.telegram.bot.signed_users.splice(idx, 1);
            removed = true;
          }
        });
      }
      if (!removed) {
        return { status: 404, body: { ok: false, error: `Пользователь ${userId} не найден в списке` } };
      }
      audit?.record({
        action: 'admin.telegram.revoke_user',
        actor: 'system',
        title: `Отвязан пользователь Telegram ${userId}`,
        details: { userId },
      });
      return { status: 200, body: { ok: true, telegram: this.collectTelegramState() } };
    }

    if (pathname === '/api/admin/settings/patch') {
      const pathStr = typeof body.path === 'string' ? body.path.trim() : '';
      if (!pathStr || !pathStr.includes('.')) {
        return { status: 400, body: { ok: false, error: 'Укажите корректный путь параметра (path)' } };
      }
      const fieldMeta = listConfigFieldMeta().find((f) => f.path === pathStr);
      if (!fieldMeta) {
        return { status: 400, body: { ok: false, error: `Параметр «${pathStr}» не описан в схеме настроек` } };
      }
      if (fieldMeta.envVar && process.env[fieldMeta.envVar]) {
        return {
          status: 409,
          body: {
            ok: false,
            error: `Параметр «${pathStr}» заблокирован переменной окружения ${fieldMeta.envVar}`,
            lockedByEnv: fieldMeta.envVar,
          },
        };
      }
      const segments = pathStr.split('.');
      if (segments.some((s) => s === '__proto__' || s === 'constructor' || s === 'prototype')) {
        return { status: 400, body: { ok: false, error: 'Недопустимый путь параметра' } };
      }
      const candidate = structuredClone(this.ctx.storage.getConfig()) as Record<string, unknown>;
      let cursor: Record<string, unknown> = candidate;
      for (let i = 0; i < segments.length - 1; i++) {
        const next = cursor[segments[i]];
        if (!next || typeof next !== 'object') {
          return { status: 400, body: { ok: false, error: `Путь «${pathStr}» недоступен` } };
        }
        cursor = next as Record<string, unknown>;
      }
      cursor[segments[segments.length - 1]] = body.value;
      const parsed = BotConfigSchema.safeParse(candidate);
      if (!parsed.success) {
        return {
          status: 400,
          body: { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') },
        };
      }
      this.ctx.storage.updateConfig((cfg) => {
        Object.assign(cfg, parsed.data);
      });
      audit?.record({
        action: 'admin.settings.patch',
        actor: 'system',
        title: `Изменён параметр ${pathStr}`,
        details: { path: pathStr, value: fieldMeta.sensitive ? '***' : body.value },
      });
      return {
        status: 200,
        body: { ok: true, path: pathStr, hotReload: Boolean(fieldMeta.hotReload) },
      };
    }

    if (pathname === '/api/admin/settings/watermark') {
      const enabled = typeof body.enabled === 'boolean' ? body.enabled : undefined;
      const value = typeof body.value === 'string' ? body.value : undefined;
      if (enabled === undefined && value === undefined) {
        return { status: 400, body: { ok: false, error: 'Укажите enabled или value' } };
      }
      let nextState = { enabled: true, value: '' };
      this.ctx.storage.updateConfig((cfg) => {
        if (enabled !== undefined) cfg.playerok.watermark.enabled = enabled;
        if (value !== undefined) cfg.playerok.watermark.value = value;
        nextState = {
          enabled: cfg.playerok.watermark.enabled,
          value: cfg.playerok.watermark.value,
        };
      });
      audit?.record({
        action: 'admin.settings.watermark',
        actor: 'system',
        title: `Водяной знак: ${nextState.enabled ? 'вкл' : 'выкл'}`,
        details: nextState,
      });
      return { status: 200, body: { ok: true, watermark: nextState } };
    }

    if (pathname === '/api/admin/messages/update') {
      const key = typeof body.key === 'string' ? body.key.trim() : '';
      if (!key) return { status: 400, body: { ok: false, error: 'Укажите ключ шаблона (key)' } };
      const existing = this.ctx.storage.getMessages()[key];
      if (!existing) {
        return { status: 404, body: { ok: false, error: `Шаблон сообщения «${key}» не найден` } };
      }
      const nextEnabled = typeof body.enabled === 'boolean' ? body.enabled : existing.enabled;
      const nextTextLines = Array.isArray(body.text)
        ? body.text.map((v) => String(v))
        : typeof body.text === 'string'
          ? body.text.split(/\r?\n/)
          : existing.text;
      const validated = MessageTemplateSchema.safeParse({
        label: existing.label,
        enabled: nextEnabled,
        text: nextTextLines,
      });
      if (!validated.success) {
        return {
          status: 400,
          body: { ok: false, error: validated.error.issues.map((i) => i.message).join('; ') },
        };
      }
      await this.ctx.storage.runExclusive('messages', () => {
        this.ctx.storage.update<MessagesSettings>('messages', (all) => {
          all[key] = validated.data;
        });
      });
      audit?.record({
        action: 'admin.messages.update',
        actor: 'system',
        title: `Обновлён шаблон «${key}» (${validated.data.enabled ? 'вкл' : 'выкл'})`,
        details: { key, enabled: validated.data.enabled, lines: validated.data.text.length },
      });
      return { status: 200, body: { ok: true, key, template: validated.data } };
    }

    if (pathname === '/api/admin/commands/save') {
      const trigger = typeof body.trigger === 'string' ? body.trigger.trim() : '';
      const previousTrigger =
        typeof body.previousTrigger === 'string' ? body.previousTrigger.trim() : '';
      if (!trigger || trigger.length > 64 || FORBIDDEN_KEYS.has(trigger)) {
        return { status: 400, body: { ok: false, error: 'Укажите корректное имя команды (до 64 симв.)' } };
      }
      const lines = Array.isArray(body.text)
        ? body.text.map((v) => String(v))
        : typeof body.text === 'string'
          ? body.text.split(/\r?\n/)
          : [];
      if (lines.length === 0 || lines.every((l) => l.trim().length === 0)) {
        return { status: 400, body: { ok: false, error: 'Текст ответа команды не может быть пустым' } };
      }
      const candidate = { ...this.ctx.storage.getCustomCommands(), [trigger]: lines };
      const parsed = CustomCommandsSchema.safeParse(candidate);
      if (!parsed.success) {
        return {
          status: 400,
          body: { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') },
        };
      }
      let updated: CustomCommandsSettings = {};
      await this.ctx.storage.runExclusive('custom_commands', () => {
        updated = this.ctx.storage.update<CustomCommandsSettings>('custom_commands', (all) => {
          if (
            previousTrigger &&
            previousTrigger !== trigger &&
            !FORBIDDEN_KEYS.has(previousTrigger) &&
            Object.hasOwn(all, previousTrigger)
          ) {
            delete all[previousTrigger];
          }
          all[trigger] = lines;
        });
      });
      audit?.record({
        action: 'admin.commands.save',
        actor: 'system',
        title: `Сохранена команда «${trigger}»`,
        details: { trigger, lines: lines.length },
      });
      return { status: 200, body: { ok: true, trigger, customCommands: updated } };
    }

    if (pathname === '/api/admin/commands/delete') {
      const trigger = typeof body.trigger === 'string' ? body.trigger.trim() : '';
      if (!trigger || FORBIDDEN_KEYS.has(trigger)) {
        return { status: 400, body: { ok: false, error: 'Укажите команду для удаления' } };
      }
      let deleted = false;
      let updated: CustomCommandsSettings = {};
      await this.ctx.storage.runExclusive('custom_commands', () => {
        updated = this.ctx.storage.update<CustomCommandsSettings>('custom_commands', (all) => {
          if (Object.hasOwn(all, trigger)) {
            delete all[trigger];
            deleted = true;
          }
        });
      });
      if (!deleted) {
        return { status: 404, body: { ok: false, error: `Команда «${trigger}» не найдена` } };
      }
      audit?.record({
        action: 'admin.commands.delete',
        actor: 'system',
        title: `Удалена команда «${trigger}»`,
        details: { trigger },
      });
      return { status: 200, body: { ok: true, trigger, customCommands: updated } };
    }

    if (pathname === '/api/admin/fast-replies/add') {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const lines = Array.isArray(body.text)
        ? body.text.map((v) => String(v))
        : typeof body.text === 'string'
          ? body.text.split(/\r?\n/)
          : [];
      if (!name || lines.length === 0 || lines.every((l) => l.trim().length === 0)) {
        return { status: 400, body: { ok: false, error: 'Укажите название и текст быстрого ответа' } };
      }
      const parsed = FastReplySchema.safeParse({ name, text: lines });
      if (!parsed.success) {
        return {
          status: 400,
          body: { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') },
        };
      }
      let updated: FastReply[] = [];
      await this.ctx.storage.runExclusive('fast_replies', () => {
        updated = this.ctx.storage.update<FastReply[]>('fast_replies', (list) => {
          list.push(parsed.data);
        });
      });
      audit?.record({
        action: 'admin.fast_replies.add',
        actor: 'system',
        title: `Добавлен быстрый ответ «${parsed.data.name}»`,
        details: { name: parsed.data.name, count: updated.length },
      });
      return { status: 200, body: { ok: true, fastReplies: updated } };
    }

    if (pathname === '/api/admin/fast-replies/update') {
      const index = Number(body.index);
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      const lines = Array.isArray(body.text)
        ? body.text.map((v) => String(v))
        : typeof body.text === 'string'
          ? body.text.split(/\r?\n/)
          : [];
      if (!Number.isInteger(index) || index < 0) {
        return { status: 400, body: { ok: false, error: 'Некорректный индекс быстрого ответа' } };
      }
      if (!name || lines.length === 0 || lines.every((l) => l.trim().length === 0)) {
        return { status: 400, body: { ok: false, error: 'Укажите название и текст быстрого ответа' } };
      }
      const parsed = FastReplySchema.safeParse({ name, text: lines });
      if (!parsed.success) {
        return {
          status: 400,
          body: { ok: false, error: parsed.error.issues.map((i) => i.message).join('; ') },
        };
      }
      let found = false;
      let updated: FastReply[] = [];
      await this.ctx.storage.runExclusive('fast_replies', () => {
        updated = this.ctx.storage.update<FastReply[]>('fast_replies', (list) => {
          if (index < list.length) {
            list[index] = parsed.data;
            found = true;
          }
        });
      });
      if (!found) {
        return { status: 404, body: { ok: false, error: 'Быстрый ответ не найден' } };
      }
      audit?.record({
        action: 'admin.fast_replies.update',
        actor: 'system',
        title: `Обновлён быстрый ответ «${parsed.data.name}»`,
        details: { index, name: parsed.data.name },
      });
      return { status: 200, body: { ok: true, fastReplies: updated } };
    }

    if (pathname === '/api/admin/fast-replies/delete') {
      const index = Number(body.index);
      if (!Number.isInteger(index) || index < 0) {
        return { status: 400, body: { ok: false, error: 'Некорректный индекс быстрого ответа' } };
      }
      let deleted = false;
      let updated: FastReply[] = [];
      await this.ctx.storage.runExclusive('fast_replies', () => {
        updated = this.ctx.storage.update<FastReply[]>('fast_replies', (list) => {
          if (index < list.length) {
            list.splice(index, 1);
            deleted = true;
          }
        });
      });
      if (!deleted) {
        return { status: 404, body: { ok: false, error: 'Быстрый ответ не найден' } };
      }
      audit?.record({
        action: 'admin.fast_replies.delete',
        actor: 'system',
        title: `Удалён быстрый ответ #${index + 1}`,
        details: { index },
      });
      return { status: 200, body: { ok: true, fastReplies: updated } };
    }

    if (pathname === '/api/admin/items/export') {
      const playerok = this.ctx.playerok;
      if (!playerok?.account) {
        return { status: 400, body: { ok: false, error: 'Аккаунт PlayerOK не подключён' } };
      }
      const allowedStatuses = new Set<string>(Object.values(ItemStatuses));
      const requested = Array.isArray(body.statuses)
        ? body.statuses.filter((s): s is ItemStatuses => typeof s === 'string' && allowedStatuses.has(s))
        : [ItemStatuses.APPROVED, ItemStatuses.EXPIRED, ItemStatuses.DRAFT];
      const statuses = requested.length > 0 ? requested : [ItemStatuses.APPROVED, ItemStatuses.EXPIRED, ItemStatuses.DRAFT];

      const seen = new Set<string>();
      const items: MyItem[] = [];
      for (const status of statuses) {
        let cursor: string | null | undefined = null;
        for (let page = 0; page < 20; page += 1) {
          const batch = await playerok.transport.getMyItems({ statuses: [status], count: 24, afterCursor: cursor });
          for (const it of batch.items) {
            if (!it?.id || seen.has(it.id)) continue;
            seen.add(it.id);
            items.push(it);
          }
          if (!batch.pageInfo.hasNextPage || !batch.pageInfo.endCursor) break;
          cursor = batch.pageInfo.endCursor;
        }
      }

      const exported = [];
      for (const item of items) {
        let full = item;
        try {
          full = await playerok.getItem({ id: item.id });
        } catch {
          // keep list item when detail fails
        }
        exported.push({
          id: full.id,
          name: full.name,
          price: full.price,
          rawPrice: full.rawPrice ?? full.price,
          description: full.description ?? '',
          status: full.status ?? ItemStatuses.DRAFT,
          category: full.category ?? null,
          obtainingType: full.obtainingType ?? null,
          attributes: full.attributes ?? {},
          dataFields: full.dataFields ?? [],
          attachments: full.attachments ?? [],
        });
      }

      const username = playerok.account.username || 'account';
      const bundle = {
        version: 1,
        exportedAt: new Date().toISOString(),
        sourceAccount: { id: playerok.account.id, username },
        count: exported.length,
        items: exported,
      };
      audit?.record({
        action: 'admin.items.export',
        actor: 'system',
        title: `Экспортировано товаров: ${exported.length}`,
        details: { count: exported.length, statuses },
      });
      return {
        status: 200,
        body: {
          ok: true,
          filename: `playerok-items-${username.replace(/[^a-zA-Z0-9_-]+/g, '_')}-${Date.now()}.json`,
          count: exported.length,
          bundle,
        },
      };
    }

    if (pathname === '/api/admin/items/import') {
      const playerok = this.ctx.playerok;
      if (!playerok?.account) {
        return { status: 400, body: { ok: false, error: 'Аккаунт PlayerOK не подключён' } };
      }
      const bundle = body.bundle as { version?: unknown; items?: unknown[] } | undefined;
      if (!bundle || typeof bundle !== 'object' || bundle.version !== 1 || !Array.isArray(bundle.items)) {
        return {
          status: 400,
          body: { ok: false, error: 'Некорректный формат файла: ожидается JSON экспорта (version: 1, items: [])' },
        };
      }

      const skipDuplicates = body.skipDuplicates !== false;
      const publish = body.publish === true;
      const includeAttachments = body.includeAttachments !== false;

      const existingKeys = new Set<string>();
      if (skipDuplicates) {
        for (const st of [ItemStatuses.APPROVED, ItemStatuses.EXPIRED, ItemStatuses.DRAFT]) {
          try {
            let cursor: string | null | undefined = null;
            for (let page = 0; page < 15; page += 1) {
              const batch = await playerok.transport.getMyItems({ statuses: [st], count: 24, afterCursor: cursor });
              for (const it of batch.items) {
                existingKeys.add(`${it.name.trim().toLowerCase()}::${it.category?.id ?? ''}`);
              }
              if (!batch.pageInfo.hasNextPage || !batch.pageInfo.endCursor) break;
              cursor = batch.pageInfo.endCursor;
            }
          } catch {
            // non-fatal
          }
        }
      }

      let imported = 0;
      let published = 0;
      let skipped = 0;
      let failed = 0;
      const errors: string[] = [];

      for (const rawItem of bundle.items) {
        const raw = rawItem as Record<string, unknown>;
        const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
        const cat = raw?.category as { id?: string } | null | undefined;
        const obt = raw?.obtainingType as { id?: string } | null | undefined;
        const gameCategoryId = String(cat?.id || raw?.gameCategoryId || '').trim();
        const obtainingTypeId = String(obt?.id || raw?.obtainingTypeId || '').trim();
        const price = Number(raw?.rawPrice ?? raw?.price);

        if (!name || !gameCategoryId || !obtainingTypeId || !Number.isFinite(price) || price <= 0) {
          failed += 1;
          errors.push(`${name || 'Без названия'}: отсутствуют обязательные поля (категория, способ выдачи или цена)`);
          continue;
        }

        const dupKey = `${name.toLowerCase()}::${gameCategoryId}`;
        if (skipDuplicates && existingKeys.has(dupKey)) {
          skipped += 1;
          continue;
        }

        try {
          const attachments: BinaryUpload[] = [];
          if (includeAttachments && Array.isArray(raw.attachments)) {
            for (let i = 0; i < raw.attachments.length && i < 10; i += 1) {
              const att = raw.attachments[i] as { url?: unknown; filename?: unknown; mime?: unknown };
              if (!att || typeof att.url !== 'string' || !/^https?:\/\//i.test(att.url)) continue;
              try {
                const resp = await fetch(att.url, { signal: AbortSignal.timeout(10_000) });
                if (!resp.ok) continue;
                const buf = Buffer.from(await resp.arrayBuffer());
                if (buf.byteLength === 0 || buf.byteLength > MAX_ITEM_IMAGE_BYTES) continue;
                attachments.push({
                  filename: typeof att.filename === 'string' && att.filename.trim() ? att.filename.trim() : `image-${i + 1}.jpg`,
                  data: buf,
                  contentType: typeof att.mime === 'string' && att.mime.trim() ? att.mime.trim() : resp.headers.get('content-type') || 'image/jpeg',
                });
              } catch {
                // skip unreachable image
              }
            }
          }

          const rawFields = Array.isArray(raw.dataFields) ? raw.dataFields : [];
          const dataFields: DataField[] = rawFields
            .filter((f): f is Record<string, unknown> => Boolean(f && typeof (f as { id?: unknown }).id === 'string'))
            .map((f) => ({
              id: String(f.id),
              label: typeof f.label === 'string' ? f.label : undefined,
              type:
                f.type === GameCategoryDataFieldTypes.OBTAINING_DATA
                  ? GameCategoryDataFieldTypes.OBTAINING_DATA
                  : GameCategoryDataFieldTypes.ITEM_DATA,
              value: typeof f.value === 'string' ? f.value : String(f.value ?? ''),
              hidden: typeof f.hidden === 'boolean' ? f.hidden : undefined,
            }));

          const created = await playerok.transport.createItem({
            gameCategoryId,
            obtainingTypeId,
            name,
            price,
            description: typeof raw.description === 'string' ? raw.description : '',
            options: raw.attributes && typeof raw.attributes === 'object' ? (raw.attributes as Record<string, unknown>) : {},
            dataFields,
            attachments,
          });
          imported += 1;
          existingKeys.add(dupKey);

          if (publish && created?.id) {
            try {
              const priorities = await playerok.transport.getItemPriorityStatuses(
                created.id,
                created.rawPrice || created.price,
              );
              const def = priorities.find((p) => p.type === 'DEFAULT') ?? priorities[0];
              if (def?.id) {
                await playerok.transport.publishItem(created.id, def.id);
                published += 1;
              }
            } catch (pubErr) {
              errors.push(`${name}: черновик создан, но публикация не удалась (${pubErr instanceof Error ? pubErr.message : String(pubErr)})`);
            }
          }
        } catch (err) {
          failed += 1;
          errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      audit?.record({
        action: 'admin.items.import',
        actor: 'system',
        outcome: failed > 0 && imported === 0 ? 'failed' : 'ok',
        title: `Импорт товаров: создано ${imported}, пропущено ${skipped}, ошибок ${failed}`,
        details: { total: bundle.items.length, imported, published, skipped, failed },
      });

      return {
        status: 200,
        body: {
          ok: true,
          result: {
            total: bundle.items.length,
            imported,
            published,
            skipped,
            failed,
            errors: errors.slice(0, 20),
          },
        },
      };
    }

    if (pathname === '/api/admin/chats/send') {
      const playerok = this.ctx.get('playerok', false);
      if (!playerok?.account) {
        return { status: 400, body: { ok: false, error: 'Аккаунт PlayerOK не подключён' } };
      }
      const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!chatId) {
        return { status: 400, body: { ok: false, error: 'Выберите чат перед отправкой' } };
      }
      if (isAdminChatReadOnly(this.ctx, chatId)) {
        return {
          status: 400,
          body: { ok: false, error: 'В этот системный канал уведомлений/новостей нельзя отправлять сообщения' },
        };
      }
      if (!text && (!Array.isArray(body.images) || body.images.length === 0)) {
        return { status: 400, body: { ok: false, error: 'Введите сообщение или прикрепите изображение' } };
      }
      if (text.length > 4000) {
        return { status: 400, body: { ok: false, error: 'Сообщение слишком длинное (максимум 4000 символов)' } };
      }

      const images: BinaryUpload[] = [];
      if (Array.isArray(body.images)) {
        if (body.images.length > 4) {
          return { status: 400, body: { ok: false, error: 'Максимум 4 изображения за одну отправку' } };
        }
        for (let i = 0; i < body.images.length; i += 1) {
          const item = body.images[i] as { filename?: unknown; contentType?: unknown; base64?: unknown };
          const b64 = typeof item?.base64 === 'string' ? item.base64.trim() : '';
          const mime = typeof item?.contentType === 'string' ? item.contentType.trim().toLowerCase() : 'image/png';
          if (!b64 || !ALLOWED_CHAT_IMAGE_MIME.has(mime)) {
            return { status: 400, body: { ok: false, error: 'Поддерживаются только изображения PNG, JPEG, WebP или GIF' } };
          }
          const normalizedMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
          const cleanB64 = b64.includes(',') ? b64.split(',').pop() ?? '' : b64;
          const buf = Buffer.from(cleanB64, 'base64');
          if (buf.byteLength === 0 || buf.byteLength > MAX_ITEM_IMAGE_BYTES) {
            return { status: 400, body: { ok: false, error: 'Размер каждого изображения должен быть до 5 МБ' } };
          }
          const rawName = typeof item?.filename === 'string' ? item.filename.trim() : '';
          const safeName = rawName ? rawName.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) : `image-${i + 1}.png`;
          images.push({ filename: safeName, data: buf, contentType: normalizedMime });
        }
      }

      const excludeWatermark = body.excludeWatermark === true;
      const keepUnread = this.ctx.storage.getConfig().playerok.keep_unread;
      try {
        const sent = await playerok.sendMessage(chatId, text || null, {
          ...(images.length > 0 ? { images } : {}),
          excludeWatermark,
          markChatAsRead: !keepUnread,
        });
        notifyAdminChatSent(this.ctx, chatId, sent);
        audit?.record({
          action: 'admin.chats.send',
          actor: 'system',
          title: `Отправлено сообщение в чат ${chatId}`,
          details: { chatId, length: text.length, images: images.length },
        });
        return { status: 200, body: { ok: true, message: sent } };
      } catch (err) {
        return {
          status: 502,
          body: { ok: false, error: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    if (pathname === '/api/admin/chats/deal-action') {
      const playerok = this.ctx.get('playerok', false);
      if (!playerok?.account) {
        return { status: 400, body: { ok: false, error: 'Аккаунт PlayerOK не подключён' } };
      }
      const dealId = typeof body.dealId === 'string' ? body.dealId.trim() : '';
      const action = typeof body.action === 'string' ? body.action.trim() : '';
      const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
      if (!dealId || (action !== 'confirm' && action !== 'refund')) {
        return { status: 400, body: { ok: false, error: 'Укажите dealId и action (confirm | refund)' } };
      }
      const nextStatus = action === 'confirm' ? ItemDealStatuses.SENT : ItemDealStatuses.ROLLED_BACK;
      try {
        const deal = await playerok.updateDeal(dealId, nextStatus);
        invalidateAdminChatCache(this.ctx, chatId || deal.chatId);
        audit?.record({
          action: `admin.chats.deal_${action}`,
          actor: 'system',
          title:
            action === 'confirm'
              ? `Сделка ${dealId} отмечена отправленной из чата`
              : `Оформлен возврат по сделке ${dealId} из чата`,
          details: { dealId, status: deal.status },
        });
        return { status: 200, body: { ok: true, deal } };
      } catch (err) {
        return {
          status: 502,
          body: { ok: false, error: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    if (pathname === '/api/admin/chats/read') {
      const playerok = this.ctx.get('playerok', false);
      if (!playerok?.account) {
        return { status: 400, body: { ok: false, error: 'Аккаунт PlayerOK не подключён' } };
      }
      const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
      if (!chatId) {
        return { status: 400, body: { ok: false, error: 'Не указан chatId' } };
      }
      const keepUnread = this.ctx.storage.getConfig().playerok.keep_unread;
      try {
        if (!keepUnread) {
          await playerok.markChatAsRead(chatId);
        }
        notifyAdminChatRead(this.ctx, chatId, true);
        return { status: 200, body: { ok: true, chatId, keepUnread } };
      } catch (err) {
        return {
          status: 502,
          body: { ok: false, error: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    if (pathname === '/api/admin/chats/meta') {
      const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
      if (!chatId) {
        return { status: 400, body: { ok: false, error: 'Не указан chatId' } };
      }

      const updatedMap = this.ctx.storage.update<ChatAdminMetaMap>('chat_meta', (map) => {
        const next = { ...(map[chatId] ?? {}) };
        if (body.pinned === null) {
          delete next.pinned;
        } else if (typeof body.pinned === 'boolean') {
          next.pinned = body.pinned;
        }

        if (body.color === 'auto') {
          delete next.color;
        } else if (body.color === null || body.color === '') {
          next.color = null;
        } else if (isValidChatColor(body.color)) {
          next.color = body.color;
        }

        if (typeof body.note === 'string') {
          const trimmedNote = body.note.trim().slice(0, 500);
          if (trimmedNote) next.note = trimmedNote;
          else delete next.note;
        }

        if (Array.isArray(body.tags)) {
          const cleanTags = [...new Set(
            body.tags
              .map((t) => String(t ?? '').trim())
              .filter((t) => t.length > 0 && t.length <= 32),
          )].slice(0, 12);
          if (cleanTags.length > 0) next.tags = cleanTags;
          else delete next.tags;
        }

        next.updatedAt = new Date().toISOString();
        if (
          next.pinned === undefined &&
          next.color === undefined &&
          next.note === undefined &&
          next.tags === undefined
        ) {
          delete map[chatId];
        } else {
          map[chatId] = next;
        }
      });

      this.log.info(`Web Admin: обновлены метаданные чата ${chatId}`);
      return { status: 200, body: { ok: true, chatId, meta: updatedMap[chatId] ?? null } };
    }

    if (pathname === '/api/admin/chats/action') {
      const chatId = typeof body.chatId === 'string' ? body.chatId.trim() : '';
      const actionKey = typeof body.actionKey === 'string' ? body.actionKey.trim() : '';
      if (!chatId || !actionKey) {
        return { status: 400, body: { ok: false, error: 'Укажите chatId и actionKey' } };
      }
      const ext = this.ctx.get('extensions', false);
      const action = ext?.findChatAction(actionKey);
      if (!action) {
        return { status: 404, body: { ok: false, error: `Действие плагина «${actionKey}» не найдено` } };
      }
      const playerok = this.ctx.get('playerok', false);
      let chat = null;
      try {
        if (playerok?.account) {
          chat = await playerok.getChat(chatId, true);
        }
      } catch {
        // pass null chat if fetch fails
      }
      const other = chat && playerok
        ? playerok.getChatOtherUser(chat)
        : chat?.users[0] ?? null;
      try {
        const res = await action.execute({
          chatId,
          chat,
          username: other?.username ?? null,
          userId: other?.id ?? null,
        });
        const normalized =
          typeof res === 'string'
            ? { message: res, refresh: true }
            : res && typeof res === 'object'
              ? { refresh: res.refresh ?? true, ...res }
              : { message: 'Действие выполнено', refresh: true };
        audit?.record({
          action: 'admin.chats.plugin_action',
          actor: 'system',
          title: `Действие плагина в чате: ${action.label}`,
          details: { chatId, actionKey },
        });
        return { status: 200, body: { ok: true, ...normalized } };
      } catch (err) {
        return {
          status: 500,
          body: { ok: false, error: err instanceof Error ? err.message : String(err) },
        };
      }
    }

    return { status: 404, body: { ok: false, error: 'Неизвестный admin endpoint' } };
  }
}
