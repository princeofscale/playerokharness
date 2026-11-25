import { fetch as undiciFetch, ProxyAgent } from 'undici';
import {
  BotCheckDetectedError,
  RequestFailedError,
  UnauthorizedError,
} from './errors.js';
import type { OutboundMetricsTracker } from './metrics-tracker.js';
import { PERSISTED_QUERIES } from './queries.js';
import type { TokenBucket } from './rate-limit.js';
import type { BinaryUpload } from './transport.js';

const CHALLENGE_SIGNATURES = [
  '<title>Just a moment...</title>',
  'window._cf_chl_opt',
  'Enable JavaScript and cookies to continue',
  'Checking your browser before accessing',
  'cf-browser-verification',
  'Cloudflare Ray ID',
];

export interface GraphQLHttpClientOptions {
  baseUrl: string;
  cookieHeader: string;
  userAgent: string;
  proxyUrl: string | null;
  timeoutMs: number;
  limiter: TokenBucket;
  metrics: OutboundMetricsTracker;
}

/**
 * Handles all outbound HTTP GraphQL calls (Apollo APQ GET, POST mutations, multipart uploads,
 * and binary file downloads) with proxy support, token-bucket throttling, metrics, and
 * clean anti-bot challenge detection.
 */
export class GraphQLHttpClient {
  public readonly baseUrl: string;
  private readonly cookieHeader: string;
  private readonly userAgent: string;
  private readonly timeoutMs: number;
  private readonly limiter: TokenBucket;
  private readonly metrics: OutboundMetricsTracker;
  private readonly fetchDispatcher?: ProxyAgent;

  constructor(options: GraphQLHttpClientOptions) {
    this.baseUrl = options.baseUrl;
    this.cookieHeader = options.cookieHeader;
    this.userAgent = options.userAgent;
    this.timeoutMs = options.timeoutMs;
    this.limiter = options.limiter;
    this.metrics = options.metrics;
    if (options.proxyUrl) {
      this.fetchDispatcher = new ProxyAgent(options.proxyUrl);
    }
  }

  public baseHeaders(operationName: string): Record<string, string> {
    return {
      accept: '*/*',
      cookie: this.cookieHeader,
      origin: this.baseUrl,
      referer: `${this.baseUrl}/`,
      'user-agent': this.userAgent,
      'apollographql-client-name': 'web',
      'apollo-require-preflight': 'true',
      'x-apollo-operation-name': operationName,
      'x-gql-op': operationName,
      'x-gql-path': '/',
    };
  }

  public async fetchRaw(url: string, init: RequestInit): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      if (this.fetchDispatcher) {
        const resp = await undiciFetch(url, {
          ...(init as unknown as Parameters<typeof undiciFetch>[1]),
          signal: controller.signal,
          dispatcher: this.fetchDispatcher,
        });
        return resp as unknown as Response;
      }
      return await fetch(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  public async track<T>(operation: string, run: () => Promise<T>): Promise<T> {
    await this.limiter.acquire();
    const startedAt = performance.now();
    try {
      const result = await run();
      this.metrics.record(operation, startedAt, null);
      return result;
    } catch (error) {
      this.metrics.record(operation, startedAt, error);
      throw error;
    }
  }

  private parseGraphqlResponse<T>(resp: Response, bodyText: string, operationName: string): T {
    if (CHALLENGE_SIGNATURES.some((sig) => bodyText.includes(sig))) {
      throw new BotCheckDetectedError();
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new UnauthorizedError(`HTTP ${resp.status} при запросе ${operationName}`);
    }
    if (!resp.ok) {
      throw new RequestFailedError(
        resp.status,
        `GraphQL HTTP ${resp.status} (${operationName})`,
        bodyText,
      );
    }

    let json: { data?: T; errors?: Array<{ message: string; extensions?: { code?: string } }> };
    try {
      json = JSON.parse(bodyText);
    } catch {
      throw new RequestFailedError(
        resp.status,
        `Некорректный JSON от PlayerOK (${operationName})`,
        bodyText,
      );
    }

    if (json.errors && json.errors.length > 0) {
      const first = json.errors[0];
      if (first.extensions?.code === 'UNAUTHENTICATED') {
        throw new UnauthorizedError(first.message);
      }
      throw new RequestFailedError(
        resp.status,
        `GraphQL error (${operationName}): ${first.message}`,
      );
    }
    if (!json.data) {
      throw new RequestFailedError(resp.status, `Пустой ответ GraphQL (${operationName})`);
    }
    return json.data;
  }

  public persistedQuery<T>(
    operationName: keyof typeof PERSISTED_QUERIES,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    return this.track(operationName, async () => {
      const params = new URLSearchParams({
        operationName,
        variables: JSON.stringify(variables),
        extensions: JSON.stringify({
          persistedQuery: {
            version: 1,
            sha256Hash: PERSISTED_QUERIES[operationName],
          },
        }),
      });
      const url = `${this.baseUrl}/graphql?${params.toString()}`;
      const resp = await this.fetchRaw(url, {
        method: 'GET',
        headers: this.baseHeaders(operationName),
      });
      const bodyText = await resp.text();
      return this.parseGraphqlResponse<T>(resp, bodyText, operationName);
    });
  }

  public postQuery<T>(
    operationName: string,
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    return this.track(operationName, async () => {
      const resp = await this.fetchRaw(`${this.baseUrl}/graphql`, {
        method: 'POST',
        headers: {
          ...this.baseHeaders(operationName),
          'content-type': 'application/json',
        },
        body: JSON.stringify({ operationName, query, variables }),
      });
      const bodyText = await resp.text();
      return this.parseGraphqlResponse<T>(resp, bodyText, operationName);
    });
  }

  public postMultipart<T>(
    operationName: string,
    query: string,
    variables: Record<string, unknown>,
    filesMap: Record<string, { path: string[]; file: BinaryUpload }>,
  ): Promise<T> {
    return this.track(operationName, async () => {
      const form = new FormData();
      const map: Record<string, string[]> = {};
      for (const [fieldKey, entry] of Object.entries(filesMap)) {
        map[fieldKey] = entry.path;
      }
      form.append('operations', JSON.stringify({ operationName, query, variables }));
      form.append('map', JSON.stringify(map));

      for (const [fieldKey, entry] of Object.entries(filesMap)) {
        const blob = new Blob([new Uint8Array(entry.file.data)], {
          type: entry.file.contentType || 'application/octet-stream',
        });
        form.append(fieldKey, blob, entry.file.filename);
      }

      const resp = await this.fetchRaw(`${this.baseUrl}/graphql`, {
        method: 'POST',
        headers: this.baseHeaders(operationName),
        body: form,
      });
      const bodyText = await resp.text();
      return this.parseGraphqlResponse<T>(resp, bodyText, operationName);
    });
  }

  public async close(): Promise<void> {
    await this.fetchDispatcher?.close().catch(() => {});
  }
}
