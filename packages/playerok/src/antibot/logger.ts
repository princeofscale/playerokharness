/** Уровни, которые мосту действительно нужны; cordis `ctx.logger(...)` подходит без адаптера. */
export type AntibotLogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Структурный логгер antibot-слоя. Все методы опциональны: мост не должен падать
 * из-за того, что вызывающий передал урезанную реализацию или логгер с другой
 * сигнатурой (cordis Logger принимает `(format, ...params)`).
 */
export interface AntibotLogger {
  debug?(message: string): void;
  info?(message: string): void;
  warn?(message: string): void;
  error?(message: string): void;
}

/** Безопасный вызов логгера: ошибка в логгере не должна ломать сетевой путь. */
export function logAntibot(
  logger: AntibotLogger | undefined,
  level: AntibotLogLevel,
  message: string,
): void {
  if (!logger) return;
  try {
    switch (level) {
      case 'debug':
        logger.debug?.(message);
        break;
      case 'info':
        logger.info?.(message);
        break;
      case 'warn':
        logger.warn?.(message);
        break;
      case 'error':
        logger.error?.(message);
        break;
    }
  } catch {
    // логгер вызывающего кода не должен ломать HTTP-запрос
  }
}
