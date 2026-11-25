import {
  BotCheckDetectedError,
  RequestFailedError,
  UnauthorizedError,
} from './errors.js';
import type { TokenBucket } from './rate-limit.js';
import type { RequestFailureClass, RequestStats } from './transport.js';

export function isNetworkFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === 'string' && /^(E[A-Z]+|UND_ERR_[A-Z_]+)$/.test(code)) return true;
  return /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|other side closed/i.test(
    error.message,
  );
}

export function classifyFailure(error: unknown): RequestFailureClass | null {
  if (!error) return null;
  if (error instanceof BotCheckDetectedError) return 'bot-check';
  if (error instanceof UnauthorizedError) return 'unauthorized';
  if (error instanceof RequestFailedError) return 'graphql';
  return isNetworkFailure(error) ? 'network' : null;
}

/**
 * Tracks outbound request counts, latency, failure classifications, and limiter snapshots
 * for {@link GraphQLPlayerokTransport}.
 */
export class OutboundMetricsTracker {
  private readonly requestCounts = new Map<string, number>();
  private readonly failureCounts: Record<RequestFailureClass, number> = {
    unauthorized: 0,
    'bot-check': 0,
    network: 0,
    graphql: 0,
  };
  private latencyTotalMs = 0;
  private latencyCount = 0;

  constructor(
    private readonly httpLimiter: TokenBucket,
    private readonly wsLimiter: TokenBucket,
  ) {}

  public record(operation: string, startedAt: number, error: unknown): void {
    this.requestCounts.set(operation, (this.requestCounts.get(operation) ?? 0) + 1);
    this.latencyTotalMs += Math.max(0, performance.now() - startedAt);
    this.latencyCount += 1;
    const failure = classifyFailure(error);
    if (failure) this.failureCounts[failure] += 1;
  }

  public snapshot(): RequestStats {
    let totalRequests = 0;
    for (const count of this.requestCounts.values()) totalRequests += count;
    return {
      requests: Object.fromEntries(this.requestCounts),
      failures: { ...this.failureCounts },
      totalRequests,
      latency: {
        totalMs: this.latencyTotalMs,
        count: this.latencyCount,
        averageMs: this.latencyCount > 0 ? this.latencyTotalMs / this.latencyCount : 0,
      },
      limiters: { http: this.httpLimiter.stats(), ws: this.wsLimiter.stats() },
    };
  }
}
