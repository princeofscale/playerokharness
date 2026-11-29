import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApplication } from '@pkh/app';
import { MockPlayerokTransport } from '@pkh/adapter';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pkh-web-app-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('createApplication web dashboard wiring', () => {
  it('mounts the dashboard and serves /healthz when enableWeb is set', async () => {
    const app = await createApplication({
      dataDir: makeTempDir(),
      dryRun: true,
      transport: new MockPlayerokTransport(),
      enableTelegram: false,
      enableTimers: false,
      enableInstanceLock: false,
      silentConsole: true,
      enableWeb: true,
      webPort: 0,
      webToken: 'integration-token',
    });

    const dashboard = app.ctx.get('webDashboard', false);
    expect(dashboard).toBeTruthy();
    const address = dashboard?.address;
    expect(address).toBeTruthy();

    const base = `http://127.0.0.1:${address!.port}`;
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect((await health.json() as { ok: boolean }).ok).toBe(true);

    // The overview is token-gated.
    const unauthorized = await fetch(`${base}/admin`);
    expect(unauthorized.status).toBe(401);
    const overview = await fetch(`${base}/?token=integration-token`);
    expect(overview.status).toBe(200);
    for (const response of [overview, unauthorized]) {
      const html = await response.text();
      const script = /<script>([\s\S]+?)<\/script>/.exec(html)?.[1];
      expect(script).toBeTruthy();
      const hash = createHash('sha256').update(script!).digest('base64');
      expect(response.headers.get('content-security-policy')).toContain("'sha256-" + hash + "'");
      expect(html).not.toContain('http-equiv="refresh"');
    }

    await app.stop();
    expect(dashboard?.address).toBeNull();
  });

  it('mounts analytics on the root context and records a real deal', async () => {
    const app = await createApplication({
      dataDir: makeTempDir(),
      dryRun: true,
      transport: new MockPlayerokTransport(),
      enableTelegram: false,
      enableTimers: false,
      enableInstanceLock: false,
      silentConsole: true,
    });

    const analytics = app.ctx.get('analytics', false);
    expect(analytics).toBeTruthy();
    await app.start();

    const mock = app.ctx.playerok.transport as MockPlayerokTransport;
    await mock.simulateNewDeal({
      dealId: 'deal-analytics-app',
      buyer: { id: 'buyer-app', username: 'buyer_app' },
      itemId: '11111111-1111-1111-1111-111111111111',
    });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const summary = analytics!.getSummary({ period: 'day' });
    expect(summary.orders).toBe(1);
    expect(summary.revenue).toBeGreaterThan(0);

    await app.stop();
  });

  it('does not listen when enableWeb is not requested', async () => {
    const app = await createApplication({
      dataDir: makeTempDir(),
      dryRun: true,
      transport: new MockPlayerokTransport(),
      enableTelegram: false,
      enableTimers: false,
      enableInstanceLock: false,
      silentConsole: true,
    });

    expect(app.ctx.get('webDashboard', false)?.address ?? null).toBeNull();
    await app.stop();
  });

  it('reconfigures TelegramService live when enabled/disabled from Web Admin Panel', async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'settings.yaml'), 'telegram:\n  enabled: false\n', 'utf8');

    const app = await createApplication({
      dataDir: dir,
      dryRun: true,
      transport: new MockPlayerokTransport(),
      enableTimers: false,
      enableInstanceLock: false,
      silentConsole: true,
      enableWeb: true,
      webPort: 0,
      webToken: 'tg-reconf-token',
    });

    const dashboard = app.ctx.get('webDashboard', false)!;
    const base = dashboard.url!;
    const csrf = dashboard.csrfToken;
    expect(app.ctx.get('telegram', false)).toBeUndefined();

    // Enable Telegram without token -> mounts TelegramService in inactive mode (bot=null)
    const enableRes = await fetch(`${base}/api/admin/telegram/save?token=tg-reconf-token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrf },
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableRes.status).toBe(200);
    expect(app.ctx.get('telegram', false)).toBeDefined();

    // Disable Telegram -> disposes TelegramService cleanly
    const disableRes = await fetch(`${base}/api/admin/telegram/save?token=tg-reconf-token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-pkh-csrf': csrf },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    expect(app.ctx.get('telegram', false)).toBeUndefined();

    await app.stop();
  });
});
