import os from 'node:os';
import { ItemDealStatuses, z } from '@pkh/core';

export const RETRY_QUEUE_STORE_KEY = 'retry_queue';

export const RetryTaskStatusSchema = z.enum(['pending', 'processing', 'paused', 'dead']);
export type RetryTaskStatus = z.infer<typeof RetryTaskStatusSchema>;

export const RetryTaskSchema = z.object({
  id: z.string(),
  kind: z.string(),
  dedupeKey: z.string().optional(),
  payload: z.record(z.string(), z.unknown()).default({}),
  attempts: z.number().int().nonnegative().default(0),
  maxAttempts: z.number().int().positive().default(5),
  nextRunAt: z.string(),
  createdAt: z.string(),
  lastError: z.string().optional(),
  status: RetryTaskStatusSchema.default('pending'),
  claimedAt: z.string().optional(),
  claimedBy: z.string().optional(),
  leaseEpoch: z.number().int().nonnegative().optional(),
  deadAt: z.string().optional(),
});

export type RetryTask = z.infer<typeof RetryTaskSchema>;

export const RetryQueueStoreSchema = z.object({
  paused: z.boolean().optional(),
  tasks: z.array(RetryTaskSchema).default([]),
});

export type RetryQueueStore = z.infer<typeof RetryQueueStoreSchema>;

export type RetryTaskHandler = (
  payload: Record<string, unknown>,
  task: RetryTask,
  signal?: AbortSignal,
) => Promise<void> | void;

export interface EnqueueTaskOptions {
  kind: string;
  payload: Record<string, unknown>;
  dedupeKey?: string;
  maxAttempts?: number;
  initialDelayMs?: number;
  error?: string;
}

export interface RetryQueueConfig {
  pollIntervalMs?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  defaultMaxAttempts?: number;
  enableTimer?: boolean;
  leaseMs?: number;
  deadRetentionDays?: number;
  maxTasks?: number;
}

export interface RetryQueueStats {
  pending: number;
  dead: number;
  total: number;
  paused?: number;
  queuePaused?: boolean;
  processing?: number;
  expiredLeases?: number;
  pruned?: number;
}

export interface UpdateTaskOptions {
  maxAttempts?: number;
  delaySeconds?: number;
}

export interface ProcessDueResult {
  succeeded: number;
  rescheduled: number;
  deadLettered: number;
}

export interface ClaimOutcome {
  task: RetryTask | null;
  reclaimedLease: boolean;
  previousClaimedBy?: string;
}

export function currentWorkerId(): string {
  return `${process.pid}@${os.hostname()}`;
}

export function computeBackoffMs(attempts: number, baseDelayMs: number, maxDelayMs: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(baseDelayMs * Math.pow(2, exponent), maxDelayMs);
}

export const BACKOFF_JITTER_RATIO = 0.2;

export function nextDelay(
  attempts: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number = Math.random,
): number {
  const deterministic = computeBackoffMs(attempts, baseDelayMs, maxDelayMs);
  const sample = random();
  const normalized = Number.isFinite(sample) ? Math.min(1, Math.max(0, sample)) : 0.5;
  const factor = 1 + BACKOFF_JITTER_RATIO * (normalized * 2 - 1);
  return Math.round(deterministic * factor);
}

export class PermanentTaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentTaskError';
  }
}

export const ITEM_DEAL_STATUS_VALUES: readonly string[] = Object.values(ItemDealStatuses);

export function isItemDealStatus(value: string): value is ItemDealStatuses {
  return ITEM_DEAL_STATUS_VALUES.includes(value);
}
