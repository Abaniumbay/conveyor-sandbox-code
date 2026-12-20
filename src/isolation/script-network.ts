import { accessSync, constants, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath, resolvePathEnvironment } from "../core/paths";
import { startEgressProxy, type EgressProxy } from "./egress-proxy";
import { MAX_SOCKET_PATH, type EgressInput } from "./run-network";
import { agentLaunchCommand, hostSocketPaths, sandboxCommand, verifyAgentWrapper, type AgentFilesystemPlan } from "./sandbox";
import { startTcpRelay } from "./tcp-relay";

export interface ScriptLaunchOptions {
  /** Directory for the run's forwarding sockets; one live launch owns it at a time. */
  directory: string;
  /** The caller's resolved network policy; absent when the repository declares no `agentEgress`. */
  egress: EgressInput | undefined;
  /** The prepared filesystem plan the script runs in. */
  filesystem: AgentFilesystemPlan;
  argv: readonly string[];
  env: Record<string, string>;
}

export interface ScriptLaunch {
  argv: string[];
  env: Record<string, string>;
  /** Releases the run's forwarding endpoints; safe to call more than once. */
  close(): Promise<void>;
}

/** Run network directories owned by a live launch: two launches must never share socket names. */
const ownedDirectories = new Set<string>();

export function findBubblewrap(pathValue: string | undefined): string {
  for (const directory of (pathValue ?? process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, "bwrap");
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return resolveFilesystemPath(candidate);
    } catch {
      // Not there, or not an executable: keep looking.
    }
  }
  throw new Error("script confinement requires bubblewrap on PATH; install it (for example: sudo apt install bubblewrap) and run `conveyor doctor`");
}

function isWithin(pathname: string, directory: string): boolean {
  return pathname === directory || pathname.startsWith(`${directory}/`);
}

/**
 * Adds to the prepared plan, just before its final read-only root remount (after it no mount point
 * could be created): the forwarded sockets the in-namespace bridge needs, and a mask over every other
 * host socket that the plan's own mounts would show (a path-based socket works across namespaces).
 */
function exposeSockets(plan: AgentFilesystemPlan, sockets: readonly string[]): AgentFilesystemPlan {
  const extra: string[] = [];
  const directories = new Set<string>();
  const allowed = new Set<string>();
  for (const socket of sockets) {
    const target = path.resolve(socket);
    allowed.add(resolveFilesystemPath(socket));
    const chain: string[] = [];
    for (let parent = path.dirname(target); parent !== "/" && !directories.has(parent); parent = path.dirname(parent)) chain.unshift(parent);
    for (const directory of chain) {
      directories.add(directory);
      if (!directory.startsWith("/usr/") && directory !== "/tmp") extra.push("--dir", directory);
    }
    extra.push("--ro-bind", resolveFilesystemPath(socket), target);
  }
  const mounts = [...plan.mounts];
  const binds: Array<{ source: string; target: string }> = [];
  for (let index = 0; index < mounts.length - 2; index += 1) {
    if (mounts[index] === "--bind" || mounts[index] === "--ro-bind") binds.push({ source: mounts[index + 1]!, target: mounts[index + 2]! });
  }
  for (const socket of hostSocketPaths()) {
    if (allowed.has(socket)) continue;
    const bind = binds.find((candidate) => isWithin(socket, candidate.source));
    if (bind) extra.push("--ro-bind", "/dev/null", path.join(bind.target, path.relative(bind.source, socket)));
  }
  let at = mounts.length;
  for (let index = mounts.length - 2; index >= 0; index -= 1) {
    if (mounts[index] === "--remount-ro" && mounts[index + 1] === "/") {
      at = index;
      break;
    }
  }
  mounts.splice(at, 0, ...extra);
  return { mounts };
}

/** The run's host-side forwarding endpoints: the data-plane proxy socket and one relay socket per declared local service. */
export interface RunForwards {
  dataSocket: string;
  /** Each declared service's loopback port and the relay socket that reaches its source. */
  localServices: { port: number; socket: string }[];
  /** Releases the endpoints and the directory; safe to call more than once. */
  close(): Promise<void>;
}

/**
 * Starts what a script's network namespace is routed to under `directory`: the data-plane proxy limited to the
 * policy's `httpsHosts` and a relay for each declared local service. It never starts a credential relay, a
 * control-plane proxy or an MCP route, whatever the policy carries. One live set owns a directory at a time.
 */
export async function startRunForwards(directoryPath: string, egress: EgressInput): Promise<RunForwards> {
  const directory = path.resolve(directoryPath);
  if (ownedDirectories.has(directory)) {
    throw new Error(`the run network directory ${directory} is already in use by a live script launch; give each run its own directory`);
  }
  ownedDirectories.add(directory);
  const proxies: EgressProxy[] = [];
  const closeAll = async () => {
    try {
      await Promise.all(proxies.map((proxy) => proxy.close()));
    } finally {
      ownedDirectories.delete(directory);
    }
  };
  try {
    const dataSocket = path.join(directory, "data.sock");
    const services = egress.localServices ?? [];
    const sockets = [dataSocket, ...services.map((service) => path.join(directory, `service-${service.port}.sock`))];
    for (const socket of sockets) {
      if (Buffer.byteLength(socket) > MAX_SOCKET_PATH) {
        throw new Error(`cannot create an egress socket at ${socket}: path is longer than ${MAX_SOCKET_PATH} bytes; use a shorter settings.artifacts directory`);
      }
    }
    for (const service of services) {
      if ("socket" in service) {
        if (!statSync(service.socket, { throwIfNoEntry: false })?.isSocket()) throw new Error(`local service socket ${service.socket} is not a Unix socket`);
        if (egress.mcp && resolveFilesystemPath(service.socket) === resolveFilesystemPath(egress.mcp.socket)) {
          throw new Error("a script launch cannot forward the MCP socket as a local service");
        }
      } else if (egress.mcp && service.tcp.port === egress.mcp.port) {
        throw new Error(`a script launch cannot forward the loopback MCP listener (port ${egress.mcp.port}) as a local service`);
      }
    }
    await mkdir(directory, { recursive: true });
    const localServices: { port: number; socket: string }[] = [];
    for (const service of services) {
      const socketPath = path.join(directory, `service-${service.port}.sock`);
      const relay = await startTcpRelay({ socketPath, ..."socket" in service ? { upstreamSocket: service.socket } : service.tcp });
      proxies.push(relay);
      localServices.push({ port: service.port, socket: relay.socketPath });
    }
    const seams = { ...(egress.resolve ? { resolve: egress.resolve } : {}), ...(egress.dial ? { dial: egress.dial } : {}) };
    proxies.push(await startEgressProxy({ socketPath: dataSocket, allowedHosts: egress.httpsHosts, ...seams }));
    let closed: Promise<void> | undefined;
    return { dataSocket, localServices, close: () => (closed ??= closeAll()) };
  } catch (error) {
    await closeAll();
    throw error;
  }
}

/**
 * Launches a script in a prepared filesystem. With an egress policy the script gets its own network
 * namespace whose only routes are the data-plane proxy and the declared local services; without one
 * it keeps the host network. It never gets a credential relay, a control-plane proxy or an MCP route,
 * whatever the policy carries.
 */
export async function startScriptLaunch(options: ScriptLaunchOptions): Promise<ScriptLaunch> {
  const { egress, filesystem } = options;
  const bubblewrap = findBubblewrap(options.env.PATH);
  const [command, ...rest] = options.argv;
  const launched = command === undefined ? [] : [agentLaunchCommand({ command, env: options.env }), ...rest];
  if (!egress) {
    return {
      argv: [bubblewrap, "--unshare-pid", "--die-with-parent", ...filesystem.mounts, "--", ...launched],
      env: resolvePathEnvironment(options.env),
      close: async () => undefined,
    };
  }
  const forwards = await startRunForwards(options.directory, egress);
  try {
    const { dataSocket, localServices } = forwards;
    const sandboxed = sandboxCommand({
      argv: launched,
      env: options.env,
      dataProxySocket: dataSocket,
      ...(localServices.length > 0 ? { localServices } : {}),
      filesystem: exposeSockets(filesystem, [dataSocket, ...localServices.map((service) => service.socket)]),
    });
    // The service variables belong to the script, not to the Bubblewrap process that starts it.
    const separator = sandboxed.argv.indexOf("--");
    const serviceVariables = Object.entries(egress.localServiceEnvironment ?? {}).flatMap(([name, value]) => ["--setenv", name, value]);
    const argv = [bubblewrap, ...sandboxed.argv.slice(1, separator), ...serviceVariables, ...sandboxed.argv.slice(separator)];
    const wrapper = { argv, env: sandboxed.env };
    verifyAgentWrapper(wrapper);
    return { ...wrapper, close: forwards.close };
  } catch (error) {
    await forwards.close();
    throw error;
  }
}
