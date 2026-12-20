import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { WorkerClient, type WorkerClientOptions, type WorkerIdentity } from "../../src/worker/client";
import { WorkerCoordinator, type JobRequest, type WorkerCoordinatorOptions } from "../../src/worker/coordinator";
import { hashEnrollmentToken, newEnrollmentToken } from "../../src/worker/identity";
import { WORKER_PATH, WORKER_PROTOCOL_VERSION, type WorkerFacts } from "../../src/worker/protocol";

export const WORKER_FACTS: WorkerFacts = { protocol: WORKER_PROTOCOL_VERSION, version: "1.0.0", architecture: "arm64", slots: 2, engine: { name: "podman", version: "4.9.3" }, harnesses: { "claude-code": "2.1.0" } };

/** Every worker of a test accepts the repository `repo`. */
const MACHINES = Object.fromEntries(["pi", "arm", "intel", "no-engine"].map((name) => [name, { repositories: ["repo"], publicRepositories: false, labels: [] }]));
/** A job of that repository. */
export const jobRequest = (id: string, needs: Partial<JobRequest> = {}): JobRequest => ({ id, origin: { repositoryId: "repo", itemId: "repo:1", stageId: "verify", stepId: "check" }, labels: [], ...needs });

/** Waits for a condition; the limit only guards against a hang. */
export async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > 20_000) throw new Error("the condition never held");
    await Bun.sleep(5);
  }
}

/**
 * A coordinator behind a proxy that can be cut, as a reverse proxy or the network would. A cut is noticed at once; the
 * heartbeat is slow, so that a busy machine never looks like a lost one.
 */
export async function workerWorld(cleanups: (() => unknown)[], options: Partial<Pick<WorkerCoordinatorOptions, "heartbeatMs" | "leaseMs" | "machines" | "visibility" | "version">> = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-worker-"));
  const store = await ConveyorStore.open(path.join(directory, "db.sqlite"));
  let up = true;
  let target = 0;
  const pipes = new Set<net.Socket>();
  const proxy = net.createServer((client) => {
    if (!up) return void client.destroy();
    const upstream = net.connect(target, "127.0.0.1");
    for (const [from, to] of [[client, upstream], [upstream, client]] as const) {
      pipes.add(from);
      from.on("error", () => to.destroy()).on("close", () => { pipes.delete(from); to.destroy(); }).pipe(to);
    }
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const url = `ws://127.0.0.1:${(proxy.address() as net.AddressInfo).port}${WORKER_PATH}`;
  let current: WorkerCoordinator;
  const coordinate = () => {
    current = new WorkerCoordinator({ workers: store.workers(), url, heartbeatMs: 2_000, leaseMs: 60_000, machines: MACHINES, visibility: () => "private", version: WORKER_FACTS.version, ...options });
    target = Number(new URL(current.listen({ hostname: "127.0.0.1", port: 0 }).url).port);
    return current;
  };
  const coordinator = coordinate();
  cleanups.push(async () => {
    await current.close();
    for (const pipe of pipes) pipe.destroy();
    proxy.close();
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const enroll = (name = "pi", ttlMs = 60_000) => {
    const token = newEnrollmentToken();
    if (!store.workers().createEnrollment(name, hashEnrollmentToken(token), new Date(Date.now() + ttlMs).toISOString())) throw new Error(`${name} is already a worker`);
    return token;
  };
  const start = (identity: WorkerIdentity, more: Partial<WorkerClientOptions> = {}) => {
    const stop = new AbortController();
    let welcomes = 0;
    const client = new WorkerClient({ identity, facts: WORKER_FACTS, retryMs: [5], ...more, onConnected: (welcome) => { welcomes += 1; more.onConnected?.(welcome); } });
    const ended = client.run(stop.signal);
    ended.catch(() => undefined);
    cleanups.push(async () => { stop.abort(); await ended.catch(() => undefined); });
    /** Until the worker itself knows: the coordinator counts it as connected a moment earlier. */
    const connected = () => until(() => welcomes > 0);
    return { client, ended, stop, connected };
  };
  const presence = (id: string) => store.workers().get(id)?.presence;
  return {
    store, coordinator, url, enroll, start, presence, coordinate,
    direct: () => `http://127.0.0.1:${target}`,
    cut: () => { up = false; for (const pipe of pipes) pipe.destroy(); },
    restore: () => { up = true; },
  };
}
