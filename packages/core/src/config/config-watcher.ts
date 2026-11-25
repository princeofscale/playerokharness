import fs from 'node:fs';
import path from 'node:path';
import type { Context } from 'cordis';
import type { BotConfig } from '../schemas/settings.js';
import type { StorageService } from '../services/storage.js';

export interface ConfigWatcherOptions {
  debounceMs?: number;
}

/**
 * Watches `settings.yaml` and optional `profiles/<active>/pkh.patch.yaml` for
 * external edits, invalidates the StorageService config cache, and emits
 * `config/reloaded` across the Cordis event bus.
 *
 * Lifecycle is bound to `ctx.effect()`, so all `fs.FSWatcher` handles and timers
 * are closed cleanly on disposal.
 */
export class ConfigWatcher {
  private readonly debounceMs: number;
  private readonly watchers: fs.FSWatcher[] = [];
  private debounceTimer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(
    private readonly ctx: Context,
    private readonly storage: StorageService,
    options: ConfigWatcherOptions = {},
  ) {
    this.debounceMs = options.debounceMs ?? 250;
  }

  public start(): () => Promise<void> {
    return this.ctx.effect(() => {
      this.disposed = false;
      const mgr = this.storage.configManager;
      const targets = new Set<string>([path.dirname(mgr.settingsPath)]);
      if (mgr.activeProfile) {
        const patchDir = path.dirname(mgr.profiles.getPatchPath(mgr.activeProfile));
        if (fs.existsSync(patchDir)) targets.add(patchDir);
      }

      const relevantNames = new Set<string>(['settings.yaml', '.credentials.yaml', 'pkh.patch.yaml']);

      for (const dir of targets) {
        if (!fs.existsSync(dir)) continue;
        try {
          const watcher = fs.watch(dir, (_eventType, filename) => {
            if (this.disposed) return;
            if (filename && !relevantNames.has(String(filename))) return;
            this.scheduleReload(filename ? String(filename) : 'settings.yaml');
          });
          watcher.unref?.();
          this.watchers.push(watcher);
        } catch {
          // Watching is optional on restricted filesystems
        }
      }

      return () => {
        this.disposed = true;
        if (this.debounceTimer) {
          clearTimeout(this.debounceTimer);
          this.debounceTimer = null;
        }
        for (const watcher of this.watchers.splice(0)) {
          try {
            watcher.close();
          } catch {
            // ignore
          }
        }
      };
    }, 'config:watcher');
  }

  private scheduleReload(changedFile: string): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.disposed) return;
      void this.triggerReload(changedFile);
    }, this.debounceMs);
    this.debounceTimer.unref?.();
  }

  public async triggerReload(changedFile = 'settings.yaml'): Promise<BotConfig | null> {
    try {
      this.storage.invalidateConfigCache();
      const next = this.storage.getConfig();
      this.ctx.logger('config').info(`Конфигурация перезагружена (${changedFile})`);
      await this.ctx.parallel('config/reloaded', { changedFile, config: next });
      return next;
    } catch (err) {
      this.ctx
        .logger('config')
        .warn(`Не удалось перезагрузить конфигурацию: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }
}
