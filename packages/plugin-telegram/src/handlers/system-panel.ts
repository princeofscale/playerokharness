import type { Context as GrammyContext } from 'grammy';
import type { Logger } from 'cordis';
import type { Context } from '@pkh/core';
import { STALE_CALLBACK_TEXT } from '../callbacks.js';
import {
  renderAuditClearConfirm,
  renderAuditLog,
  renderPluginIntegrity,
  renderRuntimeHealth,
  renderSystemMenu,
  renderSystemNotice,
  type RenderedView,
} from '../keyboards.js';
import {
  auditPageLimit,
  auditTotalOf,
  buildAuditPage,
  describeError,
  readPluginIntegrity,
  retryQueueHealth,
  type AuditLogLike,
  type RetryQueueLike,
  type RuntimeHealthSnapshot,
} from '../system.js';

const AUDIT_MISSING_TEXT =
  'Сервис аудита не подключён, поэтому история действий бота недоступна. Подключите модуль аудита — остальные экраны раздела «Система» работают без него.';

export type ShowViewFn = (gctx: GrammyContext, view: RenderedView, edit?: boolean) => Promise<void>;

/**
 * OOP controller for the Telegram «Система» section: audit trail pagination/clearing,
 * plugin integrity report, and runtime health diagnostics.
 */
export class TelegramSystemPanelController {
  constructor(
    private readonly ctx: Context,
    private readonly log: Logger,
    private readonly showView: ShowViewFn,
  ) {}

  public async handleCallback(
    gctx: GrammyContext,
    action: string | undefined,
    arg: string | undefined,
  ): Promise<void> {
    switch (action) {
      case 'menu':
        await gctx.answerCallbackQuery().catch(() => {});
        return this.renderScreen(gctx, 'Система', () => renderSystemMenu());
      case 'audit': {
        const page = Number(arg);
        await gctx.answerCallbackQuery().catch(() => {});
        return this.renderScreen(gctx, 'Журнал аудита', () =>
          this.auditView(Number.isFinite(page) && page > 0 ? Math.trunc(page) : 0),
        );
      }
      case 'audit_clear':
        await gctx.answerCallbackQuery().catch(() => {});
        return this.renderScreen(gctx, 'Очистка журнала', () => this.auditClearConfirm());
      case 'audit_clear_yes':
        return this.clearAuditLog(gctx);
      case 'integrity':
        await gctx.answerCallbackQuery().catch(() => {});
        return this.renderScreen(gctx, 'Целостность плагинов', () => this.integrityView());
      case 'health':
        await gctx.answerCallbackQuery().catch(() => {});
        return this.renderScreen(gctx, 'Состояние среды', async () =>
          renderRuntimeHealth(await this.runtimeHealth()),
        );
      default:
        this.log.warn(`Неизвестный экран «Система»: ${action ?? '—'}`);
        await gctx.answerCallbackQuery({ text: STALE_CALLBACK_TEXT, show_alert: true }).catch(() => {});
    }
  }

  private auditService(): AuditLogLike | null {
    try {
      const audit = this.ctx.get('audit', false) as unknown as AuditLogLike | undefined;
      return audit && typeof audit === 'object' ? audit : null;
    } catch (err) {
      this.log.warn(`Сервис аудита недоступен: ${describeError(err)}`);
      return null;
    }
  }

  private async callAudit(
    audit: AuditLogLike,
    method: 'list' | 'query' | 'stats' | 'clear',
    options?: unknown,
  ): Promise<unknown> {
    const fn = audit[method];
    if (typeof fn !== 'function') return undefined;
    return await Promise.resolve(options === undefined ? fn.call(audit) : fn.call(audit, options));
  }

  private async auditView(page: number): Promise<RenderedView> {
    const audit = this.auditService();
    if (!audit) return renderSystemNotice('Журнал аудита', AUDIT_MISSING_TEXT);

    const lister =
      typeof audit.list === 'function' ? 'list' : typeof audit.query === 'function' ? 'query' : null;
    if (!lister) {
      return renderSystemNotice(
        'Журнал аудита',
        'Сервис аудита не предоставляет список записей: нет ни list(), ни query().',
      );
    }

    let payload: unknown;
    try {
      payload = await this.callAudit(audit, lister, { limit: auditPageLimit(page) });
    } catch (err) {
      this.log.warn(
        `Журнал аудита: list() не принял опции (${describeError(err)}), повторяю без них`,
      );
      payload = await this.callAudit(audit, lister);
    }

    let total: number | null = null;
    try {
      total = auditTotalOf(await this.callAudit(audit, 'stats'));
    } catch (err) {
      this.log.warn(`Статистика аудита недоступна: ${describeError(err)}`);
    }

    const pageData = buildAuditPage(payload, page);
    return renderAuditLog(pageData.entries, pageData.page, pageData.hasMore, total ?? pageData.total);
  }

  private async auditClearConfirm(): Promise<RenderedView> {
    const audit = this.auditService();
    if (!audit) return renderSystemNotice('Журнал аудита', AUDIT_MISSING_TEXT);
    let total: number | null = null;
    try {
      total = auditTotalOf(await this.callAudit(audit, 'stats'));
    } catch (err) {
      this.log.warn(`Статистика аудита недоступна: ${describeError(err)}`);
    }
    return renderAuditClearConfirm(total);
  }

  private async clearAuditLog(gctx: GrammyContext): Promise<void> {
    const audit = this.auditService();
    if (!audit || typeof audit.clear !== 'function') {
      const reason = audit ? 'Сервис аудита не поддерживает очистку' : 'Сервис аудита не подключён';
      await gctx.answerCallbackQuery({ text: reason, show_alert: true }).catch(() => {});
      return this.renderScreen(gctx, 'Журнал аудита', () => this.auditView(0));
    }

    try {
      await this.callAudit(audit, 'clear');
      this.log.info('Журнал аудита очищен из Telegram-панели');
      await gctx.answerCallbackQuery({ text: 'Журнал аудита очищен' }).catch(() => {});
    } catch (err) {
      const message = describeError(err);
      this.log.warn(`Очистка журнала аудита не удалась: ${message}`);
      await gctx
        .answerCallbackQuery({
          text: `Не удалось очистить журнал: ${message.slice(0, 100)}`,
          show_alert: true,
        })
        .catch(() => {});
    }
    return this.renderScreen(gctx, 'Журнал аудита', () => this.auditView(0));
  }

  private integrityView(): RenderedView {
    const results = readPluginIntegrity(this.ctx.plugins);
    if (results === null) {
      return renderSystemNotice(
        'Целостность плагинов',
        'Менеджер плагинов не поддерживает проверку целостности: метод verifyPluginIntegrity() отсутствует. Обновите @pkh/core или проверьте плагины командой pkh doctor.',
      );
    }
    return renderPluginIntegrity(results);
  }

  private async runtimeHealth(): Promise<RuntimeHealthSnapshot> {
    const memory = process.memoryUsage();
    const plugins = this.ctx.plugins.list();

    let queue: RuntimeHealthSnapshot['retryQueue'] = null;
    try {
      const service = this.ctx.get('retryQueue', false) as RetryQueueLike | undefined;
      const stats =
        service && typeof service.getStats === 'function'
          ? await Promise.resolve(service.getStats(true))
          : undefined;
      queue = retryQueueHealth(stats);
    } catch (err) {
      this.log.warn(`Очередь повторов недоступна: ${describeError(err)}`);
    }

    return {
      uptimeSec: process.uptime(),
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      nodeVersion: process.version,
      platform: `${process.platform}/${process.arch}`,
      pid: process.pid,
      pluginsEnabled: plugins.filter((plugin) => plugin.enabled).length,
      pluginsTotal: plugins.length,
      retryQueue: queue,
    };
  }

  private async renderScreen(
    gctx: GrammyContext,
    label: string,
    build: () => RenderedView | Promise<RenderedView>,
  ): Promise<void> {
    try {
      await this.showView(gctx, await build());
    } catch (err) {
      const message = describeError(err);
      this.log.warn(`Экран «${label}» недоступен: ${message}`);
      await this.showView(gctx, renderSystemNotice(label, `Экран временно недоступен: ${message}`)).catch(
        () => {},
      );
    }
  }
}
