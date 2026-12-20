// What a script step and an agent run on a worker have in common: taking the worker, sending the code, following the
// process across lost connections and ending the job.

import { log } from "../log/logger";
import { SEND_CODE, sendCode, type CodeReceipt } from "../worker/code-exchange";
import type { JobRequest, WorkerCoordinator, WorkerJob } from "../worker/coordinator";
import { OPEN_JOB, outputSchema, readySchema, RUN_JOB, type StopRequest } from "../worker/job-protocol";
import { ExchangeError, Incoming, say } from "../worker/messages";
import { ConnectionLostError, type MultiplexedStream } from "../worker/multiplexer";
import type { ImageSettings } from "../config/image-settings";
import type { RemotePlacement } from "../isolation/script-launch";
import { ExecutionLostError, type ExecutionProcess } from "./types";

/** How long a connected worker may take to confirm that a job ended. */
const CONFIRM_MS = 10_000;
export type RemoteWorkers = Pick<WorkerCoordinator, "take" | "check" | "close">;

export const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Repeats an exchange whose connection was lost, for as long as the worker has the job. */
export async function acrossConnections<T>(job: WorkerJob, label: string, exchange: (stream: MultiplexedStream) => Promise<T>): Promise<T> {
  for (;;) {
    const stream = await job.open(label);
    try {
      return await exchange(stream);
    } catch (error) {
      stream.reset();
      if (!(error instanceof ConnectionLostError)) throw error;
    }
  }
}

/** Has the worker end a job and waits until nothing of it runs there. */
async function finish(job: WorkerJob): Promise<void> {
  job.stop();
  const late = Promise.withResolvers<"late">();
  const timer = setTimeout(() => late.resolve("late"), job.connected() ? CONFIRM_MS : 0);
  try {
    if ((await Promise.race([job.ended, late.promise])) !== "late") return;
  } finally {
    clearTimeout(timer);
  }
  throw new Error(`worker ${job.worker} did not confirm that the job ended; it runs nowhere else until the worker does or its lease runs out`);
}

/** What a placed job asks of its worker. */
export const jobRequest = (remote: RemotePlacement, image: ImageSettings, needs: Pick<JobRequest, "memory" | "cpus" | "harness" | "commands">): JobRequest => ({
  id: remote.job, origin: { repositoryId: remote.repositoryId, itemId: remote.itemId, stageId: remote.stageId, stepId: remote.stepId },
  labels: remote.labels, ...needs,
  architecture: image.platform === undefined ? undefined : image.platform === "linux/arm64" ? "arm64" : "x64",
});

/** Opens the job on its worker and sends it the working folder. */
export async function sendJob(job: WorkerJob, remote: RemotePlacement, workspace: string): Promise<CodeReceipt> {
  const opening = await job.open(OPEN_JOB);
  await say(opening, { job: remote.job, lease: job.lease });
  await opening.end();
  await new Incoming(opening).line(readySchema);
  return sendCode(await job.open(SEND_CODE), { job: remote.job, repository: remote.repositoryId, workspace, branch: remote.branch, baseBranch: remote.baseBranch });
}

export const interruptedBeforeStart = () => new Error("the run was interrupted before the container started");

/** Sets a taken job up; when that fails or the run is interrupted meanwhile, nothing of the job is left on its worker. */
export async function setUpJob<T>(job: WorkerJob, signal: AbortSignal | undefined, setUp: () => Promise<T>): Promise<T> {
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const abort = () => reject(interruptedBeforeStart());
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const setup = setUp();
    setup.catch(() => undefined);
    return await Promise.race([setup, aborted]);
  } catch (error) {
    await finish(job).catch((failure: unknown) => log.warn("A worker's job may still run", { worker: job.worker }, failure));
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** Ends a job whose process is done; a worker that does not confirm it matters only while the process may still run. */
export async function closeJob(job: WorkerJob, process: RemoteProcess | null): Promise<void> {
  await finish(job).catch((error: unknown) => {
    // The worker already reported that the container is gone.
    if (process && process.exitCode !== null) log.warn("A worker did not confirm the end of a job", { worker: job.worker }, error);
    else throw error;
  });
}

/** A running job on a worker. Its output survives a lost connection; the worker itself does not outlive its lease. */
export class RemoteProcess implements ExecutionProcess {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  readonly exited: Promise<number>;
  /** The exit code, once the worker reported that the container is gone. */
  exitCode: number | null = null;
  #stop: StopRequest | null = null;
  #stream: MultiplexedStream | null = null;
  #started = false;
  #settled = false;
  readonly #received = { stdout: 0, stderr: 0 };
  readonly #controllers: Partial<Record<"stdout" | "stderr", ReadableStreamDefaultController<Uint8Array>>> = {};
  readonly #end = Promise.withResolvers<number>();
  #giveUp: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly job: WorkerJob,
    private readonly id: string,
    private readonly input: Uint8Array,
    private readonly maxOutputBytes: number,
    /** Runs once the process ended, before anyone learns of it: what it returns from the worker is then here. */
    bringBack: () => Promise<void> = async () => undefined,
  ) {
    const output = (name: "stdout" | "stderr") => new ReadableStream<Uint8Array>({ start: (controller) => { this.#controllers[name] = controller; } });
    this.stdout = output("stdout");
    this.stderr = output("stderr");
    this.exited = this.#end.promise;
    acrossConnections(job, RUN_JOB, (stream) => this.#follow(stream)).then(
      async (exit) => {
        this.exitCode = exit;
        clearTimeout(this.#giveUp);
        await bringBack();
        this.#settle(() => this.#end.resolve(exit));
      },
    ).catch((error: unknown) => this.#lose(reasonOf(error)));
  }

  terminate(): void {
    this.#request("terminate");
  }

  kill(): void {
    this.#request("kill");
    // A worker that is away stops the job when it returns, or when its lease runs out.
    if (!this.#settled && this.exitCode === null) this.#giveUp ??= setTimeout(() => this.#lose("it did not stop the run"), this.job.connected() ? CONFIRM_MS : 0);
  }

  /** Whether the process ended by itself and successfully. */
  get succeeded(): boolean {
    return this.exitCode === 0 && this.#stop === null;
  }

  #request(stop: StopRequest): void {
    if (this.#settled || this.#stop === "kill") return;
    this.#stop = stop;
    // A stream that breaks now is opened again, and the request is repeated on the new one.
    if (this.#stream) void say(this.#stream, { stop }).catch(() => undefined);
  }

  async #follow(stream: MultiplexedStream): Promise<number> {
    const incoming = new Incoming(stream);
    await say(stream, { job: this.id, input: this.#started ? null : this.input.byteLength, from: this.#received });
    if (!this.#started) await stream.write(this.input);
    this.#stream = stream;
    if (this.#stop) await say(stream, { stop: this.#stop });
    try {
      for (;;) {
        const message = await incoming.line(outputSchema);
        if ("exit" in message) return message.exit;
        if ("started" in message) this.#started = true;
        else if ("stdout" in message) await this.#receive(incoming, "stdout", message.stdout);
        else await this.#receive(incoming, "stderr", message.stderr);
      }
    } finally {
      this.#stream = null;
      stream.reset();
    }
  }

  #receive(incoming: Incoming, name: "stdout" | "stderr", bytes: number): Promise<void> {
    if (this.#received.stdout + this.#received.stderr + bytes > this.maxOutputBytes) throw new ExchangeError("it sent more output than allowed");
    return incoming.bytes(bytes, (part) => {
      // Counted as it arrives: after a lost connection the worker goes on from exactly here.
      this.#received[name] += part.byteLength;
      if (!this.#settled) this.#controllers[name]?.enqueue(part.slice());
    });
  }

  #lose(reason: string): void {
    this.#settle(() => this.#end.reject(new ExecutionLostError(`the run on worker ${this.job.worker} was lost: ${reason}`)));
  }

  #settle(end: () => void): void {
    if (this.#settled) return;
    this.#settled = true;
    clearTimeout(this.#giveUp);
    for (const controller of Object.values(this.#controllers)) controller.close();
    end();
  }
}
