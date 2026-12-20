import { writeFile } from "node:fs/promises";
import path from "node:path";

import { prepareAgentLaunch } from "../../execution/local";
import type { AgentJob } from "../../execution/types";
import type { AgentContainer } from "../../isolation/agent-container";
import type { EgressInput, RunNetwork } from "../../isolation/run-network";
import { PROXY_VARIABLES, type AgentFilesystemOptions } from "../../isolation/sandbox";
import type { CodexRoute } from "./routing";

/** Hosts Codex itself needs for its model backend and authentication. */
export const CODEX_CONTROL_PLANE_HOSTS: readonly string[] = ["chatgpt.com", "api.openai.com", "auth.openai.com"];

/**
 * The file that marks a standalone Codex release: its installer keeps one release per directory
 * (`~/.codex/packages/standalone/releases/<version>/`) and Codex finds its `bin/codex-code-mode-host`
 * helper and `codex-resources/` relative to its own resolved path, so that root is mounted read-only.
 */
export const CODEX_RELEASE_MANIFEST = "codex-package.json";

/** The model provider a routed run uses: Codex's own `openai` provider, pointed at the relay. */
export const CODEX_RELAY_PROVIDER = "conveyor_relay";

/**
 * `-c` overrides that send a routed run's model traffic to the credential relay at `url`. They
 * declare a provider like Codex's built-in `openai` one (same wire API, same ChatGPT or API-key
 * login, here the run's placeholder) with one difference: no WebSocket. Codex opens the Responses
 * API over a WebSocket by default and, for a ChatGPT login, does not fall back to HTTP when the
 * upgrade is refused; the relay is not a proxy and refuses every upgrade, so with `openai_base_url`
 * alone every routed run failed before its first turn.
 */
export function relayProviderArguments(url: string): string[] {
  const provider = `{name="Conveyor credential relay",base_url=${JSON.stringify(url)},wire_api="responses",requires_openai_auth=true,supports_websockets=false}`;
  return ["-c", `model_provider=${JSON.stringify(CODEX_RELAY_PROVIDER)}`, "-c", `model_providers.${CODEX_RELAY_PROVIDER}=${provider}`];
}

/** The `-c` override that keeps these variables out of every command Codex runs. */
function shellExclusionArguments(excluded: readonly string[]): string[] {
  return ["-c", `shell_environment_policy.exclude=[${[...new Set(excluded)].map((name) => JSON.stringify(name)).join(",")}]`];
}

/**
 * `-c` overrides that keep the control-plane proxy, the private Codex home and the run's
 * `programVariables` (the harness level's environment) out of commands the harness runs.
 */
export function shellPolicyArguments(dataEnv: Record<string, string>, programVariables: readonly string[] = []): string[] {
  const set = Object.entries(dataEnv).map(([name, value]) => `${name}=${JSON.stringify(value)}`);
  return [
    ...shellExclusionArguments([...PROXY_VARIABLES, "CODEX_HOME", ...programVariables]),
    "-c",
    `shell_environment_policy.set={${set.join(",")}}`,
    "-c",
    "sandbox_workspace_write.network_access=true",
  ];
}

export interface CodexLaunchOptions {
  command: string;
  environment: Record<string, string>;
  artifactsDirectory: string;
  egress: EgressInput | undefined;
  /** Full-access Codex must still receive a private /tmp when it has no egress sandbox. */
  privateTmp?: boolean;
  /** Required narrow filesystem for every normal Codex launch. */
  filesystem: AgentFilesystemOptions;
  /** Variables for Codex itself that its commands must not inherit (the harness level's environment). */
  programVariables?: readonly string[] | undefined;
  /** How the run authenticates; a routed one is pointed at the credential relay and holds a placeholder. */
  route?: CodexRoute | undefined;
  buildArguments: (extra: string[]) => string[];
  /** Set: Codex starts in this container, never in Bubblewrap; the run always has a network. */
  container?: AgentContainer | undefined;
  /** Whether stopping the run also signals what Codex started. */
  stopDescendants?: boolean;
}

/** The job of a Codex run: its confined filesystem and, with egress, its network and credential relay. */
export function codexJob(options: CodexLaunchOptions): AgentJob {
  const filesystem: AgentFilesystemOptions = { ...options.filesystem, releaseManifest: CODEX_RELEASE_MANIFEST };
  const directory = path.join(options.artifactsDirectory, "net");
  const programVariables = options.programVariables ?? [];
  // A container's network is the run network's holder: without a policy it only has empty allowlists.
  const requested = options.egress ?? (options.container ? { httpsHosts: [] } : undefined);
  const base = {
    filesystem, directory, stopDescendants: options.stopDescendants,
    // The session records and the result; the login record is a placeholder that stays with the run.
    returns: [path.join(filesystem.home, ".codex", "sessions"), ...(filesystem.resultDirectory ? [filesystem.resultDirectory] : [])],
  };
  if (!requested) {
    const exclusion = shellExclusionArguments(["CODEX_HOME", ...programVariables]);
    return {
      ...base,
      privateTmpOnly: options.privateTmp,
      launch: ({ command }) => ({ argv: [command, ...options.buildArguments(exclusion)], environment: options.environment }),
    };
  }
  const route = options.route?.routed ? options.route : undefined;
  const { relay: _callerRelay, ...egress } = requested;
  return {
    ...base,
    network: { ...egress, controlPlaneHosts: requested.controlPlaneHosts ?? CODEX_CONTROL_PLANE_HOSTS, ...(route ? { relay: route.policy } : {}) },
    container: options.container,
    async launch({ command, commandEnvironment, relay }) {
      if (!route || !relay) {
        return { argv: [command, ...options.buildArguments(shellPolicyArguments(commandEnvironment, programVariables))], environment: options.environment };
      }
      const environment = { ...options.environment, ...Object.fromEntries(route.placeholderVariables.map((name) => [name, relay.placeholder])) };
      if (route.sandboxRecord) await writeFile(path.join(environment.CODEX_HOME!, "auth.json"), route.sandboxRecord(relay.placeholder), { mode: 0o600 });
      const hidden = [...programVariables, ...route.placeholderVariables, "CONVEYOR_RELAY_URL", "CONVEYOR_RELAY_PLACEHOLDER"];
      return { argv: [command, ...options.buildArguments([...shellPolicyArguments(commandEnvironment, hidden), ...relayProviderArguments(relay.url)])], environment };
    },
  };
}

/** The local launch of a Codex run, not started; its `network` must be closed when the run ends. */
export async function codexLaunch(options: CodexLaunchOptions): Promise<{ argv: string[]; env: Record<string, string>; network: RunNetwork | null }> {
  return prepareAgentLaunch(codexJob(options));
}
