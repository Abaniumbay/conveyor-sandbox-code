// An agent run on a worker. The worker gets the working folder, the harness's private home and the command line; the
// model credential and Conveyor's tools stay here, behind two routes that end with the run.

import { statSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";

import type { ImageSettings } from "../config/image-settings";
import { resolveFilesystemPath } from "../core/paths";
import { assertNoStateInside, ContainerSetupError, workspaceMapper, type AgentContainer, type RemoteAgentPlacement } from "../isolation/agent-container";
import { startCredentialRelay } from "../isolation/credential-relay";
import { DEFAULT_RELAY_PORT, MAX_SOCKET_PATH, type AgentNetworkPolicy } from "../isolation/run-network";
import { runPortPlan } from "../isolation/sandbox";
import { log } from "../log/logger";
import { receiveCode, RETURN_CODE, SEND_ORIGIN, sendOrigin, type CodeReceipt } from "../worker/code-exchange";
import type { JobRequest, WorkerJob } from "../worker/coordinator";
import { MAX_AGENT_OUTPUT_BYTES, MAX_FILE_BYTES, PREPARE_AGENT, preparedSchema, RETURN_FILES, type AgentSpec } from "../worker/job-protocol";
import { Incoming, say, sendFile } from "../worker/messages";
import { isReturned, placePrivateFiles, receivePrivateFiles, sendPrivateFiles, type PrivatePath, type PrivateRoots } from "../worker/private-files";
import { acrossConnections, closeJob, interruptedBeforeStart, jobRequest, reasonOf, RemoteProcess, sendJob, setUpJob, type RemoteWorkers } from "./remote-job";
import { NoWorkerError, type AgentJob, type PreparedExecution, type WorkingCopy } from "./types";

/** The largest bundle an agent run may send back. */
const MAX_RETURNED_BYTES = 1024 * 1024 * 1024;

type RemoteContainer = AgentContainer & { remote: RemoteAgentPlacement };

export const agentRequest = (remote: RemoteAgentPlacement, image: ImageSettings, resources: AgentContainer["resources"]): JobRequest =>
  jobRequest(remote, image, { ...resources, harness: remote.harness, commands: { image: image.reference, names: [...new Set(Object.values(remote.programs))] } });

/** Starts the run's credential relay on this host and lets the worker reach it and Conveyor's tools. */
async function openRoutes(job: WorkerJob, directory: string, policy: AgentNetworkPolicy) {
  let relay: { url: string; placeholder: string; port: number; close(): Promise<void> } | null = null;
  const socketPath = path.join(directory, "relay.sock");
  if (policy.relay) {
    if ("socket" in policy.relay) throw new Error("the relay of a run on a worker starts with the run");
    if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH) throw new Error(`cannot create a socket at ${socketPath}: path is longer than ${MAX_SOCKET_PATH} bytes; use a shorter settings.artifacts directory`);
    const { port = DEFAULT_RELAY_PORT, ...upstream } = policy.relay;
    const placeholder = randomBytes(32).toString("base64url");
    const started = await startCredentialRelay({ socketPath, placeholder, ...upstream });
    relay = { url: `http://127.0.0.1:${port}`, placeholder, port, close: () => started.close() };
  }
  const end = job.routes({ ...(relay ? { relay: socketPath } : {}), ...(policy.mcp ? { mcp: policy.mcp.socket } : {}) });
  return { relay, close: async () => { end(); await relay?.close(); } };
}

/** The files the run may read, each at the place it has here. */
function readableFiles(container: RemoteContainer, files: readonly string[]): { source: string; target: string; bytes: number; executable: boolean }[] {
  return [...new Set([...files, ...(container.mcpContext ? [container.mcpContext] : [])])].map((file) => {
    const { size, mode } = statSync(file);
    if (size > MAX_FILE_BYTES) throw new Error(`${file} is larger than the ${MAX_FILE_BYTES} bytes a worker accepts`);
    return { source: file, target: path.resolve(file), bytes: size, executable: (mode & 0o111) !== 0 };
  });
}

/** Sets an agent run up on a worker. `copies` names its working folder while it runs. */
export async function prepareRemoteAgent(job: AgentJob, container: RemoteContainer, workers: RemoteWorkers, copies: Map<string, WorkingCopy>): Promise<PreparedExecution> {
  const { filesystem, network: policy } = job;
  const { remote, image, signal } = container;
  if (!policy) throw new Error("a containerized agent run needs a network policy");
  if (signal?.aborted) throw interruptedBeforeStart();
  assertNoStateInside(container, filesystem);
  const folder = resolveFilesystemPath(filesystem.workspace);
  const writable = (filesystem.writable ?? []).some((root) => resolveFilesystemPath(root) === folder);
  const roots: PrivateRoots = { home: resolveFilesystemPath(filesystem.home), result: filesystem.resultDirectory && resolveFilesystemPath(filesystem.resultDirectory) };
  const worker = workers.take(agentRequest(remote, image, container.resources));
  let routes: Awaited<ReturnType<typeof openRoutes>> | undefined;

  const setUp = async () => {
    let receipt = await sendJob(worker, remote, folder);
    await mkdir(job.directory, { recursive: true });
    routes = await openRoutes(worker, job.directory, policy);
    const { relay } = routes;
    // The ports follow from what the run uses, so the worker comes to the same ones.
    const { dataEnv } = runPortPlan({ dataProxySocket: "", controlProxySocket: "", ...(policy.mcp ? { mcp: policy.mcp } : {}), ...(relay ? { relay: { port: relay.port, socket: "" } } : {}) });
    const launch = await job.launch({ command: filesystem.command, commandEnvironment: dataEnv, ...(relay ? { relay } : {}) });
    const inContainer = workspaceMapper(folder);
    const files = readableFiles(container, [...(filesystem.readable ?? []), ...(launch.files ?? [])]);
    const preparing = await worker.open(PREPARE_AGENT);
    await say(preparing, {
      job: remote.job, image, harness: remote.harness, releaseManifest: filesystem.releaseManifest ?? null,
      arguments: launch.argv.slice(1).map(inContainer),
      environment: Object.fromEntries(Object.entries(launch.environment).map(([name, value]) => [name, inContainer(value)])),
      writable, home: roots.home, scratch: resolveFilesystemPath(filesystem.scratch), result: roots.result ?? null, emptyFolders: [...remote.emptyFolders],
      files: files.map(({ source: _source, ...file }) => file), programs: remote.programs,
      httpsHosts: [...policy.httpsHosts], controlPlaneHosts: [...policy.controlPlaneHosts],
      mcpPort: policy.mcp?.port ?? null, relay: relay ? { port: relay.port, placeholder: relay.placeholder } : null,
      resources: worker.limits, graceMs: container.graceMs,
    } satisfies AgentSpec);
    for (const { source } of files) await sendFile(preparing, source);
    await sendPrivateFiles(preparing, roots, [{ root: "home", path: "." }, { root: "result", path: "." }]);
    await preparing.end();
    const prepared = await new Incoming(preparing).line(preparedSchema);
    if ("missing" in prepared) {
      worker.lacks(image.reference, prepared.missing);
      throw new NoWorkerError(`worker ${worker.worker} and the image ${image.reference} do not have the command${prepared.missing.length > 1 ? "s" : ""} ${prepared.missing.join(", ")}`);
    }
    return { engine: prepared.engine, receipt };
  };

  const ready = await setUpJob(worker, signal, setUp).catch(async (error: unknown) => {
    await routes?.close();
    throw error instanceof NoWorkerError ? error : new ContainerSetupError(`worker ${worker.worker}: ${reasonOf(error)}`, { cause: error });
  });

  let { receipt } = ready;
  let last: Promise<unknown> = Promise.resolve();
  /** One exchange of code at a time: each starts from what the one before it left on both sides. */
  const inTurn = <T>(exchange: () => Promise<T>): Promise<T> => {
    const result = last.then(exchange);
    last = result.catch(() => undefined);
    return result;
  };
  const bringCode = (files: boolean) => inTurn(async () => {
    receipt = await acrossConnections(worker, RETURN_CODE, (stream): Promise<CodeReceipt> => receiveCode(stream, receipt, { maxBytes: MAX_RETURNED_BYTES, files, rewrites: true }));
  });
  const returned = (job.returns ?? []).map((file): PrivatePath => {
    const real = resolveFilesystemPath(file);
    for (const root of ["home", "result"] as const) {
      const directory = roots[root];
      if (directory !== undefined && (real === directory || real.startsWith(`${directory}/`))) return { root, path: path.relative(directory, real) || "." };
    }
    throw new Error(`${file} is in no private folder of the run`);
  });
  /**
   * What the run wrote, also when it failed or was stopped: the next attempt goes on from it, as it would here. Its
   * private files take their place only once its code did, so a session is never stored without the work it describes.
   */
  const bringBack = async () => {
    const arrived = path.join(job.directory, "returned");
    const received: PrivateRoots = { home: path.join(arrived, "home"), ...(roots.result === undefined ? {} : { result: path.join(arrived, "result") }) };
    try {
      await bringFiles(received);
      if (writable) await bringCode(true);
      await placePrivateFiles(received, roots);
    } finally {
      await rm(arrived, { recursive: true, force: true });
    }
  };
  const bringFiles = async (received: PrivateRoots) => {
    await acrossConnections(worker, RETURN_FILES, async (stream) => {
      await say(stream, { job: remote.job, paths: returned });
      await stream.end();
      const skipped = await receivePrivateFiles(new Incoming(stream), received, isReturned(returned));
      if (skipped > 0) log.warn("Files of a run were left on its worker: they are too large or too many", { worker: worker.worker, item: remote.itemId, stage: remote.stageId, files: skipped });
    });
  };

  let process: RemoteProcess | null = null;
  let closed: Promise<void> | undefined;
  const copy: WorkingCopy = {
    collect: async () => { if (writable) await bringCode(false); },
    publish: () => inTurn(() => acrossConnections(worker, SEND_ORIGIN, (stream) => sendOrigin(stream, { job: remote.job, workspace: folder, branch: remote.branch, baseBranch: remote.baseBranch }))),
  };
  const close = async () => {
    if (copies.get(folder) === copy) copies.delete(folder);
    try {
      await closeJob(worker, process);
    } catch (error) {
      throw new ContainerSetupError(reasonOf(error), { cause: error });
    } finally {
      await routes?.close();
    }
  };
  return {
    container: { engine: ready.engine },
    start(input) {
      copies.set(folder, copy);
      return (process = new RemoteProcess(worker, remote.job, new TextEncoder().encode(input), MAX_AGENT_OUTPUT_BYTES, bringBack));
    },
    close: () => (closed ??= close()),
  };
}
