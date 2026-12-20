// The coordinator's end of every worker connection: the one endpoint workers dial, their handshake, presence and
// leases. It has its own listener, which serves nothing but this protocol.

import type { Server, ServerWebSocket } from "bun";

import type { JobOrigin, WorkerLease, WorkerPresence, Workers } from "../db/workers";
import { NoWorkerError } from "../execution/types";
import { log } from "../log/logger";
import { hashEnrollmentToken, newNonce, verifyProof } from "./identity";
import { ConnectionLostError, Multiplexer, type MultiplexedStream } from "./multiplexer";
import { RunRoutes, type Route } from "./run-routes";
import { MISSED_HEARTBEATS, parseControl, WORKER_PATH, WORKER_PROTOCOL_VERSION, WorkerProtocolError, workerMessageSchema, type CoordinatorMessage, type WorkerMessage } from "./protocol";
import { selectWorkers, slotsOf, type Candidate, type MachineSettings, type WorkerNeeds } from "./selection";

/** A connection that has not proven a key within this time is closed. */
const HANDSHAKE_MS = 10_000;
/** Connections that have not proven a key yet, at once. */
const MAX_UNPROVEN = 32;
const MAX_FRAME_BYTES = 128 * 1024;
/** How many log lines of one worker are taken in a minute; it could send any number. */
const MAX_LOG_LINES = 60;
/** The worker gives its jobs up after this part of the lease, so they have stopped before the coordinator lets them go. */
const WORKER_SHARE = 0.8;

export interface WorkerCoordinatorOptions {
  workers: Workers;
  /** The address workers dial; a worker's proof covers its host. */
  url: string;
  heartbeatMs: number;
  /** How long a silent worker keeps its jobs. */
  leaseMs: number;
  /** What each worker accepts, by name; one that is not named accepts nothing. */
  machines: Readonly<Record<string, MachineSettings>>;
  visibility: (repositoryId: string) => WorkerNeeds["repository"]["visibility"];
  /** The release of this process, which every worker follows. */
  version: string;
}

interface Connection {
  nonce: string;
  worker: { id: string; name: string } | null;
  multiplexer: Multiplexer;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The log lines taken since `since`. */
  logged: { since: number; lines: number };
}

type Socket = ServerWebSocket<Connection>;

export interface JobRequest extends Omit<WorkerNeeds, "repository"> {
  id: string;
  origin: JobOrigin;
}

/** A job a worker holds, from its grant until nothing of it runs there any more. */
export interface WorkerJob {
  /** The worker's name. */
  readonly worker: string;
  readonly lease: string;
  /** What its container gets at most: what the job asked for, else what the operator allows a job there. */
  readonly limits: { memory?: number | undefined; cpus?: number | undefined };
  connected(): boolean;
  /** Opens a stream to the worker, waiting for a lost connection to return; rejects once the job ended there. */
  open(label: string): Promise<MultiplexedStream>;
  /** How it ended: the worker said so, or it was silent for the whole lease. */
  readonly ended: Promise<"released" | "lost">;
  /** Remembers, until the worker connects again, that neither it nor the image has these commands. */
  lacks(image: string, commands: readonly string[]): void;
  /** Lets the job reach these endpoints of its run from its worker; they close with the job at the latest. */
  routes(sockets: Partial<Record<Route, string>>): () => void;
  /** Tells the worker to end it, at once or when it connects again. */
  stop(): void;
}

interface Running {
  workerId: string;
  ended: { promise: Promise<"released" | "lost">; resolve(outcome: "released" | "lost"): void };
  over: boolean;
  wanted: boolean;
  /** Called when the worker connected again or the job ended. */
  changed: Set<() => void>;
}

export class WorkerCoordinator {
  readonly #options: WorkerCoordinatorOptions;
  readonly #connected = new Map<string, Socket>();
  /** The jobs this process gave out, by lease. */
  readonly #running = new Map<string, Running>();
  readonly #routes = new RunRoutes();
  /** The commands a connected worker said that neither it nor an image has. */
  readonly #lacks = new Map<string, Map<string, ReadonlySet<string>>>();
  /** When each worker was last heard, on a clock that never jumps. One that was not heard yet counts from the start of the service. */
  readonly #heard = new Map<string, number>();
  readonly #started = performance.now();
  readonly #sweep: ReturnType<typeof setInterval>;
  #unproven = 0;
  #server: Server<Connection> | null = null;

  constructor(options: WorkerCoordinatorOptions) {
    this.#options = options;
    // Nothing is connected yet, whatever the last process recorded.
    for (const worker of options.workers.list()) options.workers.setPresence(worker.id, "lost");
    this.#sweep = setInterval(() => this.#expireLeases(), Math.max(10, Math.min(options.heartbeatMs, options.leaseMs / 4)));
  }

  /** Opens the listener; it answers 404 to everything but the worker path. */
  listen(address: { hostname: string; port: number }): { url: string } {
    const server = Bun.serve<Connection>({
      ...address,
      fetch: (request, server) => {
        if (new URL(request.url).pathname !== WORKER_PATH) return new Response(null, { status: 404 });
        if (this.#unproven >= MAX_UNPROVEN) return new Response(null, { status: 503 });
        const data = { nonce: newNonce(), worker: null, timer: undefined, logged: { since: 0, lines: 0 } } as unknown as Connection;
        return server.upgrade(request, { data }) ? undefined : new Response(null, { status: 426 });
      },
      websocket: {
        maxPayloadLength: MAX_FRAME_BYTES,
        // Heartbeats keep the connection alive; the silence limit below ends a dead one.
        idleTimeout: 0,
        open: (socket) => this.#open(socket),
        message: (socket, frame) => this.#receive(socket, frame),
        drain: (socket) => socket.data.multiplexer.pump(),
        close: (socket) => this.#closed(socket),
      },
    });
    this.#server = server;
    return { url: server.url.href };
  }

  /** Whether the worker can be given a job now. */
  accepts(workerId: string): boolean {
    const worker = this.#connected.has(workerId) ? this.#options.workers.get(workerId) : null;
    if (worker?.presence !== "connected" || worker.drainedAt || !worker.facts) return false;
    return this.#options.workers.activeLeases(workerId).length < slotsOf({ facts: worker.facts, machine: this.#machine(worker.name) });
  }

  /** Records that the worker runs the job, before it is told to; null when it cannot take it or the job is active elsewhere. */
  grant(workerId: string, jobId: string, origin: JobOrigin | null = null): WorkerLease | null {
    const lease = this.accepts(workerId) ? this.#options.workers.grantLease(workerId, jobId, origin) : null;
    if (lease) this.#running.set(lease.id, { workerId, ended: Promise.withResolvers(), over: false, wanted: true, changed: new Set() });
    return lease;
  }

  #machine(name: string): MachineSettings | undefined {
    return Object.hasOwn(this.#options.machines, name) ? this.#options.machines[name] : undefined;
  }

  /** Throws the `NoWorkerError` that `take` would. */
  check(request: JobRequest): void {
    this.#choose(request);
  }

  /** The best worker that fits; throws a `NoWorkerError` with what is missing when none does. */
  #choose({ id, origin, ...needs }: JobRequest): { worker: Candidate; name: string } {
    const { workers, visibility } = this.#options;
    const { repositoryId } = origin;
    const holder = workers.activeLeases().find((lease) => lease.jobId === id);
    if (holder) throw new NoWorkerError(`an earlier attempt has not ended yet on worker ${workers.get(holder.workerId)?.name ?? holder.workerId}`, true);
    const names = new Map<string, string>();
    const candidates = workers.list().flatMap(({ id: workerId, name, presence, drainedAt, facts }): Candidate[] => {
      if (!facts || !this.#connected.has(workerId)) return [];
      names.set(workerId, name);
      return [{ id: workerId, facts, machine: this.#machine(name), jobs: workers.activeLeases(workerId).length, draining: presence === "draining" || drainedAt !== null, knowsRepository: workers.hasRun(workerId, repositoryId), lacks: (image) => this.#lacks.get(workerId)?.get(image) }];
    });
    const selection = selectWorkers(candidates, { ...needs, repository: { id: repositoryId, visibility: visibility(repositoryId) } });
    if ("reason" in selection) throw new NoWorkerError(selection.reason);
    const [worker] = selection.workers as [Candidate];
    return { worker, name: names.get(worker.id)! };
  }

  /** Gives a job to the best worker that fits; throws a `NoWorkerError` with what is missing when none does. */
  take(request: JobRequest): WorkerJob {
    const { id, origin, ...needs } = request;
    const { worker: { id: workerId, facts, machine }, name } = this.#choose(request);
    const lease = this.grant(workerId, id, origin);
    if (!lease) throw new NoWorkerError("every worker that fits is busy");
    return this.#job(lease, name, {
      // A machine that does not report an amount cannot hold a container to it.
      memory: needs.memory ?? (facts.memory === undefined ? undefined : machine?.memory),
      cpus: needs.cpus ?? (facts.cpus === undefined ? undefined : machine?.cpus),
    });
  }

  #job(lease: WorkerLease, worker: string, limits: WorkerJob["limits"]): WorkerJob {
    const running = this.#running.get(lease.id)!;
    return {
      worker,
      lease: lease.id,
      limits,
      ended: running.ended.promise,
      connected: () => this.#connected.has(lease.workerId),
      lacks: (image, commands) => {
        const images = this.#lacks.get(lease.workerId) ?? new Map<string, ReadonlySet<string>>();
        this.#lacks.set(lease.workerId, images.set(image, new Set([...images.get(image) ?? [], ...commands])));
      },
      routes: (sockets) => {
        if (running.over) throw new Error(`worker ${worker} no longer runs the job`);
        const close = this.#routes.open(lease.jobId, lease.workerId, sockets);
        void running.ended.promise.then(close);
        return close;
      },
      open: async (label) => {
        for (;;) {
          if (running.over) throw new Error(`worker ${worker} no longer runs the job`);
          const stream = this.open(lease.workerId, label);
          if (stream) return stream;
          const { promise, resolve } = Promise.withResolvers<void>();
          running.changed.add(resolve);
          await promise;
          running.changed.delete(resolve);
        }
      },
      stop: () => {
        running.wanted = false;
        const socket = this.#connected.get(lease.workerId);
        if (socket && !running.over) this.#send(socket, { type: "stop", leaseId: lease.id });
      },
    };
  }

  /** Creates a single-use token for a new worker; null when a worker already has the name. */
  enroll(name: string, tokenHash: string, ttlMs: number): { url: string; expiresAt: string } | null {
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    return this.#options.workers.createEnrollment(name, tokenHash, expiresAt) ? { url: this.#options.url, expiresAt } : null;
  }

  /** Opens a stream to a connected worker; null when it is not connected. */
  open(workerId: string, label: string): MultiplexedStream | null {
    return this.#connected.get(workerId)?.data.multiplexer.open(label) ?? null;
  }

  /** Revokes a worker and ends its connection at once; false when there is no such worker. */
  revoke(workerId: string): boolean {
    if (!this.#options.workers.revoke(workerId)) return false;
    const socket = this.#connected.get(workerId);
    // Nothing it still sends counts, such as a heartbeat that crosses the close.
    this.#connected.delete(workerId);
    if (socket) this.#refuse(socket, "revoked", "this worker was revoked on the coordinator");
    this.#options.workers.setPresence(workerId, "lost");
    return true;
  }

  async close(): Promise<void> {
    clearInterval(this.#sweep);
    // Recorded now: the store may be closed before the sockets report their end.
    for (const [workerId, socket] of [...this.#connected]) {
      this.#connected.delete(workerId);
      this.#options.workers.setPresence(workerId, "lost");
      socket.close(1001, "the coordinator is stopping");
    }
    await this.#server?.stop(true);
  }

  #open(socket: Socket): void {
    this.#unproven += 1;
    socket.data.multiplexer = new Multiplexer({
      side: "coordinator",
      transport: { send: (frame) => { socket.send(frame); }, buffered: () => socket.getBufferedAmount() },
      onStream: (stream) => {
        const worker = socket.data.worker;
        if (worker) void this.#routes.serve(worker.id, stream);
        else stream.reset();
      },
    });
    this.#limitSilence(socket, HANDSHAKE_MS);
    this.#send(socket, { type: "challenge", nonce: socket.data.nonce });
  }

  #receive(socket: Socket, frame: string | Buffer): void {
    try {
      if (typeof frame !== "string") {
        if (!socket.data.worker) throw new WorkerProtocolError("stream data before the handshake");
        return socket.data.multiplexer.receive(frame);
      }
      this.#checkProtocol(socket, frame);
      this.#handle(socket, parseControl(workerMessageSchema, frame));
    } catch (error) {
      if (!(error instanceof WorkerProtocolError)) log.error("A worker's message could not be handled", { worker: socket.data.worker?.name }, error);
      else log.warn("A worker broke the protocol", { worker: socket.data.worker?.name, reason: error.message });
      socket.close(1002, error instanceof WorkerProtocolError ? error.message : "internal error");
    }
  }

  /** A worker of another protocol version is told what to upgrade, even when the rest of its message cannot be read. */
  #checkProtocol(socket: Socket, frame: string): void {
    if (socket.data.worker) return;
    let theirs: unknown;
    try {
      theirs = (JSON.parse(frame) as { facts?: { protocol?: unknown } } | null)?.facts?.protocol;
    } catch {
      return;
    }
    if (typeof theirs !== "number" || theirs === WORKER_PROTOCOL_VERSION) return;
    const upgrade = theirs < WORKER_PROTOCOL_VERSION ? "upgrade Conveyor on the worker" : "upgrade Conveyor on the coordinator";
    this.#refuse(socket, "protocol", `the worker speaks protocol ${theirs} and the coordinator ${WORKER_PROTOCOL_VERSION}: ${upgrade}`);
    throw new WorkerProtocolError("incompatible protocol version");
  }

  #handle(socket: Socket, message: WorkerMessage): void {
    const worker = socket.data.worker;
    if (message.type === "join" || message.type === "hello") {
      if (worker) throw new WorkerProtocolError("a second handshake");
      return message.type === "join" ? this.#join(socket, message) : this.#hello(socket, message);
    }
    if (!worker) throw new WorkerProtocolError("a message before the handshake");
    // A connection that was replaced or revoked may still deliver what it had sent.
    if (this.#connected.get(worker.id) !== socket) return;
    this.#hear(socket, worker.id);
    if (message.type === "released") this.#endLease(worker.id, message.leaseId, "released");
    else if (message.type === "log") this.#log(socket, worker.name, message);
    else {
      this.#options.workers.setPresence(worker.id, message.draining ? "draining" : "connected");
      this.#send(socket, { type: "renewed", sequence: message.sequence, jobs: this.#options.workers.activeLeases(worker.id).length });
    }
  }

  #log(socket: Socket, worker: string, { level, at, message, details }: Extract<WorkerMessage, { type: "log" }>): void {
    const { logged } = socket.data;
    if (performance.now() - logged.since > 60_000) Object.assign(logged, { since: performance.now(), lines: 0 });
    logged.lines += 1;
    if (logged.lines <= MAX_LOG_LINES) log[level](`On a worker: ${message}`, { worker, at, ...(details ? { details } : {}) });
    else if (logged.lines === MAX_LOG_LINES + 1) log.warn("A worker logs too much: its next lines are dropped for a minute", { worker });
  }

  #join(socket: Socket, message: Extract<WorkerMessage, { type: "join" }>): void {
    const proven = verifyProof(message.publicKey, message.signature, this.#options.url, socket.data.nonce, { join: { token: message.token } });
    const worker = proven ? this.#options.workers.join(hashEnrollmentToken(message.token), message.publicKey) : null;
    if (!worker) return this.#refuse(socket, "token", "the enrollment token is unknown, expired or already used: create a new one with `conveyor worker enroll`");
    log.info("A worker joined", { worker: worker.name });
    this.#send(socket, { type: "joined", workerId: worker.id });
    socket.close(1000, "joined");
  }

  #hello(socket: Socket, message: Extract<WorkerMessage, { type: "hello" }>): void {
    const { workers, url, heartbeatMs, leaseMs, version } = this.#options;
    const worker = workers.get(message.workerId);
    // An unknown worker and a wrong key get the same answer.
    if (!worker || !verifyProof(worker.publicKey, message.signature, url, socket.data.nonce, { hello: { workerId: message.workerId } })) {
      return this.#refuse(socket, "identity", "the coordinator does not know this worker's key");
    }
    if (worker.revokedAt) return this.#refuse(socket, "revoked", "this worker was revoked on the coordinator");
    // A worker that reconnects before its old connection was noticed as dead takes over from it.
    const previous = this.#connected.get(worker.id);
    this.#expireLeases();
    socket.data.worker = { id: worker.id, name: worker.name };
    this.#unproven -= 1;
    this.#connected.set(worker.id, socket);
    this.#lacks.delete(worker.id);
    previous?.close(1008, "the worker connected again");
    const active = new Set(workers.activeLeases(worker.id).map((lease) => lease.id));
    // A job of the coordinator's last process has nobody waiting for it: the worker ends it and says so.
    const keep = message.leases.filter((lease) => active.has(lease) && this.#running.get(lease)?.wanted);
    // A job the coordinator gave it that it no longer runs died with the worker's last process.
    for (const lease of active) if (!message.leases.includes(lease)) this.#endLease(worker.id, lease, "lost");
    this.#hear(socket, worker.id);
    this.#setPresence(worker, message.draining ? "draining" : "connected", message.facts);
    this.#send(socket, { type: "welcome", version, heartbeatMs, leaseMs: Math.floor(leaseMs * WORKER_SHARE), keep, repositories: [...this.#machine(worker.name)?.repositories ?? []] });
    for (const running of this.#running.values()) if (running.workerId === worker.id) for (const wake of [...running.changed]) wake();
  }

  #setPresence(worker: { id: string; name: string }, presence: WorkerPresence, facts?: Parameters<Workers["setPresence"]>[2]): void {
    this.#options.workers.setPresence(worker.id, presence, facts);
    log.info("A worker's connection changed", { worker: worker.name, presence });
  }

  #hear(socket: Socket, workerId: string): void {
    this.#heard.set(workerId, performance.now());
    this.#limitSilence(socket, this.#options.heartbeatMs * MISSED_HEARTBEATS);
  }

  #limitSilence(socket: Socket, limitMs: number): void {
    clearTimeout(socket.data.timer);
    // A dead peer never answers a close, so the connection is dropped.
    socket.data.timer = setTimeout(() => socket.terminate(), limitMs);
  }

  #closed(socket: Socket): void {
    clearTimeout(socket.data.timer);
    socket.data.multiplexer.close(new ConnectionLostError("the worker's connection was lost"));
    const worker = socket.data.worker;
    if (!worker) {
      this.#unproven -= 1;
      return;
    }
    if (this.#connected.get(worker.id) !== socket) return;
    this.#connected.delete(worker.id);
    this.#setPresence(worker, "lost");
  }

  /** Ends the leases of workers that have been silent for the whole lease; by then they stopped the jobs themselves. */
  #expireLeases(): void {
    for (const lease of this.#options.workers.activeLeases()) {
      if (performance.now() - (this.#heard.get(lease.workerId) ?? this.#started) < this.#options.leaseMs) continue;
      if (this.#endLease(lease.workerId, lease.id, "lost")) log.warn("A worker's job was lost", { worker: this.#options.workers.get(lease.workerId)?.name, job: lease.jobId });
    }
  }

  #endLease(workerId: string, leaseId: string, outcome: "released" | "lost"): boolean {
    const ended = this.#options.workers.endLease(workerId, leaseId, outcome);
    const running = ended ? this.#running.get(leaseId) : undefined;
    if (running) {
      this.#running.delete(leaseId);
      running.over = true;
      running.ended.resolve(outcome);
      for (const wake of [...running.changed]) wake();
    }
    return ended;
  }

  #refuse(socket: Socket, code: Extract<CoordinatorMessage, { type: "refused" }>["code"], reason: string): void {
    this.#send(socket, { type: "refused", code, reason, version: this.#options.version });
    socket.close(1008, code);
  }

  #send(socket: Socket, message: CoordinatorMessage): void {
    socket.data.multiplexer.control(message);
  }
}
