import type { Context } from '@pkh/core';
import { type WebDashboardConfig, WebDashboardService } from './service.js';

export * from './admin-chats.js';
export * from './admin-controller.js';
export * from './admin-render.js';
export * from './analytics.js';
export * from './audit.js';
export * from './auth.js';
export * from './chats-render.js';
export * from './collectors.js';
export * from './metrics.js';
export * from './render.js';
export * from './service.js';
export * from './sse-hub.js';
export { WEB_THEME_INIT, WEB_UI_CSS, renderWebHeader } from './ui-theme.js';

/**
 * Plain Cordis component wrapper, so the dashboard can be mounted from a plugin
 * manifest or a bundle without importing the Service class directly.
 */
export const webDashboardPlugin = {
  name: 'pkh:web',
  inject: ['storage', 'playerok', 'plugins'],
  apply(ctx: Context, config: WebDashboardConfig = {}): void {
    ctx.use(WebDashboardService, config);
  },
};
