import { producerResultSchema, EMPTY_USAGE, UNAVAILABLE_COST, type RunEnvelope } from "./result";
import { resolveFilesystemPath, resolvePathEnvironment } from "../core/paths";
import { localBackend } from "../execution/local";
import { superviseProcess, type SupervisionLimits } from "../execution/supervise";
import type { ExecutionBackend, ExecutionProcess } from "../execution/types";

export interface JsonProcessInput {
  command: string[];
  cwd: string;
  input: unknown;
  /** The process's environment, exactly: nothing is inherited from the service. */
  env: Record<string, string>;
  timeoutMs?: number;
  interruptGraceMs?: number;
  signal?: AbortSignal;
  /** Where the process runs; absent: on this host. */
  execution?: ExecutionBackend;
}

export class RunnerProcessError extends Error {
  override readonly name = "RunnerProcessError";

  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly stderr: string,
    /** What the process wrote to stdout before it exited non-zero. */
    readonly stdout: string = "",
  ) {
    super(message);
  }
}

export class RunnerProtocolError extends Error {
  override readonly name = "RunnerProtocolError";

  constructor(message: string, readonly stdout: string) {
    super(message);
  }
}

function processErrorMessage(prefix: string, stderr: string): string {
  const detail = stderr.trim();
  return detail.length > 0 ? `${prefix}: ${detail}` : prefix;
}

export interface ProcessOutput {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
}

/** Canonicalize the filesystem references in the standard script-run context. */
export function resolveProcessInput(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const resolved = { ...(input as Record<string, unknown>) };
  if (typeof resolved.workspace === "string") {
    resolved.workspace = resolveFilesystemPath(resolved.workspace);
  } else if (resolved.workspace && typeof resolved.workspace === "object" && !Array.isArray(resolved.workspace)) {
    const workspace = { ...(resolved.workspace as Record<string, unknown>) };
    if (typeof workspace.path === "string") workspace.path = resolveFilesystemPath(workspace.path);
    resolved.workspace = workspace;
  }
  if (resolved.repository && typeof resolved.repository === "object" && !Array.isArray(resolved.repository)) {
    const repository = { ...(resolved.repository as Record<string, unknown>) };
    if (typeof repository.folder === "string") repository.folder = resolveFilesystemPath(repository.folder);
    resolved.repository = repository;
  }
  return resolved;
}

/** Collects a started process's output; a timeout, interrupt or non-zero exit throws RunnerProcessError. */
export async function collectProcess(started: ExecutionProcess, limits: SupervisionLimits): Promise<ProcessOutput> {
  const startedAt = performance.now();
  const output = Promise.all([new Response(started.stdout).text(), new Response(started.stderr).text()]);
  // A descendant can hold the pipes open after the process ended, so the output decides when the process is done.
  const { exitCode, timedOut, interrupted } = await superviseProcess(started, limits, output);
  const [stdout, stderr] = await output;
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));

  if (timedOut) throw new RunnerProcessError(processErrorMessage(`process timed out after ${limits.timeoutMs}ms`, stderr), exitCode, stderr);
  if (interrupted) throw new RunnerProcessError(processErrorMessage("process was interrupted", stderr), exitCode, stderr);
  if (exitCode !== 0) throw new RunnerProcessError(processErrorMessage(`process exited with code ${exitCode}`, stderr), exitCode, stderr, stdout);
  return { stdout, stderr, exitCode, durationMs };
}

/** Runs a command, unconfined, with the JSON input on stdin; a timeout, interrupt or non-zero exit throws RunnerProcessError. */
export async function runProcess(input: JsonProcessInput): Promise<ProcessOutput> {
  if (input.command.length === 0) throw new Error("runner command cannot be empty");
  const prepared = await (input.execution ?? localBackend).script({
    confinement: "host",
    command: input.command,
    workingDirectory: resolveFilesystemPath(input.cwd),
    environment: resolvePathEnvironment(input.env),
  });
  try {
    return await collectProcess(prepared.start(JSON.stringify(resolveProcessInput(input.input))), input);
  } finally {
    await prepared.close();
  }
}

export async function runJsonProcess(input: JsonProcessInput): Promise<RunEnvelope> {
  const { stdout, stderr, exitCode, durationMs } = await runProcess(input);
  let decoded: unknown;
  try {
    decoded = JSON.parse(stdout);
  } catch (error) {
    throw new RunnerProtocolError(
      `runner stdout must contain exactly one JSON object: ${error instanceof Error ? error.message : String(error)}`,
      stdout,
    );
  }
  const parsed = producerResultSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new RunnerProtocolError(
      `runner result is invalid: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "result"}: ${issue.message}`)
        .join("; ")}`,
      stdout,
    );
  }

  const result = parsed.data;
  return {
    stageResult: {
      outcome: result.outcome,
      status: result.status,
      summary: result.summary,
      reason: result.reason,
      metrics: result.metrics,
    },
    sessionId: result.sessionId ?? null,
    usage: result.usage ?? { ...EMPTY_USAGE },
    cost: result.cost ?? { ...UNAVAILABLE_COST },
    durationMs,
    exitCode,
    artifacts: result.artifacts,
    stderr,
  };
}
