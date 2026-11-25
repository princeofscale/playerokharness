import { Context, Service } from 'cordis';
import { Cron } from 'croner';

export interface ScheduledJobDefinition {
  /** Unique job identifier, e.g. `analytics:daily-summary`. */
  id: string;
  /** Standard 5- or 6-field cron expression, e.g. `0 9 * * *` or `*\/5 * * * *`. */
  pattern: string;
  /** Optional IANA timezone, e.g. `Europe/Moscow` or `UTC`. */
  timezone?: string;
  /** Optional human description for diagnostics / CLI / web dashboard. */
  description?: string;
  /** Run immediately once upon registration in addition to cron schedule. */
  runOnStart?: boolean;
  /** Async or sync job body (errors are isolated and logged). */
  task: () => void | Promise<void>;
}

export interface ScheduledJobStatus {
  id: string;
  pattern: string;
  timezone?: string;
  description?: string;
  running: boolean;
  runs: number;
  lastRunAt: string | null;
  lastError: string | null;
  nextRunAt: string | null;
}

interface ActiveJob {
  def: ScheduledJobDefinition;
  cron: Cron;
  running: boolean;
  runs: number;
  lastRunAt: string | null;
  lastError: string | null;
}

/**
 * Cordis 4 Cron Scheduler service (`ctx.scheduler`) powered by `croner`.
 *
 * Every registered job is bound to the caller's Cordis `Context` via `ctx.effect()`,
 * guaranteeing zero leaked timers when a plugin or the application disposes.
 */
export class SchedulerService extends Service {
  static provide = 'scheduler';

  private readonly jobs = new Map<string, ActiveJob>();
  private readonly log;

  constructor(ctx: Context) {
    super(ctx, 'scheduler');
    this.log = ctx.logger('scheduler');
  }

  public schedule(ownerCtx: Context, def: ScheduledJobDefinition): () => Promise<void> {
    if (!def.id.trim()) throw new Error('ID задачи планировщика не может быть пустым');
    if (this.jobs.has(def.id)) {
      throw new Error(`Задача планировщика «${def.id}» уже зарегистрирована`);
    }

    return ownerCtx.effect(() => {
      const entry: ActiveJob = {
        def,
        cron: null as unknown as Cron,
        running: false,
        runs: 0,
        lastRunAt: null,
        lastError: null,
      };

      const execute = async (): Promise<void> => {
        if (entry.running) return;
        entry.running = true;
        entry.lastRunAt = new Date().toISOString();
        entry.runs += 1;
        try {
          await def.task();
          entry.lastError = null;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          entry.lastError = msg;
          this.log.error(`Ошибка cron-задачи «${def.id}»: ${msg}`);
        } finally {
          entry.running = false;
        }
      };

      entry.cron = new Cron(
        def.pattern,
        {
          timezone: def.timezone,
          unref: true,
          protect: true,
        },
        () => {
          void execute();
        },
      );

      this.jobs.set(def.id, entry);
      if (def.runOnStart) {
        void execute();
      }

      return () => {
        entry.cron.stop();
        if (this.jobs.get(def.id) === entry) {
          this.jobs.delete(def.id);
        }
      };
    }, `scheduler:${def.id}`);
  }

  public async triggerNow(id: string): Promise<boolean> {
    const entry = this.jobs.get(id);
    if (!entry) return false;
    if (entry.running) return false;
    entry.running = true;
    entry.lastRunAt = new Date().toISOString();
    entry.runs += 1;
    try {
      await entry.def.task();
      entry.lastError = null;
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      entry.lastError = msg;
      this.log.error(`Ошибка ручного запуска cron-задачи «${id}»: ${msg}`);
      return false;
    } finally {
      entry.running = false;
    }
  }

  public listJobs(): ScheduledJobStatus[] {
    return [...this.jobs.values()].map((j) => ({
      id: j.def.id,
      pattern: j.def.pattern,
      timezone: j.def.timezone,
      description: j.def.description,
      running: j.running,
      runs: j.runs,
      lastRunAt: j.lastRunAt,
      lastError: j.lastError,
      nextRunAt: j.cron.nextRun()?.toISOString() ?? null,
    }));
  }
}
