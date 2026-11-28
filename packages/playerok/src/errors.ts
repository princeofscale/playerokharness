export class PlayerokError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlayerokError';
  }
}

export class UnauthorizedError extends PlayerokError {
  constructor(message = 'Сессия PlayerOK не авторизована или истекла') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class BotCheckDetectedError extends PlayerokError {
  constructor(
    message = 'PlayerOK вернул антибот-проверку (Cloudflare/DDoS-Guard): обход через curl_cffi недоступен или не сработал; проверьте python/curl_cffi и playerok.api.antibot.mode',
  ) {
    super(message);
    this.name = 'BotCheckDetectedError';
  }
}

export class RequestFailedError extends PlayerokError {
  public readonly statusCode: number;
  public readonly responseBody?: string;

  constructor(statusCode: number, message: string, responseBody?: string) {
    super(message);
    this.name = 'RequestFailedError';
    this.statusCode = statusCode;
    this.responseBody = responseBody;
  }
}

/**
 * Локальный python-sidecar (pokshield / curl_cffi) не запустился, не ответил
 * или ответил не по протоколу. Транспорт в этом случае деградирует к прямому
 * HTTP и пробрасывает исходную ошибку PlayerOK.
 */
export class AntibotUnavailableError extends PlayerokError {
  constructor(message: string) {
    super(message);
    this.name = 'AntibotUnavailableError';
  }
}

export class AccountBlockedError extends PlayerokError {
  public readonly reason?: string | null;

  constructor(reason?: string | null) {
    super(`Аккаунт PlayerOK заблокирован${reason ? `: ${reason}` : ''}`);
    this.name = 'AccountBlockedError';
    this.reason = reason;
  }
}
