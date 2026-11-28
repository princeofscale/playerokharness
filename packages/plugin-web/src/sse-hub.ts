import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from 'cordis';

/** One frame kept in the SSE replay ring buffer. */
export interface BufferedEventFrame {
  /** Monotonically increasing sequence number, also written as the SSE `id:` field. */
  id: number;
  /** Event name, mirroring the bus event that produced the frame. */
  event: string;
  /** Serialized JSON envelope (`data:` payload), stored so a replay is byte-identical. */
  data: string;
}

/** Frames kept for Last-Event-ID replay; older ones are dropped, memory stays bounded. */
export const MAX_EVENT_BUFFER = 200;
/** SSE comment written every fifteen seconds so proxies keep the stream open. */
export const SSE_HEARTBEAT_MS = 15_000;

function serializeEvent(event: string, payload: unknown): string {
  try {
    return JSON.stringify({ event, at: new Date().toISOString(), data: payload });
  } catch {
    return JSON.stringify({ event, at: new Date().toISOString(), data: null });
  }
}

function formatEventFrame(frame: BufferedEventFrame): string {
  return `id: ${frame.id}\ndata: ${frame.data}\n\n`;
}

/**
 * Manages Server-Sent Events (SSE) client streams, replay ring buffer (`Last-Event-ID`),
 * keep-alive heartbeats, and graceful shutdown broadcasts.
 */
export class SseEventHub {
  private readonly streams = new Set<ServerResponse>();
  private readonly streamTimers = new Map<ServerResponse, NodeJS.Timeout>();
  private readonly eventBuffer: BufferedEventFrame[] = [];
  private readonly bootEpoch = crypto.randomBytes(4).toString('hex');
  private nextEventId = 0;

  constructor(
    public readonly heartbeatMs: number,
    private readonly log: Logger,
  ) {}

  public get epoch(): string {
    return this.bootEpoch;
  }

  public get openStreams(): number {
    return this.streams.size;
  }

  public get heartbeatTimers(): number {
    return this.streamTimers.size;
  }

  public get lastEventId(): number {
    return this.nextEventId;
  }

  public get bufferedEvents(): readonly BufferedEventFrame[] {
    return [...this.eventBuffer];
  }

  public broadcast(event: string, payload: unknown): void {
    this.nextEventId += 1;
    const frame: BufferedEventFrame = {
      id: this.nextEventId,
      event,
      data: serializeEvent(event, payload),
    };
    this.eventBuffer.push(frame);
    const overflow = this.eventBuffer.length - MAX_EVENT_BUFFER;
    if (overflow > 0) this.eventBuffer.splice(0, overflow);

    if (this.streams.size === 0) return;
    const wire = formatEventFrame(frame);
    for (const stream of this.streams) {
      this.writeFrame(stream, wire);
    }
  }

  public attachClient(req: IncomingMessage, res: ServerResponse, url: URL): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`: connected epoch=${this.bootEpoch}\n\n`);
    this.streams.add(res);

    const cleanup = () => this.dropStream(res);
    res.on('close', cleanup);
    res.on('error', cleanup);

    const timer = setInterval(() => {
      this.writeFrame(res, ': ping\n\n');
    }, this.heartbeatMs);
    timer.unref();
    this.streamTimers.set(res, timer);

    const lastEventId = this.readLastEventId(req, url);
    if (lastEventId !== null) this.replayAfter(res, lastEventId);
  }

  public closeAll(): void {
    for (const timer of this.streamTimers.values()) {
      clearInterval(timer);
    }
    this.streamTimers.clear();

    for (const stream of this.streams) {
      try {
        stream.end('event: shutdown\ndata: {}\n\n');
      } catch {
        // client is already gone
      }
    }
    this.streams.clear();
  }

  private writeFrame(stream: ServerResponse, frame: string): void {
    if (stream.writableEnded || stream.destroyed) {
      this.dropStream(stream);
      return;
    }
    try {
      stream.write(frame);
    } catch {
      this.dropStream(stream);
    }
  }

  private dropStream(stream: ServerResponse): void {
    this.streams.delete(stream);
    const timer = this.streamTimers.get(stream);
    if (timer !== undefined) {
      clearInterval(timer);
      this.streamTimers.delete(stream);
    }
  }

  private readLastEventId(
    req: IncomingMessage,
    url: URL,
  ): { epoch?: string; seq: number } | null {
    const header = req.headers['last-event-id'];
    const raw =
      typeof header === 'string' && header.trim().length > 0
        ? header
        : url.searchParams.get('lastEventId');
    if (raw === null) return null;
    const trimmed = raw.trim();
    const epochMatch = /^([a-f0-9]+):(\d+)$/i.exec(trimmed);
    if (epochMatch) {
      const seq = Number.parseInt(epochMatch[2], 10);
      return Number.isInteger(seq) && seq >= 0 ? { epoch: epochMatch[1], seq } : null;
    }
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isInteger(parsed) && parsed >= 0 ? { seq: parsed } : null;
  }

  private replayAfter(res: ServerResponse, cursor: { epoch?: string; seq: number }): void {
    const oldestBufferedId = this.eventBuffer.length > 0 ? this.eventBuffer[0].id : 0;
    const epochMismatch = Boolean(cursor.epoch && cursor.epoch !== this.bootEpoch);
    const counterReset = cursor.seq > this.nextEventId;
    const bufferGap =
      cursor.seq > 0 &&
      this.eventBuffer.length > 0 &&
      oldestBufferedId > cursor.seq + 1;

    if (epochMismatch || counterReset || bufferGap) {
      const reason = epochMismatch
        ? 'epoch_mismatch'
        : counterReset
          ? 'counter_reset'
          : 'buffer_gap';
      this.writeFrame(
        res,
        `event: resync-required\ndata: ${JSON.stringify({ reason, bootEpoch: this.bootEpoch, latestId: this.nextEventId })}\n\n`,
      );
      this.log.debug(`SSE resync-required (${reason}) для cursor=${cursor.seq}`);
      return;
    }

    let replayed = 0;
    for (const frame of this.eventBuffer) {
      if (frame.id <= cursor.seq) continue;
      this.writeFrame(res, formatEventFrame(frame));
      replayed += 1;
    }
    this.log.debug(
      `Поток SSE продолжен с id ${cursor.seq}: повторов ${replayed}, в буфере ${this.eventBuffer.length}`,
    );
  }
}
