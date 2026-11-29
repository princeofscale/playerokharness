import {
  ChatTypes,
  ItemDealStatuses,
  ItemStatuses,
  PriorityTypes,
  TransactionDirections,
  TransactionOperations,
  TransactionStatuses,
  z,
  type Chat,
  type ChatMessage,
  type ChatStatuses,
  type DataField,
  type ItemDeal,
  type ItemDealDirections,
  type MyItem,
  type ReviewStatuses,
  type Transaction,
  type TransactionProviderIds,
  type UserProfile,
  type UserTypes,
} from '@pkh/core';
import type {
  ChatMessageNode,
  ChatNode,
  ContractIssue,
  DealNode,
  EmbeddedDealNode,
  ItemNode,
  TransactionNode,
  UserNode,
} from './schemas.js';

/** Response-contract issues kept in the transport ring buffer. */
export const MAX_CONTRACT_ISSUES = 50;
const MAX_CONTRACT_ISSUE_PATHS = 5;

export function mapUser(u: UserNode | null | undefined): UserProfile {
  return {
    id: String(u?.id ?? ''),
    username: String(u?.username ?? ''),
    role: (u?.role ?? null) as UserTypes | null,
    avatarUrl: u?.avatarURL ?? u?.avatarUrl ?? u?.profile?.avatarURL ?? u?.profile?.avatarUrl ?? null,
    isOnline: Boolean(u?.isOnline),
    isBlocked: Boolean(u?.isBlocked),
    rating: u?.rating ?? null,
    reviewsCount: u?.testimonialCounter ?? u?.reviewsCount ?? null,
    supportChatId: u?.supportChatId ?? null,
    systemChatId: u?.systemChatId ?? null,
    createdAt: u?.createdAt ?? null,
  };
}

export function mapChat(c: ChatNode | null | undefined): Chat {
  const rawUsers = c?.participants ?? c?.users ?? [];
  return {
    id: String(c?.id ?? ''),
    type: (c?.type as ChatTypes) ?? ChatTypes.PM,
    status: (c?.status ?? null) as ChatStatuses | null,
    unreadMessagesCounter: c?.unreadMessagesCounter ?? 0,
    users: Array.isArray(rawUsers) ? rawUsers.map(mapUser) : [],
    lastMessage: c?.lastMessage ? mapMessage(c.lastMessage) : null,
  };
}

export function mapDeal(d: DealNode | EmbeddedDealNode | null | undefined): ItemDeal {
  const reviewRaw = d?.testimonial ?? d?.review;
  return {
    id: String(d?.id ?? ''),
    status: (d?.status as ItemDealStatuses) ?? ItemDealStatuses.PAID,
    direction: d?.direction as ItemDealDirections | undefined,
    createdAt: d?.createdAt ?? null,
    completedAt: d?.completedAt ?? null,
    hasProblem: Boolean(d?.hasProblem),
    commentFromBuyer: d?.commentFromBuyer ?? null,
    chatId: d?.chat?.id ? String(d.chat.id) : null,
    user: mapUser(d?.user),
    item: mapItem(d?.item),
    review: reviewRaw
      ? {
          id: String(reviewRaw.id ?? ''),
          status: (reviewRaw.status ?? null) as ReviewStatuses | null,
          rating: Number(reviewRaw.rating ?? 5),
          text: reviewRaw.text ?? null,
          createdAt: String(reviewRaw.createdAt ?? new Date().toISOString()),
          creator: mapUser(reviewRaw.creator),
          dealId: String(d?.id ?? ''),
        }
      : null,
  };
}

export function mapItem(it: ItemNode | null | undefined): MyItem {
  return {
    id: String(it?.id ?? ''),
    slug: String(it?.slug ?? ''),
    name: String(it?.name ?? ''),
    description: it?.description ?? '',
    price: Number(it?.price ?? 0),
    rawPrice: Number(it?.rawPrice ?? it?.price ?? 0),
    priority: (it?.priority as PriorityTypes) ?? PriorityTypes.DEFAULT,
    status: (it?.status as ItemStatuses) ?? ItemStatuses.APPROVED,
    sequence: it?.sequence ?? null,
    createdAt: it?.createdAt ?? null,
    updatedAt: it?.updatedAt ?? null,
    statusExpirationDate: it?.statusExpirationDate ?? null,
    mayBePublished: it?.mayBePublished ?? true,
    user: it?.user ? mapUser(it.user) : null,
    category: it?.category
      ? { id: String(it.category.id), name: it.category.name, slug: it.category.slug }
      : null,
    obtainingType: it?.obtainingType
      ? { id: String(it.obtainingType.id), name: it.obtainingType.name }
      : null,
    attributes: it?.attributes ?? {},
    dataFields: Array.isArray(it?.dataFields) ? (it.dataFields as DataField[]) : [],
    attachments: Array.isArray(it?.attachments) ? it.attachments : [],
  };
}

export function mapMessage(m: ChatMessageNode | null | undefined): ChatMessage {
  return {
    id: String(m?.id ?? ''),
    text: m?.text ?? null,
    event: (m?.event ?? null) as string | null,
    createdAt: String(m?.createdAt ?? new Date().toISOString()),
    isRead: Boolean(m?.isRead),
    user: mapUser(m?.user),
    images: Array.isArray(m?.images) ? m.images : m?.file ? [m.file] : undefined,
    deal: m?.deal ? mapDeal(m.deal) : null,
  };
}

export function mapTransaction(t: TransactionNode | null | undefined): Transaction {
  return {
    id: String(t?.id ?? ''),
    operation: (t?.operation as TransactionOperations) ?? TransactionOperations.SELL,
    direction: (t?.direction as TransactionDirections) ?? TransactionDirections.IN,
    providerId: (t?.providerId ?? null) as TransactionProviderIds | null,
    status: (t?.status as TransactionStatuses) ?? TransactionStatuses.PENDING,
    value: Number(t?.value ?? 0),
    fee: t?.fee ?? undefined,
    createdAt: String(t?.createdAt ?? new Date().toISOString()),
    account: t?.props?.userData?.account ?? t?.account ?? null,
  };
}

/**
 * Validates raw GraphQL/WS payloads against loose Zod contracts and tracks
 * observed schema drift in a bounded ring buffer.
 */
export class ContractDriftGuard {
  private readonly issues: ContractIssue[] = [];

  public guard<T>(op: string, schema: z.ZodType<T>, data: unknown): T {
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
      this.issues.push({
        op,
        paths: parsed.error.issues.slice(0, MAX_CONTRACT_ISSUE_PATHS).map((issue) =>
          issue.path.length > 0 ? issue.path.map((segment) => String(segment)).join('.') : '(root)',
        ),
        issueCount: parsed.error.issues.length,
        at: new Date().toISOString(),
      });
      while (this.issues.length > MAX_CONTRACT_ISSUES) {
        this.issues.shift();
      }
    }
    return data as T;
  }

  public getIssues(): ContractIssue[] {
    return this.issues.slice();
  }
}
