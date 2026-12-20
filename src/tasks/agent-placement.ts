// Where an agent run starts: on this host, in a container here, or on a worker.

import { createHash } from "node:crypto";

import { resolveMcpServers } from "../config/mcp-servers";
import { remoteAgentObstacles, resolvePlacement, resolveResources, resolveRunAccess, resolveStepImage } from "../config/run-access";
import { NoWorkerError } from "../execution/types";
import type { HarnessProfile } from "../harness/types";
import { containerStateLocations, ContainerSetupError, programPath, type AgentContainer } from "../isolation/agent-container";
import { INTERNAL } from "../self";
import type { TaskDeps } from "./deps";

/** The job of one step of an item: every attempt has the same, so a worker never runs two of them at once. */
export const remoteJobId = (repositoryId: string, itemId: string, stageId: string, stepId: string): string =>
  createHash("sha256").update([repositoryId, itemId, stageId, stepId].join("\0")).digest("hex").slice(0, 32);

export interface AgentPlace {
  stageId: string;
  stepId: string;
  agentId: string;
  branch: string;
  /** The type of the agent's runner and how its harness is run. */
  harness: { type: string; profile: HarnessProfile };
}

/**
 * The container the run's harness starts in, or undefined when no level sets an image for it. Throws when the runtime
 * is not configured or the run cannot be where it is placed, and a `NoWorkerError` when it has to wait for a worker.
 */
export function agentContainer(deps: Pick<TaskDeps, "config" | "repository" | "issueId" | "signal" | "execution">, place: AgentPlace): AgentContainer | undefined {
  const { config, repository, issueId, signal, execution } = deps;
  const at = { repositoryId: repository.id, stageId: place.stageId };
  const image = resolveStepImage(config, at, undefined);
  const { where, labels } = resolvePlacement(config, at, undefined);
  const base = () => ({
    image: image!, graceMs: config.settings.interruptGraceMs ?? 10_000, signal,
    stateLocations: containerStateLocations({ ...config, root: config.root }), resources: resolveResources(config, at, undefined),
  });
  const here = (): AgentContainer | undefined => {
    if (!image) return undefined;
    const runtime = config.settings.containerRuntime;
    if (!runtime) throw new ContainerSetupError("settings.image is set but settings.containerRuntime is not: set settings.containerRuntime (engine docker or podman) in the root settings");
    return { ...base(), engine: runtime.engine, ociRuntime: runtime.ociRuntime };
  };
  if (where === "local") return here();
  const servers = resolveMcpServers(config, { ...at, agentId: place.agentId });
  const obstacles = remoteAgentObstacles(config, { ...at, agentId: place.agentId }, place.harness.profile, servers);
  if (obstacles.length > 0) {
    if (where === "prefer-remote") return here();
    throw new ContainerSetupError(`the agent ${place.agentId} cannot run on a worker: ${obstacles.join("; ")}`);
  }
  const remote: AgentContainer = {
    ...base(), engine: "podman",
    remote: {
      job: remoteJobId(repository.id, issueId, place.stageId, place.stepId), repositoryId: repository.id, itemId: issueId, stageId: place.stageId, stepId: place.stepId,
      labels, branch: place.branch, baseBranch: repository.baseBranch, harness: place.harness.type,
      emptyFolders: config.agents[place.agentId]?.workspaceAccess === "workspace-write" ? resolveRunAccess(config, { ...at, agentId: place.agentId }).writableRoots : [],
      programs: Object.fromEntries(Object.entries(servers).map(([name, { command }]) => [name, command])),
    },
  };
  try {
    execution?.assertWorker?.(remote);
    return remote;
  } catch (error) {
    // A worker that still holds an earlier attempt keeps the step: it must not run twice at once.
    if (error instanceof NoWorkerError && !error.earlierAttempt && where === "prefer-remote") return here();
    throw error;
  }
}

/** The servers of a run on a worker, started by the programs the worker puts in its container. */
export const workerMcpServers = <T extends { command: string }>(servers: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, { ...server, command: programPath(name) }]));

/** Conveyor's own MCP server as such a run starts it. */
export const workerMcpCommand = (local: { command: string; args: string[] }): { command: string; args: string[] } =>
  ({ command: programPath("conveyor"), args: local.args.slice(local.args.indexOf(INTERNAL.mcp)) });
