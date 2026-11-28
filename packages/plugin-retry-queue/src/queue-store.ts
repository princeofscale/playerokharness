import crypto from 'node:crypto';
import type { StorageService } from '@pkh/core';
import {
  RETRY_QUEUE_STORE_KEY,
  type EnqueueTaskOptions,
  type RetryQueueStats,
  type RetryQueueStore,
  type RetryTask,
  type RetryTaskStatus,
  type UpdateTaskOptions,
} from './types.js';

/**
 * Encapsulates persistent queue CRUD, pause/resume, deduplication, and Dead-Letter Queue operations.
 */
export class RetryQueueStoreRepository {
  constructor(
    private readonly storage: StorageService,
    private readonly baseDelayMs: number,
    private readonly defaultMaxAttempts: number,
  ) {}

  public isPaused(): boolean {
    return Boolean(this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY).paused);
  }

  public async setPaused(paused: boolean): Promise<boolean> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      store.paused = Boolean(paused);
      this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      return store.paused;
    });
  }

  public list(status?: RetryTaskStatus): RetryTask[] {
    const tasks = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY).tasks;
    return status ? tasks.filter((t) => t.status === status) : [...tasks];
  }

  public getStats(
    detailed = false,
    counters: { expiredLeases: number; prunedTasks: number } = { expiredLeases: 0, prunedTasks: 0 },
  ): RetryQueueStats {
    const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
    const tasks = store.tasks;
    let dead = 0;
    let paused = 0;
    let processing = 0;
    for (const t of tasks) {
      if (t.status === 'dead') dead += 1;
      else if (t.status === 'paused') paused += 1;
      else if (t.status === 'processing') processing += 1;
    }

    const stats: RetryQueueStats = {
      pending: tasks.length - dead - paused,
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

  public async enqueueWithStatus(
    options: EnqueueTaskOptions,
    now: Date = new Date(),
  ): Promise<{ task: RetryTask; deduplicated: boolean }> {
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
          return { task: structuredClone(existing), deduplicated: true };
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
      return { task: structuredClone(created), deduplicated: false };
    });
  }

  public async enqueue(options: EnqueueTaskOptions, now: Date = new Date()): Promise<RetryTask> {
    const { task } = await this.enqueueWithStatus(options, now);
    return task;
  }

  public async pauseTask(taskId: string): Promise<boolean> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      const target = store.tasks.find((t) => t.id === taskId);
      if (!target || (target.status !== 'pending' && target.status !== 'processing')) return false;
      target.status = 'paused';
      target.claimedAt = undefined;
      target.claimedBy = undefined;
      this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      return true;
    });
  }

  public async resumeTask(taskId: string, now: Date = new Date()): Promise<boolean> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      const target = store.tasks.find((t) => t.id === taskId);
      if (!target || (target.status !== 'paused' && target.status !== 'dead')) return false;
      if (target.status === 'dead') {
        target.attempts = 0;
        target.deadAt = undefined;
      }
      target.status = 'pending';
      target.nextRunAt = now.toISOString();
      target.claimedAt = undefined;
      target.claimedBy = undefined;
      this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      return true;
    });
  }

  public async updateTask(
    taskId: string,
    patch: UpdateTaskOptions,
    now: Date = new Date(),
  ): Promise<RetryTask | null> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      const target = store.tasks.find((t) => t.id === taskId);
      if (!target) return null;

      if (patch.maxAttempts !== undefined) {
        const clamped = Math.max(1, Math.min(50, Math.trunc(patch.maxAttempts)));
        target.maxAttempts = clamped;
        if (target.status === 'dead' && target.attempts < clamped) {
          target.status = 'pending';
          target.deadAt = undefined;
        }
      }
      if (patch.delaySeconds !== undefined) {
        const clampedSec = Math.max(0, Math.min(86_400, Math.trunc(patch.delaySeconds)));
        target.nextRunAt = new Date(now.getTime() + clampedSec * 1000).toISOString();
      }

      this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      return structuredClone(target);
    });
  }

  public async pauseAll(): Promise<number> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      let count = 0;
      for (const task of store.tasks) {
        if (task.status === 'pending') {
          task.status = 'paused';
          count += 1;
        }
      }
      if (count > 0) this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      return count;
    });
  }

  public async resumeAll(now: Date = new Date()): Promise<number> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      let count = 0;
      for (const task of store.tasks) {
        if (task.status === 'paused') {
          task.status = 'pending';
          task.nextRunAt = now.toISOString();
          count += 1;
        }
      }
      if (count > 0) this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      return count;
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

  public async clearPending(): Promise<number> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      const prevLen = store.tasks.length;
      store.tasks = store.tasks.filter((t) => t.status === 'dead' || t.status === 'processing');
      const removed = prevLen - store.tasks.length;
      if (removed > 0) {
        this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      }
      return removed;
    });
  }

  public async clearAll(): Promise<number> {
    return this.storage.runExclusive(RETRY_QUEUE_STORE_KEY, () => {
      const store = this.storage.get<RetryQueueStore>(RETRY_QUEUE_STORE_KEY);
      const removed = store.tasks.length;
      if (removed > 0) {
        store.tasks = [];
        this.storage.set<RetryQueueStore>(RETRY_QUEUE_STORE_KEY, store);
      }
      return removed;
    });
  }
}
