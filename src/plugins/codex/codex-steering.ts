import { existsSync } from "node:fs";

import { resolveFilesystemPath, resolvePathEnvironment } from "../../core/paths";
import { localBackend } from "../../execution/local";
import { superviseProcess, type SupervisedExit } from "../../execution/supervise";
import type { ExecutionProcess, PreparedExecution } from "../../execution/types";
import { prepareCodexRun, type CodexRoute } from "./routing";
import { acquireScratch, assertNoHostTmpWritableRoots } from "../../isolation/scratch";
import { codexJob } from "./launch";
import { CodexRunnerError, cleanupCodexRun, withCleanupError } from "./codex";
import { EMPTY_USAGE } from "../../runner/result";
import type { SteeringRunInput, SteeringRunResult } from "../../harness/types";

export type CodexSteeringInput = SteeringRunInput;
export type CodexSteeringResult = SteeringRunResult;

interface CodexEvent {
  type?: string;
  thread_id?: string;
  message?: string;
  usage?: {
    input_tokens?: number;
    cached_input_tokens?: number;
    output_tokens?: number;
  };
  item?: {
    type?: string;
    text?: string;
  };
}

const USAGE_LIMIT_PATTERN = /usage limit|rate limit|too many requests|\b429\b|quota/i;
function argumentsFor(input: CodexSteeringInput, extra: string[] = []): string[] {
  const args = [
    "exec",
    "--json",
    "--color",
    "never",
    "--ephemeral",
    "--skip-git-repo-check",
    "-C",
    input.workspace,
  ];
  // Conveyor's wrapper is the only sandbox; its mounts enforce the access mode.
  args.push("--sandbox", "danger-full-access");
  if (input.model) args.push("--model", input.model);
  if (input.effort) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(input.effort)}`);
  }
  if (input.sandbox === "workspace-write") {
    args.push("-c", "sandbox_workspace_write.exclude_slash_tmp=true");
    if (input.writableRoots?.length) args.push("-c", `sandbox_workspace_write.writable_roots=[${input.writableRoots.map((root) => JSON.stringify(root)).join(",")}]`);
  }
  if (input.mcp) {
    args.push(
      "-c",
      `mcp_servers.conveyor.command=${JSON.stringify(input.mcp.command)}`,
      "-c",
      `mcp_servers.conveyor.args=[${input.mcp.args.map((value) => JSON.stringify(value)).join(",")}]`,
      "-c",
      "mcp_servers.conveyor.required=true",
      "-c",
      'mcp_servers.conveyor.default_tools_approval_mode="approve"',
    );
  }
  args.push(...extra, "-");
  return args;
}

async function consumeJsonLines(
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: CodexEvent) => void,
): Promise<{ raw: string; invalidLine: string | null }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let raw = "";
  let invalidLine: string | null = null;
  const consume = (line: string) => {
    if (!line.trim()) return;
    try {
      onEvent(JSON.parse(line) as CodexEvent);
    } catch {
      invalidLine ??= line;
    }
  };
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    raw += chunk;
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) consume(line);
  }
  const tail = buffer + decoder.decode();
  raw += tail;
  consume(tail);
  return { raw, invalidLine };
}

export async function runCodexSteering(
  input: CodexSteeringInput,
): Promise<CodexSteeringResult> {
  const started = performance.now();
  const artifactsDirectory = resolveFilesystemPath(input.artifactsDirectory);
  const workspace = resolveFilesystemPath(input.workspace);
  assertNoHostTmpWritableRoots(input.writableRoots);
  const runInput = {
    ...input,
    artifactsDirectory,
    workspace,
    writableRoots: (input.writableRoots ?? []).filter(existsSync).map(resolveFilesystemPath),
  };
  const scratch = await acquireScratch(input.temporaryDirectory);
  let prepared: PreparedExecution | null = null;
  let route: CodexRoute | undefined;
  let promoteAuth = true;
  let child: ExecutionProcess;
  try {
    const confined = input.filesystem === "scratch";
    const agentWorkspace = confined ? scratch.path : workspace;
    const codex = await prepareCodexRun({ artifactsDirectory, workspace: agentWorkspace, variables: input.env, egress: runInput.egress });
    route = codex.route;
    promoteAuth = codex.promoteAuth;
    const environment = codex.environment;
    environment.TMPDIR = scratch.path;
    const resolvedEnvironment = resolvePathEnvironment(environment);
    const run = runInput.sandbox === "workspace-write"
      ? {
          ...runInput,
          writableRoots: [
            ...runInput.writableRoots,
            resolvedEnvironment.HOME!,
            scratch.path,
          ],
        }
      : runInput;
    prepared = await (input.execution ?? localBackend).agent(codexJob({
      command: input.command,
      environment: resolvedEnvironment,
      artifactsDirectory,
      programVariables: input.programVariables,
      route,
      egress: runInput.egress,
      privateTmp: runInput.sandbox === "danger-full-access",
      filesystem: {
        command: input.command,
        env: resolvedEnvironment,
        workspace: agentWorkspace,
        artifacts: artifactsDirectory,
        home: resolvedEnvironment.HOME!,
        scratch: scratch.path,
        writableGit: runInput.sandbox !== "read-only",
        writable: runInput.sandbox !== "read-only" ? [agentWorkspace, ...runInput.writableRoots] : [],
        runtime: input.mcp ? [input.mcp.command] : [],
      },
      buildArguments: (extra) => argumentsFor({ ...run, workspace: agentWorkspace }, extra),
    }));
    child = prepared.start(input.prompt);
  } catch (error) {
    const cleanupError = await cleanupCodexRun({ artifactsDirectory, execution: prepared, scratch, env: input.env, promoteAuth });
    throw withCleanupError(error, cleanupError);
  }
  let sessionId: string | null = null;
  let summary = "";
  const usage = { ...EMPTY_USAGE };
  const errors: string[] = [];
  const stdout = consumeJsonLines(child.stdout, (event) => {
    input.onEvent?.(event);
    if (event.type === "thread.started" && event.thread_id) sessionId = event.thread_id;
    if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.text) {
      summary = event.item.text;
    }
    if (event.type === "turn.completed" && event.usage) {
      usage.inputTokens += event.usage.input_tokens ?? 0;
      usage.outputTokens += event.usage.output_tokens ?? 0;
      usage.cachedTokens += event.usage.cached_input_tokens ?? 0;
    }
    if (event.type === "error" && event.message) errors.push(event.message);
  });
  const stderrPromise = new Response(child.stderr).text();

  let exit: SupervisedExit;
  let cleanupError: string | undefined;
  try {
    exit = await superviseProcess(child, input);
  } finally {
    cleanupError = await cleanupCodexRun({ artifactsDirectory, execution: prepared, scratch, env: input.env, promoteAuth });
  }
  const { exitCode, timedOut, interrupted } = exit;
  const [{ raw, invalidLine }, stderr] = await Promise.all([stdout, stderrPromise]);
  const detail = [stderr.trim(), ...errors].filter(Boolean).join("\n");

  if (timedOut) {
    throw withCleanupError(new CodexRunnerError(`Codex steering timed out${detail ? `: ${detail}` : ""}`, "timeout", exitCode, stderr), cleanupError);
  }
  if (interrupted) {
    throw withCleanupError(new CodexRunnerError(`Codex steering was interrupted${detail ? `: ${detail}` : ""}`, "interrupted", exitCode, stderr), cleanupError);
  }
  if (exitCode !== 0) {
    const kind = USAGE_LIMIT_PATTERN.test(`${detail}\n${raw}`) ? "usage-limit" : "process";
    throw withCleanupError(new CodexRunnerError(`Codex steering exited with code ${exitCode}${detail ? `: ${detail}` : ""}`, kind, exitCode, stderr), cleanupError);
  }
  if (invalidLine) {
    throw withCleanupError(new CodexRunnerError(`Codex steering emitted invalid JSONL: ${invalidLine}`, "protocol", exitCode, stderr), cleanupError);
  }
  if (!summary.trim()) {
    throw withCleanupError(new CodexRunnerError("Codex steering completed without a final report", "protocol", exitCode, stderr), cleanupError);
  }
  return {
    summary: summary.trim(),
    sessionId,
    usage,
    durationMs: Math.max(0, Math.round(performance.now() - started)),
    exitCode,
    stderr,
    ...(cleanupError ? { cleanupError } : {}),
  };
}
