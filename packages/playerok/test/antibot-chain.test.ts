import { describe, expect, it } from 'vitest';
import {
  AntibotChain,
  AntibotUnavailableError,
  BotCheckDetectedError,
  CHAIN_COOLDOWN_BASE_MS,
  CHAIN_COOLDOWN_MAX_MS,
  DEFAULT_ANTIBOT_PROVIDERS,
  DEFAULT_PAGE_ORIGIN,
  HttpDriverProvider,
  isBinaryRequestBody,
  isNetworkError,
  isSameOrigin,
  parseProviderList,
  resolveProviderOrder,
  type AntibotProvider,
  type AntibotProviderFamily,
  type AntibotProviderHealth,
  type HttpDriver,
} from '@pkh/adapter';

// --- фейковые провайдеры и часы -------------------------------------------

/** Исход одной попытки: успех, контрактные ошибки, сетевая ошибка или готовая ошибка. */
type FakeOutcome = 'ok' | 'challenge' | 'unavailable' | 'network' | Error;

interface FakeProviderOptions {
  name: string;
  supportsBinary?: boolean;
  supportsCrossOrigin?: boolean;
  /** Очередь исходов; исчерпалась — провайдер отвечает успехом. */
  outcomes?: FakeOutcome[];
  /** Что вернёт warmup(); по умолчанию true. */
  warmupReady?: boolean;
  /** Задержка перед исходом, мс; прерывается сигналом попытки. */
  delayMs?: number;
  /** Не чтить сигнал попытки: имитация провайдера, который свой abort игнорирует. */
  ignoreSignal?: boolean;
}

/** AntibotProvider без сети: считает вызовы, ведёт health и отдаёт заданные исходы. */
class FakeProvider implements AntibotProvider {
  public readonly name: string;
  public readonly family: AntibotProviderFamily = 'http';
  public readonly supportsBinary: boolean;
  public readonly supportsCrossOrigin: boolean;
  public readonly calls: Array<{ url: string; init: RequestInit }> = [];
  public warmupCalls = 0;
  public closeCalls = 0;
  public resetCalls = 0;

  private readonly queue: FakeOutcome[];
  private readonly delayMs: number;
  private readonly ignoreSignal: boolean;
  private warmupReady: boolean;
  private readonly stats: AntibotProviderHealth = {
    available: true,
    cooldownUntil: null,
    lastError: null,
    lastSuccessAt: null,
    attempts: 0,
    successes: 0,
    challenges: 0,
    failures: 0,
  };

  constructor(options: FakeProviderOptions) {
    this.name = options.name;
    this.supportsBinary = options.supportsBinary ?? true;
    this.supportsCrossOrigin = options.supportsCrossOrigin ?? true;
    this.queue = [...(options.outcomes ?? [])];
    this.delayMs = options.delayMs ?? 0;
    this.ignoreSignal = options.ignoreSignal ?? false;
    this.warmupReady = options.warmupReady ?? true;
  }

  public setOutcomes(...outcomes: FakeOutcome[]): void {
    this.queue.length = 0;
    this.queue.push(...outcomes);
  }

  public async send(url: string, init: RequestInit = {}): Promise<Response> {
    this.calls.push({ url, init });
    this.stats.attempts += 1;
    if (this.delayMs > 0) {
      await delayOutcome(this.delayMs, this.ignoreSignal ? null : init.signal);
    }
    const outcome = this.queue.length > 0 ? (this.queue.shift() as FakeOutcome) : 'ok';
    if (outcome === 'ok') {
      this.stats.successes += 1;
      this.stats.lastSuccessAt = Date.now();
      this.stats.lastError = null;
      return new Response('{"data":{"viewer":null}}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    this.stats.lastError = `фейковый отказ (${outcome})`;
    if (outcome === 'challenge') {
      this.stats.challenges += 1;
      throw new BotCheckDetectedError(`фейковый challenge от ${this.name}`);
    }
    if (outcome === 'unavailable') {
      this.stats.failures += 1;
      throw new AntibotUnavailableError(`фейковый отказ от ${this.name}`);
    }
    if (outcome === 'network') {
      this.stats.failures += 1;
      throw Object.assign(new TypeError('fetch failed'), {
        cause: { code: 'ECONNRESET', message: 'socket hang up' },
      });
    }
    throw outcome;
  }

  public health(): AntibotProviderHealth {
    return { ...this.stats };
  }

  public async warmup(): Promise<boolean> {
    this.warmupCalls += 1;
    return this.warmupReady;
  }

  public async reset(): Promise<void> {
    this.resetCalls += 1;
  }

  public async close(): Promise<void> {
    this.closeCalls += 1;
  }
}

/** Управляемые часы: цепочка не должна зависеть от реального времени в тестах. */
function createClock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

const GRAPHQL_URL = `${DEFAULT_PAGE_ORIGIN}/graphql`;

/** Пауза, которая обрывается сигналом попытки (эмуляция таймаута бюджета). */
function delayOutcome(ms: number, signal: AbortSignal | null | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      const error = new Error('попытка отменена');
      error.name = 'AbortError';
      reject(error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (!signal) return;
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function createChain(
  providers: AntibotProvider[],
  options: { now?: () => number; maxAttempts?: number; requestTimeoutMs?: number | null } = {},
): AntibotChain {
  return new AntibotChain({
    providers,
    pageOrigin: DEFAULT_PAGE_ORIGIN,
    now: options.now ?? (() => 1_000_000),
    // Джиттер выключаем: 0.5 даёт ровно базовую задержку, тесты не «мигают».
    random: () => 0.5,
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.requestTimeoutMs !== undefined
      ? { requestTimeoutMs: options.requestTimeoutMs }
      : {}),
  });
}

// --- порядок провайдеров --------------------------------------------------

describe('antibot chain: порядок провайдеров', () => {
  it('по умолчанию curl-cffi → browser → direct, env и опции переопределяют', () => {
    expect(resolveProviderOrder({ env: {} })).toEqual([...DEFAULT_ANTIBOT_PROVIDERS]);
    expect(resolveProviderOrder({ providers: ['browser', 'curl-cffi'], env: {} })).toEqual([
      'browser',
      'curl-cffi',
    ]);
    expect(
      resolveProviderOrder({ env: { PKH_ANTIBOT_PROVIDERS: ' direct , Browser ' } }),
    ).toEqual(['direct', 'browser']);
    expect(parseProviderList('curl-cffi,,direct, curl-cffi ')).toEqual(['curl-cffi', 'direct']);
    expect(parseProviderList(undefined)).toEqual([]);
  });

  it('flaresolverr добавляется по адресу или явному списку, но не против enabled:false', () => {
    expect(
      resolveProviderOrder({ env: { PKH_ANTIBOT_FLARESOLVERR_URL: 'http://solver:8191' } }),
    ).toEqual(['curl-cffi', 'browser', 'direct', 'flaresolverr']);
    expect(resolveProviderOrder({ providers: ['flaresolverr', 'direct'], env: {} })).toEqual([
      'flaresolverr',
      'direct',
    ]);
    expect(
      resolveProviderOrder({
        providers: ['curl-cffi'],
        env: { PKH_ANTIBOT_FLARESOLVERR_URL: 'http://solver:8191' },
        flaresolverr: { enabled: false },
      }),
    ).toEqual(['curl-cffi']);
    expect(
      resolveProviderOrder({
        providers: ['flaresolverr', 'direct'],
        env: {},
        flaresolverr: { enabled: false },
      }),
    ).toEqual(['direct']);
  });
});

// --- ротация --------------------------------------------------------------

describe('antibot chain: ротация', () => {
  it('на challenge переходит к следующему провайдеру и запоминает успешного', async () => {
    const clock = createClock();
    const first = new FakeProvider({ name: 'curl-cffi', outcomes: ['challenge'] });
    const second = new FakeProvider({ name: 'browser' });
    const chain = createChain([first, second], { now: clock.now });

    const response = await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    expect(response.status).toBe(200);
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(chain.lastProvider).toBe('browser');

    const snapshot = chain.snapshot();
    expect(snapshot).toHaveLength(2);
    expect(snapshot[0].challenges).toBe(1);
    expect(snapshot[0].available).toBe(false);
    expect(snapshot[0].cooldownUntil).toBe(clock.now() + CHAIN_COOLDOWN_BASE_MS);
    expect(snapshot[1].successes).toBe(1);
    expect(snapshot[1].available).toBe(true);
  });

  it('после успеха пробует успешного провайдера первым (sticky) и не трогает кулдаун', async () => {
    const clock = createClock();
    const challenged = new FakeProvider({ name: 'curl-cffi', outcomes: ['challenge'] });
    const winner = new FakeProvider({ name: 'browser' });
    const chain = createChain([challenged, winner], { now: clock.now });

    await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    expect(winner.calls).toHaveLength(1);

    // Кулдаун первого истёк: порядок всё равно sticky — browser первым.
    clock.advance(CHAIN_COOLDOWN_BASE_MS + 1_000);
    await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    expect(winner.calls).toHaveLength(2);
    expect(challenged.calls).toHaveLength(1);
    expect(chain.lastProvider).toBe('browser');
  });

  it('прямой HTTP не закрепляется первым: его ответ не доказывает проход антибота', async () => {
    const clock = createClock();
    const bypass = new FakeProvider({ name: 'curl-cffi', outcomes: ['challenge'] });
    const fallback = new FakeProvider({ name: 'direct' });
    const chain = new AntibotChain({
      providers: [bypass, fallback],
      pageOrigin: DEFAULT_PAGE_ORIGIN,
      now: clock.now,
      random: () => 0.5,
      nonStickyProviders: ['direct'],
    });

    await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    expect(chain.lastProvider).toBe('direct');

    // Кулдаун curl-cffi истёк — цепочка обязана снова начать с него,
    // а не залипнуть на «прямом» провайдере, который просто вернул 403.
    clock.advance(CHAIN_COOLDOWN_BASE_MS + 1);
    await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    expect(bypass.calls).toHaveLength(2);
    expect(chain.lastProvider).toBe('curl-cffi');
  });

  it('сетевую ошибку считает поводом для ротации', async () => {
    const first = new FakeProvider({ name: 'curl-cffi', outcomes: ['network'] });
    const second = new FakeProvider({ name: 'direct' });
    const chain = createChain([first, second]);

    const response = await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    expect(response.status).toBe(200);
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(chain.snapshot()[0].failures).toBe(1);
  });

  it('не-сетевую ошибку пробрасывает, не перебирая провайдеров', async () => {
    const failure = new Error('мост не умеет передавать такое тело');
    const first = new FakeProvider({ name: 'curl-cffi', outcomes: [failure] });
    const second = new FakeProvider({ name: 'direct' });
    const chain = createChain([first, second]);

    await expect(chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' })).rejects.toThrow(
      'мост не умеет передавать такое тело',
    );
    expect(second.calls).toHaveLength(0);
    expect(chain.lastProvider).toBeNull();
  });

  it('maxAttempts ограничивает число попыток за запрос', async () => {
    const clock = createClock();
    const first = new FakeProvider({ name: 'curl-cffi', outcomes: ['challenge'] });
    const second = new FakeProvider({ name: 'browser' });
    const third = new FakeProvider({ name: 'direct' });
    const chain = createChain([first, second, third], { now: clock.now, maxAttempts: 1 });

    await expect(chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(
      BotCheckDetectedError,
    );
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
    expect(third.calls).toHaveLength(0);
  });
});

// --- кулдауны -------------------------------------------------------------

describe('antibot chain: кулдауны', () => {
  it('не пускает провайдера обратно раньше времени и отпускает после экспоненты', async () => {
    const clock = createClock();
    const challenged = new FakeProvider({ name: 'curl-cffi', outcomes: ['challenge', 'ok'] });
    const fallback = new FakeProvider({ name: 'browser', outcomes: ['ok', 'ok', 'unavailable'] });
    const chain = createChain([challenged, fallback], { now: clock.now });

    // t0: challenge у curl-cffi → кулдаун 20 с; запрос уходит браузеру.
    await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    expect(challenged.calls).toHaveLength(1);

    // t0+1с: sticky браузер первым, curl-cffi всё ещё на паузе.
    clock.advance(1_000);
    await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    expect(fallback.calls).toHaveLength(2);
    expect(challenged.calls).toHaveLength(1);

    // t0+2с: браузер отказал, curl-cffi ещё на паузе → наружу последняя ошибка.
    fallback.setOutcomes('unavailable');
    clock.advance(1_000);
    await expect(chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' })).rejects.toThrow(
      'фейковый отказ от browser',
    );
    expect(challenged.calls).toHaveLength(1);

    // Оба на паузе: повторный запрос даже не пытается их трогать.
    await expect(chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' })).rejects.toThrow(
      /на паузе/,
    );
    expect(challenged.calls).toHaveLength(1);
    expect(fallback.calls).toHaveLength(3);

    // t0+21с: кулдаун curl-cffi истёк, браузер ещё отдыхает → запрос уходит curl-cffi.
    clock.advance(CHAIN_COOLDOWN_BASE_MS - 1_000);
    await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    expect(challenged.calls).toHaveLength(2);
    expect(chain.lastProvider).toBe('curl-cffi');
  });

  it('кулдаун растёт вдвое за ошибку и упирается в потолок 5 минут', async () => {
    const clock = createClock();
    const single = new FakeProvider({ name: 'curl-cffi', outcomes: ['challenge', 'challenge'] });
    const chain = createChain([single], { now: clock.now });

    await expect(chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(
      BotCheckDetectedError,
    );
    expect(chain.snapshot()[0].cooldownUntil).toBe(clock.now() + CHAIN_COOLDOWN_BASE_MS);

    // Вторая ошибка подряд — уже 40 секунд.
    clock.advance(CHAIN_COOLDOWN_BASE_MS + 1);
    await expect(chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(
      BotCheckDetectedError,
    );
    expect(chain.snapshot()[0].cooldownUntil).toBe(clock.now() + CHAIN_COOLDOWN_BASE_MS * 2);

    // Досчитываем серию до потолка: 20→40→80→160→300 (потолок 300 с).
    const tail = new FakeProvider({ name: 'curl-cffi' });
    tail.setOutcomes('challenge', 'challenge', 'challenge', 'challenge', 'challenge');
    const ceilingChain = createChain([tail], { now: clock.now });
    for (let index = 0; index < 4; index += 1) {
      await expect(
        ceilingChain.send(GRAPHQL_URL, { method: 'POST', body: '{}' }),
      ).rejects.toBeInstanceOf(BotCheckDetectedError);
      clock.advance(CHAIN_COOLDOWN_MAX_MS + 1);
    }
    await expect(ceilingChain.send(GRAPHQL_URL, { method: 'POST', body: '{}' })).rejects.toThrow(
      /challenge/,
    );
    const cooldown = ceilingChain.snapshot()[0].cooldownUntil;
    expect(cooldown).not.toBeNull();
    expect((cooldown as number) - clock.now()).toBe(CHAIN_COOLDOWN_MAX_MS);
  });
});

// --- скипы -----------------------------------------------------------------

describe('antibot chain: скипы провайдеров', () => {
  it('не отдаёт бинарное тело провайдеру без supportsBinary', async () => {
    const noBinary = new FakeProvider({ name: 'curl-cffi', supportsBinary: false });
    const binary = new FakeProvider({ name: 'browser', supportsBinary: true, supportsCrossOrigin: false });
    const chain = createChain([noBinary, binary]);

    const form = new FormData();
    form.append('operations', '{"operationName":"upload"}');
    await chain.send(GRAPHQL_URL, { method: 'POST', body: form });
    expect(noBinary.calls).toHaveLength(0);
    expect(binary.calls).toHaveLength(1);

    await chain.send(GRAPHQL_URL, { method: 'POST', body: new Uint8Array([1, 2, 3]) });
    expect(noBinary.calls).toHaveLength(0);
    expect(binary.calls).toHaveLength(2);
  });

  it('если бинарное тело не умеет никто — AntibotUnavailableError, а не тихая отправка', async () => {
    const solver = new FakeProvider({ name: 'flaresolverr', supportsBinary: false });
    const chain = createChain([solver]);

    await expect(
      chain.send(GRAPHQL_URL, { method: 'POST', body: new Uint8Array([1]) }),
    ).rejects.toBeInstanceOf(AntibotUnavailableError);
    expect(solver.calls).toHaveLength(0);
  });

  it('не отдаёт чужой origin провайдеру с supportsCrossOrigin=false', async () => {
    const browserLike = new FakeProvider({
      name: 'browser',
      supportsBinary: true,
      supportsCrossOrigin: false,
    });
    const direct = new FakeProvider({ name: 'direct' });
    const chain = createChain([browserLike, direct]);

    await chain.send('https://cdn.playerok.com/upload', { method: 'POST', body: '{}' });
    expect(browserLike.calls).toHaveLength(0);
    expect(direct.calls).toHaveLength(1);
  });

  it('свой origin отдаёт браузерному провайдеру', async () => {
    const browserLike = new FakeProvider({
      name: 'browser',
      supportsBinary: true,
      supportsCrossOrigin: false,
    });
    const direct = new FakeProvider({ name: 'direct' });
    const chain = createChain([browserLike, direct]);

    await chain.send(`${DEFAULT_PAGE_ORIGIN}/graphql?operationName=viewer`, {
      method: 'GET',
    });
    expect(browserLike.calls).toHaveLength(1);
    expect(direct.calls).toHaveLength(0);
  });
});

// --- health ---------------------------------------------------------------

describe('antibot chain: health', () => {
  it('агрегирует попытки, challenge и отказы по всем провайдерам', async () => {
    const clock = createClock();
    const first = new FakeProvider({ name: 'curl-cffi', outcomes: ['challenge'] });
    const second = new FakeProvider({ name: 'browser', outcomes: ['unavailable'] });
    const chain = createChain([first, second], { now: clock.now });

    await expect(chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(
      AntibotUnavailableError,
    );

    const health = chain.health();
    expect(health.available).toBe(false);
    expect(health.attempts).toBe(2);
    expect(health.challenges).toBe(1);
    expect(health.failures).toBe(1);
    expect(health.successes).toBe(0);
    expect(health.cooldownUntil).toBe(clock.now() + CHAIN_COOLDOWN_BASE_MS);
    expect(health.lastError).toContain('фейковый отказ от browser');
    expect(chain.lastError).toContain('фейковый отказ от browser');
  });

  it('успех сбрасывает кулдаун и ошибку агрегата', async () => {
    const clock = createClock();
    const first = new FakeProvider({ name: 'curl-cffi', outcomes: ['challenge', 'ok'] });
    const second = new FakeProvider({ name: 'browser' });
    const chain = createChain([first, second], { now: clock.now });

    await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    expect(chain.health().lastError).toBeNull();

    clock.advance(CHAIN_COOLDOWN_BASE_MS + 1);
    await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    const health = chain.health();
    expect(health.available).toBe(true);
    expect(health.successes).toBe(2);
    expect(health.challenges).toBe(1);
    expect(chain.snapshot()[0].cooldownUntil).toBeNull();
  });

  it('snapshot описывает каждого провайдера в порядке цепочки', async () => {
    const provider = new FakeProvider({ name: 'direct' });
    const chain = createChain([provider]);
    await chain.send(GRAPHQL_URL, { method: 'GET' });

    const snapshot = chain.snapshot();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0]).toMatchObject({ attempts: 1, successes: 1, available: true });
    expect(chain.names).toEqual(['direct']);
    expect(chain.providers).toHaveLength(1);
    expect(chain.health().available).toBe(true);
  });
});

// --- полный отказ ---------------------------------------------------------

describe('antibot chain: полный отказ', () => {
  it('пробрасывает последнюю ошибку, когда отказали все провайдеры', async () => {
    const clock = createClock();
    const first = new FakeProvider({ name: 'curl-cffi', outcomes: ['challenge'] });
    const second = new FakeProvider({ name: 'browser', outcomes: ['challenge'] });
    const chain = createChain([first, second], { now: clock.now });

    const error = await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' }).catch(
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(BotCheckDetectedError);
    expect((error as Error).message).toContain('browser');
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(1);
    expect(chain.lastProvider).toBeNull();
    expect(chain.snapshot().every((item) => !item.available)).toBe(true);
  });

  it('цепочка без провайдеров отказывает явно', async () => {
    const chain = createChain([]);
    await expect(chain.send(GRAPHQL_URL, { method: 'GET' })).rejects.toBeInstanceOf(
      AntibotUnavailableError,
    );
  });

  it('close() закрывает всех и запрещает запросы', async () => {
    const first = new FakeProvider({ name: 'curl-cffi' });
    const second = new FakeProvider({ name: 'direct' });
    const chain = createChain([first, second]);

    await chain.close();
    await chain.close();
    expect(first.closeCalls).toBe(1);
    expect(second.closeCalls).toBe(1);
    await expect(chain.send(GRAPHQL_URL, { method: 'GET' })).rejects.toBeInstanceOf(
      AntibotUnavailableError,
    );
  });
});

// --- warmup и HttpDriverProvider ------------------------------------------

describe('antibot chain: warmup', () => {
  it('ленивый: греет по порядку и останавливается на первом готовом', async () => {
    const cold = new FakeProvider({ name: 'curl-cffi', warmupReady: false });
    const warm = new FakeProvider({ name: 'browser', warmupReady: true });
    const unused = new FakeProvider({ name: 'direct', warmupReady: true });
    const chain = createChain([cold, warm, unused]);

    expect(await chain.warmup()).toBe(true);
    expect(cold.warmupCalls).toBe(1);
    expect(warm.warmupCalls).toBe(1);
    expect(unused.warmupCalls).toBe(0);
  });

  it('возвращает false, когда не прогрелся никто', async () => {
    const first = new FakeProvider({ name: 'curl-cffi', warmupReady: false });
    const second = new FakeProvider({ name: 'browser', warmupReady: false });
    const chain = createChain([first, second]);

    expect(await chain.warmup()).toBe(false);
    expect(first.warmupCalls).toBe(1);
    expect(second.warmupCalls).toBe(1);
    // Причина прогрева остаётся в snapshot — по ней менеджер объясняет деградацию.
    expect(chain.snapshot()[0].lastError).toContain('не прошёл прогрев');
  });

  it('reset снимает кулдаун и sticky и сбрасывает провайдеров', async () => {
    const clock = createClock();
    const first = new FakeProvider({ name: 'curl-cffi', outcomes: ['challenge'] });
    const second = new FakeProvider({ name: 'browser' });
    const chain = createChain([first, second], { now: clock.now });

    await chain.send(GRAPHQL_URL, { method: 'POST', body: '{}' });
    expect(chain.snapshot()[0].available).toBe(false);

    await chain.reset();
    expect(first.resetCalls).toBe(1);
    expect(second.resetCalls).toBe(1);
    expect(chain.snapshot()[0].cooldownUntil).toBeNull();
    expect(chain.snapshot()[0].available).toBe(true);
  });
});

describe('antibot chain: HttpDriverProvider', () => {
  it('оборачивает HttpDriver, считает статистику и закрывает драйвер', async () => {
    let closed = 0;
    const driver: HttpDriver = {
      send: async () => new Response('{"data":{}}', { status: 200 }),
      close: async () => {
        closed += 1;
      },
    };
    const provider = new HttpDriverProvider({
      name: 'direct',
      driver,
      supportsBinary: true,
      supportsCrossOrigin: true,
    });

    const response = await provider.send(GRAPHQL_URL, { method: 'GET' });
    expect(response.status).toBe(200);
    expect(provider.health()).toMatchObject({ attempts: 1, successes: 1, available: true });
    expect(provider.warmup).toBeTypeOf('function');
    expect(await provider.warmup()).toBe(true);

    await provider.close();
    expect(closed).toBe(1);
    await expect(provider.send(GRAPHQL_URL, { method: 'GET' })).rejects.toBeInstanceOf(
      AntibotUnavailableError,
    );
  });

  it('считает challenge отдельно от отказов', async () => {
    const driver: HttpDriver = {
      send: async () => {
        throw new BotCheckDetectedError('стенд: challenge');
      },
    };
    const provider = new HttpDriverProvider({ name: 'curl-cffi', driver });

    await expect(provider.send(GRAPHQL_URL, { method: 'GET' })).rejects.toBeInstanceOf(
      BotCheckDetectedError,
    );
    expect(provider.health().challenges).toBe(1);
    expect(provider.health().failures).toBe(0);
  });
});

// --- утилиты --------------------------------------------------------------

describe('antibot chain: бюджет времени', () => {
  it('не пробует следующего провайдера, когда бюджет исчерпан', async () => {
    // Провайдер не чтит сигнал: цепочка обязана сама не начинать вторую попытку
    // после того, как бюджет кончился.
    const slow = new FakeProvider({
      name: 'slow',
      outcomes: ['challenge'],
      delayMs: 90,
      ignoreSignal: true,
    });
    const next = new FakeProvider({ name: 'next' });
    const chain = createChain([slow, next], { requestTimeoutMs: 30 });

    const error = await chain.send(GRAPHQL_URL).catch((caught: unknown) => caught);

    // Последняя ошибка провайдера информативнее факта дедлайна.
    expect(error).toBeInstanceOf(BotCheckDetectedError);
    expect(slow.calls).toHaveLength(1);
    expect(next.calls).toHaveLength(0);
  });

  it('обрывает попытку сигналом бюджета и отдаёт доменную ошибку', async () => {
    const slow = new FakeProvider({ name: 'slow', delayMs: 5000 });
    const next = new FakeProvider({ name: 'next' });
    const chain = createChain([slow, next], { requestTimeoutMs: 40 });

    const startedAt = Date.now();
    const error = await chain.send(GRAPHQL_URL).catch((caught: unknown) => caught);
    const elapsedMs = Date.now() - startedAt;

    expect(error).toBeInstanceOf(AntibotUnavailableError);
    expect((error as Error).message.toLowerCase()).toContain('бюджет');
    // Собственный AbortError таймаута наружу не отдаём и второй провайдер не
    // трогаем: бюджет общий на весь запрос.
    expect(elapsedMs).toBeLessThan(1000);
    expect(next.calls).toHaveLength(0);
  });

  it('не начинает попытку, если вызывающий уже отменил запрос', async () => {
    const provider = new FakeProvider({ name: 'only' });
    const chain = createChain([provider]);
    const controller = new AbortController();
    controller.abort();

    const error = await chain
      .send(GRAPHQL_URL, { signal: controller.signal })
      .catch((caught: unknown) => caught);

    expect((error as Error).name).toBe('AbortError');
    expect(provider.calls).toHaveLength(0);
  });

  it('передаёт провайдеру сигнал с остатком бюджета', async () => {
    const provider = new FakeProvider({ name: 'only' });
    const chain = createChain([provider], { requestTimeoutMs: 5000 });

    await chain.send(GRAPHQL_URL);

    const attemptSignal = provider.calls[0]?.init.signal;
    expect(attemptSignal).toBeInstanceOf(AbortSignal);
    expect(attemptSignal?.aborted).toBe(false);
  });
});

describe('antibot chain: утилиты', () => {
  it('различает бинарные и текстовые тела', () => {
    expect(isBinaryRequestBody(undefined)).toBe(false);
    expect(isBinaryRequestBody('{}')).toBe(false);
    expect(isBinaryRequestBody(new URLSearchParams({ a: 'b' }))).toBe(false);
    expect(isBinaryRequestBody(new FormData())).toBe(true);
    expect(isBinaryRequestBody(new Blob(['x']))).toBe(true);
    expect(isBinaryRequestBody(new Uint8Array([1]))).toBe(true);
  });

  it('сравнивает origin относительно страницы PlayerOK', () => {
    expect(isSameOrigin('https://playerok.com/graphql', DEFAULT_PAGE_ORIGIN)).toBe(true);
    expect(isSameOrigin('/graphql', DEFAULT_PAGE_ORIGIN)).toBe(true);
    expect(isSameOrigin('https://cdn.playerok.com/x', DEFAULT_PAGE_ORIGIN)).toBe(false);
    expect(isSameOrigin('https://playerok.com.evil.tld/graphql', DEFAULT_PAGE_ORIGIN)).toBe(false);
    expect(isSameOrigin('https://playerok.com/graphql', 'не-url')).toBe(false);
  });

  it('узнаёт сетевые ошибки и не путает их с логическими', () => {
    expect(isNetworkError(new TypeError('fetch failed'))).toBe(true);
    expect(isNetworkError(Object.assign(new Error('boom'), { code: 'ECONNREFUSED' }))).toBe(true);
    expect(isNetworkError(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(true);
    expect(
      isNetworkError(Object.assign(new Error('x'), { cause: { code: 'ETIMEDOUT', message: '' } })),
    ).toBe(true);
    expect(isNetworkError(new Error('Неверный формат тела'))).toBe(false);
    expect(isNetworkError(null)).toBe(false);
    expect(isNetworkError(undefined)).toBe(false);
  });
});
