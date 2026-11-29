import {
  bindingKey,
  Context,
  GameCategoryDataFieldTypes,
  itemMatchesAnyBinding,
  itemMatchesBinding,
  ItemStatuses,
  PriorityTypes,
  safeInterval,
  Service,
  type DataField,
  type DataReplacementRule,
  type ItemPriorityStatus,
  type ItemProfile,
  type MyItem,
} from '@pkh/core';
import '@pkh/adapter';
import '@pkh/plugin-retry-queue';
import { announceSafely, notifySafely } from '../notify.js';
import { auditOnce } from '../audit.js';

export interface AutoRestoreConfig {
  expiredCheckIntervalMs?: number;
  enableTimer?: boolean;
}

/** Сделки старше 30 минут не считаются «свежей продажей» для авто-восстановления. */
const MAX_SOLD_DEAL_AGE_MS = 30 * 60 * 1000;
/** Истёкшие лоты старше 7 дней не трогаем в автоматическом проходе по таймеру. */
const MAX_EXPIRED_ITEM_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** После ошибки восстановления истёкшего лота выдерживаем паузу 30 минут, чтобы не спамить. */
const FAILED_EXPIRED_COOLDOWN_MS = 30 * 60 * 1000;

function isPermanentPublishError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (
    err.name === 'UnauthorizedError' ||
    err.name === 'BotCheckDetectedError' ||
    err.name === 'AccountBlockedError'
  ) {
    return true;
  }
  const statusCode = (err as { statusCode?: unknown }).statusCode;
  if (typeof statusCode === 'number' && statusCode >= 400 && statusCode < 500 && statusCode !== 408 && statusCode !== 429) {
    return true;
  }
  return /Cannot query field|Unknown argument|GraphQL error/i.test(err.message);
}

/**
 * Определяет дату последней активности истёкшего лота.
 * PlayerOK часто возвращает `statusExpirationDate: null` и `updatedAt: null` у старых
 * истёкших товаров — в этом случае используем `createdAt`, чтобы архивные лоты прошлых
 * лет не пытались восстановиться при запуске бота.
 */
function isExpiredItemTooOld(
  item: Pick<ItemProfile, 'statusExpirationDate' | 'updatedAt' | 'createdAt'>,
  nowMs = Date.now(),
): boolean {
  const ageStamp = item.statusExpirationDate || item.updatedAt || item.createdAt;
  if (!ageStamp) return false;
  const ts = Date.parse(ageStamp);
  return !Number.isNaN(ts) && nowMs - ts > MAX_EXPIRED_ITEM_AGE_MS;
}

/**
 * Отличает полный MyItem от ItemProfile из списка товаров.
 *
 * Проверка «'mayBePublished' in item» не работает: mapItem() в @pkh/adapter всегда
 * проставляет mayBePublished (а также dataFields/category/attachments) даже профилю,
 * поэтому ветка дозапроса товара была мёртвой и восстановление товаров, полученных
 * из списков SOLD/EXPIRED, шло без dataFields и без категории. Полный товар содержит
 * категорию и способ получения — их списковый ответ не отдаёт.
 */
function isCompleteItem(item: ItemProfile | MyItem): item is MyItem {
  const candidate = item as Partial<MyItem>;
  return Boolean(candidate.category?.id && candidate.obtainingType?.id);
}

export class AutoRestoreService extends Service {
  static provide = 'autoRestore';
  static inject = ['storage', 'playerok'];

  private readonly log;
  private readonly recreatedItems = new Set<string>();
  private readonly failedExpiredUntil = new Map<string, number>();
  private readonly permanentlyUnrestorable = new Set<string>();
  private readonly unpublishableWarned = new Set<string>();
  private expiredRestoreInFlight = false;

  constructor(ctx: Context, config: AutoRestoreConfig = {}) {
    super(ctx, 'autoRestore');
    this.log = ctx.logger('automation.restore');

    ctx.on('playerok/item-paid', async (event) => {
      try {
        if (event.deal.user.id === ctx.playerok.account?.id) return;
        if (!ctx.storage.getConfig().playerok.auto_restore_items.sold) return;

        // Защита от старых продаж (например, при ресинхронизации чата или старом событии):
        // восстанавливаем только свежие сделки, оплаченные недавно.
        if (event.deal.createdAt) {
          const dealCreatedMs = Date.parse(event.deal.createdAt);
          if (!Number.isNaN(dealCreatedMs) && Date.now() - dealCreatedMs > MAX_SOLD_DEAL_AGE_MS) {
            this.log.info(
              `Пропущено авто-восстановление старой продажи «${event.deal.item.name}» (сделка #${event.deal.id} от ${event.deal.createdAt})`,
            );
            return;
          }
        }

        // A one-page SOLD scan silently stops working once the shop has more than
        // ~24 sold listings: the just-sold item is simply not on the page. Fetch it
        // by id first and only fall back to the page scan when the id is unusable.
        let target: ItemProfile | MyItem | null = null;
        if (event.deal.item.id) {
          try {
            const fetched = await ctx.playerok.getItem({ id: event.deal.item.id });
            if (!fetched.status || fetched.status === ItemStatuses.SOLD) {
              target = fetched;
            } else {
              this.log.debug(
                `Товар «${fetched.name}» уже не в статусе SOLD (${String(fetched.status)}) — восстановление не требуется`,
              );
              // The id resolved, so this is a definitive answer: the page scan below matches
              // by name and could publish a *different* listing that shares the name.
              return;
            }
          } catch (err) {
            this.log.warn(
              `Не удалось получить проданный товар ${event.deal.item.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        if (!target) {
          const soldItems = await ctx.playerok.getMyItems({
            count: 24,
            statuses: [ItemStatuses.SOLD],
          });
          target =
            soldItems.find(
              (it) =>
                it.id === event.deal.item.id ||
                (it.name === event.deal.item.name &&
                  (!event.deal.item.priority || it.priority === event.deal.item.priority)),
            ) ?? null;
          if (!target) {
            this.log.warn(
              `Проданный товар «${event.deal.item.name}» не найден среди последних 24 SOLD — авто-восстановление пропущено`,
            );
          }
        }

        if (target) {
          await this.restoreItem(target);
        }
      } catch (err) {
        this.log.error(
          `Ошибка обработчика item-paid: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });

    if (config.enableTimer !== false) {
      const interval = config.expiredCheckIntervalMs ?? 45_000;
      safeInterval(
        ctx,
        async () => {
          if (!ctx.playerok.account) return;
          if (ctx.storage.getConfig().playerok.auto_restore_items.expired) {
            await this.restoreExpiredItems();
          }
        },
        interval,
        'autoRestore:expiredTimer',
      );
    }
  }

  private isRestoreMatched(item: ItemProfile | MyItem): boolean {
    const cfg = this.ctx.storage.getConfig().playerok.auto_restore_items;
    const lists = this.ctx.storage.getAutoRestoreItems();
    const included = itemMatchesAnyBinding(item, lists.included);
    const excluded = itemMatchesAnyBinding(item, lists.excluded);
    return (cfg.all && !excluded) || (!cfg.all && included);
  }

  private prepareItemData(
    item: MyItem,
  ): { rule: DataReplacementRule; rawLine: string; fields: DataField[] } | null {
    const rules = this.ctx.storage.getDataReplacement();
    const rule = rules.find((r) => r.enabled && itemMatchesBinding(item, r));
    if (!rule) return null;

    if (!rule.data || rule.data.length === 0) {
      throw new Error('данные для замены закончились');
    }

    const fields = (item.dataFields ?? [])
      .filter((f) => f.type === GameCategoryDataFieldTypes.ITEM_DATA)
      .map((f) => ({ ...f }));
    if (fields.length === 0) {
      throw new Error('у товара нет полей с данными для замены');
    }

    const rawLine = rule.data[0];
    const sep = rule.separator || ':';
    const values = rawLine.split(sep);
    if (values.length < fields.length) {
      throw new Error(
        `в строке данных «${rawLine}» ${values.length} значений, а у товара ${fields.length} полей`,
      );
    }

    for (let i = 0; i < fields.length; i++) {
      fields[i].value = values[i].trim();
    }

    return { rule, rawLine, fields };
  }

  private consumeItemData(rule: DataReplacementRule, rawLine: string): number {
    const key = bindingKey(rule);
    let remaining = 0;
    this.ctx.storage.update<DataReplacementRule[]>('data_replacement', (rules) => {
      const target = rules.find((r) => bindingKey(r) === key && r.data.includes(rawLine));
      if (!target) return;
      const idx = target.data.indexOf(rawLine);
      if (idx !== -1) target.data.splice(idx, 1);
      remaining = target.data.length;
    });
    return remaining;
  }

  private async publishRestoredItem(
    itemId: string,
    rawPrice: number,
    isPremium: boolean,
    enqueueOnFail = false,
    itemName?: string,
  ): Promise<{ item: MyItem; status: ItemPriorityStatus }> {
    const cfg = this.ctx.storage.getConfig().playerok.auto_restore_items;
    const statuses = await this.ctx.playerok.getItemPriorityStatuses(itemId, rawPrice);
    if (statuses.length === 0) {
      throw new Error('Статусы приоритета не найдены');
    }

    const prem = statuses.find((s) => s.type === PriorityTypes.PREMIUM || s.price > 0);
    const free = statuses.find((s) => s.type === PriorityTypes.DEFAULT || s.price === 0);

    let chosen: ItemPriorityStatus;
    if (isPremium || cfg.publish_status === 'premium') {
      if (!prem) throw new Error('PREMIUM статус приоритета не найден');
      chosen = prem;
    } else {
      chosen = free ?? statuses[0];
    }

    const enqueuePublishFailure = async (statusId: string, err: unknown) => {
      if (!enqueueOnFail || isPermanentPublishError(err)) return;
      const retryQueue = this.ctx.get('retryQueue', false);
      if (!retryQueue) return;
      await retryQueue.enqueue({
        kind: 'publish_item',
        payload: { itemId, itemName, priorityStatusId: statusId },
        dedupeKey: `publish:${itemId}`,
        maxAttempts: 3,
        initialDelayMs: 30_000,
        error: err instanceof Error ? err.message : String(err),
      });
    };

    try {
      const published = await this.ctx.playerok.publishItem(itemId, chosen.id);
      return { item: published, status: chosen };
    } catch (err) {
      if (chosen.type === PriorityTypes.PREMIUM || !prem || !cfg.premium || isPermanentPublishError(err)) {
        await enqueuePublishFailure(chosen.id, err);
        throw err;
      }
      this.log.warn(
        `Не удалось восстановить «${itemName || itemId}» с бесплатным статусом, пробую премиум`,
      );
      try {
        const published = await this.ctx.playerok.publishItem(itemId, prem.id);
        return { item: published, status: prem };
      } catch (premErr) {
        await enqueuePublishFailure(prem.id, premErr);
        throw premErr;
      }
    }
  }

  public async restoreItem(
    itemOrProfile: ItemProfile | MyItem,
    options: { fromExpiredSweep?: boolean } = {},
  ): Promise<boolean> {
    const cfg = this.ctx.storage.getConfig().playerok.auto_restore_items;
    if (!this.isRestoreMatched(itemOrProfile)) return false;

    try {
      // Профиль из списка (SOLD/EXPIRED) не содержит dataFields/категории — дозапрашиваем
      // полный товар, иначе замена данных падала с «нет полей для замены», а recreate
      // не мог пересоздать товар («нет категории или способа получения»).
      const item: MyItem = isCompleteItem(itemOrProfile)
        ? itemOrProfile
        : await this.ctx.playerok.getItem({ id: itemOrProfile.id });

      if (options.fromExpiredSweep && isExpiredItemTooOld(item)) {
        this.log.info(`Пропущен архивный истёкший товар «${item.name}» (>7 дн.)`);
        return false;
      }

      const isPremium = item.priority === PriorityTypes.PREMIUM;
      if (isPremium && !cfg.premium) return false;
      if (!isPremium && !cfg.free) return false;

      const shouldRecreate = item.mayBePublished === false;
      let newItem: MyItem;
      let chosenStatus: ItemPriorityStatus;
      let dataReplacedRemaining: number | undefined;
      let oldRemoved = true;

      if (shouldRecreate) {
        if (!cfg.recreate) {
          if (!this.unpublishableWarned.has(item.id)) {
            this.unpublishableWarned.add(item.id);
            this.log.warn(`Товар «${item.name}» нельзя перевыставить; включите recreate в настройках`);
          }
          return false;
        }
        this.unpublishableWarned.delete(item.id);
        if (this.recreatedItems.has(item.id)) return false;

        if (!item.category || !item.obtainingType) {
          throw new Error('у товара нет категории или способа получения');
        }

        const prepared = this.prepareItemData(item);
        const downloadedAttachments: Array<{ filename: string; data: Buffer; contentType?: string }> = [];
        for (const att of item.attachments ?? []) {
          if (!att.url) continue;
          try {
            const data = await this.ctx.playerok.downloadFile(att.url);
            downloadedAttachments.push({
              filename: att.filename || `attachment-${att.id || downloadedAttachments.length}.jpg`,
              data,
              contentType: att.mime || 'image/jpeg',
            });
          } catch {
            // keep going if single attachment download fails
          }
        }

        const draft = await this.ctx.playerok.createItem({
          gameCategoryId: item.category.id,
          obtainingTypeId: item.obtainingType.id,
          name: item.name,
          price: item.rawPrice,
          description: item.description ?? '',
          options: item.attributes ?? {},
          dataFields:
            prepared?.fields ??
            (item.dataFields ?? []).filter((f) => f.type === GameCategoryDataFieldTypes.ITEM_DATA),
          attachments: downloadedAttachments,
        });

        try {
          const res = await this.publishRestoredItem(draft.id, item.rawPrice, isPremium, false, item.name);
          newItem = res.item;
          chosenStatus = res.status;
        } catch (err) {
          await this.ctx.playerok.removeItem(draft.id).catch(() => {});
          throw err;
        }

        this.recreatedItems.add(item.id);
        if (prepared) {
          dataReplacedRemaining = this.consumeItemData(prepared.rule, prepared.rawLine);
        }

        const rebound = this.ctx.storage.rebindItem(item.id, {
          id: newItem.id,
          slug: newItem.slug || item.slug,
          name: newItem.name || item.name,
        });
        if (rebound > 0) {
          this.log.info(`Привязки перенесены на пересозданный товар «${item.name}» (${rebound})`);
        }

        oldRemoved = await this.ctx.playerok.removeItem(item.id).catch(() => false);
      } else {
        const prepared = this.prepareItemData(item);
        if (prepared) {
          await this.ctx.playerok.updateItem(item.id, { dataFields: prepared.fields });
        }
        // При периодическом проходе истёкших лотов не кладём ошибки в retryQueue —
        // иначе при 20+ лотах очередь начинает спамить сотнями повторов по кругу.
        const enqueueOnFail = !options.fromExpiredSweep;
        const res = await this.publishRestoredItem(
          item.id,
          item.rawPrice,
          isPremium,
          enqueueOnFail,
          item.name,
        );
        newItem = res.item;
        chosenStatus = res.status;
        if (prepared) {
          dataReplacedRemaining = this.consumeItemData(prepared.rule, prepared.rawLine);
        }
      }

      this.failedExpiredUntil.delete(item.id);
      const premResult = chosenStatus.type === PriorityTypes.PREMIUM;
      this.log.info(
        `Товар «${item.name}» ${shouldRecreate ? 'пересоздан' : 'восстановлен'} (${premResult ? 'премиум' : 'бесплатный'})`,
      );

      auditOnce(this.ctx, {
        action: 'restore.ok',
        title: `Товар «${item.name}» ${shouldRecreate ? 'пересоздан' : 'восстановлен'}`,
        details: {
          itemId: newItem.id,
          oldItemId: shouldRecreate ? item.id : undefined,
          isPremium: premResult,
          recreated: shouldRecreate,
          dataReplacedRemaining,
        },
      });

      await announceSafely(this.ctx, 'item/restored', {
        itemId: newItem.id,
        oldItemId: shouldRecreate ? item.id : undefined,
        slug: newItem.slug || item.slug,
        name: newItem.name || item.name,
        isPremium: premResult,
        recreated: shouldRecreate,
        dataReplacedRemaining,
        oldRemoved,
      });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (options.fromExpiredSweep) {
        if (isPermanentPublishError(err)) {
          this.permanentlyUnrestorable.add(itemOrProfile.id);
        } else {
          this.failedExpiredUntil.set(itemOrProfile.id, Date.now() + FAILED_EXPIRED_COOLDOWN_MS);
        }
      }
      this.log.error(`Ошибка при восстановлении товара «${itemOrProfile.name}»: ${message}`);
      auditOnce(this.ctx, {
        action: 'restore.failed',
        outcome: 'failed',
        title: `Ошибка при восстановлении товара «${itemOrProfile.name}»`,
        details: { itemId: itemOrProfile.id, error: message },
      });
      await notifySafely(this.ctx, {
        eventKey: 'item_restored',
        title: `❌ Ошибка при восстановлении товара «${itemOrProfile.name}»`,
        body: `<blockquote>${message}</blockquote>`,
      });
      return false;
    }
  }

  public async restoreExpiredItems(): Promise<number> {
    // Проход длиннее интервала таймера (45 с) при нескольких товарах: параллельные
    // запуски (таймер + кнопка в Telegram) повторно публиковали один и тот же товар
    // и могли дважды списать премиум/данные.
    if (this.expiredRestoreInFlight) {
      this.log.warn('Проверка истёкших товаров уже выполняется — параллельный запуск пропущен');
      return 0;
    }

    this.expiredRestoreInFlight = true;
    let restored = 0;
    try {
      const expired = await this.ctx.playerok.getMyItems({ statuses: [ItemStatuses.EXPIRED] });
      const nowMs = Date.now();
      const seen = new Set<string>();
      const retryQueue = this.ctx.get('retryQueue', false);
      const queuedPublishIds = new Set(
        (retryQueue?.list() ?? [])
          .filter((t) => t.kind === 'publish_item' && t.dedupeKey?.startsWith('publish:'))
          .map((t) => t.dedupeKey!.slice('publish:'.length)),
      );

      let skippedOld = 0;
      let skippedCooldown = 0;

      for (const item of expired) {
        // Если опцию выключили прямо во время прохода — немедленно останавливаемся.
        if (!this.ctx.storage.getConfig().playerok.auto_restore_items.expired) {
          this.log.info('Восстановление истёкших товаров остановлено (выключено в настройках)');
          break;
        }
        if (seen.has(item.id)) continue;
        seen.add(item.id);

        if (queuedPublishIds.has(item.id)) {
          skippedCooldown += 1;
          continue;
        }
        if (this.permanentlyUnrestorable.has(item.id) || (this.failedExpiredUntil.get(item.id) ?? 0) > nowMs) {
          skippedCooldown += 1;
          continue;
        }

        if (isExpiredItemTooOld(item, nowMs)) {
          skippedOld += 1;
          continue;
        }

        if (await this.restoreItem(item, { fromExpiredSweep: true })) {
          restored += 1;
        }
      }

      if (restored > 0 || skippedOld > 0) {
        this.log.info(
          `Истёкшие товары: восстановлено ${restored} из ${seen.size}${skippedOld > 0 ? `, пропущено архивных (>7 дн.): ${skippedOld}` : ''}${skippedCooldown > 0 ? `, на паузе после ошибки: ${skippedCooldown}` : ''}`,
        );
      }
    } catch (err) {
      this.log.error(`Ошибка при восстановлении истёкших товаров: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.expiredRestoreInFlight = false;
    }
    return restored;
  }
}

declare module 'cordis' {
  interface Context {
    autoRestore: AutoRestoreService;
  }
}
