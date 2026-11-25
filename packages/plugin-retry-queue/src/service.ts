import {
  Context,
  escapeHtml,
  ItemDealStatuses,
  safeInterval,
  Service,
  TransactionProviderIds,
} from '@pkh/core';
import '@pkh/adapter';
import {
  currentWorkerId,
  ITEM_DEAL_STATUS_VALUES,
  isItemDealStatus,
  PermanentTaskError,
  RETRY_QUEUE_STORE_KEY,
  RetryQueueStoreSchema,
  type EnqueueTaskOptions,
  type ProcessDueResult,
  type RetryQueueConfig,
  type RetryQueueStats,
  type RetryQueueStore,
  type RetryTask,
  type RetryTaskHandler,
  type RetryTaskStatus,
} from './types.js';
import { RetryQueueStoreRepository } from './queue-store.js';
import { RetryLeaseManager } from './lease-manager.js';

export * from './types.js';
export { RetryQueueStoreRepository } from './queue-store.js';
export { RetryLeaseManager } from './lease-manager.js';

export class RetryQueueService extends Service {
  static provide = 'retryQueue';
  static inject = ['storage', 'playerok'];

  private readonly log;
  private readonly handlers = new Map<string, RetryTaskHandler>();
  private readonly inFlight = new Set<string>();
  private readonly completedInProcess = new Set<string>();
  private readonly repo: RetryQueueStoreRepository;
  private readonly leases: RetryLeaseManager;
  private expiredLeases = 0;
  private prunedTasks = 0;

  constructor(ctx: Context, config: RetryQueueConfig = {}) {
    super(ctx, 'retryQueue');
    this.log = ctx.logger('retryQueue');

    const baseDelayMs = config.baseDelayMs ?? 10_000;
    const maxDelayMs = config.maxDelayMs ?? 15 * 60 * 1000;
    const defaultMaxAttempts = config.defaultMaxAttempts ?? 5;
    const leaseMs = config.leaseMs ?? 5 * 60 * 1000;
    const deadRetentionDays = config.deadRetentionDays ?? 14;
    const maxTasks = config.maxTasks ?? 500;

    ctx.storage.registerStore<RetryQueueStore>({
      name: RETRY_QUEUE_STORE_KEY,
      relativePath: 'bot_data/retry_queue.json',
      schema: RetryQueueStoreSchema,
      defaultValue: () => ({ tasks: [] }),
      restoreMissing: true,
      exportable: false,
    });

    this.repo = new RetryQueueStoreRepository(ctx.storage, baseDelayMs, defaultMaxAttempts);
    this.leases = new RetryLeaseManager(ctx.storage, {
      workerId: currentWorkerId(),
      leaseMs,
      baseDelayMs,
      maxDelayMs,
      deadRetentionDays,
      maxTasks,
      onHeartbeatError: (taskId, err) => {
        this.log.debug(
          `Не удалось продлить аренду задачи #${taskId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      },
    });

    this.registerBuiltInHandlers();

    ctx.effect(() => {
      return () => {
        this.leases.disposeAllHeartbeats();
      };
    }, 'retryQueue:heartbeats');

    if (config.enableTimer !== false) {
      const pollMs = config.pollIntervalMs ?? 5_000;
      safeInterval(
        ctx,
        async () => {
          await this.processDue();
        },
        pollMs,
        'retryQueue:poll',
      );
    }
  }

  private registerBuiltInHandlers(): void {
    this.registerHandler('send_message', async (payload) => {
      const chatId = String(payload.chatId ?? '');
      const text = typeof payload.text === 'string' ? payload.text : null;
      if (!chatId || !text) {
        throw new Error('send_message: отсутствует chatId или text');
      }
      const sent = await this.ctx.playerok.sendMessage(chatId, text, {
        excludeWatermark: Boolean(payload.excludeWatermark),
        markChatAsRead:
          typeof payload.markChatAsRead === 'boolean' ? payload.markChatAsRead : undefined,
        maxAttempts: 1,
      });
      if (!sent) {
        throw new Error(`sendMessage вернул null для чата ${chatId}`);
      }
    });

    this.registerHandler('update_deal', async (payload) => {
      const dealId = String(payload.dealId ?? '');
      const rawStatus = String(payload.status ?? '');
      if (!dealId || !rawStatus) {
        throw new Error('update_deal: отсутствует dealId или status');
      }
      if (!isItemDealStatus(rawStatus)) {
        throw new PermanentTaskError(
          `update_deal: недопустимый статус сделки «${rawStatus}» (допустимо: ${ITEM_DEAL_STATUS_VALUES.join(', ')})`,
        );
      }
      await this.ctx.playerok.updateDeal(dealId, rawStatus);
      if (rawStatus === ItemDealStatuses.SENT) {
        this.ctx.storage.markDealCompleted(dealId);
      }
    });

    this.registerHandler('publish_item', async (payload) => {
      const itemId = String(payload.itemId ?? '');
      const priorityStatusId = String(payload.priorityStatusId ?? '');
      if (!itemId || !priorityStatusId) {
        throw new Error('publish_item: отсутствует itemId или priorityStatusId');
      }
      await this.ctx.playerok.publishItem(itemId, priorityStatusId);
    });

    this.registerHandler('request_withdrawal', async (payload) => {
      const account = String(payload.account ?? '');
      const value = Number(payload.value ?? 0);
      const provider = String(payload.provider ?? '') as TransactionProviderIds;
      const sbpBankMemberId =
        typeof payload.sbpBankMemberId === 'string' && payload.sbpBankMemberId
          ? payload.sbpBankMemberId
          : null;
      if (!account) {
        throw new PermanentTaskError('request_withdrawal: не указаны реквизиты вывода');
      }
      if (!Number.isFinite(value) || value <= 0) {
        throw new PermanentTaskError('request_withdrawal: некорректная сумма вывода');
      }
      if (!Object.values(TransactionProviderIds).includes(provider)) {
        throw new PermanentTaskError(
          `request_withdrawal: недопустимый провайдер «${String(payload.provider)}»`,
        );
      }
      const tx = await this.ctx.playerok.requestWithdrawal({
        provider,
        account,
        value,
        sbpBankMemberId,
      });
      if (!tx?.id) {
        throw new Error('requestWithdrawal вернул пустую транзакцию');
      }
      try {
        this.ctx.storage.updateConfig((c) => {
          c.playerok.auto_withdrawal.last_time = new Date().toISOString();
        });
      } catch (err) {
        this.log.warn(
          `request_withdrawal: не удалось обновить last_time: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      this.ctx.get('audit', false)?.record({
        action: 'withdrawal.requested',
        title: `Создана заявка на вывод ${value}₽ (повтор из очереди)`,
        details: { transactionId: tx.id, amount: value, provider },
      });
      try {
        await this.ctx.parallel('withdrawal/requested', {
          transactionId: tx.id,
          amount: value,
          provider,
        });
      } catch (err) {
        this.log.error(
          `request_withdrawal: ошибка слушателя withdrawal/requested: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    this.registerHandler('bump_item', async (payload) => {
      const itemId = String(payload.itemId ?? '');
      const priorityStatusId = String(payload.priorityStatusId ?? '');
      if (!itemId || !priorityStatusId) {
        throw new Error('bump_item: отсутствует itemId или priorityStatusId');
      }
      await this.ctx.playerok.increaseItemPriorityStatus(itemId, priorityStatusId);
    });
  }

  public registerHandler(kind: string, handler: RetryTaskHandler): () => void {
    this.handlers.set(kind, handler);
    return () => {
      if (this.handlers.get(kind) === handler) {
        this.handlers.delete(kind);
      }
    };
  }

  public list(status?: RetryTaskStatus): RetryTask[] {
    return this.repo.list(status);
  }

  public getStats(detailed = false): RetryQueueStats {
    return this.repo.getStats(detailed, {
      expiredLeases: this.expiredLeases,
      prunedTasks: this.prunedTasks,
    });
  }

  public async enqueue(options: EnqueueTaskOptions, now: Date = new Date()): Promise<RetryTask> {
    const task = await this.repo.enqueue(options, now);
    this.log.warn(
      `Задача поставлена в очередь повторов: [${task.kind}] #${task.id}${task.lastError ? ` (${task.lastError})` : ''}`,
    );
    await this.emitSafely('retry/enqueued', task);
    return task;
  }

  public async processDue(now: Date = new Date()): Promise<ProcessDueResult> {
    const dueIds = this.list()
      .filter((task) => this.leases.isDue(task, now))
      .map((task) => task.id);

    let succeeded = 0;
    let rescheduled = 0;
    let deadLettered = 0;

    for (const id of dueIds) {
      if (this.inFlight.has(id) || this.completedInProcess.has(id)) continue;

      this.inFlight.add(id);
      try {
        const claim = await this.leases.claimTask(id, now);
        if (!claim.task) continue;
        const task = claim.task;

        if (claim.reclaimedLease) {
          this.expiredLeases += 1;
          this.log.warn(
            `Задача [${task.kind}] #${task.id}: просроченная аренда (${claim.previousClaimedBy ?? 'владелец неизвестен'}) возвращена в обработку`,
          );
          await this.emitSafely('retry/lease-reclaimed', task);
        }

        const handler = this.handlers.get(task.kind);
        if (!handler) {
          const becameDead = await this.handleFailure(
            id,
            `Нет зарегистрированного обработчика для типа «${task.kind}»`,
            now,
            false,
          );
          if (becameDead) deadLettered += 1;
          else rescheduled += 1;
          continue;
        }

        let failed = false;
        let handlerError: unknown;
        const stopHeartbeat = this.leases.startHeartbeat(id);
        try {
          await handler(task.payload, task);
        } catch (err) {
          failed = true;
          handlerError = err;
        } finally {
          stopHeartbeat();
        }

        if (!failed) {
          this.completedInProcess.add(id);
          try {
            await this.removeTask(id);
            this.completedInProcess.delete(id);
          } catch (err) {
            this.log.error(
              `Задача [${task.kind}] #${id} выполнена, но не удалена из очереди: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          succeeded += 1;
          this.log.info(`Повторная задача [${task.kind}] #${id} успешно выполнена`);
          await this.emitSafely('retry/succeeded', task);
          continue;
        }

        const message = handlerError instanceof Error ? handlerError.message : String(handlerError);
        const becameDead = await this.handleFailure(
          id,
          message,
          now,
          handlerError instanceof PermanentTaskError,
        );
        if (becameDead) deadLettered += 1;
        else rescheduled += 1;
      } finally {
        this.inFlight.delete(id);
      }
    }

    const pruned = await this.leases.prune(now);
    if (pruned > 0) {
      this.prunedTasks += pruned;
      this.log.info(`Очередь повторов: удалено задач по политике хранения — ${pruned}`);
    }

    return { succeeded, rescheduled, deadLettered };
  }

  private async emitSafely(
    event: 'retry/enqueued' | 'retry/succeeded' | 'retry/dead-letter' | 'retry/lease-reclaimed',
    task: RetryTask,
  ): Promise<void> {
    try {
      await this.ctx.parallel(event, task);
    } catch (err) {
      this.log.error(
        `Обработчик события «${event}» завершился ошибкой: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async handleFailure(
    taskId: string,
    errorMessage: string,
    now: Date,
    forceDead: boolean,
  ): Promise<boolean> {
    const task = await this.leases.recordFailure(taskId, errorMessage, now, forceDead);
    if (!task) return false;

    if (task.status === 'dead') {
      this.log.error(
        `Задача [${task.kind}] #${task.id} переведена в Dead-Letter после ${task.attempts} попыток: ${errorMessage}`,
      );
      await this.emitSafely('retry/dead-letter', task);
      try {
        await this.ctx.parallel('notify/log', {
          title: `☠️ Задача <code>${escapeHtml(task.kind)}</code> #${escapeHtml(task.id)} попала в Dead-Letter`,
          body: `Попыток: <b>${task.attempts}/${task.maxAttempts}</b>\nОшибка: <blockquote>${escapeHtml(errorMessage)}</blockquote>`,
          buttons: [
            [
              { text: '♻️ Повторить', callbackData: `rq:retry:${task.id}` },
              { text: '🗑 Удалить', callbackData: `rq:del:${task.id}` },
            ],
            [{ text: '🔁 Открыть очередь', callbackData: 'menu:retry_queue' }],
          ],
        });
      } catch (err) {
        this.log.error(
          `Не удалось отправить уведомление о Dead-Letter задаче #${task.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return true;
    }

    this.log.warn(
      `Задача [${task.kind}] #${task.id} не удалась (${task.attempts}/${task.maxAttempts}), следующая попытка в ${task.nextRunAt}: ${errorMessage}`,
    );
    return false;
  }

  public retryDeadTask(taskId: string, now: Date = new Date()): Promise<boolean> {
    return this.repo.retryDeadTask(taskId, now);
  }

  public retryAllDead(now: Date = new Date()): Promise<number> {
    return this.repo.retryAllDead(now);
  }

  public removeTask(taskId: string): Promise<boolean> {
    return this.repo.removeTask(taskId);
  }

  public clearDead(): Promise<number> {
    return this.repo.clearDead();
  }
}

declare module 'cordis' {
  interface Context {
    retryQueue: RetryQueueService;
  }

  interface Events {
    /** @mode parallel */
    'retry/enqueued'(task: RetryTask): void | Promise<void>;
    /** @mode parallel */
    'retry/succeeded'(task: RetryTask): void | Promise<void>;
    /** @mode parallel */
    'retry/dead-letter'(task: RetryTask): void | Promise<void>;
    /** @mode parallel */
    'retry/lease-reclaimed'(task: RetryTask): void | Promise<void>;
  }
}
