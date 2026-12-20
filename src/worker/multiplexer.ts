// Many byte streams and the control messages over one ordered connection. Each stream has its own window, so a reader
// that falls behind stops only its own sender, and only a little stream data is handed to the connection at a time, so a
// control message never waits behind a large transfer.

import { WorkerProtocolError } from "./protocol";

/** The connection under the multiplexer: a WebSocket of either side. */
export interface FrameTransport {
  send(frame: string | Uint8Array<ArrayBuffer>): void;
  /** Bytes handed over and not yet written to the network. */
  buffered(): number;
}

/** The connection under a stream went away; the other side may still be there when it returns. */
export class ConnectionLostError extends Error {
  override readonly name = "ConnectionLostError";
}

/** Bytes a sender may have outstanding on one stream. */
export const STREAM_WINDOW = 256 * 1024;
const MAX_FRAME = 16 * 1024;
/** Stream data waits while the connection still holds this much; control messages do not. */
const HIGH_WATER = 64 * 1024;
const MAX_STREAMS = 256;
const HEADER = 5;
/** How soon a full connection is looked at again where the transport reports no drain. */
const RETRY_MS = 5;

const FRAME = { open: 1, data: 2, end: 3, reset: 4, credit: 5 } as const;

/** One stream: bytes in both directions, each ended on its own. */
export interface MultiplexedStream {
  readonly label: string;
  /** What the other side sends; errors when the stream is reset or the connection is lost. */
  readonly readable: ReadableStream<Uint8Array>;
  /** Resolves once the bytes were handed to the connection; rejects when the stream ended early. */
  write(bytes: Uint8Array): Promise<void>;
  /** No more bytes from this side. */
  end(): Promise<void>;
  /** Ends both directions at once. */
  reset(): void;
}

interface Outgoing { bytes: Uint8Array; end: boolean; resolve: () => void; reject: (error: Error) => void }

class Stream implements MultiplexedStream {
  readonly readable: ReadableStream<Uint8Array>;
  readonly outgoing: Outgoing[] = [];
  /** Bytes this side may still send. */
  credit = STREAM_WINDOW;
  localEnded = false;
  remoteEnded = false;
  failure: Error | null = null;
  /** Bytes received that the reader has not taken yet. */
  #unread = 0;
  /** Bytes taken but not yet credited back. */
  #uncredited = 0;
  readonly #received: Uint8Array[] = [];
  #controller!: ReadableStreamDefaultController<Uint8Array>;
  #wanted = false;

  constructor(readonly id: number, readonly label: string, private readonly owner: StreamOwner) {
    this.readable = new ReadableStream<Uint8Array>({
      start: (controller) => { this.#controller = controller; },
      pull: () => { this.#wanted = true; this.#deliver(); },
      cancel: () => this.reset(),
    }, { highWaterMark: 0 });
  }

  write(bytes: Uint8Array): Promise<void> {
    return bytes.byteLength === 0 ? Promise.resolve() : this.#queue(bytes, false);
  }

  end(): Promise<void> {
    return this.#queue(new Uint8Array(), true);
  }

  reset(): void {
    if (this.failure || (this.localEnded && this.remoteEnded)) return;
    this.owner.reset(this);
  }

  receive(bytes: Uint8Array): void {
    if (this.remoteEnded) throw new WorkerProtocolError("data after the end of a stream");
    this.#unread += bytes.byteLength;
    if (this.#unread + this.#uncredited > STREAM_WINDOW) throw new WorkerProtocolError("a stream sent more than its window allows");
    this.#received.push(bytes);
    this.#deliver();
  }

  finish(): void {
    if (this.remoteEnded) throw new WorkerProtocolError("a stream ended twice");
    this.remoteEnded = true;
    this.#deliver();
  }

  fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.#received.length = 0;
    for (const item of this.outgoing.splice(0)) item.reject(error);
    try {
      this.#controller.error(error);
    } catch {
      // The reader already saw the end or cancelled.
    }
  }

  #queue(bytes: Uint8Array, end: boolean): Promise<void> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.localEnded || this.outgoing.some((item) => item.end)) return Promise.reject(new Error("the stream was already ended"));
    return new Promise((resolve, reject) => {
      this.outgoing.push({ bytes, end, resolve, reject });
      this.owner.pump();
    });
  }

  #deliver(): void {
    if (this.failure) return;
    if (this.#wanted && this.#received.length > 0) {
      this.#wanted = false;
      const bytes = this.#received.shift()!;
      this.#unread -= bytes.byteLength;
      this.#uncredited += bytes.byteLength;
      // Credit returns in large steps, so a steady transfer does not answer every frame.
      if (!this.remoteEnded && this.#uncredited >= STREAM_WINDOW / 2) {
        this.owner.credit(this, this.#uncredited);
        this.#uncredited = 0;
      }
      this.#controller.enqueue(bytes);
    }
    if (this.remoteEnded && this.#received.length === 0) {
      try {
        this.#controller.close();
      } catch {
        // Already closed.
      }
    }
  }
}

interface StreamOwner {
  pump(): void;
  credit(stream: Stream, bytes: number): void;
  reset(stream: Stream): void;
}

export interface MultiplexerOptions {
  /** Each side numbers the streams it opens on its own. */
  side: "coordinator" | "worker";
  transport: FrameTransport;
  /** A stream the other side opened. */
  onStream(stream: MultiplexedStream): void;
}

export class Multiplexer implements StreamOwner {
  readonly #options: MultiplexerOptions;
  readonly #streams = new Map<number, Stream>();
  #nextId: number;
  #lastRemoteId = 0;
  #closed: Error | null = null;
  #retry: ReturnType<typeof setTimeout> | undefined;

  constructor(options: MultiplexerOptions) {
    this.#options = options;
    this.#nextId = options.side === "coordinator" ? 2 : 1;
  }

  /** Sends a control message ahead of any stream data that is still waiting. */
  control(message: unknown): void {
    if (!this.#closed) this.#options.transport.send(JSON.stringify(message));
  }

  open(label: string): MultiplexedStream {
    if (this.#closed) throw this.#closed;
    if (this.#streams.size >= MAX_STREAMS) throw new Error("too many streams are open");
    const stream = new Stream(this.#nextId, label, this);
    this.#nextId += 2;
    this.#streams.set(stream.id, stream);
    this.#send(FRAME.open, stream.id, new TextEncoder().encode(label));
    return stream;
  }

  /** Handles one binary frame; a `WorkerProtocolError` means the connection must be closed. */
  receive(frame: Uint8Array): void {
    if (this.#closed) return;
    if (frame.byteLength < HEADER || frame.byteLength > HEADER + MAX_FRAME) throw new WorkerProtocolError("a stream frame has an invalid size");
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const [kind, id, payload] = [view.getUint8(0), view.getUint32(1), frame.slice(HEADER)];
    if (kind === FRAME.open) return this.#accept(id, payload);
    const stream = this.#streams.get(id);
    // Frames that were under way when this side reset the stream.
    if (!stream) return;
    if (kind === FRAME.data) stream.receive(payload);
    else if (kind === FRAME.end) stream.finish();
    else if (kind === FRAME.reset) {
      this.#streams.delete(id);
      stream.fail(new Error("the other side reset the stream"));
    } else if (kind === FRAME.credit && payload.byteLength === 4) {
      stream.credit += view.getUint32(HEADER);
      if (stream.credit > STREAM_WINDOW) throw new WorkerProtocolError("a stream was credited more than its window");
      this.pump();
    } else throw new WorkerProtocolError("a stream frame has an unknown kind");
    this.#forget(stream);
  }

  /** Ends every stream; nothing is sent afterwards. */
  close(error: Error): void {
    if (this.#closed) return;
    this.#closed = error;
    clearTimeout(this.#retry);
    const streams = [...this.#streams.values()];
    this.#streams.clear();
    for (const stream of streams) stream.fail(error);
  }

  /** Sends what the windows and the connection have room for, one frame per stream in turn. */
  pump(): void {
    if (this.#closed) return;
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const stream of [...this.#streams.values()]) {
        const next = stream.outgoing[0];
        if (!next || (!next.end && stream.credit === 0)) continue;
        if (this.#options.transport.buffered() >= HIGH_WATER) return this.#later();
        this.#advance(stream, next);
        progressed = true;
      }
    }
  }

  credit(stream: Stream, bytes: number): void {
    const payload = new Uint8Array(4);
    new DataView(payload.buffer).setUint32(0, bytes);
    this.#send(FRAME.credit, stream.id, payload);
  }

  reset(stream: Stream): void {
    this.#send(FRAME.reset, stream.id, new Uint8Array());
    this.#streams.delete(stream.id);
    stream.fail(new Error("the stream was reset"));
  }

  #advance(stream: Stream, next: Outgoing): void {
    if (next.end) {
      stream.outgoing.shift();
      stream.localEnded = true;
      this.#send(FRAME.end, stream.id, next.bytes);
      next.resolve();
      return this.#forget(stream);
    }
    const size = Math.min(next.bytes.byteLength, stream.credit, MAX_FRAME);
    this.#send(FRAME.data, stream.id, next.bytes.subarray(0, size));
    stream.credit -= size;
    next.bytes = next.bytes.subarray(size);
    if (next.bytes.byteLength > 0) return;
    stream.outgoing.shift();
    next.resolve();
  }

  #accept(id: number, payload: Uint8Array): void {
    // The other side's numbers have its own parity and only grow, so an ended stream is never reopened.
    if (id % 2 === this.#nextId % 2 || id <= this.#lastRemoteId) throw new WorkerProtocolError("a stream was opened with an invalid number");
    if (this.#streams.size >= MAX_STREAMS) throw new WorkerProtocolError("too many streams are open");
    this.#lastRemoteId = id;
    const stream = new Stream(id, new TextDecoder().decode(payload), this);
    this.#streams.set(id, stream);
    this.#options.onStream(stream);
  }

  #forget(stream: Stream): void {
    if (stream.localEnded && stream.remoteEnded) this.#streams.delete(stream.id);
  }

  #later(): void {
    this.#retry ??= setTimeout(() => {
      this.#retry = undefined;
      this.pump();
    }, RETRY_MS);
  }

  #send(kind: number, id: number, payload: Uint8Array): void {
    if (this.#closed) return;
    const frame = new Uint8Array(HEADER + payload.byteLength);
    const view = new DataView(frame.buffer);
    view.setUint8(0, kind);
    view.setUint32(1, id);
    frame.set(payload, HEADER);
    this.#options.transport.send(frame);
  }
}
