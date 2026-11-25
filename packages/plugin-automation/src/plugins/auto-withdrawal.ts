import {
  Context,
  isDue,
  safeInterval,
  Service,
  TransactionProviderIds,
} from '@pkh/core';
import '@pkh/adapter';
import { announceSafely, notifySafely } from '../notify.js';
import { auditOnce } from '../audit.js';

export interface AutoWithdrawalConfig {
  tickIntervalMs?: number;
  enableTimer?: boolean;
}

export class AutoWithdrawalService extends Service {
  static provide = 'autoWithdrawal';
  static inject = ['storage', 'playerok'];

  private readonly log;
  /** Short cooldown after a transient account-refresh failure so tick() retries without burning the 24h interval. */
  private lastTransientFailureMs = 0;
  private static readonly TRANSIENT_COOLDOWN_MS = 5 * 60 * 1000;

  constructor(ctx: Context, config: AutoWithdrawalConfig = {}) {
    super(ctx, 'autoWithdrawal');
    this.log = ctx.logger('automation.withdrawal');

    if (config.enableTimer !== false) {
      const tickMs = config.tickIntervalMs ?? 10_000;
      // safeInterval: updateConfig() в requestWithdrawal() вызывается до try и при ошибке
      // записи файла ронял процесс через unhandledRejection.
      safeInterval(ctx, () => this.tick(), tickMs, 'autoWithdrawal:timer');
    }
  }

  public async tick(now: Date = new Date()): Promise<void> {
    const aw = this.ctx.storage.getConfig().playerok.auto_withdrawal;
    if (!aw.enabled) return;
    if (!isDue(aw.last_time, aw.interval, now)) return;
    if (
      this.lastTransientFailureMs > 0 &&
      now.getTime() - this.lastTransientFailureMs < AutoWithdrawalService.TRANSIENT_COOLDOWN_MS
    ) {
      return;
    }
    await this.requestWithdrawal(now);
  }

  public async requestWithdrawal(
    now: Date = new Date(),
  ): Promise<{ ok: boolean; amount: number; error?: string }> {
    const aw = this.ctx.storage.getConfig().playerok.auto_withdrawal;

    let balance = 0;
    try {
      const account = await this.ctx.playerok.refreshAccount();
      if (!account) {
        // Account fetch failed before any withdrawal call was attempted: keep last_time
        // intact so a single transient 502/network hiccup does not burn the whole 24h window.
        this.lastTransientFailureMs = now.getTime();
        throw new Error('Не удалось получить баланс PlayerOK (сессия истекла или нет сети)');
      }
      this.lastTransientFailureMs = 0;

      // Stamp the schedule window once the account is reachable (prevents 10s spam on
      // low balance or missing credentials, and prevents overlapping withdrawal attempts).
      this.ctx.storage.updateConfig((c) => {
        c.playerok.auto_withdrawal.last_time = now.toISOString();
      });

      balance = account.profile.balance?.withdrawable ?? 0;

      if (balance <= 500) {
        throw new Error('Слишком маленький баланс. Транзакция должна быть на сумму более 500₽');
      }

      let provider: TransactionProviderIds;
      let destination: string;
      let sbpBankMemberId: string | null = null;

      if (aw.credentials_type === 'card') {
        provider = TransactionProviderIds.BANK_CARD_RU;
        destination = aw.card_id;
      } else if (aw.credentials_type === 'sbp') {
        provider = TransactionProviderIds.SBP;
        destination = aw.sbp_phone_number;
        sbpBankMemberId = aw.sbp_bank_id || null;
      } else if (aw.credentials_type === 'usdt') {
        provider = TransactionProviderIds.USDT;
        destination = aw.usdt_address;
      } else {
        throw new Error('Не указан способ вывода средств (card / sbp / usdt)');
      }

      if (!destination) {
        throw new Error('Не заполнены реквизиты вывода');
      }

      const tx = await this.ctx.playerok.requestWithdrawal({
        provider,
        account: destination,
        value: balance,
        sbpBankMemberId,
      });

      this.log.info(`Создана заявка на вывод ${balance}₽ (ID: ${tx.id}, провайдер: ${provider})`);
      auditOnce(this.ctx, {
        action: 'withdrawal.requested',
        title: `Создана заявка на вывод ${balance}₽`,
        details: { transactionId: tx.id, amount: balance, provider },
      });

      await announceSafely(this.ctx, 'withdrawal/requested', {
        transactionId: tx.id,
        amount: balance,
        provider,
      });
      return { ok: true, amount: balance };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.error(`Ошибка авто-вывода (${balance}₽): ${message}`);
      auditOnce(this.ctx, {
        action: 'withdrawal.failed',
        outcome: 'failed',
        title: `Ошибка авто-вывода (${balance}₽)`,
        // Never the destination: a card number / phone / wallet is a credential.
        details: { amount: balance, error: message },
      });
      await notifySafely(this.ctx, {
        eventKey: 'withdrawal_requested',
        title: `❌ Ошибка при создании транзакции на вывод ${balance}₽`,
        body: `<blockquote>${message}</blockquote>`,
      });
      return { ok: false, amount: 0, error: message };
    }
  }
}

declare module 'cordis' {
  interface Context {
    autoWithdrawal: AutoWithdrawalService;
  }
}
