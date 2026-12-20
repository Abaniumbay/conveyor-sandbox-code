// The jobs on a worker. Each is a script or an agent run in a container over the job's own copy of the code, started
// through the same launch as on the coordinator's host. Whatever ends a job (the coordinator, the lease, the worker's own stop), its
// container, network and folders are gone before its lease is released.

import { createHash } from "node:crypto";
import { chmod, mkdir, open, readdir, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";

import type { ExecutionBackend, ExecutionProcess, PreparedExecution } from "../execution/types";
import { CONTAINER_WORKSPACE, removeOwnedContainers, type ContainerMount } from "../isolation/container-launch";
import type { ContainerScriptJob } from "../isolation/script-launch";
import { log } from "../log/logger";
import type { WorkerClient } from "./client";
import { serveCode } from "./code-exchange";
import { prepareAgentRun } from "./agent-launch";
import { agentSpecSchema, MAX_AGENT_OUTPUT_BYTES, MAX_OUTPUT_BYTES, OPEN_JOB, openSchema, OUTPUT_CHUNK, PREPARE_AGENT, PREPARE_JOB, RETURN_FILES, returnFilesSchema, RUN_JOB, runSchema, scriptSpecSchema, stopSchema, type ScriptSpec, type SentFile } from "./job-protocol";
import { answer, say, type Incoming } from "./messages";
import type { MultiplexedStream } from "./multiplexer";
import { receivePrivateFiles, sendPrivateFiles, type PrivateRoots } from "./private-files";
import { ROUTE_REQUEST } from "./run-routes";
import { removeTree, type OriginRef, type WorkerRepositories } from "./repositories";
import type { WorkerStorage } from "./storage";
import { transferGit } from "../workspace/transfer";

/** Bounds each engine call that removes a leftover container. */
const REMOVE_MS = 30_000;
const STREAMS = ["stdout", "stderr"] as const;
type StreamName = (typeof STREAMS)[number];

/** A run's output on disk, so a connection that was lost can read on where it stopped. */
class Output {
  readonly written = { stdout: 0, stderr: 0 };
  end: { exit: number } | { error: string } | null = null;
  #changed = Promise.withResolvers<void>();

  private constructor(private readonly files: Record<StreamName, FileHandle>, private readonly limit: number) {}

  static async open(directory: string, limit: number): Promise<Output> {
    const [stdout, stderr] = await Promise.all([open(path.join(directory, "stdout"), "wx+", 0o600), open(path.join(directory, "stderr"), "wx+", 0o600)]);
    return new Output({ stdout, stderr }, limit);
  }

  async append(name: StreamName, bytes: Uint8Array): Promise<void> {
    if (this.written.stdout + this.written.stderr + bytes.byteLength > this.limit) throw new Error(`it wrote more than ${this.limit} bytes of output`);
    await this.files[name].write(bytes, 0, bytes.byteLength, this.written[name]);
    this.written[name] += bytes.byteLength;
    this.#notify();
  }

  finish(end: NonNullable<Output["end"]>): void {
    this.end ??= end;
    this.#notify();
  }

  /** Sends everything from `from` on, as it is written, then how the run ended. */
  async follow(stream: MultiplexedStream, from: Record<StreamName, number>): Promise<void> {
    const sent = { ...from };
    for (;;) {
      // Taken before the check, so nothing that changes meanwhile is missed.
      const changed = this.#changed.promise;
      const end = this.end;
      for (const name of STREAMS) {
        while (sent[name] < this.written[name]) {
          const chunk = new Uint8Array(Math.min(OUTPUT_CHUNK, this.written[name] - sent[name]));
          const { bytesRead } = await this.files[name].read(chunk, 0, chunk.byteLength, sent[name]);
          await say(stream, { [name]: bytesRead });
          await stream.write(chunk.subarray(0, bytesRead));
          sent[name] += bytesRead;
        }
      }
      if (end) return say(stream, end);
      await changed;
    }
  }

  async close(): Promise<void> {
    this.finish({ error: "the job was stopped" });
    await Promise.all(STREAMS.map((name) => this.files[name].close()));
  }

  #notify(): void {
    this.#changed.resolve();
    this.#changed = Promise.withResolvers<void>();
  }
}

interface Job {
  lease: string;
  stopped: AbortController;
  /** The streams that work on it, and when each is done. */
  work: Map<MultiplexedStream, Promise<void>>;
  workspace: string | null;
  prepared: PreparedExecution | null;
  /** The private folders of an agent run, and whether it may change its working folder. */
  agent: { roots: PrivateRoots; writable: boolean } | null;
  output: Output | null;
  process: ExecutionProcess | null;
  /** The run from its start until its container is gone. */
  run: Promise<void> | null;
}

export interface WorkerJobsOptions {
  /** Holds the jobs' private folders. */
  root: string;
  repositories: WorkerRepositories;
  storage: Pick<WorkerStorage, "use" | "done">;
  backend: Pick<ExecutionBackend, "script" | "agent">;
  leases: Pick<WorkerClient, "hold" | "open">;
  /** The executable of each harness type Conveyor knows. */
  harnesses: Readonly<Record<string, string>>;
  /** Marks this worker's containers. */
  owner: string;
  user: { uid: number; gid: number };
}

/** A job's folder has a short name: the run network puts sockets in it, and their paths are limited to about a hundred bytes. */
const folderName = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 12);

/** The longest path of a socket that a job below `root` needs. */
export const jobSocketPath = (root: string) => path.join(root, folderName(""), "net", "control.sock");

export class WorkerJobs {
  readonly #options: WorkerJobsOptions;
  readonly #jobs = new Map<string, Job>();

  private constructor(options: WorkerJobsOptions) {
    this.#options = options;
  }

  /** Opens the folder, after removing what an earlier process that died left running and on disk. */
  static async open(options: WorkerJobsOptions): Promise<WorkerJobs> {
    const podman = Bun.which("podman", { PATH: process.env.PATH ?? "" });
    const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    if (podman) await removeOwnedContainers(podman, options.owner, environment, REMOVE_MS);
    await removeTree(options.root);
    await mkdir(options.root, { recursive: true, mode: 0o700 });
    return new WorkerJobs(options);
  }

  /** Answers a stream the coordinator opened. */
  async serve(stream: MultiplexedStream): Promise<void> {
    const done = Promise.withResolvers<void>();
    let mine: Job | undefined;
    const claim = (id: string): Job => {
      const job = this.#jobs.get(id);
      if (!job || job.stopped.signal.aborted) throw new Error(`job ${id} is not here`);
      mine = job;
      job.work.set(stream, done.promise);
      return job;
    };
    const steps: Record<string, (incoming: Incoming) => Promise<void>> = {
      [OPEN_JOB]: (incoming) => this.#open(stream, incoming),
      [PREPARE_JOB]: (incoming) => this.#prepare(stream, incoming, claim),
      [PREPARE_AGENT]: (incoming) => this.#prepareAgent(stream, incoming, claim),
      [RUN_JOB]: (incoming) => this.#run(stream, incoming, claim),
      [RETURN_FILES]: (incoming) => this.#returnFiles(stream, incoming, claim),
    };
    try {
      const step = steps[stream.label];
      if (step) await answer(stream, step);
      else if (!(await serveCode(stream, this.#options.repositories, claim, (id, refs) => this.#setOrigin(claim(id), id, refs)))) stream.reset();
    } finally {
      mine?.work.delete(stream);
      done.resolve();
    }
  }

  async #open(stream: MultiplexedStream, incoming: Incoming): Promise<void> {
    const { job: id, lease } = await incoming.line(openSchema);
    if (this.#jobs.has(id)) throw new Error(`job ${id} is already here`);
    const job: Job = { lease, stopped: new AbortController(), work: new Map(), workspace: null, prepared: null, agent: null, output: null, process: null, run: null };
    this.#options.leases.hold(lease, () => this.#stop(id, job));
    this.#jobs.set(id, job);
    log.info("A job started", { job: id });
    await say(stream, { ready: true });
  }

  async #prepare(stream: MultiplexedStream, incoming: Incoming, claim: (id: string) => Job): Promise<void> {
    const spec = await incoming.line(scriptSpecSchema);
    const job = claim(spec.job);
    if (job.prepared) throw new Error("the job was already prepared");
    const directory = this.#folder(spec.job);
    await mkdir(path.join(directory, "files"), { recursive: true, mode: 0o700 });
    const script = await this.#launch(spec, directory, incoming, job.stopped.signal);
    job.output = await Output.open(directory, MAX_OUTPUT_BYTES);
    const uses = { image: spec.image.reference, volume: spec.cache?.volume };
    await this.#options.storage.use(spec.job, uses);
    const prepared = await this.#options.backend.script(script);
    job.prepared = prepared;
    await this.#options.storage.use(spec.job, uses);
    // Stopped meanwhile: the stop waits for this stream and then closes what was prepared.
    await say(stream, { engine: prepared.container?.engine ?? "podman" });
  }

  async #prepareAgent(stream: MultiplexedStream, incoming: Incoming, claim: (id: string) => Job): Promise<void> {
    const spec = await incoming.line(agentSpecSchema);
    const job = claim(spec.job);
    if (job.output) throw new Error("the job was already prepared");
    const { repositories, storage, backend, leases, harnesses, owner } = this.#options;
    await mkdir(path.join(this.#folder(spec.job), "files"), { recursive: true, mode: 0o700 });
    const directory = await realpath(this.#folder(spec.job));
    job.output = await Output.open(directory, MAX_AGENT_OUTPUT_BYTES);
    const roots: PrivateRoots = { home: path.join(directory, "home"), ...(spec.result ? { result: path.join(directory, "result") } : {}) };
    for (const root of Object.values(roots)) if (root) await mkdir(root, { mode: 0o700 });
    const files: string[] = [];
    for (const [index, file] of spec.files.entries()) files.push(await this.#receive(incoming, file, path.join(directory, "files", String(index)), "file"));
    await receivePrivateFiles(incoming, roots);
    const harness = Object.hasOwn(harnesses, spec.harness) ? harnesses[spec.harness] : undefined;
    await storage.use(spec.job, { image: spec.image.reference });
    const prepared = await prepareAgentRun({
      spec, backend, owner, signal: job.stopped.signal,
      harness: harness && Bun.which(harness, { PATH: process.env.PATH ?? "" }) ? harness : undefined,
      open: (signal) => leases.open(ROUTE_REQUEST, signal),
      folders: { directory, workspace: await realpath(repositories.workspace(spec.job)), objects: await realpath(repositories.objects(spec.job)), roots, files },
    });
    await storage.use(spec.job, { image: spec.image.reference });
    if ("missing" in prepared) return say(stream, prepared);
    job.agent = { roots, writable: spec.writable };
    job.prepared = prepared;
    await say(stream, { engine: prepared.container?.engine ?? "podman" });
  }

  async #returnFiles(stream: MultiplexedStream, incoming: Incoming, claim: (id: string) => Job): Promise<void> {
    const request = await incoming.line(returnFilesSchema);
    const { agent, output } = claim(request.job);
    // While it runs, what is read here could be replaced by a link out of its folders.
    if (!agent || !output?.end) throw new Error("the run has not ended");
    const visible = (await readdir(agent.roots.home)).filter((name) => !name.startsWith("."));
    await sendPrivateFiles(stream, agent.roots, [...request.paths, ...visible.map((name) => ({ root: "home" as const, path: name }))]);
  }

  /** Moves origin's refs in a job's repository. Git runs where the job does, since the job may have changed the repository's configuration. */
  async #setOrigin(job: Job, id: string, refs: readonly OriginRef[]): Promise<void> {
    if (!job.agent) throw new Error("only an agent run can be told what changed on origin");
    const git = job.agent.writable ? null : await transferGit(this.#options.repositories.workspace(id));
    for (const { ref, commit } of refs) {
      if (git) await git(["update-ref", ref, commit]);
      else await job.prepared!.execute!(["git", "update-ref", ref, commit]);
    }
  }

  /** The launch of a spec on this machine: every path in it is one of this worker's own. */
  async #launch(spec: ScriptSpec, directory: string, incoming: Incoming, signal: AbortSignal): Promise<ContainerScriptJob> {
    const { repositories, owner, user } = this.#options;
    const folder = await realpath(repositories.workspace(spec.job));
    const inFolder = async (relative: string) => {
      const file = path.join(folder, relative);
      const real = await realpath(file).catch(() => null);
      if (real === null) throw new Error(`${relative} did not come with the code: ignored files stay on the coordinator`);
      // A link could lead to a file of this machine.
      if (real !== file) throw new Error(`${relative} is not a plain file of the working folder`);
      return file;
    };
    let received = 0;
    const receive = (file: SentFile, name: string) => {
      received += 1;
      return this.#receive(incoming, file, path.join(directory, "files", String(received)), name);
    };
    const script = "inside" in spec.script ? await inFolder(spec.script.inside) : await receive(spec.script, spec.script.name);
    const grants: ContainerMount[] = [];
    for (const file of spec.files) {
      grants.push("inside" in file
        ? { source: await inFolder(file.inside), target: path.posix.join(CONTAINER_WORKSPACE, file.inside), readOnly: true }
        : { source: await receive(file, "file"), target: file.target, readOnly: true });
    }
    // The job's repository borrows its commits; without them Git works on nothing there.
    const objects = await realpath(repositories.objects(spec.job));
    grants.push({ source: objects, target: objects, readOnly: true });
    const scratch = path.join(directory, "run");
    return {
      confinement: "container", key: spec.key, folder, script, interpreter: spec.interpreter, grants, hidden: [], user, signal,
      directories: { directory: scratch, network: path.join(directory, "net"), home: path.join(scratch, "home"), scratch: path.join(scratch, "scratch") },
      egress: spec.httpsHosts ? { httpsHosts: spec.httpsHosts } : undefined,
      runtime: { engine: "podman", owner }, image: spec.image, environment: spec.environment,
      cache: spec.cache ?? undefined, resources: spec.resources, graceMs: spec.graceMs,
    };
  }

  async #receive(incoming: Incoming, { bytes, executable }: SentFile, directory: string, name: string): Promise<string> {
    await mkdir(directory, { mode: 0o700 });
    const file = path.join(directory, name);
    if ((await incoming.file(bytes, file)) === null) await Bun.write(file, "");
    if (executable) await chmod(file, 0o700);
    return file;
  }

  async #run(stream: MultiplexedStream, incoming: Incoming, claim: (id: string) => Job): Promise<void> {
    const request = await incoming.line(runSchema);
    const job = claim(request.job);
    const { output, prepared } = job;
    if (!output || !prepared) throw new Error("the job was not prepared");
    if (request.input !== null) {
      const input: Uint8Array[] = [];
      await incoming.bytes(request.input, (part) => input.push(part.slice()));
      if (job.stopped.signal.aborted) throw new Error("the job was stopped");
      job.run ??= this.#start(job, output, prepared, Buffer.concat(input).toString());
    }
    if (!job.run) throw new Error("the job was not started");
    await say(stream, { started: true });
    const { process } = job;
    void (async () => {
      for (;;) process?.[(await incoming.line(stopSchema)).stop]();
    })().catch(() => undefined);
    await output.follow(stream, request.from);
  }

  /** Runs the process to its end and removes its container; how it ended is in `output`. */
  #start(job: Job, output: Output, prepared: PreparedExecution, input: string): Promise<void> {
    const process = prepared.start(input);
    job.process = process;
    const keep = async (name: StreamName) => { for await (const bytes of process[name]) await output.append(name, bytes); };
    return (async () => {
      try {
        const exit = await Promise.all([keep("stdout"), keep("stderr")]).then(() => process.exited);
        await prepared.close();
        output.finish({ exit });
      } catch (error) {
        process.kill();
        output.finish({ error: error instanceof Error ? error.message : String(error) });
      }
    })();
  }

  /** Ends a job and removes all of it; rejects when its container may still run. */
  async #stop(id: string, job: Job): Promise<void> {
    job.stopped.abort();
    job.process?.kill();
    // Streams that wait for the coordinator end with an error; a preparation under way comes to its end.
    for (const stream of job.work.keys()) stream.reset();
    await job.run;
    await job.output?.close();
    job.output = null;
    await Promise.all(job.work.values());
    await job.prepared?.close();
    await removeTree(this.#folder(id));
    await this.#options.repositories.finish(id);
    this.#options.storage.done(id);
    this.#jobs.delete(id);
    log.info("A job ended", { job: id });
  }

  #folder(id: string): string {
    return path.join(this.#options.root, folderName(id));
  }
}
