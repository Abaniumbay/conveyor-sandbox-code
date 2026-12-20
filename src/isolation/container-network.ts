// The network of a containerized script step. Without an egress policy the container has no network at all.
// With one, the run's forwarding endpoints (the data-plane proxy limited to the policy's `httpsHosts`, one relay
// per declared local service) stay on the host as Unix sockets, and a small holder container with no network of its
// own turns them into loopback ports in its network namespace. The script's container joins that namespace
// (`--network container:<holder>`), so its only routes are those ports: it never joins the host network, publishes
// a port, or gets a credential relay, a control-plane proxy or an MCP route.
//
// The holder itself is `container-holder.ts`.

import { startHolder, type HolderOptions } from "./container-holder";
import type { ContainerNetwork } from "./container-launch";
import type { EgressInput } from "./run-network";
import { dataProxyEndpoint } from "./sandbox";
import { startRunForwards } from "./script-network";

export interface ContainerNetworkOptions {
  /** The run's private network directory; one live network owns it at a time. */
  directory: string;
  /** The caller's resolved network policy; absent when the repository declares no `agentEgress`. */
  egress: EgressInput | undefined;
  /** Ends the wait for the holder when the run is interrupted. */
  signal?: AbortSignal | undefined;
  engine: HolderOptions["engine"];
}

export interface ContainerRunNetwork {
  /** What the script's container joins. */
  network: ContainerNetwork;
  /** The variables the script gets for the network: the proxy variables and the declared service variables. */
  environment: Record<string, string>;
  /** Removes the holder and releases the forwarding endpoints; safe to call more than once. */
  close(): Promise<void>;
}

/**
 * Sets up the network of a containerized script step. Throws when it cannot be set up: the caller never falls
 * back to another network, the host or Bubblewrap, and nothing is left running or on disk from this call.
 */
export async function startContainerNetwork(options: ContainerNetworkOptions): Promise<ContainerRunNetwork> {
  const { egress, engine } = options;
  if (!egress) return { network: { mode: "none" }, environment: {}, close: async () => undefined };
  const forwards = await startRunForwards(options.directory, egress);
  let holder: Awaited<ReturnType<typeof startHolder>> | undefined;
  let closed: Promise<void> | undefined;
  const closeAll = async () => {
    try {
      await holder?.close();
    } finally {
      await forwards.close();
    }
  };
  try {
    const endpoint = dataProxyEndpoint(forwards.localServices.map((service) => service.port));
    holder = await startHolder({
      directory: options.directory,
      forwards: [{ port: endpoint.port, socket: forwards.dataSocket }, ...forwards.localServices],
      signal: options.signal,
      engine,
    });
    return {
      network: { mode: "container", name: holder.name },
      environment: { ...endpoint.env, ...egress.localServiceEnvironment },
      close: () => (closed ??= closeAll()),
    };
  } catch (error) {
    await closeAll().catch(() => undefined);
    throw error;
  }
}
