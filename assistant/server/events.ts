import type { ServerResponse } from "node:http";

/** Open streams allowed per session or credential and in total; HTTP/1.1 browsers allow six connections per origin. */
export const changeStreamLimits = { perOwner: 3, total: 32 } as const;
/** How often the change count and each stream's session or credential are checked. */
const tickMs = 250;
/** Ticks between keep-alive comments: 15 seconds. */
const beatTicks = 60;

interface ChangeStream {
  /** The browser session or bearer credential the stream was opened with. */
  readonly owner: string;
  readonly response: ServerResponse;
  /** Whether the stream's session or credential is still valid. */
  readonly current: () => boolean;
  stalledBeats: number;
}

/**
 * Open change streams: content-free `changed` server-sent events. One shared timer reads the
 * change counter each tick and sends at most one `changed` frame for any number of writes. It
 * ends a stream whose session or credential is no longer valid, sends a keep-alive comment each
 * beat and destroys a stream whose reader stalled for two beats.
 */
export class ChangeStreams {
  private readonly streams = new Set<ChangeStream>();
  private timer: NodeJS.Timeout | undefined;
  private ticks = 0;
  private seen = "";
  private sequence = 0;

  constructor(
    /** A key that changes whenever saved state changes. */
    private readonly changes: () => string,
  ) {}

  /** Whether one more stream fits within `changeStreamLimits`. */
  admits(owner: string): boolean {
    if (this.streams.size >= changeStreamLimits.total) return false;
    let open = 0;
    for (const stream of this.streams) if (stream.owner === owner) open += 1;
    return open < changeStreamLimits.perOwner;
  }

  /** Starts the event stream on an admitted response. */
  open(
    owner: string,
    response: ServerResponse,
    headers: Readonly<Record<string, string>>,
    current: () => boolean,
  ): void {
    // Read first: if it throws, no stream is left behind.
    const seen = this.timer ? this.seen : this.changes();
    response.writeHead(200, {
      ...headers,
      "content-type": "text/event-stream; charset=utf-8",
      "x-accel-buffering": "no",
    });
    response.socket?.setTimeout(0);
    response.socket?.setKeepAlive(true);
    const stream: ChangeStream = { owner, response, current, stalledBeats: 0 };
    this.streams.add(stream);
    response.once("close", () => this.end(stream));
    response.write(": connected\n\n");
    if (!this.timer) {
      this.seen = seen;
      this.timer = setInterval(() => this.tick(), tickMs).unref();
    }
  }

  /** Ends the owner's streams, as at sign-out. */
  closeOwner(owner: string): void {
    for (const stream of this.streams)
      if (stream.owner === owner) this.end(stream);
  }

  closeAll(): void {
    for (const stream of this.streams) this.end(stream);
  }

  private tick(): void {
    let count: string;
    try {
      count = this.changes();
    } catch {
      this.closeAll();
      return;
    }
    let frame: string | undefined;
    if (count !== this.seen) {
      this.seen = count;
      frame = `event: changed\ndata: ${JSON.stringify({ scope: "all", sequence: ++this.sequence })}\n\n`;
    }
    const beat = ++this.ticks % beatTicks === 0;
    for (const stream of this.streams) {
      let current = false;
      try {
        current = stream.current();
      } catch {
        // An unreadable session or credential is not a valid one.
      }
      if (!current) {
        this.end(stream);
        continue;
      }
      if (beat) {
        if (!stream.response.writableNeedDrain) stream.stalledBeats = 0;
        else if (++stream.stalledBeats >= 2) {
          this.end(stream);
          continue;
        }
        stream.response.write(": keep-alive\n\n");
      }
      if (frame) stream.response.write(frame);
    }
  }

  private end(stream: ChangeStream): void {
    if (!this.streams.delete(stream)) return;
    // A reader not reading would hold a socket that waits to flush, outside the limits.
    if (stream.response.writableNeedDrain) stream.response.destroy();
    else if (!stream.response.writableEnded) stream.response.end();
    if (this.streams.size === 0) {
      clearInterval(this.timer);
      this.timer = undefined;
      this.ticks = 0;
    }
  }
}
