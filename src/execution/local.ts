// The local execution backend: every job's process starts on this host, confined by Bubblewrap or in a container.

import { rm } from "node:fs/promises";

import { resolvePathEnvironment } from "../core/paths";
import { containerHarnessCommand, spawnContainerClient } from "../isolation/agent-container";
import { startRunNetwork, withBridgeSockets, type RunNetwork } from "../isolation/run-network";
import { agentFilesystemCommand, agentLaunchCommand, privateTmpCommand, verifyAgentWrapper } from "../isolation/sandbox";
import { startScriptConfinement } from "../isolation/script-launch";
import type { AgentJob, ExecutionBackend, ExecutionProcess, PreparedExecution, ScriptJob } from "./types";

/** A process ready to start: its exact argv and environment. */
export interface LocalLaunch {
  argv: string[];
  env: Record<string, string>;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

/** Starts a process. With `group` it leads its own process group, so stopping it reaches what it started. */
function startProcess(launch: LocalLaunch, cwd: string, input: string, group: boolean): ExecutionProcess {
  const child = Bun.spawn(launch.argv, { cwd, env: launch.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: group });
  const signal = (name: NodeJS.Signals): void => {
    if (group) {
      try {
        process.kill(-child.pid, name);
        return;
      } catch (error) {
        if (!isErrno(error, "ESRCH")) throw error;
      }
    }
    if (child.exitCode !== null) return;
    try {
      child.kill(name);
    } catch (error) {
      if (!isErrno(error, "ESRCH")) throw error;
    }
  };
  try {
    child.stdin.write(input);
    child.stdin.end();
  } catch (error) {
    // A process that exits without reading its input has already finished; only a closed pipe is ignored.
    if (!isErrno(error, "EPIPE")) throw error;
  }
  return { stdout: child.stdout, stderr: child.stderr, exited: child.exited, terminate: () => signal("SIGTERM"), kill: () => signal("SIGKILL") };
}

/**
 * Sets up an agent run's confinement and network and builds its launch. Every harness goes through this one path;
 * what differs between them is in the job. Nothing is left running when it throws.
 */
export async function prepareAgentLaunch(job: AgentJob): Promise<LocalLaunch & { network: RunNetwork | null }> {
  const { filesystem, container } = job;
  if (!job.network) {
    if (container) throw new Error("a containerized agent run needs a network policy");
    const command = job.privateTmpOnly ? filesystem.command : agentLaunchCommand(filesystem);
    const { argv, environment } = await job.launch({ command, commandEnvironment: {} });
    if (job.privateTmpOnly) return { ...privateTmpCommand({ argv, env: environment }), network: null };
    const launch = agentFilesystemCommand({ ...filesystem, env: environment }, argv);
    verifyAgentWrapper(launch, argv[0]);
    return { argv: launch.argv, env: launch.env, network: null };
  }
  const started = await startRunNetwork({ directory: job.directory, policy: job.network, container, filesystem });
  let launchFiles: readonly string[] = [];
  const network: RunNetwork = {
    ...started,
    close: async () => {
      try {
        await started.close();
      } finally {
        await Promise.all(launchFiles.map((file) => rm(file, { force: true })));
      }
    },
  };
  try {
    const command = container ? containerHarnessCommand(filesystem) : agentLaunchCommand(filesystem);
    const { argv, environment, files = [] } = await job.launch({ command, commandEnvironment: network.commandEnvironment, relay: network.relay });
    launchFiles = files;
    // The launch files are bound read-only over the writable artifacts mount, so the agent cannot rewrite them.
    const mounted = withBridgeSockets(files.length > 0 ? { ...filesystem, readable: [...(filesystem.readable ?? []), ...files] } : filesystem, job.network);
    const launch = network.wrap(environment, () => argv, mounted);
    // A container launch has no Bubblewrap to verify; its engine reports a container that cannot start.
    if (!container) verifyAgentWrapper(launch, argv[0]);
    return { argv: launch.argv, env: launch.env, network };
  } catch (error) {
    await network.close().catch(() => undefined);
    throw error;
  }
}

async function prepareAgent(job: AgentJob): Promise<PreparedExecution> {
  const { network, ...launch } = await prepareAgentLaunch(job);
  const close = async () => { await network?.close(); };
  return {
    container: network?.container,
    ...(network?.execute ? { execute: network.execute } : {}),
    close,
    start(input) {
      const started = spawnContainerClient(job.container, () => startProcess(launch, job.filesystem.workspace, input, job.stopDescendants === true));
      // Release the run's network whenever the process ends, even if the caller fails meanwhile; it reports a failed release where it closes the job.
      void started.exited.finally(close).catch(() => undefined);
      return started;
    },
  };
}

async function prepareScript(job: ScriptJob): Promise<PreparedExecution> {
  if (job.confinement === "host") {
    return {
      start: (input) => startProcess({ argv: [...job.command], env: job.environment }, job.workingDirectory, input, true),
      close: async () => undefined,
    };
  }
  const launch = await startScriptConfinement(job);
  return {
    container: launch.container,
    start: (input) => startProcess({ argv: launch.argv, env: resolvePathEnvironment(launch.env) }, job.folder, input, true),
    close: launch.close,
  };
}

/** Runs every job on the service's own host. */
export const localBackend: ExecutionBackend = { agent: prepareAgent, script: prepareScript };
