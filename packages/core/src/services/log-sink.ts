import fs from 'node:fs';
import path from 'node:path';
import { Context, Service, type Message } from 'cordis';
import pino, { type Logger as PinoLogger } from 'pino';
import type { StorageService } from './storage.js';

export interface LogSinkConfig {
  silentConsole?: boolean;
  logFileRelativePath?: string;
  format?: 'text' | 'json';
}

const LEVEL_LABELS: Record<string, string> = {
  error: 'ERROR',
  warn: 'WARN ',
  info: 'INFO ',
  debug: 'DEBUG',
};

const LEVEL_ICONS: Record<string, string> = {
  error: '✖',
  warn: '▲',
  info: '●',
  debug: '·',
};

const LEVEL_COLORS: Record<string, string> = {
  error: '\x1b[1;91m',
  warn: '\x1b[1;93m',
  info: '\x1b[1;96m',
  debug: '\x1b[90m',
};

const SCOPE_LABELS: Record<string, string> = {
  pkh: 'Система',
  playerok: 'PlayerOK',
  webDashboard: 'Веб-панель',
  'automation.bump': 'Поднятие',
  'automation.restore': 'Восстановление',
  'automation.delivery': 'Автовыдача',
  'automation.complete': 'Автоподтв.',
  'automation.withdrawal': 'Автовывод',
  'automation.messages': 'Сообщения',
  'automation.blacklist': 'Чёрный список',
  'automation.notifications': 'Уведомления',
  'automation.orders': 'Заказы',
  retryQueue: 'Очередь',
  analytics: 'Аналитика',
  config: 'Конфиг',
  telegram: 'Telegram',
  plugins: 'Плагины',
  audit: 'Аудит',
  updater: 'Обновления',
};

const SCOPE_COLORS: Record<string, string> = {
  'automation.bump': '\x1b[92m',
  'automation.restore': '\x1b[95m',
  'automation.delivery': '\x1b[92m',
  retryQueue: '\x1b[33m',
  playerok: '\x1b[94m',
  webDashboard: '\x1b[36m',
};

const DIM = '\x1b[90m';
const BOLD_WHITE = '\x1b[97m';
const RESET = '\x1b[0m';

/**
 * Redacts Telegram bot tokens, session cookies, Bearer tokens, and inline passwords
 * so secrets are never written to console output or log files.
 */
const SECRET_KEY = '(?:token|__ddg5_|session|password|cookies?|authorization)';

// Quoted / JSON position: {"cookies":"token=abc; __ddg5_=xyz"}. The bare key=value rule
// below cannot match it (the value starts with a quote), so cookies in object positions
// used to reach the log file verbatim.
const QUOTED_DOUBLE_RE = new RegExp(
  `("?\\b${SECRET_KEY}"?\\s*[:=]\\s*)"(?:[^"\\\\\\n]|\\\\.)*"`,
  'gi',
);
const QUOTED_SINGLE_RE = new RegExp(
  `(\\b${SECRET_KEY}\\s*[:=]\\s*)'(?:[^'\\\\\\n]|\\\\.)*'`,
  'gi',
);
const BARE_SECRET_RE = new RegExp(`(\\b${SECRET_KEY}\\s*[:=]\\s*)([^\\s;,"'}]+)`, 'gi');

export function redactSecrets(input: string): string {
  return input
    .replace(/\b\d{7,12}:[A-Za-z0-9_-]{35}\b/g, '[REDACTED_TG_TOKEN]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]')
    .replace(/((?:https?|socks[45]?):\/\/[^:@/\s]+:)([^@/\s]+)@/gi, '$1[REDACTED]@')
    .replace(QUOTED_DOUBLE_RE, '$1"[REDACTED]"')
    .replace(QUOTED_SINGLE_RE, "$1'[REDACTED]'")
    .replace(BARE_SECRET_RE, '$1[REDACTED]');
}

function formatArgs(args: unknown[]): string {
  const raw = args
    .map((arg) => {
      if (arg instanceof Error) return arg.stack || arg.message;
      if (typeof arg === 'string') return arg;
      try {
        return JSON.stringify(arg);
      } catch {
        return String(arg);
      }
    })
    .join(' ');
  return redactSecrets(raw);
}

function formatTimestamp(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatShortTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatPrettyConsoleLine(ts: number, type: string, scope: string, text: string): string {
  const time = formatShortTime(ts);
  const icon = LEVEL_ICONS[type] ?? '●';
  const label = LEVEL_LABELS[type] ?? type.toUpperCase().padEnd(5);
  const levelColor = LEVEL_COLORS[type] ?? '';
  const friendlyScope = SCOPE_LABELS[scope] ?? scope;
  const scopeColor = SCOPE_COLORS[scope] ?? '\x1b[37m';
  const paddedScope = friendlyScope.padEnd(14);
  const msgColor = type === 'error' ? '\x1b[91m' : type === 'warn' ? '\x1b[33m' : type === 'debug' ? DIM : BOLD_WHITE;
  return `${DIM}${time}${RESET} ${levelColor}${icon} ${label}${RESET} ${scopeColor}${paddedScope}${RESET} ${DIM}│${RESET} ${msgColor}${text}${RESET}`;
}

export class LogSinkService extends Service {
  static provide = 'logSink';
  static inject = ['storage'];

  public readonly logFilePath: string;
  private readonly silentConsole: boolean;
  private readonly explicitFormat?: 'text' | 'json';
  private readonly pinoLogger: PinoLogger;
  private lastJsonLine = '';

  constructor(ctx: Context, config: LogSinkConfig = {}) {
    super(ctx, 'logSink');
    const storage = ctx.storage as StorageService;
    this.logFilePath = storage.resolvePath(config.logFileRelativePath ?? 'logs/latest.log');
    this.silentConsole = Boolean(config.silentConsole);
    this.explicitFormat = config.format;
    fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });

    this.pinoLogger = pino(
      {
        level: 'debug',
        base: undefined,
        timestamp: pino.stdTimeFunctions.isoTime,
      },
      {
        write: (line: string) => {
          this.lastJsonLine = line.trimEnd();
          if (!this.silentConsole) {
            if (process.stdout.isTTY && process.env.PKH_LOG_RAW_JSON !== '1') {
              try {
                const parsed = JSON.parse(line) as {
                  level?: number;
                  time?: string | number;
                  scope?: string;
                  msg?: string;
                };
                const type =
                  (parsed.level ?? 30) >= 50
                    ? 'error'
                    : (parsed.level ?? 30) >= 40
                      ? 'warn'
                      : (parsed.level ?? 30) < 30
                        ? 'debug'
                        : 'info';
                const ts = parsed.time ? Date.parse(String(parsed.time)) || Date.now() : Date.now();
                process.stdout.write(
                  `${formatPrettyConsoleLine(ts, type, parsed.scope || 'pkh', parsed.msg || '')}\n`,
                );
              } catch {
                process.stdout.write(line);
              }
            } else {
              process.stdout.write(line);
            }
          }
          try {
            fs.appendFileSync(this.logFilePath, line, 'utf8');
          } catch {
            // avoid recursive logging on fs failure
          }
        },
      },
    );

    ctx.logger.exporter({
      colors: false,
      export: (message: Message) => {
        this.handleMessage(message);
      },
    });

    ctx.effect(() => {
      const timer = setInterval(() => this.enforceMaxFileSize(), 30_000);
      timer.unref?.();
      return () => clearInterval(timer);
    }, 'logSink:maxSizeGuard');
  }

  private isJsonFormat(): boolean {
    if (this.explicitFormat) return this.explicitFormat === 'json';
    if (process.env.PKH_LOG_FORMAT === 'json') return true;
    try {
      return this.ctx.storage.getConfig().logs.format === 'json';
    } catch {
      return false;
    }
  }

  public getLastJsonLine(): string {
    return this.lastJsonLine;
  }

  private handleMessage(message: Message): void {
    const scope = message.name || 'pkh';
    const text = formatArgs(message.args);

    if (this.isJsonFormat()) {
      const level =
        message.type === 'error' || message.type === 'warn' || message.type === 'debug'
          ? message.type
          : 'info';
      this.pinoLogger[level]({ scope }, text);
      return;
    }

    const ts = formatTimestamp(message.ts);
    const label = LEVEL_LABELS[message.type] ?? message.type.toUpperCase();
    const friendlyScope = SCOPE_LABELS[scope] ?? scope;

    const plainLine = `[${ts}] [${label}] [${friendlyScope}] ${text}`;

    if (!this.silentConsole) {
      const coloredLine = formatPrettyConsoleLine(message.ts, message.type, scope, text);
      if (message.type === 'error') {
        console.error(coloredLine);
      } else if (message.type === 'warn') {
        console.warn(coloredLine);
      } else {
        console.log(coloredLine);
      }
    }

    try {
      fs.appendFileSync(this.logFilePath, `${plainLine}\n`, 'utf8');
    } catch {
      // avoid recursive logging on fs failure
    }
  }

  /** Number of rotated files kept next to the live log (latest.log.1, latest.log.2). */
  public static readonly ARCHIVES = 2;

  public enforceMaxFileSize(): void {
    try {
      if (!fs.existsSync(this.logFilePath)) return;
      const stats = fs.statSync(this.logFilePath);
      const sizeMb = stats.size / (1024 * 1024);
      const maxMb = this.ctx.storage.getConfig().logs.max_file_size;
      if (sizeMb > maxMb) this.rotate();
    } catch {
      // ignore
    }
  }

  /**
   * Rotates latest.log -> latest.log.1 (shifting older archives) instead of truncating.
   * The old behaviour destroyed the whole log right before the moment an operator
   * needs it — the crash evidence was deleted by the cleanup itself.
   */
  public rotate(): void {
    try {
      for (let index = LogSinkService.ARCHIVES; index >= 1; index -= 1) {
        const source = index === 1 ? this.logFilePath : `${this.logFilePath}.${index - 1}`;
        const target = `${this.logFilePath}.${index}`;
        if (!fs.existsSync(source)) continue;
        fs.renameSync(source, target);
      }
      fs.writeFileSync(this.logFilePath, '', 'utf8');
    } catch {
      // ignore
    }
  }

  public getRecentLines(limit = 50): string[] {
    return this.readTailLines(limit).slice(-limit);
  }

  /**
   * Reads only the tail of the log instead of the whole file: the size guard allows
   * multi-megabyte logs, and the Telegram panel asks for 40 lines on every refresh.
   */
  private readTailLines(limit: number): string[] {
    const maxTailBytes = Math.max(64 * 1024, limit * 512);
    try {
      if (!fs.existsSync(this.logFilePath)) return [];
      const fd = fs.openSync(this.logFilePath, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const start = Math.max(0, size - maxTailBytes);
        const length = size - start;
        if (length <= 0) return [];
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, start);
        const text = buffer.toString('utf8');
        const lines = text.split('\n');
        // Drop a possibly half-read first line when the tail did not start at offset 0.
        if (start > 0) lines.shift();
        return lines.filter(Boolean);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return [];
    }
  }

  public clearLogs(): void {
    try {
      fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
      fs.writeFileSync(this.logFilePath, '', 'utf8');
    } catch {
      // ignore
    }
  }
}
