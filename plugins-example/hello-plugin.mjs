/**
 * Пример внешнего OOP-плагина для PlayerOK Harness (pkh) на Cordis 4 + BasePlugin SDK.
 * Скопируйте этот файл в папку `plugins/` или сгенерируйте свой командой `pkh plugins create my-plugin`.
 */
import { BasePlugin, z } from '@pkh/core';

export const meta = {
  id: 'hello-plugin',
  name: 'Hello Plugin',
  version: '2.0.0',
  description: 'Пример OOP-плагина: чат-команда !ping, deal-хук, виджет дашборда и кнопка Telegram',
  authors: 'PlayerOK Harness',
};

export const Config = z.object({
  replyText: z.string().default('🏓 Pong от OOP-плагина PlayerOK Harness!'),
});

export default class HelloPlugin extends BasePlugin {
  static meta = meta;
  static inject = ['playerok'];

  onStart() {
    this.dealsSeen = 0;
    this.log.info('Hello Plugin активирован!');

    // 1. Пользовательская чат-команда покупателя (автоматически удаляется при выключении плагина)
    this.registerChatCommand({
      trigger: '!ping',
      description: 'Проверка активности плагина',
      handler: async ({ reply }) => {
        await reply(this.config.replyText);
      },
    });

    // 2. Middleware-хук для автовыдачи
    this.registerDealHook({
      id: 'deal-counter',
      afterDelivery: (event, delivered) => {
        this.dealsSeen += 1;
        this.log.info(`Сделка #${event.deal.id} (${event.deal.item.price}₽), delivered=${delivered}`);
      },
    });

    // 3. Виджет для веб-дашборда (/ и /api/widgets)
    this.registerWebWidget({
      id: 'hello-stats',
      title: 'Hello Plugin',
      render: () => ({
        summary: 'Пример расширения на BasePlugin SDK',
        metrics: { 'Обработано сделок': this.dealsSeen },
      }),
    });

    // 4. Кнопка действия в Telegram-панели («Расширения»)
    this.registerTelegramAction({
      id: 'status',
      label: '🏓 Hello Plugin: статус',
      execute: () => `✅ Hello Plugin активен. Зафиксировано сделок: ${this.dealsSeen}`,
    });
  }
}
