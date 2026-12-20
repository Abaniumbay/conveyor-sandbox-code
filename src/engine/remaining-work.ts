import type { StageCursor } from "../db/journal";

/** Synthetic cursor task for a stage-level approval that happens before actions. */
export const ENTRY_APPROVAL_TASK_ID = "entry-approval";

interface Entry {
  id: string;
  task: string;
}

type Stage = { actions: readonly Entry[]; exitGate?: readonly Entry[] | undefined };
type Place = Pick<StageCursor, "list" | "taskInstanceId">;

/** What is left of the stage from this cursor on; null for a cursor at an unknown task. */
export function remainingWork<T extends Stage>(stage: T, cursor: Place): T["actions"][number][] | null {
  const exitGate = stage.exitGate ?? [];
  if (cursor.list === "exit-gate") return [...exitGate];
  const start = cursor.taskInstanceId === null || cursor.taskInstanceId === ENTRY_APPROVAL_TASK_ID
    ? 0
    : stage.actions.findIndex((entry) => entry.id === cursor.taskInstanceId);
  return start < 0 ? null : [...stage.actions.slice(start), ...exitGate];
}

export const startsProcess = (entry: Entry): boolean => /^(agent|script)\.run$/.test(entry.task);

/**
 * Whether finishing the stage from this cursor would start an agent or script process. A cursor
 * past every agent and script step leaves only checks, which start no process. A missing cursor
 * or an unknown cursor task is treated as starting one.
 */
export function remainingWorkStartsProcess(stage: Stage, cursor: Place | null): boolean {
  return (cursor && remainingWork(stage, cursor)?.some(startsProcess)) ?? true;
}
