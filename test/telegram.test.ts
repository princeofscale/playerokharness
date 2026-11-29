import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AccessService,
  BlacklistService,
  ChatTypes,
  Context,
  DEFAULT_CONFIG,
  ItemDealStatuses,
  ItemStatuses,
  PluginManagerService,
  StorageService,
} from '@pkh/core';
import {
  Composer,
  InputStateStore,
  paginate,
  renderBindingsList,
  renderChatDetail,
  renderConnectionSettings,
  renderDataReplacementDetail,
  renderDealsList,
  renderDeliveryDetail,
  renderItemsList,
  renderMainMenu,
  renderModulesList,
  renderNotificationsSettings,
  renderReviewsList,
  renderSetupMode,
  renderStats,
  renderUpdatesMenu,
  renderWithdrawalCards,
  renderWithdrawalSbpBanks,
  TelegramService,
  toGrammyKeyboard,
} from '@pkh/plugin-telegram';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-test-tg-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('@pkh/plugin-telegram', () => {
  it('renders main menu, setup mode, pagination, filters, bindings, delivery, data_replacement, withdrawal, updates', () => {
    const main = renderMainMenu(true);
    expect(main.text).toContain('PlayerOK Harness');
    expect(main.text).toContain('DRY-RUN');
    expect(main.keyboard.inline_keyboard.length).toBeGreaterThan(10);
    expect(
      main.keyboard.inline_keyboard.flat().map((btn) => ('callback_data' in btn ? btn.callback_data : '')),
    ).toContain('toggle:main:watermark');

    const mainWithPlugin = renderMainMenu(false, null, [
      {
        pluginId: 'items-transfer',
        id: 'export-items',
        label: '📤 Экспорт товаров',
        execute: () => 'ok',
      },
    ]);
    const mainCallbacks = mainWithPlugin.keyboard.inline_keyboard
      .flat()
      .map((btn) => ('callback_data' in btn ? btn.callback_data : ''));
    expect(mainCallbacks).toContain('ext:run:items-transfer:export-items');
    expect(
      mainWithPlugin.keyboard.inline_keyboard.flat().some((btn) => btn.text === '📤 Экспорт товаров'),
    ).toBe(true);

    const setup = renderSetupMode({ code: 'missing_cookies', text: 'Нужны куки', transient: false });
    expect(setup.text).toContain('Режим настройки');
    expect(setup.text).toContain('Нужны куки');

    const paged = paginate([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 1, 8);
    expect(paged.slice).toEqual([9, 10]);
    expect(paged.totalPages).toBe(2);

    const notif = renderNotificationsSettings(DEFAULT_CONFIG);
    expect(notif.text).toContain('Настройки уведомлений');
    expect(notif.text).toContain('1⭐, 2⭐, 3⭐, 4⭐, 5⭐');
    const notifCallbacks = notif.keyboard.inline_keyboard
      .flat()
      .map((btn) => ('callback_data' in btn ? btn.callback_data : ''));
    expect(notifCallbacks).toContain('toggle:notif_rating:1');
    expect(notifCallbacks).toContain('toggle:notif_rating:5');

    const conn = renderConnectionSettings(DEFAULT_CONFIG, false);
    expect(conn.text).toContain('Соединение и API');

    const bindings = renderBindingsList(
      'auto_bump_items',
      'included',
      [{ keyphrases: ['Steam'] }],
      0,
    );
    expect(bindings.text).toContain('Steam');

    const deliv = renderDeliveryDetail(0, { keyphrases: ['Key'], piece: true, goods: ['A1', 'A2'] });
    expect(deliv.text).toContain('Поштучных товаров: <b>2</b>');

    const dr = renderDataReplacementDetail(0, {
      keyphrases: ['Account'],
      enabled: true,
      separator: ':',
      data: ['u1:p1'],
    });
    expect(dr.text).toContain('Строк в запасе: <b>1</b>');

    const cards = renderWithdrawalCards([
      { id: 'c1', cardFirstSix: '220070', cardLastFour: '1234', cardType: 'MIR' },
    ]);
    expect(cards.text).toContain('верифицированную карту');

    const banks = renderWithdrawalSbpBanks([{ id: 'b1', name: 'Сбербанк' }]);
    expect(banks.text).toContain('банк СБП');

    const dealsView = renderDealsList([], ItemDealStatuses.PAID, 0);
    expect(dealsView.text).toContain('[PAID]');
    expect(JSON.stringify(dealsView.keyboard.inline_keyboard)).toContain('deals:search:0');

    const dealsSearchView = renderDealsList([], 'SEARCH', 0, 'BuyerNick');
    expect(dealsSearchView.text).toContain('BuyerNick');
    expect(JSON.stringify(dealsSearchView.keyboard.inline_keyboard)).toContain('deals:ALL:0');

    const itemsView = renderItemsList([], ItemStatuses.SOLD, 0);
    expect(itemsView.text).toContain('[SOLD]');

    const reviewsView = renderReviewsList(
      [
        {
          id: 'r1',
          rating: 5,
          text: 'А'.repeat(500),
          createdAt: new Date().toISOString(),
          status: null,
          creator: { id: 'u1', username: 'Reviewer1', isBlocked: false },
        },
      ],
      5,
      0,
    );
    expect(reviewsView.text).toContain('Отзывы (1)');
    expect(reviewsView.text).toContain('Reviewer1');
    expect(reviewsView.text.length).toBeLessThan(350);

    const updatesView = renderUpdatesMenu(
      DEFAULT_CONFIG,
      { tagName: 'v2.1.0', name: 'v2.1.0', body: 'Changelog', htmlUrl: 'https://github.com/test', publishedAt: '' },
      true,
    );
    expect(updatesView.text).toContain('v2.1.0');

    const stats = renderStats(
      {
        d1: {
          id: 'd1',
          price: 1000,
          status: ItemDealStatuses.CONFIRMED,
          date: new Date().toISOString(),
          item_id: 'i1',
          item_name: 'Item',
        },
      },
      'day',
    );
    expect(stats.text).toContain('1000₽');

    const statsWithTop = renderStats({}, 'week', [
      { name: 'Steam <Key>', qty: 2, revenue: 1500 },
    ]);
    expect(statsWithTop.text).toContain('Топ товаров');
    expect(statsWithTop.text).toContain('Steam &lt;Key&gt;');
    expect(statsWithTop.text).toContain('2 шт');
    // Without analytics the section is omitted entirely.
    expect(renderStats({}, 'week').text).not.toContain('Топ товаров');

    const mods = renderModulesList([
      {
        id: 'demo',
        meta: { id: 'demo', name: 'Demo', version: '1.2.3' },
        enabled: true,
        sourcePath: 'plugins/demo.mjs',
      },
    ]);
    expect(mods.text).toContain('Demo');

    const kb = toGrammyKeyboard([
      [{ text: 'Open', url: 'https://playerok.com' }, { text: 'Reply', callbackData: 'chat:reply:1' }],
    ]);
    expect(kb?.inline_keyboard[0]).toHaveLength(2);

    const chatView = renderChatDetail(
      { id: 'c-mod', type: ChatTypes.SUPPORT, users: [] },
      [
        { id: 'm2', text: 'Second', createdAt: '2026-11-29T10:02:00.000Z', user: { id: 'me', username: 'Seller' } },
        { id: 'm1', text: 'First', createdAt: '2026-11-29T10:01:00.000Z', user: { id: 'mod', username: '🔰 Модер', role: 'MODERATOR' as never } },
      ],
      [],
      'me',
    );
    expect(chatView.text).toContain('Поддержка · 🔰 Модер');
    expect(chatView.text.indexOf('First')).toBeLessThan(chatView.text.indexOf('Second'));

    const notifView = renderChatDetail(
      { id: 'c-notif', type: ChatTypes.NOTIFICATIONS, users: [] },
      [],
      [],
      'me',
      { isReadOnly: true },
    );
    expect(notifView.text).toContain('Уведомления PlayerOK');
    expect(JSON.stringify(notifView.keyboard.inline_keyboard)).not.toContain('chat:reply');
    expect(JSON.stringify(chatView.keyboard.inline_keyboard)).toContain('chat:read:');
  });

  it('forwards notification images via sendPhoto and falls back to sendMessage when needed', async () => {
    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(AccessService);
    await ctx.use(BlacklistService);
    await ctx.use(PluginManagerService);

    ctx.storage.updateConfig((cfg) => {
      cfg.playerok.notifications.chat_id = 555777;
    });

    const sentPhotos: Array<{ chatId: unknown; caption?: string }> = [];
    const sentMessages: Array<{ chatId: unknown; text: string }> = [];

    const mockPlayerok = {
      downloadFile: async () => Buffer.from('fake-png-bytes'),
    };
    ctx.provide('playerok');
    ctx.set('playerok', mockPlayerok as never);

    await ctx.use(TelegramService, { token: '' });
    const fakeBot = {
      api: {
        sendPhoto: async (chatId: unknown, _file: unknown, opts?: { caption?: string }) => {
          sentPhotos.push({ chatId, caption: opts?.caption });
        },
        sendMessage: async (chatId: unknown, text: string) => {
          sentMessages.push({ chatId, text });
        },
      },
    };
    (ctx.telegram as unknown as { bot: unknown }).bot = fakeBot;

    await ctx.telegram.sendNotification({
      eventKey: 'new_user_message',
      title: 'Новое сообщение',
      body: 'Смотри фото',
      images: [{ url: 'https://cdn.playerok.com/shot.png', filename: 'shot.png' }],
    });

    expect(sentPhotos).toHaveLength(1);
    expect(sentPhotos[0]?.chatId).toBe(555777);
    expect(sentPhotos[0]?.caption).toContain('Смотри фото');
    expect(sentMessages).toHaveLength(0);

    // Fallback to sendMessage if caption exceeds Telegram 1024-char limit
    await ctx.telegram.sendNotification({
      eventKey: 'new_user_message',
      title: 'Длинное сообщение',
      body: 'X'.repeat(1100),
      images: [{ url: 'https://cdn.playerok.com/shot.png', filename: 'shot.png' }],
    });
    expect(sentMessages).toHaveLength(1);

    await ctx.fiber.dispose();
  });

  it('manages per-user FSM input state and external composer registration', async () => {
    const fsm = new InputStateStore();
    fsm.set(123, { kind: 'reply_chat', chatId: 'c1' });
    expect(fsm.get(123)).toEqual({ kind: 'reply_chat', chatId: 'c1' });
    fsm.clear(123);
    expect(fsm.get(123)).toBeUndefined();

    const dir = makeTempDir();
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: dir });
    await ctx.use(AccessService);
    await ctx.use(BlacklistService);
    await ctx.use(PluginManagerService);
    await ctx.use(TelegramService, { token: '' });

    const composer = new Composer();
    const dispose = ctx.telegram.addComposer(composer);
    expect(typeof dispose).toBe('function');
    dispose();

    await ctx.fiber.dispose();
  });
});
