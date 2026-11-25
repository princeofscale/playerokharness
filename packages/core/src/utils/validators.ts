const COMMON_PASSWORDS = new Set([
  '123456', '1234567', '12345678', '123456789', 'password', 'qwerty',
  'admin', '123123', '111111', 'abc123', 'letmein', 'welcome',
  'monkey', 'login', 'root', 'pass', 'test', '000000', 'user',
  'qwerty123', 'iloveyou',
]);

export function escapeHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function stripHtml(text: string): string {
  return String(text ?? '').replace(/<[^>]+>/g, '');
}

export type CookieInputFormat = 'empty' | 'header-string' | 'cookie-editor-json' | 'curl';

export interface NormalizedCookieInput {
  cookies: string;
  userAgent?: string;
  format: CookieInputFormat;
  pairs: Record<string, string>;
}

function unquoteShellArg(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1).replace(/\\(["'\\])/g, '$1');
  }
  return trimmed;
}

function parseHeaderCookiePairs(rawHeader: string): Record<string, string> | null {
  const cleaned = rawHeader.trim().replace(/^cookie\s*:\s*/i, '').trim();
  if (!cleaned || !cleaned.includes('=')) return null;
  const pairs: Record<string, string> = {};
  for (const raw of cleaned.split(';')) {
    const part = raw.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) return null;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (!key || /\s/.test(key)) return null;
    pairs[key] = val;
  }
  return Object.keys(pairs).length > 0 ? pairs : null;
}

/**
 * Normalizes cookies pasted in any common format:
 * - Cookie-Editor -> Export -> Header String (`token=...; cf_clearance=...`)
 * - Raw `Cookie: ...` header copied from DevTools Network
 * - Cookie-Editor -> Export -> JSON (`[{"name":"token","value":"..."}]`)
 * - DevTools `Copy as cURL` (extracts both cookie header and User-Agent)
 */
export function normalizeCookieInput(rawInput: string): NormalizedCookieInput {
  const raw = String(rawInput ?? '').trim();
  if (!raw) {
    return { cookies: '', format: 'empty', pairs: {} };
  }

  // 1. Cookie-Editor JSON array export
  if (raw.startsWith('[') && raw.endsWith(']')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        const pairs: Record<string, string> = {};
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as { name?: unknown; value?: unknown };
          if (typeof rec.name === 'string' && rec.name.trim() && typeof rec.value === 'string') {
            pairs[rec.name.trim()] = rec.value.trim();
          }
        }
        const keys = Object.keys(pairs);
        if (keys.length > 0) {
          return {
            cookies: keys.map((k) => `${k}=${pairs[k]}`).join('; '),
            format: 'cookie-editor-json',
            pairs,
          };
        }
      }
    } catch {
      // Fall through to header string parsing
    }
  }

  // 2. DevTools "Copy as cURL" snippet
  if (/^curl(?:\.exe)?\s+/i.test(raw)) {
    const cookieMatch =
      raw.match(/(?:^|\s)(?:-b|--cookie)\s+('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/i) ??
      raw.match(/(?:^|\s)(?:-H|--header)\s+(['"])\s*cookie\s*:\s*([^'"]+)\1/i);
    const uaMatch =
      raw.match(/(?:^|\s)(?:-H|--header)\s+(['"])\s*user-agent\s*:\s*([^'"]+)\1/i) ??
      raw.match(/(?:^|\s)(?:-A|--user-agent)\s+('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")/i);

    const rawCookieVal = cookieMatch
      ? cookieMatch.length >= 3 && cookieMatch[2]
        ? cookieMatch[2].trim()
        : unquoteShellArg(cookieMatch[1] ?? '')
      : '';
    const userAgent = uaMatch
      ? (uaMatch.length >= 3 && uaMatch[2]
          ? uaMatch[2].trim()
          : unquoteShellArg(uaMatch[1] ?? '')
        ).trim() || undefined
      : undefined;

    const pairs = parseHeaderCookiePairs(rawCookieVal);
    if (pairs) {
      return {
        cookies: Object.entries(pairs)
          .map(([k, v]) => `${k}=${v}`)
          .join('; '),
        userAgent,
        format: 'curl',
        pairs,
      };
    }
  }

  // 3. Standard Cookie-Editor Header String or raw `Cookie: ...` header
  const pairs = parseHeaderCookiePairs(raw);
  if (pairs) {
    return {
      cookies: Object.entries(pairs)
        .map(([k, v]) => `${k}=${v}`)
        .join('; '),
      format: 'header-string',
      pairs,
    };
  }

  return { cookies: '', format: 'empty', pairs: {} };
}

export function isCookiesValid(cookieStr: string): boolean {
  const normalized = normalizeCookieInput(cookieStr);
  return Object.keys(normalized.pairs).length > 0;
}

export function parseCookieString(cookieStr: string): Record<string, string> {
  return normalizeCookieInput(cookieStr).pairs;
}

export function isUserAgentValid(ua: string): boolean {
  if (!ua || ua.length < 10 || ua.length > 512) return false;
  return /^[\x20-\x7E]+$/.test(ua);
}

export function isProxyValid(proxy: string): boolean {
  const ip = '(?:25[0-5]|2[0-4]\\d|1\\d{2}|[1-9]?\\d)';
  const ipPort = new RegExp(`^${ip}\\.${ip}\\.${ip}\\.${ip}:(\\d+)$`);
  const authIpPort = new RegExp(`^[^:@]+:[^:@]+@${ip}\\.${ip}\\.${ip}\\.${ip}:(\\d+)$`);
  const match = proxy.match(ipPort) || proxy.match(authIpPort);
  if (!match) return false;
  const port = Number(match[1]);
  return port >= 1 && port <= 65535;
}

export function isTgTokenValid(token: string): boolean {
  return /^\d{7,12}:[A-Za-z0-9_-]{35}$/.test(token);
}

export function normalizeCustomApiUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  const withProto = trimmed.startsWith('http://') || trimmed.startsWith('https://')
    ? trimmed
    : `https://${trimmed}`;
  return withProto.replace(/\/+$/, '');
}

export function isPasswordValid(password: string): boolean {
  if (password.length < 6 || password.length > 64) return false;
  return !COMMON_PASSWORDS.has(password.toLowerCase());
}

export function maskProxy(proxy: string): string {
  if (!proxy) return '';
  let user = '';
  let hostPort = proxy;
  if (proxy.includes('@')) {
    const [auth, hp] = proxy.split('@');
    user = auth.split(':')[0] || '';
    hostPort = hp || '';
  }
  const [ip = '', port = ''] = hostPort.split(':');
  const maskedIp = ip
    .split('.')
    .map((part, idx) => (idx >= 2 ? '*'.repeat(part.length) : part))
    .join('.');
  const maskedPort = port.length > 3 ? `${port.slice(0, 3)}**` : port;
  return `${maskedIp}:${maskedPort}${user ? ` (user ${user.slice(0, 3)}*****)` : ''}`;
}
