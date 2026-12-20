import { type ImageSettings } from "./image-settings";
import { memorySchema, type Resources, type ResourceSettings } from "./resources";
import { placementOf, type Placement, type PlacementSetting } from "./placement";
import { isHarnessRunner, isNativeStage, type ConveyorConfigData } from "./schema";

/** The three lists of `settings` a level may carry; each is absent when the level lists nothing. */
interface AccessLists {
  writableRoots?: readonly string[] | undefined;
  toolchainPaths?: readonly string[] | undefined;
  httpsHosts?: readonly string[] | undefined;
}

/** A level of `settings` that may name a container image and where script steps run. */
interface ImageLevel {
  image?: ImageSettings | undefined;
  placement?: PlacementSetting | undefined;
  resources?: ResourceSettings | undefined;
}

/** What the resolver reads of a configuration: every level may be absent. */
export interface RunAccessLevels {
  workers?: object | undefined;
  settings?: (AccessLists & ImageLevel) | undefined;
  repositories?: Record<
    string,
    {
      pipeline?: string | undefined;
      settings?: (AccessLists & ImageLevel) | undefined;
      /** Deprecated: `agentToolchainPaths.paths` is the repository's `settings.toolchainPaths`. */
      agentToolchainPaths?: { paths?: readonly string[] | undefined } | undefined;
      /** Deprecated: `agentEgress.httpsHosts` is the repository's `settings.httpsHosts`. */
      agentEgress?: { httpsHosts?: readonly string[] | undefined; localServices?: readonly { name: string }[] | undefined } | undefined;
    }
  > | undefined;
  pipelines?: Record<string, { stages?: ConveyorConfigData["pipelines"][string]["stages"] | undefined }> | undefined;
  runners?: ConveyorConfigData["runners"] | undefined;
  /** An agent's `writableRoots` holds the deprecated key and `settings.writableRoots` together. */
  agents?: Record<string, ({ runner?: string | undefined } & AccessLists) | undefined> | undefined;
}

/** What a run may write, the toolchain directories it sees and the hosts it may reach on 443, as configured. */
export interface RunAccess {
  writableRoots: string[];
  toolchainPaths: string[];
  httpsHosts: string[];
}

type At = { repositoryId?: string | undefined; stageId?: string | undefined; agentId: string };

/** The repository and the native stage a run is placed at; either is absent when the id is absent or unknown. */
function placeOf(config: RunAccessLevels, at: { repositoryId?: string | undefined; stageId?: string | undefined }) {
  const repository = at.repositoryId === undefined ? undefined : config.repositories?.[at.repositoryId];
  if (!repository) return {};
  const stages = config.pipelines?.[repository.pipeline ?? ""]?.stages ?? [];
  const stage = at.stageId === undefined ? undefined : stages.find((candidate) => candidate.id === at.stageId);
  return { repository, stage: stage && isNativeStage(stage) ? stage : undefined };
}

/** The levels every script step and agent run shares, most general first: root, repository, native stage. */
function placeLayers(config: RunAccessLevels, at: { repositoryId?: string | undefined; stageId?: string | undefined }): AccessLists[] {
  const layers: AccessLists[] = [config.settings ?? {}];
  const { repository, stage } = placeOf(config, at);
  if (repository) {
    layers.push({
      writableRoots: repository.settings?.writableRoots,
      toolchainPaths: [...(repository.agentToolchainPaths?.paths ?? []), ...(repository.settings?.toolchainPaths ?? [])],
      httpsHosts: [...(repository.agentEgress?.httpsHosts ?? []), ...(repository.settings?.httpsHosts ?? [])],
    });
    if (stage) layers.push(stage.settings);
  }
  return layers;
}

/** The levels of a run, most general first: root, repository, stage, harness, agent. */
function accessLayers(config: RunAccessLevels, at: At): AccessLists[] {
  const layers = placeLayers(config, at);
  const agent = config.agents?.[at.agentId];
  const runnerId = agent?.runner;
  const runner = runnerId === undefined ? undefined : config.runners?.[runnerId];
  if (runner && isHarnessRunner(runner)) layers.push(runner);
  if (agent) layers.push(agent);
  return layers;
}

/**
 * The lists a run of the agent gets: the union of its root, repository, stage, harness and agent levels
 * in that order, each entry once at its first position. A level never removes an entry. The
 * deprecated names are read as the `settings` key they stand for, at their own level.
 */
export function resolveRunAccess(config: RunAccessLevels, at: At): RunAccess {
  return unionOf(accessLayers(config, at));
}

function unionOf(layers: readonly AccessLists[]): RunAccess {
  const union = (key: keyof AccessLists) => [...new Set(layers.flatMap((layer) => layer[key] ?? []))];
  return { writableRoots: union("writableRoots"), toolchainPaths: union("toolchainPaths"), httpsHosts: union("httpsHosts") };
}

/**
 * The lists a native script step gets: the union of the root, repository, effective native stage and
 * the step's own `settings`, in that order, each entry once at its first position.
 */
export function resolveStepAccess(
  config: RunAccessLevels,
  at: { repositoryId?: string | undefined; stageId?: string | undefined },
  step: AccessLists | undefined,
): RunAccess {
  return unionOf([...placeLayers(config, at), step ?? {}]);
}

/**
 * The container image of a native script step: the `settings.image` of the most specific level that
 * sets one (step, effective native stage, repository, root), as a whole; levels are never merged.
 * `undefined` when no level sets one or the step has `sandbox: false`.
 */
export function resolveStepImage(
  config: RunAccessLevels,
  at: { repositoryId?: string | undefined; stageId?: string | undefined },
  step: { sandbox?: boolean | undefined; settings?: { image?: (Omit<ImageSettings, "pull"> & { pull?: ImageSettings["pull"] }) | undefined } | undefined } | undefined,
): ImageSettings | undefined {
  if (step?.sandbox === false) return undefined;
  const { repository, stage } = placeOf(config, at);
  const image = step?.settings?.image ?? stage?.settings.image ?? repository?.settings?.image ?? config.settings?.image;
  if (!image) return undefined;
  return { reference: image.reference, pull: image.pull ?? "missing", ...(image.platform === undefined ? {} : { platform: image.platform }) };
}

/** A script step as configured: what decides where it can run. */
export interface PlacedStep {
  sandbox?: boolean | undefined;
  settings?: (AccessLists & { image?: (Omit<ImageSettings, "pull"> & { pull?: ImageSettings["pull"] }) | undefined; placement?: PlacementSetting | undefined; resources?: ResourceSettings | undefined }) | undefined;
}

/** Where a native script step or, without a step, an agent run of the stage starts: the `settings.placement` of the most specific level that sets one, else `local`. */
export function resolvePlacement(config: RunAccessLevels, at: { repositoryId?: string | undefined; stageId?: string | undefined }, step: PlacedStep | undefined): Placement {
  const { repository, stage } = placeOf(config, at);
  return placementOf(step?.settings?.placement ?? stage?.settings.placement ?? repository?.settings?.placement ?? config.settings?.placement);
}

/** The memory and CPUs of a containerized script step or, without a step, agent run: the `settings.resources` of the most specific level that sets them. */
export function resolveResources(config: RunAccessLevels, at: { repositoryId?: string | undefined; stageId?: string | undefined }, step: PlacedStep | undefined): Resources {
  const { repository, stage } = placeOf(config, at);
  const { memory, cpus } = step?.settings?.resources ?? stage?.settings.resources ?? repository?.settings?.resources ?? config.settings?.resources ?? {};
  return { memory: memory === undefined ? undefined : memorySchema.parse(memory), cpus };
}

/** Everything that keeps a script step from running on a worker; empty when it can. */
export function remoteObstacles(config: RunAccessLevels, at: { repositoryId: string; stageId?: string | undefined }, step: PlacedStep | undefined): string[] {
  return [...(step?.sandbox === false ? ["sandbox: false runs it directly on this host"] : []), ...obstacles(config, at, resolveStepAccess(config, at, step?.settings), step?.sandbox === false || resolveStepImage(config, at, step) !== undefined)];
}

/** Everything that keeps an agent's runs in a stage from a worker, given its harness and the MCP servers it resolves; empty when nothing does. */
export function remoteAgentObstacles(
  config: RunAccessLevels,
  at: { repositoryId: string; stageId?: string | undefined; agentId: string },
  harness: { name: string; remote?: boolean },
  mcpServers: Record<string, { toolchainPaths?: readonly string[] | undefined }>,
): string[] {
  const access = resolveRunAccess(config, at);
  const servers = Object.entries(mcpServers).filter(([, { toolchainPaths }]) => (toolchainPaths ?? []).length > 0);
  return [
    ...(harness.remote ? [] : [`${harness.name} runs only on this host`]),
    // Its writable folders are caches: a run on a worker gets empty ones.
    ...obstacles(config, at, { ...access, writableRoots: [] }, resolveStepImage(config, at, undefined) !== undefined),
    ...servers.map(([name, { toolchainPaths }]) => `the toolchainPaths of the MCP server ${name} name paths of this host (${toolchainPaths!.join(", ")})`),
  ];
}

function obstacles(config: RunAccessLevels, at: { repositoryId: string }, access: RunAccess, hasImage: boolean): string[] {
  const services = config.repositories?.[at.repositoryId]?.agentEgress?.localServices ?? [];
  const hostPaths = (["writableRoots", "toolchainPaths"] as const).filter((key) => access[key].length > 0).map((key) => `settings.${key} names paths of this host (${access[key].join(", ")})`);
  return [
    ...(config.workers ? [] : ["no worker can connect: set workers in the root configuration"]),
    ...(hasImage ? [] : ["it has no settings.image, and a worker runs everything in containers"]),
    ...hostPaths,
    ...(services.length > 0 ? [`agentEgress.localServices are reachable only from this host (${services.map(({ name }) => name).join(", ")})`] : []),
  ];
}
