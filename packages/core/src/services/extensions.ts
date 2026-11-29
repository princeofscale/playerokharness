import { Context, Service } from 'cordis';
import type { ChatColorKey } from '../schemas/settings.js';
import type { Chat, DealEvent, NewMessageEvent, NotificationPayload } from '../types/models.js';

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

/** Context passed to plugin-registered Telegram inline action callbacks. */
export interface TelegramActionContext {
  chatId?: number;
  userId?: number;
  reply?: (text: string) => Promise<void>;
}

/** Custom interactive action button displayed in the Telegram main menu and «Расширения» menu. */
export interface TelegramActionExtension {
  pluginId: string;
  id: string;
  label: string;
  description?: string;
  execute: (actionCtx?: TelegramActionContext) => string | Promise<string>;
}

/** Structured data-only content rendered on `/ext/<pluginId>/<id>`. */
export interface WebExtensionPageView {
  title: string;
  subtitle?: string;
  summary?: string;
  metrics?: Array<{ label: string; value: string | number }>;
  paragraphs?: string[];
  actions?: Array<{ label: string; href: string }>;
}

/** Custom navigation button rendered in the left sidebar (`.ops-sidebar`) of the Web UI & Admin Panel. */
export interface WebNavItemExtension {
  pluginId: string;
  id: string;
  label: string;
  /** Target URL path (must start with `/`; defaults to `/ext/<pluginId>/<id>`). */
  href?: string;
  /** Optional icon preset (`transfer` | `box` | `plug` | `sparkles` | `sliders`) or SVG shapes. */
  icon?: string;
  order?: number;
  /** Optional data-only page renderer for `/ext/<pluginId>/<id>`. */
  renderPage?: () => WebExtensionPageView | Promise<WebExtensionPageView>;
}

/** Visual badge displayed on a chat item and header in the Web Admin Chats tab. */
export interface ChatBadgeExtension {
  id?: string;
  label: string;
  tone?: 'neutral' | 'info' | 'ok' | 'warn' | 'danger';
}

/** Helper / quick-reply snippet contributed by a plugin for the Web Admin Chats composer. */
export interface ChatHelperTextExtension {
  pluginId: string;
  id: string;
  label: string;
  text: string;
  category?: string;
  order?: number;
  autoSend?: boolean;
}

/** Partial decoration applied by a plugin to a specific chat in Web Admin. */
export interface ChatDecorationPatch {
  pinned?: boolean;
  pinReason?: string;
  color?: ChatColorKey | null;
  note?: string | null;
  tags?: string[];
  badges?: ChatBadgeExtension[];
  helperTexts?: Array<Omit<ChatHelperTextExtension, 'pluginId'>>;
  extraInfo?: Array<{ label: string; value: string }>;
  priority?: number;
}

export interface ChatPluginDecoration extends ChatDecorationPatch {
  pluginId: string;
  chatId: string;
}

/** Dynamic per-chat enricher evaluated when listing or viewing chats in Web Admin. */
export interface ChatEnricherExtension {
  pluginId: string;
  id: string;
  priority?: number;
  enrich: (chat: Chat) => ChatDecorationPatch | null | void | Promise<ChatDecorationPatch | null | void>;
}

export interface ChatActionContext {
  chatId: string;
  chat: Chat | null;
  username?: string | null;
  userId?: string | null;
}

export interface ChatActionResult {
  message?: string;
  insertText?: string;
  refresh?: boolean;
}

/** Custom action button rendered in the header of an open chat inside Web Admin. */
export interface ChatActionExtension {
  pluginId: string;
  id: string;
  label: string;
  tone?: 'default' | 'primary' | 'danger';
  confirm?: string;
  order?: number;
  when?: (chat: Chat) => boolean;
  execute: (
    actionCtx: ChatActionContext,
  ) => string | ChatActionResult | void | Promise<string | ChatActionResult | void>;
}

export interface ResolvedChatMetadata {
  pinned: boolean;
  pinReason: string | null;
  color: ChatColorKey | null;
  badges: Array<ChatBadgeExtension & { pluginId: string }>;
  notes: Array<{ pluginId: string; text: string }>;
  tags: string[];
  helperTexts: ChatHelperTextExtension[];
  extraInfo: Array<{ pluginId: string; label: string; value: string }>;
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
  private readonly webNavItems = new Map<string, WebNavItemExtension>();
  private readonly telegramActions = new Map<string, TelegramActionExtension>();
  private readonly notificationChannels = new Map<string, NotificationChannelExtension>();
  private readonly chatDecorations = new Map<string, ChatPluginDecoration>();
  private readonly chatHelperTexts = new Map<string, ChatHelperTextExtension>();
  private readonly chatEnrichers = new Map<string, ChatEnricherExtension>();
  private readonly chatActions = new Map<string, ChatActionExtension>();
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

  public registerWebNavItem(ownerCtx: Context, def: WebNavItemExtension): () => Promise<void> {
    const key = `${def.pluginId}:${def.id}`;
    const defaultHref = `/ext/${encodeURIComponent(def.pluginId)}/${encodeURIComponent(def.id)}`;
    const normalizedHref =
      typeof def.href === 'string' && def.href.startsWith('/') && !def.href.startsWith('//')
        ? def.href
        : defaultHref;
    const entry: WebNavItemExtension = { ...def, href: normalizedHref };
    return ownerCtx.effect(() => {
      this.webNavItems.set(key, entry);
      return () => {
        if (this.webNavItems.get(key) === entry) {
          this.webNavItems.delete(key);
        }
      };
    }, `ext:webNav:${key}`);
  }

  public listWebNavItems(): WebNavItemExtension[] {
    return [...this.webNavItems.values()].sort(
      (a, b) => (a.order ?? 100) - (b.order ?? 100) || a.label.localeCompare(b.label),
    );
  }

  public findWebNavItem(pluginId: string, id: string): WebNavItemExtension | undefined {
    return this.webNavItems.get(`${pluginId}:${id}`);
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

  public setChatDecoration(
    ownerCtx: Context,
    chatId: string,
    pluginId: string,
    patch: ChatDecorationPatch,
  ): () => Promise<void> {
    const key = `${pluginId}:${chatId}`;
    const existing = this.chatDecorations.get(key);
    if (existing) {
      const merged: ChatPluginDecoration = {
        ...existing,
        ...patch,
        tags: patch.tags ?? existing.tags,
        badges: patch.badges ?? existing.badges,
        helperTexts: patch.helperTexts ?? existing.helperTexts,
        extraInfo: patch.extraInfo ?? existing.extraInfo,
        pluginId,
        chatId,
      };
      this.chatDecorations.set(key, merged);
      return async () => {
        if (this.chatDecorations.get(key) === merged) {
          this.chatDecorations.delete(key);
        }
      };
    }

    const entry: ChatPluginDecoration = { ...patch, pluginId, chatId };
    return ownerCtx.effect(() => {
      this.chatDecorations.set(key, entry);
      return () => {
        const current = this.chatDecorations.get(key);
        if (current && current.pluginId === pluginId && current.chatId === chatId) {
          this.chatDecorations.delete(key);
        }
      };
    }, `ext:chatDeco:${key}`);
  }

  public clearChatDecoration(chatId: string, pluginId: string): boolean {
    return this.chatDecorations.delete(`${pluginId}:${chatId}`);
  }

  public pinChat(
    ownerCtx: Context,
    chatId: string,
    pluginId: string,
    pinned = true,
    pinReason?: string,
  ): () => Promise<void> {
    return this.setChatDecoration(ownerCtx, chatId, pluginId, { pinned, pinReason });
  }

  public setChatColor(
    ownerCtx: Context,
    chatId: string,
    pluginId: string,
    color: ChatColorKey | null,
  ): () => Promise<void> {
    return this.setChatDecoration(ownerCtx, chatId, pluginId, { color });
  }

  public setChatNote(
    ownerCtx: Context,
    chatId: string,
    pluginId: string,
    note: string | null,
  ): () => Promise<void> {
    return this.setChatDecoration(ownerCtx, chatId, pluginId, { note });
  }

  public registerChatHelperText(
    ownerCtx: Context,
    def: ChatHelperTextExtension,
  ): () => Promise<void> {
    const key = `${def.pluginId}:${def.id}`;
    return ownerCtx.effect(() => {
      this.chatHelperTexts.set(key, def);
      return () => {
        if (this.chatHelperTexts.get(key) === def) {
          this.chatHelperTexts.delete(key);
        }
      };
    }, `ext:chatHelper:${key}`);
  }

  public listChatHelperTexts(): ChatHelperTextExtension[] {
    return [...this.chatHelperTexts.values()].sort(
      (a, b) => (a.order ?? 100) - (b.order ?? 100) || a.label.localeCompare(b.label),
    );
  }

  public registerChatEnricher(
    ownerCtx: Context,
    def: ChatEnricherExtension,
  ): () => Promise<void> {
    const key = `${def.pluginId}:${def.id}`;
    return ownerCtx.effect(() => {
      this.chatEnrichers.set(key, def);
      return () => {
        if (this.chatEnrichers.get(key) === def) {
          this.chatEnrichers.delete(key);
        }
      };
    }, `ext:chatEnricher:${key}`);
  }

  public listChatEnrichers(): ChatEnricherExtension[] {
    return [...this.chatEnrichers.values()].sort(
      (a, b) => (a.priority ?? 100) - (b.priority ?? 100) || a.id.localeCompare(b.id),
    );
  }

  public registerChatAction(
    ownerCtx: Context,
    def: ChatActionExtension,
  ): () => Promise<void> {
    const key = `${def.pluginId}:${def.id}`;
    return ownerCtx.effect(() => {
      this.chatActions.set(key, def);
      return () => {
        if (this.chatActions.get(key) === def) {
          this.chatActions.delete(key);
        }
      };
    }, `ext:chatAction:${key}`);
  }

  public listChatActions(chat?: Chat | null): ChatActionExtension[] {
    return [...this.chatActions.values()]
      .filter((action) => {
        if (!chat || !action.when) return true;
        try {
          return Boolean(action.when(chat));
        } catch {
          return false;
        }
      })
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.label.localeCompare(b.label));
  }

  public findChatAction(key: string): ChatActionExtension | undefined {
    return this.chatActions.get(key);
  }

  public async resolveChatMetadata(chat: Chat): Promise<ResolvedChatMetadata> {
    const patches: Array<{ pluginId: string; patch: ChatDecorationPatch }> = [];

    for (const deco of this.chatDecorations.values()) {
      if (deco.chatId === chat.id) {
        patches.push({ pluginId: deco.pluginId, patch: deco });
      }
    }

    for (const enricher of this.listChatEnrichers()) {
      try {
        const res = await enricher.enrich(chat);
        if (res) {
          patches.push({ pluginId: enricher.pluginId, patch: res });
        }
      } catch (err) {
        this.log.warn(
          `Ошибка chat-enricher «${enricher.pluginId}:${enricher.id}»: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    patches.sort((a, b) => (a.patch.priority ?? 100) - (b.patch.priority ?? 100));

    let pinned = false;
    let pinReason: string | null = null;
    let color: ChatColorKey | null = null;
    const badges: Array<ChatBadgeExtension & { pluginId: string }> = [];
    const notes: Array<{ pluginId: string; text: string }> = [];
    const tagSet = new Set<string>();
    const helperTexts: ChatHelperTextExtension[] = [];
    const extraInfo: Array<{ pluginId: string; label: string; value: string }> = [];

    for (const { pluginId, patch } of patches) {
      if (patch.pinned === true) {
        pinned = true;
        if (patch.pinReason) pinReason = patch.pinReason;
      } else if (patch.pinned === false) {
        pinned = false;
      }
      if (patch.color !== undefined) {
        color = patch.color;
      }
      if (typeof patch.note === 'string' && patch.note.trim()) {
        notes.push({ pluginId, text: patch.note.trim() });
      }
      for (const tag of patch.tags ?? []) {
        if (typeof tag === 'string' && tag.trim()) tagSet.add(tag.trim());
      }
      for (const badge of patch.badges ?? []) {
        if (badge?.label) badges.push({ ...badge, pluginId });
      }
      for (const h of patch.helperTexts ?? []) {
        if (h?.label && h?.text) {
          helperTexts.push({ ...h, pluginId });
        }
      }
      for (const info of patch.extraInfo ?? []) {
        if (info?.label && info?.value !== undefined) {
          extraInfo.push({ pluginId, label: info.label, value: String(info.value) });
        }
      }
    }

    return {
      pinned,
      pinReason,
      color,
      badges,
      notes,
      tags: [...tagSet],
      helperTexts,
      extraInfo,
    };
  }

  /** Summary counts across all extension slots (for diagnostics, CLI, web metrics). */
  public getSummary(): {
    chatCommands: number;
    dealHooks: number;
    webWidgets: number;
    webNavItems: number;
    telegramActions: number;
    notificationChannels: number;
    chatHelperTexts: number;
    chatEnrichers: number;
    chatActions: number;
  } {
    return {
      chatCommands: this.chatCommands.size,
      dealHooks: this.dealHooks.size,
      webWidgets: this.webWidgets.size,
      webNavItems: this.webNavItems.size,
      telegramActions: this.telegramActions.size,
      notificationChannels: this.notificationChannels.size,
      chatHelperTexts: this.chatHelperTexts.size,
      chatEnrichers: this.chatEnrichers.size,
      chatActions: this.chatActions.size,
    };
  }
}
