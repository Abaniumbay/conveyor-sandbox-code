// The routes of an agent run on a worker: its model requests and its Conveyor tool calls. The worker serves the same
// two sockets a local run has and passes each request on; the coordinator makes the request to the run's own endpoints,
// which keep the credential and enforce the grant. The answer is kept until the worker has all of it, so a request whose
// connection was lost is neither repeated nor failed.

import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import http from "node:http";

import { z } from "zod";

import { TRANSFER_ID } from "../workspace/transfer";
import { answer, ExchangeError, Incoming, say } from "./messages";
import { ConnectionLostError, type MultiplexedStream } from "./multiplexer";

export const ROUTE_REQUEST = "job.request";

/** The endpoints an agent run reaches through the coordinator. */
export const ROUTES = ["relay", "mcp"] as const;
export type Route = (typeof ROUTES)[number];

/** One request with its body: prompts with images are the largest. */
const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const MAX_ANSWER_BYTES = 64 * 1024 * 1024;
const CHUNK = 64 * 1024;
/** Requests of one run whose answers are kept at once. */
const MAX_OPEN = 64;

const count = z.number().int().nonnegative();
const headers = z.array(z.tuple([z.string().max(200), z.string().max(64 * 1024)])).max(200);
const requestSchema = z.object({
  job: z.string().regex(TRANSFER_ID),
  route: z.enum(ROUTES),
  /** Names the request, also when it is asked for again after a lost connection. */
  id: z.uuid(),
  method: z.string().regex(/^[A-Z]{1,20}$/),
  path: z.string().startsWith("/").max(8_000),
  headers,
  body: count.max(MAX_REQUEST_BYTES),
  /** The bytes of the answer the worker already has. */
  from: count,
}).strict();
type RouteRequest = z.output<typeof requestSchema>;

const headSchema = z.object({ status: z.number().int().min(200).max(599), headers }).strict();
const partSchema = z.union([z.object({ bytes: count.max(CHUNK) }).strict(), z.object({ end: z.literal(true) }).strict()]);
const doneSchema = z.object({ done: z.literal(true) }).strict();

/** Headers that belong to one connection, not to the request. */
const CONNECTION_HEADERS = new Set(["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "expect"]);
const passedOn = (message: http.IncomingMessage): [string, string][] => Object.entries(message.headers)
  .flatMap(([name, value]) => (value === undefined || CONNECTION_HEADERS.has(name) ? [] : [value].flat().map((each): [string, string] => [name, each])));

/** The answer to one request, kept from its first byte until the worker has the last one. */
class Answer {
  head: z.output<typeof headSchema> | null = null;
  readonly parts: Buffer[] = [];
  end: "complete" | Error | null = null;
  #bytes = 0;
  #changed = Promise.withResolvers<void>();
  readonly #request: http.ClientRequest;

  constructor(socketPath: string, readonly digest: string, { method, path, headers }: RouteRequest, body: Buffer) {
    const grouped: Record<string, string | string[]> = {};
    for (const [name, value] of headers) grouped[name] = Object.hasOwn(grouped, name) ? [grouped[name]!, value].flat() : value;
    this.#request = http.request({ socketPath, method, path, headers: { ...grouped, "content-length": String(body.byteLength) }, agent: false });
    this.#request.once("error", (error) => this.#finish(error));
    this.#request.once("response", (response) => {
      this.head = { status: response.statusCode ?? 502, headers: passedOn(response) };
      this.#notify();
      response.on("data", (chunk: Buffer) => {
        this.#bytes += chunk.byteLength;
        if (this.#bytes > MAX_ANSWER_BYTES) return this.abort(new Error("the answer is too large"));
        this.parts.push(chunk);
        this.#notify();
      });
      response.once("end", () => this.#finish(response.complete ? "complete" : new Error("the answer ended early")));
      response.once("error", (error) => this.#finish(error));
    });
    this.#request.end(body);
  }

  abort(reason: Error): void {
    this.#finish(reason);
    this.#request.destroy();
  }

  /** Sends the answer from byte `from` on, as it arrives. */
  async follow(stream: MultiplexedStream, from: number): Promise<void> {
    let [index, skip, announced] = [0, from, false];
    for (;;) {
      // Taken before the check, so nothing that changes meanwhile is missed.
      const changed = this.#changed.promise;
      const { end } = this;
      if (this.head && !announced) {
        await say(stream, this.head);
        announced = true;
      }
      for (; index < this.parts.length; index += 1) {
        const part = this.parts[index]!;
        for (let at = Math.min(skip, part.byteLength); at < part.byteLength; at += CHUNK) {
          const chunk = part.subarray(at, at + CHUNK);
          await say(stream, { bytes: chunk.byteLength });
          await stream.write(chunk);
        }
        skip = Math.max(0, skip - part.byteLength);
      }
      if (end === "complete") return say(stream, { end: true });
      if (end) throw end;
      await changed;
    }
  }

  #finish(end: "complete" | Error): void {
    this.end ??= end;
    this.#notify();
  }

  #notify(): void {
    this.#changed.resolve();
    this.#changed = Promise.withResolvers<void>();
  }
}

interface Run {
  workerId: string;
  sockets: Partial<Record<Route, string>>;
  answers: Map<string, Answer>;
}

/** The coordinator's side: which run has which endpoints, and the requests under way. */
export class RunRoutes {
  readonly #runs = new Map<string, Run>();

  /** Opens the routes of a job to the one worker that runs it, until the returned function is called. */
  open(job: string, workerId: string, sockets: Run["sockets"]): () => void {
    const run: Run = { workerId, sockets, answers: new Map() };
    this.#runs.set(job, run);
    return () => {
      if (this.#runs.get(job) === run) this.#runs.delete(job);
      for (const answer of run.answers.values()) answer.abort(new Error("the run ended"));
      run.answers.clear();
    };
  }

  /** Answers a request stream of the worker `workerId`. */
  async serve(workerId: string, stream: MultiplexedStream): Promise<void> {
    if (stream.label !== ROUTE_REQUEST) return stream.reset();
    await answer(stream, async (incoming) => {
      const request = await incoming.line(requestSchema);
      const run = this.#runs.get(request.job);
      // The same words for a run that ended and for one of another worker.
      const socket = run?.workerId === workerId ? run.sockets[request.route] : undefined;
      if (!run || !socket) throw new Error("this worker has no such run");
      const body: Buffer[] = [];
      await incoming.bytes(request.body, (part) => body.push(Buffer.from(part)));
      const reply = this.#answer(run, socket, request, Buffer.concat(body));
      try {
        // Read meanwhile, so an agent that goes away ends a request that is still silent.
        await Promise.all([reply.follow(stream, request.from), incoming.line(doneSchema)]);
      } catch (error) {
        // The worker asks for the rest when it is connected again.
        if (error instanceof ConnectionLostError) return;
        reply.abort(error instanceof Error ? error : new Error(String(error)));
        run.answers.delete(request.id);
        throw error;
      }
      run.answers.delete(request.id);
    });
  }

  /** The answer to a request: the one under way when the worker asks again, else the request is made now. */
  #answer(run: Run, socket: string, request: RouteRequest, body: Buffer): Answer {
    const { route, method, path, headers } = request;
    const digest = createHash("sha256").update(JSON.stringify([route, method, path, headers])).update(body).digest("hex");
    const known = run.answers.get(request.id);
    if (known && known.digest !== digest) throw new Error("a request was asked for again with other contents");
    if (known) return known;
    // Asked for again, but its answer was dropped with the process that had it: making it again could repeat a change.
    if (request.from > 0) throw new Error("the answer is no longer available");
    if (run.answers.size >= MAX_OPEN) throw new Error("too many requests are open");
    const reply = new Answer(socket, digest, request, body);
    run.answers.set(request.id, reply);
    return reply;
  }
}

export interface WorkerRoute {
  socketPath: string;
  close(): Promise<void>;
}

/** The worker's side: serves a route of `job` on a socket. `open` gives a stream to the coordinator, waiting for a lost connection. */
export async function serveRoute(options: { socketPath: string; job: string; route: Route; open: (signal: AbortSignal) => Promise<MultiplexedStream> }): Promise<WorkerRoute> {
  const { socketPath, job, route } = options;
  const closed = new AbortController();

  const forward = async (request: http.IncomingMessage, response: http.ServerResponse): Promise<void> => {
    const left = new AbortController();
    response.once("close", () => left.abort());
    const signal = AbortSignal.any([left.signal, closed.signal]);
    const body: Buffer[] = [];
    let size = 0;
    for await (const chunk of request as AsyncIterable<Buffer>) {
      size += chunk.byteLength;
      if (size > MAX_REQUEST_BYTES) return refuse(response, 413, "the request is too large");
      body.push(chunk);
    }
    const asked = { job, route, id: crypto.randomUUID(), method: request.method ?? "GET", path: request.url ?? "/", headers: passedOn(request), body: size };
    for (let received = 0; !signal.aborted;) {
      const stream = await options.open(signal);
      const abandon = () => stream.reset();
      signal.addEventListener("abort", abandon, { once: true });
      try {
        // Not waited for: a refusal comes before the body was taken. What goes wrong here also ends the reading below.
        const send = async () => {
          await say(stream, { ...asked, from: received } satisfies RouteRequest);
          for (const part of body) await stream.write(part);
        };
        send().catch(() => undefined);
        const incoming = new Incoming(stream);
        const head = await incoming.line(headSchema);
        if (!response.headersSent) {
          for (const [name, value] of head.headers) response.appendHeader(name, value);
          response.writeHead(head.status);
          response.flushHeaders();
        }
        for (;;) {
          const part = await incoming.line(partSchema);
          if ("end" in part) break;
          await incoming.bytes(part.bytes, async (bytes) => {
            // Counted as it arrives: after a lost connection the coordinator goes on from exactly here.
            received += bytes.byteLength;
            if (!response.write(Buffer.from(bytes))) await drained(response, signal);
          });
        }
        response.end();
        await say(stream, { done: true }).then(() => stream.end()).catch(() => undefined);
        return;
      } catch (error) {
        stream.reset();
        if (!(error instanceof ConnectionLostError)) throw error;
      } finally {
        signal.removeEventListener("abort", abandon);
      }
    }
  };

  const server = http.createServer((request, response) => {
    forward(request, response).catch((error: unknown) => {
      if (response.headersSent) response.destroy();
      else refuse(response, 502, error instanceof ExchangeError ? error.message : "the coordinator did not answer");
    });
  });
  // Neither route is a proxy.
  for (const event of ["connect", "upgrade"] as const) server.on(event, (_request, socket) => { socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"); });
  server.on("clientError", (_error, socket) => socket.destroy());
  // A request may wait for the connection to come back; the lease bounds that.
  server.requestTimeout = 0;
  await rm(socketPath, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  return {
    socketPath,
    async close() {
      closed.abort();
      const ended = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await ended;
      await rm(socketPath, { force: true });
    },
  };
}

function refuse(response: http.ServerResponse, status: number, message: string): void {
  response.writeHead(status, { "Content-Type": "text/plain", Connection: "close" });
  response.end(message);
}

/** Until the agent took what was written to it, or went away. */
async function drained(response: http.ServerResponse, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  response.once("drain", resolve);
  signal.addEventListener("abort", () => resolve(), { once: true });
  await promise;
  response.off("drain", resolve);
}
