import https from 'node:https';
import { autoRetry } from '@grammyjs/auto-retry';
import { apiThrottler } from '@grammyjs/transformer-throttler';
import { Bot, Composer, InlineKeyboard, InputFile, type Context as GrammyContext } from 'grammy';
import { HttpsProxyAgent } from 'https-proxy-agent';
import {
  ChatTypes,
  Context,
  escapeHtml,
  isTgTokenValid,
  ItemDealStatuses,
  ItemStatuses,
  normalizeCustomApiUrl,
  OWNER_PREFIX,
  Service,
  type NotificationPayload,
  type SellerCallPayload,
  type SetupProblem,
} from '@pkh/core';
import '@pkh/adapter';
import '@pkh/plugin-automation';
import '@pkh/plugin-retry-queue';
import type { StatsPeriod } from '@pkh/plugin-automation';
import { CALLBACK_DATA_MAX_BYTES, STALE_CALLBACK_TEXT, fitCallback, readCallbackValue } from './callbacks.js';
import {
  InputStateStore,
  type BindingBucket,
  type BindingStoreKey,
  type PendingInput,
} from './fsm.js';
import { TelegramAccessController } from './handlers/access-controller.js';
import { TelegramFsmHandler } from './handlers/fsm-handler.js';
import { TelegramSettingsRouter } from './handlers/settings-router.js';
import { TelegramSetupWizardController } from './handlers/setup-wizard.js';
import { TelegramSystemPanelController } from './handlers/system-panel.js';
import {
  renderBumpPositions,
  renderBumpSettings,
  renderChatDetail,
  renderChatsList,
  renderCommandsList,
  renderCompleteSettings,
  renderConfigsMenu,
  renderConnectionSettings,
  renderDealDetail,
  renderDealsList,
  renderFastRepliesList,
  renderItemDetail,
  renderItemsList,
  renderLogs,
  renderMainMenu,
  renderMessagesList,
  renderModulesList,
  renderNotificationsSettings,
  renderOtherSettings,
  renderProfile,
  renderRestoreSettings,
  renderRetryQueue,
  renderReviewsList,
  renderSetupMode,
  renderSignedUsers,
  renderStats,
  renderTransactionsList,
  renderUpdatesMenu,
  renderWithdrawalSettings,
  toGrammyKeyboard,
  type RenderedView,
} from './keyboards.js';

/** Ограничение на размер файла, скачиваемого из Telegram (защита от роста памяти). */
const MAX_TELEGRAM_FILE_BYTES = 25 * 1024 * 1024;

/**
 * Every callback `section` the router understands. `noop` is short-circuited by the
 * callback_query handler and `access` is served by its own composer, so both are routable
 * even though they never reach handleCallback. The list is the router's guard: a payload
 * from an older build gets the deterministic "stale button" answer instead of a silent no-op
 * (and the test suite fails when a render* screen emits a section that is missing here).
 */
export const CALLBACK_SECTIONS = [
  'noop',
  'access',
  'menu',
  'rq',
  'chats',
  'deals',
  'items',
  'txs',
  'reviews',
  'stats',
  'bind',
  'bind_del',
  'deliv',
  'dr',
  'withdraw',
  'toggle',
  'msg',
  'cmd',
  'fr',
  'bl',
  'mod',
  'logs',
  'auth',
  'cfg',
  'chat',
  'deal',
  'item',
  'action',
  'fsm',
  'web',
  'sys',
  'ext',
  'wiz',
] as const;

export function isKnownCallbackSection(data: string): boolean {
  const section = data.split(':', 1)[0] ?? '';
  return (CALLBACK_SECTIONS as readonly string[]).includes(section);
}

export interface TelegramServiceConfig {
  token?: string;
  customApiUrl?: string;
  proxy?: string;
  onSetupLaunch?: () => Promise<SetupProblem | null>;
}

/**
 * Structural view of @pkh/plugin-web. The dashboard is an optional plugin and this package
 * must not depend on it, so the panel reads the service by name and only needs these three
 * members: a Telegram button can then mint a link without importing the web package.
 */
interface WebDashboardLike {
  enabled?: boolean;
  url?: string | null;
  mintAccessToken?: (ttlMs?: number) => string | null;
}

/** Result of minting a dashboard link: a URL, or the reason there is none. */
interface DashboardLink {
  url: string | null;
  reason: string | null;
}

export class TelegramService extends Service {
  static provide = 'telegram';
  static inject = ['storage', 'access', 'blacklist', 'plugins'];

  // Cordis 4.0.0-rc.13 only allows `ctx.<service>` when the name is listed in
  // `static inject`, and every listed inject is a HARD dependency (the fiber stays
  // PENDING until it is provided). The panel renders optional subsystems, so every
  // cross-service read goes through the non-strict `ctx.get(name, false)` accessor:
  // the screen works when the subsystem is mounted and reports a clear message when not.
  private requireService<K extends keyof Context & string>(name: K): Context[K] {
    const value = this.ctx.get(name, false) as Context[K] | undefined;
    if (!value) throw new Error(`Сервис «${name}» не подключён`);
    return value;
  }

  private get playerok(): Context['playerok'] {
    return this.requireService('playerok');
  }

  private get autoBump(): Context['autoBump'] | undefined {
    return this.ctx.get('autoBump', false);
  }

  private get autoRestore(): Context['autoRestore'] | undefined {
    return this.ctx.get('autoRestore', false);
  }

  private get autoWithdrawal(): Context['autoWithdrawal'] | undefined {
    return this.ctx.get('autoWithdrawal', false);
  }

  private get updater(): Context['updater'] | undefined {
    return this.ctx.get('updater', false);
  }

  private get logSink(): Context['logSink'] | undefined {
    return this.ctx.get('logSink', false);
  }

  private get bootReport(): Context['bootReport'] | undefined {
    return this.ctx.get('bootReport', false);
  }


  public readonly bot: Bot | null;
  public readonly fsm = new InputStateStore();
  public username: string | null = null;
  public lastError: string | null = null;

  private readonly log;
  private readonly extraComposers = new Set<Composer<GrammyContext>>();
  private readonly floatMessageIds = new Map<number, number>(); // chatId -> last floating menu messageId
  private onSetupLaunch?: () => Promise<SetupProblem | null>;
  private readonly proxyAgent: HttpsProxyAgent<string> | undefined;
  private readonly accessController: TelegramAccessController;
  private readonly fsmHandler: TelegramFsmHandler;
  private readonly systemPanel: TelegramSystemPanelController;
  private readonly settingsRouter: TelegramSettingsRouter;
  private readonly setupWizard: TelegramSetupWizardController;
  private running = false;

  public get isRunning(): boolean {
    return this.running;
  }

  constructor(ctx: Context, config: TelegramServiceConfig = {}) {
    super(ctx, 'telegram');
    this.log = ctx.logger('telegram');
    this.onSetupLaunch = config.onSetupLaunch;
    this.accessController = new TelegramAccessController(
      ctx,
      this.log,
      this.fsm,
      (gctx, view, edit) => this.showView(gctx, view, edit),
    );
    this.fsmHandler = new TelegramFsmHandler({
      ctx,
      fsm: this.fsm,
      getPlayerok: () => this.playerok,
      getAutoBump: () => this.autoBump,
      showView: (gctx, view, edit) => this.showView(gctx, view, edit),
      deleteMessage: async (chatId, messageId) => {
        await this.bot?.api.deleteMessage(chatId, messageId).catch(() => {});
      },
    });
    this.systemPanel = new TelegramSystemPanelController(
      ctx,
      this.log,
      (gctx, view, edit) => this.showView(gctx, view, edit),
    );
    this.settingsRouter = new TelegramSettingsRouter({
      ctx,
      fsm: this.fsm,
      getPlayerok: () => this.playerok,
      getAutoBump: () => this.autoBump,
      getUpdater: () => this.updater,
      getLogSink: () => this.logSink,
      showView: (gctx, view, edit) => this.showView(gctx, view, edit),
      resolveCallbackValue: (gctx, prefix, raw) => this.resolveCallbackValue(gctx, prefix, raw),
      resolveCallbackPair: (gctx, prefix, a2, a3) => this.resolveCallbackPair(gctx, prefix, a2, a3),
      redactSnapshot: (snapshot) => redactSnapshotSecrets(snapshot),
    });
    this.setupWizard = new TelegramSetupWizardController({
      ctx,
      fsm: this.fsm,
      getPlayerok: () => this.ctx.get('playerok', false),
      showView: (gctx, view, edit) => this.showView(gctx, view, edit),
    });

    const tgApi = ctx.storage.getConfig().telegram.api;
    const token = config.token ?? tgApi.token;
    const rawApiUrl = config.customApiUrl ?? tgApi.custom_api_url;
    const proxy = config.proxy ?? tgApi.proxy;
    const apiRoot = rawApiUrl ? normalizeCustomApiUrl(rawApiUrl) : undefined;

    if (token) {
      if (!isTgTokenValid(token)) {
        throw new Error(
          'Некорректный формат Telegram Bot Token (ожидается <digits>:<35-char secret>). Проверьте .credentials.yaml или PKH_TELEGRAM_TOKEN.',
        );
      }
      const clientOpts: Record<string, unknown> = {};
      if (apiRoot) clientOpts.apiRoot = apiRoot;
      if (proxy?.trim()) {
        const proxyUrl = /^https?:\/\//i.test(proxy.trim()) ? proxy.trim() : `http://${proxy.trim()}`;
        this.proxyAgent = new HttpsProxyAgent<string>(proxyUrl);
        clientOpts.baseFetchConfig = {
          agent: this.proxyAgent,
        };
      } else {
        this.proxyAgent = undefined;
      }
      this.bot = new Bot(token, Object.keys(clientOpts).length ? { client: clientOpts } : undefined);
      // Outbound Telegram API rate-limit protection + automatic 429/5xx retries
      this.bot.api.config.use(apiThrottler());
      this.bot.api.config.use(
        autoRetry({
          maxRetryAttempts: 3,
          maxDelaySeconds: 15,
        }),
      );
      this.wireHandlers(this.bot);
    } else {
      this.proxyAgent = undefined;
      this.bot = null;
      this.log.warn('Telegram token не указан — TelegramService запущен в неактивном режиме');
    }

    ctx.on('notify/log', async (payload) => {
      await this.sendNotification(payload);
    });

    ctx.on('notify/call-seller', async (payload) => {
      await this.callSeller(payload);
    });

    ctx.on('bot/setup-mode', async (problem) => {
      await this.announceSetupMode(problem);
    });

    ctx.on('update/available', async (release) => {
      await this.sendNotification({
        title: `🆕 Доступна новая версия <b>${escapeHtml(release.tagName)}</b>`,
        body: release.body ? `<blockquote>${escapeHtml(release.body.slice(0, 600))}</blockquote>` : undefined,
        buttons: release.htmlUrl ? [[{ text: '🌐 Открыть релиз', url: release.htmlUrl }]] : undefined,
      });
    });

    ctx.effect(() => {
      return async () => {
        try {
          await this.stop();
        } catch (err) {
          // Сбой остановки не должен ломать ctx.fiber.dispose() при завершении процесса
          this.log.error(
            `Ошибка остановки Telegram бота: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      };
    }, 'telegram:lifecycle');
  }

  public setSetupLauncher(fn: () => Promise<SetupProblem | null>): void {
    this.onSetupLaunch = fn;
  }

  public createComposer(): Composer<GrammyContext> {
    return new Composer<GrammyContext>();
  }

  public addComposer(composer: Composer<GrammyContext>): () => void {
    this.extraComposers.add(composer);
    return () => {
      this.extraComposers.delete(composer);
    };
  }

  public async sendDocument(
    chatId: number | string,
    data: Buffer,
    filename: string,
    caption?: string,
  ): Promise<void> {
    if (!this.bot) throw new Error('Telegram bot not initialized');
    await this.bot.api.sendDocument(chatId, new InputFile(data, filename), {
      ...(caption ? { caption } : {}),
    });
  }

  public async start(): Promise<void> {
    if (!this.bot || this.running) return;
    this.running = true;
    this.lastError = null;

    // Если инициализация не удалась (неверный токен, недоступный прокси), сервис не должен
    // остаться в состоянии «запущен» — иначе повторный start() и stop() молча ничего не делают.
    const me = await this.bot.api.getMe().catch((err: unknown) => {
      this.running = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      throw err;
    });
    this.username = me.username ?? null;

    await this.bot.api
      .setMyCommands([
        { command: 'start', description: '🏠 Главное меню' },
        { command: 'status', description: '📊 Статус бота' },
        { command: 'restart', description: '🔄️ Перезагрузить' },
      ])
      .catch(() => {});

    this.log.info(`Telegram бот @${me.username ?? 'unknown'} запущен и активен`);

    if (this.ctx.access.getSignedUsers().length === 0 && me.username) {
      const link = this.ctx.access.getOwnerLink(me.username);
      this.log.info(`Ссылка для привязки владельца (одноразовая): ${link}`);
    }

    void this.bot.start({ drop_pending_updates: true }).catch((err) => {
      this.running = false;
      this.log.error(`Ошибка polling Telegram: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  public async stop(): Promise<void> {
    if (!this.bot || !this.running) return;
    this.running = false;
    await this.bot.stop();
  }

  public async sendBootReport(): Promise<void> {
    if (!this.bot || !this.bootReport) return;
    const marker = this.bootReport.popMarker();
    const errors = this.bootReport.getErrors();
    const notes = this.bootReport.getNotes();
    if (!marker && errors.length === 0 && notes.length === 0) return;

    const html = this.bootReport.formatReportHtml(marker, this.ctx.plugins.list());
    const targets = new Set<number | string>(this.ctx.access.getSignedUsers());
    if (marker?.chat_id) targets.add(marker.chat_id);

    for (const chatId of targets) {
      if (marker?.chat_id === chatId && marker.message_id) {
        try {
          await this.bot.api.editMessageText(chatId, marker.message_id, html, { parse_mode: 'HTML' });
          continue;
        } catch {
          // fallback to sendMessage
        }
      }
      await this.bot.api.sendMessage(chatId, html, { parse_mode: 'HTML' }).catch(() => {});
    }
  }

  public async announceSetupMode(problem: SetupProblem): Promise<void> {
    if (!this.bot) return;
    const view = renderSetupMode(problem);
    for (const userId of this.ctx.access.getSignedUsers()) {
      await this.bot.api
        .sendMessage(userId, view.text, {
          parse_mode: 'HTML',
          reply_markup: view.keyboard,
          link_preview_options: { is_disabled: true },
        })
        .catch(() => {});
    }
  }

  private getNotificationTargets(): Array<number | string> {
    const cfg = this.ctx.storage.getConfig();
    const chatId = cfg.playerok.notifications.chat_id;
    if (chatId !== '' && chatId !== undefined && chatId !== null) {
      return [chatId];
    }
    return this.ctx.access.getSignedUsers();
  }

  public async sendNotification(payload: NotificationPayload): Promise<void> {
    if (!this.bot) return;
    const targets = this.getNotificationTargets();
    if (targets.length === 0) return;

    const text = payload.body ? `${payload.title}\n\n${payload.body}` : payload.title;
    const replyMarkup = toGrammyKeyboard(payload.buttons);

    let photoBuffer: Buffer | null = null;
    let photoFilename = 'photo.jpg';
    const firstImage = payload.images?.[0];
    if (firstImage?.url && text.length <= 1024) {
      try {
        const playerok = this.ctx.get('playerok', false);
        if (playerok) {
          photoBuffer = await playerok.downloadFile(firstImage.url);
          if (firstImage.filename) {
            photoFilename = firstImage.filename;
          }
        }
      } catch (err) {
        this.log.warn(
          `Не удалось скачать изображение для уведомления: ${err instanceof Error ? err.message : String(err)}`,
        );
        photoBuffer = null;
      }
    }

    for (const chatId of targets) {
      try {
        if (photoBuffer && photoBuffer.byteLength > 0) {
          try {
            await this.bot.api.sendPhoto(chatId, new InputFile(photoBuffer, photoFilename), {
              caption: text,
              parse_mode: 'HTML',
              reply_markup: replyMarkup,
            });
            continue;
          } catch (photoErr) {
            this.log.warn(
              `Ошибка отправки фото уведомления в ${chatId}, повтор текстом: ${photoErr instanceof Error ? photoErr.message : String(photoErr)}`,
            );
          }
        }
        await this.bot.api.sendMessage(chatId, text, {
          parse_mode: 'HTML',
          reply_markup: replyMarkup,
          link_preview_options: { is_disabled: true },
        });
      } catch (err) {
        this.log.error(`Ошибка отправки уведомления в ${chatId}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  public async callSeller(payload: SellerCallPayload): Promise<void> {
    if (!this.bot) return;
    const owners = this.ctx.access.getSignedUsers();
    const text = `💬 <b>Вызов продавца!</b>\n\nПокупатель <b>${escapeHtml(payload.username)}</b> просит подключиться к <a href="https://playerok.com/chats/${payload.chatId}">чату</a>.`;
    const kb = new InlineKeyboard()
      .text('✏️ Ответить', fitCallback('chat:reply', payload.chatId))
      .text('💬 Открыть чат', fitCallback('chat:view', payload.chatId));

    for (const userId of owners) {
      await this.bot.api
        .sendMessage(userId, text, {
          parse_mode: 'HTML',
          reply_markup: kb,
          link_preview_options: { is_disabled: true },
        })
        .catch(() => {});
    }
  }

  private async showView(gctx: GrammyContext, view: RenderedView, edit = true): Promise<void> {
    const opts = {
      parse_mode: 'HTML' as const,
      reply_markup: view.keyboard,
      link_preview_options: { is_disabled: true },
    };
    const chatId = gctx.chat?.id;

    if (edit && gctx.callbackQuery?.message) {
      try {
        await gctx.editMessageText(view.text, opts);
        if (chatId) this.floatMessageIds.set(chatId, gctx.callbackQuery.message.message_id);
        return;
      } catch {
        // Fallback to floating edit or fresh reply
      }
    }

    if (edit && chatId && this.floatMessageIds.has(chatId) && this.bot) {
      const floatId = this.floatMessageIds.get(chatId)!;
      try {
        await this.bot.api.editMessageText(chatId, floatId, view.text, opts);
        return;
      } catch {
        this.floatMessageIds.delete(chatId);
      }
    }

    const sent = await gctx.reply(view.text, opts);
    if (chatId) this.floatMessageIds.set(chatId, sent.message_id);
  }

  private async downloadTelegramFile(fileId: string): Promise<Buffer> {
    if (!this.bot) throw new Error('Telegram bot not initialized');
    const file = await this.bot.api.getFile(fileId);
    if (!file.file_path) throw new Error('Telegram file_path отсутствует');
    const tgApi = this.ctx.storage.getConfig().telegram.api;
    const base = tgApi.custom_api_url
      ? normalizeCustomApiUrl(tgApi.custom_api_url)
      : 'https://api.telegram.org';
    const url = `${base}/file/bot${this.bot.token}/${file.file_path}`;

    // Глобальный fetch не принимает HttpsProxyAgent, поэтому при настроенном прокси
    // скачиваем через node:https тем же агентом, что использует Bot API.
    if (this.proxyAgent && url.startsWith('https:')) {
      return await this.downloadViaProxy(url, this.proxyAgent);
    }

    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`Не удалось скачать файл из Telegram: HTTP ${resp.status}`);
    return Buffer.from(await resp.arrayBuffer());
  }

  private downloadViaProxy(url: string, agent: HttpsProxyAgent<string>): Promise<Buffer> {
    return new Promise<Buffer>((resolve, reject) => {
      const req = https.request(url, { method: 'GET', agent }, (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`Не удалось скачать файл из Telegram: HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_TELEGRAM_FILE_BYTES) {
            req.destroy(new Error('Файл из Telegram слишком большой'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      });
      req.setTimeout(30_000, () => req.destroy(new Error('Таймаут скачивания файла из Telegram')));
      req.on('error', reject);
      req.end();
    });
  }

  private wireHandlers(bot: Bot): void {
    bot.catch((err) => {
      this.log.error(`GrammY error: ${err.message}`);
    });

    bot.use(async (gctx, next) => {
      let idx = 0;
      const composers = Array.from(this.extraComposers);
      const runNext = async (): Promise<void> => {
        if (idx < composers.length) {
          const current = composers[idx++];
          await current.middleware()(gctx, runNext);
        } else {
          await next();
        }
      };
      await runNext();
    });

    bot.command('start', async (gctx) => {
      const userId = gctx.from?.id;
      if (!userId) return;
      this.fsm.clear(userId);

      const arg = (gctx.match || '').trim();
      if (arg.startsWith(OWNER_PREFIX)) {
        const code = arg.slice(OWNER_PREFIX.length);
        if (this.ctx.access.claimOwner(userId, code)) {
          await gctx.reply('✅ Вы успешно привязаны как владелец бота!');
          const problem = this.playerok?.setupProblem ?? null;
          await this.showView(
            gctx,
            problem
              ? renderSetupMode(problem)
              : renderMainMenu(
                  Boolean(this.playerok?.isDryRun),
                  null,
                  this.ctx.get('extensions', false)?.listTelegramActions() ?? [],
                  this.ctx.storage.getConfig().playerok.watermark.enabled,
                ),
            false,
          );
          return;
        }
      }

      if (!this.ctx.access.isSigned(userId)) {
        await this.accessController.promptAuth(gctx, userId);
        return;
      }

      const problem = this.playerok?.setupProblem ?? null;
      await this.showView(
        gctx,
        problem
          ? renderSetupMode(problem)
          : renderMainMenu(
              Boolean(this.playerok?.isDryRun),
              null,
              this.ctx.get('extensions', false)?.listTelegramActions() ?? [],
              this.ctx.storage.getConfig().playerok.watermark.enabled,
            ),
        false,
      );
    });

    bot.command('status', async (gctx) => {
      const userId = gctx.from?.id;
      if (!userId || !this.ctx.access.isSigned(userId)) return;
      const acc = this.playerok?.account;
      const plugins = this.ctx.plugins.list();
      const activePlugins = plugins.filter((p) => p.enabled).length;
      const rqStats = this.ctx.get('retryQueue', false)?.getStats();
      const text = [
        '<b>📊 Статус PlayerOK Harness</b>',
        '',
        `Аккаунт: <b>${escapeHtml(acc?.username ?? 'не подключен')}</b>`,
        `Режим: <b>${this.playerok?.setupProblem ? 'SETUP MODE' : this.playerok?.isDryRun ? 'DRY-RUN' : 'LIVE'}</b>`,
        `Плагинов активно: <b>${activePlugins}/${plugins.length}</b>`,
        ...(rqStats ? [`Очередь повторов: <b>${rqStats.pending}</b> pending / <b>${rqStats.dead}</b> DLQ`] : []),
        `Uptime: <b>${Math.floor(process.uptime())}с</b>`,
      ].join('\n');
      await gctx.reply(text, { parse_mode: 'HTML' });
    });

    bot.command('wizard', async (gctx) => {
      const userId = gctx.from?.id;
      if (!userId || !this.ctx.access.isSigned(userId)) return;
      this.fsm.clear(userId);
      await this.setupWizard.open(gctx);
    });

    bot.command('restart', async (gctx) => {
      const userId = gctx.from?.id;
      if (!userId || !this.ctx.access.isSigned(userId)) return;
      const sent = await gctx.reply('🔄️ <b>Перезагружаю бота</b>, подождите...', { parse_mode: 'HTML' });
      this.bootReport?.setMarker('restart', sent.chat.id, sent.message_id);
      await this.ctx.parallel('bot/shutdown');
    });

    bot.callbackQuery(/^access:/, async (gctx) => {
      await this.accessController.handleAccessCallback(bot, gctx);
    });

    bot.on('callback_query:data', async (gctx) => {
      const userId = gctx.from?.id;
      const data = gctx.callbackQuery.data;
      if (data === 'noop') {
        await gctx.answerCallbackQuery();
        return;
      }
      if (!userId || !this.ctx.access.isSigned(userId)) {
        await gctx.answerCallbackQuery({ text: 'Требуется авторизация (/start)', show_alert: true });
        return;
      }

      try {
        await this.handleCallback(gctx, userId, data);
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'неизвестная ошибка';
        this.log.warn(`Ошибка обработки кнопки ${data}: ${errMsg}`);
        const answered = await gctx
          .answerCallbackQuery({
            text: `Ошибка: ${errMsg.slice(0, 120)}`,
            show_alert: true,
          })
          .then(() => true)
          .catch(() => false);
        if (!answered) {
          await gctx.reply(`⚠️ Ошибка: ${escapeHtml(errMsg.slice(0, 300))}`, { parse_mode: 'HTML' }).catch(() => {});
        }
      }
    });

    // Photo handler (send image directly to PlayerOK chat when replying)
    bot.on('message:photo', async (gctx) => {
      const userId = gctx.from?.id;
      if (!userId || !this.ctx.access.isSigned(userId)) return;
      const pending = this.fsm.get(userId);
      if (pending?.kind !== 'reply_chat') return;

      this.fsm.clear(userId);
      const largest = gctx.message.photo[gctx.message.photo.length - 1];
      try {
        const buffer = await this.downloadTelegramFile(largest.file_id);
        const sent = await this.playerok.sendMessage(pending.chatId, gctx.message.caption || null, {
          images: [{ filename: 'photo.jpg', data: buffer, contentType: 'image/jpeg' }],
        });
        if (pending.promptChatId !== undefined && pending.promptMessageId !== undefined) {
          await this.bot?.api.deleteMessage(pending.promptChatId, pending.promptMessageId).catch(() => {});
        }
        await gctx.reply(sent ? '✅ Изображение отправлено в чат PlayerOK.' : '❌ Не удалось отправить изображение.');
      } catch (err) {
        if (pending.promptChatId !== undefined && pending.promptMessageId !== undefined) {
          await this.bot?.api.deleteMessage(pending.promptChatId, pending.promptMessageId).catch(() => {});
        }
        await gctx.reply(`❌ Ошибка отправки фото: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    // Document handler (.txt for piece goods / data replacement, .mjs/.js for plugins)
    bot.on('message:document', async (gctx) => {
      const userId = gctx.from?.id;
      if (!userId || !this.ctx.access.isSigned(userId)) return;
      const pending = this.fsm.get(userId);
      if (!pending) return;

      const doc = gctx.message.document;
      const fileName = doc.file_name || 'file';

      if (pending.kind === 'upload_plugin') {
        this.fsm.clear(userId);
        try {
          const buf = await this.downloadTelegramFile(doc.file_id);
          await gctx.reply('⏳ Проверяю плагин в изолированном процессе...');
          const res = await this.ctx.plugins.installPluginFile(fileName, buf);
          if (res.check.status === 'ok') {
            await gctx.reply(`✅ Плагин <b>${escapeHtml(res.record?.meta.name ?? res.id)}</b> установлен и активирован!`, {
              parse_mode: 'HTML',
            });
          } else {
            await gctx.reply(
              `❌ Плагин <code>${escapeHtml(res.id)}</code> не прошёл проверку (${res.check.status}) и был откачен:\n<pre>${escapeHtml((res.check.trace || '').slice(0, 1500))}</pre>`,
              { parse_mode: 'HTML' },
            );
          }
          await this.showView(gctx, renderModulesList(this.ctx.plugins.list()), false);
        } catch (err) {
          await gctx.reply(`❌ Ошибка установки плагина: ${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }

      if (pending.kind === 'delivery_add_goods' || pending.kind === 'dr_add_lines') {
        if (!fileName.toLowerCase().endsWith('.txt')) {
          await gctx.reply('❌ Отправьте текст или .txt файл');
          return;
        }
        try {
          const buf = await this.downloadTelegramFile(doc.file_id);
          await this.fsmHandler.handleInput(gctx, userId, pending, buf.toString('utf8'));
        } catch (err) {
          await gctx.reply(`❌ Не удалось прочитать файл: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });

    // Text input handler (FSM & legacy password)
    bot.on('message:text', async (gctx) => {
      const userId = gctx.from?.id;
      if (!userId) return;
      const pending = this.fsm.get(userId);
      if (!pending) return;

      const text = gctx.message.text.trim();
      if (text === '/cancel') {
        this.fsm.clear(userId);
        if (
          pending.kind === 'reply_chat' &&
          pending.promptChatId !== undefined &&
          pending.promptMessageId !== undefined
        ) {
          await this.bot?.api.deleteMessage(pending.promptChatId, pending.promptMessageId).catch(() => {});
        }
        await gctx.reply('Отменено.');
        return;
      }

      if (pending.kind === 'auth_password') {
        await this.accessController.handlePasswordAttempt(gctx, userId, text);
        return;
      }

      if (!this.ctx.access.isSigned(userId)) return;
      await this.fsmHandler.handleInput(gctx, userId, pending, text);
    });
  }

  /**
   * Reads the optional web panel through the non-strict accessor and swallows every failure:
   * an absent, disabled or broken dashboard is a normal deployment, not an exception.
   */
  private dashboardService(): WebDashboardLike | null {
    try {
      return (this.ctx.get('webDashboard', false) as WebDashboardLike | undefined) ?? null;
    } catch (err) {
      this.log.warn(
        `Веб-панель недоступна: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /** Mints a one-time dashboard URL, or explains why there is none. Never throws. */
  private mintDashboardLink(): DashboardLink {
    const dashboard = this.dashboardService();
    if (!dashboard) {
      return {
        url: null,
        reason: 'Веб-панель не подключена: включите плагин @pkh/plugin-web в конфиге бота.',
      };
    }
    if (dashboard.enabled === false) {
      return { url: null, reason: 'Веб-панель отключена в конфиге (web.enabled: false).' };
    }

    const base = dashboard.url ?? null;
    if (!base) {
      return { url: null, reason: 'Веб-панель ещё не заняла порт — смотрите логи запуска.' };
    }

    try {
      const token = dashboard.mintAccessToken ? dashboard.mintAccessToken() : null;
      if (!token) {
        return { url: null, reason: 'Веб-панель не выдала одноразовый токен — проверьте её логи.' };
      }
      return { url: `${base}/?token=${encodeURIComponent(token)}`, reason: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.warn(`Не удалось выдать ссылку на веб-панель: ${message}`);
      return { url: null, reason: `Веб-панель не выдала ссылку: ${message}` };
    }
  }

  private handleSystemCallback(
    gctx: GrammyContext,
    action: string | undefined,
    arg: string | undefined,
  ): Promise<void> {
    return this.systemPanel.handleCallback(gctx, action, arg);
  }

  /**
   * Resolves one dynamic callback segment. Keyboards emit a readable literal while the value
   * fits the byte budget and only fall back to a stored token for long values, so this accepts
   * both forms. A token the registry no longer knows (restart, evicted entry) answers with the
   * deterministic "stale button" message instead of throwing or silently doing nothing.
   */
  private async resolveCallbackValue(
    gctx: GrammyContext,
    prefix: string,
    key: string | undefined,
  ): Promise<string | null> {
    if (key === undefined || key === '') {
      await gctx.answerCallbackQuery({ text: STALE_CALLBACK_TEXT, show_alert: true }).catch(() => {});
      return null;
    }
    const value = readCallbackValue(prefix, key);
    if (value !== null) return value;
    this.log.warn(`Кнопка устарела: ${prefix}:${key}`);
    await gctx.answerCallbackQuery({ text: STALE_CALLBACK_TEXT, show_alert: true }).catch(() => {});
    return null;
  }

  /**
   * Rebuilds a two-field callback value emitted by keyboards.ts ('<id>:<number>').
   * Short values arrive as two separate segments, long ones as one stored token.
   */
  private async resolveCallbackPair(
    gctx: GrammyContext,
    prefix: string,
    first: string | undefined,
    second: string | undefined,
  ): Promise<string | null> {
    if (first !== undefined && second !== undefined) return first + ':' + second;
    return this.resolveCallbackValue(gctx, prefix, first);
  }

  private async handleCallback(gctx: GrammyContext, userId: number, data: string): Promise<void> {
    if (!isKnownCallbackSection(data)) {
      this.log.warn(`Неизвестный callback_data: ${data.slice(0, CALLBACK_DATA_MAX_BYTES)}`);
      await gctx.answerCallbackQuery({ text: STALE_CALLBACK_TEXT, show_alert: true }).catch(() => {});
      return;
    }
    const parts = data.split(':');
    const [section, arg1, arg2, arg3] = parts;
    const storage = this.ctx.storage;

    if (section === 'menu') {
      await gctx.answerCallbackQuery();
      switch (arg1) {
        case 'main':
          return this.showView(
            gctx,
            renderMainMenu(
              Boolean(this.playerok?.isDryRun),
              this.playerok?.setupProblem ?? null,
              this.ctx.get('extensions', false)?.listTelegramActions() ?? [],
              storage.getConfig().playerok.watermark.enabled,
            ),
          );
        case 'setup':
          return this.showView(
            gctx,
            this.playerok?.setupProblem
              ? renderSetupMode(this.playerok.setupProblem)
              : renderMainMenu(
                  Boolean(this.playerok?.isDryRun),
                  null,
                  this.ctx.get('extensions', false)?.listTelegramActions() ?? [],
                  this.ctx.storage.getConfig().playerok.watermark.enabled,
                ),
          );
        case 'notifications':
          return this.showView(gctx, renderNotificationsSettings(storage.getConfig()));
        case 'restore':
          return this.showView(gctx, renderRestoreSettings(storage.getConfig()));
        case 'complete':
          return this.showView(gctx, renderCompleteSettings(storage.getConfig()));
        case 'bump':
          return this.showView(
            gctx,
            renderBumpSettings(storage.getConfig(), Array.from(this.autoBump?.itemPositions.values() ?? [])),
          );
        case 'bump_positions':
          return this.showView(
            gctx,
            renderBumpPositions(Array.from(this.autoBump?.itemPositions.values() ?? [])),
          );
        case 'withdrawal':
          return this.showView(gctx, renderWithdrawalSettings(storage.getConfig()));
        case 'other':
          return this.showView(gctx, renderOtherSettings(storage.getConfig()));
        case 'conn':
          return this.showView(gctx, renderConnectionSettings(storage.getConfig(), Boolean(this.playerok?.isDryRun)));
        case 'messages':
          return this.showView(gctx, renderMessagesList(storage.getMessages()));
        case 'commands':
          return this.showView(gctx, renderCommandsList(storage.getCustomCommands()));
        case 'fast_replies':
          return this.showView(gctx, renderFastRepliesList(storage.getFastReplies()));
        case 'profile':
          return this.showView(gctx, renderProfile(this.playerok?.account ?? null));
        case 'modules':
          return this.showView(gctx, renderModulesList(this.ctx.plugins.list()));
        case 'logs':
          return this.showView(gctx, renderLogs(this.logSink?.getRecentLines(40) ?? []));
        case 'retry_queue':
          return this.showView(gctx, renderRetryQueue(this.ctx.get('retryQueue', false)?.list() ?? []));
        case 'signed_users':
          return this.showView(gctx, renderSignedUsers(this.ctx.access.getSignedUsers()));
        case 'configs':
          return this.showView(gctx, renderConfigsMenu(storage.baseDir));
        case 'updates':
          return this.showView(
            gctx,
            renderUpdatesMenu(
              storage.getConfig(),
              this.updater?.latestRelease ?? null,
              Boolean(this.updater?.hasNewerRelease()),
            ),
          );
        default:
          this.log.warn(`Неизвестный раздел меню: ${arg1 ?? '—'}`);
          await gctx.answerCallbackQuery({ text: STALE_CALLBACK_TEXT, show_alert: true }).catch(() => {});
          return;
      }
    }

    if (section === 'web') {
      // The ack goes first: the reply below carries the one-time URL and must still be sent
      // when Telegram rejects the (possibly already answered) callback query.
      await gctx.answerCallbackQuery().catch(() => {});
      const link = this.mintDashboardLink();
      const text = link.url
        ? [
            '🌐 <b>Доступ к веб-панели</b>',
            '',
            `<a href="${escapeHtml(link.url)}">${escapeHtml(link.url)}</a>`,
            '',
            '<i>Ссылка одноразовая и действует 10 минут — открывайте её сразу.</i>',
          ].join('\n')
        : `⚠️ ${escapeHtml(link.reason ?? 'Веб-панель недоступна')}`;
      try {
        await gctx.reply(text, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
        });
      } catch (err) {
        this.log.warn(
          `Не удалось отправить ссылку на дашборд: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return;
    }

    if (section === 'sys') {
      return this.handleSystemCallback(gctx, arg1, arg2);
    }

    if (section === 'rq') {
      const rq = this.ctx.get('retryQueue', false);
      if (!rq) {
        await gctx.answerCallbackQuery({ text: 'Сервис очереди повторов не загружен', show_alert: true });
        return;
      }
      if (arg1 === 'run') {
        const res = await rq.processDue();
        // Answering after the queue was mutated must not abort the re-render when Telegram
        // rejects the (possibly already answered) callback query.
        await gctx
          .answerCallbackQuery({
            text: `Выполнено: ${res.succeeded}, отложено: ${res.rescheduled}, DLQ: ${res.deadLettered}`,
            show_alert: true,
          })
          .catch(() => {});
        return this.showView(gctx, renderRetryQueue(rq.list()));
      }
      if (arg1 === 'retry_dead') {
        const moved = await rq.retryAllDead();
        const res = moved > 0 ? await rq.processDue() : { succeeded: 0, rescheduled: 0, deadLettered: 0 };
        await gctx
          .answerCallbackQuery({
            text:
              moved > 0
                ? `Возвращено из DLQ: ${moved} (выполнено: ${res.succeeded})`
                : 'Dead-Letter Queue пуста',
            show_alert: true,
          })
          .catch(() => {});
        return this.showView(gctx, renderRetryQueue(rq.list()));
      }
      if (arg1 === 'clear_dead') {
        const cleared = await rq.clearDead();
        await gctx.answerCallbackQuery({ text: `Удалено из DLQ: ${cleared}` }).catch(() => {});
        return this.showView(gctx, renderRetryQueue(rq.list()));
      }
      if (arg1 === 'retry') {
        const taskId = await this.resolveCallbackValue(gctx, 'rq:retry', arg2);
        if (!taskId) return;
        const ok = await rq.retryDeadTask(taskId);
        if (ok) {
          const res = await rq.processDue();
          await gctx
            .answerCallbackQuery({
              text: res.succeeded > 0 ? `Задача #${taskId} выполнена` : `Задача #${taskId} возвращена в очередь`,
              show_alert: true,
            })
            .catch(() => {});
        } else {
          const existing = rq.list().find((task) => task.id === taskId);
          const text = existing
            ? `Задача #${taskId} уже выполняется или не в Dead-Letter (${existing.status})`
            : 'Задача не найдена';
          await gctx.answerCallbackQuery({ text, show_alert: true }).catch(() => {});
        }
        return this.showView(gctx, renderRetryQueue(rq.list()));
      }
      if (arg1 === 'del') {
        const taskId = await this.resolveCallbackValue(gctx, 'rq:del', arg2);
        if (!taskId) return;
        // A leased task is running right now: deleting the row would silently drop the
        // bookkeeping of a side effect that is already in flight.
        const running = rq.list().some((task) => task.id === taskId && task.status === 'processing');
        if (running) {
          await gctx
            .answerCallbackQuery({
              text: `Задача #${taskId} выполняется прямо сейчас — удалить нельзя, дождитесь завершения`,
              show_alert: true,
            })
            .catch(() => {});
          return this.showView(gctx, renderRetryQueue(rq.list()));
        }
        const removed = await rq.removeTask(taskId);
        await gctx
          .answerCallbackQuery({ text: removed ? `Задача #${taskId} удалена` : 'Задача не найдена' })
          .catch(() => {});
        return this.showView(gctx, renderRetryQueue(rq.list()));
      }
      return;
    }

    if (section === 'chats' && arg1 === 'page') {
      const page = Number(arg2) || 0;
      const list = this.playerok?.account ? (await this.playerok.getChats(24)).items : [];
      await gctx.answerCallbackQuery().catch(() => {});
      return this.showView(gctx, renderChatsList(list, this.playerok?.account?.id, page));
    }

    if (section === 'deals') {
      const filter = arg1 || 'ALL';
      const page = Number(arg2) || 0;
      if (filter === 'search') {
        this.fsm.set(userId, { kind: 'deals_search' });
        await gctx.answerCallbackQuery().catch(() => {});
        await gctx.reply('🔍 Введите никнейм покупателя (или часть ника) для поиска сделок (или /cancel):');
        return;
      }
      if (filter === 'SEARCH') {
        const searchQuery = this.fsm.getDealsQuery(userId);
        if (!searchQuery) {
          this.fsm.set(userId, { kind: 'deals_search' });
          await gctx.answerCallbackQuery().catch(() => {});
          await gctx.reply('🔍 Введите никнейм покупателя (или часть ника) для поиска сделок (или /cancel):');
          return;
        }
        const qLower = searchQuery.toLowerCase();
        const allDeals = [];
        if (this.playerok?.account) {
          let cursor: string | null | undefined = null;
          for (let i = 0; i < 4; i++) {
            const batch = await this.playerok.getDeals({ count: 24, afterCursor: cursor });
            allDeals.push(...batch.items);
            if (!batch.pageInfo.hasNextPage || !batch.pageInfo.endCursor) break;
            cursor = batch.pageInfo.endCursor;
          }
        }
        const matched = allDeals.filter((d) => (d.user?.username ?? '').toLowerCase().includes(qLower));
        await gctx.answerCallbackQuery().catch(() => {});
        return this.showView(gctx, renderDealsList(matched, 'SEARCH', page, searchQuery));
      }
      this.fsm.setDealsQuery(userId, '');
      const statuses = filter === 'ALL' ? undefined : [filter as ItemDealStatuses];
      const list = [];
      if (this.playerok?.account) {
        let cursor: string | null | undefined = null;
        for (let i = 0; i < 2; i++) {
          const batch = await this.playerok.getDeals({ statuses, count: 24, afterCursor: cursor });
          list.push(...batch.items);
          if (!batch.pageInfo.hasNextPage || !batch.pageInfo.endCursor) break;
          cursor = batch.pageInfo.endCursor;
        }
      }
      await gctx.answerCallbackQuery().catch(() => {});
      return this.showView(gctx, renderDealsList(list, filter, page));
    }

    if (section === 'items') {
      const filter = (arg1 || ItemStatuses.APPROVED) as ItemStatuses;
      const page = Number(arg2) || 0;
      const list = this.playerok?.account
        ? await this.playerok.getMyItems({ statuses: [filter], count: 48 })
        : [];
      await gctx.answerCallbackQuery().catch(() => {});
      return this.showView(gctx, renderItemsList(list, filter, page));
    }

    if (section === 'txs' && arg1 === 'page') {
      const page = Number(arg2) || 0;
      const list = this.playerok?.account ? (await this.playerok.getTransactions(24)).items : [];
      await gctx.answerCallbackQuery().catch(() => {});
      return this.showView(gctx, renderTransactionsList(list, page));
    }

    if (section === 'reviews') {
      const rating = Number(arg1) || 0;
      const page = Number(arg2) || 0;
      let list: Awaited<ReturnType<Context['playerok']['getReviews']>>['items'] = [];
      if (this.playerok?.account) {
        try {
          list = (await this.playerok.getReviews({ count: 24, rating: rating || null })).items;
        } catch (err) {
          this.log.warn(
            `Не удалось загрузить отзывы через testimonials (${err instanceof Error ? err.message : String(err)}), пробую через сделки`,
          );
          const deals = await this.playerok.getDeals({ count: 24 });
          list = deals.items
            .map((d) => d.review)
            .filter((r): r is NonNullable<typeof r> => r !== null && r !== undefined)
            .filter((r) => !rating || r.rating === rating);
        }
      }
      await gctx.answerCallbackQuery().catch(() => {});
      return this.showView(gctx, renderReviewsList(list, rating, page));
    }

    if (section === 'stats') {
      await gctx.answerCallbackQuery();
      const period = (['day', 'week', 'month', 'all'].includes(arg1) ? arg1 : 'day') as StatsPeriod;
      // Structural type instead of importing @pkh/plugin-analytics: the panel works
      // without the package and must not gain a runtime dependency on it.
      const analytics = this.ctx.get('analytics', false) as
        | {
            getTopItems(
              limit: number,
              period: StatsPeriod,
            ): Array<{ name: string; qty: number; revenue: number }>;
          }
        | undefined;
      const topItems = analytics?.getTopItems(5, period) ?? [];
      return this.showView(gctx, renderStats(storage.getCachedOrders(), period, topItems));
    }

    if (section === 'wiz') {
      const handled = await this.setupWizard.handle(gctx, userId, arg1, arg2);
      if (handled) return;
    }

    if (
      await this.settingsRouter.handle(gctx, userId, section, parts)
    ) {
      return;
    }

    if (section === 'chat') {
      if (arg1 === 'view' || arg1 === 'history') {
        const chatId = await this.resolveCallbackValue(gctx, `chat:${arg1}`, arg2);
        if (!chatId) return;
        await gctx.answerCallbackQuery().catch(() => {});
        const chat = await this.playerok.getChat(chatId, false);
        const msgs = await this.playerok.getChatMessages(chatId, 20);
        const acc = this.playerok.account;
        const isReadOnly =
          chat.type === ChatTypes.NOTIFICATIONS ||
          (Boolean(acc?.systemChatId) && chat.id === acc?.systemChatId);
        return this.showView(
          gctx,
          renderChatDetail(chat, msgs, storage.getFastReplies(), acc?.id, { isReadOnly }),
        );
      }
      if (arg1 === 'cancel_reply') {
        const prev = this.fsm.get(userId);
        if (prev?.kind === 'reply_chat') {
          this.fsm.clear(userId);
        }
        await gctx.answerCallbackQuery({ text: 'Отправка отменена' }).catch(() => {});
        await gctx.deleteMessage().catch(async () => {
          await gctx.editMessageText('❌ Отправка отменена.').catch(() => {});
        });
        return;
      }
      if (arg1 === 'read') {
        const chatId = await this.resolveCallbackValue(gctx, 'chat:read', arg2);
        if (!chatId) return;
        const keepUnread = Boolean(storage.getConfig().playerok.keep_unread);
        if (!keepUnread) {
          await this.playerok.markChatAsRead(chatId);
        }
        await this.ctx.parallel('chat/read', chatId);
        await gctx
          .answerCallbackQuery({
            text: keepUnread
              ? 'Отмечено прочитанным в панели (на PlayerOK оставлено непрочитанным)'
              : 'Чат отмечен прочитанным',
          })
          .catch(() => {});
        return;
      }
      if (arg1 === 'reply') {
        const chatId = await this.resolveCallbackValue(gctx, 'chat:reply', arg2);
        if (!chatId) return;
        // The FSM state is set: a failed ack must not swallow the prompt that explains it.
        await gctx.answerCallbackQuery().catch(() => {});
        const kb = new InlineKeyboard().text('❌ Отмена', 'chat:cancel_reply');
        const promptMsg = await gctx.reply('✏️ Отправьте текст или фото для отправки в чат:', {
          reply_markup: kb,
        });
        this.fsm.set(userId, {
          kind: 'reply_chat',
          chatId,
          ...(promptMsg?.chat?.id !== undefined ? { promptChatId: promptMsg.chat.id } : {}),
          ...(promptMsg?.message_id !== undefined ? { promptMessageId: promptMsg.message_id } : {}),
        });
        return;
      }
      if (arg1 === 'fr') {
        const stored = await this.resolveCallbackPair(gctx, 'chat:fr', arg2, arg3);
        if (!stored) return;
        const sep = stored.lastIndexOf(':');
        const chatId = sep === -1 ? '' : stored.slice(0, sep);
        const index = sep === -1 ? -1 : Number(stored.slice(sep + 1));
        if (!chatId || !Number.isInteger(index) || index < 0) {
          await gctx.answerCallbackQuery({ text: STALE_CALLBACK_TEXT, show_alert: true }).catch(() => {});
          return;
        }
        const reply = storage.getFastReplies()[index];
        if (reply) {
          // The message reached PlayerOK already — a failed ack must not abort the handler.
          await this.playerok.sendMessage(chatId, reply.text.join('\n'));
          await gctx.answerCallbackQuery({ text: `Отправлено: ${reply.name}` }).catch(() => {});
        } else {
          await gctx.answerCallbackQuery({ text: 'Быстрый ответ не найден' });
        }
        return;
      }
    }

    if (section === 'deal') {
      if (arg1 === 'view') {
        const dealId = await this.resolveCallbackValue(gctx, 'deal:view', arg2);
        if (!dealId) return;
        await gctx.answerCallbackQuery();
        const deal = await this.playerok.getDeal(dealId);
        return this.showView(gctx, renderDealDetail(deal));
      }
      if (arg1 === 'confirm') {
        const dealId = await this.resolveCallbackValue(gctx, 'deal:confirm', arg2);
        if (!dealId) return;
        const deal = await this.playerok.updateDeal(dealId, ItemDealStatuses.SENT);
        // The status change already happened: a rejected answerCallbackQuery must not
        // abort the re-render and leave the panel showing the stale status.
        await gctx.answerCallbackQuery({ text: 'Сделка отмечена как отправленная' }).catch(() => {});
        return this.showView(gctx, renderDealDetail(deal));
      }
      if (arg1 === 'refund') {
        const dealId = await this.resolveCallbackValue(gctx, 'deal:refund', arg2);
        if (!dealId) return;
        const deal = await this.playerok.updateDeal(dealId, ItemDealStatuses.ROLLED_BACK);
        await gctx.answerCallbackQuery({ text: 'Оформлен возврат по сделке' }).catch(() => {});
        return this.showView(gctx, renderDealDetail(deal));
      }
    }

    if (section === 'item') {
      if (arg1 === 'view') {
        const itemId = await this.resolveCallbackValue(gctx, 'item:view', arg2);
        if (!itemId) return;
        await gctx.answerCallbackQuery();
        const item = await this.playerok.getItem({ id: itemId });
        return this.showView(gctx, renderItemDetail(item));
      }
      if (arg1 === 'bump') {
        const itemId = await this.resolveCallbackValue(gctx, 'item:bump', arg2);
        if (!itemId) return;
        const item = await this.playerok.getItem({ id: itemId });
        const ok = await this.autoBump?.bumpItem(item, 'вручную из Telegram');
        await gctx
          .answerCallbackQuery({ text: ok ? 'Товар поднят!' : 'Товар не подошёл под правила или ошибка' })
          .catch(() => {});
        return;
      }
      if (arg1 === 'restore') {
        const itemId = await this.resolveCallbackValue(gctx, 'item:restore', arg2);
        if (!itemId) return;
        const item = await this.playerok.getItem({ id: itemId });
        const ok = await this.autoRestore?.restoreItem(item);
        await gctx
          .answerCallbackQuery({ text: ok ? 'Товар восстановлен!' : 'Не удалось восстановить' })
          .catch(() => {});
        return;
      }
    }

    if (section === 'action') {
      if (arg1 === 'setup_launch') {
        await gctx.answerCallbackQuery({ text: 'Проверяю подключение к PlayerOK...' });
        const problem = this.onSetupLaunch
          ? await this.onSetupLaunch()
          : await this.playerok.diagnose();
        if (problem) {
          return this.showView(gctx, renderSetupMode(problem));
        }
        return this.showView(
          gctx,
          renderMainMenu(
            Boolean(this.playerok?.isDryRun),
            null,
            this.ctx.get('extensions', false)?.listTelegramActions() ?? [],
            storage.getConfig().playerok.watermark.enabled,
          ),
        );
      }
      if (arg1 === 'refresh_profile') {
        await this.playerok?.refreshAccount();
        await gctx.answerCallbackQuery({ text: 'Профиль обновлён' }).catch(() => {});
        return this.showView(gctx, renderProfile(this.playerok?.account ?? null));
      }
      if (arg1 === 'bump_now') {
        const res = await this.autoBump?.bumpItems();
        await gctx
          .answerCallbackQuery({ text: `Поднято: ${res?.bumped ?? 0}/${res?.total ?? 0}` })
          .catch(() => {});
        return;
      }
      if (arg1 === 'check_positions') {
        const res = await this.autoBump?.checkItemsPositions();
        await gctx
          .answerCallbackQuery({ text: `Проверено: ${res?.total ?? 0}, поднято: ${res?.bumped ?? 0}` })
          .catch(() => {});
        return this.showView(
          gctx,
          renderBumpPositions(Array.from(this.autoBump?.itemPositions.values() ?? [])),
        );
      }
      if (arg1 === 'restore_expired') {
        const count = (await this.autoRestore?.restoreExpiredItems()) ?? 0;
        await gctx.answerCallbackQuery({ text: `Восстановлено истёкших: ${count}` }).catch(() => {});
        return;
      }
      if (arg1 === 'withdraw_now') {
        const res = await this.autoWithdrawal?.requestWithdrawal();
        await gctx
          .answerCallbackQuery({
            text: res?.ok ? `Создана заявка на ${res.amount}₽` : `Ошибка: ${res?.error ?? 'неизвестно'}`,
            show_alert: true,
          })
          .catch(() => {});
        return;
      }
      if (arg1 === 'check_updates') {
        await this.updater?.getReleases(true).catch(() => {});
        await gctx.answerCallbackQuery({ text: 'Релизы проверены' }).catch(() => {});
        return this.showView(
          gctx,
          renderUpdatesMenu(
            storage.getConfig(),
            this.updater?.latestRelease ?? null,
            Boolean(this.updater?.hasNewerRelease()),
          ),
        );
      }
    }

    if (section === 'fsm') {
      await gctx.answerCallbackQuery();
      switch (arg1) {
        case 'edit_watermark':
          this.fsm.set(userId, { kind: 'edit_watermark' });
          await gctx.reply('✏️ Введите новый текст водяного знака (или /cancel):');
          return;
        case 'edit_message':
          this.fsm.set(userId, { kind: 'edit_message', messageKey: arg2 });
          await gctx.reply(`✏️ Введите новый текст шаблона <code>${escapeHtml(arg2)}</code> (или /cancel):`, {
            parse_mode: 'HTML',
          });
          return;
        case 'add_command':
          this.fsm.set(userId, { kind: 'add_command' });
          await gctx.reply('✏️ Отправьте команду в формате:\n<code>!команда\nТекст ответа</code>\n(или /cancel):', {
            parse_mode: 'HTML',
          });
          return;
        case 'add_fast_reply':
          this.fsm.set(userId, { kind: 'add_fast_reply' });
          await gctx.reply('✏️ Отправьте быстрый ответ в формате:\n<code>Название\nТекст сообщения</code>\n(или /cancel):', {
            parse_mode: 'HTML',
          });
          return;
        case 'add_blacklist':
          this.fsm.set(userId, { kind: 'add_blacklist' });
          await gctx.reply('✏️ Введите <code>username причина</code> (причина опциональна, или /cancel):', {
            parse_mode: 'HTML',
          });
          return;
        case 'add_delivery':
          this.fsm.set(userId, { kind: 'add_delivery' });
          await gctx.reply(
            '✏️ Введите правило в формате:\n<code>ссылка на товар или ключевая фраза | текст выдачи</code>\n(или /cancel):',
            { parse_mode: 'HTML' },
          );
          return;
        case 'deliv_goods':
          this.fsm.set(userId, { kind: 'delivery_add_goods', ruleIndex: Number(arg2) });
          await gctx.reply('📦 Отправьте товары (каждый с новой строки) или .txt файл (или /cancel):');
          return;
        case 'deliv_msg':
          this.fsm.set(userId, { kind: 'delivery_edit_message', ruleIndex: Number(arg2) });
          await gctx.reply('✏️ Введите новый текст сообщения авто-выдачи (или /cancel):');
          return;
        case 'add_dr':
          this.fsm.set(userId, { kind: 'add_data_replacement' });
          await gctx.reply(
            '✏️ Введите привязку товара (ссылка PlayerOK, ID или ключевая фраза) для правила замены данных (или /cancel):',
          );
          return;
        case 'dr_lines':
          this.fsm.set(userId, { kind: 'dr_add_lines', ruleIndex: Number(arg2) });
          await gctx.reply('📥 Отправьте строки данных (каждая с новой строки) или .txt файл (или /cancel):');
          return;
        case 'dr_sep':
          this.fsm.set(userId, { kind: 'dr_edit_sep', ruleIndex: Number(arg2) });
          await gctx.reply('✏️ Введите символ-разделитель полей (например <code>:</code> или <code>;</code>):', {
            parse_mode: 'HTML',
          });
          return;
        case 'bind':
          this.fsm.set(userId, {
            kind: 'add_binding',
            store: arg2 as BindingStoreKey,
            bucket: arg3 as BindingBucket,
          });
          await gctx.reply(
            '🔗 Отправьте ссылки PlayerOK / ID товаров (по одной в строке) или ключевые фразы (или /cancel):',
          );
          return;
        case 'bump_num':
          this.fsm.set(userId, {
            kind: 'edit_bump_num',
            field: arg2 as Extract<PendingInput, { kind: 'edit_bump_num' }>['field'],
          });
          await gctx.reply(`🔢 Введите целое число для <code>${escapeHtml(arg2)}</code> (или /cancel):`, {
            parse_mode: 'HTML',
          });
          return;
        case 'bump_time':
          this.fsm.set(userId, {
            kind: 'edit_bump_time',
            field: arg2 as 'time_from' | 'time_to',
          });
          await gctx.reply('🕒 Введите время в формате <code>HH:MM</code> (например 23:00) или /cancel:', {
            parse_mode: 'HTML',
          });
          return;
        case 'withdraw':
          if (arg2 === 'interval') {
            this.fsm.set(userId, { kind: 'edit_withdrawal_interval' });
            await gctx.reply('⏱ Введите интервал авто-вывода в секундах (например 86400) или /cancel:');
          } else if (arg2 === 'usdt') {
            this.fsm.set(userId, { kind: 'edit_withdrawal_usdt' });
            await gctx.reply('🪙 Введите адрес USDT (TRC20) или /cancel:');
          }
          return;
        case 'conn':
          this.fsm.set(userId, {
            kind: 'edit_conn',
            field: arg2 as Extract<PendingInput, { kind: 'edit_conn' }>['field'],
          });
          await gctx.reply(
            `✏️ Введите новое значение для <code>${escapeHtml(arg2)}</code> (или <code>-</code> чтобы очистить, /cancel для отмены):`,
            { parse_mode: 'HTML' },
          );
          return;
        case 'upload_plugin':
          this.fsm.set(userId, { kind: 'upload_plugin' });
          await gctx.reply('🔌 Отправьте файл плагина в формате <code>.mjs</code> или <code>.js</code> (или /cancel):', {
            parse_mode: 'HTML',
          });
          return;
      }
    }

    // Known section, but no branch matched this action: report it instead of leaving the
    // user with a spinner and no feedback.
    this.log.warn(`Необработанный callback_data: ${data.slice(0, CALLBACK_DATA_MAX_BYTES)}`);
    await gctx.answerCallbackQuery({ text: STALE_CALLBACK_TEXT, show_alert: true }).catch(() => {});
  }
}

declare module 'cordis' {
  interface Context {
    telegram: TelegramService;
  }
}

/**
 * Strips secrets out of an exported settings snapshot. `exportSnapshot()` deliberately
 * returns the raw stores, including `config` with the Telegram token and PlayerOK cookies.
 */
export function redactSnapshotSecrets(snapshot: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(snapshot);
  const config = copy.config as
    | {
        telegram?: { api?: { token?: string }; bot?: { password?: string } };
        playerok?: { api?: { cookies?: string } };
        web?: { token?: string };
      }
    | undefined;
  if (config?.telegram?.api) config.telegram.api.token = '';
  if (config?.telegram?.bot) config.telegram.bot.password = '';
  if (config?.playerok?.api) config.playerok.api.cookies = '';
  if (config?.web) config.web.token = '';
  return copy;
}
