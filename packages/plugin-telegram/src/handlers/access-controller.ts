import { InlineKeyboard, type Bot, type Context as GrammyContext } from 'grammy';
import type { Logger } from 'cordis';
import { escapeHtml, type Context } from '@pkh/core';
import {
  PASSWORD_MAX_ATTEMPTS,
  PASSWORD_WINDOW_MS,
  PasswordAttemptLimiter,
} from '../auth-rate-limit.js';
import type { InputStateStore } from '../fsm.js';
import { renderMainMenu, type RenderedView } from '../keyboards.js';

/**
 * OOP controller encapsulating Telegram panel access control:
 * owner link claiming, access request approval/denial, and brute-force-limited password auth.
 */
export class TelegramAccessController {
  private readonly passwordLimiter = new PasswordAttemptLimiter();

  constructor(
    private readonly ctx: Context,
    private readonly log: Logger,
    private readonly fsm: InputStateStore,
    private readonly showView: (gctx: GrammyContext, view: RenderedView, edit?: boolean) => Promise<void>,
  ) {}

  public async promptAuth(gctx: GrammyContext, userId: number): Promise<void> {
    if (this.ctx.access.isLegacyPasswordLogin()) {
      this.fsm.set(userId, { kind: 'auth_password' });
      await gctx.reply('🔑 Введите пароль администратора:');
      return;
    }

    if (this.ctx.access.getSignedUsers().length === 0) {
      await gctx.reply(
        '🔐 Владелец ещё не привязан. Перейдите по одноразовой ссылке из консоли запуска бота.',
      );
      return;
    }

    const kb = new InlineKeyboard().text('📩 Запросить доступ', 'access:request');
    await gctx.reply('🔒 У вас нет доступа к панели управления этим ботом.', { reply_markup: kb });
  }

  public async handleAccessCallback(bot: Bot, gctx: GrammyContext): Promise<void> {
    const userId = gctx.from?.id;
    if (!userId || !gctx.callbackQuery?.data) return;
    const [, action, targetStr] = gctx.callbackQuery.data.split(':');

    if (action === 'request') {
      if (!this.ctx.access.canRequestAccess(userId)) {
        await gctx.answerCallbackQuery({
          text: 'Заявка уже отправлена (повтор раз в 24ч)',
          show_alert: true,
        });
        return;
      }
      this.ctx.access.rememberRequest(userId, gctx.from?.username, gctx.from?.first_name);
      await gctx.answerCallbackQuery({ text: 'Заявка отправлена владельцу' }).catch(() => {});
      const owners = this.ctx.access.getSignedUsers();
      const kb = new InlineKeyboard()
        .text('✅ Одобрить', `access:approve:${userId}`)
        .text('❌ Отклонить', `access:deny:${userId}`);
      for (const ownerId of owners) {
        await bot.api
          .sendMessage(
            ownerId,
            `🔐 Запрос доступа от <b>${escapeHtml(gctx.from?.first_name || '')}</b> (@${escapeHtml(gctx.from?.username || '—')}, ID: <code>${userId}</code>)`,
            { parse_mode: 'HTML', reply_markup: kb },
          )
          .catch(() => {});
      }
      return;
    }

    if (!this.ctx.access.isSigned(userId)) {
      await gctx.answerCallbackQuery({ text: 'Нет прав', show_alert: true });
      return;
    }

    const targetId = Number(targetStr);
    if (action === 'approve' && Number.isFinite(targetId)) {
      this.ctx.access.addSignedUser(targetId);
      await gctx.editMessageText(`✅ Пользователю <code>${targetId}</code> выдан доступ`, {
        parse_mode: 'HTML',
      });
      await bot.api.sendMessage(targetId, '✅ Вам выдан доступ! Нажмите /start').catch(() => {});
    } else if (action === 'deny' && Number.isFinite(targetId)) {
      this.ctx.access.forgetRequest(targetId);
      await gctx.editMessageText(`❌ Заявка от <code>${targetId}</code> отклонена`, {
        parse_mode: 'HTML',
      });
    }
    await gctx.answerCallbackQuery().catch(() => {});
  }

  public async handlePasswordAttempt(
    gctx: GrammyContext,
    userId: number,
    text: string,
  ): Promise<void> {
    if (this.passwordLimiter.isBlocked(userId)) {
      const minutes = Math.max(1, Math.ceil(this.passwordLimiter.retryAfterSec(userId) / 60));
      this.log.warn(
        `Лимит попыток ввода пароля исчерпан: user ${userId} (${PASSWORD_MAX_ATTEMPTS} за ${PASSWORD_WINDOW_MS / 60_000} мин)`,
      );
      await gctx.reply(
        `⛔ Слишком много неверных попыток ввода пароля. Повторите через ~${minutes} мин.`,
      );
      return;
    }

    if (this.ctx.access.verifyPasswordLogin(userId, text)) {
      this.passwordLimiter.reset(userId);
      this.fsm.clear(userId);
      await gctx.reply('✅ Пароль принят! Вы авторизованы.');
      const playerok = this.ctx.get('playerok', false);
      const pluginActions = this.ctx.get('extensions', false)?.listTelegramActions() ?? [];
      await this.showView(
        gctx,
        renderMainMenu(
          Boolean(playerok?.isDryRun),
          playerok?.setupProblem ?? null,
          pluginActions,
          this.ctx.storage.getConfig().playerok.watermark.enabled,
        ),
        false,
      );
    } else {
      const failures = this.passwordLimiter.recordFailure(userId);
      const left = this.passwordLimiter.remainingAttempts(userId);
      this.log.warn(
        `Неверный пароль администратора: user ${userId}, попытка ${failures}/${PASSWORD_MAX_ATTEMPTS}`,
      );
      await gctx.reply(
        left > 0
          ? `❌ Неверный пароль. Осталось попыток: ${left}. Или /cancel`
          : `⛔ Слишком много неверных попыток. Повторите через ~${PASSWORD_WINDOW_MS / 60_000} мин.`,
      );
    }
  }
}
