// Sets up a confined script on this host: the empty-root Bubblewrap launch or the container launch of a job whose
// grants, network policy and environment are already resolved. Every failure here is a setup failure: nothing is
// left running or on disk, and no launch falls back to a less confined one.

import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ImageSettings } from "../config/image-settings";
import { assertDockerIdentityMapped, CONTAINER_WORKSPACE, removeContainer, renderContainerArgv, renderEnvironmentFile, withoutInheritedProxies, type ContainerMount, type ContainerVolume } from "./container-launch";
import { startContainerNetwork } from "./container-network";
import { hostPlatform, prepareImage, type ContainerEngine } from "./image-preparation";
import { prepareCacheVolume } from "./package-cache";
import type { EgressInput } from "./run-network";
import { scriptFilesystemPlan, type ScriptFilesystemOptions } from "./script-filesystem";
import { startScriptLaunch, type ScriptLaunch } from "./script-network";

/** The step's private directories, created for the launch and removed when it closes. */
export interface ScriptDirectories {
  directory: string;
  /** Holds the run's forwarding sockets. */
  network: string;
  home: string;
  scratch: string;
}

/** Removes a step's private directories, also those an attempt that crashed left behind. */
export async function removeScriptDirectories({ directory, network }: ScriptDirectories): Promise<void> {
  await Promise.all([directory, network].map((location) => rm(location, { recursive: true, force: true }))).catch(() => undefined);
}

interface ConfinementBase {
  /** The working folder, canonical: the process starts in it and may write it. */
  folder: string;
  directories: ScriptDirectories;
  /** The network policy; absent when the repository declares no `agentEgress`. */
  egress: EgressInput | undefined;
}

/** A script in the empty-root Bubblewrap sandbox. */
export interface SandboxScriptJob extends ConfinementBase {
  confinement: "sandbox";
  filesystem: ScriptFilesystemOptions;
  /** No interpreter: the script is the command. */
  runsScriptItself: boolean;
}

/** A script in a container of its effective image. */
export interface ContainerScriptJob extends ConfinementBase {
  confinement: "container";
  /** Names the step's container; a random part is added for each launch. */
  key: string;
  /** `owner` marks the step's containers, so they can be found after a crash. */
  runtime: { engine: ContainerEngine; ociRuntime?: string | undefined; owner?: string | undefined };
  image: ImageSettings;
  user: { uid: number; gid: number };
  /** The script file, canonical. */
  script: string;
  /** The argv prefix the script path is appended to, resolved inside the image; empty executes the script itself. */
  interpreter: readonly string[];
  /** The declared grants, each at its own path inside the container. */
  grants: readonly ContainerMount[];
  /** Protected files inside the working folder, which the script sees as empty. */
  hidden: readonly string[];
  /** The script's variables; the private `HOME` and `TMPDIR` and the network's are added. */
  environment: Readonly<Record<string, string>>;
  /** The repository's package cache. */
  cache: ContainerVolume | undefined;
  /** What the container gets at most: bytes of memory and CPUs. */
  resources?: { memory?: number | undefined; cpus?: number | undefined } | undefined;
  /** Bounds each engine call that stops or removes a container. */
  graceMs: number;
  /** Ends the preparation when the run is interrupted: a container is never started for an interrupted run. */
  signal?: AbortSignal | undefined;
  /** Set: the step runs on a worker, which gets the code of the working folder. */
  remote?: RemotePlacement | undefined;
}

/** What a worker's copy of the working folder is made from. */
export interface RemotePlacement {
  /** The same for every attempt at one step of an item: a worker never runs two of them at once. */
  job: string;
  repositoryId: string;
  itemId: string;
  stageId: string;
  stepId: string;
  /** The labels the worker must have. */
  labels: readonly string[];
  branch: string;
  baseBranch: string;
}

export type ScriptConfinement = SandboxScriptJob | ContainerScriptJob;

export interface ConfinedScript extends ScriptLaunch {
  /** Set when the script runs in a container: the engine whose start failures are setup failures. */
  container?: { engine: string };
  /** Releases the forwarding endpoints and removes the run's private directories. */
  close(): Promise<void>;
}

/** Prepares the confined launch. Throws, before the script runs, when the confinement cannot be built. */
export async function startScriptConfinement(job: ScriptConfinement): Promise<ConfinedScript> {
  const { network, home, scratch } = job.directories;
  const release = () => removeScriptDirectories(job.directories);
  await release();
  try {
    await Promise.all([mkdir(home, { recursive: true }), mkdir(scratch, { recursive: true })]);
    if (job.confinement === "container") return await startContainer(job, release);
    const plan = scriptFilesystemPlan(job.filesystem);
    const launch = await startScriptLaunch({
      directory: network,
      egress: job.egress,
      filesystem: plan,
      argv: job.runsScriptItself ? plan.argv.slice(0, 1) : plan.argv,
      env: { ...job.filesystem.env, HOME: home, TMPDIR: scratch },
    });
    return { ...launch, close: async () => { try { await launch.close(); } finally { await release(); } } };
  } catch (error) {
    await release();
    throw error;
  }
}

/** How long the run network's holder container may take to start listening (the engine starts a container, which can be slow). */
const NETWORK_READY_MS = 60_000;

/** The container paths of the step's private home, scratch and script. */
const CONTAINER_HOME = "/conveyor/home";
const CONTAINER_SCRATCH = "/conveyor/scratch";
const CONTAINER_SCRIPT_FOLDER = "/conveyor/script";

/** The script's configured variables as the container sees them: the working folder only exists at /workspace there. */
export function containerEnvironment({ folder, environment }: Pick<ContainerScriptJob, "folder" | "environment">): Record<string, string> {
  const inContainer = (value: string) => (value === folder ? CONTAINER_WORKSPACE : value.startsWith(`${folder}/`) ? path.posix.join(CONTAINER_WORKSPACE, value.slice(folder.length + 1)) : value);
  return Object.fromEntries(Object.entries(environment).map(([name, value]) => [name, inContainer(value)]));
}

/**
 * The container launch: the image is prepared first, then the engine starts it with the working folder at
 * /workspace, the script as an exact read-only file and private home and scratch. Nothing here falls back
 * to Bubblewrap or the host; every failure is a setup failure.
 */
async function startContainer(job: ContainerScriptJob, release: () => Promise<void>): Promise<ConfinedScript> {
  const { folder, runtime, image, cache, user, graceMs, signal } = job;
  await prepareImage({ engine: runtime.engine, ...image });
  const executable = Bun.which(runtime.engine, { PATH: process.env.PATH ?? "" });
  if (executable === null) throw new Error(`container engine ${runtime.engine} is not installed: install ${runtime.engine} and make it available on PATH`);
  // The engine client needs the service's own environment (daemon address, rootless runtime directory); the script gets only its environment file.
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  if (runtime.engine === "docker") await assertDockerIdentityMapped(executable, env, graceMs);
  // Preparation can take long; a run interrupted meanwhile must not start its external apply.
  if (signal?.aborted) throw new Error("the run was interrupted before the container started");

  if (cache) await prepareCacheVolume({ executable, engine: runtime.engine, env, timeoutMs: graceMs }, cache, { reference: image.reference, platform: hostPlatform() }, user);

  // A script inside the working folder is read-only through its /workspace path too, not only through its own mount.
  const scriptTarget = job.script.startsWith(`${folder}/`)
    ? path.posix.join(CONTAINER_WORKSPACE, path.relative(folder, job.script))
    : `${CONTAINER_SCRIPT_FOLDER}/${path.basename(job.script)}`;
  const mounts: (ContainerMount | ContainerVolume)[] = [
    { source: folder, target: CONTAINER_WORKSPACE, readOnly: false },
    { source: job.script, target: scriptTarget, readOnly: true },
    { source: job.directories.home, target: CONTAINER_HOME, readOnly: false },
    { source: job.directories.scratch, target: CONTAINER_SCRATCH, readOnly: false },
    ...job.grants.filter((grant) => grant.target !== scriptTarget),
    ...(cache ? [cache] : []),
    ...job.hidden.map((location) => ({ source: "/dev/null", target: path.posix.join(CONTAINER_WORKSPACE, path.relative(folder, location)), readOnly: true })),
  ];
  // Without a policy the container has no network; with one it joins the run network that routes to the proxy and the declared services.
  const runNetwork = await startContainerNetwork({
    directory: job.directories.network,
    egress: job.egress,
    signal,
    engine: { engine: runtime.engine, ociRuntime: runtime.ociRuntime, owner: runtime.owner, executable, env, image: image.reference, platform: hostPlatform(), user, timeoutMs: graceMs, readyTimeoutMs: NETWORK_READY_MS },
  });
  try {
    if (signal?.aborted) throw new Error("the run was interrupted before the container started");
    const environment = withoutInheritedProxies(runtime.engine, {
      ...containerEnvironment(job),
      ...runNetwork.environment,
      HOME: CONTAINER_HOME,
      TMPDIR: CONTAINER_SCRATCH,
    });
    const environmentFile = path.join(job.directories.directory, "environment");
    await writeFile(environmentFile, renderEnvironmentFile(environment), { mode: 0o600 });
    const name = `conveyor-script-${job.key}-${randomBytes(4).toString("hex")}`;
    const argv = [executable, ...renderContainerArgv({
      engine: runtime.engine,
      ociRuntime: runtime.ociRuntime,
      owner: runtime.owner,
      name,
      image: image.reference,
      platform: hostPlatform(),
      workdir: CONTAINER_WORKSPACE,
      mounts,
      network: runNetwork.network,
      environment,
      environmentFile,
      user,
      resources: job.resources,
      command: [...job.interpreter, scriptTarget],
    })];
    return {
      argv, env, container: { engine: runtime.engine },
      close: async () => {
        try {
          // Stopping the engine client does not always stop its container: remove it by name and confirm it.
          await removeContainer(runtime.engine, executable, name, env, graceMs);
        } finally {
          try {
            await runNetwork.close();
          } finally {
            await release();
          }
        }
      },
    };
  } catch (error) {
    await runNetwork.close().catch(() => undefined);
    throw error;
  }
}
