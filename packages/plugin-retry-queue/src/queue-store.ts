import crypto from 'node:crypto';
import type { StorageService } from '@pkh/core';
import {
  RETRY_QUEUE_STORE_KEY,
  type EnqueueTaskOptions,
  type RetryQueueStats,
  type RetryQueueStore,
  type RetryTask,
  type RetryTaskStatus,
} from './types.js';

/**
 * Encapsulates persistent queue CRUD, deduplication, and Dead-Letter Queue operations.
 */
export class RetryQueueStoreRepository {
  constructor(
    private readonly storage: StorageService,
    private readonly baseDelayMs: number,
    private readonly defaultMaxAttempts: number,
  ) {}

  public list(status?: RetryTaskStatus): RetryTask[] {
    const tasks = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY).tasks;
    return status ? tasks.filter((t) => t.status === status) : [...tasks];
  }

  public getStats(
    detailed = false,
    counters: { expiredLeases: number; prunedTasks: number } = { expiredLeases: 0, prunedTasks: 0 },
  ): RetryQueueStats {
    const tasks = this.list();
    let dead = 0;
    let processing = 0;
    for (const t of tasks) {
      if (t.status === 'dead') dead += 1;
      else if (t.status === 'processing') processing += 1;
    }

    const stats: RetryQueueStats = {
      pending: tasks.length - dead,
      dead,
      total: tasks.length,
    };

    if (detailed) {
      stats.processing = processing;
      stats.expiredLeases = counters.expiredLeases;
      stats.pruned = counters.prunedTasks;
    }
    return stats;
  }

  public async enqueue(options: EnqueueTaskOptions, now: Date = new Date()): Promise<RetryTask> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);

      if (options.dedupeKey) {
        const existing = store.tasks.find(
          (t) => t.dedupeKey === options.dedupeKey && t.status !== 'dead',
        );
        if (existing) {
          if (options.error) {
            existing.lastError = options.error;
            this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
          }
          return existing;
        }
      }

      const delay = options.initialDelayMs ?? this.baseDelayMs;
      const created: RetryTask = {
        id: crypto.randomUUID().slice(0, 12),
        kind: options.kind,
        dedupeKey: options.dedupeKey,
        payload: structuredClone(options.payload),
        attempts: 0,
        maxAttempts: options.maxAttempts ?? this.defaultMaxAttempts,
        nextRunAt: new Date(now.getTime() + delay).toISOString(),
        createdAt: now.toISOString(),
        lastError: options.error,
        status: 'pending',
      };
      store.tasks.push(created);
      this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      return created;
    });
  }

  public async retryDeadTask(taskId: string, now: Date = new Date()): Promise<boolean> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      const target = store.tasks.find((t) => t.id === taskId);
      if (!target || target.status !== 'dead') return false;
      target.status = 'pending';
      target.attempts = 0;
      target.nextRunAt = now.toISOString();
      target.claimedAt = undefined;
      target.claimedBy = undefined;
      target.deadAt = undefined;
      this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      return true;
    });
  }

  public async retryAllDead(now: Date = new Date()): Promise<number> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      let count = 0;
      for (const task of store.tasks) {
        if (task.status === 'dead') {
          task.status = 'pending';
          task.attempts = 0;
          task.nextRunAt = now.toISOString();
          task.claimedAt = undefined;
          task.claimedBy = undefined;
          task.deadAt = undefined;
          count += 1;
        }
      }
      if (count > 0) {
        this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      }
      return count;
    });
  }

  public async removeTask(taskId: string): Promise<boolean> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      const prevLen = store.tasks.length;
      store.tasks = store.tasks.filter((t) => t.id !== taskId);
      if (store.tasks.length !== prevLen) {
        this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
        return true;
      }
      return false;
    });
  }

  public async clearDead(): Promise<number> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      const prevLen = store.tasks.length;
      store.tasks = store.tasks.filter((t) => t.status !== 'dead');
      const removed = prevLen - store.tasks.length;
      if (removed > 0) {
        this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      }
      return removed;
    });
  }
}
