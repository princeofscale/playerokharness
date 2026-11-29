/**
 * Плагин экспорта и импорта товаров между аккаунтами PlayerOK в формате JSON-файла.
 *
 * Поместите файл в каталог `plugins/` и включите его в админ-панели или Telegram.
 * Поддерживает:
 * - Telegram-команды `/export_items` и `/import_items [publish]`
 * - Кнопку быстрого экспорта в меню «Плагины → Расширения плагинов»
 * - Виджет статистики на веб-дашборде
 */

export const meta = {
  id: 'items-transfer',
  name: 'Экспорт и импорт товаров',
  version: '1.0.0',
  description: 'Копирование товаров между аккаунтами PlayerOK через JSON-файл',
  authors: 'PlayerOK Harness',
};

const EXPORT_STATUSES = ['APPROVED', 'EXPIRED', 'DRAFT', 'SOLD'];
const STATUS_LABELS_RU = {
  APPROVED: 'активных',
  EXPIRED: 'истёкших',
  DRAFT: 'черновиков',
  SOLD: 'проданных',
};
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

function summarizeBundleStatuses(items) {
  const counts = { APPROVED: 0, EXPIRED: 0, DRAFT: 0, SOLD: 0 };
  for (const item of items) {
    const st = String(item?.status ?? 'DRAFT');
    counts[st] = (counts[st] ?? 0) + 1;
  }
  return counts;
}

function formatExportBreakdown(bundle) {
  const counts = bundle.statusCounts ?? summarizeBundleStatuses(bundle.items ?? []);
  const parts = Object.entries(STATUS_LABELS_RU)
    .filter(([key]) => (counts[key] ?? 0) > 0 || key === 'APPROVED')
    .map(([key, label]) => `${label}: ${counts[key] ?? 0}`);
  return `📤 Экспортировано товаров: ${bundle.count} (аккаунт: ${bundle.sourceAccount.username})\nСостав: ${parts.join(', ')}`;
}

function normalizeDataFields(fields) {
  if (!Array.isArray(fields)) return [];
  return fields
    .filter((f) => f && typeof f.id === 'string' && f.id.trim())
    .map((f) => ({
      id: f.id,
      label: typeof f.label === 'string' ? f.label : undefined,
      type: typeof f.type === 'string' ? f.type : undefined,
      value: typeof f.value === 'string' ? f.value : String(f.value ?? ''),
      hidden: typeof f.hidden === 'boolean' ? f.hidden : undefined,
    }));
}

async function downloadAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments) || rawAttachments.length === 0) return [];
  const uploads = [];
  for (let i = 0; i < rawAttachments.length && i < 10; i += 1) {
    const att = rawAttachments[i];
    if (!att || typeof att.url !== 'string' || !/^https?:\/\//i.test(att.url)) continue;
    try {
      const resp = await fetch(att.url, { signal: AbortSignal.timeout(10_000) });
      if (!resp.ok) continue;
      const arr = await resp.arrayBuffer();
      if (arr.byteLength === 0 || arr.byteLength > MAX_IMAGE_BYTES) continue;
      uploads.push({
        filename: typeof att.filename === 'string' && att.filename.trim() ? att.filename.trim() : `image-${i + 1}.jpg`,
        data: Buffer.from(arr),
        contentType: typeof att.mime === 'string' && att.mime.trim() ? att.mime.trim() : resp.headers.get('content-type') || 'image/jpeg',
      });
    } catch {
      // Skip unreachable attachment image rather than aborting item import
    }
  }
  return uploads;
}

export async function exportAccountItems(playerok, statuses = ['APPROVED', 'EXPIRED', 'DRAFT']) {
  if (!playerok?.account) {
    throw new Error('Аккаунт PlayerOK не подключён');
  }
  const activeStatuses = Array.isArray(statuses) && statuses.length > 0 ? statuses : EXPORT_STATUSES;
  const seenIds = new Set();
  const listItems = [];

  for (const status of activeStatuses) {
    let cursor = null;
    for (let page = 0; page < 20; page += 1) {
      const batch = await playerok.transport.getMyItems({
        statuses: [status],
        count: 24,
        afterCursor: cursor,
      });
      for (const item of batch.items ?? []) {
        if (!item?.id || seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        listItems.push(item);
      }
      if (!batch.pageInfo?.hasNextPage || !batch.pageInfo?.endCursor) break;
      cursor = batch.pageInfo.endCursor;
    }
  }

  const exported = [];
  for (const item of listItems) {
    let full = item;
    try {
      full = await playerok.getItem({ id: item.id });
    } catch {
      // Keep list projection when detail query fails
    }
    exported.push({
      id: full.id,
      name: full.name,
      price: full.price,
      rawPrice: full.rawPrice ?? full.price,
      description: full.description ?? '',
      status: full.status ?? 'DRAFT',
      category: full.category ? { id: full.category.id, name: full.category.name, slug: full.category.slug } : null,
      obtainingType: full.obtainingType ? { id: full.obtainingType.id, name: full.obtainingType.name } : null,
      attributes: full.attributes && typeof full.attributes === 'object' ? full.attributes : {},
      dataFields: normalizeDataFields(full.dataFields),
      attachments: Array.isArray(full.attachments) ? full.attachments : [],
    });
  }

  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    sourceAccount: {
      id: playerok.account.id,
      username: playerok.account.username,
    },
    count: exported.length,
    statusCounts: summarizeBundleStatuses(exported),
    items: exported,
  };
}

export async function importAccountItems(playerok, bundle, options = {}) {
  if (!playerok?.account) {
    throw new Error('Аккаунт PlayerOK не подключён');
  }
  if (!bundle || typeof bundle !== 'object' || bundle.version !== 1 || !Array.isArray(bundle.items)) {
    throw new Error('Некорректный формат файла экспорта (ожидается JSON версии 1 со списком items)');
  }

  const skipDuplicates = options.skipDuplicates !== false;
  const publish = Boolean(options.publish);
  const includeAttachments = options.includeAttachments !== false;

  const existingKeys = new Set();
  if (skipDuplicates) {
    for (const status of ['APPROVED', 'EXPIRED', 'DRAFT']) {
      try {
        let cursor = null;
        for (let page = 0; page < 15; page += 1) {
          const batch = await playerok.transport.getMyItems({ statuses: [status], count: 24, afterCursor: cursor });
          for (const it of batch.items ?? []) {
            const key = `${String(it.name ?? '').trim().toLowerCase()}::${it.category?.id ?? ''}`;
            existingKeys.add(key);
          }
          if (!batch.pageInfo?.hasNextPage || !batch.pageInfo?.endCursor) break;
          cursor = batch.pageInfo.endCursor;
        }
      } catch {
        // Ignore duplicate check failures for an individual status
      }
    }
  }

  let imported = 0;
  let published = 0;
  let skipped = 0;
  let failed = 0;
  const errors = [];

  for (const raw of bundle.items) {
    const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
    const gameCategoryId = raw?.category?.id || raw?.gameCategoryId || '';
    const obtainingTypeId = raw?.obtainingType?.id || raw?.obtainingTypeId || '';
    const price = Number(raw?.rawPrice ?? raw?.price);

    if (!name || !gameCategoryId || !obtainingTypeId || !Number.isFinite(price) || price <= 0) {
      failed += 1;
      errors.push(`${name || 'Без названия'}: отсутствуют обязательные поля (категория, способ выдачи или цена)`);
      continue;
    }

    const dupKey = `${name.toLowerCase()}::${gameCategoryId}`;
    if (skipDuplicates && existingKeys.has(dupKey)) {
      skipped += 1;
      continue;
    }

    try {
      const attachments = includeAttachments ? await downloadAttachments(raw.attachments) : [];
      const created = await playerok.createItem({
        gameCategoryId,
        obtainingTypeId,
        name,
        price,
        description: typeof raw.description === 'string' ? raw.description : '',
        options: raw.attributes && typeof raw.attributes === 'object' ? raw.attributes : {},
        dataFields: normalizeDataFields(raw.dataFields),
        attachments,
      });
      imported += 1;
      existingKeys.add(dupKey);

      if (publish && created?.id) {
        try {
          const priorities = await playerok.getItemPriorityStatuses(created.id, created.rawPrice || created.price);
          const def = priorities.find((p) => p.type === 'DEFAULT') ?? priorities[0];
          if (def?.id) {
            await playerok.publishItem(created.id, def.id);
            published += 1;
          }
        } catch (pubErr) {
          errors.push(`${name}: создан черновик, но не опубликован (${pubErr instanceof Error ? pubErr.message : String(pubErr)})`);
        }
      }
    } catch (err) {
      failed += 1;
      errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    total: bundle.items.length,
    imported,
    published,
    skipped,
    failed,
    errors: errors.slice(0, 20),
  };
}

export default class ItemsTransferPlugin {
  static meta = meta;
  static inject = ['playerok', 'extensions'];

  constructor(ctx) {
    this.ctx = ctx;
    this.log = ctx.logger('plugin.items-transfer');
    this.lastStats = { exported: 0, imported: 0 };
    this.awaitingImport = new Map();
    this.detachComposer = null;
    this.onStart();
  }

  onStart() {
    const ext = this.ctx.get('extensions', false);
    if (ext) {
      ext.registerWebWidget(this.ctx, {
        pluginId: meta.id,
        id: 'transfer-stats',
        title: 'Экспорт / Импорт товаров',
        render: () => ({
          summary: 'Копирование товаров между аккаунтами (/export_items, /import_items или в веб-админке)',
          metrics: {
            Экспортировано: this.lastStats.exported,
            Импортировано: this.lastStats.imported,
          },
        }),
      });

      ext.registerTelegramAction(this.ctx, {
        pluginId: meta.id,
        id: 'export-active',
        label: '📤 Экспорт активных',
        description: 'Выгрузить только активные (APPROVED) товары в JSON-файл',
        execute: async (actionCtx) => {
          const bundle = await exportAccountItems(this.ctx.playerok, ['APPROVED']);
          this.lastStats.exported = bundle.count;
          if (bundle.count === 0) {
            const msg = 'ℹ️ Активных товаров (APPROVED) на аккаунте нет (0). Если нужны истёкшие/черновики — используйте «📦 Экспорт всех».';
            if (actionCtx?.reply) await actionCtx.reply(msg).catch(() => {});
            return 'Активных товаров нет (0)';
          }
          const caption = formatExportBreakdown(bundle);
          const tg = this.ctx.get('telegram', false);
          if (tg?.bot && typeof tg.sendDocument === 'function') {
            const filename = `playerok-active-items-${bundle.sourceAccount.username || 'account'}-${Date.now()}.json`;
            const buf = Buffer.from(JSON.stringify(bundle, null, 2), 'utf8');
            const recipients = actionCtx?.chatId
              ? [actionCtx.chatId]
              : (this.ctx.storage.getConfig().telegram.bot.signed_users ?? []);
            for (const uid of recipients) {
              await tg.sendDocument(uid, buf, filename, caption).catch(() => {});
            }
          }
          return `✅ Активных товаров: ${bundle.count}`;
        },
      });

      ext.registerTelegramAction(this.ctx, {
        pluginId: meta.id,
        id: 'export-items',
        label: '📦 Экспорт всех товаров',
        description: 'Выгрузить активные, истёкшие и черновики в JSON-файл',
        execute: async (actionCtx) => {
          const bundle = await exportAccountItems(this.ctx.playerok);
          this.lastStats.exported = bundle.count;
          const caption = formatExportBreakdown(bundle);
          const tg = this.ctx.get('telegram', false);
          if (tg?.bot && typeof tg.sendDocument === 'function') {
            const filename = `playerok-items-${bundle.sourceAccount.username || 'account'}-${Date.now()}.json`;
            const buf = Buffer.from(JSON.stringify(bundle, null, 2), 'utf8');
            const recipients = actionCtx?.chatId
              ? [actionCtx.chatId]
              : (this.ctx.storage.getConfig().telegram.bot.signed_users ?? []);
            for (const uid of recipients) {
              await tg.sendDocument(uid, buf, filename, caption).catch(() => {});
            }
          }
          return `✅ Всего: ${bundle.count} (активных: ${bundle.statusCounts?.APPROVED ?? 0}, истёкших: ${bundle.statusCounts?.EXPIRED ?? 0})`;
        },
      });

      ext.registerTelegramAction(this.ctx, {
        pluginId: meta.id,
        id: 'import-items',
        label: '📥 Импорт товаров',
        description: 'Загрузить товары из JSON-файла в текущий аккаунт',
        execute: async (actionCtx) => {
          if (actionCtx?.userId) {
            this.awaitingImport.set(actionCtx.userId, { publish: false });
          }
          const prompt =
            '📥 Отправьте JSON-файл с товарами в этот чат для импорта (или /cancel). Для автопубликации используйте /import_items publish.';
          if (actionCtx?.reply) {
            await actionCtx.reply(prompt).catch(() => {});
          }
          return '📥 Ожидаю JSON-файл в чате';
        },
      });

      if (typeof ext.registerWebNavItem === 'function') {
        ext.registerWebNavItem(this.ctx, {
          pluginId: meta.id,
          id: 'transfer-panel',
          label: 'Импорт / Экспорт',
          href: '/admin?tab=plugins#items-transfer-card',
          icon: 'transfer',
          order: 10,
        });

        ext.registerWebNavItem(this.ctx, {
          pluginId: meta.id,
          id: 'guide',
          label: 'Копирование товаров',
          icon: 'box',
          order: 20,
          renderPage: () => ({
            title: 'Копирование и перенос товаров',
            subtitle: 'Плагин items-transfer · перенос каталога между аккаунтами через JSON-файл',
            summary: `Текущий аккаунт: ${this.ctx.playerok?.account?.username ?? 'не подключён'}. Плагин активен и синхронизирован с Telegram и веб-админкой.`,
            metrics: [
              { label: 'Экспортировано за сессию', value: this.lastStats.exported },
              { label: 'Импортировано за сессию', value: this.lastStats.imported },
              { label: 'Статус плагина', value: 'Активен' },
            ],
            paragraphs: [
              '1. На исходном аккаунте нажмите «Импорт / Экспорт» слева или кнопку «📤 Экспорт товаров» в Telegram (/export_items), чтобы сохранить JSON-файл.',
              '2. Подключите целевой аккаунт и загрузите сохранённый JSON-файл через форму импорта или команду /import_items (можно с автопубликацией и копированием картинок).',
            ],
            actions: [
              { label: 'Открыть Импорт / Экспорт в админке', href: '/admin?tab=plugins#items-transfer-card' },
              { label: 'Перейти к сделкам', href: '/deals' },
            ],
          }),
        });
      }
    }

    void this.attachTelegramComposer();
    this.ctx.on('telegram/reconfigure', () => {
      void this.attachTelegramComposer();
    });
    this.ctx.effect(() => () => {
      if (this.detachComposer) {
        this.detachComposer();
        this.detachComposer = null;
      }
    });
  }

  async attachTelegramComposer() {
    if (this.detachComposer) {
      this.detachComposer();
      this.detachComposer = null;
    }
    const tg = this.ctx.get('telegram', false);
    if (!tg?.addComposer || !tg?.createComposer) return;

    const composer = tg.createComposer();

    const isAuthorized = (userId) => {
      if (!userId) return false;
      const signed = this.ctx.storage.getConfig().telegram.bot.signed_users;
      return Array.isArray(signed) && signed.includes(userId);
    };

    composer.command('export_items', async (gctx) => {
      if (!isAuthorized(gctx.from?.id)) return;
      const arg = String(gctx.match ?? '').trim().toLowerCase();
      const onlyActive = arg === 'active' || arg === 'approved';
      await gctx.reply(
        onlyActive
          ? '⏳ Собираю активные товары аккаунта для экспорта...'
          : '⏳ Собираю товары аккаунта для экспорта (активные, истёкшие, черновики)...',
      );
      try {
        const bundle = await exportAccountItems(
          this.ctx.playerok,
          onlyActive ? ['APPROVED'] : ['APPROVED', 'EXPIRED', 'DRAFT'],
        );
        this.lastStats.exported = bundle.count;
        if (onlyActive && bundle.count === 0) {
          await gctx.reply('ℹ️ Активных товаров (APPROVED) нет (0). Для выгрузки истёкших и черновиков используйте /export_items.');
          return;
        }
        const filename = `playerok-items-${bundle.sourceAccount.username || 'account'}-${Date.now()}.json`;
        const buf = Buffer.from(JSON.stringify(bundle, null, 2), 'utf8');
        if (typeof tg.sendDocument === 'function') {
          await tg.sendDocument(gctx.chat.id, buf, filename, formatExportBreakdown(bundle));
        }
      } catch (err) {
        await gctx.reply(`❌ Ошибка экспорта: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    composer.command('import_items', async (gctx) => {
      const userId = gctx.from?.id;
      if (!isAuthorized(userId)) return;
      const publish = String(gctx.match ?? '').toLowerCase().includes('publish');
      this.awaitingImport.set(userId, { publish });
      await gctx.reply(
        publish
          ? '📥 Отправьте JSON-файл с товарами для импорта и автоматической публикации (или /cancel).'
          : '📥 Отправьте JSON-файл с товарами для импорта как черновики (или /cancel). Для публикации добавьте /import_items publish.',
      );
    });

    composer.command('cancel', async (gctx, next) => {
      const userId = gctx.from?.id;
      if (userId && this.awaitingImport.has(userId)) {
        this.awaitingImport.delete(userId);
        await gctx.reply('Импорт товаров отменён.');
        return;
      }
      return next();
    });

    composer.on('message:document', async (gctx, next) => {
      const userId = gctx.from?.id;
      if (!userId || !this.awaitingImport.has(userId) || !isAuthorized(userId)) {
        return next();
      }
      const opts = this.awaitingImport.get(userId);
      this.awaitingImport.delete(userId);

      const doc = gctx.message.document;
      if (!String(doc.file_name ?? '').toLowerCase().endsWith('.json')) {
        await gctx.reply('❌ Ожидается файл формата .json, полученный через экспорт.');
        return;
      }

      try {
        await gctx.reply('⏳ Загружаю файл и импортирую товары...');
        const file = await tg.bot.api.getFile(doc.file_id);
        if (!file.file_path) throw new Error('Не удалось получить путь файла от Telegram');
        const cfg = this.ctx.storage.getConfig();
        const base = cfg.telegram.api.custom_api_url
          ? cfg.telegram.api.custom_api_url.replace(/\/+$/, '')
          : 'https://api.telegram.org';
        const resp = await fetch(`${base}/file/bot${tg.bot.token}/${file.file_path}`);
        if (!resp.ok) throw new Error(`HTTP ${resp.status} при скачивании файла`);
        const bundle = JSON.parse(await resp.text());
        const res = await importAccountItems(this.ctx.playerok, bundle, {
          publish: Boolean(opts?.publish),
          skipDuplicates: true,
        });
        this.lastStats.imported += res.imported;
        await gctx.reply(
          [
            '✅ <b>Импорт товаров завершён</b>',
            `Всего в файле: <b>${res.total}</b>`,
            `Создано: <b>${res.imported}</b> (опубликовано: <b>${res.published}</b>)`,
            `Пропущено дубликатов: <b>${res.skipped}</b>`,
            `Ошибок: <b>${res.failed}</b>`,
            ...(res.errors.length ? ['', res.errors.slice(0, 5).join('\n')] : []),
          ].join('\n'),
          { parse_mode: 'HTML' },
        );
      } catch (err) {
        await gctx.reply(`❌ Ошибка импорта: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

    this.detachComposer = tg.addComposer(composer);
  }
}
