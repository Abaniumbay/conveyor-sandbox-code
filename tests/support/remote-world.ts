import { existsSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { PlacementSetting } from "../../src/config/placement";
import { localBackend } from "../../src/execution/local";
import { placedBackend } from "../../src/execution/remote";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { runTask } from "../../src/tasks/contract";
import { joinCoordinator, WorkerClient } from "../../src/worker/client";
import type { WorkerCoordinatorOptions } from "../../src/worker/coordinator";
import { WorkerJobs } from "../../src/worker/jobs";
import { WorkerRepositories } from "../../src/worker/repositories";
import { WorkerStorage } from "../../src/worker/storage";
import { load } from "../config/run-access-fixture";
import { fakePodman } from "./fake-podman";
import { shortTemporaryDirectory } from "./short-temporary-directory";
import { WORKER_FACTS, workerWorld } from "./worker-world";

const registry = createTaskRegistry();

export const BRANCH = "conveyor/1-r1-change";
export const OK = `printf '{"outcome":"success","summary":"ok"}'`;

export function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

export interface RemoteWorldOptions {
  root?: Record<string, unknown>;
  agents?: NonNullable<Parameters<typeof load>[0]>["agents"];
  /** Without it, the harnesses the worker says it has. */
  harnesses?: Record<string, string>;
  agentEgress?: Record<string, unknown>;
  connection?: Partial<Pick<WorkerCoordinatorOptions, "heartbeatMs" | "leaseMs" | "machines">>;
  noWorkspace?: boolean;
  noWorker?: boolean;
  /** Makes the worker's folder as deep as a long home would. */
  deepWorker?: boolean;
}

/** An item's worktree, the service's side of a script step, and a worker over a connection that can be cut. */
export async function remoteWorld(cleanups: (() => unknown)[], options: RemoteWorldOptions = {}) {
  const base = await shortTemporaryDirectory("cv-rem-", { visibleInSandbox: true, socketPath: "worker/runs/000000000000/net/service-65535.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const podman = await fakePodman(path.join(base, "podman"));
  const [repository, workspace, scripts, seen] = ["repo", "ws", "scripts", "seen"].map((name) => path.join(base, name)) as [string, string, string, string];
  await Promise.all([repository, scripts, seen].map((directory) => mkdir(directory)));
  git(repository, "init", "-q", "-b", "main");
  await mkdir(path.join(repository, "tools"));
  await writeFile(path.join(repository, "tools/check.sh"), `cat > /dev/null; ${OK}\n`);
  await writeFile(path.join(repository, ".gitignore"), "ignored.sh\n");
  await writeFile(path.join(repository, "kept.txt"), "kept\n");
  git(repository, "add", "-A");
  git(repository, "commit", "-qm", "initial");
  git(repository, "worktree", "add", "-q", "-b", BRANCH, workspace);
  const state = path.join(base, "state");
  const config = await load({
    repositories: { repo: options.agentEgress ? { extra: { agentEgress: options.agentEgress } } : {} },
    ...(options.agents ? { agents: options.agents } : {}),
    root: {
      artifacts: `${state}/artifacts`, database: `${state}/db.sqlite`, logs: `${state}/logs`, workspaces: `${state}/workspaces`,
      interruptGrace: "2s", image: { reference: "example.com/app:1" }, containerRuntime: { engine: "podman" }, ...options.root,
    },
  });
  const connection = await workerWorld(cleanups, options.connection);
  config.workers = { listen: "127.0.0.1:0", url: connection.url, heartbeatMs: 25, leaseMs: 60_000, machines: {} };
  const deep = 95 - path.join(base, "worker//runs/000000000000/net/data.sock").length;
  const folder = path.join(base, "worker", options.deepWorker ? "d".repeat(deep) : "");
  /** A worker process, as `conveyor worker` sets it up. */
  const startWorker = async (identity: Awaited<ReturnType<typeof joinCoordinator>>, work = folder) => {
    const repositories = await WorkerRepositories.open(work);
    const jobs = await WorkerJobs.open({
      root: path.join(work, "runs"), repositories, storage: await WorkerStorage.open(work), backend: localBackend, owner: identity.workerId, user: { uid: process.getuid!() || 1000, gid: process.getgid!() || 1000 },
      leases: { hold: (lease, stop) => client.hold(lease, stop), open: (label, signal) => client.open(label, signal) }, harnesses: { "claude-code": "claude", codex: "codex" },
    });
    const started = connection.start(identity, { facts: { ...WORKER_FACTS, ...(options.harnesses ? { harnesses: options.harnesses } : {}), architecture: process.arch === "arm64" ? "arm64" : "x64", memory: 8 * 1024 ** 3, cpus: 4 }, onStream: (stream) => void jobs.serve(stream) });
    const client: WorkerClient = started.client;
    await started.connected();
    return started;
  };
  const identity = options.noWorker ? null : await joinCoordinator(connection.url, connection.enroll());
  const worker = identity ? await startWorker(identity) : null;
  let coordinator = connection.coordinator;
  const execution = placedBackend(localBackend, () => coordinator);
  const run = (body: string | { path: string }, step: { placement?: PlacementSetting; resumed?: boolean; recovery?: string; signal?: AbortSignal; step?: Record<string, unknown>; settings?: Record<string, unknown> } = {}) => (async () => {
    const script = typeof body === "string" ? path.join(scripts, "job.sh") : body.path;
    if (typeof body === "string") await writeFile(script, `${body}\n`);
    return runTask(registry.require("script.run"), {
      context: { repository: { id: "repo", address: "owner/repo", folder: repository, baseBranch: "main", ciMode: "disabled", systemLabels: [] }, run: { stage: "implementation", attempt: 2, taskInstanceId: "check", feedback: "again" } } as never,
      deps: {
        store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => (options.noWorkspace ? null : { path: workspace, branch: BRANCH }) },
        config, repository: { id: "repo", address: "owner/repo", folder: repository, baseBranch: "main" }, issueId: "i1", execution, ...(step.signal ? { signal: step.signal } : {}),
      } as never,
      config: { recovery: step.recovery ?? "replay-safe", script, interpreter: ["sh"], ...step.step, settings: { placement: step.placement ?? "remote", ...step.settings } },
      instance: { id: "check", stage: "implementation", idempotencyKey: "key-1", resumed: step.resumed ?? false },
    });
  })();
  const listing = async (directory: string) => (existsSync(directory) ? await readdir(directory) : []);
  return {
    ...connection, base, seen, repository, workspace, scripts, podman, config, run, startWorker, execution, identity: identity!, worker: worker!,
    /** Another machine in place of the first one, which goes away: nothing on the first can help a later run. */
    replaceWorker: async () => {
      worker!.stop.abort();
      await worker!.ended.catch(() => undefined);
      await rm(folder, { recursive: true, force: true });
      const other = await joinCoordinator(connection.url, connection.enroll("other"));
      await startWorker(other, path.join(base, "second"));
      return other;
    },
    restartCoordinator: async () => { await coordinator.close(); coordinator = connection.coordinate(); },
    /** What the worker still has of any job. */
    leftovers: async () => ({ containers: await podman.containers(), folders: [...(await listing(path.join(folder, "jobs"))), ...(await listing(path.join(folder, "runs")))], leases: connection.store.workers().activeLeases().length }),
    leases: async () => connection.store.workers().itemJobs("i1", 50),
    /** The repositories whose commits the worker keeps. */
    cached: () => listing(path.join(folder, "repositories")),
    runs: async () => (await podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-script-"))),
  };
}

/** A worker on which nothing of any job is left. */
export const NOTHING = { containers: [], folders: [], leases: 0 };
