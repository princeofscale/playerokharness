import { InlineKeyboard, InputFile, type Context as GrammyContext } from 'grammy';
import type {
  AutoDeliveryRule,
  Context,
  CustomCommandsSettings,
  DataReplacementRule,
  FastReply,
  IncludeExcludeSettings,
  MessagesSettings,
} from '@pkh/core';
import { fitCallback, STALE_CALLBACK_TEXT } from '../callbacks.js';
import type { BindingBucket, BindingStoreKey, InputStateStore } from '../fsm.js';
import {
  renderBindingsList,
  renderBlacklist,
  renderBumpSettings,
  renderCommandsList,
  renderCompleteSettings,
  renderDataReplacementDetail,
  renderDataReplacementList,
  renderDeliveriesList,
  renderDeliveryDetail,
  renderFastRepliesList,
  renderLogs,
  renderMainMenu,
  renderMessageDetail,
  renderModulesList,
  renderNotificationsSettings,
  renderOtherSettings,
  renderRestoreSettings,
  renderSignedUsers,
  renderUpdatesMenu,
  renderWithdrawalCards,
  renderWithdrawalSbpBanks,
  renderWithdrawalSettings,
  type RenderedView,
} from '../keyboards.js';

function decodeLegacyCommandKey(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export interface TelegramSettingsRouterDeps {
  ctx: Context;
  fsm: InputStateStore;
  getPlayerok: () => Context['playerok'];
  getAutoBump: () => Context['autoBump'] | undefined;
  getUpdater: () => Context['updater'] | undefined;
  getLogSink: () => Context['logSink'] | undefined;
  showView: (gctx: GrammyContext, view: RenderedView, edit?: boolean) => Promise<void>;
  resolveCallbackValue: (gctx: GrammyContext, prefix: string, raw: string) => Promise<string | null>;
  resolveCallbackPair: (
    gctx: GrammyContext,
    prefix: string,
    arg2: string,
    arg3: string,
  ) => Promise<string | null>;
  redactSnapshot: (snapshot: Record<string, unknown>) => Record<string, unknown>;
}

/**
 * Modular callback router for settings, bindings, auto-deliveries, data replacements,
 * withdrawals, messages, commands, fast replies, blacklist, modules, logs, auth, config export,
 * and plugin extensions (`ext:*`).
 */
export class TelegramSettingsRouter {
  constructor(private readonly deps: TelegramSettingsRouterDeps) {}

  public async handle(
    gctx: GrammyContext,
    userId: number,
    section: string,
    parts: string[],
  ): Promise<boolean> {
    const [, arg1 = '', arg2 = '', arg3 = '', arg4 = ''] = parts;
    const storage = this.deps.ctx.storage;

    if (section === 'bind') {
      await gctx.answerCallbackQuery();
      const store = arg1 as BindingStoreKey;
      const bucket = arg2 as BindingBucket;
      const page = Number(arg3) || 0;
      const dataObj = storage.get<IncludeExcludeSettings>(store);
      await this.deps.showView(gctx, renderBindingsList(store, bucket, dataObj[bucket], page));
      return true;
    }

    if (section === 'bind_del') {
      const store = arg1 as BindingStoreKey;
      const bucket = arg2 as BindingBucket;
      const idx = Number(arg3);
      const page = Number(arg4) || 0;
      const updated = storage.update<IncludeExcludeSettings>(store, (obj) => {
        if (idx >= 0 && idx < obj[bucket].length) obj[bucket].splice(idx, 1);
      });
      await gctx.answerCallbackQuery({ text: 'Привязка удалена' }).catch(() => {});
      await this.deps.showView(gctx, renderBindingsList(store, bucket, updated[bucket], page));
      return true;
    }

    if (section === 'deliv') {
      if (arg1 === 'list') {
        await gctx.answerCallbackQuery();
        await this.deps.showView(gctx, renderDeliveriesList(storage.getAutoDeliveries(), Number(arg2) || 0));
        return true;
      }
      const idx = Number(arg2);
      if (arg1 === 'view') {
        await gctx.answerCallbackQuery();
        const rule = storage.getAutoDeliveries()[idx];
        if (rule) await this.deps.showView(gctx, renderDeliveryDetail(idx, rule));
        return true;
      }
      if (arg1 === 'toggle_piece') {
        const updated = storage.update<AutoDeliveryRule[]>('auto_deliveries', (list) => {
          if (list[idx]) {
            list[idx].piece = !list[idx].piece;
            if (list[idx].piece && !list[idx].goods) list[idx].goods = [];
          }
        });
        await gctx.answerCallbackQuery().catch(() => {});
        if (updated[idx]) await this.deps.showView(gctx, renderDeliveryDetail(idx, updated[idx]));
        return true;
      }
      if (arg1 === 'clear_goods') {
        const updated = storage.update<AutoDeliveryRule[]>('auto_deliveries', (list) => {
          if (list[idx]) {
            list[idx].goods = [];
            list[idx].reserved = [];
          }
        });
        await gctx
          .answerCallbackQuery({ text: 'Поштучные товары и резервы очищены' })
          .catch(() => {});
        if (updated[idx]) await this.deps.showView(gctx, renderDeliveryDetail(idx, updated[idx]));
        return true;
      }
      if (arg1 === 'del') {
        const updated = storage.update<AutoDeliveryRule[]>('auto_deliveries', (list) => {
          if (idx >= 0 && idx < list.length) list.splice(idx, 1);
        });
        await gctx.answerCallbackQuery({ text: 'Правило удалено' }).catch(() => {});
        await this.deps.showView(gctx, renderDeliveriesList(updated, 0));
        return true;
      }
      return true;
    }

    if (section === 'dr') {
      if (arg1 === 'list') {
        await gctx.answerCallbackQuery();
        await this.deps.showView(
          gctx,
          renderDataReplacementList(storage.getDataReplacement(), Number(arg2) || 0),
        );
        return true;
      }
      const idx = Number(arg2);
      if (arg1 === 'view') {
        await gctx.answerCallbackQuery();
        const rule = storage.getDataReplacement()[idx];
        if (rule) await this.deps.showView(gctx, renderDataReplacementDetail(idx, rule));
        return true;
      }
      if (arg1 === 'toggle') {
        const updated = storage.update<DataReplacementRule[]>('data_replacement', (list) => {
          if (list[idx]) list[idx].enabled = !list[idx].enabled;
        });
        await gctx.answerCallbackQuery().catch(() => {});
        if (updated[idx]) {
          await this.deps.showView(gctx, renderDataReplacementDetail(idx, updated[idx]));
        }
        return true;
      }
      if (arg1 === 'clear') {
        const updated = storage.update<DataReplacementRule[]>('data_replacement', (list) => {
          if (list[idx]) list[idx].data = [];
        });
        await gctx.answerCallbackQuery({ text: 'Строки очищены' }).catch(() => {});
        if (updated[idx]) {
          await this.deps.showView(gctx, renderDataReplacementDetail(idx, updated[idx]));
        }
        return true;
      }
      if (arg1 === 'del') {
        const updated = storage.update<DataReplacementRule[]>('data_replacement', (list) => {
          if (idx >= 0 && idx < list.length) list.splice(idx, 1);
        });
        await gctx.answerCallbackQuery({ text: 'Правило удалено' }).catch(() => {});
        await this.deps.showView(gctx, renderDataReplacementList(updated, 0));
        return true;
      }
      return true;
    }

    if (section === 'withdraw') {
      if (arg1 === 'cards') {
        await gctx.answerCallbackQuery();
        const playerok = this.deps.getPlayerok();
        const cards = playerok?.account ? await playerok.getVerifiedCards() : [];
        await this.deps.showView(gctx, renderWithdrawalCards(cards));
        return true;
      }
      if (arg1 === 'set_card') {
        const cardId = await this.deps.resolveCallbackValue(gctx, 'withdraw:set_card', arg2);
        if (!cardId) return true;
        const cfg = storage.updateConfig((c) => {
          c.playerok.auto_withdrawal.credentials_type = 'card';
          c.playerok.auto_withdrawal.card_id = cardId;
        });
        await gctx.answerCallbackQuery({ text: 'Карта выбрана для авто-вывода' }).catch(() => {});
        await this.deps.showView(gctx, renderWithdrawalSettings(cfg));
        return true;
      }
      if (arg1 === 'sbp') {
        await gctx.answerCallbackQuery();
        const playerok = this.deps.getPlayerok();
        const banks = playerok?.account ? await playerok.getSbpBankMembers() : [];
        await this.deps.showView(gctx, renderWithdrawalSbpBanks(banks));
        return true;
      }
      if (arg1 === 'set_sbp') {
        const bankId = await this.deps.resolveCallbackValue(gctx, 'withdraw:set_sbp', arg2);
        if (!bankId) return true;
        this.deps.fsm.set(userId, { kind: 'edit_withdrawal_sbp_phone', bankId });
        await gctx.answerCallbackQuery().catch(() => {});
        await gctx.reply('📱 Введите номер телефона для СБП (например +79991234567) или /cancel:');
        return true;
      }
      return false;
    }

    if (section === 'toggle') {
      await gctx.answerCallbackQuery();
      if (arg1 === 'notif') {
        const cfg = storage.updateConfig((c) => {
          if (arg2 === 'enabled') {
            c.playerok.notifications.enabled = !c.playerok.notifications.enabled;
          } else if (arg2 in c.playerok.notifications.events) {
            const k = arg2 as keyof typeof c.playerok.notifications.events;
            c.playerok.notifications.events[k] = !c.playerok.notifications.events[k];
          }
        });
        await this.deps.showView(gctx, renderNotificationsSettings(cfg));
        return true;
      }
      if (arg1 === 'notif_rating') {
        const rating = Number(arg2);
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) return true;
        const cfg = storage.updateConfig((c) => {
          const current = new Set(c.playerok.notifications.review_ratings ?? [1, 2, 3, 4, 5]);
          if (current.has(rating)) {
            current.delete(rating);
          } else {
            current.add(rating);
          }
          c.playerok.notifications.review_ratings = [...current].sort((a, b) => a - b);
        });
        await this.deps.showView(gctx, renderNotificationsSettings(cfg));
        return true;
      }
      if (arg1 === 'restore') {
        const cfg = storage.updateConfig((c) => {
          const r = c.playerok.auto_restore_items;
          if (arg2 === 'publish_status') {
            r.publish_status =
              r.publish_status === 'last' ? 'free' : r.publish_status === 'free' ? 'premium' : 'last';
          } else if (arg2 in r && typeof r[arg2 as keyof typeof r] === 'boolean') {
            (r as Record<string, unknown>)[arg2] = !(r as Record<string, unknown>)[arg2];
          }
        });
        await this.deps.showView(gctx, renderRestoreSettings(cfg));
        return true;
      }
      if (arg1 === 'complete') {
        const cfg = storage.updateConfig((c) => {
          if (arg2 === 'enabled') {
            c.playerok.auto_complete_deals.enabled = !c.playerok.auto_complete_deals.enabled;
          }
          if (arg2 === 'all') {
            c.playerok.auto_complete_deals.all = !c.playerok.auto_complete_deals.all;
          }
        });
        await this.deps.showView(gctx, renderCompleteSettings(cfg));
        return true;
      }
      if (arg1 === 'bump') {
        const cfg = storage.updateConfig((c) => {
          const b = c.playerok.auto_bump_items;
          if (arg2 === 'enabled') b.enabled = !b.enabled;
          if (arg2 === 'all') b.all = !b.all;
          if (arg2 === 'mode') b.mode = b.mode === 'interval' ? 'position' : 'interval';
          if (arg2 === 'night') b.night.enabled = !b.night.enabled;
        });
        await this.deps.showView(
          gctx,
          renderBumpSettings(cfg, Array.from(this.deps.getAutoBump()?.itemPositions.values() ?? [])),
        );
        return true;
      }
      if (arg1 === 'withdrawal') {
        const cfg = storage.updateConfig((c) => {
          if (arg2 === 'enabled') {
            c.playerok.auto_withdrawal.enabled = !c.playerok.auto_withdrawal.enabled;
          }
        });
        await this.deps.showView(gctx, renderWithdrawalSettings(cfg));
        return true;
      }
      if (arg1 === 'main' && arg2 === 'watermark') {
        const cfg = storage.updateConfig((c) => {
          c.playerok.watermark.enabled = !c.playerok.watermark.enabled;
        });
        const playerok = this.deps.getPlayerok();
        await this.deps.showView(
          gctx,
          renderMainMenu(
            Boolean(playerok?.isDryRun),
            playerok?.setupProblem ?? null,
            this.deps.ctx.get('extensions', false)?.listTelegramActions() ?? [],
            cfg.playerok.watermark.enabled,
          ),
        );
        return true;
      }
      if (arg1 === 'other') {
        const cfg = storage.updateConfig((c) => {
          if (arg2 === 'watermark') c.playerok.watermark.enabled = !c.playerok.watermark.enabled;
          if (arg2 === 'read_chat') c.playerok.read_chat = !c.playerok.read_chat;
          if (arg2 === 'bl_refund') {
            c.playerok.blacklist.auto_refund = !c.playerok.blacklist.auto_refund;
          }
        });
        await this.deps.showView(gctx, renderOtherSettings(cfg));
        return true;
      }
      if (arg1 === 'updates') {
        const cfg = storage.updateConfig((c) => {
          if (arg2 === 'notify') c.updates.notify = !c.updates.notify;
          if (arg2 === 'auto_update') c.updates.auto_update = !c.updates.auto_update;
        });
        const updater = this.deps.getUpdater();
        await this.deps.showView(
          gctx,
          renderUpdatesMenu(cfg, updater?.latestRelease ?? null, Boolean(updater?.hasNewerRelease())),
        );
        return true;
      }
      return false;
    }

    if (section === 'msg') {
      await gctx.answerCallbackQuery();
      const messages = storage.getMessages();
      if (arg1 === 'view' && messages[arg2]) {
        await this.deps.showView(gctx, renderMessageDetail(arg2, messages[arg2]));
        return true;
      }
      if (arg1 === 'toggle' && messages[arg2]) {
        const updated = storage.update<MessagesSettings>('messages', (m) => {
          if (m[arg2]) m[arg2].enabled = !m[arg2].enabled;
        });
        await this.deps.showView(gctx, renderMessageDetail(arg2, updated[arg2]));
        return true;
      }
      return false;
    }

    if (section === 'cmd' && arg1 === 'del') {
      const stored = await this.deps.resolveCallbackValue(gctx, 'cmd:del', arg2);
      if (!stored) return true;
      const existing = storage.getCustomCommands();
      const key = Object.hasOwn(existing, stored) ? stored : decodeLegacyCommandKey(stored);
      const updated = storage.update<CustomCommandsSettings>('custom_commands', (c) => {
        delete c[key];
      });
      await gctx.answerCallbackQuery({ text: `Команда ${key} удалена` }).catch(() => {});
      await this.deps.showView(gctx, renderCommandsList(updated));
      return true;
    }

    if (section === 'fr' && arg1 === 'del') {
      const idx = Number(arg2);
      const updated = storage.update<FastReply[]>('fast_replies', (list) => {
        if (idx >= 0 && idx < list.length) list.splice(idx, 1);
      });
      await gctx.answerCallbackQuery({ text: 'Быстрый ответ удалён' }).catch(() => {});
      await this.deps.showView(gctx, renderFastRepliesList(updated));
      return true;
    }

    if (section === 'bl') {
      if (arg1 === 'list') {
        await gctx.answerCallbackQuery();
        await this.deps.showView(gctx, renderBlacklist(this.deps.ctx.blacklist.list(), Number(arg2) || 0));
        return true;
      }
      if (arg1 === 'del') {
        const stored = await this.deps.resolveCallbackPair(gctx, 'bl:del', arg2, arg3);
        if (!stored) return true;
        const sep = stored.lastIndexOf(':');
        const username = sep === -1 ? stored : stored.slice(0, sep);
        const page = sep === -1 ? 0 : Number(stored.slice(sep + 1)) || 0;
        if (!username) {
          await gctx.answerCallbackQuery({ text: STALE_CALLBACK_TEXT, show_alert: true }).catch(() => {});
          return true;
        }
        this.deps.ctx.blacklist.remove(username);
        await gctx.answerCallbackQuery({ text: `${username} убран из ЧС` }).catch(() => {});
        await this.deps.showView(gctx, renderBlacklist(this.deps.ctx.blacklist.list(), page));
        return true;
      }
      return false;
    }

    if (section === 'mod') {
      if (arg1 === 'toggle') {
        const id = await this.deps.resolveCallbackValue(gctx, 'mod:toggle', arg2);
        if (!id) return true;
        const rec = this.deps.ctx.plugins.get(id);
        if (rec) {
          if (rec.enabled) await this.deps.ctx.plugins.disable(id);
          else await this.deps.ctx.plugins.enable(id);
        }
        await gctx.answerCallbackQuery().catch(() => {});
        await this.deps.showView(gctx, renderModulesList(this.deps.ctx.plugins.list()));
        return true;
      }
      if (arg1 === 'del') {
        const id = await this.deps.resolveCallbackValue(gctx, 'mod:del', arg2);
        if (!id) return true;
        await this.deps.ctx.plugins.removePlugin(id);
        await gctx.answerCallbackQuery({ text: `Плагин ${id} удалён` }).catch(() => {});
        await this.deps.showView(gctx, renderModulesList(this.deps.ctx.plugins.list()));
        return true;
      }
      return false;
    }

    if (section === 'logs' && arg1 === 'clear') {
      this.deps.getLogSink()?.clearLogs();
      await gctx.answerCallbackQuery({ text: 'Логи очищены' }).catch(() => {});
      await this.deps.showView(gctx, renderLogs([]));
      return true;
    }

    if (section === 'auth' && arg1 === 'revoke') {
      const targetId = Number(arg2);
      if (targetId === userId) {
        await gctx.answerCallbackQuery({ text: 'Нельзя удалить самого себя', show_alert: true });
        return true;
      }
      this.deps.ctx.access.removeSignedUser(targetId);
      await gctx.answerCallbackQuery({ text: `Доступ ${targetId} отозван` }).catch(() => {});
      await this.deps.showView(gctx, renderSignedUsers(this.deps.ctx.access.getSignedUsers()));
      return true;
    }

    if (section === 'cfg' && arg1 === 'export') {
      await gctx.answerCallbackQuery();
      const snapshot = JSON.stringify(this.deps.redactSnapshot(storage.exportSnapshot()), null, 2);
      const file = new InputFile(Buffer.from(snapshot, 'utf8'), `pkh-config-${Date.now()}.json`);
      await gctx.replyWithDocument(file, {
        caption: '🗂 Экспорт настроек и данных PlayerOK Harness (pkh)',
      });
      return true;
    }

    if (section === 'cfg' && arg1 === 'sources') {
      await gctx.answerCallbackQuery().catch(() => {});
      const provenance = storage.configManager?.getConfigProvenance?.() ?? [];
      const highlighted = provenance
        .filter((item) => item.lockedByEnv || item.source !== 'default')
        .slice(0, 20);
      const lines = [
        '<b>📐 Источники конфигурации (Provenance)</b>',
        '',
        highlighted.length === 0
          ? 'Все параметры используют значения по умолчанию.'
          : highlighted
              .map(
                (p) =>
                  `• <code>${p.path}</code> = <code>${p.sensitive && p.value ? '***' : JSON.stringify(p.value)}</code> [${p.source}${p.lockedByEnv ? ` 🔒 ${p.envVar}` : ''}]`,
              )
              .join('\n'),
      ];
      const kb = new InlineKeyboard().text('⬅️ Назад', 'menu:other');
      await this.deps.showView(gctx, { text: lines.join('\n'), keyboard: kb });
      return true;
    }

    if (section === 'ext') {
      const ext = this.deps.ctx.get('extensions', false);
      if (arg1 === 'list') {
        await gctx.answerCallbackQuery().catch(() => {});
        const actions = ext?.listTelegramActions() ?? [];
        const kb = new InlineKeyboard();
        for (const action of actions) {
          kb.text(action.label, fitCallback('ext:run', `${action.pluginId}:${action.id}`)).row();
        }
        kb.text('⬅️ Назад', 'menu:modules');
        const lines = [
          '<b>🧩 Расширения плагинов</b>',
          '',
          actions.length === 0
            ? 'Плагины пока не зарегистрировали кнопок действий.'
            : `Доступно действий: <b>${actions.length}</b>`,
        ];
        await this.deps.showView(gctx, { text: lines.join('\n'), keyboard: kb });
        return true;
      }
      if (arg1 === 'run') {
        const key = await this.deps.resolveCallbackValue(gctx, 'ext:run', parts.slice(2).join(':'));
        if (!key) return true;
        const action = ext?.findTelegramAction(key);
        if (!action) {
          await gctx.answerCallbackQuery({ text: STALE_CALLBACK_TEXT, show_alert: true }).catch(() => {});
          return true;
        }
        const reply = await action.execute({
          chatId: gctx.chat?.id,
          userId,
          reply: async (msg: string) => {
            await gctx.reply(msg, { parse_mode: 'HTML' });
          },
        });
        await gctx.answerCallbackQuery({
          ...(reply ? { text: reply.slice(0, 180), show_alert: true } : {}),
        }).catch(() => {});
        return true;
      }
      return false;
    }

    return false;
  }
}
