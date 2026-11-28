import type { StorageService } from '@pkh/core';
import {
  nextDelay,
  RETRY_QUEUE_STORE_KEY,
  type ClaimOutcome,
  type RetryQueueStore,
  type RetryTask,
} from './types.js';

export interface LeaseManagerConfig {
  workerId: string;
  leaseMs: number;
  baseDelayMs: number;
  maxDelayMs: number;
  deadRetentionDays: number;
  maxTasks: number;
  onHeartbeatError?: (taskId: string, err: unknown) => void;
}

/**
 * Manages atomic task leases, heartbeat renewals, failure rescheduling, and DLQ retention.
 */
export class RetryLeaseManager {
  private readonly activeHeartbeats = new Set<NodeJS.Timeout>();

  constructor(
    private readonly storage: StorageService,
    private readonly cfg: LeaseManagerConfig,
  ) {}

  public isDue(task: RetryTask, now: Date): boolean {
    if (task.status === 'processing') return this.isLeaseExpired(task, now);
    if (task.status !== 'pending') return false;
    const runMs = Date.parse(task.nextRunAt);
    return Number.isNaN(runMs) || runMs <= now.getTime();
  }

  public isLeaseExpired(task: RetryTask, now: Date): boolean {
    const claimedMs = task.claimedAt ? Date.parse(task.claimedAt) : Number.NaN;
    if (Number.isNaN(claimedMs)) return true;
    return now.getTime() - claimedMs >= this.cfg.leaseMs;
  }

  public async claimTask(taskId: string, now: Date): Promise<ClaimOutcome> {
    let outcome: ClaimOutcome = { task: null, reclaimedLease: false };

    await this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      const target = store.tasks.find((t) => t.id === taskId);
      if (!target) return;

      let reclaimedLease = false;
      if (target.status === 'processing') {
        if (!this.isLeaseExpired(target, now)) return;
        reclaimedLease = true;
      } else if (target.status !== 'pending') {
        return;
      }

      const previousClaimedBy = target.claimedBy;
      target.status = 'processing';
      target.claimedAt = now.toISOString();
      target.claimedBy = this.cfg.workerId;
      target.leaseEpoch = (target.leaseEpoch ?? 0) + 1;
      this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);

      outcome = { task: structuredClone(target), reclaimedLease, previousClaimedBy };
    });

    return outcome;
  }

  public async renewLease(taskId: string, expectedEpoch?: number): Promise<boolean> {
    let renewed = false;
    try {
      await this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
        const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
        const target = store.tasks.find((t) => t.id === taskId);
        if (
          !target ||
          target.status !== 'processing' ||
          target.claimedBy !== this.cfg.workerId ||
          (expectedEpoch !== undefined && (target.leaseEpoch ?? 0) !== expectedEpoch)
        ) {
          return;
        }
        target.claimedAt = new Date().toISOString();
        this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
        renewed = true;
      });
    } catch (err) {
      this.cfg.onHeartbeatError?.(taskId, err);
    }
    return renewed;
  }

  public startHeartbeat(
    taskId: string,
    expectedEpoch?: number,
    onLeaseLost?: () => void,
  ): () => void {
    const everyMs = Math.max(50, Math.floor(this.cfg.leaseMs / 3));
    const timer = setInterval(() => {
      void this.renewLease(taskId, expectedEpoch).then((ok) => {
        if (!ok) onLeaseLost?.();
      });
    }, everyMs);
    timer.unref?.();
    this.activeHeartbeats.add(timer);
    return () => {
      clearInterval(timer);
      this.activeHeartbeats.delete(timer);
    };
  }

  public disposeAllHeartbeats(): void {
    for (const timer of this.activeHeartbeats) {
      clearInterval(timer);
    }
    this.activeHeartbeats.clear();
  }

  public async recordFailure(
    taskId: string,
    errorMessage: string,
    now: Date,
    forceDead: boolean,
    expectedEpoch?: number,
  ): Promise<RetryTask | null> {
    let updatedTask: RetryTask | null = null;

    await this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      const target = store.tasks.find((t) => t.id === taskId);
      if (!target) return;
      if (expectedEpoch !== undefined && (target.leaseEpoch ?? 0) !== expectedEpoch) {
        return;
      }

      target.attempts += 1;
      target.lastError = errorMessage;
      target.status = 'pending';
      target.claimedAt = undefined;
      target.claimedBy = undefined;

      if (forceDead || target.attempts >= target.maxAttempts) {
        target.status = 'dead';
        target.deadAt = now.toISOString();
      } else {
        const backoff = nextDelay(target.attempts, this.cfg.baseDelayMs, this.cfg.maxDelayMs);
        target.nextRunAt = new Date(now.getTime() + backoff).toISOString();
      }

      updatedTask = structuredClone(target);
      this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
    });

    return updatedTask;
  }

  public async prune(now: Date): Promise<number> {
    let removed = 0;

    await this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      const cutoffMs = now.getTime() - this.cfg.deadRetentionDays * 24 * 60 * 60 * 1000;

      const kept: RetryTask[] = [];
      for (const task of store.tasks) {
        if (task.status === 'dead' && this.deadTaskTimestamp(task) < cutoffMs) {
          removed += 1;
          continue;
        }
        kept.push(task);
      }

      if (kept.length > this.cfg.maxTasks) {
        const deadEntries = kept
          .map((task, index) => ({
            index,
            timestamp: this.deadTaskTimestamp(task),
            isDead: task.status === 'dead',
          }))
          .filter((entry) => entry.isDead)
          .sort((a, b) => a.timestamp - b.timestamp);

        const dropped = new Set<number>();
        for (const entry of deadEntries) {
          if (kept.length - dropped.size <= this.cfg.maxTasks) break;
          dropped.add(entry.index);
        }

        if (dropped.size > 0) {
          const survivors = kept.filter((_, index) => !dropped.has(index));
          kept.length = 0;
          kept.push(...survivors);
          removed += dropped.size;
        }
      }

      if (removed > 0) {
        store.tasks = kept;
        this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      }
    });

    return removed;
  }

  private deadTaskTimestamp(task: RetryTask): number {
    for (const iso of [task.deadAt, task.nextRunAt, task.createdAt]) {
      const ms = iso ? Date.parse(iso) : Number.NaN;
      if (!Number.isNaN(ms)) return ms;
    }
    return 0;
  }
}
