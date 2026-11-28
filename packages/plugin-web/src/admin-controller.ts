import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Logger } from 'cordis';
import {
  BotConfigSchema,
  exportConfigJsonSchema,
  listConfigFieldMeta,
  MessageTemplateSchema,
  type AutoDeliveryRule,
  type ConfigProvenanceEntry,
  type Context,
  type MessagesSettings,
} from '@pkh/core';
import { safeEqual } from './auth.js';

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

export interface AdminStateSnapshot {
  csrfToken: string;
  plugins: AdminPluginItem[];
  blacklist: Array<{ username: string; reason: string }>;
  deliveryRules: AdminDeliveryRuleItem[];
  queue: { pending: number; paused?: number; dead: number; total: number; queuePaused?: boolean } | null;
  toggles: Record<string, boolean>;
  watermark: { enabled: boolean; value: string };
  messages: MessagesSettings;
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

type ToggleKey =
  | 'telegram_enabled'
  | 'auto_restore_sold'
  | 'auto_restore_expired'
  | 'auto_complete'
  | 'auto_bump'
  | 'blacklist_auto_refund'
  | 'notifications'
  | 'strict_plugin_integrity';

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_ADMIN_BODY_BYTES) {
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
        auto_restore_sold: cfg.playerok.auto_restore_items.sold,
        auto_restore_expired: cfg.playerok.auto_restore_items.expired,
        auto_complete: cfg.playerok.auto_complete_deals.enabled,
        auto_bump: cfg.playerok.auto_bump_items.enabled,
        blacklist_auto_refund: cfg.playerok.blacklist.auto_refund,
        notifications: cfg.playerok.notifications.enabled,
        strict_plugin_integrity: cfg.plugins.strict_integrity,
      },
      watermark: {
        enabled: cfg.playerok.watermark.enabled,
        value: cfg.playerok.watermark.value,
      },
      messages: this.ctx.storage.getMessages(),
      storageBackend: cfg.storage.backend,
      logFormat: cfg.logs.format,
      configSchema: exportConfigJsonSchema(),
      configProvenance: this.ctx.storage.configManager?.getConfigProvenance?.() ?? [],
    };
  }

  public async handlePost(req: IncomingMessage, pathname: string): Promise<AdminActionResult> {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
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
      let nextVal: boolean | null = null;
      this.ctx.storage.updateConfig((cfg) => {
        switch (key) {
          case 'telegram_enabled':
            cfg.telegram.enabled = !cfg.telegram.enabled;
            nextVal = cfg.telegram.enabled;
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
      this.log.info(`Web Admin: переключён параметр ${key} -> ${String(nextVal)}`);
      audit?.record({
        action: 'admin.settings.toggle',
        actor: 'system',
        title: `Настройка ${key}: ${nextVal ? 'вкл' : 'выкл'}`,
        details: { key, value: nextVal },
      });
      return { status: 200, body: { ok: true, key, value: nextVal } };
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

    return { status: 404, body: { ok: false, error: 'Неизвестный admin endpoint' } };
  }
}
