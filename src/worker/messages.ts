// What both ends say on a stream of a worker's connection: lines of JSON, each followed by the bytes it announces.

import { open } from "node:fs/promises";

import { z } from "zod";

import type { MultiplexedStream } from "./multiplexer";

/** The other side reported a failure or did not keep to the exchange. */
export class ExchangeError extends Error {
  override readonly name = "ExchangeError";
}

const MAX_LINE = 1024 * 1024;
const failed = z.object({ error: z.string().max(2_000) }).strict();

/** Reads what the other side says on a stream: one JSON message per line, and bytes whose number a message announced. */
export class Incoming {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array>;
  #rest: Uint8Array = new Uint8Array();

  constructor(stream: MultiplexedStream) {
    this.#reader = stream.readable.getReader();
  }

  async line<T extends z.ZodType>(schema: T): Promise<z.infer<T>> {
    let end = this.#rest.indexOf(10);
    while (end < 0) {
      if (this.#rest.byteLength > MAX_LINE) throw new ExchangeError("the other side sent too long a message");
      const { done, value } = await this.#reader.read();
      if (done) throw new ExchangeError("the transfer ended early");
      this.#rest = new Uint8Array(Buffer.concat([this.#rest, value]));
      end = this.#rest.indexOf(10);
    }
    const text = new TextDecoder().decode(this.#rest.subarray(0, end));
    this.#rest = this.#rest.subarray(end + 1);
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      throw new ExchangeError("the other side sent a message that is not JSON");
    }
    const failure = failed.safeParse(message);
    if (failure.success) throw new ExchangeError(failure.data.error);
    const parsed = schema.safeParse(message);
    if (!parsed.success) throw new ExchangeError(`the other side sent an unexpected message: ${parsed.error.issues[0]?.path.join(".") || "shape"}`);
    return parsed.data;
  }

  /** Hands over exactly `size` bytes as they arrive. */
  async bytes(size: number, take: (part: Uint8Array) => unknown): Promise<void> {
    for (let left = size; left > 0;) {
      if (this.#rest.byteLength === 0) {
        const { done, value } = await this.#reader.read();
        if (done) throw new ExchangeError("the transfer ended early");
        this.#rest = value;
      }
      const part = this.#rest.subarray(0, left);
      await take(part);
      this.#rest = this.#rest.subarray(part.byteLength);
      left -= part.byteLength;
    }
  }

  /** Writes exactly `size` bytes to a new file; null for none. */
  async file(size: number, target: string): Promise<string | null> {
    if (size === 0) return null;
    const file = await open(target, "wx", 0o600);
    try {
      await this.bytes(size, (part) => file.writeFile(part));
    } finally {
      await file.close();
    }
    return target;
  }
}

export const say = (stream: MultiplexedStream, message: unknown) => stream.write(new TextEncoder().encode(`${JSON.stringify(message)}\n`));

export async function sendFile(stream: MultiplexedStream, file: string | null): Promise<void> {
  if (file) for await (const chunk of Bun.file(file).stream()) await stream.write(chunk);
}

/** Serves a stream the other side opened; a failure is told there, where it is decided what it means. */
export async function answer(stream: MultiplexedStream, serve: (incoming: Incoming) => Promise<void>): Promise<void> {
  try {
    await serve(new Incoming(stream));
  } catch (error) {
    // A lost connection has nobody to tell.
    await say(stream, { error: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) }).catch(() => {});
  }
  await stream.end().catch(() => {});
}
