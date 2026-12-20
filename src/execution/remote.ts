// The remote execution backend: a job placed on a worker runs there, over a copy of its working folder, and what it
// changed comes back. Nothing here falls back to this host.

import { statSync } from "node:fs";
import path from "node:path";

import { resolveFilesystemPath } from "../core/paths";
import { CONTAINER_WORKSPACE } from "../isolation/container-launch";
import { containerEnvironment, type ContainerScriptJob } from "../isolation/script-launch";
import { receiveCode, RETURN_CODE } from "../worker/code-exchange";
import { MAX_FILE_BYTES, MAX_OUTPUT_BYTES, PREPARE_JOB, preparedScriptSchema as preparedSchema, type ScriptSpec } from "../worker/job-protocol";
import { Incoming, say, sendFile } from "../worker/messages";
import { agentRequest, prepareRemoteAgent } from "./remote-agent";
import { acrossConnections, closeJob, interruptedBeforeStart, jobRequest, reasonOf, RemoteProcess, sendJob, setUpJob, type RemoteWorkers } from "./remote-job";
import type { ExecutionBackend, PreparedExecution, ScriptJob, WorkingCopy } from "./types";

export type { RemoteWorkers };

/** The largest bundle a script step may send back. */
const MAX_RETURNED_BYTES = 512 * 1024 * 1024;

type RemoteScript = ContainerScriptJob & { remote: NonNullable<ContainerScriptJob["remote"]> };

/** What to run, with every path of this host replaced by its content or by its place in the working folder. */
function describe(script: RemoteScript): { spec: Omit<ScriptSpec, "resources">; files: string[] } {
  const { folder } = script;
  const files: string[] = [];
  const content = (file: string) => {
    files.push(file);
    const { size, mode } = statSync(file);
    return { bytes: size, executable: (mode & 0o111) !== 0 };
  };
  const inside = (file: string) => (file.startsWith(`${folder}/`) ? { inside: path.relative(folder, file) } : null);
  const spec = {
    job: script.remote.job, key: script.key, image: script.image, interpreter: [...script.interpreter],
    script: inside(script.script) ?? { name: path.basename(script.script), ...content(script.script) },
    files: script.grants.map((grant) => (grant.target.startsWith(`${CONTAINER_WORKSPACE}/`) ? inside(grant.source) : null) ?? { target: grant.target, ...content(grant.source) }),
    environment: containerEnvironment(script),
    httpsHosts: script.egress ? [...script.egress.httpsHosts] : null,
    cache: script.cache ?? null, graceMs: script.graceMs,
  };
  const large = files.find((file) => Bun.file(file).size > MAX_FILE_BYTES);
  if (large) throw new Error(`${large} is larger than the ${MAX_FILE_BYTES} bytes a worker accepts`);
  return { spec, files };
}

async function prepareRemote(script: RemoteScript, workers: RemoteWorkers): Promise<PreparedExecution> {
  const { signal, remote, image } = script;
  if (signal?.aborted) throw interruptedBeforeStart();
  // Before a worker is taken: what cannot be sent needs none.
  const { spec, files } = describe(script);
  const job = workers.take(jobRequest(remote, image, script.resources ?? {}));
  const { engine, receipt } = await setUpJob(job, signal, async () => {
    const code = await sendJob(job, remote, script.folder);
    const preparing = await job.open(PREPARE_JOB);
    await say(preparing, { ...spec, resources: job.limits } satisfies ScriptSpec);
    for (const file of files) await sendFile(preparing, file);
    await preparing.end();
    return { ...await new Incoming(preparing).line(preparedSchema), receipt: code };
  }).catch((error: unknown) => { throw new Error(`worker ${job.worker}: ${reasonOf(error)}`, { cause: error }); });
  let process: RemoteProcess | null = null;
  let closed: Promise<void> | undefined;
  const close = async () => {
    try {
      // What a failed or stopped script left behind is dropped: the next attempt starts from the same files.
      if (process?.succeeded) await acrossConnections(job, RETURN_CODE, (stream) => receiveCode(stream, receipt, { maxBytes: MAX_RETURNED_BYTES }));
    } finally {
      await closeJob(job, process);
    }
  };
  return {
    container: { engine },
    start: (input) => (process = new RemoteProcess(job, remote.job, new TextEncoder().encode(input), MAX_OUTPUT_BYTES)),
    close: () => (closed ??= close()),
  };
}

const isRemote = (job: ScriptJob): job is RemoteScript => job.confinement === "container" && job.remote !== undefined;

/** Runs the jobs placed on a worker there, and every other one with `local`. `workers` is absent while no worker can connect. */
export function placedBackend(local: ExecutionBackend, workers: () => RemoteWorkers | undefined): ExecutionBackend {
  const copies = new Map<string, WorkingCopy>();
  const available = () => {
    const found = workers();
    if (!found) throw new Error("the step is placed on a worker, but the configuration has no workers");
    return found;
  };
  return {
    async agent(job) {
      if (!job.container?.remote) return local.agent(job);
      return prepareRemoteAgent(job, { ...job.container, remote: job.container.remote }, available(), copies);
    },
    async script(job) {
      return isRemote(job) ? prepareRemote(job, available()) : local.script(job);
    },
    assertWorker({ remote, image, resources }) {
      if (remote) available().check(agentRequest(remote, image, resources));
    },
    copyOf: (folder) => copies.get(resolveFilesystemPath(folder)),
    async close() {
      await local.close?.();
      await workers()?.close();
    },
  };
}
