import { afterAll, describe, expect, test } from "bun:test";
import { defaultRunVariables } from "../../src/isolation/run-environment";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { bwrapUnavailableReason } from "../support/bwrap";
import type { ConveyorConfig } from "../../src/config/load";
import { ConveyorStore } from "../../src/db/store";
import type { Harness, HarnessRunInput } from "../../src/harness/types";
import { codexProfile } from "../../src/plugins/codex/profile";
import { ClaudeCodeRunnerError } from "../../src/plugins/claude-code/claude-code";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { ReviewFindings } from "../../src/db/review-findings";
import { ItemTodos } from "../../src/db/todos";
import { EMPTY_USAGE, UNAVAILABLE_COST, type RunEnvelope } from "../../src/runner/result";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { HarnessResumeInput, TaskContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { parseManagedSections, upsertManagedSection, type ManagedSectionName } from "../../src/source/managed-sections";
import { WorkspaceError } from "../../src/workspace/manager";
import { load as loadLevels, type Levels } from "../config/mcp-servers-fixture";
import { load as loadAccess, type Levels as AccessLevels } from "../config/run-access-fixture";

const directories: string[] = [];
afterAll(async () => {
  await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const registry = createTaskRegistry();
type Call = HarnessRunInput & HarnessResumeInput;
type Behaviour = (call: Call, runId: string, store: ConveyorStore) => Partial<RunEnvelope["stageResult"]> & { sessionId?: string | null };

let usage: RunEnvelope["usage"] = { ...EMPTY_USAGE };
const envelope = (over: ReturnType<Behaviour>): RunEnvelope => ({
  stageResult: { outcome: "success", status: "done", summary: "All done", reason: null, metrics: {}, ...over },
  sessionId: over.sessionId === undefined ? "sess-1" : over.sessionId,
  usage: { ...usage }, cost: { ...UNAVAILABLE_COST }, durationMs: 5, exitCode: 0, artifacts: [], stderr: "",
});

async function world(options: { sessionResume?: boolean; noWorkspace?: boolean; createFails?: Error } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-agent-"));
  directories.push(root);
  const store = await ConveyorStore.open(path.join(root, "db.sqlite"));
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
  store.upsertIssue({
    id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "Fix it", body: "Body",
    sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  const enrollment = store.activateEnrollment("i1");
  const workspace = path.join(root, "ws");
  await mkdir(workspace);
  if (!options.noWorkspace) store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: workspace, branch: "conveyor/7", status: "active" });
  const managerCalls: Array<{ op: string; input: Record<string, unknown> }> = [];
  const workspaces = {
    create: async (input: Record<string, unknown>) => {
      if (options.createFails) throw options.createFails;
      managerCalls.push({ op: "create", input });
      const created = path.join(root, "created");
      await mkdir(created, { recursive: true });
      return { path: created, branch: "conveyor/7-fix-it" };
    },
    restore: async (input: Record<string, unknown>) => { managerCalls.push({ op: "restore", input }); await mkdir(input.workspacePath as string, { recursive: true }); },
    ensureScratch: async (workspacePath: string) => { await mkdir(`${workspacePath}.tmp`, { recursive: true }); },
    remove: async () => {},
  };
  const instructions = path.join(root, "kaveh.md");
  await writeFile(instructions, "You are Kaveh.");
  const config = {
    hash: "cfg",
    root: path.join(root, "conveyor-root"),
    settings: {
      database: path.join(root, "state", "db.sqlite"), logs: path.join(root, "state", "logs"),
      workspaces: path.join(root, "state", "workspaces"), artifacts: path.join(root, "artifacts"),
      interruptGraceMs: 100, agentRunTokenWarning: 15_000_000,
    },
    repositories: {
      repo: { folder: path.join(root, "repo-folder"), pipeline: "repo" },
      other: { folder: path.join(root, "other-folder"), pipeline: "other" },
    },
    pipelines: {
      repo: { stages: [{ id: "implementation", actions: [], settings: {} }, { id: "review", actions: [], settings: {} }] },
      other: { stages: [{ id: "implementation", actions: [], settings: {} }] },
    },
    web: { listen: "127.0.0.1:4310" },
    agents: {
      kaveh: { runner: "codex", instructions, tasks: ["agent.reportProgress"], name: "Kaveh", title: "Implementer", workspaceAccess: "write" },
      shirin: { runner: "codex", instructions, tasks: ["agent.reportProgress"], name: "Shirin", title: "Reviewer", workspaceAccess: "read-only" },
    },
    runners: { codex: { type: "codex", command: "codex", sandbox: "workspace-write", automaticApprovals: true } },
  } as unknown as ConveyorConfig;

  const calls: Call[] = [];
  const leases: Array<{ runId: string; allowedTools: readonly string[]; toolNameGuidance: unknown; closed: boolean }> = [];
  let behaviour: Behaviour = () => ({});
  const harness: Harness = {
    id: "fake",
    capabilities: { sessionResume: options.sessionResume ?? true },
    profile: codexProfile,
    async run(input) {
      calls.push(input);
      return envelope(behaviour(input, leases.at(-1)!.runId, store));
    },
  };
  const controller = new AbortController();
  const deps = {
    store, config, items: {} as never, git: {} as never, workspaces,
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" },
    issueId: "i1", sourceGuidance: "GUIDE", signal: controller.signal,
    harnesses: { codex: harness },
    delivery: async () => ({ pullRequest: null, checks: [] }),
    mcp: {
      create: async (input: { runId: string; allowedTools: readonly string[]; toolNameGuidance?: unknown }) => {
        const lease = { runId: input.runId, allowedTools: input.allowedTools, toolNameGuidance: input.toolNameGuidance, closed: false };
        leases.push(lease);
        return { configuration: { command: "bun", args: ["mcp"] }, close: () => { lease.closed = true; } };
      },
    },
  } as unknown as TaskDeps;
  const context = { run: { stage: "implementation", attempt: 1, feedback: null, taskInstanceId: "implement" } } as unknown as Partial<TaskContext>;
  const run = (resumed: boolean, config: unknown = { agent: "kaveh" }) =>
    runTask(registry.require("agent.run"), {
      context, deps, config,
      instance: { id: "implement", stage: "implementation", idempotencyKey: "key-1", resumed },
    });
  return { store, run, context, deps, config, calls, leases, controller, managerCalls, root, setBehaviour: (b: Behaviour) => { behaviour = b; } };
}
type World = Awaited<ReturnType<typeof world>>;

const asks = (prompt: string): Behaviour => (_call, runId, store) => {
  store.openQuestion({ issueId: "i1", runId, prompt, reason: "need it", options: [] });
  return { outcome: "failure", status: "needs-input", summary: "Asked", reason: prompt, sessionId: "sess-1" };
};
const outcome = (result: TaskResult) => (result as Extract<TaskResult, { status: "pass" }>).output as Record<string, unknown>;
const stripRun = ({ runId: _r, sessionId: _s, ...rest }: Record<string, unknown>) => rest;
const answer = (w: World, text: string) => {
  const question = w.store.listOpenQuestions()[0]!;
  w.store.answerQuestion(question.id, "web", { answer: text });
  return question;
};

describe("agent.run", () => {
  test("runs the next listed agent when the first one's harness cannot run, and says so", async () => {
    const w = await world();
    w.deps.config.agents.kaveh!.tasks = ["workspace.push"];
    w.deps.config.agents.shirin!.tasks = ["conversation.get"];
    let calls = 0;
    w.setBehaviour(() => {
      if (++calls === 1) throw Object.assign(new Error("Claude usage limit reached"), { kind: "usage-limit" });
      return {};
    });
    const result = await w.run(false, { agents: ["kaveh", "shirin"] });
    expect(result.status).toBe("pass");
    expect(outcome(result)).toMatchObject({ agentId: "shirin", status: "done" });
    expect(w.calls[0]!.prompt).toContain("workspace.push → tools.mcp__conveyor__workspace_push");
    expect(w.calls[1]!.prompt).toContain("conversation.get → tools.mcp__conveyor__conversation_get");
    expect(w.calls[1]!.prompt).not.toContain("tools.mcp__conveyor__workspace_push");
    expect(w.leases[1]!.allowedTools).toEqual(["conversation.get"]);
    const notes = w.store.listConversationMessages("i1", 100).filter((message) => message.actorName === "Conveyor").map((message) => message.message);
    expect(notes).toEqual(["Kaveh could not run (Claude usage limit reached); Shirin takes this implementation instead."]);
  });

  const invalid = (sessionId: string | null = "sess-1") => Object.assign(
    new Error("Codex structured output failed validation: reason: a failed result requires a reason"), { kind: "invalid-result", sessionId });
  const notes = (w: World) => w.store.listConversationMessages("i1", 100).filter((m) => m.actorName === "Conveyor");

  test("an invalid structured result resumes the same session with the validation message and uses the corrected result", async () => {
    const w = await world();
    let calls = 0;
    w.setBehaviour(() => { if (++calls === 1) throw invalid(); return { summary: "Fixed" }; });
    const result = await w.run(false, { agents: ["kaveh", "shirin"] });
    expect(outcome(result)).toMatchObject({ agentId: "kaveh", summary: "Fixed" });
    expect(w.calls).toHaveLength(2);
    expect(w.calls[1]!.resumeSessionId).toBe("sess-1");
    expect(w.calls[1]!.prompt).toContain("a failed result requires a reason");
    expect(notes(w)).toEqual([]);
  });

  test("a question opened before an invalid result is kept when the corrected result is needs-input", async () => {
    const w = await world();
    let calls = 0;
    w.setBehaviour((call, runId, store) => {
      if (++calls === 1) {
        store.openQuestion({ issueId: "i1", runId, prompt: "Which database?", reason: "need it", options: [] });
        throw invalid();
      }
      return { outcome: "failure", status: "needs-input", summary: "Asked", reason: "Which database?", sessionId: "sess-1" };
    });
    const result = await w.run(false, { agents: ["kaveh", "shirin"] });
    expect(result.status).toBe("pending");
    expect(w.calls).toHaveLength(2);
    expect(notes(w)).toEqual([]);
  });

  test("a second invalid result is an infrastructure error and runs no fallback agent", async () => {
    const w = await world();
    w.setBehaviour(() => { throw invalid(); });
    const error = await w.run(false, { agents: ["kaveh", "shirin"] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(w.calls).toHaveLength(2);
    expect(w.leases.every((lease) => lease.allowedTools.includes("agent.reportProgress"))).toBe(true);
    expect(notes(w)).toEqual([]);
  });

  test("a process that fails to start or a missing CLI runs the next agent", async () => {
    for (const failure of [Object.assign(new Error("Claude Code exited with code 1"), { kind: "process" }), Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" })]) {
      const w = await world();
      let calls = 0;
      w.setBehaviour(() => { if (++calls === 1) throw failure; return {}; });
      expect(outcome(await w.run(false, { agents: ["kaveh", "shirin"] }))).toMatchObject({ agentId: "shirin" });
      expect(notes(w)).toHaveLength(1);
    }
  });

  test("an MCP or protocol error does not run the next agent and is an infrastructure error", async () => {
    const w = await world();
    w.setBehaviour(() => { throw Object.assign(new Error("Codex emitted invalid JSONL: x"), { kind: "protocol" }); });
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toBeInstanceOf(InfrastructureError);
    expect(w.calls).toHaveLength(1);
    expect(notes(w)).toEqual([]);
  });

  test("AC-8.2: a Claude Code login that cannot be refreshed is not retried as infrastructure and says to run `claude login`", async () => {
    const w = await world();
    const failure = new ClaudeCodeRunnerError("the Claude Code login has expired and cannot be refreshed: renew it with `claude login`", "process", 1, "");
    w.setBehaviour(() => { throw failure; });
    const error = await w.run(false, { agents: ["kaveh"] }).catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(InfrastructureError);
    expect((error as Error).message).toContain("claude login");
  });

  test("AC-10.1: an unreachable login refresh endpoint is an infrastructure error the executor retries", async () => {
    const w = await world();
    const failure = new ClaudeCodeRunnerError("Claude Code could not start: the login refresh endpoint was unreachable or failed; the run is retried", "protocol", 1, "");
    w.setBehaviour(() => { throw failure; });
    await expect(w.run(false, { agents: ["kaveh"] })).rejects.toBeInstanceOf(InfrastructureError);
  });

  test("a sandbox setup failure does not run the next agent and is an infrastructure error naming the sandbox error", async () => {
    const w = await world();
    w.setBehaviour(() => { throw Object.assign(new Error("Codex sandbox could not start commands: bwrap: No permissions to create a new namespace"), { kind: "sandbox" }); });
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toThrow(/bwrap: No permissions to create a new namespace/);
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toBeInstanceOf(InfrastructureError);
    expect(w.calls).toHaveLength(2);
    expect(notes(w)).toEqual([]);
  });

  test("a WorkspaceError preparing the workspace does not run the next agent or post a fallback message", async () => {
    const w = await world({ noWorkspace: true, createFails: new WorkspaceError("cannot fetch origin/main: incorrect old value provided") });
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toBeInstanceOf(InfrastructureError);
    expect(w.calls).toHaveLength(0);
    expect(w.leases).toHaveLength(0);
    expect(w.store.listConversationMessages("i1", 100).filter((m) => m.actorName === "Conveyor")).toEqual([]);
  });

  test("puts the same handover in every prompt: fresh, fallback and resumed, keeping the issue when todos are huge", async () => {
    const w = await world();
    new ItemTodos(w.store.sqlite()).set("i1", Array.from({ length: 80 }, (_, i) => ({ id: `t${i}`, text: "x".repeat(200), status: "pending" as const })), null, "2026-01-01T00:00:00Z");
    let calls = 0;
    w.setBehaviour((_call, runId, store) => {
      if (++calls === 1) throw Object.assign(new Error("usage limit"), { kind: "usage-limit" });
      if (calls === 2) return asks("Which?")(_call, runId, store);
      return {};
    });
    await w.run(false, { agents: ["kaveh", "shirin"] });
    answer(w, "this");
    await w.run(true, { agents: ["kaveh", "shirin"] });
    const handovers = w.calls.map((call) => /"handover": \{[\s\S]*?\n  \}/.exec(call.prompt)?.[0]);
    for (const call of w.calls) expect(call.prompt).toContain('"handover"');
    expect(w.calls[1]!.prompt).toContain("The previous run on this stage was by Kaveh, not by you (Shirin)");
    expect(w.calls[1]!.prompt).toContain('"fullState": "todo.get"');
    expect(w.calls[1]!.prompt).toContain('"title": "Fix it"');
    expect(handovers.every(Boolean)).toBe(true);
    // fresh (Kaveh) and fallback (Shirin) differ only in the previous-run part
    const withoutPrevious = (text: string) => text.replace(/"previousRun": \{[\s\S]*$/, "");
    expect(withoutPrevious(handovers[0]!)).toBe(withoutPrevious(handovers[1]!));
    expect(handovers[1]).toContain("Kaveh");
    expect(w.calls[2]!.prompt).toContain('"handover"');
    expect(w.calls.at(-1)!.prompt).toContain("Which?");
  });

  test("does not fall back when the run was interrupted, or when the last agent fails", async () => {
    const w = await world();
    w.setBehaviour(() => { throw Object.assign(new Error("stopped"), { kind: "interrupted" }); });
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toThrow("stopped");
    expect(w.calls).toHaveLength(1);
    w.setBehaviour(() => { throw Object.assign(new Error("broken"), { kind: "process" }); });
    await expect(w.run(false, { agents: ["kaveh", "shirin"] })).rejects.toThrow("broken");
    expect(w.calls).toHaveLength(3);
  });

  test("takes exactly one of agent or agents", () => {
    const schema = registry.require("agent.run").config!;
    expect(schema.safeParse({ agent: "kaveh" }).success).toBe(true);
    expect(schema.safeParse({ agents: ["kaveh", "shirin"] }).success).toBe(true);
    expect(schema.safeParse({ agent: "kaveh", agents: ["shirin"] }).success).toBe(false);
    expect(schema.safeParse({}).success).toBe(false);
    expect(schema.safeParse({ agents: [] }).success).toBe(false);
  });

  test("warns in the conversation when a run passes the token budget, without stopping it", async () => {
    const w = await world();
    usage = { ...EMPTY_USAGE, inputTokens: 39_600_000 };
    try {
      expect((await w.run(false)).status).toBe("pass");
    } finally {
      usage = { ...EMPTY_USAGE };
    }
    const warnings = w.store.listConversationMessages("i1", 100).filter((message) => message.actorName === "Conveyor");
    expect(warnings.map((message) => message.message)).toEqual([
      "Kaveh's run used 39.6M input tokens, over the 15M budget. It was not stopped. A run this large usually means the item is too big or coupled with other work; consider refining it.",
    ]);
    const second = await world();
    await second.run(false);
    expect(second.store.listConversationMessages("i1", 100).filter((message) => message.actorName === "Conveyor")).toEqual([]);
  });

  test("skips the agent when the only feedback is a failure the stage's own actions repair", async () => {
    const w = await world();
    (w.context.run as { feedback: unknown }).feedback = {
      from: { stage: "implementation", taskInstanceId: "criteriaSynced" }, message: "checklist out of sync", repairedByActions: true,
    };
    expect(await w.run(false)).toEqual({ status: "pass" });
    expect(w.calls).toHaveLength(0);
  });

  test("ensures the workspace itself when none is recorded and invalidates the workspace context", async () => {
    const w = await world({ noWorkspace: true });
    expect(registry.require("agent.run").invalidates).toContain("workspace");
    const result = await w.run(false);
    expect(result.status).toBe("pass");
    expect(w.managerCalls.map((c) => c.op)).toEqual(["create"]);
    const stored = w.store.getActiveWorkspace("i1")!;
    expect(stored.branch).toBe("conveyor/7-fix-it");
    expect(w.calls[0]!.workspace).toBe(stored.path);
  });

  test("restores the recorded workspace when its directory is missing", async () => {
    const w = await world();
    await rm(w.store.getActiveWorkspace("i1")!.path, { recursive: true, force: true });
    const result = await w.run(false);
    expect(result.status).toBe("pass");
    expect(w.managerCalls.map((c) => c.op)).toEqual(["restore"]);
    expect(w.managerCalls[0]!.input).toMatchObject({ workspacePath: w.store.getActiveWorkspace("i1")!.path, branch: "conveyor/7", baseBranch: "main" });
  });

  test("runs the agent through the harness, records the run and captures the result", async () => {
    const w = await world();
    w.setBehaviour(() => ({ summary: "Implemented", sessionId: "sess-9" }));
    const result = await w.run(false);
    expect(result.status).toBe("pass");
    const call = w.calls[0]!;
    expect(call).toMatchObject({ command: "codex", workspace: path.join(w.store.getActiveWorkspace("i1")!.path), sandbox: "workspace-write", automaticApprovals: true });
    expect(call.prompt).toContain("You are Kaveh.");
    expect(call.prompt).toContain('"stageId": "implementation"');
    expect(call.prompt).toContain("agent.reportProgress → tools.mcp__conveyor__agent_reportProgress");
    expect(call.prompt).toContain("Do not invent status names such as blocked-external");
    expect(call.mcp).toEqual({ command: "bun", args: ["mcp"] });
    expect(call.resumeSessionId).toBeUndefined();
    expect(w.leases).toEqual([{ runId: expect.any(String), allowedTools: ["agent.reportProgress"], toolNameGuidance: codexProfile.toolNameGuidance, closed: true }]);
    const runId = w.leases[0]!.runId;
    expect(outcome(result)).toEqual({ agentId: "kaveh", status: "done", summary: "Implemented", reason: null, sessionId: "sess-9", runId });
    expect(w.store.getRun(runId)).toMatchObject({ status: "succeeded", sessionId: "sess-9", kind: "producer", stageId: "implementation" });
    expect(w.store.listConversationMessages("i1").map((m) => [m.actorType, m.message])).toEqual([["agent", "Implementation completed: Implemented."]]);
  });

  test("an agent's settings.environment and its run context reach its harness, beside the harness's own variables", async () => {
    const w = await world();
    Object.assign(w.deps.config.agents.kaveh!, { environment: { NUGET_PACKAGES: "/caches/nuget" } });
    expect((await w.run(false)).status).toBe("pass");
    expect(w.calls[0]!.env).toEqual({
      ...defaultRunVariables(),
      NUGET_PACKAGES: "/caches/nuget",
      CONVEYOR_RUN_ID: expect.any(String), CONVEYOR_REPOSITORY_ID: w.deps.repository.id, CONVEYOR_ITEM_ID: expect.any(String),
      CONVEYOR_STAGE_ID: expect.any(String), CONVEYOR_AGENT_ID: "kaveh",
    });
    expect(w.calls[0]!.programVariables).toEqual([]);

    const config = w.deps.config as unknown as { runners: Record<string, unknown>; agents: Record<string, unknown> };
    config.runners.claude = { type: "claude-code", command: "claude", configDir: "/claude-config", environment: { ANTHROPIC_API_KEY: "key" } };
    config.agents.jamshid = { ...config.agents.kaveh as object, name: "Jamshid", runner: "claude" };
    const harnesses = w.deps.harnesses as Record<string, unknown>;
    harnesses["claude-code"] = { ...harnesses.codex as Harness, profile: claudeCodeProfile };
    expect((await w.run(false, { agent: "jamshid" })).status).toBe("pass");
    expect(w.calls.at(-1)!.env).toMatchObject({ NUGET_PACKAGES: "/caches/nuget", ANTHROPIC_API_KEY: "key", CLAUDE_CONFIG_DIR: "/claude-config", CONVEYOR_AGENT_ID: "jamshid" });
    expect(w.calls.at(-1)!.programVariables).toEqual(["ANTHROPIC_API_KEY"]);
  });

  test("an agent's shell: false reaches a Claude Code harness; without the field there is no shell key", async () => {
    const w = await world();
    const config = w.deps.config as unknown as { runners: Record<string, unknown>; agents: Record<string, unknown> };
    config.runners.claude = { type: "claude-code", command: "claude" };
    config.agents.jamshid = { ...config.agents.kaveh as object, name: "Jamshid", runner: "claude" };
    const harnesses = w.deps.harnesses as Record<string, unknown>;
    harnesses["claude-code"] = { ...harnesses.codex as Harness, profile: claudeCodeProfile };
    expect((await w.run(false, { agent: "jamshid" })).status).toBe("pass");
    expect("shell" in w.calls.at(-1)!).toBe(false);
    config.agents.jamshid = { ...config.agents.jamshid as object, shell: false };
    expect((await w.run(false, { agent: "jamshid" })).status).toBe("pass");
    expect(w.calls.at(-1)).toMatchObject({ shell: false });
  });

  test("a workspace-write agent may write its worktree's git metadata and its existing extra roots, with network when enabled", async () => {
    const w = await world();
    const workspace = w.store.getActiveWorkspace("i1")!.path;
    await mkdir(workspace, { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: workspace });
    await mkdir(path.join(homedir(), ".cache"), { recursive: true });
    const cache = await mkdtemp(path.join(homedir(), ".cache/conveyor-agent-"));
    directories.push(cache);
    Object.assign(w.deps.config.agents.kaveh!, { network: true, writableRoots: [cache, path.join(homedir(), ".cache", "conveyor-agent-missing")] });
    expect((await w.run(false)).status).toBe("pass");
    const git = path.join(workspace, ".git");
    expect(w.calls[0]).toMatchObject({
      network: true,
      temporaryDirectory: `${workspace}.tmp`,
      writableRoots: [git, ...["objects", "refs", "logs"].map((d) => path.join(git, d)), `${workspace}.tmp`, cache],
    });
  });

  test("an agent's harnessSettings and MCP servers reach the harness, and their files are git-excluded first", async () => {
    const w = await world();
    const workspace = w.store.getActiveWorkspace("i1")!.path;
    await mkdir(workspace, { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
    Object.assign(w.deps.config.agents.kaveh!, {
      harnessSettings: { model_auto_compact_token_limit: 80000 },
      mcpServers: { serena: { command: "serena", args: ["start-mcp-server", "--project", "{workspace}"], env: { SERENA_HOME: "/s" }, startupTimeoutSec: 60, enabledTools: ["find_symbol"], gitExclude: [".serena/"] } },
    });
    expect((await w.run(false)).status).toBe("pass");
    expect(w.calls[0]).toMatchObject({
      config: { model_auto_compact_token_limit: 80000 },
      mcpServers: { serena: { command: "serena", args: ["start-mcp-server", "--project", workspace], env: { SERENA_HOME: "/s" }, startupTimeoutSec: 60, enabledTools: ["find_symbol"] } },
    });
    expect(w.calls[0]!.mcpServers!.serena).not.toHaveProperty("gitExclude");
    expect(await Bun.file(path.join(workspace, ".git", "info", "exclude")).text()).toContain(".serena/\n");
  });

  test("a run whose MCP server fails logs the server and its error and posts one note naming it", async () => {
    const w = await world();
    Object.assign(w.deps.config.agents.kaveh!, {
      mcpServers: { serena: { command: process.execPath, args: ["-e", "console.error('serena exploded'); process.exit(4)"], env: {}, startupTimeoutSec: 5, gitExclude: [] } },
    });
    expect((await w.run(false)).status).toBe("pass");
    const runId = w.leases[0]!.runId;
    const failures = w.store.listRunEvents(runId).filter((event) => event.type === "mcp.failure");
    expect(failures).toHaveLength(1);
    expect(JSON.stringify(failures[0]!.payload)).toContain('"server":"serena"');
    const notes = w.store.listConversationMessages("i1").filter((m) => m.actorType === "conveyor" && m.message.includes("MCP server"));
    expect(notes).toHaveLength(1);
    expect(notes[0]!.message).toContain("`serena`");
  });

  test.skipIf(bwrapUnavailableReason() !== null)("a run whose MCP server fails logs the server's own stderr and exit status", async () => {
    const w = await world();
    Object.assign(w.deps.config.agents.kaveh!, {
      mcpServers: { serena: { command: process.execPath, args: ["-e", "console.error('serena exploded'); process.exit(4)"], env: {}, startupTimeoutSec: 5, gitExclude: [] } },
    });
    expect((await w.run(false)).status).toBe("pass");
    const failure = w.store.listRunEvents(w.leases[0]!.runId).find((event) => event.type === "mcp.failure");
    expect(JSON.stringify(failure!.payload)).toContain("serena exploded");
    expect(JSON.stringify(failure!.payload)).toContain("status 4");
  });

  test.skipIf(bwrapUnavailableReason() !== null)("a run whose MCP servers all answer records no MCP failure and posts no MCP note", async () => {
    const w = await world();
    const answering = `process.stdin.on("data", (c) => { for (const l of String(c).split("\\n").filter(Boolean)) { const { id, method } = JSON.parse(l); if (method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }) + "\\n"); } });`;
    Object.assign(w.deps.config.agents.kaveh!, {
      mcpServers: { serena: { command: process.execPath, args: ["-e", answering], env: {}, startupTimeoutSec: 5, gitExclude: [] } },
    });
    expect((await w.run(false)).status).toBe("pass");
    expect(w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure")).toEqual([]);
    expect(w.store.listConversationMessages("i1").filter((m) => m.message.includes("MCP server"))).toEqual([]);
  });

  test("a run without MCP servers records no MCP failure and posts no MCP note", async () => {
    const w = await world();
    expect((await w.run(false)).status).toBe("pass");
    expect(w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure")).toEqual([]);
    expect(w.store.listConversationMessages("i1").filter((m) => m.message.includes("MCP server"))).toEqual([]);
  });

  test("an agent without extensions passes no config or MCP servers", async () => {
    const w = await world();
    expect((await w.run(false)).status).toBe("pass");
    expect(w.calls[0]!.config).toBeUndefined();
    expect(w.calls[0]!.mcpServers).toBeUndefined();
  });

  describe("writable roots resolved from the settings levels", () => {
    /** Gives the world the writable-root levels of a loaded configuration, and the access of the agent. */
    async function useRoots(w: World, levels: AccessLevels, access: "workspace-write" | "read-only" | "confined" = "workspace-write") {
      const loaded = await loadAccess({ ...levels, agents: { kaveh: { harness: "codex", ...levels.agents?.kaveh } } });
      const config = w.deps.config;
      Object.assign(config.settings, { writableRoots: loaded.settings.writableRoots });
      Object.assign(config, { repositories: loaded.repositories, pipelines: loaded.pipelines });
      Object.assign(config.runners.codex!, { writableRoots: "writableRoots" in loaded.runners.codex! ? loaded.runners.codex.writableRoots : undefined });
      Object.assign(config.agents.kaveh!, { workspaceAccess: access, writableRoots: loaded.agents.kaveh!.writableRoots });
    }
    async function gitWorkspace(w: World) {
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      await mkdir(workspace, { recursive: true });
      Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: workspace });
      const git = path.join(workspace, ".git");
      return { workspace, base: [git, ...["objects", "refs", "logs"].map((d) => path.join(git, d)), `${workspace}.tmp`] };
    }
    async function cacheDir(): Promise<string> {
      await mkdir(path.join(homedir(), ".cache"), { recursive: true });
      const dir = await mkdtemp(path.join(homedir(), ".cache/conveyor-agent-"));
      directories.push(dir);
      return realpath(dir);
    }
    const missing = (name: string) => path.join(homedir(), ".cache", `conveyor-agent-missing-${name}`);
    async function tmpDir(): Promise<string> {
      const dir = await mkdtemp("/tmp/conveyor-root-");
      directories.push(dir);
      return dir;
    }

    test("AC-1.1: a repository's writable root reaches the harness after the worktree roots", async () => {
      const w = await world();
      const { base } = await gitWorkspace(w);
      const dir = await cacheDir();
      await useRoots(w, { repositories: { repo: { settings: { writableRoots: [dir] } } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.writableRoots).toEqual([...base, dir]);
    });

    test("AC-1.2: a root listed at several levels is handed over once, in level order", async () => {
      const w = await world();
      const { base } = await gitWorkspace(w);
      const [rootDir, repoDir, sharedDir] = [await cacheDir(), await cacheDir(), await cacheDir()];
      await useRoots(w, {
        root: { writableRoots: [rootDir] },
        repositories: { repo: { settings: { writableRoots: [repoDir, sharedDir] } } },
        agents: { kaveh: { settings: { writableRoots: [sharedDir] } } },
      });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.writableRoots).toEqual([...base, rootDir, repoDir, sharedDir]);
    });

    test("AC-2.1: a stage's writable root reaches the harness", async () => {
      const w = await world();
      const { base } = await gitWorkspace(w);
      const dir = await cacheDir();
      await useRoots(w, { stages: { implementation: { writableRoots: [dir] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.writableRoots).toEqual([...base, dir]);
    });

    test("AC-2.2: another stage's writable root is not handed over", async () => {
      const w = await world();
      const [stageDir, reviewDir] = [await cacheDir(), await cacheDir()];
      await useRoots(w, { stages: { implementation: { writableRoots: [stageDir] }, review: { writableRoots: [reviewDir] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.writableRoots).toContain(stageDir);
      expect(w.calls[0]!.writableRoots).not.toContain(reviewDir);
    });

    test("AC-3.1: another repository's writable root is not handed over, its own is", async () => {
      const [ownDir, otherDir] = [await cacheDir(), await cacheDir()];
      const w = await world();
      await useRoots(w, { repositories: { repo: { settings: { writableRoots: [ownDir] } }, other: { settings: { writableRoots: [otherDir] } } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.writableRoots).toContain(ownDir);
      expect(w.calls[0]!.writableRoots).not.toContain(otherDir);
      const moved = await world();
      await useRoots(moved, { repositories: { repo: { settings: { writableRoots: [ownDir, otherDir] } }, other: {} } });
      expect((await moved.run(false)).status).toBe("pass");
      expect(moved.calls[0]!.writableRoots).toContain(otherDir);
    });

    test("AC-3.2: another repository's stage root is not handed over, even for the same stage id", async () => {
      const w = await world();
      const dir = await cacheDir();
      await useRoots(w, { repositories: { repo: {}, other: {} }, stagesOf: { other: { implementation: { writableRoots: [dir] } } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.writableRoots ?? []).not.toContain(dir);
    });

    test("AC-4.1: a read-only agent gets no writable roots from any level", async () => {
      const w = await world();
      await gitWorkspace(w);
      const [a, b, c, d, e] = [await cacheDir(), await cacheDir(), await cacheDir(), await cacheDir(), await cacheDir()];
      await useRoots(w, {
        root: { writableRoots: [a] },
        repositories: { repo: { settings: { writableRoots: [b] } } },
        stages: { implementation: { writableRoots: [c] } },
        harnesses: { codex: { writableRoots: [d] } },
        agents: { kaveh: { settings: { writableRoots: [e] } } },
      }, "read-only");
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.sandbox).toBe("read-only");
      expect(w.calls[0]!.writableRoots).toBeUndefined();
    });

    test("AC-4.2: a read-only run is not rejected for a host-tmp root", async () => {
      const w = await world();
      await useRoots(w, { repositories: { repo: { settings: { writableRoots: [await tmpDir()] } } } }, "read-only");
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls).toHaveLength(1);
      expect(w.calls[0]!.writableRoots).toBeUndefined();
    });

    test("AC-5.1: a confined agent gets no writable roots from any level", async () => {
      const w = await world();
      await gitWorkspace(w);
      const [a, b, c, d, e] = [await cacheDir(), await cacheDir(), await cacheDir(), await cacheDir(), await cacheDir()];
      await useRoots(w, {
        root: { writableRoots: [a] },
        repositories: { repo: { settings: { writableRoots: [b] } } },
        stages: { implementation: { writableRoots: [c] } },
        harnesses: { codex: { writableRoots: [d] } },
        agents: { kaveh: { settings: { writableRoots: [e] } } },
      }, "confined");
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]).not.toHaveProperty("writableRoots");
    });

    test("AC-5.2: a confined run is not rejected for a host-tmp root", async () => {
      const w = await world();
      await useRoots(w, { repositories: { repo: { settings: { writableRoots: [await tmpDir()] } } } }, "confined");
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls).toHaveLength(1);
      expect(w.calls[0]).not.toHaveProperty("writableRoots");
    });

    test("AC-6.1: a missing resolved root is skipped and existing ones are kept", async () => {
      const w = await world();
      const dir = await cacheDir();
      await useRoots(w, { repositories: { repo: { settings: { writableRoots: [dir, missing("repo")] } } }, stages: { implementation: { writableRoots: [missing("stage")] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls).toHaveLength(1);
      expect(w.calls[0]!.writableRoots).toContain(dir);
      expect(w.calls[0]!.writableRoots).not.toContain(missing("repo"));
      expect(w.calls[0]!.writableRoots).not.toContain(missing("stage"));
    });

    test("AC-6.2: with every configured root missing, only the worktree roots remain", async () => {
      const w = await world();
      const { base } = await gitWorkspace(w);
      await useRoots(w, { stages: { implementation: { writableRoots: [missing("only")] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.writableRoots).toEqual(base);
    });

    test("AC-7.1: a repository root inside host /tmp fails the run before the harness starts", async () => {
      const w = await world();
      await useRoots(w, { repositories: { repo: { settings: { writableRoots: [await tmpDir()] } } } });
      await expect(w.run(false)).rejects.toThrow("agent writable root must not be host /tmp");
      expect(w.calls).toHaveLength(0);
      expect(w.store.listRunsForStage("i1", "implementation", "producer").map((run) => run.status)).toEqual(["failed"]);
    });

    test("AC-7.2: a stage root in /tmp, or a symlink into /tmp, fails the run before the harness starts", async () => {
      const w = await world();
      await useRoots(w, { stages: { implementation: { writableRoots: [await tmpDir()] } } });
      await expect(w.run(false)).rejects.toThrow("host /tmp");
      expect(w.calls).toHaveLength(0);
      const alias = await world();
      await mkdir(path.join(homedir(), ".cache"), { recursive: true });
      const link = path.join(homedir(), ".cache", `conveyor-agent-link-${Date.now()}`);
      await symlink(await tmpDir(), link);
      directories.push(link);
      await useRoots(alias, { stages: { implementation: { writableRoots: [link] } } });
      await expect(alias.run(false)).rejects.toThrow("host /tmp");
      expect(alias.calls).toHaveLength(0);
    });

    test("AC-7.3: an agent root in /tmp is still rejected", async () => {
      const w = await world();
      await useRoots(w, { agents: { kaveh: { settings: { writableRoots: [await tmpDir()] } } } });
      await expect(w.run(false)).rejects.toThrow("host /tmp");
      expect(w.calls).toHaveLength(0);
    });
  });

  describe("MCP servers resolved from the settings levels", () => {
    /** Gives the world the levels of a loaded configuration: its root, repositories, pipelines, harness and agent. */
    async function useLevels(w: World, levels: Levels) {
      const loaded = await loadLevels({ ...levels, agents: { kaveh: { harness: "codex", ...levels.agents?.kaveh } } });
      const config = w.deps.config as unknown as { settings: Record<string, unknown>; runners: Record<string, Record<string, unknown>>; agents: Record<string, Record<string, unknown>> } & Record<string, unknown>;
      config.settings = { ...config.settings, mcpServers: loaded.settings.mcpServers };
      config.repositories = loaded.repositories;
      config.pipelines = loaded.pipelines;
      config.runners.codex = { ...config.runners.codex, mcpServers: (loaded.runners.codex as { mcpServers?: unknown }).mcpServers };
      config.agents.kaveh = { ...config.agents.kaveh, mcpServers: loaded.agents.kaveh!.mcpServers };
    }
    const failing = { command: process.execPath, args: ["-e", "console.error('serena exploded'); process.exit(4)"], startupTimeoutSec: 5 };

    test("AC-2.2: a root server reaches the harness with {workspace} replaced, and its files are git-excluded", async () => {
      const w = await world();
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      await mkdir(workspace, { recursive: true });
      Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
      await useLevels(w, { root: { serena: { command: "serena", args: ["--project", "{workspace}"], env: { SERENA_HOME: "/s" }, startupTimeoutSec: 60, enabledTools: ["find_symbol"], gitExclude: [".serena/"] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toEqual({ serena: { command: "serena", args: ["--project", workspace], env: { SERENA_HOME: "/s" }, startupTimeoutSec: 60, enabledTools: ["find_symbol"] } });
      expect(await Bun.file(path.join(workspace, ".git", "info", "exclude")).text()).toContain(".serena/\n");
    });

    test("AC-2.3: a failing root server is probed and reported once, and the run passes", async () => {
      const w = await world();
      await useLevels(w, { root: { serena: failing } });
      expect((await w.run(false)).status).toBe("pass");
      const failures = w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure");
      expect(failures).toHaveLength(1);
      expect(JSON.stringify(failures[0]!.payload)).toContain('"server":"serena"');
      const notes = w.store.listConversationMessages("i1").filter((m) => m.actorType === "conveyor" && m.message.includes("MCP server"));
      expect(notes).toHaveLength(1);
      expect(notes[0]!.message).toContain("`serena`");
    });

    test("AC-2.4: a read-only agent's run gets the server limited to readOnlyTools", async () => {
      const w = await world();
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      (w.deps.config.agents.kaveh as { workspaceAccess: string }).workspaceAccess = "read-only";
      await useLevels(w, { root: { serena: { command: "serena", args: ["--project", "{workspace}"], enabledTools: ["find_symbol", "replace_symbol_body"], readOnlyTools: ["find_symbol"] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toEqual({ serena: { command: "serena", args: ["--project", workspace], env: {}, enabledTools: ["find_symbol"] } });
    });

    test("AC-3.3: a workspace-write agent's run gets enabledTools and never readOnlyTools", async () => {
      const w = await world();
      await useLevels(w, { root: { serena: { command: "serena", enabledTools: ["find_symbol", "replace_symbol_body"], readOnlyTools: ["find_symbol"] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers!.serena!.enabledTools).toEqual(["find_symbol", "replace_symbol_body"]);
      expect("readOnlyTools" in w.calls[0]!.mcpServers!.serena!).toBe(false);
    });

    test("AC-4.3: a server withheld from a read-only agent is not started, probed or excluded", async () => {
      const w = await world();
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      await mkdir(workspace, { recursive: true });
      Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
      (w.deps.config.agents.kaveh as { workspaceAccess: string }).workspaceAccess = "read-only";
      await useLevels(w, { root: { serena: { ...failing, gitExclude: [".serena/"], enabledTools: ["find_symbol"] } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toBeUndefined();
      expect(w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure")).toEqual([]);
      expect(w.store.listConversationMessages("i1").filter((m) => m.message.includes("MCP server"))).toEqual([]);
      expect(await Bun.file(path.join(workspace, ".git", "info", "exclude")).text()).not.toContain(".serena/");
    });

    test("AC-3.2: a server of another repository is not started; moved to this repository it is", async () => {
      const w = await world();
      await useLevels(w, { repositories: { repo: {}, other: { servers: { serena: failing } } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toBeUndefined();
      expect(w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure")).toEqual([]);
      const moved = await world();
      await useLevels(moved, { repositories: { repo: { servers: { serena: { command: "serena" } } }, other: {} } });
      expect((await moved.run(false)).status).toBe("pass");
      expect(moved.calls[0]!.mcpServers!.serena!.command).toBe("serena");
    });

    test("AC-4.2: a server of another stage is not started; on this stage it is", async () => {
      const other = await world();
      await useLevels(other, { stages: { review: { lint: { command: "lint" } } } });
      expect((await other.run(false)).status).toBe("pass");
      expect(other.calls[0]!.mcpServers).toBeUndefined();
      const same = await world();
      await useLevels(same, { stages: { implementation: { lint: { command: "lint" } } } });
      expect((await same.run(false)).status).toBe("pass");
      expect(same.calls[0]!.mcpServers!.lint!.command).toBe("lint");
    });

    test("AC-5.2: a run starts the field-by-field merged server", async () => {
      const w = await world();
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      await useLevels(w, {
        repositories: { repo: { servers: { helper: { command: "helper", args: ["--project", "{workspace}"] } } } },
        agents: { kaveh: { servers: { helper: { enabledTools: ["find_symbol"] } } } },
      });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toEqual({ helper: { command: "helper", args: ["--project", workspace], env: {}, enabledTools: ["find_symbol"] } });
    });

    test("AC-6.2: a run below a false level starts no server, probes none and excludes no files", async () => {
      const w = await world();
      const workspace = w.store.getActiveWorkspace("i1")!.path;
      await mkdir(workspace, { recursive: true });
      Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
      await useLevels(w, { root: { serena: { ...failing, gitExclude: [".serena/"] } }, repositories: { repo: { servers: { serena: false } } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toBeUndefined();
      expect(w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure")).toEqual([]);
      expect(w.store.listConversationMessages("i1").filter((m) => m.message.includes("MCP server"))).toEqual([]);
      expect(await Bun.file(path.join(workspace, ".git", "info", "exclude")).text()).not.toContain(".serena/");
    });

    test("AC-7.3: an agent definition after a repository's false is what runs", async () => {
      const w = await world();
      await useLevels(w, {
        root: { serena: { command: "serena" } },
        repositories: { repo: { servers: { serena: false } } },
        agents: { kaveh: { servers: { serena: { command: "serena2" } } } },
      });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.mcpServers).toEqual({ serena: { command: "serena2", args: [], env: {} } });
    });

    describe("server toolchainPaths", () => {
      const answering = `process.stdin.on("data", (c) => { for (const l of String(c).split("\\n").filter(Boolean)) { const { id, method } = JSON.parse(l); if (method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: "2025-03-26", capabilities: {}, serverInfo: { name: "fake", version: "1" } } }) + "\\n"); } });`;
      const failures = (w: World) => w.store.listRunEvents(w.leases[0]!.runId).filter((event) => event.type === "mcp.failure");

      /** A directory under the home: the fixture's configuration protects /tmp (its workspaces directory is inside it), and a sandbox hides /tmp. */
      async function directory(under: string = path.join(homedir(), ".cache")): Promise<string> {
        await mkdir(under, { recursive: true });
        const created = await realpath(await mkdtemp(path.join(under, "conveyor-tc-")));
        directories.push(created);
        return created;
      }
      /** Gives the world the service state a toolchain path is checked against. */
      function withState(w: World) {
        const state = path.join(w.root, "state");
        const config = w.deps.config;
        config.root = path.join(w.root, "config");
        config.settings = { ...config.settings, database: path.join(state, "db.sqlite"), logs: path.join(state, "logs"), workspaces: path.join(state, "workspaces"), artifacts: path.join(state, "artifacts") };
        return state;
      }

      test("AC-2.1: a resolved server's paths are mounted without any agentToolchainPaths", async () => {
        const [dirA, dirB] = [await directory(), await directory()];
        const w = await world();
        withState(w);
        await useLevels(w, { root: { engine: { command: "engine", toolchainPaths: [dirA, dirB, dirA] } } });
        expect((await w.run(false)).status).toBe("pass");
        expect(w.calls[0]!.toolchainPaths).toEqual([dirA, dirB]);
      });

      test("AC-2.2: server paths add to agentToolchainPaths, once each, symlinks resolved", async () => {
        const [dirR, dirA, dirS, dirT, links] = [await directory(), await directory(), await directory(), await directory(), await directory()];
        await symlink(dirS, path.join(links, "link"));
        const w = await world();
        withState(w);
        await useLevels(w, { root: { engine: { command: "engine", toolchainPaths: [dirA, dirS] }, other: { command: "other", toolchainPaths: [dirT, path.join(links, "link")] } } });
        w.deps.config.repositories!.repo!.agentToolchainPaths = { paths: [dirR, dirA] };
        expect((await w.run(false)).status).toBe("pass");
        expect(w.calls[0]!.toolchainPaths).toEqual([dirR, dirA, dirS, dirT]);
      });

      test("AC-2.3: the harness gets the server without its toolchainPaths", async () => {
        const dirA = await directory();
        const w = await world();
        withState(w);
        const workspace = w.store.getActiveWorkspace("i1")!.path;
        await useLevels(w, { root: { serena: { command: "serena", args: ["--project", "{workspace}"], toolchainPaths: [dirA] } } });
        expect((await w.run(false)).status).toBe("pass");
        expect(w.calls[0]!.mcpServers!.serena).toEqual({ command: "serena", args: ["--project", workspace], env: {} });
        expect("toolchainPaths" in w.calls[0]!.mcpServers!.serena!).toBe(false);
      });

      test.skipIf(bwrapUnavailableReason() !== null)("AC-2.4: a server starts from a directory only its toolchainPaths exposes, read-only", async () => {
        const dir = await directory();
        await writeFile(path.join(dir, "server.js"), `try { require("node:fs").writeFileSync(${JSON.stringify(path.join(dir, "written"))}, "x"); process.exit(5); } catch {}\n${answering}`);
        const server = { command: process.execPath, args: [path.join(dir, "server.js")], startupTimeoutSec: 10 };
        const w = await world();
        withState(w);
        await useLevels(w, { root: { engine: { ...server, toolchainPaths: [dir] } } });
        expect((await w.run(false)).status).toBe("pass");
        expect(failures(w)).toEqual([]);
        expect(w.store.listConversationMessages("i1").filter((m) => m.message.includes("MCP server"))).toEqual([]);
        expect(await Bun.file(path.join(dir, "written")).exists()).toBe(false);
        const control = await world();
        withState(control);
        await useLevels(control, { root: { engine: server } });
        expect((await control.run(false)).status).toBe("pass");
        expect(failures(control)).toHaveLength(1);
        expect(JSON.stringify(failures(control)[0]!.payload)).toContain('"server":"engine"');
      });

      test("AC-3.1: a run that does not resolve the server mounts nothing of it", async () => {
        const [dirA, dirR] = [await directory(), await directory()];
        const server = { command: "engine", toolchainPaths: [dirA] };
        const cases: Levels[] = [
          { repositories: { repo: {}, other: { servers: { engine: server } } } },
          { stages: { review: { engine: server } } },
          { root: { engine: server }, repositories: { repo: { servers: { engine: false } } } },
        ];
        for (const levels of cases) {
          const w = await world();
          withState(w);
          await useLevels(w, levels);
          expect((await w.run(false)).status).toBe("pass");
          expect(w.calls[0]!.toolchainPaths).toBeUndefined();
        }
        const w = await world();
        withState(w);
        await useLevels(w, cases[0]!);
        w.deps.config.repositories!.repo!.agentToolchainPaths = { paths: [dirR] };
        expect((await w.run(false)).status).toBe("pass");
        expect(w.calls[0]!.toolchainPaths).toEqual([dirR]);
      });

      test.skipIf(bwrapUnavailableReason() !== null)("AC-3.2: another server's toolchain directory is invisible unless that server is resolved", async () => {
        const dirA = await directory();
        await writeFile(path.join(dirA, "marker"), "m");
        const reader = { command: process.execPath, args: ["-e", `if (require("node:fs").existsSync(${JSON.stringify(path.join(dirA, "marker"))})) process.exit(5);\n${answering}`], startupTimeoutSec: 10 };
        const other = { command: process.execPath, args: ["-e", answering], toolchainPaths: [dirA], startupTimeoutSec: 10 };
        const apart = await world();
        withState(apart);
        await useLevels(apart, { repositories: { repo: { servers: { reader } }, other: { servers: { other } } } });
        expect((await apart.run(false)).status).toBe("pass");
        expect(failures(apart)).toEqual([]);
        const together = await world();
        withState(together);
        await useLevels(together, { repositories: { repo: { servers: { reader, other } } } });
        expect((await together.run(false)).status).toBe("pass");
        const found = failures(together);
        expect(found).toHaveLength(1);
        expect(JSON.stringify(found[0]!.payload)).toContain('"server":"reader"');
        expect(JSON.stringify(found[0]!.payload)).toContain("status 5");
      });

      test("AC-4.4: a link retargeted into the service's state fails the run before the harness, naming the server", async () => {
        const [harmless, links] = [await directory(), await directory()];
        const link = path.join(links, "link");
        await symlink(harmless, link);
        const w = await world();
        const state = withState(w);
        await useLevels(w, { root: { engine: { command: "engine", toolchainPaths: [link] } } });
        await mkdir(path.join(state, "workspaces"), { recursive: true });
        await rm(link);
        await symlink(path.join(state, "workspaces"), link);
        const failure = await w.run(false).then(() => "", (error: Error) => error.message);
        expect(w.calls).toEqual([]);
        for (const part of ["engine", link, "protected service location"]) expect(failure).toContain(part);
      });
    });
  });

  test("a workspace-write Claude Code agent gets its worktree, roots and MCP servers", async () => {
    const w = await world();
    const workspace = w.store.getActiveWorkspace("i1")!.path;
    await mkdir(workspace, { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd: workspace });
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: workspace });
    await mkdir(path.join(homedir(), ".cache"), { recursive: true });
    const cache = await mkdtemp(path.join(homedir(), ".cache/conveyor-agent-"));
    directories.push(cache);
    const config = w.deps.config as unknown as { runners: Record<string, unknown>; agents: Record<string, unknown> };
    config.runners.claude = { type: "claude-code", command: "claude" };
    config.agents.jamshid = {
      ...config.agents.kaveh as object, name: "Jamshid", runner: "claude", workspaceAccess: "workspace-write", network: true, writableRoots: [cache],
      mcpServers: { serena: { command: "serena", args: ["--project", "{workspace}"], env: {}, enabledTools: ["find_symbol"], gitExclude: [".serena/"] } },
    };
    const harnesses = w.deps.harnesses as Record<string, unknown>;
    harnesses["claude-code"] = { ...harnesses.codex as Harness, profile: claudeCodeProfile };
    expect((await w.run(false, { agent: "jamshid" })).status).toBe("pass");
    const git = path.join(workspace, ".git");
    expect(w.calls[0]).toMatchObject({
      command: "claude", sandbox: "workspace-write", automaticApprovals: false, network: true,
      temporaryDirectory: `${workspace}.tmp`,
      writableRoots: [git, ...["objects", "refs", "logs"].map((d) => path.join(git, d)), `${workspace}.tmp`, cache],
      mcpServers: { serena: { command: "serena", args: ["--project", workspace], env: {}, enabledTools: ["find_symbol"] } },
    });
    expect(await Bun.file(path.join(git, "info", "exclude")).text()).toContain(".serena/");
  });

  describe("httpsHosts resolved from the settings levels", () => {
    /** Gives the world the host levels of a loaded configuration. */
    async function useHosts(w: World, levels: AccessLevels) {
      const loaded = await loadAccess({ ...levels, agents: { kaveh: { harness: "codex" }, jamshid: { harness: "claude" }, ...levels.agents } });
      const config = w.deps.config;
      Object.assign(config.settings, { httpsHosts: loaded.settings.httpsHosts });
      Object.assign(config, { repositories: loaded.repositories, pipelines: loaded.pipelines });
      Object.assign(config.runners.codex!, { httpsHosts: "httpsHosts" in loaded.runners.codex! ? loaded.runners.codex.httpsHosts : undefined });
      Object.assign(config.agents.kaveh!, { httpsHosts: loaded.agents.kaveh!.httpsHosts });
    }
    const own = { extra: { agentEgress: { httpsHosts: ["own.example.com"] } } };
    const egress = { extra: { agentEgress: {} } };

    test("AC-1.1: the root's host joins the repository's own on fresh and resumed runs", async () => {
      const w = await world();
      await useHosts(w, { root: { httpsHosts: ["root.example.com"] }, repositories: { repo: own } });
      expect((await w.run(false)).status).toBe("pass");
      w.setBehaviour(asks("Which database?"));
      await w.run(false);
      answer(w, "PostgreSQL");
      w.setBehaviour(() => ({}));
      await w.run(true);
      expect(w.calls.length).toBeGreaterThanOrEqual(3);
      for (const call of w.calls) expect(call.egress!.httpsHosts).toEqual(["root.example.com", "own.example.com"]);
    });

    test("AC-2.1: a stage's host reaches that stage's runs and not another stage's", async () => {
      const here = await world();
      await useHosts(here, { stages: { implementation: { httpsHosts: ["impl.example.com"] } }, repositories: { repo: egress } });
      expect((await here.run(false)).status).toBe("pass");
      expect(here.calls[0]!.egress!.httpsHosts).toEqual(["impl.example.com"]);
      const elsewhere = await world();
      await useHosts(elsewhere, { stages: { review: { httpsHosts: ["review.example.com"] } }, repositories: { repo: egress } });
      expect((await elsewhere.run(false)).status).toBe("pass");
      expect(elsewhere.calls[0]!.egress!.httpsHosts).toEqual([]);
    });

    test("AC-3.1: a repository's host does not reach another repository's runs; moved to this one it does", async () => {
      const w = await world();
      await useHosts(w, { repositories: { repo: egress, other: { settings: { httpsHosts: ["other.example.com"] }, ...egress } } });
      expect((await w.run(false)).status).toBe("pass");
      expect(w.calls[0]!.egress!.httpsHosts).toEqual([]);
      const moved = await world();
      await useHosts(moved, { repositories: { repo: { settings: { httpsHosts: ["other.example.com"] }, ...egress }, other: egress } });
      expect((await moved.run(false)).status).toBe("pass");
      expect(moved.calls[0]!.egress!.httpsHosts).toEqual(["other.example.com"]);
    });

    test("AC-4.1: a repository without agentEgress gets no host from any level, even with an always-sandboxed harness", async () => {
      const w = await world();
      await useHosts(w, {
        root: { httpsHosts: ["root.example.com"] },
        repositories: { repo: { settings: { httpsHosts: ["repo.example.com"] } } },
        stages: { implementation: { httpsHosts: ["stage.example.com"] } },
        harnesses: { claude: { httpsHosts: ["harness.example.com"] }, codex: { httpsHosts: ["harness.example.com"] } },
        agents: { kaveh: { harness: "codex", settings: { httpsHosts: ["agent.example.com"] } }, jamshid: { harness: "claude", settings: { httpsHosts: ["agent.example.com"] } } },
      });
      const config = w.deps.config;
      const hosts = { httpsHosts: ["root.example.com", "repo.example.com", "stage.example.com", "harness.example.com", "agent.example.com"] };
      Object.assign(config.runners, { claude: { type: "claude-code", command: "claude", ...hosts } });
      Object.assign(config.agents, { jamshid: { ...config.agents.kaveh, name: "Jamshid", runner: "claude", workspaceAccess: "read-only", ...hosts } });
      const harnesses = w.deps.harnesses as Record<string, unknown>;
      harnesses["claude-code"] = { ...harnesses.codex as Harness, profile: claudeCodeProfile };
      await w.run(false, { agent: "kaveh" });
      expect(w.calls[0]!.egress).toBeUndefined();
      await w.run(false, { agent: "jamshid" });
      expect(w.calls[1]!.egress).toBeDefined();
      expect(w.calls[1]!.egress!.httpsHosts).toEqual([]);
    });
  });

  test("a Claude Code agent in a repository with agentEgress receives the policy on fresh and resumed runs; without it none", async () => {
    const w = await world();
    const config = w.deps.config as unknown as { runners: Record<string, unknown>; agents: Record<string, unknown>; repositories?: Record<string, unknown>; web: unknown; settings: { artifacts: string } };
    config.runners.claude = { type: "claude-code", command: "claude", controlPlaneHosts: ["model.example.test"] };
    config.agents.jamshid = { ...config.agents.kaveh as object, name: "Jamshid", runner: "claude", workspaceAccess: "read-only" };
    const harnesses = w.deps.harnesses as Record<string, unknown>;
    harnesses["claude-code"] = { ...harnesses.codex as Harness, profile: claudeCodeProfile };
    await w.run(false, { agent: "jamshid" });
    // No agentEgress: the run is still sandboxed with the relay, so it keeps its route to the MCP server.
    expect(w.calls[0]!.egress).toMatchObject({
      httpsHosts: [], controlPlaneHosts: ["model.example.test"], mcp: { port: 4310, socket: path.join(config.settings.artifacts, "mcp.sock") },
    });
    // A harness without a relay still gets no policy.
    await w.run(false, { agent: "kaveh" });
    expect(w.calls[1]!.egress).toBeUndefined();

    config.repositories = { repo: { agentEgress: { httpsHosts: ["registry.example.test"], allowLoopbackMcp: true, localServices: [] } } };
    w.setBehaviour(asks("Which database?"));
    await w.run(false, { agent: "jamshid" });
    answer(w, "PostgreSQL");
    w.setBehaviour(() => ({}));
    await w.run(true, { agent: "jamshid" });
    const [fresh, resumed] = [w.calls[2]!, w.calls[3]!];
    expect(resumed.resumeSessionId).toBe("sess-1");
    for (const call of [fresh, resumed]) {
      expect(call.egress).toMatchObject({
        httpsHosts: ["registry.example.test"], controlPlaneHosts: ["model.example.test"], mcp: { port: 4310 },
      });
    }
  });

  test("a Claude Code agent gets the same handover as a Codex agent", async () => {
    const w = await world();
    const config = w.deps.config as unknown as { runners: Record<string, unknown>; agents: Record<string, unknown> };
    config.runners.claude = { type: "claude-code", command: "claude" };
    config.agents.jamshid = { ...config.agents.kaveh as object, name: "Jamshid", runner: "claude", workspaceAccess: "workspace-write" };
    const harnesses = w.deps.harnesses as Record<string, unknown>;
    harnesses["claude-code"] = { ...harnesses.codex as Harness, profile: claudeCodeProfile };
    await w.run(false, { agent: "kaveh" });
    await w.run(false, { agent: "jamshid" });
    const section = (prompt: string) => /"handover": \{[\s\S]*?"worktree"/.exec(prompt)?.[0];
    expect(section(w.calls[0]!.prompt)).toBeDefined();
    expect(section(w.calls[1]!.prompt)).toBe(section(w.calls[0]!.prompt));
  });

  test("only a Codex agent is told how Codex code execution names Conveyor's tools", async () => {
    const w = await world();
    const config = w.deps.config as unknown as { runners: Record<string, unknown>; agents: Record<string, unknown> };
    config.runners.claude = { type: "claude-code", command: "claude" };
    config.agents.jamshid = { ...config.agents.kaveh as object, name: "Jamshid", runner: "claude", workspaceAccess: "read-only" };
    const harnesses = w.deps.harnesses as Record<string, unknown>;
    harnesses["claude-code"] = { ...harnesses.codex as Harness, profile: claudeCodeProfile };
    await w.run(false, { agent: "kaveh" });
    await w.run(false, { agent: "jamshid" });
    const [codex, claude] = [w.calls[0]!.prompt, w.calls[1]!.prompt];
    expect(codex).toContain("This run is granted: agent.reportProgress.");
    expect(codex).toContain("In Codex code execution, the callable names of these tools are normalized as follows:");
    expect(codex).toContain("agent.reportProgress → tools.mcp__conveyor__agent_reportProgress");
    expect(codex).toContain("ALL_TOOLS");
    expect(claude).toContain("This run is granted: agent.reportProgress.");
    expect(claude).not.toContain("Codex");
    expect(claude).not.toContain("tools.mcp__conveyor__");
    expect(claude).not.toContain("ALL_TOOLS");
    // The run's MCP server explains the same to its agent.
    expect(w.leases[0]!.toolNameGuidance).toBe(codexProfile.toolNameGuidance);
    expect(w.leases[1]!.toolNameGuidance).toBeUndefined();
  });

  test("a read-only agent gets network (web search) but no writable roots", async () => {
    const w = await world();
    Object.assign(w.deps.config.agents.shirin!, { network: true, writableRoots: [w.root] });
    expect((await w.run(false, { agent: "shirin" })).status).toBe("pass");
    expect(w.calls[0]!.sandbox).toBe("read-only");
    expect(w.calls[0]!.network).toBe(true);
    expect(w.calls[0]!.writableRoots).toBeUndefined();
  });

  test("an agent without network gets none", async () => {
    const w = await world();
    expect((await w.run(false)).status).toBe("pass");
    expect(w.calls[0]!.network).toBeUndefined();
  });

  test("passes the run's abort signal to the harness", async () => {
    const w = await world();
    w.setBehaviour((call) => { expect(call.signal).toBeDefined(); return {}; });
    await w.run(false);
    expect(w.calls[0]!.signal).toBe(w.controller.signal);
    w.controller.abort();
    expect(w.calls[0]!.signal?.aborted).toBe(true);
  });

  test("a question parks the action and records what is needed to resume", async () => {
    const w = await world();
    w.setBehaviour(asks("Which database?"));
    const result = await w.run(false);
    expect(result).toEqual({ status: "pending", message: "Waiting for an answer: Which database?" });
    expect(w.leases[0]!.closed).toBe(true);
    expect(w.store.listRunsForExecution("i1", "implementation", "producer", "key-1")[0]).toMatchObject({ status: "succeeded", sessionId: "sess-1" });
  });

  test("a question answered before the run returned is continued on the next poll", async () => {
    const w = await world();
    w.setBehaviour((call, runId, store) => {
      const result = asks("Which database?")(call, runId, store);
      store.answerQuestion(store.listOpenQuestions()[0]!.id, "web", { answer: "SQLite" });
      return result;
    });
    expect(await w.run(false)).toEqual({ status: "pending", message: "Waiting for an answer: Which database?", after: 0 });
    w.setBehaviour(() => ({ summary: "Used SQLite" }));
    expect((await w.run(true)).status).toBe("pass");
    expect(w.calls[1]!.answeredQuestion).toEqual({ question: "Which database?", answer: "SQLite" });
  });

  test("an open question stays pending without running the harness again", async () => {
    const w = await world();
    w.setBehaviour(asks("Which database?"));
    await w.run(false);
    const again = await w.run(true);
    expect(again).toEqual({ status: "pending", message: "Waiting for an answer: Which database?" });
    expect(w.calls).toHaveLength(1);
    expect(w.leases).toHaveLength(1);
  });

  test("a resume-capable and an incapable harness produce the same outcome once the question is answered", async () => {
    const outcomes: Array<Record<string, unknown>> = [];
    const finalCalls: Call[] = [];
    for (const sessionResume of [true, false]) {
      const w = await world({ sessionResume });
      w.setBehaviour(asks("Which database?"));
      await w.run(false);
      answer(w, "PostgreSQL");
      w.deps.config.agents.kaveh!.tasks = ["conversation.get"];
      w.setBehaviour(() => ({ summary: "Used PostgreSQL" }));
      const result = await w.run(true);
      expect(result.status).toBe("pass");
      outcomes.push(stripRun(outcome(result)));
      finalCalls.push(w.calls[1]!);
      expect(w.calls).toHaveLength(2);
      expect(w.calls[1]!.prompt).toContain("conversation.get → tools.mcp__conveyor__conversation_get");
      expect(w.calls[1]!.prompt).not.toContain("tools.mcp__conveyor__agent_reportProgress");
      expect(w.calls[1]!.prompt).toContain("Do not invent status names such as blocked-external");
    }
    expect(outcomes[0]).toEqual(outcomes[1]!);
    expect(outcomes[0]).toEqual({ agentId: "kaveh", status: "done", summary: "Used PostgreSQL", reason: null });

    const [resumed, fresh] = finalCalls as [Call, Call];
    expect(resumed.resumeSessionId).toBe("sess-1");
    expect(resumed.answeredQuestion).toEqual({ question: "Which database?", answer: "PostgreSQL" });
    expect(resumed.prompt).toContain("PostgreSQL");
    expect(fresh.resumeSessionId).toBeUndefined();
    expect(fresh.answeredQuestion).toBeUndefined();
    expect(fresh.prompt).toContain("You are Kaveh.");
    expect(fresh.prompt).toContain("Which database?");
    expect(fresh.prompt).toContain("PostgreSQL");
  });

  test("a capable harness without a recorded session gets a fresh attempt with the answer", async () => {
    const w = await world({ sessionResume: true });
    w.setBehaviour((_c, runId, store) => {
      store.openQuestion({ issueId: "i1", runId, prompt: "Which?", reason: "r", options: [] });
      return { outcome: "failure", status: "needs-input", summary: "Asked", reason: "Which?", sessionId: null };
    });
    await w.run(false);
    answer(w, "A");
    w.setBehaviour(() => ({}));
    expect((await w.run(true)).status).toBe("pass");
    expect(w.calls[1]!.resumeSessionId).toBeUndefined();
    expect(w.calls[1]!.prompt).toContain("Which?");
  });

  test("a crash during the resumed run keeps the answer for the next attempt", async () => {
    const w = await world({ sessionResume: false });
    w.setBehaviour(asks("Which database?"));
    await w.run(false);
    answer(w, "PostgreSQL");
    w.setBehaviour(() => { throw new Error("crashed"); });
    await expect(w.run(true)).rejects.toThrow("crashed");
    w.setBehaviour(() => ({ summary: "Used PostgreSQL" }));
    expect((await w.run(true)).status).toBe("pass");
    expect(w.calls[2]!.prompt).toContain("Which database?");
    expect(w.calls[2]!.prompt).toContain("PostgreSQL");
  });

  test("a fresh execution of the same stage receives an earlier answered question", async () => {
    const w = await world();
    w.setBehaviour(asks("Old question?"));
    await w.run(false);
    answer(w, "old answer");
    w.setBehaviour(() => ({}));
    // A later visit of the same stage: a different execution key, resumed after a crash before any run.
    const other = await runTask(registry.require("agent.run"), {
      context: {}, config: { agent: "kaveh" }, deps: w.deps,
      instance: { id: "implement", stage: "implementation", idempotencyKey: "key-2", resumed: true },
    });
    expect(other.status).toBe("pass");
    expect(w.calls[1]!.resumeSessionId).toBeUndefined();
    expect(w.calls[1]!.prompt).toContain("Old question?");
    expect(w.calls[1]!.prompt).toContain("old answer");
  });

  test("a resumed execution that never asked a question runs a fresh attempt", async () => {
    const w = await world();
    w.setBehaviour(() => ({}));
    expect((await w.run(true)).status).toBe("pass");
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]!.prompt).toContain('"answeredQuestions": {\n      "count": 0');
  });

  describe("return-to-planning", () => {
    const withPlanning = (w: World, stages: string[]) => {
      const config = w.deps.config as unknown as Record<string, unknown>;
      config.repositories = { repo: { pipeline: "p" } };
      config.pipelines = { p: { stages: stages.map((id) => ({ id })) } };
    };
    const returns = (reason: string | null) => ({ outcome: "failure" as const, status: "return-to-planning", summary: "Plan is wrong", reason });

    test("returns the item to the planning stage with the reason", async () => {
      const w = await world();
      withPlanning(w, ["planning", "implementation"]);
      w.setBehaviour(() => returns("AC-1.2 cannot be tested through the public interface"));
      expect(await w.run(false)).toEqual({
        status: "fail", message: "AC-1.2 cannot be tested through the public interface", route: { return: "planning" },
      });
    });

    test("is refused without a reason, saying a reason is required", async () => {
      const w = await world();
      withPlanning(w, ["planning", "implementation"]);
      w.setBehaviour(() => returns("   "));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("a reason is required");
    });

    test("is refused when the stages have no planning stage, naming it", async () => {
      const w = await world();
      withPlanning(w, ["implementation"]);
      w.setBehaviour(() => returns("Wrong case"));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("planning");
    });
  });

  describe("return-to-refinement", () => {
    const withStages = (w: World, stages: string[]) => {
      Object.assign(w.deps.config, {
        repositories: { repo: { pipeline: "p" } },
        pipelines: { p: { stages: stages.map((id) => ({ id })) } },
      });
    };
    const returns = (reason: string | null, status = "return-to-refinement") => ({ outcome: "failure" as const, status, summary: "Criterion is wrong", reason });
    const all = ["refinement", "planning", "implementation"];

    test("returns the item to the refinement stage", async () => {
      const w = await world();
      withStages(w, all);
      w.setBehaviour(() => returns("AC-3 needs a [Manual] marker"));
      expect(await w.run(false)).toEqual({ status: "fail", message: "AC-3 needs a [Manual] marker", route: { return: "refinement" } });
    });

    test("an unknown near-miss status is still an invalid result", async () => {
      const w = await world();
      withStages(w, all);
      w.setBehaviour(() => returns("Wrong", "return-to-refinment"));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain('unexpected failure status "return-to-refinment"');
    });

    test("carries the reason trimmed", async () => {
      const w = await world();
      withStages(w, all);
      w.setBehaviour(() => returns("  \n AC-4 bundles two behaviours: split it into two criteria \n "));
      expect(await w.run(false)).toMatchObject({ message: "AC-4 bundles two behaviours: split it into two criteria", route: { return: "refinement" } });
    });

    test.each([["   "], [""], [null]])("is refused for the reason %j, saying a reason is required", async (reason) => {
      const w = await world();
      withStages(w, all);
      w.setBehaviour(() => returns(reason));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("a reason is required");
      expect((result as { message: string }).message).toContain("refinement");
    });

    test("is refused when the stages have no refinement stage, naming it", async () => {
      const w = await world();
      withStages(w, ["planning", "implementation"]);
      w.setBehaviour(() => returns("Wrong criterion"));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("no refinement stage");
    });

    test("is refused, without throwing, when no pipeline is configured", async () => {
      const w = await world();
      w.setBehaviour(() => returns("Wrong criterion"));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("no refinement stage");
    });

    test("a missing reason is reported before a missing stage", async () => {
      const w = await world();
      withStages(w, ["planning"]);
      w.setBehaviour(() => returns(""));
      const result = await w.run(false);
      expect(result).toMatchObject({ status: "fail", route: { stop: "error" } });
      expect((result as { message: string }).message).toContain("a reason is required");
    });

    test("after the return and a criteria change, only a freshly recorded plan passes the gate", async () => {
      const w = await world();
      withStages(w, all);
      Object.assign(w.deps.config, { labels: { enrollment: "conveyor", metadata: { noSplit: "conveyor:no-split" } } });
      const issue = (body: string) => ({ id: "i1", number: 7, url: "https://x/7", title: "Fix it", body, state: "open" as const, labels: ["conveyor"], updatedAt: "2026-01-01T00:00:00Z" });
      const body = [
        "<!-- conveyor:acceptance-criteria:start -->",
        "- [ ] One <!-- conveyor:criterion:AC-1 -->", "- [ ] Two <!-- conveyor:criterion:AC-2 -->",
        "<!-- conveyor:acceptance-criteria:end -->", "",
      ].join("\n");
      let source = issue(body);
      w.store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "Fix it", body, sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      Object.assign(w.deps, {
        items: {
          getIssue: async () => source,
          managedRevision: (text: string) => parseManagedSections(text).revision,
          updateManagedSection: async (input: { section: ManagedSectionName; markdown: string; expectedRevision: string; baseBody: string }) => {
            source = { ...source, body: upsertManagedSection(input.baseBody, input.section, input.markdown, input.expectedRevision) };
            return source;
          },
        },
      });
      const kase = (id: string, criterionId: string) => ({ id, criterionId, proves: "p", boundary: "b", setup: "s", action: "a", expected: "e", kind: "behaviour" });
      const constraints = { mustNotTouch: ["x"], reuse: ["y"], redLines: ["z"] };
      const tool = (name: string, input: unknown) => runTask(registry.require(name), {
        context: {}, config: {}, deps: w.deps, input, actor: "agent", instance: { id: name, stage: "planning", idempotencyKey: "k", resumed: false },
      } as never);
      const gate = async () => {
        const loaded = (outcome(await tool("item.load", {}) as TaskResult)) as unknown as Partial<TaskContext>["item"];
        return runTask(registry.require("item.testPlanComplete"), {
          context: { item: loaded }, config: {}, deps: w.deps, instance: { id: "g", stage: "planning", idempotencyKey: "k", resumed: false },
        } as never);
      };
      await tool("item.setTestPlan", { cases: [kase("AC-1.1", "AC-1"), kase("AC-2.1", "AC-2")], constraints });
      expect((await gate()).status).toBe("pass");

      w.setBehaviour(() => returns("AC-2 needs a [Manual] marker"));
      expect(await w.run(false)).toMatchObject({ status: "fail", route: { return: "refinement" } });

      await tool("item.setCriteria", { criteria: [{ id: "AC-1", text: "One" }, { id: "AC-2", text: "Two [Manual]" }, { id: "AC-3", text: "Three" }] });
      expect(await gate()).toMatchObject({ status: "fail", message: expect.stringContaining("recorded again") });
      await tool("item.setTestPlan", { cases: [kase("AC-1.1", "AC-1"), { ...kase("AC-2.1", "AC-2"), kind: "manual" }, kase("AC-3.1", "AC-3")], constraints });
      expect((await gate()).status).toBe("pass");
    });

    test("the two returns route to their own stages, never swapped", async () => {
      const planning = await world();
      withStages(planning, all);
      planning.setBehaviour(() => returns("Plan is wrong", "return-to-planning"));
      expect(await planning.run(false)).toMatchObject({ route: { return: "planning" } });
      const refinement = await world();
      withStages(refinement, all);
      refinement.setBehaviour(() => returns("Criterion is wrong"));
      expect(await refinement.run(false)).toMatchObject({ route: { return: "refinement" } });
    });
  });

  test.each([
    ["blocked", "Cannot reach the registry"],
    ["rejected", "Out of scope"],
  ])("%s stops with the agent's reason", async (status, reason) => {
    const w = await world();
    w.setBehaviour(() => ({ outcome: "failure", status, summary: "No go", reason }));
    expect(await w.run(false)).toEqual({ status: "fail", message: reason, route: { stop: status } });
    expect(w.calls[0]!.prompt).toContain("name the concrete blocker, the evidence that established it, and the exact action");
    expect(w.store.listConversationMessages("i1").at(-1)?.message).toBe(
      `Implementation stopped as ${status}.\n\n**Why:** ${reason}.\n\n**Summary:** No go.`,
    );
  });

  test("treats a shutdown-only control socket blocker as interrupted, but preserves a substantive blocker", async () => {
    const w = await world();
    w.controller.abort();
    w.setBehaviour(() => ({ outcome: "failure", status: "blocked", summary: "Conveyor calls failed: socket connection was closed unexpectedly", reason: "The socket connection was closed unexpectedly" }));
    expect(await w.run(false)).toEqual({ status: "fail", message: "Agent control connection was interrupted by service shutdown", route: { stop: "interrupted" } });
    expect(w.store.listRunsForExecution("i1", "implementation", "producer", "key-1")[0]).toMatchObject({ status: "interrupted" });

    const substantive = await world();
    substantive.controller.abort();
    substantive.setBehaviour(() => ({ outcome: "failure", status: "blocked", summary: "Socket connection was closed unexpectedly", reason: "Permission denied while publishing after the socket connection was closed unexpectedly" }));
    expect(await substantive.run(false)).toEqual({ status: "fail", message: "Permission denied while publishing after the socket connection was closed unexpectedly", route: { stop: "blocked" } });
  });

  test("changes-requested with a finding recorded in the run passes so the gates decide", async () => {
    const w = await world();
    w.setBehaviour((_call, runId, store) => {
      new ReviewFindings(store.sqlite()).create({ issueId: "i1", runId, author: "kaveh", headSha: "h1", body: "Rename this" });
      return { outcome: "failure", status: "changes-requested", summary: "Needs work", reason: "see findings" };
    });
    const result = await w.run(false);
    expect(result.status).toBe("pass");
    expect(outcome(result)).toMatchObject({ status: "changes-requested", reason: "see findings" });
  });

  test.each(["earlier-agent", "imported"] as const)("changes-requested reuses an open %s finding without creating a duplicate", async (source) => {
    const w = await world();
    const findings = new ReviewFindings(w.store.sqlite());
    if (source === "earlier-agent") {
      findings.create({ issueId: "i1", runId: "earlier", author: "reviewer", headSha: "older-head", body: "Still needs fixing" });
    } else {
      findings.importNative("i1", [{ providerKey: "thread:1", author: "review-bot", trusted: true, body: "Still needs fixing", url: "https://x/7#review", path: null, line: null, resolved: false }], "older-head", "2026-01-01T00:00:00Z");
    }
    const original = findings.list("i1")[0]!;
    for (const outcome of ["failure", "success"] as const) {
      w.setBehaviour(() => ({ outcome, status: "changes-requested", summary: `Needs work: ${original.id}`, reason: outcome === "failure" ? "see existing finding" : null }));
      expect((await w.run(false)).status).toBe("pass");
      expect(findings.list("i1").map((finding) => finding.id)).toEqual([original.id]);
    }
    expect(w.calls[0]!.prompt).toContain("do not create duplicate findings");
  });

  test("changes-requested with no finding is an error stop", async () => {
    const w = await world();
    w.setBehaviour(() => ({ outcome: "failure", status: "changes-requested", summary: "Needs work", reason: "no evidence" }));
    expect(await w.run(false)).toEqual({
      status: "fail", message: "Reviewer requested changes without an open finding for this item", route: { stop: "error" },
    });
  });

  test.each(["resolved", "dismissed", "withdrawn"] as const)("changes-requested cannot reuse a %s finding", async (state) => {
    const w = await world();
    const findings = new ReviewFindings(w.store.sqlite());
    findings.importNative("i1", [{ providerKey: "thread:1", author: "reviewer", trusted: true, body: "Old finding", url: "https://x/7#review", path: null, line: null, resolved: false }], "older-head", "2026-01-01T00:00:00Z");
    const finding = findings.list("i1")[0]!;
    if (state === "resolved") findings.resolve("i1", finding.id, "reviewer");
    else if (state === "dismissed") findings.dismiss("i1", finding.id, { actor: "owner", reason: "does not apply", at: "2026-01-02T00:00:00Z" });
    else findings.importNative("i1", [], "current-head", "2026-01-02T00:00:00Z");
    expect(findings.get("i1", finding.id)?.state).toBe(state);
    w.setBehaviour(() => ({ outcome: "failure", status: "changes-requested", summary: "Needs work", reason: "old finding" }));
    expect(await w.run(false)).toMatchObject({ status: "fail", route: { stop: "error" } });
  });

  test("an open finding for another item does not justify changes-requested even when created by this run", async () => {
    const w = await world();
    w.store.upsertIssue({ id: "other", repositoryId: "repo", sourceNumber: 8, sourceUrl: "https://x/8", title: "Other item", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
    w.setBehaviour((_call, runId, store) => {
      new ReviewFindings(store.sqlite()).create({ issueId: "other", runId, author: "reviewer", headSha: "head", body: "Other item defect" });
      return { outcome: "failure", status: "changes-requested", summary: "Needs work", reason: "unrelated finding" };
    });
    expect(await w.run(false)).toMatchObject({ status: "fail", route: { stop: "error" } });
  });

  test("an unknown failure status is an actionable invalid result", async () => {
    const w = await world();
    w.setBehaviour(() => ({ outcome: "failure", status: "blocked-external", summary: "Hm", reason: "because" }));
    const result = await w.run(false) as Extract<TaskResult, { status: "fail" }>;
    expect(result.route).toEqual({ stop: "error" });
    expect(result.message).toContain("Agent returned an invalid result");
    expect(result.message).toContain("blocked-external");
  });

  test("needs-input without an open question is an actionable invalid result", async () => {
    const w = await world();
    w.setBehaviour(() => ({ outcome: "failure", status: "needs-input", summary: "Hm", reason: "?" }));
    const result = await w.run(false) as Extract<TaskResult, { status: "fail" }>;
    expect(result.route).toEqual({ stop: "error" });
    expect(result.message).toContain("Agent returned an invalid result");
    expect(result.message).toContain("question");
  });

  test("a harness failure marks the run failed, closes the lease and propagates", async () => {
    const w = await world();
    w.setBehaviour(() => { throw new Error("codex crashed"); });
    await expect(w.run(false)).rejects.toThrow("codex crashed");
    expect(w.leases[0]!.closed).toBe(true);
    expect(w.store.getRun(w.leases[0]!.runId)?.status).toBe("failed");
  });

  test("requires a configured agent", async () => {
    const w = await world();
    await expect(w.run(false, { agent: "nobody" })).rejects.toThrow("unknown agent: nobody");
    await expect(w.run(false, {})).rejects.toThrow();
  });
});

describe("agent tools", () => {
  const tool = (w: World, name: string, input: unknown, run: { id: string; actor: { id: string; name: string; title: string } | null } | undefined) =>
    runTask(registry.require(name), {
      context: {}, config: {}, deps: { store: w.store, config: {}, issueId: "i1", ...(run ? { run } : {}) } as unknown as TaskDeps, input,
      instance: { id: name, stage: "implementation", idempotencyKey: "k", resumed: false },
    });
  const actor = { id: "kaveh", name: "Kaveh", title: "Implementer" };

  async function withRun() {
    const w = await world();
    w.setBehaviour(() => ({}));
    await w.run(false);
    return { w, run: { id: w.leases[0]!.runId, actor } };
  }
  const events = (w: World, runId: string) => w.store.listRunEventsPage(runId, { limit: 50 }).events.map((e: { type: string; payload: unknown }) => [e.type, e.payload]);

  test("askQuestion normalizes a value-backed structured choice and records the event", async () => {
    const { w, run } = await withRun();
    const result = await tool(w, "agent.askQuestion", {
      prompt: "Which?", reason: "Need it", options: [{ label: " Current main commit ", value: " current-main ", description: "Use the current main commit." }], allowFreeText: false, maxSelections: 2,
    }, run);
    const questionId = (outcome(result) as { questionId: string }).questionId;
    expect(outcome(result)).toEqual({ accepted: true, questionId });
    expect(w.store.getQuestion(questionId)).toMatchObject({
      prompt: "Which?", reason: "Need it", runId: run.id, allowFreeText: false, maxSelections: 2, minSelections: 1, status: "open",
      options: [{ id: "current-main", label: "Current main commit", description: "Use the current main commit." }],
    });
    expect(events(w, run.id)).toContainEqual(["question", { questionId }]);
  });

  test("askQuestion keeps valid choices when another choice is malformed", async () => {
    const { w, run } = await withRun();
    const result = await tool(w, "agent.askQuestion", {
      prompt: "Which?", reason: "Need it", options: [{ id: "yes", label: "Yes" }, null], allowFreeText: false,
    }, run);
    const questionId = (outcome(result) as { questionId: string }).questionId;
    expect(w.store.getQuestion(questionId)?.options).toEqual([{ id: "yes", label: "Yes" }]);
  });

  test("askQuestion rejects a question with neither a usable choice nor free text", async () => {
    const { w, run } = await withRun();
    await expect(tool(w, "agent.askQuestion", {
      prompt: "Which?", reason: "Need it", options: [{ id: "missing-label" }], allowFreeText: false,
    }, run)).rejects.toThrow("at least one valid choice or free-text input");
    expect(w.store.listOpenQuestions()).toEqual([]);
  });

  test("report tools record run events; reportProgress also posts to the conversation", async () => {
    const { w, run } = await withRun();
    for (const [name, event] of [["agent.reportRationale", "report_rationale"], ["agent.reportBlocker", "report_blocker"], ["agent.reportResult", "report_result"], ["agent.reportMilestone", "report_milestone"]] as const) {
      expect(outcome(await tool(w, name, { note: name }, run))).toEqual({ accepted: true });
      expect(events(w, run.id)).toContainEqual([event, { note: name }]);
    }
    await tool(w, "agent.reportProgress", { message: "Halfway" }, run);
    expect(events(w, run.id)).toContainEqual(["report_progress", { message: "Halfway" }]);
    const last = w.store.listConversationMessages("i1").at(-1)!;
    expect(last).toMatchObject({ actorType: "agent", actorId: "kaveh", actorName: "Kaveh", actorTitle: "Implementer", message: "Halfway", runId: run.id, stageId: "implementation" });
  });

  test("recordArtifact records one event for both legacy tool names", async () => {
    const { w, run } = await withRun();
    await tool(w, "agent.recordArtifact", { name: "log", path: "a.txt" }, run);
    expect(events(w, run.id)).toContainEqual(["record_artifact", { name: "log", path: "a.txt" }]);
  });

  test("progress without an actor records only the event", async () => {
    const { w, run } = await withRun();
    const before = w.store.listConversationMessages("i1").length;
    await tool(w, "agent.reportProgress", { message: "x" }, { id: run.id, actor: null });
    expect(w.store.listConversationMessages("i1")).toHaveLength(before);
  });

  test("a tool call needs a run", async () => {
    const { w } = await withRun();
    await expect(tool(w, "agent.reportRationale", {}, undefined)).rejects.toThrow("run");
  });

  test("conversation.get returns the issue's messages, capped at 100", async () => {
    const { w } = await withRun();
    for (let i = 0; i < 3; i++) w.store.appendConversationMessage({ issueId: "i1", runId: null, stageId: "implementation", actorType: "user", actorId: "u", actorName: "U", actorTitle: null, message: `m${i}` });
    const result = outcome(await tool(w, "conversation.get", { limit: 2 }, undefined)) as { issueId: string; messages: Array<{ message: string }> };
    expect(result.issueId).toBe("i1");
    expect(result.messages).toHaveLength(2);
    const all = outcome(await tool(w, "conversation.get", {}, undefined)) as { messages: unknown[] };
    expect(all.messages.length).toBeGreaterThanOrEqual(3);
    expect((await tool(w, "conversation.get", { limit: 1, extra: true }, undefined)).status).toBe("pass");
    expect(registry.require("conversation.get")).toMatchObject({ kind: "tool" });
  });
});

describe("agent.run toolchain paths", () => {
  const dir = async (w: World, name: string) => { const d = path.join(w.root, name); await mkdir(d, { recursive: true }); return d; };
  /** A run of the world's agent in another repository or at another stage. */
  const runAt = (w: World, repository: string, stage: string) => {
    Object.assign(w.deps, { repository: { id: repository, address: "o/r", folder: "/f", baseBranch: "main" } });
    Object.assign(w.context.run!, { stage });
    return runTask(registry.require("agent.run"), {
      context: w.context, deps: w.deps, config: { agent: "kaveh" },
      instance: { id: "implement", stage, idempotencyKey: `key-${repository}-${stage}`, resumed: false },
    });
  };
  const stageSettings = (w: World, repository: string, stage: string, settings: Record<string, unknown>) => {
    Object.assign(w.config.pipelines[repository]!.stages.find((candidate) => candidate.id === stage)!, { settings });
  };

  test("AC-1.1: a root path reaches the harness as its real path, and no key is passed without one", async () => {
    const w = await world();
    const sdk = await dir(w, "sdk");
    await symlink(sdk, path.join(w.root, "sdk-link"));
    expect((await w.run(false)).status).toBe("pass");
    expect("toolchainPaths" in w.calls[0]!).toBe(false);
    Object.assign(w.config.settings, { toolchainPaths: [path.join(w.root, "sdk-link")] });
    expect((await runAt(w, "repo", "implementation")).status).toBe("pass");
    expect(w.calls[1]!.toolchainPaths).toEqual([await realpath(sdk)]);
  });

  test("AC-1.2: a root path reaches the runs of every repository", async () => {
    const w = await world();
    const sdk = await dir(w, "sdk");
    Object.assign(w.config.settings, { toolchainPaths: [sdk] });
    expect((await runAt(w, "repo", "implementation")).status).toBe("pass");
    expect((await runAt(w, "other", "implementation")).status).toBe("pass");
    expect(w.calls.map((call) => call.toolchainPaths)).toEqual([[await realpath(sdk)], [await realpath(sdk)]]);
  });

  test("AC-2.1 and AC-2.2: a repository path reaches that repository's runs only", async () => {
    const w = await world();
    const sdkA = await dir(w, "sdkA");
    const sdkRoot = await dir(w, "sdkRoot");
    Object.assign(w.config.repositories.repo!, { settings: { toolchainPaths: [sdkA] } });
    expect((await runAt(w, "repo", "implementation")).status).toBe("pass");
    expect((await runAt(w, "other", "implementation")).status).toBe("pass");
    expect(w.calls[0]!.toolchainPaths).toEqual([await realpath(sdkA)]);
    expect("toolchainPaths" in w.calls[1]!).toBe(false);
    Object.assign(w.config.settings, { toolchainPaths: [sdkRoot] });
    expect((await runAt(w, "other", "implementation")).status).toBe("pass");
    expect(w.calls[2]!.toolchainPaths).toEqual([await realpath(sdkRoot)]);
  });

  test("AC-2.3: the deprecated repository list is mounted for its repository only, each path once", async () => {
    const w = await world();
    const sdkOld = await dir(w, "sdkOld");
    const sdkA = await dir(w, "sdkA");
    Object.assign(w.config.repositories.repo!, { agentToolchainPaths: { paths: [sdkOld, sdkA] } });
    Object.assign(w.config.repositories.repo!, { settings: { toolchainPaths: [sdkA] } });
    expect((await runAt(w, "repo", "implementation")).status).toBe("pass");
    expect((await runAt(w, "other", "implementation")).status).toBe("pass");
    expect(w.calls[0]!.toolchainPaths).toEqual([await realpath(sdkOld), await realpath(sdkA)]);
    expect("toolchainPaths" in w.calls[1]!).toBe(false);
  });

  test("AC-3.1 and AC-3.2: a stage path reaches that stage's runs of its repository only", async () => {
    const w = await world();
    const sdkStage = await dir(w, "sdkStage");
    stageSettings(w, "repo", "implementation", { toolchainPaths: [sdkStage] });
    expect((await runAt(w, "repo", "implementation")).status).toBe("pass");
    expect((await runAt(w, "repo", "review")).status).toBe("pass");
    expect((await runAt(w, "other", "implementation")).status).toBe("pass");
    expect(w.calls[0]!.toolchainPaths).toEqual([await realpath(sdkStage)]);
    expect("toolchainPaths" in w.calls[1]!).toBe(false);
    expect("toolchainPaths" in w.calls[2]!).toBe(false);
  });

  test("AC-3.3: root, repository and stage paths are mounted together in that order", async () => {
    const w = await world();
    const [sdkRoot, sdkRepo, sdkStage] = [await dir(w, "sdkRoot"), await dir(w, "sdkRepo"), await dir(w, "sdkStage")] as [string, string, string];
    Object.assign(w.config.settings, { toolchainPaths: [sdkRoot] });
    Object.assign(w.config.repositories.repo!, { settings: { toolchainPaths: [sdkRepo] } });
    stageSettings(w, "repo", "implementation", { toolchainPaths: [sdkStage] });
    expect((await runAt(w, "repo", "implementation")).status).toBe("pass");
    expect(w.calls[0]!.toolchainPaths).toEqual(await Promise.all([sdkRoot, sdkRepo, sdkStage].map((d) => realpath(d))));
  });

  test("AC-4.2: a write-capable agent gets a toolchain path read-only, outside its writable roots", async () => {
    const w = await world();
    const sdk = await dir(w, "sdk");
    await mkdir(path.join(homedir(), ".cache"), { recursive: true });
    const cache = await mkdtemp(path.join(homedir(), ".cache/conveyor-agent-"));
    directories.push(cache);
    Object.assign(w.config.settings, { toolchainPaths: [sdk] });
    Object.assign(w.config.agents.kaveh!, { workspaceAccess: "workspace-write", writableRoots: [cache] });
    expect((await runAt(w, "repo", "implementation")).status).toBe("pass");
    expect(w.calls[0]!.toolchainPaths).toContain(await realpath(sdk));
    expect(w.calls[0]!.writableRoots).toContain(cache);
    expect(w.calls[0]!.writableRoots).not.toContain(sdk);
    expect(w.calls[0]!.writableRoots).not.toContain(await realpath(sdk));
  });

  test("AC-5.3: a link retargeted into a protected location after load fails the run before the harness starts", async () => {
    const w = await world();
    const safe = await dir(w, "safe");
    const link = path.join(w.root, "sdk-link");
    await symlink(safe, link);
    Object.assign(w.config.settings, { toolchainPaths: [link] });
    const protectedDirectory = await dir(w, path.join("state", "workspaces"));
    await rm(link);
    await symlink(protectedDirectory, link);
    const result = await runAt(w, "repo", "implementation").catch((error: Error) => error);
    expect(String(result instanceof Error ? result.message : JSON.stringify(result))).toContain("protected service location");
    expect(String(result instanceof Error ? result.message : JSON.stringify(result))).toContain(link);
    expect(w.calls).toEqual([]);
  });

  test("AC-7.3: a directory replaced by a file after load fails the stage run before the harness starts", async () => {
    const w = await world();
    const entry = await dir(w, "sdk");
    stageSettings(w, "repo", "implementation", { toolchainPaths: [entry] });
    await rm(entry, { recursive: true });
    await writeFile(entry, "now a file");
    const result = await runAt(w, "repo", "implementation").catch((error: Error) => error);
    const text = result instanceof Error ? result.message : JSON.stringify(result);
    expect(text).toContain(entry);
    expect(text).toContain("is not a directory");
    expect(w.calls).toEqual([]);
  });
});
