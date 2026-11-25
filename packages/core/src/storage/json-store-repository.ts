import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { z } from 'zod';

export interface StoreCacheEntry {
  mtimeNs: bigint;
  size: bigint;
  revision: number;
  value: unknown;
}

export interface StoreCacheMetrics {
  hits: number;
  misses: number;
  writes: number;
}

const clone = <T>(value: T): T => structuredClone(value);

export function deepMergeWithDefaults<T>(current: unknown, defaults: T): T {
  if (
    defaults === null ||
    typeof defaults !== 'object' ||
    Array.isArray(defaults)
  ) {
    return (typeof current === typeof defaults ? current : clone(defaults)) as T;
  }
  const result: Record<string, unknown> =
    current && typeof current === 'object' && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  for (const [key, defVal] of Object.entries(defaults as Record<string, unknown>)) {
    if (!(key in result) || result[key] === undefined) {
      result[key] = clone(defVal);
    } else if (
      defVal !== null &&
      typeof defVal === 'object' &&
      !Array.isArray(defVal) &&
      result[key] !== null &&
      typeof result[key] === 'object' &&
      !Array.isArray(result[key])
    ) {
      result[key] = deepMergeWithDefaults(result[key], defVal);
    } else if (typeof result[key] !== typeof defVal && typeof defVal !== 'undefined') {
      // Preserve string|number union for chat_id while restoring genuinely mismatched primitives
      if (!(key === 'chat_id' && (typeof result[key] === 'string' || typeof result[key] === 'number'))) {
        result[key] = clone(defVal);
      }
    }
  }
  return result as T;
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, serialized, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

export function readJsonSafe<T>(
  filePath: string,
  schema: z.ZodType<T>,
  defaultValue: () => T,
  restoreMissing: boolean,
  onRecover?: (reason: string) => void,
): T {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  if (fs.existsSync(filePath)) {
    try {
      const rawText = fs.readFileSync(filePath, 'utf8');
      const parsedJson = JSON.parse(rawText);
      const candidate = restoreMissing
        ? deepMergeWithDefaults(parsedJson, defaultValue())
        : parsedJson;
      const result = schema.safeParse(candidate);
      if (result.success) {
        if (restoreMissing && JSON.stringify(parsedJson) !== JSON.stringify(result.data)) {
          writeJsonAtomic(filePath, result.data);
        }
        return result.data;
      }
      const firstIssue = result.error.issues[0];
      onRecover?.(
        `схема не совпала: ${firstIssue ? `${firstIssue.path.join('.') || '<root>'}: ${firstIssue.message}` : 'unknown'}`,
      );
    } catch (err) {
      onRecover?.(`некорректный JSON: ${err instanceof Error ? err.message : String(err)}`);
      // Fall through to backup & restore
    }

    // Corrupt file: preserve .bak so user data is never silently lost
    try {
      fs.copyFileSync(filePath, `${filePath}.bak`);
    } catch {
      // ignore backup failure
    }
  }

  const fallback = defaultValue();
  writeJsonAtomic(filePath, fallback);
  return fallback;
}

/**
 * Encapsulates cached, atomic JSON store persistence with `mtime` + revision invalidation.
 */
export class JsonStoreRepository {
  public readonly cacheMetrics: StoreCacheMetrics = { hits: 0, misses: 0, writes: 0 };
  private readonly cache = new Map<string, StoreCacheEntry>();
  private readonly revisions = new Map<string, number>();

  public readCached<T>(name: string, filePath: string): T | undefined {
    const entry = this.cache.get(name);
    if (!entry) return undefined;
    try {
      const stats = fs.statSync(filePath, { bigint: true });
      const rev = this.revisions.get(name) ?? 0;
      if (stats.mtimeNs === entry.mtimeNs && stats.size === entry.size && rev === entry.revision) {
        this.cacheMetrics.hits += 1;
        return clone(entry.value as T);
      }
    } catch {
      this.cache.delete(name);
    }
    return undefined;
  }

  public recordMiss(): void {
    this.cacheMetrics.misses += 1;
  }

  public remember(name: string, filePath: string, value: unknown): void {
    try {
      const stats = fs.statSync(filePath, { bigint: true });
      this.cache.set(name, {
        mtimeNs: stats.mtimeNs,
        size: stats.size,
        revision: this.revisions.get(name) ?? 0,
        value,
      });
    } catch {
      this.cache.delete(name);
    }
  }

  public bumpWrite(name: string): void {
    this.revisions.set(name, (this.revisions.get(name) ?? 0) + 1);
    this.cacheMetrics.writes += 1;
  }

  public invalidate(name?: string): void {
    if (name) {
      this.cache.delete(name);
      this.revisions.set(name, (this.revisions.get(name) ?? 0) + 1);
    } else {
      this.cache.clear();
    }
  }
}
