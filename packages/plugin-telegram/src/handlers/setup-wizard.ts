import { InlineKeyboard, type Context as GrammyContext } from 'grammy';
import type { Context } from '@pkh/core';
import type { InputStateStore } from '../fsm.js';
import type { RenderedView } from '../keyboards.js';

export type WizardPresetId = 'quick' | 'full-shop' | 'monitor';

export interface TelegramSetupWizardDeps {
  ctx: Context;
  fsm: InputStateStore;
  getPlayerok: () => Context['playerok'] | undefined;
  showView: (gctx: GrammyContext, view: RenderedView, edit?: boolean) => Promise<void>;
}

/**
 * Interactive in-chat Telegram Setup Wizard (`/wizard` + `wiz:*` callbacks).
 * Lets the owner configure presets, PlayerOK cookies, web dashboard toggle,
 * and verify live PlayerOK connectivity without leaving Telegram.
 */
export class TelegramSetupWizardController {
  constructor(private readonly deps: TelegramSetupWizardDeps) {}

  public renderHome(): RenderedView {
    const cfg = this.deps.ctx.storage.getConfig();
    const hasCookies = Boolean(cfg.playerok.api.cookies.trim());
    const playerok = this.deps.getPlayerok();
    const accName = playerok?.account?.username ?? (playerok?.isDryRun ? 'DRY-RUN' : 'не подключён');

    const lines = [
      '<b>🧙 Интерактивный мастер настройки PlayerOK Harness</b>',
      '',
      `1️⃣ Cookies PlayerOK: <b>${hasCookies ? '✅ заданы' : '❌ не заданы'}</b>`,
      `2️⃣ Аккаунт: <code>${accName}</code>`,
      `3️⃣ Автовосстановление: <b>${cfg.playerok.auto_restore_items.sold ? 'вкл' : 'выкл'}</b> | Автоподтверждение: <b>${cfg.playerok.auto_complete_deals.enabled ? 'вкл' : 'выкл'}</b>`,
      `4️⃣ Веб-дашборд: <b>${cfg.web.enabled ? `вкл (${cfg.web.host}:${cfg.web.port})` : 'выкл'}</b>`,
      `5️⃣ Хранилище: <code>${cfg.storage.backend}</code> | Логи: <code>${cfg.logs.format}</code>`,
      '',
      'Выберите шаг настройки:',
    ];

    const kb = new InlineKeyboard()
      .text('🚀 Пресет: Быстрый старт', 'wiz:preset:quick')
      .row()
      .text('🏪 Пресет: Полный магазин', 'wiz:preset:full-shop')
      .row()
      .text('👀 Пресет: Только мониторинг', 'wiz:preset:monitor')
      .row()
      .text('🍪 Задать Cookies PlayerOK', 'wiz:cookies')
      .text('🌐 Вкл/выкл Веб-панель', 'wiz:toggle_web')
      .row()
      .text('🧪 Проверить подключение', 'wiz:test')
      .text('⬅️ Главное меню', 'menu:main');

    return { text: lines.join('\n'), keyboard: kb };
  }

  public async open(gctx: GrammyContext): Promise<void> {
    await this.deps.showView(gctx, this.renderHome(), false);
  }

  public async handle(
    gctx: GrammyContext,
    userId: number,
    arg1: string,
    arg2: string,
  ): Promise<boolean> {
    const storage = this.deps.ctx.storage;

    if (arg1 === 'home') {
      await gctx.answerCallbackQuery().catch(() => {});
      await this.deps.showView(gctx, this.renderHome());
      return true;
    }

    if (arg1 === 'preset') {
      const preset = arg2 as WizardPresetId;
      if (preset !== 'quick' && preset !== 'full-shop' && preset !== 'monitor') {
        return false;
      }
      storage.updateConfig((cfg) => {
        if (preset === 'quick') {
          cfg.playerok.auto_restore_items.sold = true;
          cfg.playerok.auto_restore_items.expired = false;
          cfg.playerok.auto_complete_deals.enabled = true;
          cfg.playerok.auto_bump_items.enabled = false;
          cfg.playerok.notifications.enabled = true;
        } else if (preset === 'full-shop') {
          cfg.playerok.auto_restore_items.sold = true;
          cfg.playerok.auto_restore_items.expired = true;
          cfg.playerok.auto_complete_deals.enabled = true;
          cfg.playerok.auto_bump_items.enabled = true;
          cfg.playerok.blacklist.auto_refund = true;
          cfg.playerok.notifications.enabled = true;
          cfg.web.enabled = true;
        } else {
          cfg.playerok.auto_restore_items.sold = false;
          cfg.playerok.auto_restore_items.expired = false;
          cfg.playerok.auto_complete_deals.enabled = false;
          cfg.playerok.auto_bump_items.enabled = false;
          cfg.playerok.notifications.enabled = true;
          cfg.web.enabled = true;
        }
      });
      await gctx.answerCallbackQuery({ text: `Пресет «${preset}» применён` }).catch(() => {});
      await this.deps.showView(gctx, this.renderHome());
      return true;
    }

    if (arg1 === 'toggle_web') {
      const cfg = storage.updateConfig((c) => {
        c.web.enabled = !c.web.enabled;
      });
      await gctx
        .answerCallbackQuery({
          text: `Веб-дашборд ${cfg.web.enabled ? 'включён (применится при перезапуске)' : 'отключён'}`,
        })
        .catch(() => {});
      await this.deps.showView(gctx, this.renderHome());
      return true;
    }

    if (arg1 === 'cookies') {
      this.deps.fsm.set(userId, { kind: 'edit_conn', field: 'pl_cookies' });
      await gctx.answerCallbackQuery().catch(() => {});
      await gctx.reply(
        '🍪 Отправьте строку Cookies из PlayerOK (например <code>token=...; __ddg5_=...</code>) или /cancel.\n' +
          'Секрет сохранится в <code>.credentials.yaml</code> (chmod 0600).',
        { parse_mode: 'HTML' },
      );
      return true;
    }

    if (arg1 === 'test') {
      const playerok = this.deps.getPlayerok();
      if (!playerok) {
        await gctx
          .answerCallbackQuery({ text: 'Адаптер PlayerOK не подключён', show_alert: true })
          .catch(() => {});
        return true;
      }
      try {
        const acc = await playerok.refreshAccount();
        const text = acc
          ? `✅ Подключено: ${acc.username} (баланс: ${acc.profile?.balance?.available ?? 0}₽)`
          : '⚠️ Аккаунт не авторизован';
        await gctx.answerCallbackQuery({ text: text.slice(0, 180), show_alert: true }).catch(() => {});
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await gctx
          .answerCallbackQuery({ text: `❌ Ошибка: ${msg.slice(0, 150)}`, show_alert: true })
          .catch(() => {});
      }
      await this.deps.showView(gctx, this.renderHome());
      return true;
    }

    return false;
  }
}
