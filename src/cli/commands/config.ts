import path from "node:path";
import { homedir } from "node:os";
import { stringify } from "yaml";

import { BUILTIN_FILES, builtinDigest } from "../../config/builtin";
import { redactSecrets } from "../../config/compose";
import { isNativeStage, STAGES_PIPELINE } from "../../config/schema";
import { ConfigError, loadConfig, type ConveyorConfig } from "../../config/load";
import { migrateConfiguration } from "../../config/migrate";
import { migrateStages } from "../../config/migrate-stages";
import { resolveMcpServers, stageAgents } from "../../config/mcp-servers";
import { remoteAgentObstacles, remoteObstacles, resolvePlacement, resolveRunAccess, resolveStepImage, type PlacedStep } from "../../config/run-access";
import { comparePlans } from "../../tasks/compare-plans";
import type { TaskRegistry } from "../../tasks/contract";
import { createTaskRegistry } from "../../tasks/catalogue";
import { checkSandboxedScriptSetup } from "../../tasks/script-sandbox";
import { resolveFilesystemPath } from "../../core/paths";
import { renderPlan } from "../../tasks/plan";
import { CliError, EXIT } from "../args";
import { loadCommandConfig, positional, printJson, stringOption, type Command } from "../command";
import { PLUGINS } from "../plugins";

/** The check report: the hash, then the expanded plan of each compilable repository. */
export async function checkConfig(configPath: string, registry?: TaskRegistry, home?: string): Promise<string> {
  const config = await loadConfig(configPath, registry, { ...(home ? { home } : {}), plugins: PLUGINS });
  return checkReport(config);
}

function checkReport(config: ConveyorConfig): string {
  const warnings = (config.warnings ?? []).map((warning) => `Warning: ${warning}`);
  const steps = scriptSteps(config);
  const images = stepImages(config);
  const junit = Object.entries(config.repositories)
    .map(([id, repository]) => {
      const locator = repository.ci.junit;
      return locator
        ? `  ${id}: artifact "${locator.artifact}", path "${locator.path}"`
        : `  ${id}: not configured (source-link fallback)`;
    });
  const quality = Object.entries(config.repositories)
    .flatMap(([id, repository]) => repository.ci.quality ? [`  ${id}: artifact "${repository.ci.quality.artifact}", path "${repository.ci.quality.path}"`] : []);
  return [
    `Configuration is valid (${config.hash})`,
    ...(junit.length === 0 ? [] : [`JUnit report locators:\n${junit.join("\n")}`]),
    ...(quality.length === 0 ? [] : [`Quality report locators:\n${quality.join("\n")}`]),
    ...warnings,
    ...imageWarnings(images).map((warning) => `Warning: ${warning}`),
    ...(config.stages ? [stagesReport(config, steps, images)] : [...config.plans.map(renderPlan), legacyAccessReport(config, steps)]),
  ].join("\n\n");
}

/** The one installation-wide stage list, then per repository only its overrides and skipped stages. */
function stagesReport(config: ConveyorConfig, steps: ScriptStepReport[], images: StepImageReport[]): string {
  const stages = (config.stages ?? []).map((stage, index) => {
    const tasks = isNativeStage(stage)
      ? ` (actions: ${stage.actions.map((action) => action.id ?? action.task).join(", ") || "none"}; exit-gate: ${stage.exitGate.map((gate) => gate.id ?? gate.task).join(", ")})`
      : "";
    return `  ${index + 1}. ${stage.id}${tasks}`;
  });
  const repositories = Object.entries(config.repositories).sort(([a], [b]) => a.localeCompare(b)).map(([id, repository]) => {
    const overrides = Object.entries(repository.overrides?.stages ?? {});
    const skipped = overrides.filter(([, override]) => override.skip).map(([stage]) => stage);
    const changed = overrides.flatMap(([stage, override]) =>
      (["actions", "exitGate"] as const).flatMap((list) =>
        Object.keys(override[list] ?? {}).map((task) => `${stage}.${list === "exitGate" ? "exit-gate" : list}.${task}`),
      ),
    );
    return [
      `Repository ${id}`,
      `  overrides: ${changed.length > 0 ? changed.join(", ") : "none"}`,
      `  skipped stages: ${skipped.length > 0 ? skipped.join(", ") : "none"}`,
      ...scriptStepLines(steps, id),
      ...images.filter((entry) => entry.repository === id).map((entry) => `  Stage ${entry.stage}, step ${entry.step}: image ${entry.image}`),
      ...accessLines(config, id),
    ].join("\n");
  });
  return [`Stages (all repositories):`, ...stages, "", ...repositories.flatMap((repository) => [repository, ""])].join("\n").trimEnd();
}

export interface ScriptStepReport {
  repository: string;
  stage: string;
  step: string;
  hostExecution: "explicit";
}

type PlanAction = ConveyorConfig["plans"][number]["stages"][number]["actions"][number];

interface EffectiveAction {
  repository: string;
  stage: string;
  action: PlanAction;
}

/** The effective native steps of one task: those of non-skipped, non-legacy stages. */
function effectiveActions(config: ConveyorConfig, task: "script.run" | "agent.run"): EffectiveAction[] {
  return config.plans.flatMap((plan) =>
    plan.stages
      .filter((stage) => !stage.skipped && !stage.legacy)
      .flatMap((stage) =>
        stage.actions
          .filter((action) => action.task === task)
          .map((action) => ({ repository: plan.repositoryId, stage: stage.id, action })),
      ),
  );
}

const effectiveScriptActions = (config: ConveyorConfig): EffectiveAction[] => effectiveActions(config, "script.run");

/** The effective native `script.run` steps that run on the host (`sandbox: false`); default steps are sandboxed and not listed. Skipped and legacy stages carry none. */
function scriptSteps(config: ConveyorConfig): ScriptStepReport[] {
  return effectiveScriptActions(config)
    .filter(({ action }) => action.with.sandbox === false)
    .map(({ repository, stage, action }) => ({ repository, stage, step: action.id, hostExecution: "explicit" as const }));
}

export interface StepImageReport {
  repository: string;
  stage: string;
  step: string;
  image: string;
}

/** The effective image reference of each sandboxed native `script.run` step that has one. */
function stepImages(config: ConveyorConfig): StepImageReport[] {
  return effectiveScriptActions(config).flatMap(({ repository, stage, action }) => {
    const image = resolveStepImage(config, { repositoryId: repository, stageId: stage }, action.with as Parameters<typeof resolveStepImage>[2]);
    return image ? [{ repository, stage, step: action.id, image: image.reference }] : [];
  });
}

/** A reference is pinned by a trailing `@<algorithm>:<hex digest>`; a registry port colon is not a digest. */
const DIGEST = /@[A-Za-z][A-Za-z0-9]*(?:[+._-][A-Za-z][A-Za-z0-9]*)*:[0-9A-Fa-f]{32,}$/;

function imageWarnings(images: StepImageReport[]): string[] {
  return images
    .filter((entry) => !DIGEST.test(entry.image))
    .map((entry) => `repository ${entry.repository}, stage ${entry.stage}, step ${entry.step}: image ${entry.image} has no digest, so the tag can change; pin it with @sha256:<digest>`);
}

export interface SandboxSetupError {
  repository: string;
  stage: string;
  step: string;
  reason: string;
}

/** Why a step placed `remote` could never start: no configured worker accepts it. */
function noMachineFor(config: ConveyorConfig, repository: string, labels: readonly string[]): string[] {
  const fits = Object.values(config.workers?.machines ?? {}).some((machine) => machine.repositories.includes(repository) && labels.every((label) => machine.labels.includes(label)));
  return fits ? [] : [`it would wait for ever: no worker under workers.machines accepts the repository ${repository}${labels.length > 0 ? ` and has the label${labels.length > 1 ? "s" : ""} ${labels.join(", ")}` : ""}`];
}

/** The agent steps placed `remote` that no worker could ever run, with the reason. */
function agentPlacementErrors(config: ConveyorConfig): SandboxSetupError[] {
  const harnesses = new Map(PLUGINS.flatMap((plugin) => (plugin.role === "harness" ? [[plugin.type, plugin.profile] as const] : [])));
  return effectiveActions(config, "agent.run").flatMap(({ repository, stage, action }) => {
    const at = { repositoryId: repository, stageId: stage };
    const { where, labels } = resolvePlacement(config, at, undefined);
    if (where !== "remote") return [];
    const { agent, agents } = action.with as { agent?: string; agents?: string[] };
    const reasons = (agents ?? (agent === undefined ? [] : [agent])).flatMap((agentId) => {
      const profile = harnesses.get(config.runners[config.agents[agentId]?.runner ?? ""]?.type ?? "");
      const obstacles = profile ? remoteAgentObstacles(config, { ...at, agentId }, profile, resolveMcpServers(config, { ...at, agentId })) : [];
      return obstacles.length > 0 ? [`the agent ${agentId} cannot run on a worker: ${obstacles.join("; ")}`] : [];
    });
    return (reasons.length > 0 ? reasons : noMachineFor(config, repository, labels)).map((reason) => ({ repository, stage, step: action.id, reason }));
  });
}

/**
 * The sandboxed steps whose setup the launch would reject. No item or workspace exists at check time, so the
 * repository folder stands in for the working folder and the working-folder checks are skipped.
 */
export function sandboxSetupErrors(config: ConveyorConfig, home: string): SandboxSetupError[] {
  return inspectSandboxedScriptSteps(config, home).errors;
}

/** What the setup check inspects: the number of sandboxed script steps it looked at (packaged placeholders and unparsable steps are not), and the script and agent steps it rejects. */
export function inspectSandboxedScriptSteps(config: ConveyorConfig, home: string): { checked: number; errors: SandboxSetupError[] } {
  // The packaged stages name two placeholder scripts under the materialised defaults; a repository replaces them, so they are not checked.
  const packagedRoot = path.join(home, "state/builtin", builtinDigest(), "stages");
  const packaged = new Map(["deploy", "verify"].map((name) => [`${name}/${name}Script`, resolveFilesystemPath(path.join(packagedRoot, `${name}.ts`))]));
  // The loader expands `~/` in values the diagnostics print, so a secret is also redacted in its expanded form.
  const secrets = (config.secrets ?? []).flatMap((secret) => (secret === "~" || secret.startsWith("~/") ? [secret, path.join(homedir(), secret.slice(1))] : [secret]));
  const definition = createTaskRegistry().require("script.run");
  let checked = 0;
  const placementOf = ({ repository, stage, action }: ReturnType<typeof effectiveScriptActions>[number]) => resolvePlacement(config, { repositoryId: repository, stageId: stage }, action.with as PlacedStep);
  const placedRemotely = (step: ReturnType<typeof effectiveScriptActions>[number]) => placementOf(step).where === "remote";
  const errors = effectiveScriptActions(config)
    .filter((step) => step.action.with.sandbox !== false || placedRemotely(step))
    .flatMap((entry) => {
      const { repository, stage, action } = entry;
      const remote = placedRemotely(entry);
      const obstacles = remote ? remoteObstacles(config, { repositoryId: repository, stageId: stage }, action.with as PlacedStep) : [];
      if (obstacles.length > 0) return [{ repository, stage, step: action.id, reason: `it cannot run on a worker: ${obstacles.join("; ")}` }];
      const { labels } = placementOf(entry);
      const [nowhere] = remote ? noMachineFor(config, repository, labels) : [];
      if (nowhere) return [{ repository, stage, step: action.id, reason: nowhere }];
      if (!remote && !config.settings.containerRuntime && resolveStepImage(config, { repositoryId: repository, stageId: stage }, action.with as Parameters<typeof resolveStepImage>[2])) {
        return [{ repository, stage, step: action.id, reason: "settings.image is set but settings.containerRuntime is not: set settings.containerRuntime (engine docker or podman) in the root settings" }];
      }
      const folder = config.repositories[repository]?.folder;
      if (folder === undefined) return [];
      // Launch validates the step with the task schema; so does the check, which expands home paths the plan keeps as written.
      const parsed = definition.config!.safeParse(action.with);
      if (!parsed.success) return [];
      const step = parsed.data as { script: string; interpreter?: string[]; readableFiles?: string[]; settings?: never };
      if (packaged.get(`${stage}/${action.id}`) === resolveFilesystemPath(path.resolve(folder, step.script))) return [];
      checked += 1;
      const failure = checkSandboxedScriptSetup({
        config, repositoryId: repository, repositoryFolder: folder, workspace: null, stageId: stage,
        script: step.script, interpreter: step.interpreter, readableFiles: step.readableFiles, step: step.settings,
        skipWorkingFolderChecks: true,
      });
      return failure ? [{ repository, stage, step: action.id, reason: redactSecrets(failure.message, secrets) }] : [];
    });
  return { checked, errors: [...errors, ...agentPlacementErrors(config).map((error) => ({ ...error, reason: redactSecrets(error.reason, secrets) }))] };
}

function scriptStepLines(steps: ScriptStepReport[], repositoryId: string): string[] {
  return steps
    .filter((step) => step.repository === repositoryId)
    .map((step) => `  Stage ${step.stage}, step ${step.step}: ${step.hostExecution} host execution`);
}

/** The access of the legacy (pipelines-mode) repositories, which have no stages report to carry it. */
function legacyAccessReport(config: ConveyorConfig, steps: ScriptStepReport[]): string {
  return Object.keys(config.repositories)
    .sort((a, b) => a.localeCompare(b))
    .map((id) => [`Repository ${id}`, ...scriptStepLines(steps, id), ...accessLines(config, id)].join("\n"))
    .join("\n\n");
}

/**
 * What each agent run of a repository resolves: per stage in list order, per agent by id. Read-only and
 * confined agents get no writable roots. A repository without `agentEgress` states that hosts have no effect.
 */
function accessLines(config: ConveyorConfig, repositoryId: string): string[] {
  const repository = config.repositories[repositoryId]!;
  const lines: string[] = [];
  let hosts = false;
  for (const stage of config.pipelines[repository.pipeline ?? ""]?.stages ?? []) {
    for (const agentId of [...stageAgents(config, repository, stage)].sort()) {
      const agent = config.agents[agentId];
      if (!agent) continue;
      const access = resolveRunAccess(config, { repositoryId, stageId: stage.id, agentId });
      const writes = agent.workspaceAccess === "workspace-write";
      hosts ||= access.httpsHosts.length > 0;
      const list = (values: string[]) => (values.length > 0 ? values.join(", ") : "none");
      lines.push(
        `  Stage ${stage.id}, agent ${agentId}:`,
        `    writable roots: ${list(writes ? access.writableRoots : [])}`,
        `    toolchain paths: ${list(access.toolchainPaths)}`,
        `    https hosts: ${list(access.httpsHosts)}`,
        `    mcp servers: ${list(Object.keys(resolveMcpServers(config, { repositoryId, stageId: stage.id, agentId })).sort())}`,
      );
    }
  }
  return hosts && !repository.agentEgress ? [`  https hosts have no effect: repository ${repositoryId} has no agentEgress`, ...lines] : lines;
}

export const configCheck: Command = {
  name: "config check",
  summary: "validate the configuration and print each repository's compiled plan",
  async run(context) {
    const config = await loadCommandConfig(context);
    const errors = sandboxSetupErrors(config, context.paths.home);
    if (context.json) {
      const images = stepImages(config);
      printJson(context, { valid: errors.length === 0, hash: config.hash, mode: config.mode, warnings: config.warnings ?? [], plans: config.plans, scriptSteps: scriptSteps(config), sandboxSetupErrors: errors, images, imageWarnings: imageWarnings(images) });
      return errors.length === 0 ? EXIT.ok : EXIT.config;
    }
    if (errors.length === 0) {
      context.out(checkReport(config));
      return EXIT.ok;
    }
    const line = (text: string) => text.replace(/\r\n|\r|\n/g, (match) => JSON.stringify(match).slice(1, -1));
    const hostSteps = scriptSteps(config);
    const hostLines = [...new Set(hostSteps.map((step) => step.repository))].map((id) => [`Repository ${id}`, ...scriptStepLines(hostSteps, id)].join("\n"));
    if (hostLines.length > 0) context.out(hostLines.join("\n\n"));
    context.err(errors.map((error) => line(`Error: repository ${error.repository}, stage ${error.stage}, step ${error.step}: ${error.reason}`)).join("\n"));
    return EXIT.config;
  },
};

export const configShow: Command = {
  name: "config show",
  summary: "print the effective configuration, with !secret values redacted",
  async run(context) {
    const config = await loadCommandConfig(context, null);
    const { plans: _plans, secrets = [], warnings: _warnings, ...effective } = config;
    if (effective.stages) {
      // The stages list is carried internally as the pipeline named "stages"; show it only once.
      effective.pipelines = Object.fromEntries(Object.entries(effective.pipelines).filter(([name]) => name !== STAGES_PIPELINE));
      effective.repositories = Object.fromEntries(
        Object.entries(effective.repositories).map(([id, { pipeline, ...repository }]) => [id, pipeline === STAGES_PIPELINE ? repository : { ...repository, pipeline }]),
      ) as typeof effective.repositories;
    }
    const redacted = redactSecrets(effective, secrets);
    if (context.json) printJson(context, redacted);
    else context.out(stringify(redacted, { aliasDuplicateObjects: false, lineWidth: 0 }).trimEnd());
  },
};

export const configCompare: Command = {
  name: "config compare",
  usage: "[<left>] <right>",
  summary: "compile two configurations and compare their plans (left defaults to the current configuration)",
  async run(context) {
    const [first, second] = context.positionals;
    if (!first) throw new CliError("missing the configuration to compare with", EXIT.usage);
    const leftPath = second ? path.resolve(first) : context.paths.config;
    const rightPath = path.resolve(second ?? first);
    const [left, right] = await Promise.all([loadCommandConfig(context, undefined, leftPath), loadCommandConfig(context, undefined, rightPath)]);
    const identical = Bun.deepEquals(left.plans, right.plans, true);
    if (context.json) {
      printJson(context, { identical, left: { path: leftPath, hash: left.hash }, right: { path: rightPath, hash: right.hash } });
    } else {
      context.out([
        `Configuration is valid (${left.hash}) | Configuration is valid (${right.hash})`,
        comparePlans(left.plans, right.plans, { left: leftPath, right: rightPath }),
      ].join("\n\n"));
    }
    return identical ? EXIT.ok : EXIT.failure;
  },
};

export const configMigrate: Command = {
  name: "config migrate",
  summary: "write a tag-based conveyor.yaml reproducing a configuration directory, and verify it",
  options: {
    from: { type: "string", value: "<dir-or-file>", description: "the configuration to migrate (default: --config)" },
    to: { type: "string", value: "<dir>", description: "an absent or empty directory for the new configuration" },
    "preserve-script-host": { type: "boolean", description: "use --to to mark native script.run steps for host execution with sandbox: false" },
    stages: { type: "boolean", description: "convert the pipelines of the configuration file into one installation-wide stages list, written beside it as *.migrated.yaml" },
  },
  details: "Instruction files are copied into the new directory. Script, folder and state paths are kept as they are. With --preserve-script-host, verification accounts for the explicit host execution declarations, and operators can remove them from individual steps. Exits 1 if verification finds any unexpected difference.",
  async run(context) {
    const from = path.resolve(stringOption(context, "from") ?? context.paths.config);
    const preserveScriptHost = context.options["preserve-script-host"] === true;
    if (context.options.stages === true) {
      if (preserveScriptHost) throw new CliError("--preserve-script-host cannot be combined with --stages", EXIT.usage);
      try {
        const migrated = await migrateStages(from, { home: context.paths.home, plugins: PLUGINS });
        if (context.json) printJson(context, migrated);
        else {
          context.out([`Wrote ${migrated.output}`, ...migrated.comparisons.map((entry) => `Repository ${entry.repository}:\n${entry.report}`)].join("\n\n"));
        }
        return EXIT.ok;
      } catch (error) {
        if (error instanceof ConfigError) throw new CliError(error.message, EXIT.config);
        throw error;
      }
    }
    const to = stringOption(context, "to");
    if (!to) throw new CliError("--to is required", EXIT.usage);
    let result;
    try {
      result = await migrateConfiguration(from, to, { home: context.paths.home, plugins: PLUGINS, preserveScriptHost });
    } catch (error) {
      if (error instanceof ConfigError) throw new CliError(error.message, EXIT.config);
      throw error;
    }
    const identical = result.plansIdentical && result.differences.length === 0;
    if (context.json) {
      printJson(context, { ...result, identical });
    } else {
      context.out([
        `Wrote ${result.entrypoint}`,
        ...result.written.map((file) => `  ${file}`),
        ...(result.copied.length > 0 ? ["Copied instructions:", ...result.copied.map(([source, destination]) => `  ${source} -> ${destination}`)] : []),
        `Compiled plans identical: ${result.plansIdentical ? "yes" : "NO"}`,
        `Effective configuration identical: ${result.differences.length === 0 ? "yes" : `NO (${result.differences.join(", ")})`}`,
        ...result.notes.map((note) => `Note: ${note}`),
        ...(identical ? [`Next: point Conveyor at it with --config ${result.entrypoint}, or move it to <home>/config.`] : []),
      ].join("\n"));
    }
    return identical ? EXIT.ok : EXIT.failure;
  },
};

export const configBuiltin: Command = {
  name: "config builtin",
  usage: "[<file>]",
  summary: "list the packaged defaults, or print one to copy and adapt",
  async run(context) {
    const file = context.positionals[0];
    if (!file) {
      const names = Object.keys(BUILTIN_FILES).sort();
      if (context.json) printJson(context, names);
      else context.out(names.map((name) => `builtin:${name}`).join("\n"));
      return;
    }
    const name = positional(context, 0, "file").replace(/^builtin:/, "");
    const content = BUILTIN_FILES[name];
    if (content === undefined) throw new CliError(`builtin:${name} is not a packaged default`, EXIT.usage);
    context.out(content.trimEnd());
  },
};
