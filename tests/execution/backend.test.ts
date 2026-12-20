import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { defaultRunVariables } from "../../src/isolation/run-environment";
import { runClaudeCode } from "../../src/plugins/claude-code/claude-code";
import { runCodex } from "../../src/plugins/codex/codex";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { InfrastructureError, runTask } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { fakeBackend, type FakeBackend } from "../support/fake-backend";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporary(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-backend-"));
  directories.push(directory);
  return directory;
}

const RESULT = { version: 1, outcome: "success", status: "done", summary: "Done elsewhere", reason: null, metrics: {}, artifacts: [] };

describe("a script step on another backend", () => {
  async function step(execution: FakeBackend, signal?: AbortSignal) {
    const folder = await temporary();
    const deps = {
      store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => null },
      config: { settings: { interruptGraceMs: 10 } },
      repository: { id: "repo", address: "owner/my-app", folder, baseBranch: "main" },
      issueId: "i1", execution, ...(signal ? { signal } : {}),
    } as unknown as TaskDeps;
    return runTask(createTaskRegistry().require("script.run"), {
      // No such script exists here: only the backend has to be able to run it.
      context: {}, deps, config: { script: "/elsewhere/deploy.ts", recovery: "replay-safe", sandbox: false },
      instance: { id: "deploy", stage: "deploy", idempotencyKey: "key-1", resumed: false },
    });
  }

  test("gives the script its request and records the result it wrote", async () => {
    const requests: unknown[] = [];
    const backend = fakeBackend((process) => {
      requests.push(JSON.parse(process.input));
      const text = JSON.stringify(RESULT);
      process.stdout(text.slice(0, 10));
      process.stdout(text.slice(10));
      process.exit(0);
    });
    expect(await step(backend)).toMatchObject({ status: "pass", output: { passed: true, summary: "Done elsewhere" } });
    expect(requests).toEqual([expect.objectContaining({ phase: "apply", idempotencyKey: "key-1", stageId: "deploy" })]);
    expect(backend.scripts).toEqual([expect.objectContaining({ confinement: "host", command: expect.arrayContaining(["/elsewhere/deploy.ts"]) })]);
    expect(backend.closed).toBe(1);
  });

  test("an interrupt asks the script to stop, kills it after the grace period and fails the step", async () => {
    const controller = new AbortController();
    const stops: string[][] = [];
    const backend = fakeBackend((process) => { stops.push(process.stops); controller.abort(); });
    const error = await step(backend, controller.signal).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InfrastructureError);
    expect((error as Error).message).toContain("process was interrupted");
    expect(stops).toEqual([["terminate", "kill"]]);
    expect(backend.closed).toBe(1);
  });

  test("a run interrupted before its script started is stopped at once", async () => {
    const backend = fakeBackend(() => undefined);
    await expect(step(backend, AbortSignal.abort())).rejects.toThrow("process was interrupted");
  });
});

describe("an agent run on another backend", () => {
  async function input(execution: FakeBackend) {
    const root = await temporary();
    const workspace = path.join(root, "workspace");
    await mkdir(workspace);
    return {
      root, run: {
        // Not installed here: the backend supplies the harness.
        command: "harness-of-another-machine", workspace, artifactsDirectory: path.join(root, "artifacts"), prompt: "the prompt",
        sandbox: "read-only" as const, automaticApprovals: false, mcp: { command: process.execPath, args: ["mcp"] },
        interruptGraceMs: 10, execution,
      },
    };
  }

  async function claude(execution: FakeBackend, options: { signal?: AbortSignal; onEvent?: (event: unknown) => void } = {}) {
    const { root, run } = await input(execution);
    return runClaudeCode({
      ...run, ...options,
      env: { ...defaultRunVariables(), CLAUDE_CONFIG_DIR: path.join(root, "config"), CLAUDE_CODE_OAUTH_TOKEN: "the-real-token" },
    });
  }

  test("Claude Code streams its events while it runs and returns its result", async () => {
    const seen: string[] = [];
    const prompts: string[] = [];
    const backend = fakeBackend((process) => {
      prompts.push(process.input);
      process.stdout('{"type":"system","session_id":"s-1"}\n');
      const finish = () => {
        // The first event arrived while the process was still running.
        if (seen.length === 0) return void setTimeout(finish, 1);
        process.stdout(`${JSON.stringify({ type: "result", is_error: false, session_id: "s-1", usage: { input_tokens: 2, output_tokens: 3 }, structured_output: RESULT })}\n`);
        process.exit(0);
      };
      finish();
    });
    const envelope = await claude(backend, { onEvent: (event) => seen.push((event as { type: string }).type) });
    expect(envelope).toMatchObject({ sessionId: "s-1", stageResult: { summary: "Done elsewhere" }, usage: { inputTokens: 2, outputTokens: 3 } });
    expect(seen).toEqual(["system", "result"]);
    expect(prompts).toEqual(["the prompt"]);
    const { launch } = backend.agents[0]!;
    expect(launch.argv[0]).toBe("/worker/bin/harness");
    // The backend's relay and placeholder reach the harness; the credential does not.
    expect(launch.environment).toMatchObject({ ANTHROPIC_BASE_URL: "http://127.0.0.1:3140", CLAUDE_CODE_OAUTH_TOKEN: "placeholder-of-this-run" });
    expect(JSON.stringify(launch)).not.toContain("the-real-token");
    expect(backend.closed).toBe(1);
  });

  test("interrupting Claude Code stops its process and reports the interrupt", async () => {
    const controller = new AbortController();
    const stops: string[][] = [];
    const backend = fakeBackend((process) => { stops.push(process.stops); controller.abort(); });
    await expect(claude(backend, { signal: controller.signal })).rejects.toMatchObject({ kind: "interrupted" });
    expect(stops).toEqual([["terminate", "kill"]]);
    expect(backend.closed).toBe(1);
  });

  test("Codex runs through the same port", async () => {
    const backend = fakeBackend((process) => {
      const { argv } = backend.agents[0]!.launch;
      process.stdout('{"type":"thread.started","thread_id":"t-1"}\n');
      void writeFile(argv[argv.indexOf("-o") + 1]!, JSON.stringify(RESULT)).then(() => process.exit(0));
    });
    const { root, run } = await input(backend);
    await mkdir(path.join(root, "codex"));
    const envelope = await runCodex({ ...run, env: { ...defaultRunVariables(), CODEX_HOME: path.join(root, "codex") } });
    expect(envelope).toMatchObject({ sessionId: "t-1", stageResult: { summary: "Done elsewhere" } });
    expect(backend.agents[0]!.launch.argv[0]).toBe("/worker/bin/harness");
    expect(backend.closed).toBe(1);
  });
});

test("the shell prefix Claude Code's commands run through carries the backend's proxy", async () => {
  const prefixes: string[] = [];
  const backend = fakeBackend((process) => {
    void readFile(backend.agents[0]!.launch.files![0]!, "utf8").then((text) => { prefixes.push(text); process.exit(1); });
  });
  const root = await temporary();
  await mkdir(path.join(root, "workspace"));
  await expect(runClaudeCode({
    command: "claude", workspace: path.join(root, "workspace"), artifactsDirectory: path.join(root, "artifacts"), prompt: "p", sandbox: "read-only", automaticApprovals: false,
    mcp: { command: process.execPath, args: [] }, execution: backend,
    env: { ...defaultRunVariables(), CLAUDE_CONFIG_DIR: path.join(root, "config"), CLAUDE_CODE_OAUTH_TOKEN: "the-real-token" },
  })).rejects.toMatchObject({ kind: "process", exitCode: 1 });
  expect(prefixes[0]).toContain("export HTTPS_PROXY='http://127.0.0.1:3128'");
});
