import { CryptoHasher } from "bun";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parse, YAMLParseError } from "yaml";
import type { ZodIssue } from "zod";

import { createTaskRegistry } from "../tasks/catalogue";
import type { TaskRegistry } from "../tasks/contract";
import { compileRepositories, PlanError, type CompiledPipeline } from "../tasks/plan";
import { resolveFilesystemPath, resolvePathEnvironment } from "../core/paths";

import { builtinResolver } from "./builtin";
import { composeConfig, originOf, type ConfigOrigin } from "./compose";
import { ConfigError, safeYamlDiagnostic } from "./errors";
import { materialiseImport, parseImportSpec, type ImportSpec, type ResolvedImport } from "./import";
import { protectedServiceLocations, resolveToolchainPaths } from "../isolation/toolchain-paths";
import { normalizeRoleDocuments } from "./roles";
import { configSchema, fieldIssues, harnessLevelSettingsSchema, isHarnessRunner, isNativeStage, JSON_PROCESS_RUNNER, type ConveyorConfigData, type McpServers, type ProviderEntry } from "./schema";
import { mcpServerErrors, mcpServerLevels, mcpServersWithheld, stageAgents, unreadableMcpServerWarnings } from "./mcp-servers";
import type { HarnessProfile } from "../harness/types";
import type { HarnessPlugin, Plugin } from "../core/plugins";

const NAMED_SECTIONS = [
  "sources",
  "codeHosts",
  "runners",
  "agents",
  "checks",
  "ci",
  "pipelines",
  "repositories",
] as const;
const SINGLETON_SECTIONS = ["settings", "web", "labels", "stages"] as const;

type ConfigurationDocument = Record<string, unknown>;

/** The v0.1 default listen address, kept for a deprecated configuration directory. */
export const LEGACY_LISTEN = "127.0.0.1:4300";

/** How the configuration was given: a single entrypoint file, or a deprecated directory of files. */
export type ConfigMode = "entrypoint" | "directory";

export interface ConveyorConfig extends ConveyorConfigData {
  hash: string;
  root: string;
  /** Compiled plans of the native-only repositories (empty when compilation is skipped). */
  plans: CompiledPipeline[];
  /** The pinned reference-configuration import, when the local files declare one. */
  import?: Pick<ResolvedImport, "repository" | "ref" | "path" | "sha">;
  mode?: ConfigMode;
  /** Values that came from `!secret`; never display or export them. */
  secrets?: string[];
  /** Deprecations and other non-fatal findings, for the operator. */
  warnings?: string[];
}

export interface LoadConfigOptions {
  /**
   * The Conveyor home. With it, an entrypoint's unset settings paths default to the home layout
   * (`state/conveyor.sqlite`, `logs`, `worktrees`, `artifacts`) and `builtin:` includes are
   * materialised under `state/builtin`.
   */
  home?: string;
  /** Leave secretPlaceholder(key) where each `!secret` was (readConfiguration only, for migration). */
  secretPlaceholders?: boolean;
  /**
   * The plugins whose schemas validate and complete the item source, code host, CI provider and
   * harness runner entries, and whose harness profiles decide which agents a harness can run.
   * Without them an entry is checked only for its `type` and no harness rule applies: only tools
   * that read paths load without them.
   */
  plugins?: readonly Plugin[];
}

const PLUGIN_SECTIONS = [["items", "sources"], ["code", "codeHosts"], ["ci", "ci"], ["harness", "runners"]] as const;

/** Validates each provider and harness entry with the schema of the plugin its `type` names, and applies its defaults. */
function completeProviders(data: ConveyorConfigData, plugins: readonly Plugin[]): LocatedError[] {
  const errors: LocatedError[] = [];
  for (const [role, key] of PLUGIN_SECTIONS) {
    const entries: Record<string, ProviderEntry> = data[key];
    for (const [name, entry] of Object.entries(entries)) {
      // The JSON process is the core's own runner, validated by the core schema.
      if (role === "harness" && entry.type === JSON_PROCESS_RUNNER) continue;
      const plugin = plugins.find((candidate) => candidate.role === role && candidate.type === entry.type);
      if (!plugin || plugin.role === "presentation") {
        const known = plugins.filter((candidate) => candidate.role === role).map((candidate) => candidate.type);
        if (role === "harness") known.push(JSON_PROCESS_RUNNER);
        errors.push({ path: [key, name, "type"], message: `: no ${role} plugin provides type "${entry.type}" (known: ${known.join(", ") || "none"})` });
        continue;
      }
      // A harness entry's `settings` are the core's: its environment, and its plugin's agent settings.
      const { settings, ...rest } = role === "harness" ? entry : { ...entry, settings: undefined };
      const parsed = plugin.configSchema.safeParse(role === "harness" ? rest : entry);
      if (!parsed.success) {
        errors.push(...parsed.error.issues.map((issue) => ({ path: [key, name, ...issue.path.map(String)], message: `: ${issue.message}` })));
        continue;
      }
      if (role !== "harness") {
        entries[name] = parsed.data as ProviderEntry;
        continue;
      }
      const levelSettings = harnessLevelSettingsSchema.safeParse(settings ?? {});
      if (!levelSettings.success) {
        errors.push(...fieldIssues(levelSettings.error.issues).map((issue) => ({ path: [key, name, "settings", ...issue.path.map(String)], message: `: ${issue.message}` })));
        continue;
      }
      const { environment, mcpServers, writableRoots, toolchainPaths, httpsHosts, ...harnessKeys } = levelSettings.data;
      for (const server of Object.values(mcpServers ?? {})) if (server && server.env) server.env = resolvePathEnvironment(server.env);
      entries[name] = {
        ...(parsed.data as ProviderEntry),
        ...(mcpServers && Object.keys(mcpServers).length > 0 ? { mcpServers } : {}),
        ...(environment && Object.keys(environment).length > 0 ? { environment } : {}),
        ...(writableRoots ? { writableRoots } : {}),
        ...(toolchainPaths ? { toolchainPaths } : {}),
        ...(httpsHosts ? { httpsHosts } : {}),
        ...(Object.keys(harnessKeys).length > 0 ? { settings: harnessKeys } : {}),
      };
    }
  }
  return errors;
}

/** Where each agent wrote its harness's keys: `settings`, or a deprecated name. */
function harnessSettingsFields(document: ConfigurationDocument): Map<string, string> {
  const fields = new Map<string, string>();
  const agents = document.agents;
  if (!isObject(agents)) return fields;
  for (const [name, agent] of Object.entries(agents)) {
    if (!isObject(agent)) continue;
    fields.set(name, "codexConfig" in agent ? "codexConfig" : "harnessSettings" in agent ? "harnessSettings" : "settings");
  }
  return fields;
}

/**
 * Validates each harness entry's and agent's harness keys of `settings` with the settings schema of
 * the harness plugin, and gives each agent its harness's keys with its own on top. A harness that
 * declares no schema takes no keys besides `environment`.
 */
function completeHarnessSettings(data: ConveyorConfigData, plugins: readonly Plugin[], fields: ReadonlyMap<string, string>): LocatedError[] {
  const errors: LocatedError[] = [];
  const harnessOf = (type: string) => plugins.find((candidate): candidate is HarnessPlugin => candidate.role === "harness" && candidate.type === type);
  for (const [name, runner] of Object.entries(data.runners)) {
    if (!isHarnessRunner(runner) || Object.keys(runner.settings ?? {}).length === 0) continue;
    const plugin = harnessOf(runner.type);
    if (!plugin) continue;
    if (!plugin.agentSettingsSchema) {
      errors.push({ path: ["runners", name, "settings"], message: `: ${plugin.profile.name} does not take settings besides environment` });
      continue;
    }
    const parsed = plugin.agentSettingsSchema.safeParse(runner.settings);
    if (!parsed.success) {
      errors.push(...parsed.error.issues.map((issue) => ({ path: ["runners", name, "settings", ...issue.path.map(String)], message: `: ${issue.message}` })));
    }
  }
  for (const [name, agent] of Object.entries(data.agents)) {
    const runner = data.runners[agent.runner];
    // An unknown runner is reported with the other references; the JSON process takes no harness settings.
    if (!runner || !isHarnessRunner(runner)) continue;
    const plugin = harnessOf(runner.type);
    if (!plugin) continue;
    const merged = { ...runner.settings, ...agent.harnessSettings };
    if (Object.keys(agent.harnessSettings).length === 0) {
      agent.harnessSettings = merged;
      continue;
    }
    const field = fields.get(name) ?? "settings";
    if (!plugin.agentSettingsSchema) {
      errors.push({ path: ["agents", name], message: ` runs on ${plugin.profile.name}, which does not take ${field === "settings" ? "settings besides environment" : field}` });
      continue;
    }
    const own = plugin.agentSettingsSchema.safeParse(agent.harnessSettings);
    if (!own.success) {
      errors.push(...own.error.issues.map((issue) => ({ path: ["agents", name, field, ...issue.path.map(String)], message: `: ${issue.message}` })));
      continue;
    }
    agent.harnessSettings = { ...runner.settings, ...own.data };
  }
  return errors;
}

/**
 * A variable a harness sets for its own runs (its private login directory) may not be set by the
 * configuration at any level, for any harness that is configured.
 */
function harnessVariableErrors(data: ConveyorConfigData, plugins: readonly Plugin[]): LocatedError[] {
  const owners = new Map<string, string>();
  for (const runner of Object.values(data.runners)) {
    const plugin = plugins.find((candidate): candidate is HarnessPlugin => candidate.role === "harness" && candidate.type === runner.type);
    for (const variable of plugin?.profile.runVariables ?? []) owners.set(variable, plugin!.profile.name);
  }
  if (owners.size === 0) return [];
  const errors: LocatedError[] = [];
  const check = (environment: Readonly<Record<string, unknown>> | undefined, at: string[]) => {
    for (const variable of Object.keys(environment ?? {})) {
      const owner = owners.get(variable);
      if (owner) errors.push({ path: [...at, variable], message: `: ${variable} is set by ${owner} for its runs (use the harness's configDir to choose its directory)` });
    }
  };
  check(data.settings.environment, ["settings", "environment"]);
  for (const [name, repository] of Object.entries(data.repositories)) check(repository.settings.environment, ["repositories", name, "settings", "environment"]);
  for (const [id, pipeline] of Object.entries(data.pipelines)) {
    pipeline.stages.forEach((stage, index) => {
      if (isNativeStage(stage)) check(stage.settings.environment, ["pipelines", id, "stages", String(index), "settings", "environment"]);
    });
  }
  for (const [name, runner] of Object.entries(data.runners)) {
    if (isHarnessRunner(runner)) check(runner.environment, ["runners", name, "settings", "environment"]);
  }
  for (const [name, agent] of Object.entries(data.agents)) check(agent.environment, ["agents", name, "settings", "environment"]);
  return errors;
}

export { ConfigError };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolvePath(value: unknown, baseDirectory: string): unknown {
  if (typeof value !== "string" || value.length === 0) {
    return value;
  }
  const expanded = value === "~" || value.startsWith("~/")
    ? path.join(homedir(), value.slice(1))
    : path.isAbsolute(value) ? value : path.resolve(baseDirectory, value);
  return resolveFilesystemPath(expanded);
}

/** An environment's absolute path values resolved through symbolic links; empty values stay the service's. */
function resolveEnvironmentPaths(environment: Record<string, string | null>): Record<string, string | null> {
  const written = Object.fromEntries(Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== null));
  return { ...environment, ...resolvePathEnvironment(written) };
}

/** The absolute path values of the servers' variables resolved through symbolic links. */
function resolveMcpServerPaths(servers: McpServers | undefined): void {
  for (const server of Object.values(servers ?? {})) if (server && server.env) server.env = resolvePathEnvironment(server.env);
}

/** Applies the run-facing path contract after defaults and home expansion have been parsed. */
function normalizeRunPaths(config: ConveyorConfigData): ConveyorConfigData {
  for (const name of ["database", "logs", "workspaces", "artifacts"] as const) {
    config.settings[name] = resolveFilesystemPath(config.settings[name]);
  }
  if (config.web.steering?.workspace) {
    config.web.steering.workspace = resolveFilesystemPath(config.web.steering.workspace);
  }
  config.settings.environment = resolveEnvironmentPaths(config.settings.environment);
  for (const repository of Object.values(config.repositories)) repository.settings.environment = resolveEnvironmentPaths(repository.settings.environment);
  for (const pipeline of Object.values(config.pipelines)) {
    for (const stage of pipeline.stages) if (isNativeStage(stage)) stage.settings.environment = resolveEnvironmentPaths(stage.settings.environment);
  }
  for (const agent of Object.values(config.agents)) {
    agent.environment = resolveEnvironmentPaths(agent.environment);
    agent.instructions = resolveFilesystemPath(agent.instructions);
    agent.writableRoots = agent.writableRoots.map(resolveFilesystemPath);
  }
  const resolveRoots = (level: { writableRoots?: string[] | undefined }) => {
    if (level.writableRoots) level.writableRoots = level.writableRoots.map(resolveFilesystemPath);
  };
  resolveRoots(config.settings);
  for (const repository of Object.values(config.repositories)) resolveRoots(repository.settings);
  for (const pipeline of Object.values(config.pipelines)) for (const stage of pipeline.stages) if (isNativeStage(stage)) resolveRoots(stage.settings);
  for (const runner of Object.values(config.runners)) if (isHarnessRunner(runner)) resolveRoots(runner);
  resolveMcpServerPaths(config.settings.mcpServers);
  for (const repository of Object.values(config.repositories)) resolveMcpServerPaths(repository.settings.mcpServers);
  for (const pipeline of Object.values(config.pipelines)) {
    for (const stage of pipeline.stages) if (isNativeStage(stage)) resolveMcpServerPaths(stage.settings.mcpServers);
  }
  for (const agent of Object.values(config.agents)) resolveMcpServerPaths(agent.mcpServers);
  for (const check of Object.values(config.checks)) {
    if (check.script) check.script = resolveFilesystemPath(check.script);
  }
  for (const repository of Object.values(config.repositories)) repository.folder = resolveFilesystemPath(repository.folder);
  return config;
}

/** The directory relative paths resolve against, for a value at the given key path. */
type BaseDirectory = (segments: readonly string[]) => string;

function resolveScriptWith(holder: unknown, base: string): void {
  if (isObject(holder) && isObject(holder.with) && "script" in holder.with) {
    holder.with.script = resolvePath(holder.with.script, base);
  }
  // Declared auxiliary files resolve exactly like the script, against the same document directory.
  if (isObject(holder) && isObject(holder.with) && Array.isArray(holder.with.readableFiles)) {
    holder.with.readableFiles = holder.with.readableFiles.map((entry: unknown) => resolvePath(entry, base));
  }
}

function normalizeDocumentPaths(
  input: ConfigurationDocument,
  baseOf: BaseDirectory,
): ConfigurationDocument {
  const document = structuredClone(input);

  if (isObject(document.settings)) {
    for (const key of ["database", "logs", "workspaces", "artifacts"] as const) {
      if (key in document.settings) {
        document.settings[key] = resolvePath(document.settings[key], baseOf(["settings", key]));
      }
    }
  }

  if (isObject(document.web) && isObject(document.web.steering)) {
    if ("workspace" in document.web.steering) {
      document.web.steering.workspace = resolvePath(
        document.web.steering.workspace,
        baseOf(["web", "steering", "workspace"]),
      );
    }
  }

  if (isObject(document.agents)) {
    for (const [name, agent] of Object.entries(document.agents)) {
      if (isObject(agent) && "instructions" in agent) {
        agent.instructions = resolvePath(agent.instructions, baseOf(["agents", name, "instructions"]));
      }
    }
  }

  if (isObject(document.checks)) {
    for (const [name, check] of Object.entries(document.checks)) {
      if (isObject(check) && "script" in check) {
        check.script = resolvePath(check.script, baseOf(["checks", name, "script"]));
      }
    }
  }

  const stageLists: Array<{ stages: unknown[]; path: string[] }> = [];
  if (Array.isArray(document.stages)) stageLists.push({ stages: document.stages, path: ["stages"] });
  if (isObject(document.pipelines)) {
    for (const [name, pipeline] of Object.entries(document.pipelines)) {
      if (isObject(pipeline) && Array.isArray(pipeline.stages)) stageLists.push({ stages: pipeline.stages, path: ["pipelines", name, "stages"] });
    }
  }
  for (const stageList of stageLists) {
    for (const [index, stage] of stageList.stages.entries()) {
      if (!isObject(stage)) continue;
      const stagePath = [...stageList.path, String(index)];
      if (isObject(stage.run) && "script" in stage.run) {
        stage.run.script = resolvePath(stage.run.script, baseOf([...stagePath, "run", "script"]));
      }
      for (const group of ["actions", "exit-gate"] as const) {
        const list = stage[group];
        if (!Array.isArray(list)) continue;
        for (const [position, entry] of list.entries()) {
          if (isObject(entry) && entry.task === "script.run") {
            resolveScriptWith(entry, baseOf([...stagePath, group, String(position), "with", "script"]));
          }
        }
      }
    }
  }

  if (isObject(document.repositories)) {
    for (const [name, repository] of Object.entries(document.repositories)) {
      if (isObject(repository) && "folder" in repository) {
        repository.folder = resolvePath(repository.folder, baseOf(["repositories", name, "folder"]));
      }
      if (isObject(repository) && isObject(repository.overrides) && isObject(repository.overrides.stages)) {
        for (const [stageId, stage] of Object.entries(repository.overrides.stages)) {
          if (!isObject(stage)) continue;
          for (const group of ["actions", "exit-gate"] as const) {
            const overrides = stage[group];
            if (!isObject(overrides)) continue;
            for (const [taskId, override] of Object.entries(overrides)) {
              resolveScriptWith(override, baseOf(["repositories", name, "overrides", "stages", stageId, group, taskId, "with", "script"]));
            }
          }
        }
      }
    }
  }

  return document;
}

async function configurationFiles(target: string): Promise<string[]> {
  const entries = await readdir(target, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
}

function mergeDocument(
  merged: ConfigurationDocument,
  document: ConfigurationDocument,
  origins: Map<string, string>,
  filename: string,
): void {
  for (const [key, value] of Object.entries(document)) {
    if ((NAMED_SECTIONS as readonly string[]).includes(key)) {
      if (!isObject(value)) {
        merged[key] = value;
        continue;
      }
      const target = (merged[key] ??= {}) as Record<string, unknown>;
      if (!isObject(target)) continue;
      for (const [name, definition] of Object.entries(value)) {
        const originKey = `${key}.${name}`;
        const prior = origins.get(originKey);
        if (prior) {
          throw new ConfigError(
            `duplicate ${key} definition "${name}" in ${filename}; first defined in ${prior}`,
          );
        }
        origins.set(originKey, filename);
        target[name] = definition;
      }
      continue;
    }

    if ((SINGLETON_SECTIONS as readonly string[]).includes(key)) {
      const prior = origins.get(key);
      if (prior) {
        throw new ConfigError(
          `duplicate ${key} section in ${filename}; first defined in ${prior}`,
        );
      }
      origins.set(key, filename);
    }
    merged[key] = value;
  }
}

/** A validation error at a key path of the merged (internal-name) configuration. */
interface LocatedError {
  path: readonly string[];
  message: string;
}

/** Formats errors; with a locator, each names the file that defined the value and its key path there. */
type Locate = (segments: readonly string[]) => { file: string; path: readonly string[] } | null;

function formatErrors(heading: string, errors: readonly LocatedError[], locate: Locate | null): string {
  return [
    heading,
    ...errors.map((error) => {
      const located = locate?.(error.path);
      if (!located) return `- ${error.path.map(String).join(".") || "configuration"}${error.message}`;
      const keys = located.path.length > 0 ? `: ${located.path.join(".")}` : "";
      return `- ${located.file}${keys}${error.message}`;
    }),
  ].join("\n");
}

function zodErrors(issues: readonly ZodIssue[], data?: unknown): LocatedError[] {
  return fieldIssues(issues).map((issue) => {
    const path = issue.path.map(String);
    return { path, message: `: ${issue.message}${stageNote(data, path)}` };
  });
}

/** Names the stage of a `pipelines.<id>.stages.<index>.settings` error, which the path gives by position only. */
function stageNote(data: unknown, path: readonly string[]): string {
  if (path[0] !== "pipelines" || path[2] !== "stages" || path[4] !== "settings") return "";
  const pipelines = isObject(data) && isObject(data.pipelines) ? data.pipelines : undefined;
  const pipeline = pipelines?.[path[1]!];
  const stages = isObject(pipeline) && Array.isArray(pipeline.stages) ? pipeline.stages : [];
  const stage = stages[Number(path[3])];
  return isObject(stage) && typeof stage.id === "string" ? ` (stage "${stage.id}")` : "";
}

/** Refuses toolchain paths that would expose the service's own state, before any agent starts. */
function toolchainPathErrors(config: ConveyorConfigData, root: string, home: string | undefined): LocatedError[] {
  const protectedLocations = protectedServiceLocations({ settings: config.settings, repositories: config.repositories, runners: config.runners, root, home });
  const errors: LocatedError[] = [];
  const check = (paths: readonly string[] | undefined, at: string[]) => {
    try {
      resolveToolchainPaths(paths ?? [], protectedLocations);
    } catch (error) {
      errors.push({ path: at, message: ` ${error instanceof Error ? error.message : String(error)}` });
    }
  };
  check(config.settings.toolchainPaths, ["settings", "toolchainPaths"]);
  for (const [id, repository] of Object.entries(config.repositories)) {
    check(repository.agentToolchainPaths?.paths, ["repositories", id, "agentToolchainPaths"]);
    check(repository.settings.toolchainPaths, ["repositories", id, "settings", "toolchainPaths"]);
  }
  for (const [id, pipeline] of Object.entries(config.pipelines)) {
    pipeline.stages.forEach((stage, index) => {
      if (isNativeStage(stage)) check(stage.settings.toolchainPaths, ["pipelines", id, "stages", String(index), "settings", "toolchainPaths"]);
    });
  }
  for (const [id, runner] of Object.entries(config.runners)) if (isHarnessRunner(runner)) check(runner.toolchainPaths, ["runners", id, "settings", "toolchainPaths"]);
  for (const [id, agent] of Object.entries(config.agents)) check(agent.toolchainPaths, ["agents", id, "settings", "toolchainPaths"]);
  for (const layer of mcpServerLevels(config)) {
    for (const [name, entry] of Object.entries(layer.servers)) {
      if (entry === false || !entry.toolchainPaths) continue;
      try {
        resolveToolchainPaths(entry.toolchainPaths, protectedLocations, `server ${name} toolchainPaths`);
      } catch (error) {
        errors.push({ path: [...layer.path, name, "toolchainPaths"], message: `: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
  }
  return errors;
}

/** The profile of each harness plugin, by runner type. */
function harnessProfiles(plugins: readonly Plugin[]): Map<string, HarnessProfile> {
  return new Map(plugins.flatMap((plugin) => (plugin.role === "harness" ? [[plugin.type, plugin.profile] as const] : [])));
}

/**
 * The agents a repository's stages run: `agent.run` agents (with the repository's task overrides,
 * which replace an entry's `with`), legacy stage agents and legacy check verifiers. Skipped stages run none.
 */
function repositoryAgents(config: ConveyorConfigData, repository: ConveyorConfigData["repositories"][string]): Set<string> {
  const agents = new Set<string>();
  for (const stage of config.pipelines[repository.pipeline]?.stages ?? []) {
    for (const agent of stageAgents(config, repository, stage)) agents.add(agent);
  }
  return agents;
}

function crossReferenceErrors(config: ConveyorConfigData, plugins: readonly Plugin[] | undefined): LocatedError[] {
  const errors: LocatedError[] = [];
  const error = (segments: readonly (string | number)[], message: string) =>
    errors.push({ path: segments.map(String), message: ` ${message}` });
  const rejectConfinedStageAgent = (
    segments: readonly (string | number)[],
    agentName: string,
  ) => {
    const agent = config.agents[agentName];
    if (agent?.workspaceAccess === "confined") {
      error(
        segments,
        `references confined agent "${agentName}", which cannot run pipeline stages`,
      );
    }
  };
  if (config.web.steering && !config.agents[config.web.steering.agent]) {
    error(["web", "steering", "agent"], `references unknown agent "${config.web.steering.agent}"`);
  }
  // Without the plugins no harness is known, so only the rules that need no profile apply.
  const profiles = plugins ? harnessProfiles(plugins) : null;
  const confining = [...profiles?.values() ?? []].filter((profile) => profile.confinedAccess).map((profile) => profile.name);
  const confiningRunner = confining.length > 0 ? `the ${confining.join(" or ")} runner` : "a harness that can confine it";
  for (const [name, agent] of Object.entries(config.agents)) {
    const runner = config.runners[agent.runner];
    const profile = runner ? profiles?.get(runner.type) : undefined;
    if (!runner) {
      error(["agents", name, "runner"], `references unknown runner "${agent.runner}"`);
    } else if (agent.workspaceAccess === "confined" && (profiles ? !profile?.confinedAccess : runner.type === JSON_PROCESS_RUNNER)) {
      error(["agents", name], `uses access: confined, which requires ${confiningRunner}`);
    } else if (agent.workspaceAccess === "confined" && agent.writableRoots.length > 0) {
      error(["agents", name], "is confined, so writableRoots does not apply");
    } else if (profile?.workspaceWriteNeedsNetwork && agent.workspaceAccess === "workspace-write" && !agent.network) {
      error(["agents", name], `runs on ${profile.name} with access: workspace-write, which needs network: true (its commands cannot be kept off the network yet)`);
    } else if (profile?.sandbox === "access" && agent.workspaceAccess === "read-only" && agent.writableRoots.length > 0) {
      // Its sandbox follows the agent's access alone, so a read-only agent's run never writes anywhere.
      error(["agents", name], "is read-only, so writableRoots does not apply");
    } else if (profile && !profile.optionalShell && !agent.shell) {
      error(["agents", name], `sets shell: false, but ${profile.name} reaches files only through its shell, so agent "${name}" cannot run without one`);
    }
  }
  for (const [name, check] of Object.entries(config.checks)) {
    const verifier = config.agents[check.verifier];
    if (!verifier) {
      error(["checks", name, "verifier"], `references unknown agent "${check.verifier}"`);
    } else if (verifier.workspaceAccess === "confined") {
      error(
        ["checks", name, "verifier"],
        `references confined agent "${check.verifier}", which cannot run legacy checks`,
      );
    }
  }
  for (const [pipelineName, pipeline] of Object.entries(config.pipelines)) {
    for (const [index, stage] of pipeline.stages.entries()) {
      const prefix = ["pipelines", pipelineName, "stages", index];
      if (isNativeStage(stage)) {
        const agentRuns = stage.actions.filter((entry) => entry.task === "agent.run");
        if (agentRuns.length > 1) {
          const users = Object.entries(config.repositories).filter(([, repository]) => repository.pipeline === pipelineName).map(([id]) => id);
          error(
            [...prefix, "actions"],
            `stage "${stage.id}" in pipeline "${pipelineName}"${users.length > 0 ? ` (used by ${users.map((id) => `repository "${id}"`).join(", ")})` : ""} runs more than one agent.run action (${agentRuns.map((entry) => `"${entry.id ?? entry.task}"`).join(", ")}): a stage is one role with one agent run, so move each further agent into its own stage (an agents: [a, b] fallback list is still one action)`,
          );
        }
        for (const [group, entries] of [
          ["actions", stage.actions],
          ["exit-gate", stage.exitGate],
        ] as const) {
          for (const [entryIndex, entry] of entries.entries()) {
            if (entry.task !== "agent.run" || !entry.with) continue;
            if (typeof entry.with.agent === "string") {
              rejectConfinedStageAgent(
                [...prefix, group, entryIndex, "with", "agent"],
                entry.with.agent,
              );
            }
            if (Array.isArray(entry.with.agents)) {
              for (const [agentIndex, agentName] of entry.with.agents.entries()) {
                if (typeof agentName !== "string") continue;
                rejectConfinedStageAgent(
                  [...prefix, group, entryIndex, "with", "agents", agentIndex],
                  agentName,
                );
              }
            }
          }
        }
        if (stage.childrenStartAt && stage.childrenStartAt !== "next") {
          if (!pipeline.stages.some((candidate) => candidate.id === stage.childrenStartAt)) {
            error([...prefix, "childrenStartAt"], `references unknown stage "${stage.childrenStartAt}"`);
          }
        }
        continue;
      }
      if (stage.enterCheck && !config.checks[stage.enterCheck]) {
        error([...prefix, "enterCheck"], `references unknown check "${stage.enterCheck}"`);
      }
      if (stage.exitCheck && !config.checks[stage.exitCheck]) {
        error([...prefix, "exitCheck"], `references unknown check "${stage.exitCheck}"`);
      }
      if (stage.run.type === "agent") {
        const agent = config.agents[stage.run.agent];
        if (!agent) {
          error([...prefix, "run", "agent"], `references unknown agent "${stage.run.agent}"`);
        } else {
          rejectConfinedStageAgent([...prefix, "run", "agent"], stage.run.agent);
        }
      }
      if (stage.run.type === "script" && !config.runners[stage.run.runner]) {
        error([...prefix, "run", "runner"], `references unknown runner "${stage.run.runner}"`);
      }
      if (stage.run.type === "source-action" && stage.run.input?.triggers !== undefined && stage.run.action === "ci.await") {
        error([...prefix, "run", "with", "triggers"], "is only supported by the deprecated pullRequest.awaitChecks action");
      }
      if (stage.run.type === "source-action" && stage.run.input?.triggers !== undefined) {
        const triggers = stage.run.input.triggers;
        if (!Array.isArray(triggers)) error([...prefix, "run", "with", "triggers"], "must be a list");
        else triggers.forEach((trigger, triggerIndex) => {
          const triggerPath = [...prefix, "run", "with", "triggers", triggerIndex];
          if (!isObject(trigger)) {
            error(triggerPath, "must be an object");
            return;
          }
          if (typeof trigger.label !== "string" || !trigger.label) error([...triggerPath, "label"], "must be a non-empty string");
          if (typeof trigger.workflow !== "string" || !/^[\w.-]+\.ya?ml$/.test(trigger.workflow)) error([...triggerPath, "workflow"], "must be a workflow file name");
          if (typeof trigger.check !== "string" || !trigger.check) error([...triggerPath, "check"], "must be a non-empty string");
          if (trigger.replaces !== undefined && (!Array.isArray(trigger.replaces) || trigger.replaces.some((name) => typeof name !== "string" || !name))) {
            error([...triggerPath, "replaces"], "must be a list of names");
          }
        });
      }
      const stageIndex = pipeline.stages.indexOf(stage);
      for (const [status, policy] of Object.entries(stage.failurePolicies)) {
        if (!policy.stage) continue;
        const targetIndex = pipeline.stages.findIndex((candidate) => candidate.id === policy.stage);
        if (targetIndex < 0 || targetIndex >= stageIndex) {
          error([...prefix, "failurePolicies", status, "stage"], `must name an earlier stage, not "${policy.stage}"`);
        }
      }
      if (stage.childrenStartAt && stage.childrenStartAt !== "next") {
        if (!pipeline.stages.some((candidate) => candidate.id === stage.childrenStartAt)) {
          error([...prefix, "childrenStartAt"], `references unknown stage "${stage.childrenStartAt}"`);
        }
      }
    }
  }
  const hostlessRunners = new Set<string>();
  for (const [name, repository] of Object.entries(config.repositories)) {
    if (repository.agentEgress && profiles) {
      // A harness that cannot enforce the repository's egress policy must never run its agents unconfined.
      for (const agentName of repositoryAgents(config, repository)) {
        const runnerName = config.agents[agentName]?.runner ?? "";
        const runner = config.runners[runnerName];
        const profile = runner ? profiles.get(runner.type) : undefined;
        if (profile && !profile.agentEgress) {
          error(["repositories", name, "agentEgress"], `cannot be enforced for agent "${agentName}", which runs on ${profile.name}: ${profile.name} agents cannot run in a repository with agentEgress yet; give the pipeline's stages an agent on another harness`);
        } else if (profile && runner && isHarnessRunner(runner) && runner.controlPlaneHosts === undefined && !hostlessRunners.has(runnerName)) {
          // Under egress the harness process reaches only these hosts, so without any it could not reach its model.
          const hosts = profile.controlPlaneHostsFor?.(runner) ?? profile.controlPlaneHosts;
          if (hosts.length === 0) {
            hostlessRunners.add(runnerName);
            error(["runners", runnerName, "controlPlaneHosts"], `is required: runner "${runnerName}" runs agent "${agentName}" in repository "${name}", which declares agentEgress, and ${profile.name} has no default hosts for this runner's settings; list the hosts its model provider needs`);
          }
        }
      }
    }
    if (!config.sources[repository.source]) {
      error(["repositories", name, "source"], `references unknown source "${repository.source}"`);
    }
    if (!config.pipelines[repository.pipeline]) {
      error(["repositories", name, "pipeline"], `references unknown pipeline "${repository.pipeline}"`);
    }
    if (repository.inFlight) {
      const pipeline = config.pipelines[repository.pipeline];
      const fromIndex = pipeline?.stages.findIndex((stage) => stage.id === repository.inFlight!.from) ?? -1;
      if (fromIndex < 0) {
        error(
          ["repositories", name, "inFlight", "from"],
          `references unknown stage "${repository.inFlight.from}" in pipeline "${repository.pipeline}"`,
        );
      } else {
        const mergeIndex = pipeline!.stages.findIndex(
          (stage) => isNativeStage(stage) && stage.actions.some((action) => action.task === "change.merge"),
        );
        if (mergeIndex < 0) {
          error(
            ["repositories", name, "inFlight"],
            `requires pipeline "${repository.pipeline}" to include a stage with the change.merge action`,
          );
        } else if (fromIndex > mergeIndex) {
          error(
            ["repositories", name, "inFlight", "from"],
            `must name a stage at or before the merge stage, not "${repository.inFlight.from}"`,
          );
        }
      }
    }
    const ciName = repository.ci.provider;
    if (ciName && !config.ci[ciName]) {
      error(["repositories", name, "ci"], `references unknown CI provider "${ciName}"`);
    }
    {
      const providerName = ciName;
      const provider = providerName ? config.ci[providerName] : undefined;
      for (const [index, stage] of config.pipelines[repository.pipeline]?.stages.entries() ?? []) {
        if (isNativeStage(stage) || stage.run.type !== "source-action" || stage.run.input?.triggers === undefined) continue;
        if (Array.isArray(provider?.triggers) && provider.triggers.length > 0) error(["pipelines", repository.pipeline, "stages", index, "run", "with", "triggers"], `conflicts with ci.${providerName}.triggers`);
      }
    }
    const codeHost = repository.codeHost ?? repository.source;
    if (config.codeHosts[codeHost]) continue;
    // An item source without a code host of its own name is its own code host when a code plugin of its type exists.
    const sourceType = config.sources[repository.source]?.type;
    if (codeHost === repository.source && sourceType && (!plugins || plugins.some((plugin) => plugin.role === "code" && plugin.type === sourceType))) continue;
    error(["repositories", name, "codeHost"], `references unknown or unsupported code host "${codeHost}"`);
  }
  return errors;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, stableValue(value[key])]),
  );
}

function configurationHash(config: ConveyorConfigData, pinnedSha?: string): string {
  const hasher = new CryptoHasher("sha256");
  hasher.update(JSON.stringify(stableValue(pinnedSha ? { config, importSha: pinnedSha } : config)));
  return hasher.digest("hex");
}

async function readDocument(filename: string, safeDiagnostic = false): Promise<ConfigurationDocument> {
  let text: string;
  try {
    text = await readFile(filename, "utf8");
  } catch (error) {
    throw new ConfigError(
      `cannot parse ${filename}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = parse(text);
  } catch (error) {
    if (safeDiagnostic) {
      throw new ConfigError(
        `cannot parse ${filename}: ${safeYamlDiagnostic(error instanceof YAMLParseError ? error.linePos?.[0] : undefined)}`,
      );
    }
    throw new ConfigError(
      `cannot parse ${filename}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isObject(parsed)) {
    throw new ConfigError(`${filename} must contain a YAML object at its root`);
  }
  return parsed;
}

/** Internal section and key names, mapped back to the canonical names an entrypoint may use. */
const CANONICAL_SECTIONS: Record<string, readonly string[]> = {
  sources: ["providers", "items"],
  codeHosts: ["providers", "code"],
  ci: ["providers", "ci"],
  runners: ["harnesses"],
};
const CANONICAL_KEYS: Record<string, Record<string, string>> = {
  agents: { runner: "harness", workspaceAccess: "access" },
  repositories: { source: "items", codeHost: "code" },
};

/** Maps a key path of the merged configuration to the file that defined it and the path inside that file. */
function entrypointLocator(entrypoint: string, document: ConfigurationDocument, origins: readonly ConfigOrigin[]): Locate {
  const display = (file: string) => {
    const relative = path.relative(path.dirname(entrypoint), file);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : file;
  };
  return (segments) => {
    let translated = [...segments];
    const section = segments[0];
    if (section && CANONICAL_SECTIONS[section]) {
      const canonical = CANONICAL_SECTIONS[section]!;
      const usesCanonical = canonical[0] === "providers" ? isObject(document.providers) : canonical[0]! in document;
      if (usesCanonical) translated = [...canonical, ...segments.slice(1)];
    }
    if (section && CANONICAL_KEYS[section] && segments.length >= 3) {
      const name = segments[1]!;
      const key = segments[2]!;
      const canonical = CANONICAL_KEYS[section]![key];
      const entry = isObject(document[section]) ? (document[section] as ConfigurationDocument)[name] : undefined;
      if (canonical && isObject(entry) && canonical in entry) translated[2] = canonical;
    }
    const origin = originOf(origins, translated);
    if (!origin) return null;
    return { file: display(origin.file), path: translated.slice((origin.root ?? origin.path).length) };
  };
}

function applySettingsDefaults(merged: ConfigurationDocument, defaults: Record<"database" | "logs" | "workspaces" | "artifacts", string>): void {
  const settings = (merged.settings ??= {}) as Record<string, unknown>;
  if (!isObject(settings)) return;
  for (const [key, value] of Object.entries(defaults)) settings[key] ??= value;
}

/** The default state locations inside a Conveyor home. */
export function homeLayout(home: string): Record<"database" | "logs" | "workspaces" | "artifacts", string> {
  return {
    database: path.join(home, "state/conveyor.sqlite"),
    logs: path.join(home, "logs"),
    workspaces: path.join(home, "worktrees"),
    artifacts: path.join(home, "artifacts"),
  };
}

/** The merged configuration document before validation: every file read, paths resolved, defaults applied. */
export interface ConfigurationSource {
  merged: ConfigurationDocument;
  mode: ConfigMode;
  root: string;
  warnings: string[];
  secrets: string[];
  /** Each `!secret` key the entrypoint used, with its value. */
  secretKeys: Record<string, string | number>;
  locate: Locate | null;
  resolvedImport?: ResolvedImport;
}

/** Reads and merges the configuration at `target` without validating it. */
export async function readConfiguration(target: string, options: LoadConfigOptions = {}): Promise<ConfigurationSource> {
  const resolvedTarget = path.resolve(target);
  const targetStat = await stat(resolvedTarget).catch(() => undefined);
  if (!targetStat) throw new ConfigError(`configuration path does not exist: ${resolvedTarget}`);
  if (!targetStat.isFile() && !targetStat.isDirectory()) {
    throw new ConfigError(`configuration path is not a file or directory: ${resolvedTarget}`);
  }
  const mode: ConfigMode = targetStat.isDirectory() ? "directory" : "entrypoint";
  const root = mode === "directory" ? resolvedTarget : path.dirname(resolvedTarget);
  const warnings: string[] = [];
  let secrets: string[] = [];
  let secretKeys: Record<string, string | number> = {};
  let locate: Locate | null = null;
  let composedOrigins: ConfigOrigin[] | null = null;

  /** Each local document with the directory its relative paths resolve against. */
  let rawLocal: { filename: string; document: ConfigurationDocument; baseOf: BaseDirectory }[];
  if (mode === "directory") {
    warnings.push(
      `loading a configuration directory is deprecated: use a single conveyor.yaml entrypoint with !include tags (\`conveyor config migrate --from ${resolvedTarget} --to <new-config-directory>\` writes one)`,
    );
    const files = await configurationFiles(resolvedTarget);
    if (files.length === 0) {
      throw new ConfigError(`no YAML configuration files found in ${resolvedTarget}`);
    }
    rawLocal = [];
    for (const filename of files) {
      const directory = path.dirname(filename);
      rawLocal.push({ filename, document: await readDocument(filename, path.basename(filename) === "secrets.yaml"), baseOf: () => directory });
    }
  } else {
    const builtin = options.home ? builtinResolver(path.join(options.home, "state/builtin")) : undefined;
    const composed = await composeConfig(resolvedTarget, { ...(builtin ? { builtin } : {}), ...(options.secretPlaceholders ? { secretPlaceholders: true } : {}) });
    secrets = composed.secrets;
    secretKeys = composed.secretKeys;
    composedOrigins = composed.origins;
    const originBase: BaseDirectory = (segments) =>
      path.dirname(originOf(composed.origins, segments)?.file ?? resolvedTarget);
    rawLocal = [{ filename: resolvedTarget, document: composed.document, baseOf: originBase }];
    if (composed.origins.length > 1) locate = entrypointLocator(resolvedTarget, composed.document, composed.origins);
  }

  // Materialised imports live under <settings.artifacts>/config-imports, which may sit inside the
  // configuration directory; skip exactly those copies. Only files outside any config-imports
  // directory may declare the artifacts path that identifies them.
  const artifactDirectories = rawLocal
    .filter(({ filename }) => !filename.split(path.sep).includes("config-imports"))
    .map(({ document, baseOf }) => {
      const resolved = isObject(document.settings)
        ? resolvePath(document.settings.artifacts, baseOf(["settings", "artifacts"]))
        : undefined;
      return typeof resolved === "string" && path.isAbsolute(resolved) ? resolved : undefined;
    })
    .filter((value): value is string => value !== undefined);
  const copies = artifactDirectories.map((directory) => path.join(directory, "config-imports") + path.sep);
  const localDocuments = rawLocal.filter(({ filename }) => !copies.some((copy) => filename.startsWith(copy)));

  let importSpec: ImportSpec | undefined;
  let importOrigin = "";
  for (const { filename, document } of localDocuments) {
    if (!("import" in document)) continue;
    if (importSpec) {
      throw new ConfigError(`only one configuration file may declare import; found it in ${importOrigin} and ${filename}`);
    }
    importSpec = parseImportSpec(document.import, filename);
    importOrigin = filename;
    delete document.import;
  }

  let resolvedImport: ResolvedImport | undefined;
  const importedRaw: { filename: string; document: ConfigurationDocument; baseOf: BaseDirectory }[] = [];
  if (importSpec) {
    warnings.push(`${importOrigin}: import is deprecated: include the packaged defaults with \`!include builtin:<file>\` instead`);
    const artifacts = artifactDirectories[0];
    if (!artifacts) {
      throw new ConfigError(
        `import in ${importOrigin} needs settings.artifacts defined in a local configuration file: imported files are materialised under <artifacts>/config-imports`,
      );
    }
    resolvedImport = await materialiseImport(importSpec, artifacts);
    for (const filename of resolvedImport.yamlFiles) {
      const document = await readDocument(filename);
      if ("import" in document) throw new ConfigError(`${filename}: an imported file cannot declare import`);
      const directory = path.dirname(filename);
      importedRaw.push({ filename, document, baseOf: () => directory });
    }
  }

  const sources = [...importedRaw, ...localDocuments];
  const documents = normalizeRoleDocuments(sources).map(({ filename, document }, index) => ({
    filename,
    document: normalizeDocumentPaths(document, sources[index]!.baseOf),
  }));

  const merged: ConfigurationDocument = {};
  const origins = new Map<string, string>();
  for (const { filename, document } of documents) {
    mergeDocument(merged, document, origins, filename);
  }

  const deprecatedFiles = new Set<string>();
  for (const { filename, document } of localDocuments) {
    const pipelineKeys: string[][] = [];
    if (isObject(document.pipelines)) pipelineKeys.push(["pipelines"]);
    if (isObject(document.repositories)) {
      for (const [name, repository] of Object.entries(document.repositories)) {
        if (isObject(repository) && "pipeline" in repository) pipelineKeys.push(["repositories", name, "pipeline"]);
      }
    }
    for (const segments of pipelineKeys) {
      deprecatedFiles.add(composedOrigins ? originOf(composedOrigins, segments)?.file ?? filename : filename);
    }
  }
  if (deprecatedFiles.size > 0) {
    warnings.push(
      `pipelines: and repository pipeline: are deprecated, used in ${[...deprecatedFiles].join(", ")}: declare stages: instead (\`conveyor config migrate --stages\` rewrites them)`,
    );
  }
  const legacyAgents = (key: string) => (isObject(merged.agents) ? Object.entries(merged.agents) : []).filter(([, agent]) => isObject(agent) && key in agent).map(([name]) => name);
  for (const [key, hint] of [
    ["codexConfig", "move its keys into the agent's settings (same keys and values)"],
    ["harnessSettings", "move its keys into the agent's settings (same keys and values)"],
    ["env", "move it to the agent's settings.environment (same names and values)"],
    ["mcpServers", "move it to the agent's settings.mcpServers (same names and values)"],
    ["writableRoots", "move it to the agent's settings.writableRoots (same entries)"],
  ] as const) {
    const users = legacyAgents(key);
    if (users.length > 0) warnings.push(`agent ${key} is deprecated, used by ${users.join(", ")}: ${hint}`);
  }
  for (const [id, repository] of isObject(merged.repositories) ? Object.entries(merged.repositories) : []) {
    if (!isObject(repository)) continue;
    if (isObject(repository.agentToolchainPaths) && "paths" in repository.agentToolchainPaths) {
      warnings.push(`repositories.${id}.agentToolchainPaths.paths is deprecated: move it to the repository's settings.toolchainPaths (same entries)`);
    }
    if (isObject(repository.agentEgress) && "httpsHosts" in repository.agentEgress) {
      warnings.push(`repositories.${id}.agentEgress.httpsHosts is deprecated: move it to the repository's settings.httpsHosts (same hosts; the rest of agentEgress stays)`);
    }
  }
  const harnessEntries = isObject(merged.harnesses) ? merged.harnesses : isObject(merged.runners) ? merged.runners : {};
  for (const [name, entry] of Object.entries(harnessEntries)) {
    if (!isObject(entry)) continue;
    const plugin = options.plugins?.find((candidate): candidate is HarnessPlugin => candidate.role === "harness" && candidate.type === entry.type);
    for (const [key, hint] of Object.entries(plugin?.deprecatedSettings ?? {})) {
      if (key in entry) warnings.push(`harnesses.${name}.${key} is deprecated: ${hint}`);
    }
  }

  // Repositories with a managed webhook are no longer read periodically; these settings did that.
  const events = (merged.settings as Record<string, unknown> | undefined)?.events as Record<string, unknown> | undefined;
  for (const key of ["reconcileInterval", "fullReconcileInterval"]) {
    if (events && key in events) {
      warnings.push(`settings.events.${key} is deprecated and has no effect: a repository with a managed webhook is read when an item enters a stage and from its deliveries`);
    }
  }

  // A deprecated configuration directory keeps the v0.1 defaults: state under <root>/data and the
  // dashboard on port 4300.
  if (mode === "directory") {
    const web = (merged.web ??= {}) as Record<string, unknown>;
    if (isObject(web)) web.listen ??= LEGACY_LISTEN;
  }
  applySettingsDefaults(
    merged,
    mode === "entrypoint" && options.home
      ? homeLayout(options.home)
      : {
          database: path.join(root, "data/conveyor.sqlite"),
          logs: path.join(root, "data/logs"),
          workspaces: path.join(root, "data/worktrees"),
          artifacts: path.join(root, "data/artifacts"),
        },
  );
  return { merged, mode, root, warnings, secrets, secretKeys, locate, ...(resolvedImport ? { resolvedImport } : {}) };
}

export async function loadConfig(
  target: string,
  /** Pass null to validate the schema only, without compiling task plans. */
  registry: TaskRegistry | null = createTaskRegistry(),
  options: LoadConfigOptions = {},
): Promise<ConveyorConfig> {
  const { merged, mode, root, warnings, secrets, locate, resolvedImport } = await readConfiguration(target, options);
  const parsed = configSchema.safeParse(merged);
  if (!parsed.success) {
    throw new ConfigError(formatErrors("configuration is invalid:", zodErrors(parsed.error.issues, merged), locate));
  }

  const data = normalizeRunPaths(parsed.data);
  if (options.plugins) {
    const providerErrors = completeProviders(data, options.plugins);
    if (providerErrors.length > 0) throw new ConfigError(formatErrors("configuration is invalid:", providerErrors, locate));
    const settingsErrors = [...completeHarnessSettings(data, options.plugins, harnessSettingsFields(merged)), ...harnessVariableErrors(data, options.plugins)];
    if (settingsErrors.length > 0) throw new ConfigError(formatErrors("configuration is invalid:", settingsErrors, locate));
  }
  for (const [id, repository] of Object.entries(data.repositories)) {
    if (repository.ci.junit === undefined && repository.ci.mode !== "disabled") {
      warnings.push(`repositories.${id}.ci.junit is not configured: linked criterion tests are checked in source text but are not proven to have run or passed in CI`);
    }
  }
  const serverErrors = mcpServerErrors(data);
  if (serverErrors.length > 0) throw new ConfigError(formatErrors("configuration is invalid:", serverErrors, locate));
  for (const { agent, server } of mcpServersWithheld(data)) {
    warnings.push(`server ${server} is withheld from read-only agent ${agent}: it has no readOnlyTools, so it is not started for that agent`);
  }
  const referenceErrors = crossReferenceErrors(data, options.plugins);
  if (referenceErrors.length > 0) {
    throw new ConfigError(formatErrors("configuration references are invalid:", referenceErrors, locate));
  }

  const toolchainErrors = toolchainPathErrors(data, root, options.home);
  if (toolchainErrors.length > 0) {
    throw new ConfigError(formatErrors("configuration references are invalid:", toolchainErrors, locate));
  }

  warnings.push(...unreadableMcpServerWarnings(data));

  let plans: CompiledPipeline[] = [];
  if (registry) {
    try {
      plans = compileRepositories(data, registry);
    } catch (error) {
      if (error instanceof PlanError) throw new ConfigError(error.message);
      throw error;
    }
  }

  return {
    ...data,
    hash: configurationHash(data, resolvedImport?.sha),
    root,
    plans,
    mode,
    secrets,
    warnings,
    ...(resolvedImport
      ? { import: { repository: resolvedImport.repository, ref: resolvedImport.ref, path: resolvedImport.path, sha: resolvedImport.sha } }
      : {}),
  };
}
