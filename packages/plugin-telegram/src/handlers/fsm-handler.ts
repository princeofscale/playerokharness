import type { Context as GrammyContext } from 'grammy';
import {
  normalizeCustomApiUrl,
  parseDayTime,
  parseItemRef,
  type AutoDeliveryRule,
  type BoundItem,
  type Context,
  type CustomCommandsSettings,
  type DataReplacementRule,
  type FastReply,
  type IncludeExcludeSettings,
  type MessagesSettings,
} from '@pkh/core';
import '@pkh/adapter';
import '@pkh/plugin-automation';
import type { InputStateStore, PendingInput } from '../fsm.js';
import {
  renderBindingsList,
  renderBlacklist,
  renderBumpSettings,
  renderCommandsList,
  renderConnectionSettings,
  renderDataReplacementDetail,
  renderDealsList,
  renderDeliveriesList,
  renderDeliveryDetail,
  renderFastRepliesList,
  renderMessageDetail,
  renderNotificationsSettings,
  renderOtherSettings,
  renderWithdrawalSettings,
  type RenderedView,
} from '../keyboards.js';

export interface FsmHandlerDeps {
  ctx: Context;
  fsm: InputStateStore;
  getPlayerok: () => Context['playerok'];
  getAutoBump: () => Context['autoBump'] | undefined;
  showView: (gctx: GrammyContext, view: RenderedView, edit?: boolean) => Promise<void>;
  deleteMessage?: (chatId: number, messageId: number) => Promise<void>;
}

/**
 * OOP controller handling interactive multi-step text/file inputs in the Telegram panel.
 */
export class TelegramFsmHandler {
  constructor(private readonly deps: FsmHandlerDeps) {}

  public async resolveBindingFromInput(
    raw: string,
  ): Promise<{ items?: BoundItem[]; keyphrases?: string[] }> {
    const trimmed = raw.trim();
    const playerok = this.deps.ctx.get('playerok', false);
    if (playerok?.account && (trimmed.includes('playerok.com') || /^[0-9a-f-]{36}$/i.test(trimmed))) {
      try {
        const ref = parseItemRef(trimmed);
        const item = await playerok.getItem({ [ref.kind]: ref.value });
        return { items: [{ id: item.id, slug: item.slug, name: item.name }] };
      } catch {
        // Fallback to keyphrase if lookup fails
      }
    }
    return { keyphrases: [trimmed] };
  }

  public async handleInput(
    gctx: GrammyContext,
    userId: number,
    pending: PendingInput,
    text: string,
  ): Promise<void> {
    this.deps.fsm.clear(userId);
    const storage = this.deps.ctx.storage;
    const showView = this.deps.showView;

    switch (pending.kind) {
      case 'reply_chat': {
        const sent = await this.deps.getPlayerok().sendMessage(pending.chatId, text);
        if (pending.promptChatId !== undefined && pending.promptMessageId !== undefined) {
          await this.deps.deleteMessage?.(pending.promptChatId, pending.promptMessageId);
        }
        await gctx.reply(sent ? '✅ Сообщение отправлено в чат.' : '❌ Не удалось отправить сообщение.');
        return;
      }
      case 'edit_watermark': {
        const cfg = storage.updateConfig((c) => {
          c.playerok.watermark.value = text;
        });
        await showView(gctx, renderOtherSettings(cfg), false);
        return;
      }
      case 'edit_message': {
        const updated = storage.update<MessagesSettings>('messages', (m) => {
          if (m[pending.messageKey]) m[pending.messageKey].text = text.split('\n');
        });
        const tpl = updated[pending.messageKey];
        if (tpl) await showView(gctx, renderMessageDetail(pending.messageKey, tpl), false);
        return;
      }
      case 'add_command': {
        const [cmd, ...rest] = text.split('\n');
        if (!cmd || rest.length === 0) {
          await gctx.reply('❌ Укажите команду на первой строке и текст ответа на следующих.');
          return;
        }
        const updated = storage.update<CustomCommandsSettings>('custom_commands', (c) => {
          c[cmd.trim()] = rest;
        });
        await showView(gctx, renderCommandsList(updated), false);
        return;
      }
      case 'add_fast_reply': {
        const [name, ...rest] = text.split('\n');
        if (!name || rest.length === 0) {
          await gctx.reply('❌ Укажите название на первой строке и текст ответа на следующих.');
          return;
        }
        const updated = storage.update<FastReply[]>('fast_replies', (list) => {
          list.push({ name: name.trim(), text: rest });
        });
        await showView(gctx, renderFastRepliesList(updated), false);
        return;
      }
      case 'add_blacklist': {
        const [username, ...reasonParts] = text.split(/\s+/);
        const ok = this.deps.ctx.blacklist.add(username, reasonParts.join(' '), `tg:${userId}`);
        await gctx.reply(ok ? `✅ ${username} добавлен в ЧС` : `⚠️ ${username} уже в ЧС или некорректен`);
        await showView(gctx, renderBlacklist(this.deps.ctx.blacklist.list(), 0), false);
        return;
      }
      case 'add_delivery': {
        const sep = text.indexOf('|');
        if (sep <= 0) {
          await gctx.reply('❌ Формат: ссылка или ключевая фраза | текст выдачи');
          return;
        }
        const left = text.slice(0, sep).trim();
        const body = text.slice(sep + 1).trim();
        const binding = await this.resolveBindingFromInput(left);
        const updated = storage.update<AutoDeliveryRule[]>('auto_deliveries', (list) => {
          list.push({ ...binding, piece: false, message: body.split('\n') });
        });
        await showView(gctx, renderDeliveriesList(updated, 0), false);
        return;
      }
      case 'delivery_add_goods': {
        const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
        const updated = storage.update<AutoDeliveryRule[]>('auto_deliveries', (list) => {
          const target = list[pending.ruleIndex];
          if (target) {
            target.piece = true;
            target.goods = [...(target.goods ?? []), ...lines];
          }
        });
        if (updated[pending.ruleIndex]) {
          await showView(gctx, renderDeliveryDetail(pending.ruleIndex, updated[pending.ruleIndex]), false);
        }
        return;
      }
      case 'delivery_edit_message': {
        const updated = storage.update<AutoDeliveryRule[]>('auto_deliveries', (list) => {
          if (list[pending.ruleIndex]) list[pending.ruleIndex].message = text.split('\n');
        });
        if (updated[pending.ruleIndex]) {
          await showView(gctx, renderDeliveryDetail(pending.ruleIndex, updated[pending.ruleIndex]), false);
        }
        return;
      }
      case 'add_data_replacement': {
        const binding = await this.resolveBindingFromInput(text);
        const updated = storage.update<DataReplacementRule[]>('data_replacement', (list) => {
          list.push({ ...binding, enabled: true, separator: ':', data: [] });
        });
        await showView(
          gctx,
          renderDataReplacementDetail(updated.length - 1, updated[updated.length - 1]),
          false,
        );
        return;
      }
      case 'dr_add_lines': {
        const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
        const updated = storage.update<DataReplacementRule[]>('data_replacement', (list) => {
          if (list[pending.ruleIndex]) list[pending.ruleIndex].data.push(...lines);
        });
        if (updated[pending.ruleIndex]) {
          await showView(
            gctx,
            renderDataReplacementDetail(pending.ruleIndex, updated[pending.ruleIndex]),
            false,
          );
        }
        return;
      }
      case 'dr_edit_sep': {
        const updated = storage.update<DataReplacementRule[]>('data_replacement', (list) => {
          if (list[pending.ruleIndex]) list[pending.ruleIndex].separator = text || ':';
        });
        if (updated[pending.ruleIndex]) {
          await showView(
            gctx,
            renderDataReplacementDetail(pending.ruleIndex, updated[pending.ruleIndex]),
            false,
          );
        }
        return;
      }
      case 'add_binding': {
        const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
        const resolved: Array<{ items?: BoundItem[]; keyphrases?: string[] }> = [];
        for (const line of lines) {
          resolved.push(await this.resolveBindingFromInput(line));
        }
        const updated = storage.update<IncludeExcludeSettings>(pending.store, (obj) => {
          obj[pending.bucket].push(...resolved);
        });
        await showView(gctx, renderBindingsList(pending.store, pending.bucket, updated[pending.bucket], 0), false);
        return;
      }
      case 'edit_bump_num': {
        const num = Number.parseInt(text, 10);
        if (!Number.isFinite(num) || num < 0) {
          await gctx.reply('❌ Введите неотрицательное целое число.');
          return;
        }
        const cfg = storage.updateConfig((c) => {
          const b = c.playerok.auto_bump_items;
          if (pending.field === 'interval') b.interval = num;
          else if (pending.field === 'position') b.position = num;
          else if (pending.field === 'cooldown') b.cooldown = num;
          else if (pending.field === 'check_interval') b.check_interval = Math.max(10, num);
          else if (pending.field === 'night_interval') b.night.interval = num;
          else if (pending.field === 'night_position') b.night.position = num;
        });
        await showView(
          gctx,
          renderBumpSettings(cfg, Array.from(this.deps.getAutoBump()?.itemPositions.values() ?? [])),
          false,
        );
        return;
      }
      case 'edit_bump_time': {
        const parsed = parseDayTime(text);
        if (!parsed) {
          await gctx.reply('❌ Некорректный формат времени. Пример: 23:00');
          return;
        }
        const cfg = storage.updateConfig((c) => {
          c.playerok.auto_bump_items.night[pending.field] = parsed;
        });
        await showView(
          gctx,
          renderBumpSettings(cfg, Array.from(this.deps.getAutoBump()?.itemPositions.values() ?? [])),
          false,
        );
        return;
      }
      case 'edit_withdrawal_interval': {
        const num = Number.parseInt(text, 10);
        if (!Number.isFinite(num) || num < 60) {
          await gctx.reply('❌ Укажите интервал >= 60 секунд.');
          return;
        }
        const cfg = storage.updateConfig((c) => {
          c.playerok.auto_withdrawal.interval = num;
        });
        await showView(gctx, renderWithdrawalSettings(cfg), false);
        return;
      }
      case 'edit_withdrawal_sbp_phone': {
        const cfg = storage.updateConfig((c) => {
          c.playerok.auto_withdrawal.credentials_type = 'sbp';
          c.playerok.auto_withdrawal.sbp_bank_id = pending.bankId;
          c.playerok.auto_withdrawal.sbp_phone_number = text;
        });
        await showView(gctx, renderWithdrawalSettings(cfg), false);
        return;
      }
      case 'edit_withdrawal_usdt': {
        const cfg = storage.updateConfig((c) => {
          c.playerok.auto_withdrawal.credentials_type = 'usdt';
          c.playerok.auto_withdrawal.usdt_address = text;
        });
        await showView(gctx, renderWithdrawalSettings(cfg), false);
        return;
      }
      case 'edit_conn': {
        const val = text === '-' ? '' : text;
        const cfg = storage.updateConfig((c) => {
          if (pending.field === 'pl_cookies') c.playerok.api.cookies = val;
          else if (pending.field === 'pl_proxy') c.playerok.api.proxy = val;
          else if (pending.field === 'pl_timeout') {
            const t = Number.parseInt(val, 10);
            if (Number.isFinite(t) && t >= 5) c.playerok.api.requests_timeout = t;
          } else if (pending.field === 'tg_proxy') c.telegram.api.proxy = val;
          else if (pending.field === 'tg_api_url') {
            c.telegram.api.custom_api_url = val ? normalizeCustomApiUrl(val) : '';
          } else if (pending.field === 'notif_chat_id') c.playerok.notifications.chat_id = val;
          else if (pending.field === 'tg_password') c.telegram.bot.password = val;
        });
        const playerok = this.deps.ctx.get('playerok', false);
        if (pending.field.startsWith('pl_')) {
          await playerok?.reconfigureTransport();
        }
        if (pending.field === 'notif_chat_id') {
          await showView(gctx, renderNotificationsSettings(cfg), false);
        } else {
          await showView(gctx, renderConnectionSettings(cfg, Boolean(playerok?.isDryRun)), false);
        }
        return;
      }
      case 'deals_search': {
        this.deps.fsm.setDealsQuery(userId, text);
        const playerok = this.deps.ctx.get('playerok', false);
        const qLower = text.toLowerCase();
        const allDeals = [];
        if (playerok?.account) {
          let cursor: string | null | undefined = null;
          for (let i = 0; i < 4; i++) {
            const batch = await playerok.getDeals({ count: 24, afterCursor: cursor });
            allDeals.push(...batch.items);
            if (!batch.pageInfo.hasNextPage || !batch.pageInfo.endCursor) break;
            cursor = batch.pageInfo.endCursor;
          }
        }
        const matched = allDeals.filter((d) =>
          (d.user?.username ?? '').toLowerCase().includes(qLower),
        );
        await showView(gctx, renderDealsList(matched, 'SEARCH', 0, text), false);
        return;
      }
    }
  }
}
