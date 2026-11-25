import crypto from 'node:crypto';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  AccessService,
  Context,
  isCookiesValid,
  isProxyValid,
  isTgTokenValid,
  StorageService,
  VERSION,
  type BotConfig,
} from '@pkh/core';
import { SetupPresetCatalog, type SetupFormInput, type SetupPresetId } from './presets.js';

export interface WebSetupServerOptions {
  dataDir: string;
  profile?: string;
  host?: string;
  port?: number;
  /** Optional callback triggered when the user saves configuration successfully. */
  onCompleted?: (result: WebSetupCompletedResult) => void;
}

export interface WebSetupCompletedResult {
  settingsPath: string;
  credentialsPath: string;
  profilePatchPath?: string;
  ownerCode: string;
  profile: string;
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Localhost browser-based interactive Setup Wizard (`pkh setup --mode web`).
 *
 * Security: binds strictly to loopback (`127.0.0.1` by default) and protects `POST /api/save`
 * with a per-session CSRF token embedded into the rendered page.
 * Web standards: implements `modern-web-guidance` patterns for dark mode (`color-scheme`,
 * `light-dark()` + `prefers-color-scheme` fallback), post-interaction validation
 * (`:user-invalid` + ARIA `aria-invalid` / `aria-describedby` sync + polite live announcer),
 * and brand-consistent form controls (`accent-color` + `@supports not` fallback).
 */
export class WebSetupServer {
  private readonly host: string;
  private readonly port: number;
  private readonly dataDir: string;
  private readonly profile?: string;
  private readonly csrfToken = crypto.randomBytes(24).toString('base64url');
  private readonly onCompleted?: (result: WebSetupCompletedResult) => void;
  private server: Server | null = null;
  private boundPort: number | null = null;

  constructor(options: WebSetupServerOptions) {
    this.dataDir = options.dataDir;
    this.profile = options.profile;
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 8788;
    this.onCompleted = options.onCompleted;
  }

  public get url(): string | null {
    return this.boundPort === null ? null : `http://${this.host}:${this.boundPort}`;
  }

  public async start(): Promise<string> {
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (addr && typeof addr === 'object') {
      this.boundPort = (addr as AddressInfo).port;
    }
    return this.url!;
  }

  public async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.boundPort = null;
    if (!server || !server.listening) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async withCoreContext<T>(
    fn: (ctx: Context) => Promise<T> | T,
  ): Promise<T> {
    const ctx = new Context();
    await ctx.use(StorageService, { baseDir: this.dataDir, profile: this.profile });
    await ctx.use(AccessService);
    try {
      return await fn(ctx);
    } finally {
      await ctx.fiber.dispose();
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
    );

    const pathname = (req.url ?? '/').split('?')[0];

    try {
      if (req.method === 'GET' && pathname === '/') {
        const snapshot = await this.withCoreContext((ctx) => ({
          config: ctx.storage.getConfig(),
          profiles: ctx.storage.configManager.profiles.listProfiles(),
          activeProfile: ctx.storage.configManager.activeProfile ?? 'default',
        }));
        const html = this.renderPage(snapshot.config, snapshot.activeProfile, snapshot.profiles);
        this.send(res, 200, 'text/html; charset=utf-8', html);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/save') {
        const rawBody = await this.readBody(req, 64 * 1024);
        const body = JSON.parse(rawBody) as {
          csrfToken?: string;
          input?: SetupFormInput;
        };

        if (!body.csrfToken || body.csrfToken !== this.csrfToken) {
          this.sendJson(res, 403, { ok: false, error: 'Недействительный CSRF-токен сессии' });
          return;
        }
        const input = body.input;
        if (!input) {
          this.sendJson(res, 400, { ok: false, error: 'Пустой запрос настройки' });
          return;
        }

        const validationErrors = this.validateInput(input);
        if (validationErrors.length > 0) {
          this.sendJson(res, 422, { ok: false, error: validationErrors.join(' · ') });
          return;
        }

        const result = await this.withCoreContext((ctx) => {
          const applied = SetupPresetCatalog.applyToStorage(ctx.storage, input);
          const ownerCode = ctx.access.getOwnerCode();
          return {
            settingsPath: applied.settingsPath,
            credentialsPath: applied.credentialsPath,
            profilePatchPath: applied.profilePatchPath,
            ownerCode,
            profile: input.profile?.trim() || 'default',
          };
        });

        this.sendJson(res, 200, { ok: true, result });
        this.onCompleted?.(result);
        return;
      }

      this.send(res, 404, 'text/plain; charset=utf-8', 'Not Found\n');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendJson(res, 500, { ok: false, error: msg });
    }
  }

  private validateInput(input: SetupFormInput): string[] {
    const errors: string[] = [];
    if (input.telegramToken?.trim() && !isTgTokenValid(input.telegramToken.trim())) {
      errors.push('Некорректный формат Telegram Bot Token (<digits>:<35 символов>)');
    }
    if (input.telegramProxy?.trim() && !isProxyValid(input.telegramProxy.trim())) {
      errors.push('Некорректный формат прокси Telegram');
    }
    if (input.playerokCookies?.trim() && !isCookiesValid(input.playerokCookies.trim())) {
      errors.push('Строка cookies PlayerOK должна содержать пары key=value');
    }
    if (input.playerokProxy?.trim() && !isProxyValid(input.playerokProxy.trim())) {
      errors.push('Некорректный формат прокси PlayerOK');
    }
    if (
      input.webPort !== undefined &&
      (!Number.isInteger(input.webPort) || input.webPort < 0 || input.webPort > 65535)
    ) {
      errors.push('Порт веб-панели должен быть числом от 0 до 65535');
    }
    return errors;
  }

  private readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on('data', (chunk: Buffer) => {
        total += chunk.byteLength;
        if (total > maxBytes) {
          reject(new Error('Превышен максимальный размер запроса'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    this.send(res, status, 'application/json; charset=utf-8', `${JSON.stringify(payload)}\n`);
  }

  private send(res: ServerResponse, status: number, contentType: string, body: string): void {
    res.writeHead(status, {
      'Content-Type': contentType,
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  }

  private renderPage(cfg: BotConfig, activeProfile: string, profiles: string[]): string {
    const presetsHtml = SetupPresetCatalog.PRESETS.map(
      (p, idx) => `
      <label class="preset-card">
        <input type="radio" name="preset" value="${escapeHtml(p.id)}" ${idx === 0 ? 'checked' : ''}>
        <span>
          <strong>${escapeHtml(p.label)}</strong>
          <small>${escapeHtml(p.description)}</small>
        </span>
      </label>`,
    ).join('\n');

    const profileHint =
      profiles.length > 0 ? `Существующие профили: ${profiles.join(', ')}` : 'Например: default, prod, dev';

    return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Настройка PlayerOK Harness v${escapeHtml(VERSION)}</title>
<style>
  :root {
    --bg-light: #f4f6fb;
    --bg-dark: #0d1017;
    --card-light: #ffffff;
    --card-dark: #151a24;
    --border-light: #d7deea;
    --border-dark: #273042;
    --text-light: #111827;
    --text-dark: #edf2f7;
    --muted-light: #526071;
    --muted-dark: #9aa7b8;
    --brand-light: #0369a1;
    --brand-dark: #38bdf8;
    --brand-text-light: #ffffff;
    --brand-text-dark: #061826;
    --danger-light: #b91c1c;
    --danger-dark: #f87171;
    --danger-bg-light: #fef2f2;
    --danger-bg-dark: #2a1418;
    --ok-light: #15803d;
    --ok-dark: #4ade80;

    --bg: var(--bg-light);
    --card: var(--card-light);
    --border: var(--border-light);
    --text: var(--text-light);
    --muted: var(--muted-light);
    --brand: var(--brand-light);
    --brand-text: var(--brand-text-light);
    --danger: var(--danger-light);
    --danger-bg: var(--danger-bg-light);
    --ok: var(--ok-light);

    @media (prefers-color-scheme: dark) {
      --bg: var(--bg-dark);
      --card: var(--card-dark);
      --border: var(--border-dark);
      --text: var(--text-dark);
      --muted: var(--muted-dark);
      --brand: var(--brand-dark);
      --brand-text: var(--brand-text-dark);
      --danger: var(--danger-dark);
      --danger-bg: var(--danger-bg-dark);
      --ok: var(--ok-dark);
    }

    @supports (color: light-dark(white, black)) {
      --bg: light-dark(var(--bg-light), var(--bg-dark));
      --card: light-dark(var(--card-light), var(--card-dark));
      --border: light-dark(var(--border-light), var(--border-dark));
      --text: light-dark(var(--text-light), var(--text-dark));
      --muted: light-dark(var(--muted-light), var(--muted-dark));
      --brand: light-dark(var(--brand-light), var(--brand-dark));
      --brand-text: light-dark(var(--brand-text-light), var(--brand-text-dark));
      --danger: light-dark(var(--danger-light), var(--danger-dark));
      --danger-bg: light-dark(var(--danger-bg-light), var(--danger-bg-dark));
      --ok: light-dark(var(--ok-light), var(--ok-dark));
    }

    color-scheme: light dark;
    accent-color: var(--brand);
  }

  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font: 15px/1.55 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  .wrap { max-width: 820px; margin: 0 auto; padding: 28px 18px 64px; }
  header { margin-bottom: 22px; }
  h1 { margin: 0 0 6px; font-size: 1.6rem; }
  .subtitle { margin: 0; color: var(--muted); }
  .card {
    background: var(--card);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 20px;
    margin-bottom: 18px;
  }
  .card h2 { margin: 0 0 12px; font-size: 1.05rem; }
  .preset-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; }
  .preset-card {
    display: flex;
    gap: 10px;
    align-items: flex-start;
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 12px;
    cursor: pointer;
  }
  .preset-card:has(input:checked) { border-color: var(--brand); }
  .preset-card small { display: block; color: var(--muted); margin-top: 3px; font-size: 0.85rem; }
  .field { margin-bottom: 14px; }
  .field label { display: block; font-weight: 600; margin-bottom: 3px; }
  .hint { display: block; color: var(--muted); font-size: 0.84rem; margin-bottom: 5px; }
  input[type="text"], input[type="password"], input[type="number"], textarea {
    width: 100%;
    padding: 10px 12px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    font: inherit;
  }
  :is(input, textarea):is(:user-invalid, .user-invalid-fallback) {
    border-color: var(--danger);
    background: var(--danger-bg);
  }
  :is(input, textarea):user-valid { border-color: var(--ok); }
  .error-msg { display: none; color: var(--danger); font-size: 0.86rem; margin-top: 4px; }
  :is(input, textarea):is(:user-invalid, .user-invalid-fallback) + .error-msg { display: block; }
  .checks { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 10px; }
  .check-row { display: flex; gap: 8px; align-items: center; cursor: pointer; }
  .row-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
  @media (max-width: 620px) { .row-2 { grid-template-columns: 1fr; } }
  .actions { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
  button.primary {
    background: var(--brand);
    color: var(--brand-text);
    border: 0;
    border-radius: 9px;
    padding: 12px 22px;
    font: inherit;
    font-weight: 700;
    cursor: pointer;
  }
  .status-box {
    margin-top: 16px;
    padding: 14px 16px;
    border-radius: 10px;
    border: 1px solid var(--border);
    display: none;
  }
  .status-box.ok { display: block; border-color: var(--ok); }
  .status-box.err { display: block; border-color: var(--danger); background: var(--danger-bg); color: var(--danger); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.92em; }
  .visually-hidden:where(:not(:focus-within, :active)) {
    position: absolute !important;
    clip-path: inset(50%) !important;
    overflow: hidden !important;
    width: 1px !important;
    height: 1px !important;
    margin: -1px !important;
    padding: 0 !important;
    border: 0 !important;
    white-space: nowrap !important;
  }
  @supports not (accent-color: auto) {
    .check-row input[type="checkbox"] { width: 1.1rem; height: 1.1rem; }
  }
</style>
</head>
<body>
<main class="wrap">
  <header>
    <h1>⚙️ Мастер настройки PlayerOK Harness v${escapeHtml(VERSION)}</h1>
    <p class="subtitle">Структурные настройки сохраняются в <code>settings.yaml</code>, секреты — отдельно в <code>.credentials.yaml</code> (chmod 0600).</p>
  </header>

  <form id="setup-form" novalidate>
    <section class="card">
      <h2>1. Пресет и профиль</h2>
      <div class="preset-grid">${presetsHtml}</div>
      <div class="field" style="margin-top:14px;">
        <label for="profile">Имя профиля</label>
        <span id="profile-hint" class="hint">${escapeHtml(profileHint)}. Для нестандартного профиля создастся <code>profiles/&lt;name&gt;/pkh.patch.yaml</code>.</span>
        <input id="profile" name="profile" type="text" value="${escapeHtml(activeProfile)}" pattern="[a-zA-Z0-9_-]+" aria-describedby="profile-hint" data-error="profile-error">
        <div id="profile-error" class="error-msg"><span role="img" aria-label="Ошибка">❌</span> Используйте только латинские буквы, цифры, «-» и «_».</div>
      </div>
    </section>

    <section class="card">
      <h2>2. Telegram-бот</h2>
      <div class="field">
        <label for="telegramToken">Telegram Bot Token</label>
        <span id="tg-token-hint" class="hint">Получите у @BotFather. Оставьте пустым, чтобы сохранить текущий (${cfg.telegram.api.token ? 'уже задан' : 'не задан'}).</span>
        <input id="telegramToken" name="telegramToken" type="password" autocomplete="off" pattern="\\d{7,12}:[A-Za-z0-9_-]{35}" aria-describedby="tg-token-hint" data-error="tg-token-error" placeholder="123456789:ABCdef...">
        <div id="tg-token-error" class="error-msg"><span role="img" aria-label="Ошибка">❌</span> Ожидается формат &lt;цифры&gt;:&lt;35 символов&gt;.</div>
      </div>
      <div class="row-2">
        <div class="field">
          <label for="telegramApiUrl">Кастомный Telegram API / Worker URL</label>
          <span class="hint">Необязательно (например, Cloudflare Worker)</span>
          <input id="telegramApiUrl" name="telegramApiUrl" type="text" value="${escapeHtml(cfg.telegram.api.custom_api_url)}" placeholder="https://tg-proxy.workers.dev">
        </div>
        <div class="field">
          <label for="telegramProxy">Прокси для Telegram</label>
          <span class="hint">ip:port или user:pass@ip:port</span>
          <input id="telegramProxy" name="telegramProxy" type="text" value="${escapeHtml(cfg.telegram.api.proxy)}" placeholder="user:pass@1.2.3.4:8080">
        </div>
      </div>
    </section>

    <section class="card">
      <h2>3. Подключение к PlayerOK</h2>
      <div class="field">
        <label for="playerokCookies">PlayerOK Cookies</label>
        <span id="cookies-hint" class="hint">Оставьте пустым для режима --dry-run или чтобы сохранить текущие (${cfg.playerok.api.cookies ? 'уже заданы' : 'не заданы'}).</span>
        <textarea id="playerokCookies" name="playerokCookies" rows="3" aria-describedby="cookies-hint" data-error="cookies-error" placeholder="token=...; __ddg5_=..."></textarea>
        <div id="cookies-error" class="error-msg"><span role="img" aria-label="Ошибка">❌</span> Cookies должны содержать пары key=value.</div>
      </div>
      <div class="row-2">
        <div class="field">
          <label for="playerokProxy">Прокси для PlayerOK</label>
          <span class="hint">Необязательно</span>
          <input id="playerokProxy" name="playerokProxy" type="text" value="${escapeHtml(cfg.playerok.api.proxy)}">
        </div>
        <div class="field">
          <label for="playerokUserAgent">User-Agent</label>
          <span class="hint">Необязательно</span>
          <input id="playerokUserAgent" name="playerokUserAgent" type="text" value="${escapeHtml(cfg.playerok.api.user_agent)}">
        </div>
      </div>
    </section>

    <section class="card">
      <h2>4. Модули автоматизации и безопасность</h2>
      <div class="checks">
        <label class="check-row"><input type="checkbox" id="autoRestoreSold" ${cfg.playerok.auto_restore_items.sold ? 'checked' : ''}><span>♻️ Автовосстановление проданных</span></label>
        <label class="check-row"><input type="checkbox" id="autoRestoreExpired" ${cfg.playerok.auto_restore_items.expired ? 'checked' : ''}><span>🕒 Автовосстановление истёкших</span></label>
        <label class="check-row"><input type="checkbox" id="autoCompleteEnabled" ${cfg.playerok.auto_complete_deals.enabled ? 'checked' : ''}><span>✅ Автоподтверждение сделок</span></label>
        <label class="check-row"><input type="checkbox" id="autoBumpEnabled" ${cfg.playerok.auto_bump_items.enabled ? 'checked' : ''}><span>⬆️ Автоподнятие товаров</span></label>
        <label class="check-row"><input type="checkbox" id="blacklistAutoRefund" ${cfg.playerok.blacklist.auto_refund ? 'checked' : ''}><span>🚫 Автовозврат покупателям из ЧС</span></label>
        <label class="check-row"><input type="checkbox" id="notificationsEnabled" ${cfg.playerok.notifications.enabled ? 'checked' : ''}><span>🔔 Уведомления в Telegram</span></label>
        <label class="check-row"><input type="checkbox" id="strictPluginIntegrity" ${cfg.plugins.strict_integrity ? 'checked' : ''}><span>🛡️ Строгая проверка SHA-256 плагинов</span></label>
        <label class="check-row"><input type="checkbox" id="webEnabled" ${cfg.web.enabled ? 'checked' : ''}><span>🌐 Включить веб-дашборд</span></label>
      </div>
      <div class="row-2" style="margin-top:14px;">
        <div class="field">
          <label for="webHost">Хост веб-дашборда</label>
          <span class="hint">По умолчанию 127.0.0.1 (для внешнего IP нужен токен)</span>
          <input id="webHost" name="webHost" type="text" value="${escapeHtml(cfg.web.host)}">
        </div>
        <div class="field">
          <label for="webPort">Порт веб-дашборда</label>
          <span id="port-hint" class="hint">Целое число от 0 до 65535</span>
          <input id="webPort" name="webPort" type="number" min="0" max="65535" value="${escapeHtml(cfg.web.port)}" aria-describedby="port-hint" data-error="port-error">
          <div id="port-error" class="error-msg"><span role="img" aria-label="Ошибка">❌</span> Укажите корректный номер порта (0–65535).</div>
        </div>
      </div>
      <div class="field">
        <label for="webToken">Токен веб-дашборда</label>
        <span class="hint">Хранится в .credentials.yaml (${cfg.web.token ? 'уже задан' : 'не задан'}).</span>
        <input id="webToken" name="webToken" type="password" autocomplete="off" placeholder="Оставьте пустым для локального доступа">
      </div>
    </section>

    <div class="actions">
      <button type="submit" class="primary">💾 Сохранить конфигурацию</button>
    </div>

    <div id="result-box" class="status-box" role="status" aria-live="polite"></div>
  </form>
</main>
<script>
(() => {
  const CSRF = ${JSON.stringify(this.csrfToken)};
  const form = document.getElementById('setup-form');
  const resultBox = document.getElementById('result-box');

  // Accessible ARIA sync with :user-invalid + single polite live region
  const announcer = document.createElement('div');
  announcer.setAttribute('aria-live', 'polite');
  announcer.classList.add('visually-hidden');
  document.body.append(announcer);
  let announceTimer;
  const flagged = new WeakSet();
  const announced = new WeakSet();

  const linkError = (el, shown) => {
    const errorId = el.dataset.error;
    if (!errorId) return;
    const ids = (el.getAttribute('aria-describedby') || '').split(/\\s+/).filter((id) => id && id !== errorId);
    if (shown) ids.push(errorId);
    if (ids.length) el.setAttribute('aria-describedby', ids.join(' '));
    else el.removeAttribute('aria-describedby');
  };

  const isFieldInvalid = (el) => {
    try { return el.matches(':user-invalid'); }
    catch { return el.classList.contains('user-invalid-fallback'); }
  };

  const syncAria = (el, announce = false) => {
    if (!el.matches?.('input, select, textarea')) return;
    const invalid = isFieldInvalid(el);
    if (invalid) {
      if (announce && !announced.has(el)) {
        const errNode = document.getElementById(el.dataset.error);
        if (errNode) {
          clearTimeout(announceTimer);
          announcer.textContent = '';
          announceTimer = setTimeout(() => { announcer.textContent = errNode.textContent.trim(); }, 500);
        }
        announced.add(el);
      }
      el.setAttribute('aria-invalid', 'true');
      linkError(el, true);
      flagged.add(el);
    } else if (flagged.has(el) || el.getAttribute('aria-invalid') !== 'true') {
      el.setAttribute('aria-invalid', 'false');
      linkError(el, false);
      flagged.delete(el);
      announced.delete(el);
    }
  };

  form.querySelectorAll('input, select, textarea').forEach((el) => syncAria(el));
  form.addEventListener('blur', (e) => {
    if (!CSS.supports('selector(:user-invalid)') && e.target.checkValidity) {
      e.target.classList.toggle('user-invalid-fallback', !e.target.validity.valid);
    }
    syncAria(e.target, true);
  }, true);
  form.addEventListener('input', (e) => { if (e.target.hasAttribute('aria-invalid')) syncAria(e.target); });
  form.addEventListener('change', (e) => syncAria(e.target, true), true);

  // Sync checkboxes when user clicks a preset card
  const PRESET_MAP = {
    quick: { autoRestoreSold: true, autoRestoreExpired: false, autoCompleteEnabled: false, autoBumpEnabled: false, blacklistAutoRefund: false, notificationsEnabled: true, strictPluginIntegrity: false, webEnabled: true },
    'full-shop': { autoRestoreSold: true, autoRestoreExpired: true, autoCompleteEnabled: true, autoBumpEnabled: true, blacklistAutoRefund: true, notificationsEnabled: true, strictPluginIntegrity: true, webEnabled: true },
    monitor: { autoRestoreSold: false, autoRestoreExpired: false, autoCompleteEnabled: false, autoBumpEnabled: false, blacklistAutoRefund: false, notificationsEnabled: true, strictPluginIntegrity: false, webEnabled: true },
  };
  form.querySelectorAll('input[name="preset"]').forEach((radio) => {
    radio.addEventListener('change', () => {
      const patch = PRESET_MAP[radio.value];
      if (!patch) return;
      for (const [id, checked] of Object.entries(patch)) {
        const box = document.getElementById(id);
        if (box) box.checked = checked;
      }
    });
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!form.checkValidity()) {
      const firstInvalid = form.querySelector(':invalid');
      form.querySelectorAll('input, textarea').forEach((el) => {
        if (!el.validity.valid) {
          el.classList.add('user-invalid-fallback');
          syncAria(el);
        }
      });
      firstInvalid?.focus();
      return;
    }

    const preset = form.querySelector('input[name="preset"]:checked')?.value || 'custom';
    const payload = {
      csrfToken: CSRF,
      input: {
        preset,
        profile: document.getElementById('profile').value.trim() || 'default',
        telegramToken: document.getElementById('telegramToken').value.trim() || undefined,
        telegramApiUrl: document.getElementById('telegramApiUrl').value.trim(),
        telegramProxy: document.getElementById('telegramProxy').value.trim(),
        playerokCookies: document.getElementById('playerokCookies').value.trim() || undefined,
        playerokProxy: document.getElementById('playerokProxy').value.trim(),
        playerokUserAgent: document.getElementById('playerokUserAgent').value.trim(),
        autoRestoreSold: document.getElementById('autoRestoreSold').checked,
        autoRestoreExpired: document.getElementById('autoRestoreExpired').checked,
        autoCompleteEnabled: document.getElementById('autoCompleteEnabled').checked,
        autoBumpEnabled: document.getElementById('autoBumpEnabled').checked,
        blacklistAutoRefund: document.getElementById('blacklistAutoRefund').checked,
        notificationsEnabled: document.getElementById('notificationsEnabled').checked,
        strictPluginIntegrity: document.getElementById('strictPluginIntegrity').checked,
        webEnabled: document.getElementById('webEnabled').checked,
        webHost: document.getElementById('webHost').value.trim() || '127.0.0.1',
        webPort: Number(document.getElementById('webPort').value || 8787),
        webToken: document.getElementById('webToken').value.trim() || undefined,
      },
    };

    const resp = await fetch('/api/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      resultBox.className = 'status-box err';
      resultBox.textContent = '❌ ' + (data.error || 'Не удалось сохранить настройки');
      return;
    }
    resultBox.className = 'status-box ok';
    const r = data.result;
    resultBox.innerHTML =
      '<strong>✅ Конфигурация сохранена!</strong><br>' +
      'Настройки: <code>' + r.settingsPath + '</code><br>' +
      'Секреты (0600): <code>' + r.credentialsPath + '</code><br>' +
      (r.profilePatchPath ? 'Профиль: <code>' + r.profilePatchPath + '</code><br>' : '') +
      'Одноразовый код владельца: <code>/start owner_' + r.ownerCode + '</code><br>' +
      'Запуск: <code>pkh start' + (r.profile !== 'default' ? ' --profile ' + r.profile : '') + '</code>';
  });
})();
</script>
</body>
</html>`;
  }
}

export type { SetupPresetId };
