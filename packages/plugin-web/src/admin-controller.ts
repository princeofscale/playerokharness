import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Logger } from 'cordis';
import type { AutoDeliveryRule, Context } from '@pkh/core';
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
  queue: { pending: number; dead: number; total: number } | null;
  toggles: Record<string, boolean>;
  storageBackend: string;
  logFormat: string;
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
  getStats?: () => { pending: number; dead: number; total: number };
  retryAllDead?: () => Promise<number>;
  clearDead?: () => Promise<number>;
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
    const queue = rq?.getStats ? rq.getStats() : null;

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
      storageBackend: cfg.storage.backend,
      logFormat: cfg.logs.format,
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

    return { status: 404, body: { ok: false, error: 'Неизвестный admin endpoint' } };
  }
}
