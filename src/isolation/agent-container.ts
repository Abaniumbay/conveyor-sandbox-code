// The container launch of an agent run (#859). An agent run whose effective image is set starts its harness in a
// container from that image instead of in Bubblewrap. It reuses the run network's forwarding endpoints (data-plane
// and control-plane proxy, credential relay, MCP route, declared local services), which stay on the host as Unix
// sockets; a holder container (container-holder.ts) turns them into the same loopback ports Bubblewrap's bridge
// gives, and the harness container joins the holder's network namespace. It never joins the host network.
//
// How the harness is available: the harness executable (with its standalone release directory when that layout
// applies), the Conveyor MCP command and each configured MCP server command are mounted read-only from the host at
// their resolved paths, as explicit grants. The image supplies the libraries they need; a mismatch is an
// infrastructure error. The service's own state is never mounted to do this.

import { randomBytes } from "node:crypto";
import { accessSync, constants, existsSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { ImageSettings } from "../config/image-settings";
import { resolveFilesystemPath } from "../core/paths";
import { sourceCheckoutRuntime } from "../self";
import { startHolder } from "./container-holder";
import { assertDockerIdentityMapped, assertServiceUser, CONTAINER_WORKSPACE, removeContainer, renderContainerArgv, renderEnvironmentFile, runEngine, withoutInheritedProxies, type ContainerLaunchSpec, type ContainerMount } from "./container-launch";
import { hostPlatform, prepareImage, type ContainerEngine } from "./image-preparation";
import { agentLaunchCommand, checkToolchainPath, linkedGitPaths, standaloneRelease, type AgentFilesystemOptions, type SandboxedCommand } from "./sandbox";
import type { RemotePlacement } from "./script-launch";
import { overlaps, protectedServiceLocations, type ProtectedLocationInput } from "./toolchain-paths";

/** How long the holder container may take to start listening (the engine starts a container, which can be slow). */
const DEFAULT_READY_MS = 60_000;

/** The container an agent run's harness starts in, resolved from the configuration by the agent task. */
export interface AgentContainer {
  engine: ContainerEngine;
  /** The engine's OCI runtime (`--runtime`); absent leaves the engine's default. */
  ociRuntime?: string | undefined;
  image: ImageSettings;
  /** Bounds each engine call that stops or removes a container. */
  graceMs: number;
  /** Bounds the wait for the holder to listen (default 60s). */
  readyTimeoutMs?: number | undefined;
  /** Service state no mount may expose: the database, logs, artifacts and workspaces roots, the configuration folder, the Conveyor home and the harnesses' credential and state directories. */
  stateLocations: readonly string[];
  /** The run's scoped MCP context file (it holds the run's lease); the Conveyor MCP server reads it, so it is mounted read-only. */
  mcpContext?: string | undefined;
  /** Ends the preparation when the run is interrupted. */
  signal?: AbortSignal | undefined;
  /** Marks the run's containers as their starter's own, so they can be found after a crash. */
  owner?: string | undefined;
  /** What the harness's container gets at most: bytes of memory and CPUs. */
  resources?: { memory?: number | undefined; cpus?: number | undefined } | undefined;
  /** Canonical paths of this host that the container sees elsewhere: a worker gives a run the paths it has on the coordinator. */
  targets?: ReadonlyMap<string, string> | undefined;
  /** Set: the run is placed on a worker, which gets a copy of the working folder. */
  remote?: RemoteAgentPlacement | undefined;
}

/** Where a run on a worker finds Conveyor's command and those of its MCP servers. */
const PROGRAMS = "/conveyor/bin";
export const programPath = (name: string): string => path.posix.join(PROGRAMS, name);

export interface RemoteAgentPlacement extends RemotePlacement {
  /** The type of the harness, which the worker has installed itself. */
  harness: string;
  /** The MCP server commands by their name under `programPath`: the worker's own, else the image's. */
  programs: Readonly<Record<string, string>>;
  /** Folders the run may write that exist only on this host: it gets an empty one of its own at each of these paths. */
  emptyFolders: readonly string[];
}

/**
 * A containerized run that cannot be set up or started: the image, the engine, the run network, or a harness, MCP
 * server or relay that is not reachable inside the container. It is an infrastructure error (retried under
 * `settings.retries`) and never falls back to Bubblewrap or the host.
 */
export class ContainerSetupError extends Error {
  override readonly name = "ContainerSetupError";
}

function setup(error: unknown, prefix = ""): ContainerSetupError {
  if (error instanceof ContainerSetupError) return error;
  return new ContainerSetupError(`${prefix}${error instanceof Error ? error.message : String(error)}`, { cause: error });
}

/** The engine's exit codes for a container that could not be created (125) or whose command could not be invoked (126, 127). */
const ENGINE_FAILURES = [125, 126, 127];

/**
 * The infrastructure error for a harness that exited as the engine does when the container could not start
 * (nothing on stdout), as a library mismatch gives; a harness that ran and failed has output and keeps its own failure.
 */
export function containerStartFailure(container: { engine: string }, exitCode: number | null, stdout: string, stderr: string): ContainerSetupError | undefined {
  if (exitCode === null || !ENGINE_FAILURES.includes(exitCode) || stdout.trim() !== "") return undefined;
  const detail = stderr.trim().split("\n").slice(-5).join(" ");
  return new ContainerSetupError(`the ${container.engine} container for the harness could not start (exit ${exitCode})${detail ? `: ${detail}` : ""}`);
}

/** Runs a step of a containerized run's setup; whatever it throws is an infrastructure error. */
export function asContainerSetup<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    throw setup(error);
  }
}

/** Starts the container engine's client; a client that cannot be spawned (a missing or unusable engine) is an infrastructure error, not a harness failure. */
export function spawnContainerClient<T>(container: unknown, spawn: () => T): T {
  try {
    return spawn();
  } catch (error) {
    throw container ? setup(error, "the container engine client could not start: ") : error;
  }
}

/** Closes a run network; returns the failure to remove its container (an infrastructure error), which no other cleanup may hide. */
export async function removalFailure(network: { close(): Promise<void> } | null): Promise<ContainerSetupError | undefined> {
  try {
    await network?.close();
  } catch (error) {
    if (error instanceof ContainerSetupError) return error;
  }
  return undefined;
}

/** What a harness's run showed: how it ended, whether it printed anything (`output`), and its stderr. */
export interface HarnessOutcome {
  exitCode: number | null;
  timedOut: boolean;
  interrupted: boolean;
  /** Anything the harness wrote to stdout, valid or not. */
  output: unknown;
  stderr: string;
}

/**
 * Throws the infrastructure error (through `decorate`, which a runner uses to attach its cleanup error) when the run
 * was containerized and the container could not start; a run that was stopped, or that ran and failed, is untouched.
 */
export function assertContainerStarted(container: { engine: string } | undefined, outcome: HarnessOutcome, decorate: (error: ContainerSetupError) => Error): void {
  const stopped = outcome.timedOut || outcome.interrupted;
  const failure = container && !stopped ? containerStartFailure(container, outcome.exitCode, outcome.output ? "output" : "", outcome.stderr) : undefined;
  if (failure) throw decorate(failure);
}

/** Directories of the service user's home that hold tool installations rather than credentials: a harness lives there. */
const INSTALLATION_ROOTS = [".config", ".local/share"];

/**
 * The service state a mount must not expose: everything the Bubblewrap launch's toolchain guard protects (state
 * roots, the Conveyor home, credential and runner-state directories) except the repositories' folders and the user's
 * installation directories, where the harness and the Conveyor checkout may be installed.
 */
export function containerStateLocations(config: ProtectedLocationInput): string[] {
  const installations = INSTALLATION_ROOTS.map((name) => resolveFilesystemPath(path.join(homedir(), name)));
  const repositories = Object.values(config.repositories).map((repository) => resolveFilesystemPath(repository.folder));
  return protectedServiceLocations(config).filter((location) => !installations.includes(location) && !repositories.includes(location));
}

/**
 * A command made available inside the container: its canonical host path. A bare name is searched on the host's
 * PATH. It must be an executable file outside the protected service locations; the mount and the harness's
 * configuration both use this path, so a symbolic link cannot point at a path the container lacks.
 */
export function resolveContainerCommand(command: string, label: string, stateLocations: readonly string[], searchPath = process.env.PATH ?? ""): string {
  const found = path.isAbsolute(command) ? command : Bun.which(command, { PATH: searchPath });
  if (!found || !existsSync(found)) throw new ContainerSetupError(`${label} cannot be made available in the container: the command ${command} does not exist${path.isAbsolute(command) ? "" : " on PATH"}`);
  const real = resolveFilesystemPath(found);
  try {
    if (!statSync(real).isFile()) throw new Error("not a file");
    accessSync(real, constants.X_OK);
  } catch {
    throw new ContainerSetupError(`${label} cannot be made available in the container: the command ${command} is not an executable file`);
  }
  const clash = stateLocations.find((location) => overlaps(real, location));
  if (clash) throw new ContainerSetupError(`${label} cannot be made available in the container: the command ${command} (${real}) lies in the protected service location ${clash}`);
  return real;
}

/** The configured MCP servers with their commands resolved for the container, or the first that cannot be made available (before anything starts). */
export function resolveContainerMcpServers<T extends { command: string }>(servers: Record<string, T> | undefined, stateLocations: readonly string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(servers ?? {}).map(([name, server]) => [name, { ...server, command: resolveContainerCommand(server.command, `MCP server ${name}`, stateLocations) }]));
}

/** The host path of a path the harness named inside the container (`/workspace/...` is the working folder). */
export function hostWorkspacePath(value: string, workspace: string): string {
  if (value === CONTAINER_WORKSPACE) return workspace;
  return value.startsWith(`${CONTAINER_WORKSPACE}/`) ? path.join(workspace, value.slice(CONTAINER_WORKSPACE.length + 1)) : value;
}

export interface PreparedContainer {
  executable: string;
  /** The environment the engine client runs with. */
  env: Record<string, string>;
  user: { uid: number; gid: number };
  platform: string;
}

/** Everything that can fail before anything is started: the service user, the image, the engine. Throws {@link ContainerSetupError}. */
export async function prepareAgentContainer(container: AgentContainer): Promise<PreparedContainer> {
  try {
    const user = { uid: process.getuid!(), gid: process.getgid!() };
    assertServiceUser(user);
    await prepareImage({ engine: container.engine, ...container.image });
    const executable = Bun.which(container.engine, { PATH: process.env.PATH ?? "" });
    if (executable === null) throw new Error(`container engine ${container.engine} is not installed: install ${container.engine} and make it available on PATH`);
    // The engine client needs the service's own environment (daemon address, rootless runtime directory); the harness gets only its environment file.
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
    if (container.engine === "docker") await assertDockerIdentityMapped(executable, env, container.graceMs);
    if (container.signal?.aborted) throw new Error("the run was interrupted before the container started");
    return { executable, env, user, platform: hostPlatform() };
  } catch (error) {
    throw setup(error);
  }
}

export interface AgentHolder {
  name: string;
  close(): Promise<void>;
}

/** Starts the holder for the run's forwarded ports. Throws {@link ContainerSetupError}; nothing is then left running. */
export async function startAgentHolder(options: {
  container: AgentContainer;
  prepared: PreparedContainer;
  directory: string;
  forwards: readonly { port: number; socket: string }[];
}): Promise<AgentHolder> {
  const { container, prepared } = options;
  const directory = resolveFilesystemPath(path.resolve(options.directory));
  const extraSockets = options.forwards.map((forward) => forward.socket).filter((socket) => !resolveFilesystemPath(socket).startsWith(`${directory}/`));
  try {
    const holder = await startHolder({
      directory,
      forwards: options.forwards,
      extraSockets,
      signal: container.signal,
      engine: {
        engine: container.engine, ociRuntime: container.ociRuntime, owner: container.owner, executable: prepared.executable, env: prepared.env,
        image: container.image.reference, platform: prepared.platform, user: prepared.user,
        timeoutMs: container.graceMs, readyTimeoutMs: container.readyTimeoutMs ?? DEFAULT_READY_MS,
      },
    });
    return { name: holder.name, close: () => holder.close().catch((error: unknown) => { throw setup(error); }) };
  } catch (error) {
    throw setup(error);
  }
}

/** A text as the container sees it: the working folder is `/workspace`. */
export function workspaceMapper(folder: string): (value: string) => string {
  const escaped = folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`${escaped}(?![\\w.-])`, "g");
  return (value) => value.replace(pattern, CONTAINER_WORKSPACE);
}

/** The harness executable to mount and start, by its resolved host path; throws when it is not installed. */
export function containerHarnessCommand(filesystem: Pick<AgentFilesystemOptions, "command" | "env">): string {
  try {
    return agentLaunchCommand(filesystem);
  } catch (error) {
    throw new ContainerSetupError(`the harness command cannot be made available in the container: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** The run's own directories must not enclose service state (a working folder that holds the artifacts root). */
export function assertNoStateInside(container: Pick<AgentContainer, "stateLocations">, filesystem: Pick<AgentFilesystemOptions, "workspace" | "home" | "scratch">): void {
  for (const [label, directory] of [["the working folder", filesystem.workspace], ["the private home", filesystem.home], ["the scratch directory", filesystem.scratch]] as const) {
    const real = resolveFilesystemPath(directory);
    const exposed = container.stateLocations.find((location) => location !== real && location.startsWith(`${real}/`));
    if (exposed) throw new ContainerSetupError(`${label} ${real} would expose the protected service location ${exposed}`);
  }
}

/** Mount points the image itself provides; no grant may replace them. */
const FIXED_MOUNTS = ["/", "/tmp", "/usr", "/dev", "/proc", "/sys", "/etc"];

/** The mounts of one run: the working folder, private home and scratch, the harness and the commands it starts, and the declared grants. */
function agentMounts(container: AgentContainer, filesystem: AgentFilesystemOptions, skip: ReadonlySet<string>): { mounts: ContainerMount[]; executable: string } {
  const folder = resolveFilesystemPath(filesystem.workspace);
  const home = resolveFilesystemPath(filesystem.home);
  const scratch = resolveFilesystemPath(filesystem.scratch);
  const artifacts = resolveFilesystemPath(filesystem.artifacts);
  const inside = (candidate: string, directory: string) => candidate === directory || candidate.startsWith(`${directory}/`);
  const mounts = new Map<string, ContainerMount>();
  // The image's own mount points, the workspace and the run's other mounts are never replaced by a grant.
  const add = (source: string, place: string, readOnly: boolean) => {
    const target = container.targets?.get(place) ?? place;
    if (target !== CONTAINER_WORKSPACE && FIXED_MOUNTS.includes(target)) throw new ContainerSetupError(`the mount ${source} would replace the fixed mount ${target} of the container`);
    if (!mounts.has(target)) mounts.set(target, { source, target, readOnly });
  };
  // The run's own material (working folder, private home and scratch) lies in service state; everything else may not.
  const guard = (label: string, real: string, own: readonly string[] = [folder, home, scratch]) => {
    if (own.some((material) => inside(real, material))) return;
    const clash = container.stateLocations.find((location) => overlaps(real, location));
    if (clash) throw new ContainerSetupError(`${label} ${real} would expose the protected service location ${clash}`);
  };
  assertNoStateInside(container, filesystem);

  const writable = new Set((filesystem.writable ?? []).filter(existsSync).map(resolveFilesystemPath));
  add(folder, CONTAINER_WORKSPACE, !writable.has(folder));
  add(home, home, false);
  add(scratch, scratch, false);
  const roots = [...writable].filter((root) => !inside(root, folder) && !inside(root, home) && !inside(root, scratch));
  for (const root of roots) {
    if (!statSync(root).isDirectory()) continue;
    guard("agent writable root", root);
    add(root, root, false);
  }

  if (filesystem.resultDirectory) {
    const real = resolveFilesystemPath(filesystem.resultDirectory);
    guard("the result directory", real, [folder, home, scratch, artifacts]);
    add(real, real, false);
  }
  if (container.mcpContext && existsSync(container.mcpContext)) {
    // The run's lease: this one file of the artifacts root, for the Conveyor MCP server.
    const real = resolveFilesystemPath(container.mcpContext);
    guard("the MCP context", real, [artifacts]);
    add(real, real, true);
  }

  // A linked worktree's `.git` names metadata outside the working folder at host paths; the same narrow set Bubblewrap gives is mounted at them.
  const git = linkedGitPaths(folder);
  for (const directory of git.directories) add(directory, directory, filesystem.writableGit !== true && !writable.has(directory));
  for (const file of git.files) add(file, file, true);

  const executable = containerHarnessCommand(filesystem);
  const program = (label: string, real: string) => {
    guard(label, real);
    add(real, real, true);
  };
  program(`the harness command ${filesystem.command}`, executable);
  const release = filesystem.releaseManifest ? standaloneRelease(executable, filesystem.releaseManifest) : undefined;
  if (release) program(`the release directory of the harness command ${filesystem.command}`, release);
  for (const runtime of filesystem.runtime ?? []) {
    // A bare command name is found by the image's own PATH.
    if (!path.isAbsolute(runtime)) continue;
    if (!existsSync(runtime)) throw new ContainerSetupError(`the command ${runtime} cannot be made available in the container: it does not exist`);
    program(`the command ${runtime}`, resolveFilesystemPath(runtime));
  }
  // A source install starts the run-scoped MCP server from the checkout's src and node_modules; a compiled build adds nothing.
  for (const source of sourceCheckoutRuntime()) if (existsSync(source)) program("the Conveyor checkout", resolveFilesystemPath(source));

  const around = [folder, home, scratch, ...roots, ...git.directories];
  for (const declared of filesystem.toolchain ?? []) {
    const real = checkToolchainPath(declared, around);
    guard("agent toolchain path", real);
    add(real, real, true);
  }
  for (const readable of filesystem.readable ?? []) {
    const real = existsSync(readable) ? resolveFilesystemPath(readable) : undefined;
    // The forwarded sockets reach the holder, never the harness's container.
    if (!real || skip.has(real) || skip.has(path.resolve(readable))) continue;
    // A file the launch itself wrote into the run's own directory (the shell prefix) is the one readable path inside state.
    guard("agent readable path", real, [folder, home, scratch, artifacts]);
    add(real, real, true);
  }
  for (const hidden of filesystem.hidden ?? []) {
    const target = path.join(resolveFilesystemPath(path.dirname(hidden)), path.basename(hidden));
    if (existsSync(target)) add("/dev/null", target, true);
  }
  return { mounts: [...mounts.values()], executable };
}

/** Plans the run's mounts without starting anything, so a harness, command or grant that cannot be made available fails before the network does. */
export function validateAgentMounts(container: AgentContainer, filesystem: AgentFilesystemOptions): void {
  try {
    agentMounts(container, filesystem, new Set());
  } catch (error) {
    throw setup(error);
  }
}

export interface AgentContainerLaunch {
  /** The engine command that starts `argv` with `environment` in the harness's container. */
  command(options: { environment: Record<string, string>; argv: readonly string[]; filesystem: AgentFilesystemOptions }): SandboxedCommand;
  /** Runs another command in the started container, as the harness's commands do; throws when it fails. */
  execute(command: readonly string[]): Promise<void>;
  /** Stops and removes the harness's container; an already absent one is fine, a failed removal throws. */
  close(): Promise<void>;
}

/**
 * The container launch over a started holder. `command` is pure apart from the private environment file; the
 * container's name is registered so `close` can remove it however the engine client ended.
 */
export function agentContainerLaunch(options: {
  container: AgentContainer;
  prepared: PreparedContainer;
  holder: AgentHolder;
  /** The run's private network directory, where the environment file is written. */
  directory: string;
  /** Host sockets the harness's container must not mount. */
  forwarded: readonly string[];
}): AgentContainerLaunch {
  const { container, prepared, holder } = options;
  const skip = new Set(options.forwarded.flatMap((socket) => [path.resolve(socket), resolveFilesystemPath(socket)]));
  const environmentFile = path.join(path.resolve(options.directory), "harness-environment");
  let name: string | undefined;
  const start = ({ environment, argv, filesystem }: Parameters<AgentContainerLaunch["command"]>[0]): SandboxedCommand => {
    const { mounts } = agentMounts(container, filesystem, skip);
    const inContainer = workspaceMapper(resolveFilesystemPath(filesystem.workspace));
    const variables = withoutInheritedProxies(container.engine, Object.fromEntries(Object.entries(environment).map(([key, value]) => [key, inContainer(value)])));
    name = `conveyor-agent-${randomBytes(6).toString("hex")}`;
    writeFileSync(environmentFile, renderEnvironmentFile(variables), { mode: 0o600 });
    const spec: ContainerLaunchSpec = {
      engine: container.engine,
      ociRuntime: container.ociRuntime,
      owner: container.owner,
      resources: container.resources,
      name,
      image: container.image.reference,
      platform: prepared.platform,
      workdir: CONTAINER_WORKSPACE,
      mounts,
      network: { mode: "container", name: holder.name },
      environment: variables,
      environmentFile,
      user: prepared.user,
      command: argv.map(inContainer),
    };
    return { argv: [prepared.executable, ...renderContainerArgv(spec)], env: prepared.env, dataEnv: {} };
  };
  return {
    command(input) {
      // The last check before the harness starts: a run interrupted during setup never starts it.
      if (container.signal?.aborted) throw new ContainerSetupError("the run was interrupted before the container started");
      try {
        return start(input);
      } catch (error) {
        throw setup(error);
      }
    },
    async execute(command) {
      if (!name) throw new Error("the harness's container has not started");
      const { code, stderr } = await runEngine(prepared.executable, ["exec", "--workdir", CONTAINER_WORKSPACE, name, ...command], prepared.env, container.graceMs);
      if (code !== 0) throw new Error(`${command[0]} failed in the harness's container: ${stderr.trim() || `exit ${code}`}`);
    },
    async close() {
      try {
        if (name) await removeContainer(container.engine, prepared.executable, name, prepared.env, container.graceMs);
      } catch (error) {
        throw setup(error);
      } finally {
        await rm(environmentFile, { force: true });
      }
    },
  };
}
