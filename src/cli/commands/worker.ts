import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import type { JobOrigin } from "../../db/workers";
import { localBackend } from "../../execution/local";
import { assertServiceUser, runEngine } from "../../isolation/container-launch";
import { MAX_SOCKET_PATH } from "../../isolation/run-network";
import { log, type LogRecord } from "../../log/logger";
import { BUILD } from "../../version";
import { joinCoordinator, WorkerClient, WorkerRefusedError, type WorkerIdentity, type WorkerLogLine } from "../../worker/client";
import { ReleaseFollower } from "../../worker/follower";
import { hashEnrollmentToken, newEnrollmentToken } from "../../worker/identity";
import { jobSocketPath, WorkerJobs } from "../../worker/jobs";
import { WorkerRepositories } from "../../worker/repositories";
import { WorkerStorage, storageLimits } from "../../worker/storage";
import { coordinatorUrl, MAX_LOG_DETAILS, MAX_LOG_MESSAGE, WORKER_PROTOCOL_VERSION, type WorkerFacts } from "../../worker/protocol";
import { CliError, EXIT, parseDuration } from "../args";
import { positional, printJson, type Command, type CommandContext } from "../command";
import { control } from "../control-client";
import { PLUGINS } from "../plugins";
import { claimPidFile } from "../process-lock";
import { prompt, readSecretFile } from "../secret-input";
import { systemd } from "./service";

interface ListedWorker { id: string; name: string; presence: string; presenceAt: string; drainedAt: string | null; facts: WorkerFacts | null; jobs: ({ since: string } & Partial<JobOrigin>)[] }

interface WorkerStepView { origin: JobOrigin | null; startedAt: string; finishedAt: string | null; outcome: "released" | "lost" | "running" }

const identityFile = (home: string) => path.join(home, "worker.json");
const identitySchema = z.object({ coordinator: z.string(), workerId: z.string(), publicKey: z.string(), privateKey: z.string() }).strict();

export const workerEnroll: Command = {
  name: "worker enroll",
  usage: "<name>",
  summary: "create a single-use token with which another machine joins as a worker",
  details: "Runs on the coordinator. Only a hash of the token is stored: copy it now.",
  options: { expires: { type: "string", value: "<duration>", description: "how long the token can be used (default: 15m, at most 7d)" } },
  async run(context) {
    const name = positional(context, 0, "name");
    const ttlMs = parseDuration(String(context.options.expires ?? "15m"), "--expires");
    const token = newEnrollmentToken();
    const { url, expiresAt } = await control<{ url: string; expiresAt: string }>(context, "POST", "/v1/workers", { name, tokenHash: hashEnrollmentToken(token), ttlMs });
    if (context.json) return printJson(context, { name, url, expiresAt, token });
    context.out(`On the new machine, run\n  conveyor worker join ${url}\nand enter this token. It is shown only once, works once and expires at ${expiresAt}:\n${token}`);
  },
};

export const workerList: Command = {
  name: "worker list",
  summary: "list the machines that joined as workers",
  async run(context) {
    const workers = await control<ListedWorker[]>(context, "GET", "/v1/workers");
    if (context.json) return printJson(context, workers);
    if (workers.length === 0) return context.out("No worker has joined.");
    for (const listed of workers) {
      context.out(workerLine(listed));
      for (const { itemId, stageId, stepId, since } of listed.jobs) if (itemId) context.out(`  ${itemId} ${stageId}.${stepId} since ${since}`);
    }
  },
};

/** How `worker list` and `worker show` print a worker. */
function workerLine({ name, presence, presenceAt, drainedAt, facts, jobs }: ListedWorker): string {
  const about = facts
    ? [`${jobs.length}/${facts.slots} jobs`, facts.architecture, `Conveyor ${facts.version}`, facts.engine ? `${facts.engine.name} ${facts.engine.version}` : "no container engine",
        ...Object.entries(facts.harnesses).map(([harness, version]) => `${harness} ${version}`)].join(", ")
    : "never connected";
  return `${name}  ${presence} since ${presenceAt}${drainedAt ? `, drained since ${drainedAt}` : ""}  ${about}`;
}

const STEPS_SHOWN = 20;

/** The --limit option of worker show. */
function stepLimit(context: CommandContext): number {
  const text = context.options.limit === undefined ? String(STEPS_SHOWN) : String(context.options.limit);
  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > 200) throw new CliError("--limit must be a whole number from 1 to 200", EXIT.usage);
  return Number(text);
}

/** 125 s as 2m05s. */
function lasted(startedAt: string, finishedAt: string): string {
  const seconds = Math.max(0, Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000));
  return seconds < 60 ? `${seconds}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s` : `${Math.floor(seconds / 3600)}h${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m${String(seconds % 60).padStart(2, "0")}s`;
}

export const workerShow: Command = {
  name: "worker show",
  usage: "<name>",
  summary: "show a worker and the steps it ran most recently, newest first",
  options: { limit: { type: "string", value: "<n>", description: "how many steps to show, from 1 to 200 (default: 20)" } },
  async run(context) {
    const name = positional(context, 0, "name");
    const limit = stepLimit(context);
    const shown = await control<{ worker: ListedWorker; steps: WorkerStepView[] }>(context, "GET", `/v1/workers/steps?name=${encodeURIComponent(name)}&limit=${limit}`);
    if (context.json) return printJson(context, shown);
    context.out(workerLine(shown.worker));
    if (shown.steps.length === 0) {
      context.out("It ran no steps.");
      return;
    }
    for (const { origin, startedAt, finishedAt, outcome } of shown.steps) {
      const step = origin ? `${origin.repositoryId}  ${origin.itemId}  ${origin.stageId}.${origin.stepId}` : "(forgotten item)";
      context.out(`  ${step}  ${startedAt}  ${finishedAt ? lasted(startedAt, finishedAt) : "running"}  ${outcome}`);
    }
  },
};

export const workerDrain: Command = {
  name: "worker drain",
  usage: "<name>",
  summary: "let a worker finish its jobs and take no new ones, for example before maintenance",
  details: "Runs on the coordinator. It lasts until conveyor worker resume, also across restarts.",
  async run(context) {
    const name = positional(context, 0, "name");
    const { jobs } = await control<{ jobs: number }>(context, "POST", "/v1/workers/drain", { name });
    if (context.json) return printJson(context, { name, drained: true, jobs });
    context.out(`Worker ${name} takes no new jobs. ${jobs === 0 ? "It runs none now." : `It still runs ${jobs}; conveyor worker list shows when they ended.`}`);
  },
};

export const workerResume: Command = {
  name: "worker resume",
  usage: "<name>",
  summary: "let a drained worker take jobs again",
  async run(context) {
    const name = positional(context, 0, "name");
    await control(context, "DELETE", "/v1/workers/drain", { name });
    if (context.json) printJson(context, { name, drained: false });
    else context.out(`Worker ${name} takes jobs again.`);
  },
};

export const workerRevoke: Command = {
  name: "worker revoke",
  usage: "<name>",
  summary: "revoke a worker: its connection ends at once and it can never connect again",
  async run(context) {
    const name = positional(context, 0, "name");
    await control(context, "DELETE", "/v1/workers", { name });
    if (context.json) printJson(context, { name, revoked: true });
    else context.out(`Revoked worker ${name}.`);
  },
};

export const workerJoin: Command = {
  name: "worker join",
  usage: "<coordinator-url>",
  summary: "register this machine as a worker of a coordinator, with a token from conveyor worker enroll",
  details: "Creates this machine's own key and keeps it in <home>/worker.json, readable only by this account. Then start the worker with conveyor worker.",
  options: { "token-file": { type: "string", value: "<file|->", description: "read the token from a file (- for stdin) instead of a prompt" } },
  async run(context) {
    let address: string;
    try {
      address = coordinatorUrl(positional(context, 0, "coordinator-url"));
    } catch (error) {
      throw new CliError(error instanceof Error ? error.message : String(error), EXIT.usage);
    }
    const file = identityFile(context.paths.home);
    // Checked before the token is used up; the exclusive write below is what guarantees it.
    if (await Bun.file(file).exists()) throw new CliError(`this machine already joined as a worker (${file}); delete that file to join again`, EXIT.failure);
    const tokenFile = context.options["token-file"];
    const token = (typeof tokenFile === "string" ? await readSecretFile(tokenFile) : await prompt("Enrollment token: ", context.interactive, true)).trim();
    await mkdir(context.paths.home, { recursive: true, mode: 0o700 });
    const identity = await joinCoordinator(address, token).catch((error: unknown) => {
      throw new CliError(`could not join: ${error instanceof Error ? error.message : String(error)}`, error instanceof WorkerRefusedError ? EXIT.rejected : EXIT.unavailable);
    });
    await writeFile(file, `${JSON.stringify(identity, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    if (context.json) printJson(context, { workerId: identity.workerId, coordinator: identity.coordinator });
    else context.out("Joined. Start the worker with: conveyor worker");
  },
};

/** The version a program prints, or null when it is not installed or does not answer. */
export async function versionOf(command: string): Promise<string | null> {
  const executable = Bun.which(command, { PATH: process.env.PATH ?? "" });
  if (!executable) return null;
  const child = Bun.spawn([executable, "--version"], { stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 10_000 });
  const [output, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return exitCode === 0 ? /\d+(?:\.\d+)+\S*/.exec(output)?.[0].slice(0, 100) ?? null : null;
}

const podmanInfoSchema = z.object({
  host: z.object({ cgroupControllers: z.array(z.string()).nullable(), memTotal: z.number().int().positive(), cpus: z.number().int().positive() }),
  store: z.object({ graphRoot: z.string() }).optional(),
});
export type PodmanInfo = z.output<typeof podmanInfoSchema>;

export async function podmanInfo(): Promise<PodmanInfo> {
  const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const { code, stdout, stderr, timedOut } = await runEngine("podman", ["info", "--format", "json"], environment, 30_000);
  if (code !== 0) throw new Error(timedOut ? "podman info did not answer" : stderr.trim() || `podman info failed with exit code ${code}`);
  return podmanInfoSchema.parse(JSON.parse(stdout));
}

/** The memory and CPUs a container can be held to: without the cgroup controller Podman refuses or ignores the limit. */
async function enforceable(): Promise<Pick<WorkerFacts, "memory" | "cpus">> {
  try {
    const { host } = await podmanInfo();
    const controllers = host.cgroupControllers ?? [];
    return { ...(controllers.includes("memory") ? { memory: host.memTotal } : {}), ...(controllers.includes("cpu") ? { cpus: host.cpus } : {}) };
  } catch (error) {
    log.warn("Podman did not say which limits it can enforce", {}, error);
    return {};
  }
}

/** The versions of the harnesses on this machine, by harness type. */
export async function installedHarnesses(): Promise<Record<string, string>> {
  const found = await Promise.all(PLUGINS.map(async (plugin) => {
    const version = plugin.role === "harness" && plugin.executable ? await versionOf(plugin.executable) : null;
    return version ? [[plugin.type, version] as const] : [];
  }));
  return Object.fromEntries(found.flat());
}

async function describeMachine(slots: number): Promise<WorkerFacts> {
  if (process.arch !== "arm64" && process.arch !== "x64") throw new CliError(`a worker cannot run on ${process.arch}`, EXIT.failure);
  const [podman, harnesses] = await Promise.all([versionOf("podman"), installedHarnesses()]);
  return {
    protocol: WORKER_PROTOCOL_VERSION,
    version: BUILD.version,
    architecture: process.arch,
    slots,
    engine: podman ? { name: "podman", version: podman } : null,
    ...(podman ? await enforceable() : {}),
    harnesses,
  };
}

/** Measuring the images and package caches reads the whole disk, so it happens at most this often. */
const SWEEP_EVERY_MS = 60 * 60_000;

/** Who this machine is to its coordinator. */
export async function readIdentity(home: string): Promise<WorkerIdentity> {
  const file = identityFile(home);
  const stored = await readFile(file, "utf8").catch(() => null);
  if (stored === null) throw new CliError(`this machine has not joined a coordinator (no ${file}): run conveyor worker join first`, EXIT.config);
  try {
    return identitySchema.parse(JSON.parse(stored));
  } catch {
    throw new CliError(`${file} is not a worker identity: delete it and join again`, EXIT.config);
  }
}

/** What earlier jobs left on this machine, and how it stays within its limits. */
async function workerDisk(folder: string) {
  const [repositories, storage, limits] = [await WorkerRepositories.open(folder), await WorkerStorage.open(folder), await storageLimits(folder)];
  let sweptAt = -Infinity;
  return {
    repositories, storage,
    prune: async (): Promise<void> => {
      try {
        await repositories.prune(limits.repositories);
        if (performance.now() - sweptAt < SWEEP_EVERY_MS) return;
        sweptAt = performance.now();
        await storage.sweep(limits.engine);
      } catch (error) {
        log.warn("What earlier jobs left could not be pruned", {}, error);
      }
    },
    keepOnly: async (ids: readonly string[]): Promise<void> => {
      try {
        await Promise.all([repositories.keepOnly(ids), storage.keepOnly(ids)]);
      } catch (error) {
        log.warn("The code of a repository this worker no longer has could not be removed", {}, error);
      }
    },
  };
}

/** The --slots option. */
export function workerSlots(context: CommandContext): number {
  const slots = Number(context.options.slots ?? "1");
  if (!Number.isInteger(slots) || slots < 1 || slots > 64) throw new CliError("--slots must be a number from 1 to 64", EXIT.usage);
  return slots;
}

/** A warning or an error as the coordinator logs it. */
function lineOf({ time, level, message, ...fields }: LogRecord): WorkerLogLine | null {
  if (level !== "warn" && level !== "error") return null;
  return { level, at: time, message: message.slice(0, MAX_LOG_MESSAGE) || "(no message)", details: Object.keys(fields).length > 0 ? JSON.stringify(fields).slice(0, MAX_LOG_DETAILS) : "" };
}

export const worker: Command = {
  name: "worker",
  summary: "run this machine as a worker: stay connected to the coordinator it joined and run its jobs",
  details: "Opens one outbound encrypted connection and listens on nothing. Runs until it is stopped or the coordinator revokes it.",
  options: { slots: { type: "string", value: "<n>", description: "how many jobs this machine takes at once (default: 1)" } },
  async run(context) {
    const slots = workerSlots(context);
    const identity = await readIdentity(context.paths.home);
    const user = { uid: process.getuid!(), gid: process.getgid!() };
    try {
      assertServiceUser(user);
    } catch (error) {
      throw new CliError(`a worker cannot run as root: ${error instanceof Error ? error.message : String(error)}`, EXIT.config);
    }
    const folder = path.join(await realpath(context.paths.home), "worker");
    const runs = path.join(folder, "runs");
    const excess = Buffer.byteLength(jobSocketPath(runs)) - MAX_SOCKET_PATH;
    if (excess > 0) throw new CliError(`no job could run below ${runs}: the path of its Unix sockets would be ${excess} bytes too long; move ${context.paths.home} to a shorter path and name it with --home`, EXIT.config);
    const stop = new AbortController();
    const onSignal = () => stop.abort();
    process.once("SIGINT", onSignal).once("SIGTERM", onSignal);
    await claimPidFile(context.paths.run, "worker").catch((error: unknown) => {
      throw new CliError(error instanceof Error ? error.message : String(error), EXIT.failure);
    });
    // Only a service manager starts the other release after this process ended.
    const prefix = process.env.INVOCATION_ID ? await systemd.prefix() : null;
    const client: WorkerClient = new WorkerClient({
      identity, facts: await describeMachine(slots),
      onVersion: prefix ? (version) => follower?.follow(version) : undefined,
      onConnected: ({ repositories }) => {
        context.out("Connected to the coordinator.");
        void disk.keepOnly(repositories);
      },
      onStream: (stream) => void jobs.serve(stream),
    });
    const follower = prefix
      ? new ReleaseFollower({ prefix, running: BUILD.version, client, signal: stop.signal, onSwitched: () => stop.abort() })
      : null;
    // First of all, so that what goes wrong while it starts reaches the coordinator too.
    const detach = log.attach({ write: (record) => { const line = lineOf(record); if (line) client.report(line); } });
    const disk = await workerDisk(folder);
    const jobs = await WorkerJobs.open({
      root: runs, repositories: disk.repositories, storage: disk.storage, backend: localBackend, owner: identity.workerId, user,
      leases: { hold: (lease, stopJob) => client.hold(lease, async () => { await stopJob(); void disk.prune(); }), open: (label, signal) => client.open(label, signal) },
      harnesses: Object.fromEntries(PLUGINS.flatMap((plugin) => (plugin.role === "harness" && plugin.executable ? [[plugin.type, plugin.executable]] : []))),
    });
    void disk.prune();
    try {
      await client.run(stop.signal);
    } catch (error) {
      if (error instanceof WorkerRefusedError) throw new CliError(`the coordinator refused this worker: ${error.message}`, EXIT.rejected);
      throw error;
    } finally {
      process.off("SIGINT", onSignal).off("SIGTERM", onSignal);
      detach();
    }
  },
};
