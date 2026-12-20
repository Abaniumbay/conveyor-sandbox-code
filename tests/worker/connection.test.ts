import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConsoleSink, log, type LogRecord } from "../../src/log/logger";
import { joinCoordinator, WorkerRefusedError } from "../../src/worker/client";
import { newEnrollmentToken, newWorkerKey } from "../../src/worker/identity";
import { coordinatorUrl, WORKER_PATH, WORKER_PROTOCOL_VERSION } from "../../src/worker/protocol";
import type { MachineSettings } from "../../src/worker/selection";
import { jobRequest, until, WORKER_FACTS as FACTS, workerWorld } from "../support/worker-world";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const world = (options?: Parameters<typeof workerWorld>[1]) => workerWorld(cleanups, options);

describe("joining", () => {
  test("a token registers a key once; using it again fails", async () => {
    const w = await world();
    const token = w.enroll();
    const identity = await joinCoordinator(w.url, token);
    expect(w.store.workers().list()).toEqual([expect.objectContaining({ id: identity.workerId, name: "pi", publicKey: identity.publicKey, presence: "lost", facts: null })]);
    await expect(joinCoordinator(w.url, token)).rejects.toMatchObject({ code: "token" });
    expect(w.store.workers().list()).toHaveLength(1);
  });

  test("an expired or unknown token fails", async () => {
    const w = await world();
    await expect(joinCoordinator(w.url, w.enroll("late", -1))).rejects.toBeInstanceOf(WorkerRefusedError);
    await expect(joinCoordinator(w.url, newEnrollmentToken())).rejects.toBeInstanceOf(WorkerRefusedError);
    expect(w.store.workers().list()).toEqual([]);
  });

  test("the coordinator stores neither the token nor the private key", async () => {
    const w = await world();
    const token = w.enroll();
    const identity = await joinCoordinator(w.url, token);
    const copy = path.join(await mkdtemp(path.join(tmpdir(), "conveyor-worker-db-")), "copy.sqlite");
    cleanups.push(() => rm(path.dirname(copy), { recursive: true, force: true }));
    w.store.backupTo(copy);
    const stored = Buffer.from(await Bun.file(copy).arrayBuffer());
    expect(stored.includes(identity.publicKey)).toBe(true);
    expect(stored.includes(token)).toBe(false);
    expect(stored.includes(identity.privateKey.split("\n")[1]!)).toBe(false);
  });

  test("the address must be encrypted unless it is this machine", () => {
    expect(coordinatorUrl("wss://workers.example.com/worker")).toBe("wss://workers.example.com/worker");
    expect(coordinatorUrl("ws://127.0.0.1:1/worker")).toBe("ws://127.0.0.1:1/worker");
    for (const address of ["ws://workers.example.com/worker", "http://127.0.0.1/worker", "https://workers.example.com"]) expect(() => coordinatorUrl(address)).toThrow("wss://");
  });
});

describe("connecting", () => {
  test("a joined worker connects with what it says about itself, and drains", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    const { client } = w.start(identity);
    await until(() => w.presence(identity.workerId) === "connected");
    expect(w.store.workers().get(identity.workerId)!.facts).toEqual(FACTS);
    expect(w.coordinator.accepts(identity.workerId)).toBe(true);
    client.drain();
    await until(() => w.presence(identity.workerId) === "draining");
    expect(w.coordinator.accepts(identity.workerId)).toBe(false);
    expect(w.coordinator.grant(identity.workerId, "job-1")).toBeNull();
  });

  test("a drained worker is idle once its jobs ended, also the one that had not reached it yet", async () => {
    const w = await world({ heartbeatMs: 100 });
    const identity = await joinCoordinator(w.url, w.enroll());
    const { client, connected, stop } = w.start(identity);
    await connected();
    const lease = w.coordinator.grant(identity.workerId, "job-1")!;
    client.drain();
    let idle = false;
    const waiting = client.idle(stop.signal).then(() => { idle = true; });
    await until(() => w.presence(identity.workerId) === "draining");
    await Bun.sleep(300);
    expect(idle).toBe(false);
    client.hold(lease.id, () => undefined);
    client.release(lease.id);
    await waiting;
    expect(w.store.workers().activeLeases()).toEqual([]);

    const interrupted = new AbortController();
    const given = client.idle(interrupted.signal);
    interrupted.abort();
    await expect(Promise.all([given, client.idle(interrupted.signal)])).rejects.toThrow();
  });

  test("at each connection a worker learns the coordinator's release and the repositories it may have", async () => {
    const machines: Record<string, MachineSettings> = { pi: { repositories: ["repo", "other"], publicRepositories: false, labels: [] } };
    const w = await world({ machines, version: "2.0.0" });
    const identity = await joinCoordinator(w.url, w.enroll());
    const told: unknown[] = [];
    w.start(identity, { onVersion: (version) => told.push(version), onConnected: ({ repositories }) => told.push(repositories) });
    await until(() => told.length === 2);
    expect(told).toEqual([["repo", "other"], "2.0.0"]);
    delete machines.pi;
    w.cut();
    await until(() => w.presence(identity.workerId) === "lost");
    w.restore();
    await until(() => told.length === 4);
    expect(told.slice(2)).toEqual([[], "2.0.0"]);
  });

  test("a worker's warnings and errors are in the coordinator's log, also those from before it connected, but no flood of them", async () => {
    const w = await world();
    const records: LogRecord[] = [];
    log.configure({ sinks: [{ write: (record) => records.push(record) }] });
    cleanups.push(() => log.configure({ sinks: [new ConsoleSink()] }));
    const identity = await joinCoordinator(w.url, w.enroll());
    w.cut();
    const { client, connected } = w.start(identity);
    const line = { level: "error" as const, at: "2026-01-02T03:04:05.000Z", message: "The disk is full", details: '{"folder":"runs"}' };
    client.report(line);
    client.report(line);
    w.restore();
    await connected();
    const lines = () => records.filter(({ worker, message }) => worker === "pi" && message.startsWith("On a worker: "));
    await until(() => lines().length > 0);
    expect(lines()).toEqual([expect.objectContaining({ level: "error", message: "On a worker: The disk is full", worker: "pi", at: line.at, details: line.details })]);
    for (let index = 0; index < 100; index += 1) client.report({ ...line, details: String(index) });
    await until(() => records.some(({ message }) => message.startsWith("A worker logs too much")));
    const lease = w.coordinator.grant(identity.workerId, "job-1")!;
    client.hold(lease.id, () => undefined);
    client.release(lease.id);
    // The release came after every line.
    await until(() => w.store.workers().activeLeases().length === 0);
    expect(lines()).toHaveLength(60);
    expect(records.filter(({ message }) => message.startsWith("A worker logs too much"))).toHaveLength(1);
  });

  test("a worker with another key cannot connect", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    await expect(w.start({ ...identity, ...newWorkerKey() }).ended).rejects.toMatchObject({ code: "identity" });
    await expect(w.start({ ...identity, workerId: "someone-else" }).ended).rejects.toMatchObject({ code: "identity" });
    expect(w.presence(identity.workerId)).toBe("lost");
  });

  test("revoking ends the connection at once, stops its jobs, and it cannot connect again", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    const { client, ended } = w.start(identity);
    await until(() => w.presence(identity.workerId) === "connected");
    const lease = w.coordinator.grant(identity.workerId, "job-1")!;
    let stopped = false;
    client.hold(lease.id, () => { stopped = true; });
    expect(w.coordinator.revoke(identity.workerId)).toBe(true);
    await expect(ended).rejects.toMatchObject({ code: "revoked" });
    expect(stopped).toBe(true);
    expect(w.presence(identity.workerId)).toBe("lost");
    // It might be ignoring the order to stop, so its job stays taken until the lease has run out.
    expect(w.store.workers().activeLeases()).toHaveLength(1);
    await expect(w.start(identity).ended).rejects.toMatchObject({ code: "revoked" });
    expect(w.coordinator.revoke(identity.workerId)).toBe(false);
  });

  test("another protocol version is refused with what to upgrade", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    await expect(w.start(identity, { facts: { ...FACTS, protocol: WORKER_PROTOCOL_VERSION + 1 } }).ended).rejects.toMatchObject({ code: "protocol", message: expect.stringContaining("upgrade Conveyor on the coordinator") });
  });

  test("the endpoint serves nothing but the worker protocol", async () => {
    const w = await world();
    for (const route of ["/", "/internal/mcp", "/operator-mcp", "/api/v1/snapshot", "/healthz", "/worker/x"]) expect((await fetch(w.direct() + route)).status).toBe(404);
    expect((await fetch(w.direct() + WORKER_PATH)).status).toBe(426);
  });

  test("messages and streams before the handshake, and unknown messages, end the connection", async () => {
    const w = await world();
    for (const frame of ['{"type":"heartbeat","sequence":0,"draining":false}', '{"type":"shell","command":"id"}', new Uint8Array([1, 0, 0, 0, 1])]) {
      const socket = new WebSocket(w.url);
      const code = await new Promise<number>((resolve) => {
        socket.onmessage = () => socket.send(frame);
        socket.onclose = (event) => resolve(event.code);
      });
      expect(code).toBe(1002);
    }
  });

  test("streams carry bytes both ways", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    const answers: string[] = [];
    w.start(identity, { onStream: (stream) => void new Response(stream.readable).text().then((text) => stream.write(new TextEncoder().encode(text.toUpperCase()))).then(() => stream.end()) });
    await until(() => w.presence(identity.workerId) === "connected");
    const stream = w.coordinator.open(identity.workerId, "echo")!;
    const block = "x".repeat(1_000_000);
    await Promise.all([stream.write(new TextEncoder().encode(block)).then(() => stream.end()), new Response(stream.readable).text().then((text) => answers.push(text))]);
    expect(answers[0] === block.toUpperCase()).toBe(true);
  });
});

describe("leases", () => {
  async function working(options: Parameters<typeof world>[0] = {}) {
    const w = await world(options);
    const identity = await joinCoordinator(w.url, w.enroll());
    const worker = w.start(identity);
    await worker.connected();
    const lease = w.coordinator.grant(identity.workerId, "job-1")!;
    const stops: string[] = [];
    worker.client.hold(lease.id, () => { stops.push(lease.id); });
    return { ...w, identity, worker, lease, stops };
  }

  test("a job is never active on two workers, and a worker takes no more than its slots", async () => {
    const w = await working();
    expect(w.coordinator.grant(w.identity.workerId, "job-1")).toBeNull();
    expect(w.coordinator.grant(w.identity.workerId, "job-2")).not.toBeNull();
    expect(w.coordinator.grant(w.identity.workerId, "job-3")).toBeNull();
    w.worker.client.release(w.lease.id);
    await until(() => w.store.workers().activeLeases().length === 1);
    expect(w.coordinator.grant(w.identity.workerId, "job-1")).not.toBeNull();
  });

  test("a connection lost and restored within the lease keeps the job", async () => {
    const w = await working();
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    expect(w.store.workers().activeLeases()).toEqual([w.lease]);
    expect(w.coordinator.grant(w.identity.workerId, "job-2")).toBeNull();
    w.restore();
    await until(() => w.presence(w.identity.workerId) === "connected");
    expect(w.store.workers().activeLeases()).toEqual([w.lease]);
    expect(w.worker.client.leases()).toEqual([w.lease.id]);
    expect(w.stops).toEqual([]);
  });

  test("past the lease the worker has stopped the job before the coordinator counts it as lost", async () => {
    const w = await working({ heartbeatMs: 150, leaseMs: 1_500 });
    w.cut();
    await until(() => w.store.workers().activeLeases().length === 0);
    expect(w.stops).toEqual([w.lease.id]);
    expect(w.worker.client.leases()).toEqual([]);
    expect(w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "worker.leaseEnded").map((event) => event.payload)).toEqual([{ workerId: w.identity.workerId, leaseId: w.lease.id, jobId: "job-1", outcome: "lost" }]);
  });

  test("a job the worker no longer runs when it returns is lost at once", async () => {
    const w = await working();
    // The process that held the job died without a word; a new one starts without it.
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    w.worker.stop.abort();
    await w.worker.ended;
    expect(w.store.workers().activeLeases()).toEqual([w.lease]);
    w.restore();
    w.start(w.identity);
    await until(() => w.presence(w.identity.workerId) === "connected");
    expect(w.store.workers().activeLeases()).toEqual([]);
  });

  test("a worker that returns with a job it no longer holds is told to stop it", async () => {
    const w = await working();
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    w.store.workers().endLease(w.identity.workerId, w.lease.id, "lost");
    w.restore();
    await until(() => w.stops.length === 1);
    expect(w.worker.client.leases()).toEqual([]);
  });

  test("a restarted coordinator has a returning worker end the jobs nobody waits for, and gives them out only then", async () => {
    const w = await working();
    let finish = () => {};
    const other = w.coordinator.grant(w.identity.workerId, "job-2")!;
    w.worker.client.hold(other.id, () => new Promise<void>((resolve) => { finish = resolve; }));
    await w.coordinator.close();
    const next = w.coordinate();
    await until(() => w.stops.length === 1 && w.store.workers().activeLeases().length === 1);
    expect(w.store.workers().activeLeases()).toEqual([other]);
    expect(() => next.take(jobRequest("job-2"))).toThrow("an earlier attempt has not ended yet on worker pi");
    finish();
    await until(() => w.store.workers().activeLeases().length === 0);
    expect(next.take(jobRequest("job-2")).worker).toBe("pi");
  });

  test("a job that could not be stopped stays taken, and stopping it is tried again", async () => {
    const w = await working();
    const job = w.coordinator.take(jobRequest("job-2"));
    let attempts = 0;
    w.worker.client.hold(job.lease, () => { attempts += 1; if (attempts === 1) throw new Error("busy"); });
    job.stop();
    await until(() => attempts === 1);
    expect(w.store.workers().activeLeases().map((lease) => lease.jobId)).toContain("job-2");
    expect(await job.ended).toBe("released");
    expect(attempts).toBe(2);
  }, 30_000);
});

describe("choosing a worker", () => {
  test("a job that never reached the worker is given back when it is stopped, and is not taken any more", async () => {
    const w = await world();
    const identity = await joinCoordinator(w.url, w.enroll());
    const worker = w.start(identity, { facts: { ...FACTS, slots: 1 } });
    await worker.connected();
    const job = w.coordinator.take(jobRequest("a"));
    job.stop();
    expect(await job.ended).toBe("released");
    expect(w.store.workers().activeLeases(identity.workerId)).toEqual([]);
    expect(() => worker.client.hold(job.lease, async () => {})).toThrow("already stopped");
    expect(w.coordinator.take(jobRequest("b")).worker).toBe("pi");
  });

  test("a change to what a worker accepts applies to the next job, and the worker stays connected", async () => {
    const machines: Record<string, MachineSettings> = {};
    const w = await world({ machines });
    const identity = await joinCoordinator(w.url, w.enroll());
    let opened = 0;
    const worker = w.start(identity, { facts: { ...FACTS, slots: 3, memory: 4096, cpus: 4 }, onStream: () => { opened += 1; } });
    await worker.connected();
    expect(() => w.coordinator.take(jobRequest("a"))).toThrow("no connected worker accepts the repository repo");
    machines.pi = { repositories: ["repo"], publicRepositories: false, labels: [], slots: 2, memory: 1024, cpus: 2 };
    expect(() => w.coordinator.take(jobRequest("a", { labels: ["fast"] }))).toThrow("no worker with the label fast");
    machines.pi = { ...machines.pi, labels: ["fast"] };
    // Without a wish of its own a job may use what the operator gives each job.
    expect(w.coordinator.take(jobRequest("a", { labels: ["fast"] })).limits).toEqual({ memory: 1024, cpus: 2 });
    expect(w.coordinator.take(jobRequest("b", { memory: 512, cpus: 1 })).limits).toEqual({ memory: 512, cpus: 1 });
    expect(() => w.coordinator.take(jobRequest("c"))).toThrow("every worker that fits is busy");
    expect(w.presence(identity.workerId)).toBe("connected");
    expect(opened).toBe(0);
  });

  test("a machine that cannot hold a container to a limit is not asked to", async () => {
    const w = await world({ machines: { pi: { repositories: ["repo"], publicRepositories: false, labels: [], memory: 1024, cpus: 2 } } });
    const worker = w.start(await joinCoordinator(w.url, w.enroll()), { facts: FACTS });
    await worker.connected();
    expect(w.coordinator.take(jobRequest("a")).limits).toEqual({ memory: undefined, cpus: undefined });
  });

  test("a public repository goes only to a worker that accepts public ones", async () => {
    const machines: Record<string, MachineSettings> = { pi: { repositories: ["repo"], publicRepositories: false, labels: [] } };
    const w = await world({ machines, visibility: () => "public" });
    const worker = w.start(await joinCoordinator(w.url, w.enroll()));
    await worker.connected();
    expect(() => w.coordinator.take(jobRequest("a"))).toThrow("set publicRepositories");
    machines.pi = { ...machines.pi!, publicRepositories: true };
    expect(w.coordinator.take(jobRequest("a")).worker).toBe("pi");
  });

  test("a job goes to a worker that fits, the one that has the repository's code first, and says what is missing otherwise", async () => {
    const w = await world();
    expect(() => w.coordinator.take(jobRequest("a"))).toThrow("no worker is connected");
    const connect = async (name: string, facts: Partial<typeof FACTS>) => {
      const identity = await joinCoordinator(w.url, w.enroll(name));
      w.start(identity, { facts: { ...FACTS, ...facts } });
      await until(() => w.presence(identity.workerId) === "connected");
    };
    await connect("no-engine", { engine: null });
    expect(() => w.coordinator.take(jobRequest("a"))).toThrow("no worker has Podman");
    await connect("arm", { slots: 2 });
    expect(() => w.coordinator.take(jobRequest("a", { architecture: "x64" }))).toThrow("no worker for linux/amd64");
    await connect("intel", { architecture: "x64", slots: 1 });
    expect(w.coordinator.take(jobRequest("a", { architecture: "arm64" })).worker).toBe("arm");
    expect(w.coordinator.take(jobRequest("b")).worker).toBe("arm");
    expect(w.coordinator.take(jobRequest("c")).worker).toBe("intel");
    expect(() => w.coordinator.take(jobRequest("d"))).toThrow("every worker that fits is busy");
  });
});
