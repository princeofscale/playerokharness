import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  AccessService,
  Context,
  isCookiesValid,
  isProxyValid,
  isTgTokenValid,
  normalizeCookieInput,
  StorageService,
} from '@pkh/core';
import { SetupConnectionTester } from './connection-tester.js';
import { SetupPresetCatalog, type SetupFormInput } from './presets.js';
import { renderWebSetupStudio } from './web-setup-render.js';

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

let cachedMotionJs: string | null = null;

function loadMotionBundle(): string {
  if (cachedMotionJs !== null) return cachedMotionJs;
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve('motion/package.json');
    const bundlePath = path.join(path.dirname(pkgPath), 'dist', 'motion.js');
    cachedMotionJs = fs.readFileSync(bundlePath, 'utf8');
  } catch {
    cachedMotionJs = '/* motion.dev bundle unavailable */\n';
  }
  return cachedMotionJs;
}

/**
 * Localhost browser-based interactive Setup Studio (`pkh setup --mode web`).
 *
 * Serves the modern 5-step UI (`renderWebSetupStudio`), local `motion.dev` runtime
 * (`/assets/motion.js`), live read-only validation endpoints (`POST /api/test-cookies`
 * and `POST /api/test-telegram`), and CSRF-protected persistence (`POST /api/save`).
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

  private async withCoreContext<T>(fn: (ctx: Context) => Promise<T> | T): Promise<T> {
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
    const pathname = (req.url ?? '/').split('?')[0];

    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');

    try {
      if (req.method === 'GET' && pathname === '/assets/motion.js') {
        res.setHeader('Cache-Control', 'public, max-age=86400');
        this.send(res, 200, 'application/javascript; charset=utf-8', loadMotionBundle());
        return;
      }

      res.setHeader('Cache-Control', 'no-store');

      if (req.method === 'GET' && pathname === '/') {
        const nonce = crypto.randomBytes(16).toString('base64');
        res.setHeader(
          'Content-Security-Policy',
          `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'self' 'nonce-${nonce}'; connect-src 'self'`,
        );
        const snapshot = await this.withCoreContext((ctx) => ({
          config: ctx.storage.getConfig(),
          profiles: ctx.storage.configManager.profiles.listProfiles(),
          activeProfile: ctx.storage.configManager.activeProfile ?? 'default',
        }));
        const html = renderWebSetupStudio({
          config: snapshot.config,
          activeProfile: snapshot.activeProfile,
          profiles: snapshot.profiles,
          csrfToken: this.csrfToken,
          nonce,
        });
        this.send(res, 200, 'text/html; charset=utf-8', html);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/test-cookies') {
        const rawBody = await this.readBody(req, 64 * 1024);
        const body = JSON.parse(rawBody) as {
          csrfToken?: string;
          cookies?: string;
          proxy?: string;
          userAgent?: string;
        };
        if (!body.csrfToken || body.csrfToken !== this.csrfToken) {
          this.sendJson(res, 403, { ok: false, error: 'Недействительный CSRF-токен сессии' });
          return;
        }
        // If input is empty, fall back to already stored cookies so the user can test saved config too
        let cookies = body.cookies?.trim() ?? '';
        let proxy = body.proxy?.trim() ?? '';
        let userAgent = body.userAgent?.trim() ?? '';
        if (!cookies) {
          const stored = await this.withCoreContext((ctx) => ctx.storage.getConfig());
          cookies = stored.playerok.api.cookies;
          if (!proxy) proxy = stored.playerok.api.proxy;
          if (!userAgent) userAgent = stored.playerok.api.user_agent;
        }
        const result = await SetupConnectionTester.testPlayerokCookies({
          cookies,
          proxy: proxy || undefined,
          userAgent: userAgent || undefined,
        });
        this.sendJson(res, 200, result);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/test-telegram') {
        const rawBody = await this.readBody(req, 32 * 1024);
        const body = JSON.parse(rawBody) as {
          csrfToken?: string;
          token?: string;
          customApiUrl?: string;
        };
        if (!body.csrfToken || body.csrfToken !== this.csrfToken) {
          this.sendJson(res, 403, { ok: false, error: 'Недействительный CSRF-токен сессии' });
          return;
        }
        let token = body.token?.trim() ?? '';
        let customApiUrl = body.customApiUrl?.trim() ?? '';
        if (!token) {
          const stored = await this.withCoreContext((ctx) => ctx.storage.getConfig());
          token = stored.telegram.api.token;
          if (!customApiUrl) customApiUrl = stored.telegram.api.custom_api_url;
        }
        const result = await SetupConnectionTester.testTelegramToken({
          token,
          customApiUrl: customApiUrl || undefined,
        });
        this.sendJson(res, 200, result);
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

        const sanitizedInput: SetupFormInput = { ...input };
        if (sanitizedInput.playerokCookies?.trim()) {
          const normalized = normalizeCookieInput(sanitizedInput.playerokCookies);
          sanitizedInput.playerokCookies = normalized.cookies;
          if (!sanitizedInput.playerokUserAgent?.trim() && normalized.userAgent) {
            sanitizedInput.playerokUserAgent = normalized.userAgent;
          }
        }

        const result = await this.withCoreContext((ctx) => {
          const applied = SetupPresetCatalog.applyToStorage(ctx.storage, sanitizedInput);
          const ownerCode = ctx.access.getOwnerCode();
          return {
            settingsPath: applied.settingsPath,
            credentialsPath: applied.credentialsPath,
            profilePatchPath: applied.profilePatchPath,
            ownerCode,
            profile: sanitizedInput.profile?.trim() || 'default',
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
}
