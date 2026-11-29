import {
  CHAT_COLOR_VALUES,
  ChatTypes,
  type Chat,
  type ChatAdminMetaEntry,
  type ChatAdminMetaMap,
  type ChatBadgeExtension,
  type ChatColorKey,
  type ChatHelperTextExtension,
  type ChatMessage,
  type Context,
  type ItemDeal,
  type UserProfile,
} from '@pkh/core';

export interface AdminChatColorOption {
  key: ChatColorKey;
  label: string;
}

export const ADMIN_CHAT_COLORS: readonly AdminChatColorOption[] = [
  { key: 'red', label: 'Красный' },
  { key: 'orange', label: 'Оранжевый' },
  { key: 'amber', label: 'Янтарный' },
  { key: 'green', label: 'Зелёный' },
  { key: 'teal', label: 'Бирюзовый' },
  { key: 'blue', label: 'Синий' },
  { key: 'purple', label: 'Фиолетовый' },
  { key: 'pink', label: 'Розовый' },
  { key: 'gray', label: 'Серый' },
];

const SYSTEM_TOKEN_MAP: Record<string, string> = {
  '{{ITEM_PAID}}': '💳 Заказ оплачен покупателем',
  '{{ITEM_SENT}}': '📦 Товар отмечен как отправленный',
  '{{DEAL_CONFIRMED}}': '✅ Сделка подтверждена покупателем',
  '{{DEAL_CONFIRMED_AUTOMATICALLY}}': '✅ Сделка подтверждена автоматически',
  '{{DEAL_ROLLED_BACK}}': '↩️ Оформлен возврат средств',
  '{{DEAL_HAS_PROBLEM}}': '⚠️ Покупатель сообщил о проблеме',
  '{{DEAL_PROBLEM_RESOLVED}}': '🛟 Проблема в сделке решена',
};

const CHAT_EVENT_MAP: Record<string, string> = {
  CHAT_STARTED: '💬 Обращение в поддержку открыто',
  CHAT_FINISHED: '🔒 Диалог с поддержкой завершён',
  CHAT_CLOSED: '🔒 Чат закрыт',
  CHAT_REOPENED: '🔓 Диалог открыт повторно',
};

const DEAL_STATUS_RU: Record<string, string> = {
  PENDING: 'Ожидает оплаты',
  PAID: 'Оплачен',
  SENT: 'Отправлен',
  CONFIRMED: 'Подтверждён',
  CONFIRMED_AUTOMATICALLY: 'Подтверждён авто',
  ROLLED_BACK: 'Возврат',
  PROBLEM: 'Проблема',
};

const CHATS_CACHE_TTL_MS = 30_000;
const DETAIL_CACHE_TTL_MS = 30_000;
const MAX_DETAIL_CACHE_ENTRIES = 40;
const MAX_AVATAR_CACHE_ENTRIES = 300;

interface CachedDetailEntry {
  chat: Chat;
  messages: ChatMessage[];
  fetchedAt: number;
  endCursor: string | null;
  hasMore: boolean;
}

interface ChatCacheState {
  chats: Chat[] | null;
  chatsFetchedAt: number;
  chatsEndCursor: string | null;
  chatsHasMore: boolean;
  inFlightChats: Promise<Chat[]> | null;
  details: Map<string, CachedDetailEntry>;
  inFlightDetails: Map<string, Promise<CachedDetailEntry>>;
  avatars: Map<string, string>;
  participants: Map<string, UserProfile>;
  warmedAvatarChats: Set<string>;
  cacheHits: number;
  networkCalls: number;
  listenersAttached: boolean;
}

const contextCache = new WeakMap<Context, ChatCacheState>();

function getCache(ctx: Context): ChatCacheState {
  let state = contextCache.get(ctx);
  if (!state) {
    state = {
      chats: null,
      chatsFetchedAt: 0,
      chatsEndCursor: null,
      chatsHasMore: false,
      inFlightChats: null,
      details: new Map(),
      inFlightDetails: new Map(),
      avatars: new Map(),
      participants: new Map(),
      warmedAvatarChats: new Set(),
      cacheHits: 0,
      networkCalls: 0,
      listenersAttached: false,
    };
    contextCache.set(ctx, state);
  }
  ensureCacheListeners(ctx, state);
  return state;
}

function rememberAvatar(state: ChatCacheState, user?: Partial<UserProfile> | null): void {
  if (!user?.id || !user.avatarUrl || typeof user.avatarUrl !== 'string') return;
  if (!/^https?:\/\//i.test(user.avatarUrl)) return;
  if (state.avatars.size >= MAX_AVATAR_CACHE_ENTRIES && !state.avatars.has(user.id)) {
    const oldest = state.avatars.keys().next().value;
    if (oldest) state.avatars.delete(oldest);
  }
  state.avatars.set(user.id, user.avatarUrl);
}

function isStaffRole(role: string | null | undefined): boolean {
  const upper = String(role ?? '').toUpperCase();
  return upper === 'MODERATOR' || upper === 'ADMIN' || upper === 'SUPPORT' || upper === 'CHECKER';
}

function rememberParticipant(
  state: ChatCacheState,
  chatId: string,
  user: Partial<UserProfile> | null | undefined,
  myId?: string | null,
): void {
  if (!user?.id || (myId && user.id === myId)) return;
  rememberAvatar(state, user);
  const existing = state.participants.get(chatId);
  if (existing && existing.id === user.id) {
    state.participants.set(chatId, {
      ...existing,
      username: user.username || existing.username,
      role: user.role ?? existing.role,
      avatarUrl: user.avatarUrl ?? existing.avatarUrl ?? state.avatars.get(user.id) ?? null,
      isOnline: user.isOnline ?? existing.isOnline,
      isBlocked: user.isBlocked ?? existing.isBlocked,
    });
    return;
  }
  // Prefer staff participant or first concrete non-self user with a username
  if (!existing || isStaffRole(user.role) || (!existing.username && user.username)) {
    state.participants.set(chatId, {
      id: user.id,
      username: user.username ?? '',
      role: user.role ?? null,
      avatarUrl: user.avatarUrl ?? state.avatars.get(user.id) ?? null,
      isOnline: Boolean(user.isOnline),
      isBlocked: Boolean(user.isBlocked),
    });
  }
}

function harvestAvatarsFromChat(state: ChatCacheState, chat: Chat, myId?: string | null): void {
  for (const u of chat.users ?? []) {
    rememberAvatar(state, u);
    rememberParticipant(state, chat.id, u, myId);
  }
  if (chat.lastMessage?.user) {
    rememberAvatar(state, chat.lastMessage.user);
    rememberParticipant(state, chat.id, chat.lastMessage.user, myId);
  }
  for (const d of chat.deals ?? []) {
    rememberAvatar(state, d.user);
    rememberParticipant(state, chat.id, d.user, myId);
  }
}

function ensureCacheListeners(ctx: Context, state: ChatCacheState): void {
  if (state.listenersAttached) return;
  state.listenersAttached = true;

  const disposeMsg = ctx.on('playerok/new-message', (ev) => {
    const myId = ctx.get('playerok', false)?.account?.id;
    rememberAvatar(state, ev.message.user);
    rememberParticipant(state, ev.chat.id, ev.message.user, myId);
    harvestAvatarsFromChat(state, ev.chat, myId);

    if (state.chats) {
      const idx = state.chats.findIndex((c) => c.id === ev.chat.id);
      if (idx !== -1) {
        const current = state.chats[idx]!;
        state.chats[idx] = {
          ...current,
          lastMessage: ev.message,
          unreadMessagesCounter:
            ev.message.user?.id === myId
              ? 0
              : (current.unreadMessagesCounter ?? 0) + 1,
        };
      } else {
        state.chats.unshift({ ...ev.chat, lastMessage: ev.message });
      }
      state.chatsFetchedAt = Date.now();
    }

    const detail = state.details.get(ev.chat.id);
    if (detail) {
      if (!detail.messages.some((m) => m.id === ev.message.id)) {
        detail.messages = [...detail.messages, ev.message].slice(-24);
      }
      detail.chat = { ...detail.chat, lastMessage: ev.message };
      detail.fetchedAt = Date.now();
    }
  });

  const invalidateListOnly = () => {
    state.chatsFetchedAt = 0;
  };
  const disposeDeal = ctx.on('playerok/new-deal', (ev) => {
    harvestAvatarsFromChat(state, ev.chat, ctx.get('playerok', false)?.account?.id);
    state.details.delete(ev.chat.id);
    invalidateListOnly();
  });
  const disposeProblem = ctx.on('playerok/deal-has-problem', (ev) => {
    state.details.delete(ev.chat.id);
    invalidateListOnly();
  });
  const disposeStatus = ctx.on('playerok/deal-status-changed', (ev) => {
    state.details.delete(ev.chat.id);
    invalidateListOnly();
  });
  const disposeRead = ctx.on('chat/read', (chatId) => {
    notifyAdminChatRead(ctx, chatId, true);
  });

  ctx.effect(() => () => {
    disposeMsg();
    disposeDeal();
    disposeProblem();
    disposeStatus();
    disposeRead();
  });
}

function pickLatestMessage(messages: ReadonlyArray<ChatMessage | null | undefined>): ChatMessage | null {
  let best: ChatMessage | null = null;
  let bestMs = -1;
  for (const m of messages) {
    if (!m) continue;
    const ms = m.createdAt ? Date.parse(m.createdAt) : Number.NaN;
    if (!best || (!Number.isNaN(ms) && ms >= bestMs)) {
      best = m;
      bestMs = Number.isNaN(ms) ? bestMs : ms;
    }
  }
  return best;
}

function recordLocalReadMeta(
  ctx: Context,
  chatId: string,
  lastMessage?: ChatMessage | null,
): void {
  try {
    ctx.storage.update<ChatAdminMetaMap>('chat_meta', (map) => {
      const prev = map[chatId] ?? {};
      const nowMs = Date.now();
      const msgMs = lastMessage?.createdAt ? Date.parse(lastMessage.createdAt) : Number.NaN;
      const prevAtMs = prev.readUntilAt ? Date.parse(prev.readUntilAt) : 0;
      const effectiveMs = Math.max(
        nowMs,
        Number.isNaN(msgMs) ? 0 : msgMs,
        Number.isNaN(prevAtMs) ? 0 : prevAtMs,
      );
      map[chatId] = {
        ...prev,
        ...(lastMessage?.id ? { readUntilMsgId: lastMessage.id } : {}),
        readUntilAt: new Date(effectiveMs).toISOString(),
        updatedAt: new Date().toISOString(),
      };
    });
  } catch {
    // non-fatal local marker update
  }
}

export function notifyAdminChatSent(ctx: Context, chatId: string, sent: ChatMessage | null): void {
  const state = getCache(ctx);
  if (!sent) {
    state.details.delete(chatId);
    state.chatsFetchedAt = 0;
    recordLocalReadMeta(ctx, chatId, null);
    return;
  }
  rememberAvatar(state, sent.user);
  const detail = state.details.get(chatId);
  if (detail) {
    if (!detail.messages.some((m) => m.id === sent.id)) {
      detail.messages = [...detail.messages, sent].slice(-24);
    }
    detail.chat = { ...detail.chat, lastMessage: sent, unreadMessagesCounter: 0 };
    detail.fetchedAt = Date.now();
  }
  if (state.chats) {
    const idx = state.chats.findIndex((c) => c.id === chatId);
    if (idx !== -1) {
      state.chats[idx] = {
        ...state.chats[idx]!,
        lastMessage: sent,
        unreadMessagesCounter: 0,
      };
    }
  }
  recordLocalReadMeta(ctx, chatId, sent);
}

export function notifyAdminChatRead(ctx: Context, chatId: string, persistLocal = true): void {
  const state = getCache(ctx);
  const detail = state.details.get(chatId);
  const listChat = state.chats?.find((c) => c.id === chatId);
  const latestMsg = pickLatestMessage([
    ...(detail?.messages ?? []),
    detail?.chat.lastMessage,
    listChat?.lastMessage,
  ]);

  if (detail) {
    detail.chat = { ...detail.chat, unreadMessagesCounter: 0 };
  }
  if (state.chats) {
    const idx = state.chats.findIndex((c) => c.id === chatId);
    if (idx !== -1) {
      state.chats[idx] = { ...state.chats[idx]!, unreadMessagesCounter: 0 };
    }
  }
  if (persistLocal) {
    recordLocalReadMeta(ctx, chatId, latestMsg);
  }
}

export function invalidateAdminChatCache(ctx: Context, chatId?: string | null): void {
  const state = getCache(ctx);
  state.chatsFetchedAt = 0;
  if (chatId) state.details.delete(chatId);
}

export function isAdminChatReadOnly(ctx: Context, chatId: string): boolean {
  const playerok = ctx.get('playerok', false);
  const acc = playerok?.account;
  if (acc?.systemChatId && chatId === acc.systemChatId) return true;
  const state = getCache(ctx);
  const chat =
    state.details.get(chatId)?.chat ?? state.chats?.find((c) => c.id === chatId) ?? null;
  if (!chat) return false;
  return resolveChatKind(chat, acc) === 'notifications';
}

export type AdminChatKind = 'pm' | 'support' | 'notifications';

export interface AdminChatDealView {
  id: string;
  itemName: string;
  price: number;
  status: string;
  statusLabel: string;
  hasProblem: boolean;
  createdAt: string | null;
}

export interface AdminChatHelperView {
  id: string;
  pluginId: string;
  label: string;
  text: string;
  category: string;
  autoSend: boolean;
}

export interface AdminChatListItemView {
  id: string;
  chatKind: AdminChatKind;
  canSend: boolean;
  username: string;
  senderHint: string | null;
  otherUserId: string | null;
  avatarUrl: string | null;
  isOnline: boolean;
  isBlocked: boolean;
  unreadCount: number;
  pinned: boolean;
  pinReason: string | null;
  color: ChatColorKey | null;
  manualNote: string;
  pluginNotes: Array<{ pluginId: string; text: string }>;
  badges: Array<ChatBadgeExtension & { pluginId: string }>;
  tags: string[];
  extraInfo: Array<{ pluginId: string; label: string; value: string }>;
  lastMessageText: string;
  lastMessageAt: string | null;
  lastMessageIsMine: boolean;
  hasProblem: boolean;
  dealsCount: number;
  latestDeal: AdminChatDealView | null;
}

export interface AdminChatMessageView {
  id: string;
  text: string;
  rawText: string;
  isSystem: boolean;
  isMine: boolean;
  createdAt: string;
  senderName: string;
  senderAvatarUrl: string | null;
  images: Array<{ url: string; filename?: string | null }>;
  deal: AdminChatDealView | null;
}

export interface AdminChatActionView {
  key: string;
  pluginId: string;
  id: string;
  label: string;
  tone: 'default' | 'primary' | 'danger';
  confirm?: string;
}

export function formatChatText(
  raw: string | null | undefined,
  eventName?: string | null,
): { text: string; isSystem: boolean } {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    if (eventName) {
      return {
        text: CHAT_EVENT_MAP[eventName] ?? `ℹ️ Системное событие: ${eventName}`,
        isSystem: true,
      };
    }
    return { text: '', isSystem: false };
  }
  if (SYSTEM_TOKEN_MAP[trimmed]) {
    return { text: SYSTEM_TOKEN_MAP[trimmed], isSystem: true };
  }
  const cleaned = String(raw ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(?:strong|b|em|i|u|span|p)>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text: cleaned, isSystem: false };
}

function mapDeal(d: ItemDeal): AdminChatDealView {
  return {
    id: d.id,
    itemName: d.item?.name ?? 'Товар',
    price: Number(d.item?.price ?? d.item?.rawPrice ?? 0),
    status: String(d.status ?? ''),
    statusLabel: DEAL_STATUS_RU[String(d.status ?? '')] ?? String(d.status ?? '—'),
    hasProblem: Boolean(d.hasProblem || String(d.status) === 'PROBLEM'),
    createdAt: d.createdAt ?? null,
  };
}

function resolveChatKind(
  chat: Chat,
  account: { id?: string; supportChatId?: string | null; systemChatId?: string | null } | null | undefined,
  otherUser?: Partial<UserProfile> | null,
): AdminChatKind {
  const rawType = String(chat.type ?? '').toUpperCase();
  if (
    rawType === ChatTypes.NOTIFICATIONS ||
    rawType === 'NEWS' ||
    rawType === 'SYSTEM' ||
    (account?.systemChatId && chat.id === account.systemChatId)
  ) {
    return 'notifications';
  }
  if (
    rawType === ChatTypes.SUPPORT ||
    (account?.supportChatId && chat.id === account.supportChatId) ||
    isStaffRole(otherUser?.role)
  ) {
    return 'support';
  }
  return 'pm';
}

function findNonSelfInMessages(
  messages: readonly ChatMessage[] | undefined,
  myAccountId: string | null | undefined,
): UserProfile | null {
  if (!messages || messages.length === 0) return null;
  let fallback: UserProfile | null = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const u = messages[i]?.user;
    if (!u?.id || (myAccountId && u.id === myAccountId)) continue;
    if (isStaffRole(u.role)) return u;
    if (!fallback && u.username) fallback = u;
  }
  return fallback;
}

function resolveChatParticipant(
  chat: Chat,
  myAccountId: string | null | undefined,
  account: { id?: string; supportChatId?: string | null; systemChatId?: string | null } | null | undefined,
  cache: ChatCacheState,
  messages?: readonly ChatMessage[],
): {
  kind: AdminChatKind;
  username: string;
  senderHint: string | null;
  otherUserId: string | null;
  avatarUrl: string | null;
  isOnline: boolean;
  isBlocked: boolean;
} {
  const nonSelfFromUsers = (chat.users ?? []).find((u) => u.id && u.id !== myAccountId) ?? null;
  const nonSelfFromMessages = findNonSelfInMessages(messages ?? cache.details.get(chat.id)?.messages, myAccountId);
  const nonSelfFromLastMsg =
    chat.lastMessage?.user?.id && chat.lastMessage.user.id !== myAccountId
      ? chat.lastMessage.user
      : null;
  const cachedParticipant = cache.participants.get(chat.id) ?? null;
  const nonSelfFromDeals =
    (chat.deals ?? []).find((d) => d.user?.id && d.user.id !== myAccountId)?.user ?? null;

  const candidate =
    nonSelfFromUsers ??
    nonSelfFromMessages ??
    nonSelfFromLastMsg ??
    cachedParticipant ??
    nonSelfFromDeals;
  const kind = resolveChatKind(chat, account, candidate);

  const pickAvatar = (u: Partial<UserProfile> | null | undefined): string | null =>
    u?.avatarUrl || (u?.id ? cache.avatars.get(u.id) ?? null : null);

  if (kind === 'notifications') {
    const sender = nonSelfFromLastMsg ?? nonSelfFromMessages ?? nonSelfFromUsers ?? cachedParticipant;
    return {
      kind,
      username: 'Уведомления PlayerOK',
      senderHint: sender?.username || 'Система PlayerOK',
      otherUserId: sender?.id ?? null,
      avatarUrl: pickAvatar(sender),
      isOnline: false,
      isBlocked: false,
    };
  }

  if (kind === 'support') {
    const agent = nonSelfFromUsers ?? nonSelfFromMessages ?? nonSelfFromLastMsg ?? cachedParticipant;
    const isMod = String(agent?.role ?? '').toUpperCase() === 'MODERATOR';
    const cleanName = agent?.username?.trim();
    return {
      kind,
      username: cleanName
        ? cleanName.toLowerCase().includes('поддерж') || cleanName.toLowerCase().includes('модер')
          ? cleanName
          : `${isMod ? 'Модерация' : 'Поддержка'} · ${cleanName}`
        : 'Поддержка PlayerOK',
      senderHint: isMod ? 'Модерация PlayerOK' : 'Служба поддержки PlayerOK',
      otherUserId: agent?.id ?? null,
      avatarUrl: pickAvatar(agent),
      isOnline: Boolean(agent?.isOnline),
      isBlocked: false,
    };
  }

  const other = candidate;
  return {
    kind,
    username: other?.username || 'Собеседник',
    senderHint: null,
    otherUserId: other?.id ?? null,
    avatarUrl: pickAvatar(other),
    isOnline: Boolean(other?.isOnline),
    isBlocked: Boolean(other?.isBlocked),
  };
}

function collectGlobalHelpers(ctx: Context): AdminChatHelperView[] {
  const out: AdminChatHelperView[] = [];
  const ext = ctx.get('extensions', false);
  if (ext) {
    for (const h of ext.listChatHelperTexts()) {
      out.push({
        id: `${h.pluginId}:${h.id}`,
        pluginId: h.pluginId,
        label: h.label,
        text: h.text,
        category: h.category ?? 'Плагин',
        autoSend: Boolean(h.autoSend),
      });
    }
  }
  try {
    const fastReplies = ctx.storage.getFastReplies();
    for (let i = 0; i < fastReplies.length; i += 1) {
      const fr = fastReplies[i]!;
      out.push({
        id: `fast_reply:${i}`,
        pluginId: 'core',
        label: fr.name,
        text: Array.isArray(fr.text) ? fr.text.join('\n') : String(fr.text ?? ''),
        category: 'Быстрые ответы',
        autoSend: false,
      });
    }
  } catch {
    // storage fast replies optional
  }
  return out;
}

function isLocallyRead(chat: Chat, manual: ChatAdminMetaEntry | undefined): boolean {
  const rawUnread = Number(chat.unreadMessagesCounter ?? 0);
  if (rawUnread <= 0) return true;
  if (!manual) return false;
  if (manual.readUntilMsgId && chat.lastMessage?.id && manual.readUntilMsgId === chat.lastMessage.id) {
    return true;
  }
  if (manual.readUntilAt) {
    const readAtMs = Date.parse(manual.readUntilAt);
    if (!chat.lastMessage) return true;
    const lastMs = chat.lastMessage.createdAt ? Date.parse(chat.lastMessage.createdAt) : Number.NaN;
    if (!Number.isNaN(readAtMs) && !Number.isNaN(lastMs) && lastMs <= readAtMs) {
      return true;
    }
  }
  return false;
}

async function buildChatItemView(
  ctx: Context,
  chat: Chat,
  manualMap: ChatAdminMetaMap,
  account: { id?: string; supportChatId?: string | null; systemChatId?: string | null } | null | undefined,
  cache: ChatCacheState,
  messages?: readonly ChatMessage[],
): Promise<{
  item: AdminChatListItemView;
  localHelpers: AdminChatHelperView[];
}> {
  const myAccountId = account?.id;
  const participant = resolveChatParticipant(chat, myAccountId, account, cache, messages);
  const kind = participant.kind;
  const manual: ChatAdminMetaEntry = manualMap[chat.id] ?? {};
  const ext = ctx.get('extensions', false);
  const pluginMeta = ext
    ? await ext.resolveChatMetadata(chat)
    : {
        pinned: false,
        pinReason: null,
        color: null,
        badges: [],
        notes: [],
        tags: [],
        helperTexts: [] as ChatHelperTextExtension[],
        extraInfo: [],
      };

  const pinned = manual.pinned !== undefined ? manual.pinned : pluginMeta.pinned;
  const color = manual.color !== undefined ? manual.color : pluginMeta.color;
  const tags = [...new Set([...(manual.tags ?? []), ...pluginMeta.tags])];
  const lastMsg = chat.lastMessage ?? null;
  const formattedLast = formatChatText(lastMsg?.text, lastMsg?.event);
  const preview =
    formattedLast.text ||
    (lastMsg?.images && lastMsg.images.length > 0 ? '🖼️ Изображение' : 'Нет сообщений');
  const deals = (chat.deals ?? []).map(mapDeal);
  const latestDeal = deals[0] ?? null;
  const hasProblem = deals.some((d) => d.hasProblem);
  const unreadCount = isLocallyRead(chat, manual) ? 0 : Number(chat.unreadMessagesCounter ?? 0);

  return {
    item: {
      id: chat.id,
      chatKind: kind,
      canSend: kind !== 'notifications',
      username: participant.username,
      senderHint: participant.senderHint,
      otherUserId: participant.otherUserId,
      avatarUrl: participant.avatarUrl,
      isOnline: participant.isOnline,
      isBlocked: participant.isBlocked,
      unreadCount,
      pinned,
      pinReason: manual.pinned ? 'Закреплён вручную' : pluginMeta.pinReason,
      color: color ?? null,
      manualNote: manual.note ?? '',
      pluginNotes: pluginMeta.notes,
      badges: pluginMeta.badges,
      tags,
      extraInfo: pluginMeta.extraInfo,
      lastMessageText: preview,
      lastMessageAt: lastMsg?.createdAt ?? null,
      lastMessageIsMine: Boolean(myAccountId && lastMsg?.user?.id === myAccountId),
      hasProblem,
      dealsCount: deals.length,
      latestDeal,
    },
    localHelpers: pluginMeta.helperTexts.map((h) => ({
      id: `${h.pluginId}:${h.id}`,
      pluginId: h.pluginId,
      label: h.label,
      text: h.text,
      category: h.category ?? 'Подсказка для чата',
      autoSend: Boolean(h.autoSend),
    })),
  };
}

async function fetchChatsCached(
  ctx: Context,
  force: boolean,
  cursor?: string,
): Promise<{ chats: Chat[]; fromCache: boolean; endCursor: string | null; hasMore: boolean }> {
  const playerok = ctx.get('playerok', false);
  const state = getCache(ctx);
  if (!playerok?.account) return { chats: [], fromCache: true, endCursor: null, hasMore: false };
  rememberAvatar(state, { id: playerok.account.id, avatarUrl: playerok.account.profile?.avatarUrl ?? null });

  const cleanCursor = (cursor ?? '').trim();
  if (cleanCursor) {
    state.networkCalls += 1;
    const page = await playerok.getChats(24, cleanCursor);
    const items = page.items ?? [];
    const myId = playerok.account?.id;
    for (const ch of items) harvestAvatarsFromChat(state, ch, myId);
    const merged = [...(state.chats ?? [])];
    const seen = new Set(merged.map((c) => c.id));
    for (const ch of items) {
      if (!seen.has(ch.id)) {
        seen.add(ch.id);
        merged.push(ch);
      }
    }
    state.chats = merged;
    state.chatsEndCursor = page.pageInfo.endCursor ?? null;
    state.chatsHasMore = Boolean(page.pageInfo.hasNextPage);
    state.chatsFetchedAt = Date.now();
    return {
      chats: merged,
      fromCache: false,
      endCursor: state.chatsEndCursor,
      hasMore: state.chatsHasMore,
    };
  }

  const fresh = !force && state.chats !== null && Date.now() - state.chatsFetchedAt < CHATS_CACHE_TTL_MS;
  if (fresh && state.chats) {
    state.cacheHits += 1;
    return {
      chats: state.chats,
      fromCache: true,
      endCursor: state.chatsEndCursor,
      hasMore: state.chatsHasMore,
    };
  }

  if (!state.inFlightChats) {
    state.networkCalls += 1;
    state.inFlightChats = playerok
      .getChats(24)
      .then(async (page) => {
        const items = page.items ?? [];
        const myId = playerok.account?.id;
        for (const ch of items) harvestAvatarsFromChat(state, ch, myId);

        // One-time light avatar & participant warm-up (up to 6 chats) when userChats omits avatarURL or non-self participant
        const toWarm = items
          .filter((ch) => {
            if (state.warmedAvatarChats.has(ch.id)) return false;
            const other =
              (ch.users ?? []).find((u) => u.id && u.id !== myId) ??
              (ch.lastMessage?.user?.id && ch.lastMessage.user.id !== myId
                ? ch.lastMessage.user
                : null) ??
              state.participants.get(ch.id);
            return !other || !other.username || !state.avatars.has(other.id);
          })
          .slice(0, 6);

        if (toWarm.length > 0) {
          await Promise.allSettled(
            toWarm.map(async (ch) => {
              state.warmedAvatarChats.add(ch.id);
              try {
                const sample = await playerok.getChatMessages(ch.id, 6);
                for (const m of sample) {
                  rememberAvatar(state, m.user);
                  rememberParticipant(state, ch.id, m.user, myId);
                }
                const resolvedOther = state.participants.get(ch.id);
                if (
                  resolvedOther?.id &&
                  !state.avatars.has(resolvedOther.id) &&
                  typeof playerok.transport?.getUser === 'function'
                ) {
                  const fullProfile = await playerok.transport.getUser(resolvedOther.id).catch(() => null);
                  if (fullProfile) {
                    rememberAvatar(state, fullProfile);
                    rememberParticipant(state, ch.id, fullProfile, myId);
                  }
                }
              } catch {
                // non-fatal warm-up failure
              }
            }),
          );
        }

        state.chats = items;
        state.chatsEndCursor = page.pageInfo.endCursor ?? null;
        state.chatsHasMore = Boolean(page.pageInfo.hasNextPage);
        state.chatsFetchedAt = Date.now();
        return items;
      })
      .finally(() => {
        state.inFlightChats = null;
      });
  } else {
    state.cacheHits += 1;
  }

  const chats = await state.inFlightChats;
  return {
    chats,
    fromCache: false,
    endCursor: state.chatsEndCursor,
    hasMore: state.chatsHasMore,
  };
}

async function fetchChatDetailCached(
  ctx: Context,
  chatId: string,
  count: number,
  force: boolean,
  cursor?: string,
): Promise<{ entry: CachedDetailEntry; fromCache: boolean }> {
  const playerok = ctx.get('playerok', false)!;
  const state = getCache(ctx);
  const existing = state.details.get(chatId);
  const cleanCursor = (cursor ?? '').trim();

  if (cleanCursor && existing) {
    state.networkCalls += 1;
    const page = await playerok.getChatMessagesPage(chatId, count, cleanCursor);
    const myId = playerok.account?.id;
    for (const m of page.items) {
      rememberAvatar(state, m.user);
      rememberParticipant(state, chatId, m.user, myId);
    }
    const existingIds = new Set(existing.messages.map((m) => m.id));
    const mergedMessages = [
      ...existing.messages,
      ...page.items.filter((m) => !existingIds.has(m.id)),
    ];
    const updated: CachedDetailEntry = {
      ...existing,
      messages: mergedMessages,
      endCursor: page.pageInfo.endCursor ?? null,
      hasMore: Boolean(page.pageInfo.hasNextPage),
      fetchedAt: Date.now(),
    };
    state.details.set(chatId, updated);
    return { entry: updated, fromCache: false };
  }

  const fresh = !force && !cleanCursor && existing && Date.now() - existing.fetchedAt < DETAIL_CACHE_TTL_MS;
  if (fresh && existing) {
    state.cacheHits += 1;
    return { entry: existing, fromCache: true };
  }

  let promise = state.inFlightDetails.get(chatId);
  if (!promise) {
    state.networkCalls += 2;
    promise = Promise.all([
      playerok.getChat(chatId, false),
      playerok.getChatMessagesPage(chatId, count, cleanCursor || null),
    ])
      .then(([chat, page]) => {
        const myId = playerok.account?.id;
        harvestAvatarsFromChat(state, chat, myId);
        for (const m of page.items) {
          rememberAvatar(state, m.user);
          rememberParticipant(state, chatId, m.user, myId);
        }
        const entry: CachedDetailEntry = {
          chat,
          messages: page.items,
          fetchedAt: Date.now(),
          endCursor: page.pageInfo.endCursor ?? null,
          hasMore: Boolean(page.pageInfo.hasNextPage),
        };
        if (state.details.size >= MAX_DETAIL_CACHE_ENTRIES && !state.details.has(chatId)) {
          const oldest = state.details.keys().next().value;
          if (oldest) state.details.delete(oldest);
        }
        state.details.set(chatId, entry);
        return entry;
      })
      .finally(() => {
        state.inFlightDetails.delete(chatId);
      });
    state.inFlightDetails.set(chatId, promise);
  } else {
    state.cacheHits += 1;
  }

  const entry = await promise;
  return { entry, fromCache: false };
}

export async function collectAdminChats(
  ctx: Context,
  params: { q?: string; filter?: string; color?: string; refresh?: boolean; cursor?: string } = {},
): Promise<{
  ok: boolean;
  connected: boolean;
  error?: string;
  total: number;
  unreadChats: number;
  pinnedChats: number;
  hasMoreChats: boolean;
  nextCursor: string | null;
  cacheStats: { hits: number; networkCalls: number; fromCache: boolean };
  chats: AdminChatListItemView[];
  globalHelpers: AdminChatHelperView[];
  colors: readonly AdminChatColorOption[];
}> {
  const playerok = ctx.get('playerok', false);
  const globalHelpers = collectGlobalHelpers(ctx);
  const state = getCache(ctx);

  if (!playerok?.account) {
    return {
      ok: true,
      connected: false,
      error: 'Аккаунт PlayerOK не подключён',
      total: 0,
      unreadChats: 0,
      pinnedChats: 0,
      hasMoreChats: false,
      nextCursor: null,
      cacheStats: { hits: state.cacheHits, networkCalls: state.networkCalls, fromCache: true },
      chats: [],
      globalHelpers,
      colors: ADMIN_CHAT_COLORS,
    };
  }

  let rawChats: Chat[];
  let fromCache: boolean;
  let hasMoreChats: boolean;
  let nextCursor: string | null;
  try {
    const res = await fetchChatsCached(ctx, Boolean(params.refresh), params.cursor);
    rawChats = res.chats;
    fromCache = res.fromCache;
    hasMoreChats = res.hasMore;
    nextCursor = res.endCursor;
  } catch (err) {
    return {
      ok: false,
      connected: true,
      error: err instanceof Error ? err.message : String(err),
      total: 0,
      unreadChats: 0,
      pinnedChats: 0,
      hasMoreChats: false,
      nextCursor: null,
      cacheStats: { hits: state.cacheHits, networkCalls: state.networkCalls, fromCache: false },
      chats: [],
      globalHelpers,
      colors: ADMIN_CHAT_COLORS,
    };
  }

  const manualMap = ctx.storage.get<ChatAdminMetaMap>('chat_meta');
  const built = await Promise.all(
    rawChats.map((chat) => buildChatItemView(ctx, chat, manualMap, playerok.account, state)),
  );
  const allItems = built.map((b) => b.item);

  allItems.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const ta = a.lastMessageAt ? Date.parse(a.lastMessageAt) : 0;
    const tb = b.lastMessageAt ? Date.parse(b.lastMessageAt) : 0;
    return tb - ta;
  });

  const q = (params.q ?? '').trim().toLowerCase();
  const filter = (params.filter ?? 'all').trim().toLowerCase();
  const colorFilter = (params.color ?? '').trim().toLowerCase();

  const filtered = allItems.filter((item) => {
    if (filter === 'pinned' && !item.pinned) return false;
    if (filter === 'unread' && item.unreadCount <= 0) return false;
    if (filter === 'problems' && !item.hasProblem) return false;
    if (filter === 'pm' && item.chatKind !== 'pm') return false;
    if (filter === 'support' && item.chatKind !== 'support' && item.chatKind !== 'notifications') return false;
    if (filter === 'needs_reply' && (item.chatKind === 'notifications' || item.lastMessageIsMine)) return false;
    if (colorFilter && (item.color ?? '') !== colorFilter) return false;
    if (q) {
      const hay = [
        item.username,
        item.senderHint ?? '',
        item.lastMessageText,
        item.manualNote,
        item.latestDeal?.itemName ?? '',
        ...item.tags,
        ...item.badges.map((b) => b.label),
      ]
        .join('\n')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return {
    ok: true,
    connected: true,
    total: allItems.length,
    unreadChats: allItems.filter((c) => c.unreadCount > 0 && c.chatKind !== 'notifications').length,
    pinnedChats: allItems.filter((c) => c.pinned).length,
    hasMoreChats,
    nextCursor,
    cacheStats: { hits: state.cacheHits, networkCalls: state.networkCalls, fromCache },
    chats: filtered,
    globalHelpers,
    colors: ADMIN_CHAT_COLORS,
  };
}

function mapMessage(
  msg: ChatMessage,
  myId: string | null | undefined,
  cache: ChatCacheState,
): AdminChatMessageView {
  const formatted = formatChatText(msg.text, msg.event);
  const senderAvatarUrl =
    msg.user?.avatarUrl || (msg.user?.id ? cache.avatars.get(msg.user.id) ?? null : null);
  return {
    id: msg.id,
    text: formatted.text,
    rawText: msg.text ?? '',
    isSystem: formatted.isSystem,
    isMine: Boolean(myId && msg.user?.id === myId && !formatted.isSystem),
    createdAt: msg.createdAt,
    senderName: msg.user?.username || 'Система',
    senderAvatarUrl,
    images: (msg.images ?? [])
      .filter((img) => typeof img.url === 'string' && /^https?:\/\//i.test(img.url))
      .map((img) => ({ url: img.url, filename: img.filename ?? null })),
    deal: msg.deal ? mapDeal(msg.deal) : null,
  };
}

export async function collectAdminChatDetail(
  ctx: Context,
  chatId: string,
  count = 24,
  refresh = false,
  cursor?: string,
): Promise<{
  ok: boolean;
  error?: string;
  fromCache?: boolean;
  hasMoreMessages?: boolean;
  nextMessagesCursor?: string | null;
  chat?: AdminChatListItemView;
  deals?: AdminChatDealView[];
  messages?: AdminChatMessageView[];
  helperTexts?: AdminChatHelperView[];
  actions?: AdminChatActionView[];
}> {
  const playerok = ctx.get('playerok', false);
  if (!playerok?.account) {
    return { ok: false, error: 'Аккаунт PlayerOK не подключён' };
  }

  const state = getCache(ctx);
  let entry: CachedDetailEntry;
  let fromCache: boolean;
  try {
    const res = await fetchChatDetailCached(
      ctx,
      chatId,
      Math.max(1, Math.min(24, count)),
      refresh,
      cursor,
    );
    entry = res.entry;
    fromCache = res.fromCache;
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  const manualMap = ctx.storage.get<ChatAdminMetaMap>('chat_meta');
  const myId = playerok.account.id;
  const { item, localHelpers } = await buildChatItemView(
    ctx,
    entry.chat,
    manualMap,
    playerok.account,
    state,
    entry.messages,
  );
  const globalHelpers = collectGlobalHelpers(ctx);

  const sortedMessages = [...entry.messages].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt),
  );
  const ext = ctx.get('extensions', false);
  const actions: AdminChatActionView[] = (ext?.listChatActions(entry.chat) ?? []).map((a) => ({
    key: `${a.pluginId}:${a.id}`,
    pluginId: a.pluginId,
    id: a.id,
    label: a.label,
    tone: a.tone ?? 'default',
    confirm: a.confirm,
  }));

  const seenIds = new Set<string>();
  const combinedHelpers: AdminChatHelperView[] = [];
  for (const h of [...localHelpers, ...globalHelpers]) {
    if (seenIds.has(h.id)) continue;
    seenIds.add(h.id);
    combinedHelpers.push(h);
  }

  return {
    ok: true,
    fromCache,
    hasMoreMessages: entry.hasMore,
    nextMessagesCursor: entry.endCursor,
    chat: item,
    deals: (entry.chat.deals ?? []).map(mapDeal),
    messages: sortedMessages.map((m) => mapMessage(m, myId, state)),
    helperTexts: combinedHelpers,
    actions,
  };
}

export function isValidChatColor(value: unknown): value is ChatColorKey {
  return typeof value === 'string' && (CHAT_COLOR_VALUES as readonly string[]).includes(value);
}
