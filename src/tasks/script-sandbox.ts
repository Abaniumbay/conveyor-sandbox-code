// What a confined `script.run` step may see and reach, resolved from the configuration into a job an execution
// backend sets up: the filesystem roles (#818) and the script network policy (#819) over the step's resolved
// access. Every failure here is a setup failure: the caller never falls back to the host and never records a
// result for it.

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import type { ConveyorConfig } from "../config/load";
import type { ImageSettings } from "../config/image-settings";
import { remoteJobId } from "./agent-placement";
import { remoteObstacles, resolvePlacement, resolveResources, resolveStepAccess, resolveStepImage } from "../config/run-access";
import type { PlacementSetting } from "../config/placement";
import type { ResourceSettings } from "../config/resources";
import { scriptRunVariables } from "../config/run-environment";
import { resolveFilesystemPath } from "../core/paths";
import { agentEgressFor } from "../isolation/agent-egress";
import { containerGrantMounts } from "../isolation/container-grants";
import { assertServiceUser } from "../isolation/container-launch";
import { packageCacheMount } from "../isolation/package-cache";
import { PROXY_VARIABLES } from "../isolation/sandbox";
import { scriptFilesystemPlan, type ScriptFilesystemOptions } from "../isolation/script-filesystem";
import { removeScriptDirectories, startScriptConfinement, type ConfinedScript, type ScriptConfinement, type ScriptDirectories, type RemotePlacement } from "../isolation/script-launch";
import { findBubblewrap } from "../isolation/script-network";
import { assertNoHostTmpWritableRoots } from "../isolation/scratch";
import { overlaps, protectedServiceLocations } from "../isolation/toolchain-paths";
import { DEFAULT_SCRIPT_INTERPRETER } from "../self";

export interface SandboxedScriptOptions {
  config: ConveyorConfig;
  repositoryId: string;
  repositoryFolder: string;
  workspace: string | null;
  stageId: string;
  /** Names the run's private directories; stable across the phases of one step instance. */
  instanceKey: string;
  script: string;
  /** The argv prefix the script path is appended to; `[]` executes the script itself. */
  interpreter: readonly string[] | undefined;
  readableFiles: readonly string[] | undefined;
  step: { image?: (Omit<ImageSettings, "pull"> & { pull?: ImageSettings["pull"] }) | undefined; environment?: Readonly<Record<string, string | null>> | undefined; writableRoots?: readonly string[] | undefined; toolchainPaths?: readonly string[] | undefined; httpsHosts?: readonly string[] | undefined; resources?: ResourceSettings | undefined; placement?: PlacementSetting | undefined } | undefined;
  /** The item, and the branch of its worktree; a step placed on a worker needs both. */
  item?: { id: string; stepId: string; branch: string | null; baseBranch: string } | undefined;
  /** Runs the step on this host although it prefers a worker: none is free. */
  here?: boolean | undefined;
  /** The script's configured environment; `HOME` and `TMPDIR` are replaced by private directories. */
  env: Record<string, string>;
  /** The run's interrupt signal: a container is never started for a run interrupted while its image was prepared. */
  signal?: AbortSignal | undefined;
}

type SetupOptions = Omit<SandboxedScriptOptions, "instanceKey" | "env" | "step" | "item"> & {
  step: (NonNullable<SandboxedScriptOptions["step"]> & { environment?: Readonly<Record<string, string | null>> | undefined }) | undefined;
};

/** What the launch and the setup check both resolve from the configuration: the step's grants, network policy and environment, or the setup failure. */
function resolveSetup(options: SetupOptions & { env: Record<string, string> }) {
  const { config } = options;
  const folder = resolveFilesystemPath(options.workspace ?? options.repositoryFolder);
  const access = resolveStepAccess(config, { repositoryId: options.repositoryId, stageId: options.stageId }, options.step);

  // The working folder lies under service state (the workspaces directory, the Conveyor home): those
  // ancestors are not mounted, so only grants other than the folder itself are compared with them.
  const protectedLocations = protectedServiceLocations({ ...config, root: config.root });
  const ancestors = protectedLocations.filter((location) => folder === location || folder.startsWith(`${location}/`));
  // The script and its declared files live in the configuration folder, which the plan guards on its own
  // (`configurationFolders`): only exact files come from it. The locations that enclose it (the Conveyor home) give way.
  const root = resolveFilesystemPath(config.root);
  const enclosing = protectedLocations.filter((location) => root === location || root.startsWith(`${location}/`));
  const inFolder = (real: string) => real === folder || real.startsWith(`${folder}/`);
  const exposed = ancestors.filter((location) => !enclosing.includes(location));
  const grants = [
    ...access.writableRoots.map((declared) => ["writable root", declared] as const),
    ...access.toolchainPaths.map((declared) => ["toolchain path", declared] as const),
    ...(options.readableFiles ?? []).map((declared) => ["declared file", declared] as const),
  ];
  for (const [label, declared] of grants) {
    const real = resolveFilesystemPath(path.resolve(folder, declared));
    const clash = inFolder(real) ? undefined : exposed.find((location) => location !== folder && overlaps(real, location));
    if (clash) throw new Error(`script ${label} "${declared}" would expose the protected service location ${clash}`);
  }
  assertNoHostTmpWritableRoots(access.writableRoots);

  const interpreter = options.interpreter ?? DEFAULT_SCRIPT_INTERPRETER;
  const script = path.resolve(folder, options.script);
  const egress = agentEgressFor(config, options.repositoryId, { resolvedHttpsHosts: access.httpsHosts });
  // Where the run network is managed it alone supplies the proxy variables: a listed one would win over it as a `--setenv`.
  const planEnv = egress
    ? Object.fromEntries(Object.entries(options.env).filter(([name]) => !(PROXY_VARIABLES as readonly string[]).includes(name)))
    : options.env;
  return { folder, script, interpreter, egress, planEnv, access, protectedLocations, ancestors, enclosing, root };
}

type ResolvedSetup = ReturnType<typeof resolveSetup>;

/** The roles of the step's Bubblewrap filesystem. */
function sandboxFilesystem(options: SetupOptions, setup: ResolvedSetup, directories: Omit<ScriptDirectories, "network">): ScriptFilesystemOptions {
  const { folder, script, interpreter, planEnv, access, protectedLocations, ancestors, enclosing, root } = setup;
  return {
    // `[]` executes the script itself: the plan wants a command, so it gets the script and the launch drops the duplicate argument.
    interpreter: interpreter.length === 0 ? [script] : interpreter,
    script,
    env: planEnv,
    ...(options.workspace ? { workspace: options.workspace } : { repository: options.repositoryFolder }),
    artifacts: directories.directory,
    home: directories.home,
    scratch: directories.scratch,
    // The working folder is writable, as it is for a script on the host; the other roots are the configured ones that exist.
    writable: [folder, ...access.writableRoots.filter((writable) => existsSync(writable))],
    readableFiles: (options.readableFiles ?? []).map((declared) => path.resolve(folder, declared)),
    toolchain: access.toolchainPaths,
    protectedLocations: protectedLocations.filter((location) => !ancestors.includes(location) && !enclosing.includes(location)),
    configurationFolders: [root],
  };
}

/** The protected files inside the working folder of a container launch. Throws when the folder itself would expose the service's state. */
function hiddenInWorkingFolder(options: SetupOptions, at: ResolvedSetup, locations: readonly string[]): string[] {
  const { folder } = at;
  // A working folder strictly inside service state (a workspace) and the step's own repository folder are allowed; the state's own directories are not.
  const exact = at.protectedLocations.find((location) => location === folder && folder !== resolveFilesystemPath(options.repositoryFolder));
  if (exact) throw new Error(`script working folder "${options.workspace ?? options.repositoryFolder}" would expose the protected service location ${exact}`);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`script working folder does not exist: ${options.workspace ?? options.repositoryFolder}`);
  if (overlaps(folder, at.root)) throw new Error(`script working folder "${options.workspace ?? options.repositoryFolder}" would expose the configuration folder ${at.root}`);
  // Protected files inside the working folder are masked by an empty read-only file; anything else that overlaps it is refused.
  const hidden: string[] = [];
  for (const location of locations) {
    if (!overlaps(folder, location)) continue;
    if (!(location.startsWith(`${folder}/`) && existsSync(location) && statSync(location).isFile())) {
      throw new Error(`script working folder "${options.workspace ?? options.repositoryFolder}" would expose the protected service location ${location}`);
    }
    hidden.push(location);
  }
  return hidden;
}

/** The working-folder and script checks of a container launch: the same refusals as the plan's, without Bubblewrap or a host interpreter. */
function containerSetup(options: SetupOptions, at: ResolvedSetup, skipWorkingFolderChecks = false) {
  const { folder } = at;
  const script = resolveFilesystemPath(at.script);
  const locations = at.protectedLocations.filter((location) => !at.ancestors.includes(location) && !at.enclosing.includes(location));
  const hidden = skipWorkingFolderChecks ? [] : hiddenInWorkingFolder(options, at, locations);
  const clash = locations.find((location) => overlaps(script, location));
  if (clash) throw new Error(`script file "${options.script}" would expose the protected service location ${clash}`);
  if (!existsSync(script) || !statSync(script).isFile()) throw new Error(`script file does not exist or is not a regular file: ${options.script}`);
  // The declared grants: mounted at their own paths under the guards of the Bubblewrap launch.
  const grants = containerGrantMounts({
    folder,
    writableRoots: at.access.writableRoots,
    toolchainPaths: at.access.toolchainPaths,
    readableFiles: (options.readableFiles ?? []).map((declared) => path.resolve(folder, declared)),
    protectedLocations: locations,
    configurationFolders: [at.root],
  });
  return { hidden, script, grants };
}

/**
 * Checks a sandboxed step's setup without launching it: the same validation as the launch, over the same
 * configuration, but nothing is created or started. Returns the setup failure the launch would throw, or nothing.
 * `skipWorkingFolderChecks` leaves out the working folder's existence and overlap checks, for a folder that only exists at run time.
 */
export function checkSandboxedScriptSetup(options: SetupOptions & { skipWorkingFolderChecks?: boolean }): Error | undefined {
  try {
    const env = scriptRunVariables(options.config, { repositoryId: options.repositoryId, itemId: "setup-check", stageId: options.stageId, step: options.step?.environment });
    const setup = resolveSetup({ ...options, env });
    // A step with an image needs neither Bubblewrap nor its interpreter on this host.
    if (resolveStepImage(options.config, { repositoryId: options.repositoryId, stageId: options.stageId }, { settings: options.step })) {
      containerSetup(options, setup, options.skipWorkingFolderChecks);
      return undefined;
    }
    const directory = path.join(options.config.settings.artifacts, "script-check");
    const filesystem = sandboxFilesystem(options, setup, { directory, home: path.join(directory, "home"), scratch: path.join(directory, "scratch") });
    scriptFilesystemPlan({ ...filesystem, validateOnly: true, ...(options.skipWorkingFolderChecks === true ? { skipWorkingFolderChecks: true } : {}) });
    // The launch looks for Bubblewrap on the script's own PATH; the check must reject what it would reject.
    findBubblewrap(setup.planEnv.PATH);
    return undefined;
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

/** Where a worker gets the step's code, or nothing for a step that runs on this host. Throws when the step is placed on a worker and cannot run there. */
function remotePlacement(options: SandboxedScriptOptions): RemotePlacement | undefined {
  const { config, repositoryId, stageId, item } = options;
  const step = { settings: options.step };
  const { where, labels } = resolvePlacement(config, { repositoryId, stageId }, step);
  if (where === "local" || options.here) return undefined;
  const obstacles = remoteObstacles(config, { repositoryId, stageId }, step);
  if (!item?.branch) obstacles.push("the item has no worktree, and the repository folder never leaves this host");
  if (where === "prefer-remote" && obstacles.length > 0) return undefined;
  if (obstacles.length > 0 || !item?.branch) throw new Error(`the step cannot run on a worker: ${obstacles.join("; ")}`);
  return { job: remoteJobId(repositoryId, item.id, stageId, item.stepId), repositoryId, itemId: item.id, stageId, stepId: item.stepId, labels, branch: item.branch, baseBranch: item.baseBranch };
}

/**
 * The job of a confined step. Throws when the configuration does not allow it: a grant that exposes the
 * service's own state, an image without a container runtime. A refused step leaves no private directory, not even
 * one an earlier attempt that crashed left behind.
 */
export async function confinedScriptJob(options: SandboxedScriptOptions): Promise<ScriptConfinement> {
  const { config } = options;
  const image = resolveStepImage(config, { repositoryId: options.repositoryId, stageId: options.stageId }, { settings: options.step });
  const key = createHash("sha256").update(options.instanceKey).digest("hex").slice(0, 12);
  const directory = path.join(config.settings.artifacts, `script-${key}`);
  const directories: ScriptDirectories = {
    directory, network: path.join(config.settings.artifacts, `script-net-${key}`), home: path.join(directory, "home"), scratch: path.join(directory, "scratch"),
  };
  const remote = remotePlacement(options);
  await removeScriptDirectories(directories);
  await mkdir(config.settings.artifacts, { recursive: true });
  if (!image) {
    const setup = resolveSetup(options);
    return {
      confinement: "sandbox", folder: setup.folder, directories, egress: setup.egress,
      filesystem: sandboxFilesystem(options, setup, directories), runsScriptItself: setup.interpreter.length === 0,
    };
  }
  // Workers have their own engine.
  const runtime = remote ? { engine: "podman" as const } : config.settings.containerRuntime;
  if (!runtime) throw new Error("settings.image is set but settings.containerRuntime is not: set settings.containerRuntime (engine docker or podman) in the root settings");
  const user = { uid: process.getuid!(), gid: process.getgid!() };
  assertServiceUser(user);
  const setup = resolveSetup(options);
  const cache = config.repositories[options.repositoryId]?.settings.packageCache;
  // The host's PATH names host directories: only an explicitly configured PATH is passed, else the image's own applies.
  const explicit = scriptRunVariables(config, { repositoryId: options.repositoryId, itemId: "container", stageId: options.stageId, step: options.step?.environment }, {});
  // Where the run network is managed it alone supplies the proxy variables (`planEnv` leaves the configured ones out).
  const { PATH: _hostPath, HOME: _home, TMPDIR: _tmp, ...configured } = setup.planEnv;
  const container = containerSetup(options, setup);
  const { where } = resolvePlacement(config, { repositoryId: options.repositoryId, stageId: options.stageId }, { settings: options.step });
  if (remote && container.hidden.length > 0 && where === "prefer-remote") return confinedScriptJob({ ...options, here: true });
  if (remote && container.hidden.length > 0) throw new Error(`the step cannot run on a worker: its working folder holds protected files (${container.hidden.join(", ")})`);
  return {
    confinement: "container", folder: setup.folder, directories, egress: setup.egress, remote,
    ...container,
    key, runtime, image, user,
    interpreter: setup.interpreter,
    environment: { ...configured, ...(explicit.PATH !== undefined ? { PATH: explicit.PATH } : {}) },
    cache: cache ? packageCacheMount(options.repositoryId, cache.target) : undefined,
    resources: resolveResources(config, { repositoryId: options.repositoryId, stageId: options.stageId }, { settings: options.step }),
    graceMs: config.settings.interruptGraceMs ?? 10_000,
    signal: options.signal,
  };
}

/**
 * Resolves a confined step and sets up its launch on this host. Throws, before anything runs, when the
 * confinement cannot be built: an unreadable declared file, a grant that exposes the service's own state, a
 * missing interpreter, Bubblewrap missing from the script's PATH.
 */
export async function startSandboxedScript(options: SandboxedScriptOptions): Promise<ConfinedScript> {
  return startScriptConfinement(await confinedScriptJob(options));
}
