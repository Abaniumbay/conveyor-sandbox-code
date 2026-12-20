// The container launch of a native script step as data. A launch specification keeps each concern in its own
// field (mounts, network, environment, user), so a feature that extends the launch adds to the specification
// and never edits an argument list; `renderContainerArgv` is the one place that turns it into engine arguments.

import type { ContainerEngine } from "./image-preparation";
import { PROXY_VARIABLES } from "./sandbox";

/** The fixed container path of the working folder; it is also the working directory. */
export const CONTAINER_WORKSPACE = "/workspace";

export interface ContainerMount {
  /** Absolute host path: a directory or an exact file. */
  source: string;
  /** Absolute container path. */
  target: string;
  readOnly: boolean;
}

/** A named volume of the engine (not a host path), mounted writable. */
export interface ContainerVolume {
  /** The volume's name; the engine creates it on first use. */
  volume: string;
  /** Absolute container path. */
  target: string;
}

/**
 * The container's network. `none` is the default; `container` joins the network namespace of another container of
 * the run (the run network's holder). A container never joins the host network.
 */
export type ContainerNetwork = { mode: "none" } | { mode: "named"; name: string } | { mode: "container"; name: string };

export interface ContainerLaunchSpec {
  engine: ContainerEngine;
  /** The engine's OCI runtime (`--runtime`); absent leaves the engine's default. */
  ociRuntime?: string | undefined;
  /** The container's name: how it is stopped and removed. */
  name: string;
  /** Who started it: a worker finds the containers its last process left behind by this. */
  owner?: string | undefined;
  image: string;
  /** The platform of the prepared image: the engine never selects or pulls another variant at launch. */
  platform: string;
  /** The container working directory. */
  workdir: string;
  mounts: readonly (ContainerMount | ContainerVolume)[];
  network: ContainerNetwork;
  /** Exactly the variables the process starts with. They reach the engine through `environmentFile`, never its arguments. */
  environment: Readonly<Record<string, string>>;
  /** The private host file holding `renderEnvironmentFile(environment)`. */
  environmentFile: string;
  /** The service user: the process never runs as root. */
  user: { uid: number; gid: number };
  /** What the container gets at most: bytes of memory and CPUs. */
  resources?: { memory?: number | undefined; cpus?: number | undefined } | undefined;
  /** The interpreter and its arguments, then the script's container path; resolved inside the image. */
  command: readonly string[];
}

export const OWNER_LABEL = "conveyor.owner";

function mountArgument(mount: ContainerMount | ContainerVolume): string {
  if ("volume" in mount) {
    for (const part of [mount.volume, mount.target]) {
      if (part.includes(":") || part.includes(",") || part.includes("\n")) throw new Error(`container mount path cannot contain ':' or ',': ${part}`);
    }
    return `${mount.volume}:${mount.target}`;
  }
  for (const part of [mount.source, mount.target]) {
    if (part.includes(":") || part.includes(",") || part.includes("\n")) throw new Error(`container mount path cannot contain ':' or ',': ${part}`);
  }
  return `${mount.source}:${mount.target}${mount.readOnly ? ":ro" : ""}`;
}

function networkArguments(network: ContainerNetwork): string[] {
  return ["--network", network.mode === "none" ? "none" : network.mode === "container" ? `container:${network.name}` : network.name];
}

/** Refuses a service that runs as root: the container would run as root or own the working folder as root. */
export function assertServiceUser(user: { uid: number; gid: number }): void {
  if (user.uid === 0) throw new Error("the service runs as root: a container step needs a non-root service user so that the script never runs as root");
}

/**
 * The environment as an engine `--env-file`: one `NAME=value` per line. Values stay out of the engine's
 * arguments, which any user of the host can read. A name or value the file cannot carry is refused.
 */
export function renderEnvironmentFile(environment: Readonly<Record<string, string>>): string {
  return Object.entries(environment).map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`environment variable name cannot be passed to a container: ${name}`);
    if (/[\n\r\0]/.test(value)) throw new Error(`environment variable ${name} contains a line break or NUL and cannot be passed to a container`);
    return `${name}=${value}\n`;
  }).join("");
}

/** Docker's client injects the proxy variables of its own configuration unless the variable is set; set the unconfigured ones empty. */
export function withoutInheritedProxies(engine: ContainerEngine, environment: Readonly<Record<string, string>>): Record<string, string> {
  if (engine !== "docker") return { ...environment };
  return { ...Object.fromEntries(PROXY_VARIABLES.map((name) => [name, ""])), ...environment };
}

/** The engine's arguments (without the executable) that start the container, stdin attached, removed on exit. */
export function renderContainerArgv(spec: ContainerLaunchSpec): string[] {
  assertServiceUser(spec.user);
  const global = spec.engine === "podman" && spec.ociRuntime ? ["--runtime", spec.ociRuntime] : [];
  const runtime = spec.engine === "docker" && spec.ociRuntime ? ["--runtime", spec.ociRuntime] : [];
  // Rootless Podman maps the service uid to root in the container unless told to keep it; Docker takes the uid as given.
  const userns = spec.engine === "podman" ? ["--userns=keep-id", "--http-proxy=false"] : [];
  return [
    ...global,
    "run", "--rm", "--interactive", "--name", spec.name, ...(spec.owner ? ["--label", `${OWNER_LABEL}=${spec.owner}`] : []),
    ...runtime,
    ...userns, "--user", `${spec.user.uid}:${spec.user.gid}`,
    "--security-opt", "no-new-privileges",
    // Without a swap limit of its own the container gets as much swap again.
    ...(spec.resources?.memory === undefined ? [] : ["--memory", `${spec.resources.memory}b`, "--memory-swap", `${spec.resources.memory}b`]),
    ...(spec.resources?.cpus === undefined ? [] : ["--cpus", String(spec.resources.cpus)]),
    // Preparation is the only pull: the launch needs the host-platform image to be local already.
    "--platform", spec.platform, "--pull", "never",
    // The image's entrypoint would receive the command as arguments; the command is what runs.
    "--entrypoint", "",
    ...networkArguments(spec.network),
    "--workdir", spec.workdir,
    ...spec.mounts.flatMap((mount) => ["--volume", mountArgument(mount)]),
    "--env-file", spec.environmentFile,
    spec.image,
    ...spec.command,
  ];
}

/** The engine's arguments that force-remove a container by name, whether it still runs or not. */
export function removeContainerArgv(engine: ContainerEngine, name: string): string[] {
  // Podman first asks the container to stop and waits ten seconds. Its command already had its grace period, so it is killed at once, as Docker does.
  return ["rm", "--force", ...(engine === "podman" ? ["--time", "0"] : []), name];
}

export async function runEngine(executable: string, args: string[], env: Record<string, string>, timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const child = Bun.spawn([executable, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finished = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  // A hung client may leave grandchildren holding its pipes: the bound must not wait for them.
  const hung = new Promise<null>((resolve) => { timer = setTimeout(() => { child.kill("SIGKILL"); resolve(null); }, timeoutMs); });
  try {
    const result = await Promise.race([finished, hung]);
    return result === null ? { code: null, stdout: "", stderr: "", timedOut: true } : { code: result[2], stdout: result[0], stderr: result[1], timedOut: false };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Why a Docker daemon does not map `--user <uid>:<gid>` to the same host ids, or null when it does. `securityOptions` is
 * the JSON of `docker info --format "{{json .SecurityOptions}}"`. Rootless Docker and Docker with user-namespace remapping
 * map the ids elsewhere: the workspace would be unwritable or owned by another id. A run and `conveyor doctor` both ask
 * here, so doctor never approves a daemon a run refuses.
 */
export function dockerIdentityProblem(securityOptions: string): string | null {
  let options: unknown;
  try {
    options = JSON.parse(securityOptions);
  } catch {
    options = null;
  }
  if (!Array.isArray(options)) return "docker did not report its security options, so its user mapping is unknown";
  // The name is the entry's first field, never text inside another option's value (such as a seccomp profile's path).
  const remapped = options.some((option) => typeof option === "string" && ["name=rootless", "name=userns"].includes(option.split(",")[0] ?? ""));
  return remapped ? "docker runs rootless or with user-namespace remapping, which maps the service user to another host id" : null;
}

/** The operator's way out of a `dockerIdentityProblem`. */
export const DOCKER_IDENTITY_FIX = "use a Docker daemon without remapping or rootless Podman";

/** Throws unless the daemon gives the service user's ids to a container's files (see `dockerIdentityProblem`). */
export async function assertDockerIdentityMapped(executable: string, env: Record<string, string>, timeoutMs: number): Promise<void> {
  const info = await runEngine(executable, ["info", "--format", "{{json .SecurityOptions}}"], env, timeoutMs);
  if (info.code !== 0) throw new Error(`docker could not report its configuration${info.timedOut ? ` within ${timeoutMs}ms` : ""}${info.stderr.trim() ? `: ${info.stderr.trim()}` : ""}`);
  const problem = dockerIdentityProblem(info.stdout);
  if (problem !== null) throw new Error(`${problem}: ${DOCKER_IDENTITY_FIX}`);
}

const ABSENT = /no such (container|object)|no container with (name or )?id/i;

/** Removes the container by name and confirms it: an already removed container is fine, a failed or hung removal throws. */
export async function removeContainer(engine: ContainerEngine, executable: string, name: string, env: Record<string, string>, timeoutMs: number): Promise<void> {
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) await Bun.sleep(100);
    const removed = await runEngine(executable, removeContainerArgv(engine, name), env, timeoutMs);
    if (removed.code === 0 || (removed.code !== null && ABSENT.test(removed.stderr))) return;
    last = removed.timedOut ? `no answer within ${timeoutMs}ms` : removed.stderr.trim() || `exit ${removed.code}`;
  }
  throw new Error(`container ${name} could not be removed: ${last}`);
}

/** How the name of a container that only holds a network for others starts. */
export const NETWORK_HOLDER_PREFIX = "conveyor-net-";

/** Removes every Podman container of an owner, running or not: what a process that died left behind. */
export async function removeOwnedContainers(executable: string, owner: string, env: Record<string, string>, timeoutMs: number): Promise<void> {
  const listed = await runEngine(executable, ["ps", "--all", "--filter", `label=${OWNER_LABEL}=${owner}`, "--format", "{{.Names}}"], env, timeoutMs);
  if (listed.code !== 0) throw new Error(`the containers of an earlier process could not be listed${listed.timedOut ? ` within ${timeoutMs}ms` : ""}: ${listed.stderr.trim() || `exit ${listed.code}`}`);
  const names = listed.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  // Podman refuses to remove a container while others use its network, so those go first.
  const holds = (name: string) => name.startsWith(NETWORK_HOLDER_PREFIX);
  for (const name of [...names.filter((name) => !holds(name)), ...names.filter(holds)]) await removeContainer("podman", executable, name, env, timeoutMs);
}
