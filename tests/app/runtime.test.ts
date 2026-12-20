import { afterEach, describe, expect, test } from "bun:test";
import { readlinkSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConfiguredStageRuntime } from "../../src/app/runtime";
import { loadConfig } from "../../src/config/load";
import type { StageConfig } from "../../src/config/schema";
import { resolveFilesystemPath } from "../../src/core/paths";
import { ConveyorStore } from "../../src/db/store";
import type { CheckRunResult, Harness } from "../../src/harness/types";
import { codexProfile } from "../../src/plugins/codex/profile";
import { PLUGINS } from "../../src/plugins";
import type { RunEnvelope } from "../../src/runner/result";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/** What a legacy script reports about how it was launched: PID namespaces, HOME, network namespace and a host canary. */
const PROBE_SOURCE = `
import { readFileSync, readlinkSync } from "node:fs";
const probe = () => ({
  nspid: readFileSync("/proc/self/status", "utf8").split("\\n").find((line) => line.startsWith("NSpid:")).split(/\\s+/).slice(1),
  home: process.env.HOME,
  netns: readlinkSync("/proc/self/ns/net"),
  canary: (() => { try { return readFileSync(process.env.CANARY_PATH, "utf8"); } catch { return null; } })(),
});
`;
const serviceProbe = (canary: string) => ({ nspid: [expect.stringMatching(/^\d+$/)], home: process.env.HOME, netns: readlinkSync("/proc/self/ns/net"), canary });

describe("ConfiguredStageRuntime", () => {
  test("runs configured producer and independent verifier with scoped MCP and journals usage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-runtime-"));
    directories.push(root);
    const repositoryTarget = path.join(root, "repository-target");
    const repository = path.join(root, "repository");
    await mkdir(repositoryTarget);
    await symlink(repositoryTarget, repository);
    const canary = path.join(root, "canary.txt");
    await writeFile(canary, "host-only");
    await writeFile(path.join(root, "deploy.ts"), `${PROBE_SOURCE}
await new Response(Bun.stdin.stream()).text();
console.log(JSON.stringify({ version: 1, outcome: "success", status: "done", summary: JSON.stringify(probe()), reason: null }));
`);
    await writeFile(path.join(root, "check.ts"), `${PROBE_SOURCE}
import { writeFile } from "node:fs/promises";
const input = JSON.parse(await new Response(Bun.stdin.stream()).text());
if (process.env.EVIDENCE_CAPTURE) {
  await writeFile(process.env.EVIDENCE_CAPTURE, JSON.stringify({
    cwd: process.cwd(),
    capture: process.env.EVIDENCE_CAPTURE,
    input,
    probe: probe(),
  }));
}
console.log(JSON.stringify({
  passed: false,
  commands: [
    { name: "Core tests", passed: false, output: "Executable not found in $PATH: dart" },
    { name: "Web tests", passed: true, output: "12 tests passed" },
  ],
}));
`);
    await writeFile(path.join(root, "agent.md"), "Implement only the requested issue.");
    await writeFile(path.join(root, "config.yml"), `
settings:
  database: ${root}/db.sqlite
  logs: ${root}/logs
  workspaces: ${root}/workspaces
  artifacts: ${root}/artifacts
  # A check script gets only what the configuration lists; EVIDENCE_CAPTURE is the service's.
  environment: { PATH: , EVIDENCE_CAPTURE: , CANARY_PATH: }
  httpsHosts: [root.example.com]
  writableRoots: [/opt/cache]
  toolchainPaths: [/opt/sdk]
web: {}
sources:
  github: { type: github }
runners:
  codex: { type: codex, command: codex }
  process: { type: json-process }
agents:
  worker:
    name: Implementer
    title: Senior Developer
    runner: codex
    model: gpt-test
    effort: low
    instructions: ./agent.md
    tools: [source.get_issue, conversation.get, run.report_progress, workspace.request_fetch]
  checker:
    name: Verifier
    title: Quality Verifier
    runner: codex
    effort: high
    instructions: ./agent.md
    workspaceAccess: read-only
    tools: [source.get_issue, run.report_progress, source.set_acceptance_criteria]
checks:
  verify: { verifier: checker, script: ./check.ts }
labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states: { done: "conveyor:done", blocked: "conveyor:blocked" }
  metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }
pipelines:
  default:
    successStatuses: [done]
    failureStatuses: [blocked, error]
    stages:
      - id: implementation
        run: { agent: worker }
        concurrency: 1
        enterCheck: verify
        exitCheck: verify
      - id: deploy
        run: { runner: process, script: ./deploy.ts }
        concurrency: 1
repositories:
  repo:
    source: github
    address: owner/repo
    folder: ${repository}
    pipeline: default
    agentEgress: {}
`);
    const config = await loadConfig(path.join(root, "config.yml"));
    const store = await ConveyorStore.open(config.settings.database);
    store.upsertRepository({
      id: "repo",
      configName: "repo",
      source: "github",
      address: "owner/repo",
      folder: repository,
      configHash: config.hash,
    });
    store.upsertIssue({
      id: "issue",
      repositoryId: "repo",
      sourceNumber: 1,
      sourceUrl: "https://github.com/owner/repo/issues/1",
      title: "Feature",
      body: "Requirements",
      sourceState: "open",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
    const issue = store.getIssue("issue")!;
    store.appendConversationMessage({
      issueId: issue.id,
      runId: null,
      stageId: "implementation",
      actorType: "user",
      actorId: "operator",
      actorName: "You",
      actorTitle: null,
      message: "Preserve the existing API.",
    });
    const grants: string[][] = [];
    const actors: unknown[] = [];
    const deliveryStates: unknown[] = [];
    const producerInputs: unknown[] = [];
    const checkInputs: unknown[] = [];
    const producerResult: RunEnvelope = {
      stageResult: {
        outcome: "success",
        status: "done",
        summary: "Implemented",
        reason: null,
        metrics: {},
      },
      sessionId: "producer-thread",
      usage: { inputTokens: 20, outputTokens: 5, cachedTokens: 2 },
      cost: { amount: 0, currency: "USD", source: "unavailable" },
      durationMs: 50,
      exitCode: 0,
      artifacts: [],
      stderr: "",
    };
    const runtime = new ConfiguredStageRuntime(
      config,
      store,
      {
        issue,
        repository: { id: "repo", address: "owner/repo", folder: repository, baseBranch: "main" },
        workspace: { path: repository, branch: "conveyor/1-r1-feature" },
        sourceGuidance: "Never close issues.",
      },
      {
        async create(input) {
          grants.push([...input.allowedTools]);
          actors.push(input.actor);
          deliveryStates.push(structuredClone(input.context.delivery));
          return { configuration: { command: "bun", args: ["mcp.ts"] }, async close() {} };
        },
      },
      { async run() {} },
      async () => ({
        pullRequest: { number: 18, state: "merged", merged: true },
        checks: [{ name: "Tests", conclusion: "success" }],
      }),
      {
        harnesses: {
          codex: {
            id: "codex",
            capabilities: { sessionResume: true },
            profile: codexProfile,
            run: async () => { throw new Error("agent turns are not legacy runs"); },
            async runEphemeral(input) {
              producerInputs.push(input);
              return producerResult;
            },
            async check(input) {
              checkInputs.push(input);
              return {
                decision: "fail",
                status: "needs-intervention",
                reason: "The verification command could not start.",
                evidence: ["Core tests did not execute."],
                requiredFixes: ["Restore Dart to PATH."],
                criteria: [],
                sessionId: "check-thread",
                usage: { inputTokens: 10, outputTokens: 3, cachedTokens: 1 },
                durationMs: 25,
                exitCode: 0,
                stderr: "",
              };
            },
          },
        },
        async jsonProcess() {
          return {
            ...producerResult,
            stageResult: { ...producerResult.stageResult, summary: "Deployment completed" },
          };
        },
      },
    );
    const stage = config.pipelines.default!.stages[0]! as StageConfig;
    const context = {
      issue: issue as unknown as Record<string, unknown>,
      workspace: repository,
      stageId: stage.id,
      attempt: 1,
      feedback: null,
    };

    expect(await runtime.runProducer(stage, context)).toEqual(producerResult);
    const originalEvidenceCapture = process.env.EVIDENCE_CAPTURE;
    const originalCanary = process.env.CANARY_PATH;
    process.env.CANARY_PATH = canary;
    const evidenceCapture = path.join(repository, "evidence.json");
    process.env.EVIDENCE_CAPTURE = evidenceCapture;
    try {
      expect(await runtime.runCheck("verify", "exit", { ...context, producerResult })).toMatchObject({
        decision: "fail",
        sessionId: "check-thread",
      });
      const evidence = JSON.parse(await readFile(resolveFilesystemPath(evidenceCapture), "utf8"));
      // AC-19.1: a legacy check script keeps running directly on the host, with the service's HOME and network.
      expect(evidence.probe).toMatchObject(serviceProbe("host-only"));
      expect(evidence.probe.nspid).toHaveLength(1);
      expect(evidence).toMatchObject({
        cwd: resolveFilesystemPath(repository),
        capture: resolveFilesystemPath(evidenceCapture),
        input: {
          workspace: resolveFilesystemPath(repository),
          repository: { folder: resolveFilesystemPath(repository) },
        },
      });
    } finally {
      if (originalEvidenceCapture === undefined) delete process.env.EVIDENCE_CAPTURE;
      else process.env.EVIDENCE_CAPTURE = originalEvidenceCapture;
      if (originalCanary === undefined) delete process.env.CANARY_PATH;
      else process.env.CANARY_PATH = originalCanary;
    }
    expect(await runtime.runProducer(config.pipelines.default!.stages[1]! as StageConfig, {
      ...context,
      stageId: "deploy",
    })).toMatchObject({ stageResult: { summary: "Deployment completed" } });

    expect(producerInputs).toHaveLength(1);
    expect(checkInputs).toHaveLength(1);
    // AC-1.3: the resolved hosts reach the legacy producer and verifier too.
    expect((producerInputs[0] as { egress: { httpsHosts: string[] } }).egress.httpsHosts).toEqual(["root.example.com"]);
    expect((checkInputs[0] as { egress: { httpsHosts: string[] } }).egress.httpsHosts).toEqual(["root.example.com"]);
    expect(grants[0]).toEqual(["item.get", "conversation.get", "agent.reportProgress", "workspace.fetch"]);
    expect(grants[1]).toEqual(["item.get", "agent.reportProgress"]);
    expect((producerInputs[0] as { prompt: string }).prompt).toContain("workspace.fetch → tools.mcp__conveyor__workspace_fetch");
    expect((checkInputs[0] as { prompt: string }).prompt).toContain("item.get → tools.mcp__conveyor__item_get");
    expect((checkInputs[0] as { prompt: string }).prompt).not.toContain("tools.mcp__conveyor__item_setCriteria");
    expect((checkInputs[0] as { prompt: string }).prompt).not.toContain("tools.mcp__conveyor__workspace_fetch");
    expect(deliveryStates[1]).toEqual({
      pullRequest: { number: 18, state: "merged", merged: true },
      checks: [{ name: "Tests", conclusion: "success" }],
    });
    expect(actors).toEqual([
      { id: "worker", name: "Implementer", title: "Senior Developer" },
      { id: "checker", name: "Verifier", title: "Quality Verifier" },
    ]);
    expect((producerInputs[0] as { prompt: string }).prompt).toContain("Preserve the existing API.");
    expect((producerInputs[0] as { prompt: string }).prompt).toContain("Publish every interim update intended for the user exclusively through `agent.reportProgress`");
    expect((producerInputs[0] as { prompt: string }).prompt).toContain("continues for ten minutes without another report");
    expect((producerInputs[0] as { prompt: string }).prompt).toContain('"allowedFailureStatuses": [');
    expect((checkInputs[0] as { prompt: string }).prompt).toContain('"allowedFailureStatuses": [');
    expect((checkInputs[0] as { prompt: string }).prompt).toContain('"blocked"');
    expect(store.costSummary()).toMatchObject({
      runs: 3,
      inputTokens: 50,
      outputTokens: 13,
      durationMs: 125,
    });
    expect(store.listConversationMessages(issue.id, 20).map((message) => ({
      actor: message.actorName,
      message: message.message,
    }))).toEqual([
      { actor: "You", message: "Preserve the existing API." },
      {
        actor: "Conveyor",
        message: "Implementation started — Implementer (Senior Developer).",
      },
      {
        actor: "Implementer",
        message: "Implementation completed: Implemented.",
      },
      {
        actor: "Verifier",
        message: "Implementation exit verification failed: The verification command could not start. Required: Restore Dart to PATH. Evidence: Core tests did not execute.",
      },
      {
        actor: "Conveyor",
        message: "Deploy script started.",
      },
      {
        actor: "Conveyor",
        message: "Deploy script completed: Deployment completed.",
      },
    ]);
    // AC-18.1: a legacy script stage runs its real script directly on the host, whatever the access settings and agentEgress say.
    process.env.CANARY_PATH = canary;
    try {
      const real = new ConfiguredStageRuntime(
        config, store,
        { issue, repository: { id: "repo", address: "owner/repo", folder: repository, baseBranch: "main" }, workspace: { path: repository, branch: "conveyor/1-r1-feature" }, sourceGuidance: "Never close issues." },
        { async create() { throw new Error("a script stage has no MCP"); } },
        { async run() {} },
        undefined,
        { harnesses: {} },
      );
      const deployed = await real.runProducer(config.pipelines.default!.stages[1]! as StageConfig, { ...context, stageId: "deploy" });
      const seen = JSON.parse(deployed.stageResult.summary) as { nspid: string[] };
      expect(seen).toMatchObject(serviceProbe("host-only"));
      expect(seen.nspid).toHaveLength(1);
    } finally {
      if (originalCanary === undefined) delete process.env.CANARY_PATH;
      else process.env.CANARY_PATH = originalCanary;
    }
    store.close();
  });

  test("runs legacy producers and checks on the runner's harness, and says so when it has none", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-runtime-harness-"));
    directories.push(root);
    const repository = path.join(root, "repository");
    await mkdir(repository);
    await writeFile(path.join(root, "agent.md"), "Work.");
    await writeFile(path.join(root, "config.yml"), `
settings:
  database: ${root}/db.sqlite
  logs: ${root}/logs
  workspaces: ${root}/workspaces
  artifacts: ${root}/artifacts
web: {}
sources:
  github: { type: github }
runners:
  codex: { type: codex, command: codex }
agents:
  worker: { runner: codex, instructions: ./agent.md, tools: [source.get_issue] }
  checker: { runner: codex, instructions: ./agent.md, workspaceAccess: read-only, tools: [source.get_issue] }
checks:
  verify: { verifier: checker }
labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states: { done: "conveyor:done", blocked: "conveyor:blocked" }
  metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }
pipelines:
  default:
    successStatuses: [done]
    failureStatuses: [blocked]
    stages:
      - { id: implementation, run: { agent: worker }, concurrency: 1, exitCheck: verify }
repositories:
  repo: { source: github, address: owner/repo, folder: ${repository}, pipeline: default }
`);
    const config = await loadConfig(path.join(root, "config.yml"), undefined, { plugins: PLUGINS });
    const store = await ConveyorStore.open(config.settings.database);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: repository, configHash: config.hash });
    store.upsertIssue({
      id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://github.com/owner/repo/issues/1", title: "Feature",
      body: "Requirements", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
    const issue = store.getIssue("issue")!;
    const envelope: RunEnvelope = {
      stageResult: { outcome: "success", status: "done", summary: "Implemented", reason: null, metrics: {} },
      sessionId: null, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 },
      cost: { amount: 0, currency: "USD", source: "unavailable" }, durationMs: 1, exitCode: 0, artifacts: [], stderr: "",
    };
    const checked: CheckRunResult = {
      decision: "pass", status: "ready", reason: null, evidence: [], requiredFixes: [], criteria: [],
      sessionId: null, usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0 }, durationMs: 1, exitCode: 0, stderr: "",
    };
    const calls: string[] = [];
    const base: Harness = { id: "codex", capabilities: { sessionResume: true }, profile: codexProfile, run: async () => { throw new Error("agent turns are not legacy runs"); } };
    const runtimeWith = (harness: Harness) => new ConfiguredStageRuntime(
      config, store,
      { issue, repository: { id: "repo", address: "owner/repo", folder: repository, baseBranch: "main" }, workspace: { path: repository, branch: "conveyor/1" }, sourceGuidance: "" },
      { async create() { return { configuration: { command: "bun", args: [] }, async close() {} }; } },
      { async run() {} },
      undefined,
      { harnesses: { codex: harness } },
    );
    const stage = config.pipelines.default!.stages[0]! as StageConfig;
    const context = { issue: issue as unknown as Record<string, unknown>, workspace: repository, stageId: stage.id, attempt: 1, feedback: null };

    const capable = runtimeWith({
      ...base,
      runEphemeral: async (input) => { calls.push(`produce ${input.sandbox}`); return envelope; },
      check: async (input) => { calls.push(`check ${input.sandbox}`); return checked; },
    });
    expect(await capable.runProducer(stage, context)).toEqual(envelope);
    expect(await capable.runCheck("verify", "exit", { ...context, producerResult: envelope })).toMatchObject({ decision: "pass" });
    expect(calls).toEqual(["produce workspace-write", "check read-only"]);

    const incapable = runtimeWith(base);
    await expect(incapable.runProducer(stage, context)).rejects.toThrow("agent worker runs on Codex, which cannot run legacy stages");
    await expect(incapable.runCheck("verify", "exit", { ...context, producerResult: envelope })).rejects.toThrow("verifier checker runs on Codex, which cannot run legacy checks");
    store.close();
  });
});
