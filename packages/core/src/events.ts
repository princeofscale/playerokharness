import type {
  ChatInitializedEvent,
  DealEvent,
  GitHubRelease,
  LoadedPluginRecord,
  NewMessageEvent,
  NotificationPayload,
  SellerCallPayload,
  SetupProblem,
} from './types/models.js';
import type { BotConfig } from './schemas/settings.js';
import type { StorageService } from './services/storage.js';
import type { LogSinkService } from './services/log-sink.js';
import type { LockService } from './services/lock.js';
import type { AccessService } from './services/access.js';
import type { AuditService } from './services/audit.js';
import type { BlacklistService } from './services/blacklist.js';
import type { ExtensionRegistryService } from './services/extensions.js';
import type { PluginManagerService } from './services/plugin-manager.js';
import type { BootReportService } from './services/boot-report.js';
import type { UpdaterService } from './services/updater.js';
import type { SchedulerService } from './services/scheduler.js';

export interface PlayerokCoreEvents {
  // Bot lifecycle
  'bot/init'(): void | Promise<void>;
  'bot/ready'(): void | Promise<void>;
  'bot/shutdown'(): void | Promise<void>;
  'bot/setup-mode'(problem: SetupProblem): void | Promise<void>;
  'bot/module-enabled'(record: LoadedPluginRecord): void | Promise<void>;
  'bot/module-disabled'(record: LoadedPluginRecord): void | Promise<void>;
  'config/reloaded'(info: { changedFile: string; config: BotConfig }): void | Promise<void>;
  'telegram/reconfigure'(): void | Promise<void>;
  'update/available'(release: GitHubRelease): void | Promise<void>;

  // PlayerOK events (1:1 with EventTypes)
  /** @mode parallel */
  'playerok/chat-initialized'(event: ChatInitializedEvent): void | Promise<void>;
  /** @mode parallel */
  'playerok/new-message'(event: NewMessageEvent): void | Promise<void>;
  /** @mode serial — runs sequentially (cache -> blacklist -> messages -> delivery -> auto-complete -> notifications) */
  'playerok/new-deal'(event: DealEvent): void | Promise<void>;
  /** @mode parallel */
  'playerok/new-review'(event: DealEvent): void | Promise<void>;
  /** @mode parallel */
  'playerok/deal-confirmed'(event: DealEvent): void | Promise<void>;
  /** @mode parallel */
  'playerok/deal-confirmed-automatically'(event: DealEvent): void | Promise<void>;
  /** @mode parallel */
  'playerok/deal-rolled-back'(event: DealEvent): void | Promise<void>;
  /** @mode parallel */
  'playerok/deal-has-problem'(event: DealEvent): void | Promise<void>;
  /** @mode parallel */
  'playerok/deal-problem-resolved'(event: DealEvent): void | Promise<void>;
  /** @mode parallel */
  'playerok/deal-status-changed'(event: DealEvent): void | Promise<void>;
  /** @mode serial — runs sequentially to keep stock/restore operations deterministic */
  'playerok/item-paid'(event: DealEvent): void | Promise<void>;
  /** @mode parallel */
  'playerok/item-sent'(event: DealEvent): void | Promise<void>;

  // Cross-plugin notifications & automation hooks
  'notify/log'(payload: NotificationPayload): void | Promise<void>;
  'notify/call-seller'(payload: SellerCallPayload): void | Promise<void>;
  'chat/read'(chatId: string): void | Promise<void>;
  'item/restored'(info: {
    itemId: string;
    oldItemId?: string;
    slug: string;
    name: string;
    isPremium: boolean;
    recreated: boolean;
    dataReplacedRemaining?: number;
    oldRemoved: boolean;
  }): void | Promise<void>;
  'item/bumped'(info: {
    itemId: string;
    slug: string;
    name: string;
    previousPosition?: number | null;
    reason?: string;
  }): void | Promise<void>;
  'withdrawal/requested'(info: {
    transactionId: string;
    amount: number;
    provider: string;
  }): void | Promise<void>;
  'deal/blacklisted'(info: {
    event: DealEvent;
    reason: string;
    refunded: boolean;
  }): void | Promise<void>;
}

declare module 'cordis' {
  interface Context {
    storage: StorageService;
    logSink: LogSinkService;
    lock: LockService;
    access: AccessService;
    audit: AuditService;
    blacklist: BlacklistService;
    extensions: ExtensionRegistryService;
    plugins: PluginManagerService;
    bootReport: BootReportService;
    updater: UpdaterService;
    scheduler: SchedulerService;
  }

  interface Events extends PlayerokCoreEvents {}
}
