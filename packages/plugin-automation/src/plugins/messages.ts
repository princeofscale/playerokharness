import {
  BasePlugin,
  formatTemplateLines,
  type Chat,
  type Context,
  type DealEvent,
  type ItemDeal,
  type NewMessageEvent,
} from '@pkh/core';
import '@pkh/adapter';

/**
 * OOP Cordis plugin handling buyer greetings, `!продавец` escalation, built-in custom
 * commands, plugin-registered commands (`ctx.extensions`), and deal lifecycle replies.
 */
export class ChatMessagesPlugin extends BasePlugin {
  static inject = ['storage', 'blacklist', 'playerok'];
  static meta = { id: 'automation:messages', name: 'ChatMessagesPlugin' };

  constructor(ctx: Context) {
    super(ctx, {}, 'automation.messages');
  }

  protected onStart(): void {
    this.on('playerok/new-message', (event) => this.handleMessage(event));
    this.on('playerok/new-deal', (event) => this.handleNewDeal(event));
    this.on('playerok/item-sent', (event) => this.replyIfEnabled(event, 'deal_sent'));
    this.on('playerok/deal-confirmed', (event) => this.replyIfEnabled(event, 'deal_confirmed'));
    this.on('playerok/deal-rolled-back', (event) => this.replyIfEnabled(event, 'deal_refunded'));
    this.on('playerok/deal-has-problem', (event) => this.replyIfEnabled(event, 'deal_has_problem'));
    this.on('playerok/new-review', (event) => this.handleNewReview(event));
  }

  private renderNamedMessage(
    messageKey: string,
    extraVars: Record<string, unknown>,
  ): string | null {
    const messages = this.ctx.storage.getMessages();
    const entry = messages[messageKey];
    if (!entry || !entry.enabled || entry.text.length === 0) return null;
    return formatTemplateLines(entry.text, {
      account: this.ctx.playerok.account?.profile ?? {},
      ...extraVars,
    });
  }

  private dealVars(
    chat: Chat,
    deal: ItemDeal,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      user: deal.user ?? this.ctx.playerok.getChatOtherUser(chat) ?? {},
      chat,
      deal,
      item: deal.item,
      ...extra,
    };
  }

  private async markUserInitialized(userId: string): Promise<boolean> {
    return this.ctx.storage.runExclusive('initialized_users', () => {
      const initialized = this.ctx.storage.getInitializedUsers();
      if (initialized.includes(userId)) return false;
      this.ctx.storage.update<string[]>('initialized_users', (list) => {
        if (!list.includes(userId)) list.push(userId);
      });
      return true;
    });
  }

  private async handleMessage(event: NewMessageEvent): Promise<void> {
    if (!event.message.user) return;
    if (event.message.user.id === this.ctx.playerok.account?.id) return;
    if (this.ctx.playerok.isSupportOrSystemChat(event.chat.id)) return;

    const otherUser = this.ctx.playerok.getChatOtherUser(event.chat) ?? event.message.user;
    if (this.ctx.blacklist.isBlacklisted(otherUser.username)) return;

    const text = event.message.text?.trim();
    if (!text) return;

    const isNewUser = await this.markUserInitialized(event.message.user.id);
    const lower = text.toLowerCase();
    const tokens = text.split(/\s+/);
    const firstWord = (tokens[0] ?? '').toLowerCase();

    const isEscalation = lower === '!продавец' || lower === '!seller';
    const commands = this.ctx.storage.getCustomCommands();
    const matchedKey = Object.keys(commands).find((k) => k.toLowerCase() === lower);
    const extCommand = this.ctx.get('extensions', false)?.findChatCommand(firstWord);

    if (isNewUser && !isEscalation && !matchedKey && !extCommand) {
      const greeting = this.renderNamedMessage('first_message', {
        user: otherUser,
        chat: event.chat,
      });
      if (greeting) {
        await this.ctx.playerok.sendMessage(event.chat.id, greeting);
      }
      return;
    }

    if (isEscalation) {
      await this.ctx.parallel('notify/call-seller', {
        username: event.message.user.username,
        chatId: event.chat.id,
      });
      const reply = this.renderNamedMessage('cmd_seller', {
        user: otherUser,
        chat: event.chat,
      });
      if (reply) {
        await this.ctx.playerok.sendMessage(event.chat.id, reply);
      }
      return;
    }

    if (extCommand) {
      await extCommand.handler({
        event,
        args: tokens.slice(1),
        rawText: text,
        reply: async (replyText: string) => {
          await this.ctx.playerok.sendMessage(event.chat.id, replyText);
        },
      });
      return;
    }

    if (matchedKey) {
      const lines = commands[matchedKey];
      if (lines && lines.length > 0) {
        const reply = formatTemplateLines(lines, {
          account: this.ctx.playerok.account?.profile ?? {},
          user: otherUser,
          chat: event.chat,
        });
        await this.ctx.playerok.sendMessage(event.chat.id, reply);
      }
    }
  }

  private async handleNewDeal(event: DealEvent): Promise<void> {
    if (event.deal.user.id === this.ctx.playerok.account?.id) return;
    if (this.ctx.blacklist.isBlacklisted(this.ctx.playerok.getDealUsername(event))) return;

    const newDealMsg = this.renderNamedMessage('new_deal', this.dealVars(event.chat, event.deal));
    if (newDealMsg) {
      await this.ctx.playerok.sendMessage(event.chat.id, newDealMsg);
    }

    if (!this.ctx.playerok.isSupportOrSystemChat(event.chat.id)) {
      const isNew = await this.markUserInitialized(event.deal.user.id);
      if (isNew) {
        const greeting = this.renderNamedMessage(
          'first_message',
          this.dealVars(event.chat, event.deal),
        );
        if (greeting) {
          await this.ctx.playerok.sendMessage(event.chat.id, greeting);
        }
      }
    }
  }

  private async replyIfEnabled(event: DealEvent, key: string): Promise<void> {
    if (event.deal.user.id === this.ctx.playerok.account?.id) return;
    if (this.ctx.blacklist.isBlacklisted(this.ctx.playerok.getDealUsername(event))) return;
    const msg = this.renderNamedMessage(key, this.dealVars(event.chat, event.deal));
    if (msg) await this.ctx.playerok.sendMessage(event.chat.id, msg);
  }

  private async handleNewReview(event: DealEvent): Promise<void> {
    if (event.deal.user.id === this.ctx.playerok.account?.id) return;
    if (this.ctx.blacklist.isBlacklisted(this.ctx.playerok.getDealUsername(event))) return;
    const msg = this.renderNamedMessage(
      'new_review',
      this.dealVars(event.chat, event.deal, {
        review_rating: event.deal.review?.rating ?? 5,
      }),
    );
    if (msg) await this.ctx.playerok.sendMessage(event.chat.id, msg);
  }
}

export const messagesPlugin = ChatMessagesPlugin;
