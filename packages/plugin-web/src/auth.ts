import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const TOKEN_COOKIE_NAME = 'pkh_web_token';
/** Lifetime of a token minted by {@link WebAuthManager.mintAccessToken}: one click, ten minutes. */
export const ACCESS_TOKEN_TTL_MS = 10 * 60 * 1000;
/** Hard cap on minted-but-unused tokens, so a chatty button cannot grow the map without limit. */
export const MAX_ACCESS_TOKENS = 50;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

/** Constant-time comparison so a wrong token cannot be guessed byte by byte. */
export function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, 'utf8');
  const rightBytes = Buffer.from(right, 'utf8');
  if (leftBytes.length !== rightBytes.length) {
    crypto.timingSafeEqual(leftBytes, leftBytes);
    return false;
  }
  return crypto.timingSafeEqual(leftBytes, rightBytes);
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!header) return cookies;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    if (name.length === 0) continue;
    const raw = part.slice(separator + 1).trim();
    try {
      cookies[name] = decodeURIComponent(raw);
    } catch {
      cookies[name] = raw;
    }
  }
  return cookies;
}

export function isSecureRequest(req: IncomingMessage): boolean {
  if ((req.socket as { encrypted?: boolean } | undefined)?.encrypted) return true;
  const forwarded = req.headers['x-forwarded-proto'];
  if (typeof forwarded === 'string') {
    return forwarded.split(',')[0]?.trim().toLowerCase() === 'https';
  }
  return false;
}

export interface AuthEvaluation {
  authorized: boolean;
  setCookie?: string;
}

/**
 * Encapsulates Web Dashboard authentication: shared token, single-use minted tokens
 * (for Telegram buttons), constant-time verification, and secure cookie construction.
 */
export class WebAuthManager {
  private readonly accessTokens = new Map<string, number>();

  constructor(
    public readonly token: string,
    private readonly forceSecureCookie: boolean,
  ) {}

  public get accessTokenCount(): number {
    return this.accessTokens.size;
  }

  public clearMintedTokens(): void {
    this.accessTokens.clear();
  }

  public mintAccessToken(ttlMs: number = ACCESS_TOKEN_TTL_MS): string {
    const now = Date.now();
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? Math.floor(ttlMs) : ACCESS_TOKEN_TTL_MS;
    this.pruneAccessTokens(now);
    while (this.accessTokens.size >= MAX_ACCESS_TOKENS) {
      const oldest = this.accessTokens.keys().next();
      if (oldest.done) break;
      this.accessTokens.delete(oldest.value);
    }
    const minted = crypto.randomBytes(24).toString('base64url');
    this.accessTokens.set(minted, now + ttl);
    return minted;
  }

  public evaluateRequest(req: IncomingMessage, url: URL): AuthEvaluation {
    const queryToken = url.searchParams.get('token');
    const authorizedByQuery =
      this.token.length > 0 && queryToken !== null && safeEqual(queryToken, this.token);
    const authorizedByMinted = !authorizedByQuery && this.consumeAccessToken(queryToken);

    if (!authorizedByQuery && !authorizedByMinted && !this.hasValidCookie(req)) {
      return { authorized: false };
    }

    const useSecure = this.forceSecureCookie || isSecureRequest(req);
    if (authorizedByQuery) {
      return { authorized: true, setCookie: this.buildTokenCookie(useSecure) };
    }
    if (authorizedByMinted && this.token.length > 0) {
      return { authorized: true, setCookie: this.buildSessionTokenCookie(useSecure) };
    }
    return { authorized: true };
  }

  private hasValidCookie(req: IncomingMessage): boolean {
    if (this.token.length === 0) return true;
    const cookieToken = parseCookies(req.headers.cookie)[TOKEN_COOKIE_NAME];
    return cookieToken !== undefined && safeEqual(cookieToken, this.token);
  }

  private buildTokenCookie(secure: boolean): string {
    return `${TOKEN_COOKIE_NAME}=${encodeURIComponent(this.token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800${secure ? '; Secure' : ''}`;
  }

  private buildSessionTokenCookie(secure: boolean): string {
    return `${TOKEN_COOKIE_NAME}=${encodeURIComponent(this.token)}; HttpOnly; SameSite=Lax; Path=/${secure ? '; Secure' : ''}`;
  }

  private pruneAccessTokens(now: number): void {
    for (const [token, expiresAt] of this.accessTokens) {
      if (expiresAt <= now) this.accessTokens.delete(token);
    }
  }

  private consumeAccessToken(candidate: string | null): boolean {
    if (candidate === null || candidate.length === 0) return false;
    const now = Date.now();
    this.pruneAccessTokens(now);
    const expiresAt = this.accessTokens.get(candidate);
    if (expiresAt === undefined) return false;
    this.accessTokens.delete(candidate);
    return expiresAt > now;
  }
}
