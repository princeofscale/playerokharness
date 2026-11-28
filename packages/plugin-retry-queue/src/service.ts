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
  type UpdateTaskOptions,
} from './types.js';
import { RetryQueueStoreRepository } from './queue-store.js';
import { RetryLeaseManager } from './lease-manager.js';

export * from './types.js';
export { RetryQueueStoreRepository } from './queue-store.js';
export { RetryLeaseManager } from './lease-manager.js';

const KIND_LABELS: Record<string, string> = {
  publish_item: 'Публикация лота',
  bump_item: 'Поднятие лота',
  send_message: 'Отправка сообщения',
  update_deal: 'Обновление сделки',
  request_withdrawal: 'Заявка на вывод',
};

function describeTask(task: Pick<RetryTask, 'id' | 'kind' | 'payload'>): string {
  const label = KIND_LABELS[task.kind] ?? task.kind;
  const itemName = typeof task.payload.itemName === 'string' && task.payload.itemName.trim()
    ? ` «${task.payload.itemName.trim()}»`
    : '';
  return `${label}${itemName} (#${task.id})`;
}

function formatWaitDuration(nextRunAt: string, now: Date): string {
  const diffSec = Math.max(0, Math.round((Date.parse(nextRunAt) - now.getTime()) / 1000));
  if (diffSec < 60) return `${diffSec}с`;
  const min = Math.floor(diffSec / 60);
  const sec = diffSec % 60;
  return sec > 0 ? `${min}м ${sec}с` : `${min}м`;
}

function isNonRetryableError(err: unknown): boolean {
  if (err instanceof PermanentTaskError) return true;
  if (!(err instanceof Error)) return false;
  if (
    err.name === 'UnauthorizedError' ||
    err.name === 'BotCheckDetectedError' ||
    err.name === 'AccountBlockedError'
  ) {
    return true;
  }
  const statusCode = (err as { statusCode?: unknown }).statusCode;
  if (
    typeof statusCode === 'number' &&
    statusCode >= 400 &&
    statusCode < 500 &&
    statusCode !== 408 &&
    statusCode !== 429
  ) {
    return true;
  }
  return /Cannot query field|Unknown argument|Variable .* got invalid value/i.test(err.message);
}

export class RetryQueueService extends Service {
  static provide = 'retryQueue';
  static inject = ['storage', 'playerok'];

  private readonly log;
  private readonly handlers = new Map<string, RetryTaskHandler>();
  private readonly inFlight = new Set<string>();
  private readonly completedInProcess = new Set<string>();
  private readonly repo: RetryQueueStoreRepository;
  private readonly leases: RetryLeaseManager;
  private readonly leaseMs: number;
  private expiredLeases = 0;
  private prunedTasks = 0;

  constructor(ctx: Context, config: RetryQueueConfig = {}) {
    super(ctx, 'retryQueue');
    this.log = ctx.logger('retryQueue');

    const baseDelayMs = config.baseDelayMs ?? 10_000;
    const maxDelayMs = config.maxDelayMs ?? 15 * 60 * 1000;
    const defaultMaxAttempts = config.defaultMaxAttempts ?? 5;
    const leaseMs = config.leaseMs ?? 5 * 60 * 1000;
    this.leaseMs = leaseMs;
    const deadRetentionDays = config.deadRetentionDays ?? 14;
    const maxTasks = config.maxTasks ?? 500;

    ctx.storage.registerStore<RetryQueueStore>({
      name: RETRY_QUEUE_STORE_KEY,
      relativePath: 'bot_data/retry_queue.json',
      schema: RetryQueueStoreSchema,
      defaultValue: () => ({ paused: false, tasks: [] }),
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
    this.registerHandler('send_message', async (payload, task) => {
      const chatId = String(payload.chatId ?? '');
      const text = typeof payload.text === 'string' ? payload.text : null;
      if (!chatId || !text) {
        throw new Error('send_message: отсутствует chatId или text');
      }
      const epoch = task.leaseEpoch ?? 0;
      const intentKey = task.dedupeKey ?? `task:${task.id}`;
      const priorIntent = this.ctx.storage.getOperationIntent('send_message', intentKey);
      if (priorIntent?.status === 'COMPLETED') {
        return;
      }
      if (priorIntent?.status === 'SUBMITTING') {
        try {
          const recent = await this.ctx.playerok.getChatMessages(chatId, 12);
          const createdMs = Date.parse(task.createdAt);
          const alreadySent = recent.some(
            (m) =>
              m.text === text &&
              (Number.isNaN(createdMs) || Date.parse(m.createdAt) >= createdMs - 60_000),
          );
          if (alreadySent) {
            this.ctx.storage.completeOperationIntent('send_message', intentKey, priorIntent.leaseEpoch, 'reconciled');
            return;
          }
        } catch {
          // Reconcile read best-effort: fall through to send
        }
      }
      const claimState = this.ctx.storage.claimOperationIntent('send_message', intentKey, epoch, chatId);
      if (claimState === 'already_completed') return;

      const sent = await this.ctx.playerok.sendMessage(chatId, text, {
        excludeWatermark: Boolean(payload.excludeWatermark),
        markChatAsRead:
          typeof payload.markChatAsRead === 'boolean' ? payload.markChatAsRead : undefined,
        maxAttempts: 1,
      });
      if (!sent) {
        this.ctx.storage.failOperationIntent('send_message', intentKey, epoch, 'sendMessage returned null');
        throw new Error(`sendMessage вернул null для чата ${chatId}`);
      }
      this.ctx.storage.completeOperationIntent('send_message', intentKey, epoch, sent.id);
    });

    this.registerHandler('update_deal', async (payload, task) => {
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
      const epoch = task.leaseEpoch ?? 0;
      const intentKey = `${dealId}:${rawStatus}`;
      const priorIntent = this.ctx.storage.getOperationIntent('update_deal', intentKey);
      if (priorIntent?.status === 'COMPLETED') {
        if (rawStatus === ItemDealStatuses.SENT) this.ctx.storage.markDealCompleted(dealId);
        return;
      }
      if (priorIntent?.status === 'SUBMITTING') {
        try {
          const deal = await this.ctx.playerok.getDeal(dealId);
          if (
            deal.status === rawStatus ||
            (rawStatus === ItemDealStatuses.SENT &&
              (deal.status === ItemDealStatuses.CONFIRMED ||
                deal.status === ItemDealStatuses.CONFIRMED_AUTOMATICALLY))
          ) {
            this.ctx.storage.completeOperationIntent('update_deal', intentKey, priorIntent.leaseEpoch, 'reconciled');
            if (rawStatus === ItemDealStatuses.SENT) this.ctx.storage.markDealCompleted(dealId);
            return;
          }
        } catch {
          // fall through to mutation
        }
      }
      const claimState = this.ctx.storage.claimOperationIntent('update_deal', intentKey, epoch, rawStatus);
      if (claimState === 'already_completed') return;

      await this.ctx.playerok.updateDeal(dealId, rawStatus);
      this.ctx.storage.completeOperationIntent('update_deal', intentKey, epoch, rawStatus);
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

  public isQueuePaused(): boolean {
    return this.repo.isPaused();
  }

  public async pauseQueue(): Promise<boolean> {
    const paused = await this.repo.setPaused(true);
    this.log.info('Очередь повторов поставлена на паузу');
    return paused;
  }

  public async resumeQueue(): Promise<boolean> {
    const paused = await this.repo.setPaused(false);
    this.log.info('Обработка очереди повторов возобновлена');
    return paused;
  }

  public async enqueue(options: EnqueueTaskOptions, now: Date = new Date()): Promise<RetryTask> {
    const { task, deduplicated } = await this.repo.enqueueWithStatus(options, now);
    if (!deduplicated) {
      this.log.warn(
        `Поставлено в очередь: ${describeTask(task)}${task.lastError ? ` — ${task.lastError}` : ''}`,
      );
      await this.emitSafely('retry/enqueued', task);
    }
    return task;
  }

  public async processDue(now: Date = new Date()): Promise<ProcessDueResult> {
    if (this.repo.isPaused()) {
      return { succeeded: 0, rescheduled: 0, deadLettered: 0 };
    }

    const dueIds = this.list()
      .filter((task) => this.leases.isDue(task, now))
      .map((task) => task.id);

    let succeeded = 0;
    let rescheduled = 0;
    let deadLettered = 0;

    for (const id of dueIds) {
      if (this.repo.isPaused()) break;
      if (this.inFlight.has(id) || this.completedInProcess.has(id)) continue;

      const outcome = await this.executeTaskById(id, now);
      if (outcome === 'succeeded') succeeded += 1;
      else if (outcome === 'rescheduled') rescheduled += 1;
      else if (outcome === 'dead') deadLettered += 1;
    }

    const pruned = await this.leases.prune(now);
    if (pruned > 0) {
      this.prunedTasks += pruned;
      this.log.info(`Очередь повторов: очищено устаревших задач — ${pruned}`);
    }

    return { succeeded, rescheduled, deadLettered };
  }

  public async runTaskNow(
    taskId: string,
    now: Date = new Date(),
  ): Promise<{ ok: boolean; status: 'succeeded' | 'rescheduled' | 'dead' | 'not_found' | 'busy' }> {
    if (this.inFlight.has(taskId)) {
      return { ok: false, status: 'busy' };
    }
    const existing = this.list().find((t) => t.id === taskId);
    if (!existing) return { ok: false, status: 'not_found' };
    if (existing.status === 'paused' || existing.status === 'dead') {
      await this.repo.resumeTask(taskId, now);
    } else if (existing.status === 'pending') {
      await this.repo.updateTask(taskId, { delaySeconds: 0 }, now);
    }
    const outcome = await this.executeTaskById(taskId, now);
    if (outcome === 'skipped') return { ok: false, status: 'busy' };
    return { ok: outcome === 'succeeded', status: outcome };
  }

  private async executeTaskById(
    id: string,
    now: Date,
  ): Promise<'succeeded' | 'rescheduled' | 'dead' | 'skipped'> {
    if (this.inFlight.has(id) || this.completedInProcess.has(id)) return 'skipped';

    this.inFlight.add(id);
    try {
      const claim = await this.leases.claimTask(id, now);
      if (!claim.task) return 'skipped';
      const task = claim.task;

      if (claim.reclaimedLease) {
        this.expiredLeases += 1;
        this.log.warn(
          `${describeTask(task)}: просроченная аренда (${claim.previousClaimedBy ?? 'владелец неизвестен'}) возвращена в обработку`,
        );
        await this.emitSafely('retry/lease-reclaimed', task);
      }

      const epoch = task.leaseEpoch ?? 0;
      const handler = this.handlers.get(task.kind);
      if (!handler) {
        const becameDead = await this.handleFailure(
          id,
          `Нет зарегистрированного обработчика для типа «${task.kind}»`,
          now,
          false,
          epoch,
        );
        return becameDead ? 'dead' : 'rescheduled';
      }

      let failed = false;
      let handlerError: unknown;
      const leaseLostController = new AbortController();
      const timeoutMs = Math.max(1_000, this.leaseMs - 3_000);
      const signal = AbortSignal.any([
        leaseLostController.signal,
        AbortSignal.timeout(timeoutMs),
      ]);
      const stopHeartbeat = this.leases.startHeartbeat(id, epoch, () => {
        leaseLostController.abort(new Error(`Аренда задачи #${id} (epoch ${epoch}) утрачена`));
      });
      try {
        await handler(task.payload, task, signal);
        if (leaseLostController.signal.aborted) {
          throw leaseLostController.signal.reason ?? new Error('Аренда задачи утрачена во время выполнения');
        }
      } catch (err) {
        failed = true;
        handlerError = err;
      } finally {
        stopHeartbeat();
      }

      if (!failed) {
        const current = this.list().find((t) => t.id === id);
        if (current && (current.leaseEpoch ?? 0) !== epoch) {
          this.log.warn(`${describeTask(task)}: эпоха аренды изменилась (${epoch} -> ${current.leaseEpoch}), пропуск завершения`);
          return 'skipped';
        }
        this.completedInProcess.add(id);
        try {
          await this.removeTask(id);
          this.completedInProcess.delete(id);
        } catch (err) {
          this.log.error(
            `${describeTask(task)} выполнена, но не удалена из очереди: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        this.log.info(`Выполнено из очереди: ${describeTask(task)}`);
        await this.emitSafely('retry/succeeded', task);
        return 'succeeded';
      }

      const message = handlerError instanceof Error ? handlerError.message : String(handlerError);
      const becameDead = await this.handleFailure(
        id,
        message,
        now,
        isNonRetryableError(handlerError),
        epoch,
      );
      return becameDead ? 'dead' : 'rescheduled';
    } finally {
      this.inFlight.delete(id);
    }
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
    expectedEpoch?: number,
  ): Promise<boolean> {
    const task = await this.leases.recordFailure(taskId, errorMessage, now, forceDead, expectedEpoch);
    if (!task) return false;

    if (task.status === 'dead') {
      this.log.error(
        `${describeTask(task)} остановлена после ${task.attempts}/${task.maxAttempts} попыток: ${errorMessage}`,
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
      `${describeTask(task)}: попытка ${task.attempts}/${task.maxAttempts} не удалась (повтор через ${formatWaitDuration(task.nextRunAt, now)}) — ${errorMessage}`,
    );
    return false;
  }

  public pauseTask(taskId: string): Promise<boolean> {
    return this.repo.pauseTask(taskId);
  }

  public resumeTask(taskId: string, now: Date = new Date()): Promise<boolean> {
    return this.repo.resumeTask(taskId, now);
  }

  public updateTask(
    taskId: string,
    patch: UpdateTaskOptions,
    now: Date = new Date(),
  ): Promise<RetryTask | null> {
    return this.repo.updateTask(taskId, patch, now);
  }

  public pauseAll(): Promise<number> {
    return this.repo.pauseAll();
  }

  public resumeAll(now: Date = new Date()): Promise<number> {
    return this.repo.resumeAll(now);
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

  public clearPending(): Promise<number> {
    return this.repo.clearPending();
  }

  public clearAll(): Promise<number> {
    return this.repo.clearAll();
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
