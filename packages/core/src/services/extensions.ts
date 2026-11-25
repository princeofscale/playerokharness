import { Context, Service } from 'cordis';
import type { DealEvent, NewMessageEvent, NotificationPayload } from '../types/models.js';

/** Context passed to plugin-registered chat commands. */
export interface ChatCommandContext {
  event: NewMessageEvent;
  args: string[];
  rawText: string;
  reply: (text: string) => Promise<void>;
}

/** Custom buyer chat command registered by any plugin via `ctx.extensions`. */
export interface ChatCommandExtension {
  /** Plugin id owning this command (used for diagnostics/UI). */
  pluginId: string;
  /** Case-insensitive trigger, e.g. `!vip` or `!status`. */
  trigger: string;
  description?: string;
  handler: (cmdCtx: ChatCommandContext) => void | Promise<void>;
}

/** Result returned by a `beforeDelivery` deal hook. */
export interface DealHookDecision {
  /** When true, auto-delivery skips this deal with the given reason. */
  cancel?: boolean;
  reason?: string;
}

/** Middleware hook into the auto-delivery pipeline. */
export interface DealHookExtension {
  pluginId: string;
  id: string;
  /** Priority (lower runs earlier, default 100). */
  priority?: number;
  beforeDelivery?: (event: DealEvent) => DealHookDecision | void | Promise<DealHookDecision | void>;
  afterDelivery?: (event: DealEvent, delivered: boolean) => void | Promise<void>;
}

/** Custom read-only widget rendered on the Web Dashboard overview and `/api/widgets`. */
export interface WebWidgetExtension {
  pluginId: string;
  id: string;
  title: string;
  order?: number;
  render: () => WebWidgetSnapshot | Promise<WebWidgetSnapshot>;
}

export interface WebWidgetSnapshot {
  /** Plain text summary (escaped automatically by the dashboard renderer). */
  summary: string;
  /** Optional key-value metrics displayed as compact badges. */
  metrics?: Record<string, string | number>;
}

/** Custom interactive action button displayed in the Telegram «Расширения» menu. */
export interface TelegramActionExtension {
  pluginId: string;
  id: string;
  label: string;
  description?: string;
  execute: () => string | Promise<string>;
}

/** Custom outbound notification channel (Discord, Slack, Webhook, etc.). */
export interface NotificationChannelExtension {
  pluginId: string;
  id: string;
  send: (payload: NotificationPayload) => void | Promise<void>;
}

/**
 * Typed Cordis 4 extension-point registry (`ctx.extensions`).
 *
 * Every registration is bound to the caller's Cordis `Context` via `ctx.effect()`,
 * so disabling or hot-reloading a plugin automatically unregisters every command,
 * deal hook, web widget, Telegram action, and notification channel it added.
 */
export class ExtensionRegistryService extends Service {
  static provide = 'extensions';

  private readonly chatCommands = new Map<string, ChatCommandExtension>();
  private readonly dealHooks = new Map<string, DealHookExtension>();
  private readonly webWidgets = new Map<string, WebWidgetExtension>();
  private readonly telegramActions = new Map<string, TelegramActionExtension>();
  private readonly notificationChannels = new Map<string, NotificationChannelExtension>();
  private readonly log;

  constructor(ctx: Context) {
    super(ctx, 'extensions');
    this.log = ctx.logger('extensions');
  }

  public registerChatCommand(ownerCtx: Context, def: ChatCommandExtension): () => Promise<void> {
    const key = def.trigger.trim().toLowerCase();
    if (!key) throw new Error('Триггер команды не может быть пустым');
    return ownerCtx.effect(() => {
      this.chatCommands.set(key, { ...def, trigger: key });
      return () => {
        if (this.chatCommands.get(key)?.handler === def.handler) {
          this.chatCommands.delete(key);
        }
      };
    }, `ext:cmd:${key}`);
  }

  public findChatCommand(trigger: string): ChatCommandExtension | undefined {
    return this.chatCommands.get(trigger.trim().toLowerCase());
  }

  public listChatCommands(): ChatCommandExtension[] {
    return [...this.chatCommands.values()].sort((a, b) => a.trigger.localeCompare(b.trigger));
  }

  public registerDealHook(ownerCtx: Context, def: DealHookExtension): () => Promise<void> {
    const key = `${def.pluginId}:${def.id}`;
    return ownerCtx.effect(() => {
      this.dealHooks.set(key, def);
      return () => {
        if (this.dealHooks.get(key) === def) {
          this.dealHooks.delete(key);
        }
      };
    }, `ext:dealHook:${key}`);
  }

  public listDealHooks(): DealHookExtension[] {
    return [...this.dealHooks.values()].sort(
      (a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.id.localeCompare(b.id),
    );
  }

  public async runBeforeDeliveryHooks(event: DealEvent): Promise<DealHookDecision> {
    for (const hook of this.listDealHooks()) {
      if (!hook.beforeDelivery) continue;
      try {
        const decision = await hook.beforeDelivery(event);
        if (decision?.cancel) {
          return decision;
        }
      } catch (err) {
        this.log.error(
          `Ошибка deal-hook «${hook.pluginId}:${hook.id}» (beforeDelivery): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { cancel: false };
  }

  public async runAfterDeliveryHooks(event: DealEvent, delivered: boolean): Promise<void> {
    for (const hook of this.listDealHooks()) {
      if (!hook.afterDelivery) continue;
      try {
        await hook.afterDelivery(event, delivered);
      } catch (err) {
        this.log.error(
          `Ошибка deal-hook «${hook.pluginId}:${hook.id}» (afterDelivery): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  public registerWebWidget(ownerCtx: Context, def: WebWidgetExtension): () => Promise<void> {
    const key = `${def.pluginId}:${def.id}`;
    return ownerCtx.effect(() => {
      this.webWidgets.set(key, def);
      return () => {
        if (this.webWidgets.get(key) === def) {
          this.webWidgets.delete(key);
        }
      };
    }, `ext:webWidget:${key}`);
  }

  public listWebWidgets(): WebWidgetExtension[] {
    return [...this.webWidgets.values()].sort(
      (a, b) => (a.order ?? 100) - (b.order ?? 100) || a.title.localeCompare(b.title),
    );
  }

  public async renderWebWidgets(): Promise<
    Array<{ pluginId: string; id: string; title: string; snapshot: WebWidgetSnapshot }>
  > {
    const out: Array<{ pluginId: string; id: string; title: string; snapshot: WebWidgetSnapshot }> = [];
    for (const widget of this.listWebWidgets()) {
      try {
        const snapshot = await widget.render();
        out.push({ pluginId: widget.pluginId, id: widget.id, title: widget.title, snapshot });
      } catch (err) {
        this.log.warn(
          `Ошибка рендера виджета «${widget.pluginId}:${widget.id}»: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return out;
  }

  public registerTelegramAction(
    ownerCtx: Context,
    def: TelegramActionExtension,
  ): () => Promise<void> {
    const key = `${def.pluginId}:${def.id}`;
    return ownerCtx.effect(() => {
      this.telegramActions.set(key, def);
      return () => {
        if (this.telegramActions.get(key) === def) {
          this.telegramActions.delete(key);
        }
      };
    }, `ext:tgAction:${key}`);
  }

  public listTelegramActions(): TelegramActionExtension[] {
    return [...this.telegramActions.values()].sort((a, b) => a.label.localeCompare(b.label));
  }

  public findTelegramAction(key: string): TelegramActionExtension | undefined {
    return this.telegramActions.get(key);
  }

  public registerNotificationChannel(
    ownerCtx: Context,
    def: NotificationChannelExtension,
  ): () => Promise<void> {
    const key = `${def.pluginId}:${def.id}`;
    return ownerCtx.effect(() => {
      this.notificationChannels.set(key, def);
      return () => {
        if (this.notificationChannels.get(key) === def) {
          this.notificationChannels.delete(key);
        }
      };
    }, `ext:notifyChannel:${key}`);
  }

  public listNotificationChannels(): NotificationChannelExtension[] {
    return [...this.notificationChannels.values()];
  }

  public async dispatchNotificationChannels(payload: NotificationPayload): Promise<void> {
    for (const channel of this.listNotificationChannels()) {
      try {
        await channel.send(payload);
      } catch (err) {
        this.log.error(
          `Ошибка канала уведомлений «${channel.pluginId}:${channel.id}»: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /** Summary counts across all extension slots (for diagnostics, CLI, web metrics). */
  public getSummary(): {
    chatCommands: number;
    dealHooks: number;
    webWidgets: number;
    telegramActions: number;
    notificationChannels: number;
  } {
    return {
      chatCommands: this.chatCommands.size,
      dealHooks: this.dealHooks.size,
      webWidgets: this.webWidgets.size,
      telegramActions: this.telegramActions.size,
      notificationChannels: this.notificationChannels.size,
    };
  }
}
