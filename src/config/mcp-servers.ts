import { existsSync } from "node:fs";

import { resolveFilesystemPath } from "../core/paths";
import { resolveRunAccess } from "./run-access";
import { isHarnessRunner, isNativeStage, type ConveyorConfigData, type PipelineStageConfig, type McpServerFields, type McpServers } from "./schema";

type Data = ConveyorConfigData;
/** What the resolver reads of a configuration: every level may be absent, an agent needs only its runner and servers. */
export interface McpLevels {
  settings?: { mcpServers?: McpServers | undefined } | undefined;
  repositories?: Record<string, { pipeline?: string | undefined; settings?: { mcpServers?: McpServers | undefined } | undefined }> | undefined;
  pipelines?: Record<string, { stages?: Data["pipelines"][string]["stages"] | undefined }> | undefined;
  runners?: Data["runners"] | undefined;
  agents?: Record<string, { runner?: string | undefined; workspaceAccess?: string | undefined; mcpServers?: McpServers | undefined }> | undefined;
}

/** The MCP server a run starts, as the harness gets it once `{workspace}` is replaced. */
export interface ResolvedMcpServer {
  command: string;
  args: string[];
  env: Record<string, string>;
  startupTimeoutSec?: number;
  enabledTools?: string[];
  /** Patterns for files the server writes in the worktree; absent when none. */
  gitExclude?: string[];
  /** Directories the run's sandbox shows read-only because this server needs them; absent when none. */
  toolchainPaths?: string[];
}

/** One level's `mcpServers` and where it is written in the configuration. */
export interface McpLayer {
  servers: McpServers;
  path: string[];
}

type At = { repositoryId?: string | undefined; stageId?: string | undefined; agentId: string };

/** The levels of a run, most general first: root, repository, stage, harness, agent. */
function mcpLayers(config: McpLevels, at: At): McpLayer[] {
  const layers: McpLayer[] = [{ servers: config.settings?.mcpServers ?? {}, path: ["settings", "mcpServers"] }];
  const repository = at.repositoryId === undefined ? undefined : config.repositories?.[at.repositoryId];
  if (repository) {
    layers.push({ servers: repository.settings?.mcpServers ?? {}, path: ["repositories", at.repositoryId!, "settings", "mcpServers"] });
    const pipelineId = repository.pipeline ?? "";
    const stages = config.pipelines?.[pipelineId]?.stages ?? [];
    const index = at.stageId === undefined ? -1 : stages.findIndex((candidate) => candidate.id === at.stageId);
    const stage = stages[index];
    if (stage && isNativeStage(stage)) layers.push({ servers: stage.settings?.mcpServers ?? {}, path: ["pipelines", pipelineId, "stages", String(index), "settings", "mcpServers"] });
  }
  const agent = config.agents?.[at.agentId];
  const runnerId = agent?.runner;
  const runner = runnerId === undefined ? undefined : config.runners?.[runnerId];
  if (runner && isHarnessRunner(runner)) layers.push({ servers: runner.mcpServers ?? {}, path: ["runners", runnerId!, "settings", "mcpServers"] });
  if (agent) layers.push({ servers: agent.mcpServers ?? {}, path: ["agents", at.agentId, "settings", "mcpServers"] });
  return layers;
}

/**
 * Applies the levels in order: the last level naming a server wins, field by field, and `false`
 * removes the server with everything the levels above set. A level that sets fields of a server no
 * level above defines leaves it without a `command`: it is not started, and it is reported.
 */
function mergeMcpLayers(
  layers: readonly McpLayer[],
  readOnly = false,
): { servers: Record<string, ResolvedMcpServer>; orphans: Array<{ server: string; path: string[] }>; withheld: string[] } {
  const merged = new Map<string, { fields: McpServerFields; from: string[] }>();
  for (const layer of layers) {
    for (const [name, entry] of Object.entries(layer.servers)) {
      if (entry === false) {
        merged.delete(name);
        continue;
      }
      const above = merged.get(name);
      merged.set(name, { fields: { ...above?.fields, ...entry }, from: above?.from ?? layer.path });
    }
  }
  const servers: Record<string, ResolvedMcpServer> = {};
  const orphans: Array<{ server: string; path: string[] }> = [];
  const withheld: string[] = [];
  for (const [name, { fields, from }] of merged) {
    if (fields.command === undefined) {
      orphans.push({ server: name, path: [...from, name] });
      continue;
    }
    const { command, args, env, startupTimeoutSec, gitExclude, toolchainPaths } = fields;
    // A server runs with the agent's grant: a read-only agent gets only the read-only list, and no server without one.
    if (readOnly && fields.readOnlyTools === undefined) {
      withheld.push(name);
      continue;
    }
    const enabledTools = readOnly ? fields.readOnlyTools : fields.enabledTools;
    servers[name] = {
      command,
      args: args ?? [],
      env: env ?? {},
      ...(startupTimeoutSec !== undefined ? { startupTimeoutSec } : {}),
      ...(enabledTools ? { enabledTools } : {}),
      ...(gitExclude && gitExclude.length > 0 ? { gitExclude } : {}),
      ...(toolchainPaths && toolchainPaths.length > 0 ? { toolchainPaths } : {}),
    };
  }
  return { servers, orphans, withheld };
}

/** The MCP servers a run of the agent starts, by name: its root, repository, stage, harness and agent levels resolved. */
export function resolveMcpServers(config: McpLevels, at: At): Record<string, ResolvedMcpServer> {
  return mergeMcpLayers(mcpLayers(config, at), config.agents?.[at.agentId]?.workspaceAccess === "read-only").servers;
}

/** Every level that can write servers, wherever it is written: root, repositories, native stages of each pipeline, harness entries and agents. */
export function mcpServerLevels(config: ConveyorConfigData): McpLayer[] {
  const layers: McpLayer[] = [{ servers: config.settings.mcpServers ?? {}, path: ["settings", "mcpServers"] }];
  for (const [id, repository] of Object.entries(config.repositories ?? {})) {
    layers.push({ servers: repository.settings?.mcpServers ?? {}, path: ["repositories", id, "settings", "mcpServers"] });
  }
  for (const [id, pipeline] of Object.entries(config.pipelines ?? {})) {
    pipeline.stages.forEach((stage, index) => {
      if (isNativeStage(stage)) layers.push({ servers: stage.settings?.mcpServers ?? {}, path: ["pipelines", id, "stages", String(index), "settings", "mcpServers"] });
    });
  }
  for (const [id, runner] of Object.entries(config.runners ?? {})) {
    if (isHarnessRunner(runner)) layers.push({ servers: runner.mcpServers ?? {}, path: ["runners", id, "settings", "mcpServers"] });
  }
  for (const [id, agent] of Object.entries(config.agents ?? {})) layers.push({ servers: agent.mcpServers ?? {}, path: ["agents", id, "settings", "mcpServers"] });
  return layers;
}

/**
 * The servers a level leaves without a `command` in a run that can exist: each agent in the stages
 * of each repository that runs it, plus the root alone (and any agent no stage runs, below the root),
 * once per level and server.
 */
export function mcpServerErrors(config: ConveyorConfigData): Array<{ path: string[]; message: string }> {
  const found = new Map<string, { path: string[]; message: string }>();
  const report = (levels: At) => {
    for (const { server, path } of mergeMcpLayers(mcpLayers(config, levels)).orphans) {
      found.set(path.join("."), { path, message: `: server ${server} has no command: no level above defines it, so this level must set its command` });
    }
  };
  const root = mcpLayers(config, { agentId: "" })[0]!;
  for (const { server, path } of mergeMcpLayers([root]).orphans) found.set(path.join("."), { path, message: `: server ${server} has no command: set its command` });
  const run = new Set<string>();
  for (const [repositoryId, repository] of Object.entries(config.repositories ?? {})) {
    for (const stage of config.pipelines?.[repository.pipeline ?? ""]?.stages ?? []) {
      for (const agentId of stageAgents(config, repository, stage)) {
        if (!config.agents?.[agentId]) continue;
        run.add(agentId);
        report({ repositoryId, stageId: stage.id, agentId });
      }
    }
  }
  for (const agentId of Object.keys(config.agents ?? {})) if (!run.has(agentId)) report({ agentId });
  return [...found.values()];
}

/**
 * The read-only agents that run in some stage of a repository and the servers each is withheld (it has
 * no `readOnlyTools`), once per agent and server.
 */
export function mcpServersWithheld(config: ConveyorConfigData): Array<{ agent: string; server: string }> {
  const found = new Map<string, { agent: string; server: string }>();
  for (const [repositoryId, repository] of Object.entries(config.repositories ?? {})) {
    for (const stage of config.pipelines?.[repository.pipeline ?? ""]?.stages ?? []) {
      for (const agentId of stageAgents(config, repository, stage)) {
        if (config.agents?.[agentId]?.workspaceAccess !== "read-only") continue;
        for (const server of mergeMcpLayers(mcpLayers(config, { repositoryId, stageId: stage.id, agentId }), true).withheld) {
          found.set(`${agentId}\0${server}`, { agent: agentId, server });
        }
      }
    }
  }
  return [...found.values()];
}

/**
 * The agents one stage of a repository runs: `agent.run` agents (with the repository's task overrides,
 * which replace an entry's `with`), a legacy stage's agent and its check verifiers. A skipped stage runs none.
 */
export function stageAgents(config: ConveyorConfigData, repository: ConveyorConfigData["repositories"][string], stage: PipelineStageConfig): Set<string> {
  const agents = new Set<string>();
  const overrides = repository.overrides?.stages[stage.id];
  if (overrides?.skip) return agents;
  if (isNativeStage(stage)) {
    for (const [entries, group] of [[stage.actions, overrides?.actions], [stage.exitGate, overrides?.exitGate]] as const) {
      for (const entry of entries) {
        if (entry.task !== "agent.run") continue;
        // An entry is overridden by its instance id, which is its task when it names none (as the plan compiler does).
        const settings = group?.[entry.id ?? entry.task]?.with ?? entry.with;
        if (typeof settings?.agent === "string") agents.add(settings.agent);
        if (Array.isArray(settings?.agents)) {
          for (const agentName of settings.agents) if (typeof agentName === "string") agents.add(agentName);
        }
      }
    }
    return agents;
  }
  if (stage.run.type === "agent") agents.add(stage.run.agent);
  for (const check of [stage.enterCheck, stage.exitCheck]) {
    const verifier = check ? config.checks[check]?.verifier : undefined;
    if (verifier) agents.add(verifier);
  }
  return agents;
}

function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

/** The file a server's command starts, when it resolves: an absolute path that exists, or a bare name found on PATH. */
function commandFile(command: string): string | undefined {
  if (command.startsWith("/")) return existsSync(command) ? resolveFilesystemPath(command) : undefined;
  if (command.includes("/")) return undefined;
  const found = Bun.which(command);
  return found ? resolveFilesystemPath(found) : undefined;
}

/**
 * One warning per repository, stage and server whose command resolves to a file the agent's sandbox
 * does not show: outside /usr, the repository's `agentToolchainPaths` and the server's own `toolchainPaths`.
 */
export function unreadableMcpServerWarnings(config: ConveyorConfigData): string[] {
  const warnings = new Set<string>();
  for (const [repositoryId, repository] of Object.entries(config.repositories ?? {})) {
    for (const stage of config.pipelines?.[repository.pipeline ?? ""]?.stages ?? []) {
      for (const agentId of stageAgents(config, repository, stage)) {
        if (!config.agents?.[agentId]) continue;
        for (const [name, server] of Object.entries(resolveMcpServers(config, { repositoryId, stageId: stage.id, agentId }))) {
          const file = commandFile(server.command);
          if (file === undefined || within(file, "/usr")) continue;
          const shared = resolveRunAccess(config, { repositoryId, stageId: stage.id, agentId }).toolchainPaths.map((value) => resolveFilesystemPath(value));
          const readable = [...shared, ...(server.toolchainPaths ?? []).map((value) => resolveFilesystemPath(value))];
          if (readable.some((directory) => within(file, directory))) continue;
          warnings.add(`repository ${repositoryId}, stage ${stage.id}: MCP server ${name} command ${server.command} is not readable in the sandbox: add its directory to the server's toolchainPaths or the repository's agentToolchainPaths`);
        }
      }
    }
  }
  return [...warnings];
}
