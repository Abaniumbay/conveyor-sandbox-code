import type { ZodType } from "zod";
import type { ExecutionStore } from "../db/journal";
import type { WaitFor } from "../events/topics";
import { ToolRequestError } from "./errors";
import {
  CAPTURED_KEYS,
  SNAPSHOT_KEYS,
  type CapturedKey,
  type ContextKey,
  type SnapshotKey,
  type TaskContext,
} from "./context";

export type TaskKind = "load" | "check" | "act" | "tool";

export type Route = { retry: true } | { return: string } | { stop: string };

export type TaskResult =
  | { status: "pass"; output?: unknown }
  | { status: "pending"; message: string; after?: number; waitFor?: WaitFor; approval?: { headSha: string }; unlimited?: true }
  | { status: "fail"; message: string; details?: unknown; route?: Route };

export function pass(output?: unknown): TaskResult {
  return output === undefined ? { status: "pass" } : { status: "pass", output };
}

/**
 * Not yet. `after` is when to look again; `waitFor` names the events that should make the task look
 * sooner (a commit's CI, a pull request, an issue), with a fallback deadline from configuration.
 * `approval` makes a gate wait for a person's receipt for that change head instead of polling.
 * `unlimited` waits for something that is not the work's fault, such as a free machine: `wait.timeout` does not end it.
 */
export function pending(message: string, options: { after?: number; waitFor?: WaitFor; approval?: { headSha: string }; unlimited?: true } = {}): TaskResult {
  return {
    status: "pending",
    message,
    ...(options.approval !== undefined ? { approval: options.approval } : {}),
    ...(options.unlimited ? { unlimited: true } : {}),
    ...(options.after !== undefined ? { after: options.after } : {}),
    ...(options.waitFor !== undefined && options.waitFor.topics.length > 0 ? { waitFor: options.waitFor } : {}),
  };
}

export function fail(message: string, options: { details?: unknown; route?: Route } = {}): TaskResult {
  const result: TaskResult = { status: "fail", message };
  if (options.details !== undefined) result.details = options.details;
  if (options.route !== undefined) result.route = options.route;
  return result;
}

/** Thrown by tasks for anything that is not a domain failure. */
/** A stage script reported a temporary failure (exit 75 or `transient: true`): wait and run it again. */
export class TransientScriptError extends Error {
  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "TransientScriptError";
  }
}

export class InfrastructureError extends Error {
  readonly usageLimit?: boolean;
  constructor(message: string, options: { usageLimit?: boolean; cause?: unknown } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "InfrastructureError";
    if (options.usageLimit !== undefined) this.usageLimit = options.usageLimit;
  }
}

export class TaskConfigError extends Error {
  constructor(readonly task: string, message: string) {
    super(`Invalid configuration for task ${task}: ${message}`);
    this.name = "TaskConfigError";
  }
}

export class TaskInputError extends ToolRequestError {
  constructor(readonly task: string, message: string) {
    super(`Invalid input for task ${task}: ${message}`);
    this.name = "TaskInputError";
  }
}

export class InvalidTaskResultError extends Error {
  constructor(readonly task: string, detail: string) {
    super(`Task ${task} returned an invalid result: ${detail}`);
    this.name = "InvalidTaskResultError";
  }
}

export interface TaskArgs<C = unknown, I = unknown, D = unknown> {
  context: Partial<TaskContext>;
  config: C;
  deps: D;
  /** Item whose stage task is executing. */
  issueId?: string;
  /** Fenced execution records available to deterministic stage tasks. */
  journal?: Pick<ExecutionStore, "recordCiGateObservation">;
  instance: { id: string; stage: string; idempotencyKey: string; resumed: boolean };
  input?: I;
  actor?: string;
}

export interface TaskDefinition<C = unknown, I = unknown, D = unknown> {
  name: string;
  kind: TaskKind;
  description: string;
  reads: ContextKey[];
  writes: ContextKey[];
  invalidates: SnapshotKey[];
  /** Validates the stage `with` block. */
  config?: ZodType<C>;
  /** Validates tool input (tools only). */
  input?: ZodType<I>;
  defaultWait?: { timeoutMs: number | null; pollMs: number };
  checkpoint?: { name: "ciPassed" | "reviewPassed" | "qualityPassed"; scope: "task" | "gate" };
  /** Checks only: a failure here is repaired by the stage's own non-agent actions on the next round, so it is not the agent's to fix. */
  repairedByActions?: boolean;
  /** Checks only: permits an idempotent refresh of a derived external projection after verification. */
  refreshesProjection?: true;
  /** Checks only: permits reading an authoritative external source without making writes. */
  observesExternal?: true;
  /** Checks only: permits asking an external system once, idempotently, to redo work it lost (a cancelled CI run), without writing context. */
  requestsRerun?: true;
  /** Tools only: whether the tool changes external state. */
  mutating?: boolean;
  /** Tools only: false when the tool is state-idempotent (upsert/delete), so the dispatcher runs every call instead of replaying a journaled response. */
  journal?: boolean;
  /**
   * A property rather than a method, so the dependencies are checked contravariantly: a task that
   * declares narrow dependencies accepts any value that has at least those fields.
   */
  run: (args: TaskArgs<C, I, D>) => TaskResult | Promise<TaskResult>;
}

/** A named set of tasks that share one dependency type: the ports the group declares it uses. */
export interface TaskGroup<D = unknown> {
  name: string;
  definitions: TaskDefinition<any, any, D>[];
}

const isSnapshotKey = (key: string): key is SnapshotKey => (SNAPSHOT_KEYS as readonly string[]).includes(key);
const isCapturedKey = (key: string): key is CapturedKey => (CAPTURED_KEYS as readonly string[]).includes(key);

export function defineGroup<D>(group: string, definitions: TaskDefinition<any, any, D>[]): TaskGroup<D> {
  const pattern = new RegExp(`^${group.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.[a-z][a-zA-Z0-9]*$`);
  for (const def of definitions) {
    const where = `Task ${def.name}`;
    if (!pattern.test(def.name)) {
      throw new Error(`Task name "${def.name}" must be ${group}.<camelCase>`);
    }
    if (def.kind === "tool" && !def.input) {
      throw new Error(`${where}: a tool must define an input schema`);
    }
    if (def.kind === "load") {
      if (def.writes.length !== 1) throw new Error(`${where}: a load must write exactly one snapshot key`);
      if (!isSnapshotKey(def.writes[0]!)) {
        throw new Error(`${where}: a load must write a snapshot key (${SNAPSHOT_KEYS.join(", ")})`);
      }
    }
    if (def.kind === "check" && (def.writes.length > 0 || def.invalidates.length > 0)) {
      throw new Error(`${where}: a check must not write or invalidate anything`);
    }
    if (def.refreshesProjection && def.kind !== "check") {
      throw new Error(`${where}: only a check may refresh a projection`);
    }
    if (def.observesExternal && def.kind !== "check") {
      throw new Error(`${where}: only a check may observe external state`);
    }
    if (def.requestsRerun && def.kind !== "check") {
      throw new Error(`${where}: only a check may request a rerun`);
    }
    if (def.kind === "act") {
      const bad = def.writes.filter((key) => !isCapturedKey(key));
      if (bad.length > 0) {
        throw new Error(`${where}: an act may write only captured keys (${CAPTURED_KEYS.join(", ")}), not ${bad.join(", ")}`);
      }
    }
  }
  return { name: group, definitions };
}

export class TaskRegistry {
  private readonly byName = new Map<string, TaskDefinition<any, any, any>>();
  private readonly loaders = new Map<SnapshotKey, TaskDefinition<any, any, any>>();

  register<D>(group: TaskGroup<D>): void {
    for (const def of group.definitions) {
      if (this.byName.has(def.name)) throw new Error(`Duplicate task name ${def.name}`);
      if (def.kind === "load") {
        const key = def.writes[0] as SnapshotKey;
        const existing = this.loaders.get(key);
        if (existing) throw new Error(`Two loaders for ${key}: ${existing.name} and ${def.name}`);
        this.loaders.set(key, def);
      }
      this.byName.set(def.name, def);
    }
  }

  get(name: string): TaskDefinition<any, any, any> | undefined {
    return this.byName.get(name);
  }

  require(name: string): TaskDefinition<any, any, any> {
    const def = this.byName.get(name);
    if (!def) throw new Error(`Unknown task ${name}`);
    return def;
  }

  list(kind?: TaskKind): TaskDefinition<any, any, any>[] {
    const all = [...this.byName.values()];
    return kind ? all.filter((def) => def.kind === kind) : all;
  }

  loaderFor(key: SnapshotKey): TaskDefinition<any, any, any> | undefined {
    return this.loaders.get(key);
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

function validateResult(task: string, result: unknown): TaskResult {
  const bad = (detail: string) => new InvalidTaskResultError(task, detail);
  if (!result || typeof result !== "object") throw bad("not an object");
  const r = result as Record<string, unknown>;
  if (r.status === "pass") return result as TaskResult;
  if (r.status === "pending") {
    if (typeof r.message !== "string") throw bad("pending needs a message");
    if (r.after !== undefined && typeof r.after !== "number") throw bad("pending.after must be a number");
    const approval = r.approval as { headSha?: unknown } | undefined;
    if (approval !== undefined && (typeof approval !== "object" || approval === null || typeof approval.headSha !== "string" || approval.headSha === "")) {
      throw bad("pending.approval must be { headSha }");
    }
    return result as TaskResult;
  }
  if (r.status === "fail") {
    if (typeof r.message !== "string") throw bad("fail needs a message");
    if (r.route !== undefined) {
      const route = r.route as Record<string, unknown> | null;
      const ok =
        !!route &&
        typeof route === "object" &&
        ((route.retry === true && Object.keys(route).length === 1) ||
          (typeof route.return === "string" && Object.keys(route).length === 1) ||
          (typeof route.stop === "string" && Object.keys(route).length === 1));
      if (!ok) throw bad("fail.route must be { retry: true }, { return } or { stop }");
    }
    return result as TaskResult;
  }
  throw bad(`unknown status ${String(r.status)}`);
}

/**
 * Runs one task. Thrown errors propagate unchanged and are infrastructure
 * errors; domain outcomes are returned as a TaskResult.
 */
export async function runTask<C, I, D>(
  definition: TaskDefinition<C, I, D>,
  args: TaskArgs<unknown, I, D>,
): Promise<TaskResult> {
  let config = args.config as C;
  if (definition.config) {
    const parsed = definition.config.safeParse(args.config ?? {});
    if (!parsed.success) throw new TaskConfigError(definition.name, parsed.error.message);
    config = parsed.data;
  }
  let input = args.input;
  if (definition.input) {
    const parsed = definition.input.safeParse(args.input ?? {});
    if (!parsed.success) throw new TaskInputError(definition.name, parsed.error.message);
    input = parsed.data;
  }
  const source = args.context as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of definition.reads) {
    if (source[key] !== undefined) picked[key] = source[key];
  }
  const context = deepFreeze(structuredClone(picked)) as Partial<TaskContext>;
  const isCheck = definition.kind === "check";
  const result = await definition.run({
    ...args,
    ...(input === undefined ? {} : { input }),
    context,
    config,
    // Pure checks have no task dependencies. The explicit exceptions make no task-context
    // writes: one refreshes a derived projection, one observes an external authority and one asks for a rerun.
    deps: (isCheck && !definition.refreshesProjection && !definition.observesExternal && !definition.requestsRerun ? undefined : args.deps) as D,
    instance: args.instance,
  });
  return validateResult(definition.name, result);
}
