import type { Context, Events, Logger } from 'cordis';
import type { ExternalPluginMeta } from '../types/models.js';
import type { ChatColorKey } from '../schemas/settings.js';
import type {
  ChatActionExtension,
  ChatCommandExtension,
  ChatDecorationPatch,
  ChatEnricherExtension,
  ChatHelperTextExtension,
  DealHookExtension,
  ExtensionRegistryService,
  NotificationChannelExtension,
  TelegramActionExtension,
  WebNavItemExtension,
  WebWidgetExtension,
} from '../services/extensions.js';
import { safeInterval, type SafeIntervalOptions } from '../utils/effects.js';

/**
 * Abstract OOP base class for PlayerOK Harness plugins (both built-in and external `.mjs`).
 *
 * Subclasses override {@link onStart} (and optionally {@link onStop}) and get:
 * - scoped logger (`this.log`)
 * - error-isolated event listeners (`this.on(...)`)
 * - single-flight auto-disposing intervals (`this.every(...)`)
 * - typed extension registration (`this.registerChatCommand`, `this.registerDealHook`,
 *   `this.registerWebWidget`, `this.registerTelegramAction`, `this.registerNotificationChannel`)
 *   all automatically torn down on `fiber.dispose()`.
 */
export abstract class BasePlugin<TConfig = Record<string, unknown>> {
  static meta?: Partial<ExternalPluginMeta>;
  static inject?: string[];

  protected readonly ctx: Context;
  protected readonly config: TConfig;
  protected readonly log: Logger;
  public readonly pluginId: string;

  constructor(ctx: Context, config: TConfig = {} as TConfig, pluginId?: string) {
    this.ctx = ctx;
    this.config = config;
    const ctor = this.constructor as typeof BasePlugin;
    this.pluginId = pluginId ?? ctor.meta?.id ?? ctor.name;
    this.log = ctx.logger(this.pluginId);

    ctx.effect(() => {
      const startResult = this.onStart();
      if (startResult && typeof (startResult as Promise<void>).then === 'function') {
        void (startResult as Promise<void>).catch((err) => {
          this.log.error(
            `Ошибка запуска плагина «${this.pluginId}»: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
      return async () => {
        try {
          await this.onStop?.();
        } catch (err) {
          this.log.error(
            `Ошибка остановки плагина «${this.pluginId}»: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      };
    }, `plugin:${this.pluginId}`);
  }

  /** Subclasses register listeners, intervals, and extensions here. */
  protected abstract onStart(): void | Promise<void>;

  /** Optional cleanup hook executed automatically on plugin disable/shutdown. */
  protected onStop?(): void | Promise<void>;

  /** Registers an error-isolated Cordis event listener bound to this plugin's lifecycle. */
  protected on<K extends keyof Events & string>(
    event: K,
    handler: (...args: Parameters<Events[K]>) => void | Promise<void>,
  ): () => boolean {
    return this.ctx.on(event, (async (...args: Parameters<Events[K]>) => {
      try {
        await handler(...args);
      } catch (err) {
        this.log.error(
          `Ошибка обработчика «${event}» в плагине «${this.pluginId}»: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }) as Events[K]);
  }

  /** Registers a single-flight, error-safe periodic task auto-cleared on disposal. */
  protected every(
    intervalMs: number,
    task: () => void | Promise<void>,
    label = `${this.pluginId}:timer`,
    options?: SafeIntervalOptions,
  ): () => Promise<void> {
    return safeInterval(this.ctx, task, intervalMs, label, options);
  }

  private getExtensions(): ExtensionRegistryService | undefined {
    return this.ctx.get('extensions', false) as ExtensionRegistryService | undefined;
  }

  protected registerChatCommand(
    def: Omit<ChatCommandExtension, 'pluginId'>,
  ): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.registerChatCommand(this.ctx, { ...def, pluginId: this.pluginId }) : null;
  }

  protected registerDealHook(
    def: Omit<DealHookExtension, 'pluginId'>,
  ): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.registerDealHook(this.ctx, { ...def, pluginId: this.pluginId }) : null;
  }

  protected registerWebWidget(
    def: Omit<WebWidgetExtension, 'pluginId'>,
  ): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.registerWebWidget(this.ctx, { ...def, pluginId: this.pluginId }) : null;
  }

  protected registerWebNavItem(
    def: Omit<WebNavItemExtension, 'pluginId'>,
  ): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.registerWebNavItem(this.ctx, { ...def, pluginId: this.pluginId }) : null;
  }

  protected registerTelegramAction(
    def: Omit<TelegramActionExtension, 'pluginId'>,
  ): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.registerTelegramAction(this.ctx, { ...def, pluginId: this.pluginId }) : null;
  }

  protected registerNotificationChannel(
    def: Omit<NotificationChannelExtension, 'pluginId'>,
  ): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.registerNotificationChannel(this.ctx, { ...def, pluginId: this.pluginId }) : null;
  }

  protected setChatDecoration(
    chatId: string,
    patch: ChatDecorationPatch,
  ): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.setChatDecoration(this.ctx, chatId, this.pluginId, patch) : null;
  }

  protected pinChat(chatId: string, pinned = true, reason?: string): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.pinChat(this.ctx, chatId, this.pluginId, pinned, reason) : null;
  }

  protected setChatColor(chatId: string, color: ChatColorKey | null): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.setChatColor(this.ctx, chatId, this.pluginId, color) : null;
  }

  protected setChatNote(chatId: string, note: string | null): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.setChatNote(this.ctx, chatId, this.pluginId, note) : null;
  }

  protected registerChatHelperText(
    def: Omit<ChatHelperTextExtension, 'pluginId'>,
  ): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.registerChatHelperText(this.ctx, { ...def, pluginId: this.pluginId }) : null;
  }

  protected registerChatEnricher(
    def: Omit<ChatEnricherExtension, 'pluginId'>,
  ): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.registerChatEnricher(this.ctx, { ...def, pluginId: this.pluginId }) : null;
  }

  protected registerChatAction(
    def: Omit<ChatActionExtension, 'pluginId'>,
  ): (() => Promise<void>) | null {
    const ext = this.getExtensions();
    return ext ? ext.registerChatAction(this.ctx, { ...def, pluginId: this.pluginId }) : null;
  }
}
