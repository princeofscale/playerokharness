/**
 * Пример реального OOP-плагина канала уведомлений (Discord / Slack / Generic Webhook).
 *
 * Положите файл в `plugins/webhook-notifier.mjs` и задайте URL в
 * `bot_settings/plugins/webhook-notifier.json`:
 *   { "webhookUrl": "https://discord.com/api/webhooks/...", "format": "discord" }
 */

export const meta = {
  id: 'webhook-notifier',
  name: 'WebhookNotifierPlugin',
  version: '1.0.0',
  description: 'Отправка уведомлений о сделках и событиях в Discord / Slack / HTTP Webhook',
};

function stripHtmlTags(input) {
  return String(input ?? '').replace(/<[^>]+>/g, '');
}

export default class WebhookNotifierPlugin {
  static meta = meta;
  static inject = ['extensions'];

  constructor(ctx, config = {}) {
    this.ctx = ctx;
    this.webhookUrl = String(config.webhookUrl || process.env.PKH_WEBHOOK_URL || '').trim();
    this.format = config.format === 'slack' ? 'slack' : 'discord';
    this.log = ctx.logger('plugin.webhook-notifier');
    this.sentCount = 0;
    this.onStart();
  }

  onStart() {
    const ext = this.ctx.get('extensions', false);
    if (!ext) return;

    ext.registerNotificationChannel(this.ctx, {
      pluginId: meta.id,
      id: 'webhook',
      send: async (payload) => {
        if (!this.webhookUrl) return;
        const title = stripHtmlTags(payload.title);
        const body = stripHtmlTags(payload.body);
        const message = body ? `${title}\n${body}` : title;
        const jsonBody =
          this.format === 'slack' ? { text: message } : { content: message.slice(0, 1900) };

        const resp = await fetch(this.webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(jsonBody),
        });
        if (!resp.ok) {
          this.log.warn(`Webhook HTTP ${resp.status}`);
          return;
        }
        this.sentCount += 1;
      },
    });

    ext.registerWebWidget(this.ctx, {
      pluginId: meta.id,
      id: 'stats',
      title: 'Webhook Уведомления',
      render: () => ({
        summary: this.webhookUrl ? `Активен (${this.format})` : 'URL вебхука не задан',
        metrics: { отправлено: this.sentCount },
      }),
    });
  }
}
