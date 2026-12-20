import { describe, expect, test } from "bun:test";

import { Multiplexer, STREAM_WINDOW, type MultiplexedStream } from "../../src/worker/multiplexer";
import { WorkerProtocolError } from "../../src/worker/protocol";

/** Two ends joined in memory. Frames arrive in order, one per turn; `buffered` is what has not arrived yet. */
function pair() {
  const accepted: MultiplexedStream[] = [];
  const order: string[] = [];
  const side = (name: "coordinator" | "worker", peer: () => Multiplexer) => {
    const queue: (string | Uint8Array)[] = [];
    let running = false;
    const run = async () => {
      running = true;
      for (let frame = queue[0]; frame !== undefined; frame = queue[0]) {
        await Promise.resolve();
        queue.shift();
        if (typeof frame === "string") order.push(frame);
        else { order.push("data"); peer().receive(frame); }
      }
      running = false;
    };
    return new Multiplexer({
      side: name,
      transport: {
        send: (frame) => { queue.push(frame); if (!running) void run(); },
        buffered: () => queue.reduce((total, frame) => total + (typeof frame === "string" ? frame.length : frame.byteLength), 0),
      },
      onStream: (stream) => accepted.push(stream),
    });
  };
  const coordinator: Multiplexer = side("coordinator", () => worker);
  const worker: Multiplexer = side("worker", () => coordinator);
  return { coordinator, worker, accepted, order };
}

async function opened(accepted: MultiplexedStream[]): Promise<MultiplexedStream> {
  while (accepted.length === 0) await Bun.sleep(1);
  return accepted.shift()!;
}

const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(Math.min(bytes, 65_536)));
const large = (bytes: number) => { const block = random(65_536); return new Uint8Array(bytes).map((_, index) => block[index % 65_536]! ^ (index >> 16)); };

describe("the worker connection's streams", () => {
  test("bytes many times the window arrive complete and in order, in both directions", async () => {
    const { coordinator, accepted } = pair();
    const [out, back] = [large(STREAM_WINDOW * 5 + 17), large(STREAM_WINDOW * 3 + 5)];
    const stream = coordinator.open("job");
    const other = await opened(accepted);
    expect(other.label).toBe("job");
    const [received, returned] = await Promise.all([
      new Response(other.readable).bytes(), new Response(stream.readable).bytes(),
      stream.write(out).then(() => stream.end()), other.write(back).then(() => other.end()),
    ]);
    expect(Bun.hash(received)).toBe(Bun.hash(out));
    expect(Bun.hash(returned)).toBe(Bun.hash(back));
  });

  test("a reader that does not read stops only its own stream, at the window", async () => {
    const { worker, accepted } = pair();
    const stuck = worker.open("stuck");
    await opened(accepted);
    let finished = false;
    void stuck.write(large(STREAM_WINDOW + 1)).then(() => { finished = true; });
    const other = worker.open("other");
    const reader = await opened(accepted);
    await Promise.all([other.write(large(STREAM_WINDOW * 2)).then(() => other.end()), new Response(reader.readable).bytes()]);
    expect(finished).toBe(false);
  });

  test("a control message overtakes the rest of a large transfer", async () => {
    const { coordinator, accepted, order } = pair();
    const stream = coordinator.open("bundle");
    const reading = opened(accepted).then((other) => new Response(other.readable).bytes());
    const writing = stream.write(large(STREAM_WINDOW * 4)).then(() => stream.end());
    coordinator.control({ type: "stop" });
    await Promise.all([reading, writing]);
    const at = order.indexOf('{"type":"stop"}');
    expect(at).toBeGreaterThan(-1);
    // What was already handed to the connection goes first, and that is bounded: 64 KiB in frames of 16 KiB, and the open.
    expect(at).toBeLessThanOrEqual(6);
  });

  test("a reset ends both directions and leaves other streams alone", async () => {
    const { coordinator, accepted } = pair();
    const [first, second] = [coordinator.open("first"), coordinator.open("second")];
    const [one, two] = [await opened(accepted), await opened(accepted)];
    const read = new Response(one.readable).bytes();
    first.reset();
    await expect(read).rejects.toThrow("reset");
    await expect(one.write(random(1))).rejects.toThrow("reset");
    await expect(first.write(random(1))).rejects.toThrow("reset");
    await Promise.all([second.write(random(3)).then(() => second.end()), new Response(two.readable).bytes().then((bytes) => expect(bytes.byteLength).toBe(3))]);
  });

  test("losing the connection fails every stream and waiting write", async () => {
    const { coordinator } = pair();
    const stream = coordinator.open("job");
    const write = stream.write(large(STREAM_WINDOW * 2));
    const read = new Response(stream.readable).bytes();
    coordinator.close(new Error("connection lost"));
    await expect(write).rejects.toThrow("connection lost");
    await expect(read).rejects.toThrow("connection lost");
    expect(() => coordinator.open("later")).toThrow("connection lost");
  });

  describe("a peer that breaks the protocol is reported", () => {
    const frame = (kind: number, id: number, payload = new Uint8Array()) => {
      const bytes = new Uint8Array(5 + payload.byteLength);
      new DataView(bytes.buffer).setUint8(0, kind);
      new DataView(bytes.buffer).setUint32(1, id);
      bytes.set(payload, 5);
      return bytes;
    };
    const receiver = () => new Multiplexer({ side: "coordinator", transport: { send: () => undefined, buffered: () => 0 }, onStream: () => undefined });

    test("more data than the window", () => {
      const end = receiver();
      end.receive(frame(1, 1));
      const send = () => { for (let sent = 0; sent <= STREAM_WINDOW; sent += 16_384) end.receive(frame(2, 1, new Uint8Array(16_384))); };
      expect(send).toThrow(WorkerProtocolError);
    });

    test("a stream number of the other side, or one used before", () => {
      expect(() => receiver().receive(frame(1, 2))).toThrow(WorkerProtocolError);
      const end = receiver();
      end.receive(frame(1, 3));
      expect(() => end.receive(frame(1, 3))).toThrow(WorkerProtocolError);
      expect(() => end.receive(frame(1, 1))).toThrow(WorkerProtocolError);
    });

    test("a frame that is too short, too long or of an unknown kind", () => {
      expect(() => receiver().receive(new Uint8Array(2))).toThrow(WorkerProtocolError);
      expect(() => receiver().receive(new Uint8Array(20_000))).toThrow(WorkerProtocolError);
      const end = receiver();
      end.receive(frame(1, 1));
      expect(() => end.receive(frame(9, 1))).toThrow(WorkerProtocolError);
    });

    test("credit beyond the window", () => {
      const end = receiver();
      end.receive(frame(1, 1));
      expect(() => end.receive(frame(5, 1, new Uint8Array([0, 0, 0, 1])))).toThrow(WorkerProtocolError);
    });

    test("data after the end", () => {
      const end = receiver();
      end.receive(frame(1, 1));
      end.receive(frame(3, 1));
      expect(() => end.receive(frame(2, 1, new Uint8Array(1)))).toThrow(WorkerProtocolError);
    });
  });
});
