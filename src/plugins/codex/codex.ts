import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

import { resolveFilesystemPath, resolvePathEnvironment } from "../../core/paths";
import { localBackend } from "../../execution/local";
import { superviseProcess, type SupervisedExit } from "../../execution/supervise";
import type { ExecutionBackend, ExecutionProcess, PreparedExecution } from "../../execution/types";
import { cleanupSanitizedHome } from "../../isolation/environment";
import { serviceCodexHome, syncCodexHome } from "./home";
import { acquireScratch, assertNoHostTmpWritableRoots, type ScratchDirectory } from "../../isolation/scratch";
import type { EgressInput } from "../../isolation/run-network";
import { assertContainerStarted, removalFailure, type AgentContainer } from "../../isolation/agent-container";
import { CODEX_CONTROL_PLANE_HOSTS, codexJob } from "./launch";
import { prepareCodexRun, type CodexRoutingSeams } from "./routing";
import { log } from "../../log/logger";
import {
  EMPTY_USAGE,
  UNAVAILABLE_COST,
  producerResultSchema,
  type RunEnvelope,
} from "../../runner/result";
import { writeOutputSchema } from "../../runner/output-schemas";
import { sandboxSetupError } from "../../runner/sandbox-failure";
import type { HarnessMcpConfiguration } from "../../harness/types";

export type CodexMcpConfiguration = HarnessMcpConfiguration;

export interface CodexRunInput {
  command: string;
  workspace: string;
  artifactsDirectory: string;
  prompt: string;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  automaticApprovals: boolean;
  mcp: CodexMcpConfiguration;
  /** The run's variables, exactly; absent: the root default's from the service. */
  env?: Record<string, string>;
  /** Variables of `env` for Codex itself, kept out of the commands it runs. */
  programVariables?: readonly string[];
  timeoutMs?: number;
  interruptGraceMs?: number;
  signal?: AbortSignal;
  /** Where the process starts; absent: on this host. */
  execution?: ExecutionBackend;
  onEvent?: (event: unknown) => void;
  /** Keep the session on disk so it can be resumed later (the default run is ephemeral). */
  persistSession?: boolean;
  /** Continue this session with `codex exec resume` instead of starting a new one. */
  resumeSessionId?: string;
  /**
   * Network isolation: when set, codex runs inside a network-less sandbox whose only exits are the
   * allowlisted proxies. Absent means the legacy behaviour (sanitized environment only).
   */
  egress?: EgressInput;
  /** Set: Codex starts in a container from the run's image, never in Bubblewrap. */
  container?: AgentContainer;
  /** Live web search, plus network for the agent's commands under workspace-write. */
  network?: boolean;
  /** Directories outside the workspace that the agent's commands may write (workspace-write only). */
  writableRoots?: string[];
  /** Read-only SDK and toolchain directories (confined runs only). */
  toolchainPaths?: string[];
  /** Persistent item scratch, or omitted for disposable runner-owned scratch. */
  temporaryDirectory?: string;
  /** Extra Codex settings, each passed as `-c key=value`. */
  config?: Record<string, CodexConfigValue>;
  /** MCP servers beside Conveyor's own. They are optional: one that fails to start does not fail the run. */
  mcpServers?: Record<string, CodexMcpServer>;
  /** Test seams for the credential relay's upstreams and token endpoint. */
  routing?: CodexRoutingSeams;
}

export type CodexConfigValue = string | number | boolean;

export interface CodexMcpServer {
  command: string;
  args: string[];
  env: Record<string, string>;
  startupTimeoutSec?: number;
  enabledTools?: string[];
}

export { CODEX_CONTROL_PLANE_HOSTS };

export type CodexErrorKind =
  | "usage-limit"
  | "sandbox"
  | "process"
  | "protocol"
  | "invalid-result"
  | "timeout"
  | "interrupted";

export class CodexRunnerError extends Error {
  override readonly name = "CodexRunnerError";
  /** A non-fatal teardown failure that occurred after the Codex process stopped. */
  cleanupError?: string;
  /** The session that produced an invalid result, so the same session can be asked to correct it. */
  sessionId?: string;

  constructor(
    message: string,
    readonly kind: CodexErrorKind,
    readonly exitCode: number | null,
    readonly stderr: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Completes every resource cleanup, retaining failures for the completed run's result or log. */
export async function cleanupCodexRun(options: {
  artifactsDirectory: string;
  execution: Pick<PreparedExecution, "close"> | null;
  scratch: Pick<ScratchDirectory, "cleanup">;
  /** The caller's environment overrides, which can relocate the service's Codex home. */
  env?: Record<string, string> | undefined;
  /** False for a routed run, whose private login record is a placeholder that must not replace the host's. */
  promoteAuth?: boolean;
  /** The session the run resumed. */
  resumeSessionId?: string | undefined;
}): Promise<string | undefined> {
  const failures: string[] = [];
  for (const [name, cleanup] of [
    ["network", () => options.execution?.close()],
    ["scratch", () => options.scratch.cleanup()],
    ["codex home", () => syncCodexHome({
      privateHome: path.join(path.resolve(options.artifactsDirectory), "home", ".codex"),
      serviceHome: serviceCodexHome(options.env),
      promoteAuth: options.promoteAuth ?? true,
      resumeSessionId: options.resumeSessionId,
    })],
    ["private home", () => cleanupSanitizedHome(options.artifactsDirectory)],
  ] as const) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (!failures.length) return undefined;

  const cleanupError = failures.join("; ");
  log.error("Codex run cleanup failed", { artifactsDirectory: options.artifactsDirectory, cleanupError });
  return cleanupError;
}

/** Keeps the primary run failure intact while exposing a secondary teardown failure. */
export function withCleanupError<T>(error: T, cleanupError: string | undefined): T {
  if (!cleanupError || !error || (typeof error !== "object" && typeof error !== "function")) return error;
  try {
    Object.assign(error as object, { cleanupError });
  } catch {
    // A frozen third-party error still has its cleanup failure recorded in the service log.
  }
  return error;
}

interface CodexEvent {
  type?: string;
  thread_id?: string;
  usage?: {
    input_tokens?: number;
    cached_input_tokens?: number;
    output_tokens?: number;
  };
  message?: string;
  item?: { type?: string; aggregated_output?: unknown; exit_code?: number | null; status?: string };
}

const USAGE_LIMIT_PATTERN = /usage limit|rate limit|too many requests|\b429\b|quota/i;
function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlArray(values: readonly string[]): string {
  return `[${values.map(tomlString).join(",")}]`;
}

function tomlValue(value: CodexConfigValue): string {
  return typeof value === "string" ? tomlString(value) : String(value);
}

function tomlInlineTable(values: Record<string, string>): string {
  return `{${Object.entries(values).map(([key, value]) => `${key}=${tomlString(value)}`).join(",")}}`;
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

  const consume = (line: string): void => {
    if (line.trim().length === 0) return;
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

// Web search runs on the model side, so a read-only agent can have it too. Network for commands and
// extra writable roots are workspace-write settings; read-only has neither.
function accessArguments(input: CodexRunInput): string[] {
  // What commands may not inherit (CODEX_HOME, the harness's own variables) comes with the launch.
  const args: string[] = [];
  if (input.network) args.push("-c", `web_search=${tomlString("live")}`);
  if (input.sandbox !== "workspace-write") return args;
  args.push("-c", "sandbox_workspace_write.exclude_slash_tmp=true");
  if (input.network) args.push("-c", "sandbox_workspace_write.network_access=true");
  if (input.writableRoots?.length) args.push("-c", `sandbox_workspace_write.writable_roots=${tomlArray(input.writableRoots)}`);
  return args;
}

function configArguments(input: CodexRunInput): string[] {
  if (Object.hasOwn(input.config ?? {}, "sandbox_workspace_write.writable_roots")) {
    throw new Error("sandbox_workspace_write.writable_roots must be configured through agent writable roots");
  }
  return Object.entries(input.config ?? {}).flatMap(([key, value]) => ["-c", `${key}=${tomlValue(value)}`]);
}

/** Writes the configured servers' environment into the private Codex home's `config.toml`, which a container reads in place of `-c` arguments. */
async function writeServerEnvironment(codexHome: string, servers: CodexRunInput["mcpServers"]): Promise<void> {
  const lines = Object.entries(servers ?? {})
    .filter(([, server]) => Object.keys(server.env).length > 0)
    .map(([name, server]) => `mcp_servers.${name}.env = ${tomlInlineTable(resolvePathEnvironment(server.env))}\n`);
  if (lines.length > 0) await writeFile(path.join(codexHome, "config.toml"), lines.join(""), { mode: 0o600 });
}

function mcpArguments(input: CodexRunInput): string[] {
  const args = [
    "-c",
    `mcp_servers.conveyor.command=${tomlString(input.mcp.command)}`,
    "-c",
    `mcp_servers.conveyor.args=${tomlArray(input.mcp.args)}`,
    "-c",
    "mcp_servers.conveyor.required=true",
    "-c",
    'mcp_servers.conveyor.default_tools_approval_mode="approve"',
  ];
  for (const [name, server] of Object.entries(input.mcpServers ?? {})) {
    const key = `mcp_servers.${name}`;
    args.push("-c", `${key}.command=${tomlString(server.command)}`, "-c", `${key}.args=${tomlArray(server.args)}`);
    if (Object.keys(server.env).length > 0 && !input.container) args.push("-c", `${key}.env=${tomlInlineTable(resolvePathEnvironment(server.env))}`);
    if (server.startupTimeoutSec !== undefined) args.push("-c", `${key}.startup_timeout_sec=${server.startupTimeoutSec}`);
    if (server.enabledTools) args.push("-c", `${key}.enabled_tools=${tomlArray(server.enabledTools)}`);
    args.push("-c", `${key}.default_tools_approval_mode="approve"`);
  }
  return args;
}

// Conveyor's wrapper is always Codex's only sandbox: Codex never starts a nested namespace, and the
// configured access mode is enforced by the wrapper's mounts.
const CODEX_SANDBOX_MODE = "danger-full-access";

// `codex exec resume` rejects -C, --color, --sandbox and --approve-for-me, so a resumed run
// takes the working directory from the spawn cwd and the sandbox and approvals from -c overrides.
function resumeArguments(input: CodexRunInput, sessionId: string, outputFile: string, schemaFile: string, extra: string[]): string[] {
  const args = ["exec", "resume", "--json", "--output-schema", schemaFile, "-o", outputFile];
  args.push("-c", `sandbox_mode=${tomlString(CODEX_SANDBOX_MODE)}`);
  if (input.model) args.push("--model", input.model);
  if (input.effort) args.push("-c", `model_reasoning_effort=${tomlString(input.effort)}`);
  // Access settings follow user configuration so a config entry cannot reopen host /tmp.
  args.push(...configArguments(input), ...accessArguments(input), ...extra, ...mcpArguments(input), sessionId, "-");
  return args;
}

function buildArguments(input: CodexRunInput, outputFile: string, schemaFile: string, extra: string[] = []): string[] {
  if (input.resumeSessionId) return resumeArguments(input, input.resumeSessionId, outputFile, schemaFile, extra);
  const args = ["exec", "--json", "--color", "never"];
  if (!input.persistSession) args.push("--ephemeral");
  args.push("-C", input.workspace, "--output-schema", schemaFile, "-o", outputFile);
  args.push("--sandbox", CODEX_SANDBOX_MODE);
  if (input.model) args.push("--model", input.model);
  if (input.effort) {
    args.push("-c", `model_reasoning_effort=${tomlString(input.effort)}`);
  }
  // Access settings follow user configuration so a config entry cannot reopen host /tmp.
  args.push(...configArguments(input), ...accessArguments(input), ...extra, ...mcpArguments(input), "-");
  return args;
}

export async function runCodex(input: CodexRunInput): Promise<RunEnvelope> {
  await mkdir(input.artifactsDirectory, { recursive: true });
  const artifactsDirectory = resolveFilesystemPath(input.artifactsDirectory);
  const workspace = resolveFilesystemPath(input.workspace);
  assertNoHostTmpWritableRoots(input.writableRoots);
  const runInput = {
    ...input,
    artifactsDirectory,
    workspace,
    writableRoots: (input.writableRoots ?? []).filter(existsSync).map(resolveFilesystemPath),
  };
  // The container sees none of the artifacts directory: the result is written to a directory of its own that is mounted.
  const outputDirectory = input.container ? path.join(artifactsDirectory, "container-output") : artifactsDirectory;
  if (input.container) await mkdir(outputDirectory, { recursive: true });
  const outputFile = path.join(
    outputDirectory,
    `codex-result-${randomUUID()}.json`,
  );
  const schemaFile = await writeOutputSchema(artifactsDirectory, "producer");
  const startedAt = performance.now();
  let prepared: PreparedExecution | null = null;
  let child: ExecutionProcess;
  let promoteAuth = true;
  const scratch = await acquireScratch(input.temporaryDirectory);
  try {
    // A container's network is the run network's holder: without a policy it only has empty allowlists, and the relay still hosts the login.
    const egress = runInput.egress ?? (input.container ? { httpsHosts: [] } : undefined);
    const { route, environment, promoteAuth: promote } = await prepareCodexRun({ artifactsDirectory, workspace, variables: input.env, egress, seams: input.routing, resumeSessionId: input.resumeSessionId, containerized: Boolean(input.container) });
    // Server environment values reach the container through the private home's configuration, never the engine's arguments.
    if (input.container) await writeServerEnvironment(environment.CODEX_HOME!, input.mcpServers);
    promoteAuth = promote;
    environment.TMPDIR = scratch.path;
    const resolvedEnvironment = resolvePathEnvironment(environment);
    // Tools keep their state under HOME, so a run that may write must be able to write its own.
    const run = runInput.sandbox === "workspace-write"
      ? { ...runInput, writableRoots: [...runInput.writableRoots, resolvedEnvironment.HOME!, scratch.path] }
      : runInput;
    prepared = await (input.execution ?? localBackend).agent(codexJob({
      command: input.command,
      environment: resolvedEnvironment,
      artifactsDirectory,
      programVariables: input.programVariables,
      route,
      egress,
      privateTmp: !input.container && runInput.sandbox === "danger-full-access",
      container: input.container,
      filesystem: {
        command: input.command,
        env: resolvedEnvironment,
        workspace,
        artifacts: artifactsDirectory,
        home: resolvedEnvironment.HOME!,
        scratch: scratch.path,
        writableGit: runInput.sandbox !== "read-only",
        writable: runInput.sandbox !== "read-only" ? [workspace, ...runInput.writableRoots] : [],
        // A container is given the schema it reads and the directory it writes its result to.
        ...(input.container ? { readable: [schemaFile], resultDirectory: outputDirectory } : {}),
        runtime: [input.mcp.command, ...Object.values(input.mcpServers ?? {}).map((server) => server.command)],
        ...(input.toolchainPaths?.length ? { toolchain: input.toolchainPaths } : {}),
      },
      buildArguments: (extra) => buildArguments(run, outputFile, schemaFile, extra),
    }));
    // Interrupted while the network was being set up: the harness never starts.
    if (input.signal?.aborted) throw new CodexRunnerError("Codex was interrupted before it started", "interrupted", null, "");
    child = prepared.start(input.prompt);
  } catch (error) {
    const cleanupError = await cleanupCodexRun({ artifactsDirectory, execution: prepared, scratch, env: input.env, promoteAuth, resumeSessionId: input.resumeSessionId });
    throw withCleanupError(error, cleanupError);
  }
  let sessionId: string | null = null;
  const usage = { ...EMPTY_USAGE };
  const messages: string[] = [];
  let sandboxError: string | null = null;
  const stdoutPromise = consumeJsonLines(child.stdout, (event) => {
    input.onEvent?.(event);
    if (event.type === "thread.started" && event.thread_id) {
      sessionId = event.thread_id;
    }
    if (event.type === "turn.completed" && event.usage) {
      usage.inputTokens += event.usage.input_tokens ?? 0;
      usage.outputTokens += event.usage.output_tokens ?? 0;
      usage.cachedTokens += event.usage.cached_input_tokens ?? 0;
    }
    if (event.type === "error" && event.message) messages.push(event.message);
    // Only a failed command can be a sandbox that did not start; output of a succeeding command is just text.
    if (event.type === "item.completed" && event.item?.type === "command_execution" && event.item.exit_code !== 0) {
      sandboxError ??= sandboxSetupError(event.item.aggregated_output);
    }
  });
  const stderrPromise = new Response(child.stderr).text();

  let exit: SupervisedExit;
  let cleanupError: string | undefined;
  let removal: Error | undefined;
  try {
    exit = await superviseProcess(child, input);
  } finally {
    removal = await removalFailure(prepared);
    cleanupError = await cleanupCodexRun({ artifactsDirectory, execution: prepared, scratch, env: input.env, promoteAuth, resumeSessionId: input.resumeSessionId });
  }
  const { exitCode, timedOut, interrupted } = exit;
  // A container that may still run must not look finished: its removal failure is the run's failure.
  if (removal) throw withCleanupError(removal, cleanupError);
  const [{ raw, invalidLine }, stderr] = await Promise.all([
    stdoutPromise,
    stderrPromise,
  ]);
  const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
  const failureDetail = [stderr.trim(), ...messages].filter(Boolean).join("\n");

  // A container that could not start is an infrastructure error, not a harness that ran and failed.
  assertContainerStarted(prepared.container, { exitCode, timedOut, interrupted, output: raw.trim(), stderr }, (error) => withCleanupError(error, cleanupError));
  if (timedOut) {
    throw withCleanupError(new CodexRunnerError(
      `Codex timed out after ${input.timeoutMs}ms${failureDetail ? `: ${failureDetail}` : ""}`,
      "timeout",
      exitCode,
      stderr,
    ), cleanupError);
  }
  if (interrupted) {
    throw withCleanupError(new CodexRunnerError(
      `Codex was interrupted${failureDetail ? `: ${failureDetail}` : ""}`,
      "interrupted",
      exitCode,
      stderr,
    ), cleanupError);
  }
  if (sandboxError) {
    throw withCleanupError(new CodexRunnerError(
      `Codex sandbox could not start commands: ${sandboxError}`,
      "sandbox",
      exitCode,
      stderr,
    ), cleanupError);
  }
  if (exitCode !== 0) {
    const kind = USAGE_LIMIT_PATTERN.test(`${failureDetail}\n${raw}`)
      ? "usage-limit"
      : "process";
    throw withCleanupError(new CodexRunnerError(
      `Codex exited with code ${exitCode}${failureDetail ? `: ${failureDetail}` : ""}`,
      kind,
      exitCode,
      stderr,
    ), cleanupError);
  }
  if (invalidLine) {
    throw withCleanupError(new CodexRunnerError(
      `Codex emitted invalid JSONL: ${invalidLine}`,
      "protocol",
      exitCode,
      stderr,
    ), cleanupError);
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(await readFile(outputFile, "utf8"));
  } catch (error) {
    throw withCleanupError(new CodexRunnerError(
      `Codex did not produce valid structured output: ${error instanceof Error ? error.message : String(error)}`,
      "protocol",
      exitCode,
      stderr,
      { cause: error },
    ), cleanupError);
  }
  const parsed = producerResultSchema.safeParse(decoded);
  if (!parsed.success) {
    throw withCleanupError(Object.assign(new CodexRunnerError(
      `Codex structured output failed validation: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".") || "result"}: ${issue.message}`)
        .join("; ")}`,
      "invalid-result",
      exitCode,
      stderr,
    ), { sessionId: sessionId ?? undefined }), cleanupError);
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
    sessionId,
    usage,
    cost: { ...UNAVAILABLE_COST },
    durationMs,
    exitCode,
    artifacts: result.artifacts,
    stderr,
    ...(cleanupError ? { cleanupError } : {}),
  };
}
