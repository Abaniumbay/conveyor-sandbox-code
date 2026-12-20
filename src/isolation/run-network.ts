import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import type net from "node:net";

import { resolvePathEnvironment } from "../core/paths";
import { agentContainerLaunch, ContainerSetupError, prepareAgentContainer, startAgentHolder, validateAgentMounts, type AgentContainer } from "./agent-container";
import { startCredentialRelay } from "./credential-relay";
import { startTcpRelay } from "./tcp-relay";

import { startEgressProxy, type EgressProxy } from "./egress-proxy";
import { agentFilesystemPlan, runPortPlan, sandboxCommand, type AgentFilesystemOptions, type SandboxedCommand } from "./sandbox";

/** A sandbox loopback port and the host source it reaches: a Unix socket or a loopback TCP listener. */
export type LocalServiceForward = { port: number; socket: string } | { port: number; tcp: { host: string; port: number } };

/** A host-side relay that forwards the run's requests to one HTTPS upstream with a real credential substituted. */
export interface CredentialRelayPolicy {
  /** HTTPS base URL the relay forwards to. */
  upstream: string;
  /** The real credential, read on the host for every request and never given to the sandbox. */
  credential: () => string | Promise<string>;
  /** Header the real credential is sent in (default `authorization`); `x-api-key` for an API key. */
  credentialHeader?: "authorization" | "x-api-key";
  /** Sandbox loopback port of the relay endpoint (default 3140). */
  port?: number;
  /** Test seam: extra trust anchor for the upstream certificate. */
  ca?: string | Buffer;
}

/** A relay that already listens, such as a worker's route to the one on the coordinator. */
export interface ServedRelay { socket: string; placeholder: string; port: number }

export interface AgentNetworkPolicy {
  /** Hosts commands run by the agent may reach on 443 (the repository's `agentEgress.httpsHosts`). */
  httpsHosts: readonly string[];
  /** Hosts the harness itself may reach (its model endpoint). */
  controlPlaneHosts: readonly string[];
  /** The service's MCP endpoint, present when `agentEgress.allowLoopbackMcp` is true. */
  mcp?: { port: number; socket: string };
  /** Repository-declared host Unix services, each exposed only at its fixed sandbox loopback port. */
  localServices?: readonly LocalServiceForward[];
  /** Connection details for those services, passed to commands but never to the host environment. */
  localServiceEnvironment?: Readonly<Record<string, string>>;
  /** Credential relay reachable at a loopback endpoint inside the sandbox, with or without egress hosts. */
  relay?: CredentialRelayPolicy | ServedRelay;
  /** Test seams: DNS resolution and upstream dialing. */
  resolve?: (host: string) => Promise<string[]>;
  dial?: (address: string, port: number) => net.Socket;
}

/** The relay endpoint of a run: the sandbox loopback URL and the random placeholder that stands for the credential. */
export interface RunRelay {
  url: string;
  placeholder: string;
}

export interface RunNetwork {
  /** Present when the policy configures a credential relay. */
  relay?: RunRelay;
  /** Present when the harness runs in a container: the engine whose start failures are infrastructure errors. */
  container?: { engine: string };
  /** Runs another command in the harness's container; only with one. */
  execute?: (command: readonly string[]) => Promise<void>;
  /** The data-plane proxy variables for the commands the harness runs. */
  commandEnvironment: Record<string, string>;
  /** Wraps the harness command; `build` receives the data-plane proxy environment for its commands. */
  wrap(env: Record<string, string>, build: (dataEnv: Record<string, string>) => string[], filesystem?: AgentFilesystemOptions): SandboxedCommand;
  close(): Promise<void>;
}

// A Unix socket path must fit sockaddr_un.sun_path (108 bytes including the terminator).
export const MAX_SOCKET_PATH = 100;
export const DEFAULT_RELAY_PORT = 3140;

/**
 * Per-run network plumbing under `directory`: a data-plane proxy for commands, a token-protected
 * control-plane proxy for the harness's own endpoint, and the sandbox launcher that wires both.
 */
export async function startRunNetwork(options: { directory: string; policy: AgentNetworkPolicy; container?: AgentContainer | undefined; /** A container run's filesystem: checked before anything starts. */ filesystem?: AgentFilesystemOptions | undefined }): Promise<RunNetwork> {
  if (!options.container) return startNetwork(options);
  // In a container, whatever cannot be set up (a port collision, a socket path, a proxy or holder that does not start) is an infrastructure error.
  try {
    return await startNetwork(options);
  } catch (error) {
    throw error instanceof ContainerSetupError ? error : new ContainerSetupError(error instanceof Error ? error.message : String(error), { cause: error });
  }
}

async function startNetwork(options: Parameters<typeof startRunNetwork>[0]): Promise<RunNetwork> {
  const { directory, policy, container } = options;
  const dataSocket = path.join(directory, "data.sock");
  const controlSocket = path.join(directory, "control.sock");
  const served = policy.relay && "socket" in policy.relay ? policy.relay : undefined;
  const relaySocket = served?.socket ?? path.join(directory, "relay.sock");
  const relayPort = policy.relay?.port ?? DEFAULT_RELAY_PORT;
  if (policy.relay) {
    const taken = [...(policy.localServices ?? []).map((service) => service.port), ...(policy.mcp ? [policy.mcp.port] : [])];
    if (taken.includes(relayPort)) throw new Error(`the credential relay port ${relayPort} collides with another forwarded loopback port`);
  }
  for (const socket of [dataSocket, controlSocket, ...(policy.relay ? [relaySocket] : [])]) {
    if (Buffer.byteLength(socket) > MAX_SOCKET_PATH) {
      throw new Error(`cannot create an egress socket at ${socket}: path is longer than ${MAX_SOCKET_PATH} bytes; use a shorter settings.artifacts directory`);
    }
  }
  // Whatever can fail before anything starts (service user, image, engine) fails first.
  const prepared = container ? await prepareAgentContainer(container) : undefined;
  if (container && options.filesystem) validateAgentMounts(container, options.filesystem);
  await mkdir(directory, { recursive: true });
  const token = randomBytes(32).toString("base64url");
  const seams = { ...(policy.resolve ? { resolve: policy.resolve } : {}), ...(policy.dial ? { dial: policy.dial } : {}) };
  const proxies: EgressProxy[] = [];
  const localServices: { port: number; socket: string }[] = [];
  const relay: RunRelay | undefined = policy.relay
    ? { url: `http://127.0.0.1:${relayPort}`, placeholder: served?.placeholder ?? randomBytes(32).toString("base64url") }
    : undefined;
  try {
    for (const service of policy.localServices ?? []) {
      if ("socket" in service) {
        localServices.push(service);
        continue;
      }
      const relay = await startTcpRelay({ socketPath: path.join(directory, `service-${service.port}.sock`), ...service.tcp });
      proxies.push(relay);
      localServices.push({ port: service.port, socket: relay.socketPath });
    }
    proxies.push(await startEgressProxy({ socketPath: dataSocket, allowedHosts: policy.httpsHosts, ...seams }));
    proxies.push(await startEgressProxy({ socketPath: controlSocket, allowedHosts: policy.controlPlaneHosts, token, ...seams }));
    if (policy.relay && !("socket" in policy.relay) && relay) {
      proxies.push(await startCredentialRelay({
        socketPath: relaySocket,
        upstream: policy.relay.upstream,
        credential: policy.relay.credential,
        placeholder: relay.placeholder,
        ...(policy.relay.credentialHeader ? { credentialHeader: policy.relay.credentialHeader } : {}),
        ...(policy.relay.ca ? { ca: policy.relay.ca } : {}),
      }));
    }
  } catch (error) {
    await Promise.all(proxies.map((proxy) => proxy.close()));
    throw error;
  }
  const portOptions = {
    dataProxySocket: dataSocket,
    controlProxySocket: controlSocket,
    controlToken: token,
    ...(policy.mcp ? { mcp: policy.mcp } : {}),
    ...(localServices.length > 0 ? { localServices } : {}),
    ...(relay ? { relay: { port: relayPort, socket: relaySocket } } : {}),
  };
  let launch: ReturnType<typeof agentContainerLaunch> | undefined;
  let holder: Awaited<ReturnType<typeof startAgentHolder>> | undefined;
  if (container && prepared) {
    const { forwards } = runPortPlan(portOptions);
    try {
      // Every forwarded socket is live before the holder is asked to reach it.
      const missing = forwards.find((forward) => !existsSync(forward.socket));
      if (missing) throw new ContainerSetupError(`the loopback port ${missing.port} is forwarded to ${missing.socket}, which does not exist`);
      holder = await startAgentHolder({ container, prepared, directory, forwards });
    } catch (error) {
      await Promise.all(proxies.map((proxy) => proxy.close()));
      throw error;
    }
    launch = agentContainerLaunch({ container, prepared, holder, directory, forwarded: forwards.map((forward) => forward.socket) });
  }
  let closed: Promise<void> | undefined;
  return {
    ...(relay ? { relay } : {}),
    ...(container ? { container: { engine: container.engine } } : {}),
    ...(launch ? { execute: launch.execute } : {}),
    commandEnvironment: runPortPlan(portOptions).dataEnv,
    wrap(env, build, filesystem) {
      if (launch) {
        if (!filesystem) throw new Error("a containerized run needs the filesystem of its harness");
        const plan = runPortPlan(portOptions);
        const environment = resolvePathEnvironment({
          ...env,
          ...policy.localServiceEnvironment,
          ...(relay ? { CONVEYOR_RELAY_URL: relay.url, CONVEYOR_RELAY_PLACEHOLDER: relay.placeholder } : {}),
          ...plan.commandEnv,
        });
        return { ...launch.command({ environment, argv: build(plan.dataEnv), filesystem }), dataEnv: plan.dataEnv };
      }
      const commandEnvironment = {
        ...env,
        ...policy.localServiceEnvironment,
        ...(relay ? { CONVEYOR_RELAY_URL: relay.url, CONVEYOR_RELAY_PLACEHOLDER: relay.placeholder } : {}),
      };
      const forwards = {
        ...(localServices.length > 0 ? { localServices } : {}),
        ...(relay ? { relay: { port: relayPort, socket: relaySocket } } : {}),
      };
      const probe = sandboxCommand({ argv: [], env: commandEnvironment, dataProxySocket: dataSocket, ...(policy.mcp ? { mcp: policy.mcp } : {}), ...forwards });
      return sandboxCommand({
        argv: build(probe.dataEnv),
        env: commandEnvironment,
        dataProxySocket: dataSocket,
        controlProxySocket: controlSocket,
        controlToken: token,
        ...(policy.mcp ? { mcp: policy.mcp } : {}),
        ...forwards,
        ...(filesystem ? { filesystem: agentFilesystemPlan(filesystem) } : {}),
      });
    },
    close() {
      closed ??= (async () => {
        // Every step runs; the first failure is the one reported (a container that may still run must not look finished).
        const failures: unknown[] = [];
        for (const step of [() => launch?.close(), () => holder?.close(), () => Promise.all(proxies.map((proxy) => proxy.close()))]) {
          try {
            await step();
          } catch (error) {
            failures.push(error);
          }
        }
        if (failures.length > 0) throw failures[0];
      })();
      return closed;
    },
  };
}

export type EgressInput = Omit<AgentNetworkPolicy, "controlPlaneHosts"> & { controlPlaneHosts?: readonly string[] | undefined };

/**
 * The filesystem plus the host sockets the in-namespace bridge forwards to. A harness launch passes
 * its filesystem through this before wrapping it in the run network.
 */
export function withBridgeSockets(filesystem: AgentFilesystemOptions, policy: AgentNetworkPolicy): AgentFilesystemOptions {
  const bridgeSockets = [
    ...(policy.mcp ? [policy.mcp.socket] : []),
    ...(policy.localServices ?? []).flatMap((service) => "socket" in service ? [service.socket] : []),
  ];
  return bridgeSockets.length > 0 ? { ...filesystem, readable: [...(filesystem.readable ?? []), ...bridgeSockets] } : filesystem;
}
