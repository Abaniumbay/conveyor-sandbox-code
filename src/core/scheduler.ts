export interface SchedulerCandidate {
  id: string;
  repositoryId: string;
  stageId: string;
  queueRank: number;
  siblingOrder: number | null;
  eligible: boolean;
  dependenciesSatisfied: boolean;
  rollupOnly?: boolean;
  /**
   * A stage that only runs an in-process source action (no producer or verifier
   * process). It needs no runner and must not queue behind long agent runs, so
   * it is bounded by its stage limit only.
   */
  lightweight?: boolean;
  /**
   * Only `check` tasks remain, so the execution starts no agent or script process. It takes a
   * runner but no repository permit.
   */
  gateOnly?: boolean;
  /** Everything it still starts runs on workers: it takes a repository permit but no runner of this host. */
  remote?: boolean;
  /** The repository skips this stage: the item passes at once and takes no capacity. */
  skipped?: boolean;
}

export interface ConcurrencyLimits {
  global: number;
  stages: Readonly<Record<string, number>>;
  repositories: Readonly<Record<string, number>>;
}

export interface ConcurrencyUsage {
  global: number;
  stages: Readonly<Record<string, number>>;
  repositories: Readonly<Record<string, number>>;
}

/** A currently active item, retained so status surfaces can explain a full permit. */
export interface SchedulerOccupant {
  id: string;
  repositoryId: string;
  stageId: string;
  lightweight: boolean;
  /** Holds a runner but no repository permit. */
  gateOnly?: boolean;
  /** Works on a worker: it holds a repository permit but no runner of this host. */
  remote?: boolean;
}

export interface CapacityBlocker {
  scope: "global" | "stage" | "repository";
  used: number;
  limit: number;
  occupants: string[];
}

/**
 * Reports every applicable permit that is currently full for a candidate. This uses the same
 * lightweight accounting as selection: source-only work occupies a stage slot, but not a runner
 * or repository slot.
 */
export function capacityBlockers(
  candidate: Pick<SchedulerCandidate, "repositoryId" | "stageId" | "lightweight" | "gateOnly" | "remote" | "skipped">,
  limits: ConcurrencyLimits,
  occupants: readonly SchedulerOccupant[],
): CapacityBlocker[] {
  const blocks: CapacityBlocker[] = [];
  if (candidate.skipped) return blocks;
  const stageOccupants = occupants.filter((occupant) => occupant.stageId === candidate.stageId);
  const stageLimit = limits.stages[candidate.stageId] ?? 0;
  if (stageOccupants.length >= stageLimit) {
    blocks.push({ scope: "stage", used: stageOccupants.length, limit: stageLimit, occupants: stageOccupants.map((occupant) => occupant.id) });
  }
  if (candidate.lightweight) return blocks;

  const working = occupants.filter((occupant) => !occupant.lightweight);
  const runnerOccupants = working.filter((occupant) => !occupant.remote);
  if (!candidate.remote && runnerOccupants.length >= limits.global) {
    blocks.unshift({ scope: "global", used: runnerOccupants.length, limit: limits.global, occupants: runnerOccupants.map((occupant) => occupant.id) });
  }
  if (candidate.gateOnly) return blocks;
  const repositoryOccupants = working
    .filter((occupant) => !occupant.gateOnly && occupant.repositoryId === candidate.repositoryId);
  const repositoryLimit = limits.repositories[candidate.repositoryId] ?? 0;
  if (repositoryOccupants.length >= repositoryLimit) {
    blocks.push({ scope: "repository", used: repositoryOccupants.length, limit: repositoryLimit, occupants: repositoryOccupants.map((occupant) => occupant.id) });
  }
  return blocks;
}

function compareCandidates(
  left: SchedulerCandidate,
  right: SchedulerCandidate,
): number {
  if (left.queueRank !== right.queueRank) return left.queueRank - right.queueRank;
  const leftSibling = left.siblingOrder ?? -1;
  const rightSibling = right.siblingOrder ?? -1;
  if (leftSibling !== rightSibling) return leftSibling - rightSibling;
  return left.id.localeCompare(right.id);
}

/** The permits an item takes while it works. */
function permitsOf(work: Pick<SchedulerCandidate, "lightweight" | "gateOnly" | "remote" | "skipped">): { runner: boolean; stage: boolean; repository: boolean } {
  const process = !work.skipped && !work.lightweight;
  return { runner: process && !work.remote, stage: !work.skipped, repository: process && !work.gateOnly };
}

const isReady = (candidate: SchedulerCandidate): boolean => candidate.eligible && candidate.dependenciesSatisfied && !candidate.rollupOnly;
const isFull = (id: string, usage: Readonly<Record<string, number>>, limits: Readonly<Record<string, number>>): boolean => (usage[id] ?? 0) >= (limits[id] ?? 0);
const addOne = (id: string, usage: Record<string, number>): void => { usage[id] = (usage[id] ?? 0) + 1; };

export function selectRunnableIssues(
  candidates: readonly SchedulerCandidate[],
  limits: ConcurrencyLimits,
  current: ConcurrencyUsage,
): SchedulerCandidate[] {
  const selected: SchedulerCandidate[] = [];
  let globalUsage = current.global;
  const stageUsage = { ...current.stages };
  const repositoryUsage = { ...current.repositories };

  for (const candidate of candidates.filter(isReady).sort(compareCandidates)) {
    const { stageId, repositoryId } = candidate;
    const needs = permitsOf(candidate);
    if (needs.runner && globalUsage >= limits.global) continue;
    if (needs.stage && isFull(stageId, stageUsage, limits.stages)) continue;
    if (needs.repository && isFull(repositoryId, repositoryUsage, limits.repositories)) continue;

    selected.push(candidate);
    if (needs.runner) globalUsage += 1;
    if (needs.stage) addOne(stageId, stageUsage);
    if (needs.repository) addOne(repositoryId, repositoryUsage);
  }

  return selected;
}
