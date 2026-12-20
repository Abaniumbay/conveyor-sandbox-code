import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { IssueExecutor } from "../../src/app/issue-executor";
import { ConveyorService } from "../../src/app/service";
import { CodeHostRegistry } from "../../src/codehost/registry";
import type { CodeHost } from "../../src/codehost/types";
import { loadConfig, type ConveyorConfig } from "../../src/config/load";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";
import { GitHubAdapter, type GitHubTransport, type GitHubTransportRequest } from "../../src/plugins/github/shared/adapter";
import { renderDashboard } from "../support/render-dashboard";
import { githubPlugins } from "../support/plugins";
import { dashboardViews } from "../support/dashboard";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const MESSAGE = "Waiting for CI at abc1234: Tests.";

async function setup(followUps = false, withInFlight = false, nativeGate: "ci" | "script" | null = null) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-wakeups-"));
  directories.push(root);
  const repositoryPath = path.join(root, "repo");
  await mkdir(repositoryPath);
  await writeFile(path.join(root, "instructions.md"), "Work.");
  await writeFile(path.join(root, "verify.ts"), "");
  await writeFile(path.join(root, "config.yml"), `
settings:
  database: ${root}/db.sqlite
  logs: ${root}/logs
  workspaces: ${root}/workspaces
  artifacts: ${root}/artifacts
web: {}
sources: { github: { type: github } }
runners: { codex: { type: codex } }
agents: { worker: { runner: codex, instructions: ./instructions.md } }
checks: {}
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
${withInFlight ? `      - { id: refinement, concurrency: 1, actions: [], exit-gate: [{ task: item.criteriaDefined }] }
` : ""}
      - id: implementation
${nativeGate ? `        concurrency: 5
        actions:
          - { id: implement, task: agent.run, with: { agent: worker } }${nativeGate === "script" ? `
          - { id: runScript, task: script.run, with: { script: ./verify.ts, recovery: replay-safe } }` : ""}
        exit-gate:
          - ${nativeGate === "ci" ? "{ id: ciGate, task: ci.passed }" : "{ id: scriptGate, task: script.succeeded, with: { run: runScript } }"}` : followUps ? `        concurrency: 1
        actions: []
        exit-gate:
          - { id: acknowledge, task: item.followUps, manual: true }` : `        run: { agent: worker }
        concurrency: 1`}
${withInFlight ? `      - { id: merge, concurrency: 1, actions: [{ id: merge, task: change.merge }], exit-gate: [{ task: item.criteriaDefined }] }
` : ""}
repositories:
  repo:
    source: github
    address: owner/repo
    folder: ${repositoryPath}
    pipeline: default
${withInFlight ? "    inFlight: { limit: 2, from: implementation }" : ""}
`);
  const config = await loadConfig(path.join(root, "config.yml"));
  const open = async () => {
    const store = await ConveyorStore.open(config.settings.database);
    const executed: string[] = [];
    const statusComments: string[] = [];
    const service = new ConveyorService(config, store, {
      async upsertStatusComment(_address: string, _number: number, markdown: string) {
        statusComments.push(markdown);
        return statusComments.length;
      },
    } as unknown as GitHubAdapter);
    (service as unknown as { execute(issue: StoredIssue): Promise<void> }).execute = async (issue) => {
      executed.push(issue.id);
      // A real executor makes the item ineligible before releasing its worker.
      service.store.setIssueProjection(issue.id, { stage: "implementation", state: "needs-input", warning: null });
    };
    return { store, service, executed, statusComments };
  };
  const first = await open();
  first.store.upsertRepository({
    id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: repositoryPath, configHash: config.hash,
  });
  first.store.upsertIssue({
    id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Feature", body: "",
    sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  const initialStage = withInFlight ? "refinement" : "implementation";
  first.store.setIssueProjection("issue", { stage: initialStage, state: "active", warning: null });
  first.store.setQueueRank("issue", first.store.nextQueueRank());
  first.store.setStageState({ issueId: "issue", stageId: initialStage, status: "ready", feedbackCycle: 0, configHash: config.hash });
  return { config, first, open };
}

/** GitHub's Actions and check-run responses for a job stopped before a runner accepted it. */
class NeverStartedCiTransport implements GitHubTransport {
  readonly requests: GitHubTransportRequest[] = [];

  constructor(readonly annotation: string) {}

  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.requests.push(request);
    if (request.path.endsWith("/check-runs?per_page=100")) {
      return [{
        check_runs: [{
          id: 12, name: "Tests", status: "completed", conclusion: "failure",
          details_url: "https://example.com/checks/12", app: { slug: "github-actions" },
          started_at: null, completed_at: "2026-01-01T00:01:00Z",
        }],
      }] as T;
    }
    if (request.path.endsWith("/actions/jobs/12")) {
      return { runner_name: null, steps: [] } as T;
    }
    if (request.path.endsWith("/check-runs/12/annotations?per_page=100")) {
      return [[{ message: this.annotation }]] as T;
    }
    if (request.path === "repos/owner/repo/contents/.github/workflows?ref=commit-1") {
      return [{ name: "ci.yml", type: "file" }] as T;
    }
    if (request.path === "repos/owner/repo/contents/.github/workflows/ci.yml?ref=commit-1") {
      return { encoding: "base64", content: Buffer.from("on: pull_request").toString("base64") } as T;
    }
    if (request.path === "repos/owner/repo/issues/1/comments?per_page=100") return [] as T;
    if (request.path === "repos/owner/repo/issues/1/comments" && request.method === "POST") return { id: 1 } as T;
    if (request.path === "repos/owner/repo/issues/comments/1" && request.method === "PATCH") return { id: 1 } as T;
    throw new Error(`unexpected GitHub request: ${request.method} ${request.path}`);
  }
}

/** Starts the public scheduler against the real GitHub Actions provider boundary. */
async function neverStartedCiService(annotation: string) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-never-started-ci-"));
  directories.push(root);
  const repositoryPath = path.join(root, "repo");
  await mkdir(repositoryPath);
  await writeFile(path.join(root, "config.yml"), `
settings:
  database: ${root}/db.sqlite
  logs: ${root}/logs
  workspaces: ${root}/workspaces
  artifacts: ${root}/artifacts
web: { publicUrl: https://example.com }
sources: { github: { type: github, autoConfigureWebhook: true } }
checks: {}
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
      - id: implementation
        concurrency: 1
        actions: []
        exit-gate:
          - { task: ci.defined }
          - { task: ci.passed, with: { settleSeconds: 1 } }
repositories:
  repo:
    source: github
    address: owner/repo
    folder: ${repositoryPath}
    pipeline: default
    ci: { mode: required }
`);
  const config = await loadConfig(path.join(root, "config.yml"));
  const store = await ConveyorStore.open(config.settings.database);
  store.upsertRepository({
    id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: repositoryPath, configHash: config.hash,
  });
  store.upsertIssue({
    id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/issues/1", title: "Feature", body: "",
    sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
  store.setQueueRank("issue", store.nextQueueRank());
  store.setStageState({ issueId: "issue", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
  store.activateEnrollment("issue");
  store.upsertPullRequest({ issueId: "issue", id: "github:owner/repo#9", number: 9, url: "https://example.com/pull/9", state: "open" });

  const codeHost: CodeHost = {
    async pushBranch() { throw new Error("not expected"); },
    async ensureChange() { throw new Error("not expected"); },
    async getChange() { throw new Error("not expected"); },
    async readFileAtRevision() { throw new Error("not expected"); },
    async listChangedPaths() { throw new Error("not expected"); },
    sourceFileUrl() { return "https://example.com/change"; },
    async mergeChange() { throw new Error("not expected"); },
    async setChangeChecklist() { throw new Error("not expected"); },
    async setChangeDescription() { throw new Error("not expected"); },
    async getChangeDelivery(input) {
      return {
        change: { id: input.id, number: 9, url: "https://example.com/pull/9", state: "open", headSha: "commit-1", draft: false, mergeable: true },
        checks: [],
      };
    },
    async createFinding() { throw new Error("not expected"); },
    async resolveFindingProjection() { throw new Error("not expected"); },
    async resolveNativeFinding() { throw new Error("not expected"); },
    async deleteBranch() { throw new Error("not expected"); },
    async listReviewArtifacts() { return []; },
    async listReviewThreadStates() { return []; },
  };
  const transport = new NeverStartedCiTransport(annotation);
  const github = new GitHubAdapter(transport, "conveyor");
  const service = new ConveyorService(config, store, github, {
    plugins: githubPlugins(config, github),
    codeHosts: new CodeHostRegistry().register("github", codeHost),
  });
  return { service, transport };
}

/** What StageExecutor leaves behind when a task returns pending. */
function park(store: ConveyorStore, config: ConveyorConfig, wakeAt: string) {
  const journal = store.executions();
  const epoch = journal.stageEpoch("issue");
  const { record } = journal.planExecution({
    itemId: "issue", stage: "implementation", stageEpoch: epoch, attempt: 1, list: "actions", taskInstanceId: "legacy.produce",
  });
  journal.markPending(record.id, { wakeAt, deadlineAt: null, message: MESSAGE }, epoch);
  journal.saveCursor({
    issueId: "issue", stage: "implementation", stageEpoch: epoch, attempt: 1, returns: 0, list: "actions",
    taskInstanceId: "legacy.produce", state: "pending", feedback: null, pendingSince: wakeAt, wakeAt, deadlineAt: null,
  }, epoch);
  void config;
}

function addRunningHolder(store: ConveyorStore, config: ConveyorConfig, sourceNumber = 2) {
  store.upsertIssue({
    id: "holder", repositoryId: "repo", sourceNumber, sourceUrl: `https://example.test/${sourceNumber}`, title: "Holder", body: "",
    sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  store.setIssueProjection("holder", { stage: "implementation", state: "active", warning: null });
  store.setQueueRank("holder", store.nextQueueRank());
  store.setStageState({ issueId: "holder", stageId: "implementation", status: "running", feedbackCycle: 0, configHash: config.hash });
}

const schedule = (service: ConveyorService) => (service as unknown as { schedule(): void }).schedule();

/** Parks the item's cursor in its exit gate: the agent action is recorded done for the current epoch. */
function parkInExitGate(store: ConveyorStore, at: { list: "actions" | "exit-gate"; taskInstanceId: string | null } = { list: "exit-gate", taskInstanceId: null }) {
  const journal = store.executions();
  const epoch = journal.stageEpoch("issue");
  journal.saveCursor({
    issueId: "issue", stage: "implementation", stageEpoch: epoch, attempt: 1, returns: 0, list: at.list,
    taskInstanceId: at.taskInstanceId, state: "planned", feedback: null, pendingSince: null, wakeAt: null, deadlineAt: null,
  }, epoch);
}

describe("persisted wake-ups", () => {
  test("prioritizes every unmet dependency over capacity before its stage has run, then clears the live status", async () => {
    const { config, first } = await setup();
    first.store.upsertIssue({
      id: "blocker", repositoryId: "repo", sourceNumber: 2, sourceUrl: "https://example.test/2", title: "Blocker", body: "",
      sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
    first.store.setIssueProjection("blocker", { stage: "implementation", state: "active", warning: null });
    first.store.upsertIssue({
      id: "second-blocker", repositoryId: "repo", sourceNumber: 3, sourceUrl: "https://example.test/3", title: "Second blocker", body: "",
      sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
    first.store.setIssueProjection("second-blocker", { stage: "implementation", state: "active", warning: null });
    first.store.replaceRelationships("issue", null, ["blocker", "second-blocker"]);
    addRunningHolder(first.store, config, 4);
    const before = first.store.getIssue("issue")!;

    const board = dashboardViews(first.service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" });
    expect(board.selectedIssue).toMatchObject({
      state: "active",
      working: false,
      waiting: { kind: "waiting", reason: "Waiting for dependencies: #2, #3" },
      reason: null,
    });
    expect(board.selectedIssue!.waiting!.reason).not.toContain("slots");
    expect(dashboardViews(first.service).issueDetails("csrf", "issue")).toMatchObject({
      waiting: { kind: "waiting", reason: "Waiting for dependencies: #2, #3" },
      reason: null,
    });

    first.store.upsertIssue({
      id: "blocker", repositoryId: "repo", sourceNumber: 2, sourceUrl: "https://example.test/2", title: "Blocker", body: "",
      sourceState: "closed", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-02T00:00:00Z",
    });
    first.store.upsertIssue({
      id: "second-blocker", repositoryId: "repo", sourceNumber: 3, sourceUrl: "https://example.test/3", title: "Second blocker", body: "",
      sourceState: "closed", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-02T00:00:00Z",
    });
    const queued = dashboardViews(first.service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" }).selectedIssue;
    expect(queued).toMatchObject({
      state: "active",
      waiting: { kind: "queued", reason: "global runner slots 1/1 busy: #4; implementation slots 1/1 busy: #4; repo slots 1/1 busy: #4" },
      reason: null,
    });
    expect(dashboardViews(first.service).issueDetails("csrf", "issue")).toMatchObject({
      waiting: { kind: "queued", reason: "global runner slots 1/1 busy: #4; implementation slots 1/1 busy: #4; repo slots 1/1 busy: #4" },
      reason: null,
    });

    first.store.setStageState({ issueId: "holder", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    const cleared = dashboardViews(first.service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" }).selectedIssue;
    expect(cleared).toMatchObject({ state: "active", waiting: null, reason: null });
    expect(dashboardViews(first.service).issueDetails("csrf", "issue")).toMatchObject({ waiting: null, reason: null });
    expect(first.store.getIssue("issue")).toMatchObject({
      projectedStage: before.projectedStage,
      projectedState: before.projectedState,
      labels: before.labels,
    });
    await first.service.close();
  });

  test("does not give paused, stopped, roll-up, or running items a scheduler queue status", async () => {
    const { config, first } = await setup();
    config.settings.runners = 1;
    config.repositories.repo!.concurrency = 1;
    addRunningHolder(first.store, config);
    expect(first.service.liveIssueStatus("issue")).toMatchObject({ kind: "queued" });

    first.store.setIssueProjection("issue", { stage: "implementation", state: "paused", warning: null });
    expect(first.service.liveIssueStatus("issue")).toBeNull();
    first.store.setIssueProjection("issue", { stage: "implementation", state: "blocked", warning: null });
    expect(first.service.liveIssueStatus("issue")).toBeNull();

    first.store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
    first.store.upsertIssue({
      id: "child", repositoryId: "repo", sourceNumber: 3, sourceUrl: "https://example.test/3", title: "Child", body: "",
      sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
    first.store.replaceRelationships("child", { parentId: "issue", siblingOrder: null }, []);
    expect(first.service.liveIssueStatus("issue")).toBeNull();

    first.store.replaceRelationships("child", null, []);
    first.store.setStageState({ issueId: "issue", stageId: "implementation", status: "running", feedbackCycle: 0, configHash: config.hash });
    expect(first.service.liveIssueStatus("issue")).toBeNull();
    await first.service.close();
  });

  test("keeps a dependent child ineligible after restart until its blocker is closed", async () => {
    const { first, open } = await setup();
    first.store.upsertIssue({
      id: "parent", repositoryId: "repo", sourceNumber: 3, sourceUrl: "https://example.test/3", title: "Parent", body: "",
      sourceState: "closed", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
    first.store.upsertIssue({
      id: "blocker", repositoryId: "repo", sourceNumber: 2, sourceUrl: "https://example.test/2", title: "Blocker", body: "",
      sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
    first.store.setIssueProjection("blocker", { stage: "implementation", state: "active", warning: null });
    first.store.replaceRelationships("issue", { parentId: "parent", siblingOrder: 1 }, ["blocker"]);
    schedule(first.service);
    expect(first.executed).toEqual([]);
    await first.service.close();

    const second = await open();
    schedule(second.service);
    expect(second.executed).toEqual([]);

    second.store.upsertIssue({
      id: "blocker", repositoryId: "repo", sourceNumber: 2, sourceUrl: "https://example.test/2", title: "Blocker", body: "",
      sourceState: "closed", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-02T00:00:00Z",
    });
    schedule(second.service);
    expect(second.executed).toEqual(["issue"]);
    await second.service.close();
  });

  test("a merged item waiting for Follow-ups satisfies its dependent and parent", async () => {
    const { config, first } = await setup(true);
    first.store.upsertIssue({
      id: "blocker", repositoryId: "repo", sourceNumber: 2, sourceUrl: "https://example.test/2", title: "Delivered feature",
      body: "<!-- conveyor:follow-ups:start -->\nSet the production configuration.\n<!-- conveyor:follow-ups:end -->",
      sourceState: "closed", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-02T00:00:00Z",
    });
    first.store.setIssueProjection("blocker", { stage: "implementation", state: "active", warning: null });
    first.store.setStageState({ issueId: "blocker", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    first.store.activateEnrollment("blocker");
    first.store.upsertPullRequest({ issueId: "blocker", id: "pr-2", number: 2, url: "https://example.test/pr/2", state: "merged", mergedAt: "2026-01-02T00:01:00Z" });
    const journal = first.store.executions();
    const epoch = journal.stageEpoch("blocker");
    journal.saveCursor({
      issueId: "blocker", stage: "implementation", stageEpoch: epoch, attempt: 1, returns: 0, list: "exit-gate",
      taskInstanceId: "acknowledge", state: "pending", feedback: null, pendingSince: "2026-01-02T00:02:00Z", wakeAt: null, deadlineAt: null,
    }, epoch);
    first.store.upsertIssue({
      id: "parent", repositoryId: "repo", sourceNumber: 3, sourceUrl: "https://example.test/3", title: "Parent", body: "",
      sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
    first.store.setIssueProjection("parent", { stage: "implementation", state: "active", warning: null });
    first.store.activateEnrollment("issue");
    first.store.replaceRelationships("blocker", { parentId: "parent", siblingOrder: 1 }, []);
    first.store.replaceRelationships("issue", null, ["blocker"]);

    schedule(first.service);
    expect(first.executed).toContain("issue");
    const dashboard = dashboardViews(first.service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "parent" });
    expect(dashboard.selectedIssue?.children).toEqual([expect.objectContaining({ id: "blocker", satisfied: true })]);
    await first.service.close();
  });

  test("a parked item keeps its wake-up across a restart and is scheduled when due", async () => {
    const { config, first, open } = await setup();
    const wakeAt = new Date(Date.now() + 600).toISOString();
    park(first.store, config, wakeAt);
    schedule(first.service);
    expect(first.executed).toEqual([]);
    await first.service.close();

    const second = await open();
    expect(second.store.executions().wakeAt("issue")).toBe(wakeAt);
    schedule(second.service);
    expect(second.executed).toEqual([]);

    // The armed timer fires a schedule pass at the wake-up time.
    const deadline = Date.now() + 5_000;
    while (second.executed.length === 0 && Date.now() < deadline) await Bun.sleep(50);
    expect(second.executed).toEqual(["issue"]);
    await second.service.close();
  });

  test("an item whose wake-up has passed is schedulable immediately", async () => {
    const { config, first } = await setup();
    park(first.store, config, new Date(Date.now() - 1_000).toISOString());
    schedule(first.service);
    expect(first.executed).toEqual(["issue"]);
    await first.service.close();
  });

  test("a due item reports all full capacity slots, then starts when its holder releases", async () => {
    const { config, first } = await setup();
    config.settings.runners = 1;
    config.repositories.repo!.concurrency = 1;
    config.pipelines.default!.stages[0]!.concurrency = 1;
    const wakeAt = new Date(Date.now() - 1_000).toISOString();
    park(first.store, config, wakeAt);
    addRunningHolder(first.store, config);
    first.store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: MESSAGE });

    const internals = first.service as unknown as {
      updateStatusComment(issueId: string): Promise<void>;
    };
    const queuedCard = dashboardViews(first.service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" }).selectedIssue;
    expect(queuedCard).toMatchObject({ waiting: { kind: "queued" }, reason: null });
    expect(first.service.liveIssueStatus("issue")).toEqual({
      kind: "queued",
      reason: "global runner slots 1/1 busy: #2; implementation slots 1/1 busy: #2; repo slots 1/1 busy: #2",
      since: wakeAt,
      nextCheckAt: null,
      deadline: null,
    });
    await internals.updateStatusComment("issue");
    expect(first.statusComments.at(-1)).toContain(
      "- Status: Queued · global runner slots 1/1 busy: #2; implementation slots 1/1 busy: #2; repo slots 1/1 busy: #2",
    );

    schedule(first.service);
    expect(first.executed).toEqual([]);
    first.store.setStageState({ issueId: "holder", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    schedule(first.service);
    expect(first.executed).toEqual(["issue"]);
    await Bun.sleep(0);
    await internals.updateStatusComment("issue");
    expect(first.statusComments.at(-1)).not.toContain("Queued");
    expect(first.statusComments.at(-1)).not.toContain("global runner slots 1/1 busy: #2");
    await first.service.close();
  });

  test("a returned item starts a new queued period instead of retaining its parked gate message", async () => {
    const { config, first } = await setup();
    config.settings.runners = 1;
    const wakeAt = new Date(Date.now() - 1_000).toISOString();
    park(first.store, config, wakeAt);
    addRunningHolder(first.store, config);

    // A return/retry fences the parked task and puts the stage back in ready state.
    first.store.setStageState({ issueId: "issue", stageId: "implementation", status: "blocked", feedbackCycle: 0, configHash: config.hash });
    first.store.setStageState({ issueId: "issue", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    const requeuedAt = first.store.getStageState("issue")!.updatedAt;
    const status = first.service.liveIssueStatus("issue");

    expect(status).toEqual({
      kind: "queued",
      reason: "global runner slots 1/1 busy: #2; implementation slots 1/1 busy: #2; repo slots 1/1 busy: #2",
      since: requeuedAt,
      nextCheckAt: null,
      deadline: null,
    });
    expect(status?.reason).not.toContain("Waiting for CI");
    expect(status?.since).not.toBe(wakeAt);
    await first.service.close();
  });

  test("a queued capacity status keeps its queue clock and holder detail across a restart", async () => {
    const { config, first, open } = await setup();
    config.settings.runners = 1;
    const wakeAt = new Date(Date.now() - 1_000).toISOString();
    park(first.store, config, wakeAt);
    addRunningHolder(first.store, config);
    first.store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: MESSAGE });
    const status = first.service.liveIssueStatus("issue");
    expect(status).toMatchObject({ kind: "queued", since: wakeAt, reason: expect.stringContaining("#2") });
    await first.service.close();

    const second = await open();
    const restarted = second.service.liveIssueStatus("issue");
    expect(restarted).toEqual(status);
    await second.service.close();
  });

  test("a retry re-queues with a fresh capacity status instead of its failure wait", async () => {
    const { config, first } = await setup();
    config.settings.runners = 1;
    addRunningHolder(first.store, config);
    const internals = first.service as unknown as {
      handleInfrastructureFailure(issue: StoredIssue, error: unknown): Promise<void>;
      retryLater(issueId: string, delayMs: number): void;
    };
    const retry = internals.retryLater.bind(first.service);
    internals.retryLater = (issueId, _delayMs) => retry(issueId, 0);
    first.store.setStageState({ issueId: "issue", stageId: "implementation", status: "error", feedbackCycle: 0, configHash: config.hash });
    await internals.handleInfrastructureFailure(first.store.getIssue("issue")!, new Error("runner unavailable"));
    expect(dashboardViews(first.service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" }).selectedIssue?.waiting)
      .toMatchObject({ kind: "waiting", reason: "Execution failed: runner unavailable" });

    const deadline = Date.now() + 1_000;
    let status = first.service.liveIssueStatus("issue");
    while (status === null && Date.now() < deadline) {
      await Bun.sleep(10);
      status = first.service.liveIssueStatus("issue");
    }
    expect(status).not.toBeNull();
    expect(status).toMatchObject({ kind: "queued", reason: expect.stringContaining("global runner slots 1/1 busy: #2") });
    expect(String(status?.reason)).not.toContain("Execution failed");
    await first.service.close();
  });

  test("renders a never-started GitHub Actions annotation after the public service tick", async () => {
    const annotation = "The job was not started because recent account payments have failed.";
    const { service, transport } = await neverStartedCiService(annotation);
    await service.tick();

    const query = { view: "board" as const, column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" };
    const deadline = Date.now() + 1_000;
    let dashboard = dashboardViews(service).dashboard("csrf", query);
    while (dashboard.selectedIssue?.waiting?.kind !== "waiting" && Date.now() < deadline) {
      await Bun.sleep(10);
      dashboard = dashboardViews(service).dashboard("csrf", query);
    }
    expect(dashboard.selectedIssue?.waiting).toMatchObject({
      kind: "waiting",
      reason: `Execution failed: CI check "Tests" never started: ${annotation}`,
    });
    expect(renderDashboard(dashboard)).toContain(annotation);
    expect(transport.requests.map((request) => request.path)).toContain("repos/owner/repo/check-runs/12/annotations?per_page=100");
    await service.close();
  });

  test("closing the service cancels delayed infrastructure retries", async () => {
    const { first } = await setup();
    const internals = first.service as unknown as { retryLater(issueId: string, delayMs: number): void };
    internals.retryLater("issue", 10);
    await first.service.close();
    await Bun.sleep(25);
  });

  test("reconciliation resetting the warning does not lose a parked item's status line", async () => {
    const { config, first } = await setup();
    park(first.store, config, new Date(Date.now() + 60_000).toISOString());
    first.store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
    (first.service as unknown as { restorePendingStatus(id: string): void }).restorePendingStatus("repo");
    expect(first.store.getIssue("issue")?.warning).toBe(MESSAGE);
    await first.service.close();
  });

  test("a native stage is lightweight only when it runs no agent or script", async () => {
    const { first } = await setup();
    const stages = first.service.config.pipelines.default!.stages as unknown[];
    const native = (id: string, task: string) => ({ id, concurrency: 1, retries: 2, actions: [{ task }], exitGate: [{ task: "ci.await" }] });
    stages.push(native("poll", "ci.await"), native("coding", "agent.run"), native("scripted", "script.run"));
    const lightweight = (id: string) =>
      (first.service as unknown as { isLightweightStage(r: string, s: string): boolean }).isLightweightStage("repo", id);
    expect(lightweight("poll")).toBe(true);
    expect(lightweight("coding")).toBe(false);
    expect(lightweight("scripted")).toBe(false);
    expect(lightweight("implementation")).toBe(false);
    await first.service.close();
  });

  test("a parked outcome skips source reconciliation and the status comment when the text is unchanged", async () => {
    const { config, open } = await setup();
    const h = await open();
    park(h.store, config, new Date(Date.now() + 60_000).toISOString());
    h.store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: MESSAGE });
    const calls: string[] = [];
    const internals = h.service as unknown as Record<string, unknown>;
    internals.reconcileRepository = async () => { calls.push("reconcile"); };
    internals.updateStatusComment = async () => { calls.push("comment"); };
    delete (internals as { execute?: unknown }).execute;
    const spy = spyOn(IssueExecutor.prototype, "execute").mockResolvedValue({
      kind: "parked", stageId: "implementation", reason: "pending", wakeAt: null,
    });
    try {
      await (internals.execute as (i: unknown, s: AbortSignal) => Promise<void>).call(
        h.service, h.store.getIssue("issue"), new AbortController().signal,
      );
      expect(calls).toEqual([]);
      spy.mockResolvedValue({ kind: "advance", stageId: "implementation", nextStageId: null, result: null, feedbackCycles: 0 });
      await (internals.execute as (i: unknown, s: AbortSignal) => Promise<void>).call(
        h.service, h.store.getIssue("issue"), new AbortController().signal,
      );
      expect(calls).toEqual(["reconcile", "comment"]);
    } finally {
      spy.mockRestore();
      await h.service.close();
    }
  });

  test("an item waiting for an in-progress slot names the holders, then resumes when one releases", async () => {
    const { config, first } = await setup(false, true);
    config.repositories.repo!.inFlight = { limit: 1, from: "implementation" };
    // #2 finished implementing and waits for CI: it holds the only slot with no agent running.
    addRunningHolder(first.store, config);
    first.store.setStageState({ issueId: "holder", stageId: "implementation", status: "awaiting-source", feedbackCycle: 0, configHash: config.hash });
    first.store.activateEnrollment("holder");
    first.store.activateEnrollment("issue");
    first.store.setStageState({ issueId: "issue", stageId: "refinement", status: "waiting-in-flight", feedbackCycle: 0, configHash: config.hash });
    first.store.setIssueProjection("issue", { stage: "refinement", state: "active", warning: "Waiting for an in-progress slot in repo: #2" });

    schedule(first.service);
    expect(first.executed).toEqual([]);
    expect(first.store.getStageState("issue")?.status).toBe("waiting-in-flight");
    const card = dashboardViews(first.service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" }).selectedIssue;
    expect(card).toMatchObject({ waiting: { kind: "waiting", reason: "Waiting for an in-progress slot in repo: #2" } });

    // The holder leaves the code pipeline: the waiter is promoted without an operator retry.
    first.store.setIssueProjection("holder", { stage: "release", state: "active", warning: null });
    first.store.setStageState({ issueId: "holder", stageId: "release", status: "ready", feedbackCycle: 0, configHash: config.hash });
    schedule(first.service);
    expect(first.store.getStageState("issue")?.status).not.toBe("waiting-in-flight");
    expect(dashboardViews(first.service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" }).selectedIssue?.waiting?.reason ?? "")
      .not.toContain("in-progress slot");
    await first.service.close();
  });

  test("without inFlight a busy repository shows no in-progress wait and never promotes waiters", async () => {
    const { config, first } = await setup();
    addRunningHolder(first.store, config);
    first.store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
    first.store.setStageState({ issueId: "issue", stageId: "implementation", status: "waiting-in-flight", feedbackCycle: 0, configHash: config.hash });

    schedule(first.service);

    expect(first.store.getStageState("issue")?.status).toBe("waiting-in-flight");
    const card = dashboardViews(first.service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" }).selectedIssue;
    expect(card?.waiting?.reason ?? "").not.toContain("in-progress slot");
    await first.service.close();
  });
});

describe("in-progress waiters under changed stages", () => {
  const nativeStage = (id: string) => ({ id, concurrency: 1, retries: 0, actions: [], exitGate: [{ task: "item.criteriaDefined" }] });
  const insertStage = (config: ConveyorConfig, id: string, before: string) => {
    const stages = config.pipelines.default!.stages as { id: string }[];
    stages.splice(stages.findIndex((stage) => stage.id === before), 0, nativeStage(id) as never);
  };
  const park = (store: ConveyorStore, config: ConveyorConfig, id: string, stageId: string, number: number, state = "active") => {
    if (id !== "issue") {
      store.upsertIssue({
        id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://example.test/${number}`, title: id, body: "",
        sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
      });
      store.setQueueRank(id, store.nextQueueRank());
    }
    store.activateEnrollment(id);
    store.setStageState({ issueId: id, stageId, status: "waiting-in-flight", feedbackCycle: 0, configHash: config.hash });
    store.setIssueProjection(id, {
      stage: stageId, state: state as "active", warning: "Waiting for an in-progress slot in repo: #2",
    });
  };
  const holder = (store: ConveyorStore, config: ConveyorConfig, limit: number) => {
    config.repositories.repo!.inFlight = { limit, from: "implementation" };
    addRunningHolder(store, config);
    store.setStageState({ issueId: "holder", stageId: "implementation", status: "awaiting-source", feedbackCycle: 0, configHash: config.hash });
    store.activateEnrollment("holder");
  };
  const status = (store: ConveyorStore, id = "issue") => store.getStageState(id)?.status;
  const card = (service: ConveyorService) =>
    dashboardViews(service).dashboard("csrf", { view: "board", column: null, page: 1, doneLimit: 20, runId: null, issueId: "issue" }).selectedIssue;

  test("a waiter no longer directly before from is promoted when a slot is free", async () => {
    const { config, first } = await setup(false, true);
    insertStage(config, "planning", "implementation");
    park(first.store, config, "issue", "refinement", 1);
    schedule(first.service);
    expect(first.executed).toContain("issue");
    expect(status(first.store)).not.toBe("waiting-in-flight");
    expect(first.store.getIssue("issue")?.warning ?? "").not.toContain("in-progress slot");
    await first.service.close();
  });

  test("a waiter is promoted when several stages were inserted after it parked", async () => {
    const { config, first } = await setup(false, true);
    insertStage(config, "planning", "implementation");
    insertStage(config, "design", "implementation");
    park(first.store, config, "issue", "refinement", 1);
    schedule(first.service);
    expect(first.executed).toContain("issue");
    expect(status(first.store)).not.toBe("waiting-in-flight");
    await first.service.close();
  });

  test("with every slot taken a waiter directly before from is held and keeps its reason", async () => {
    const { config, first } = await setup(false, true);
    holder(first.store, config, 1);
    park(first.store, config, "issue", "refinement", 1);
    schedule(first.service);
    schedule(first.service);
    expect(first.executed).toEqual([]);
    expect(status(first.store)).toBe("waiting-in-flight");
    expect(card(first.service)).toMatchObject({ waiting: { reason: "Waiting for an in-progress slot in repo: #2" } });
    await first.service.close();
  });

  test("a stage inserted earlier does not release a waiter still directly before from", async () => {
    const { config, first } = await setup(false, true);
    insertStage(config, "planning", "refinement");
    holder(first.store, config, 1);
    park(first.store, config, "issue", "refinement", 1);
    schedule(first.service);
    expect(first.executed).toEqual([]);
    expect(status(first.store)).toBe("waiting-in-flight");
    await first.service.close();
  });

  test("only as many waiters as there are free slots are promoted, in queue order", async () => {
    const { config, first } = await setup(false, true);
    holder(first.store, config, 2);
    park(first.store, config, "issue", "refinement", 13);
    park(first.store, config, "w2", "refinement", 12);
    park(first.store, config, "w3", "refinement", 11);
    schedule(first.service);
    expect(first.executed).toEqual(["issue"]);
    expect(status(first.store, "w2")).toBe("waiting-in-flight");
    expect(status(first.store, "w3")).toBe("waiting-in-flight");
    schedule(first.service);
    expect(first.executed).toEqual(["issue"]);
    await first.service.close();
  });

  test("waiters in different stages share free slots and one needing no slot consumes none", async () => {
    const { config, first } = await setup(false, true);
    insertStage(config, "planning", "implementation");
    holder(first.store, config, 2);
    park(first.store, config, "issue", "refinement", 21);
    park(first.store, config, "a", "planning", 22);
    park(first.store, config, "c", "planning", 23);
    schedule(first.service);
    expect([...first.executed].sort()).toEqual(["a", "issue"]);
    expect(status(first.store, "c")).toBe("waiting-in-flight");
    await first.service.close();
  });

  test("a waiter whose next stage needs no slot advances while every slot is taken", async () => {
    const { config, first } = await setup(false, true);
    insertStage(config, "planning", "implementation");
    holder(first.store, config, 1);
    park(first.store, config, "issue", "refinement", 1);
    schedule(first.service);
    expect(first.executed).toEqual(["issue"]);
    expect(status(first.store)).not.toBe("waiting-in-flight");
    expect(status(first.store, "holder")).toBe("awaiting-source");
    await first.service.close();
  });

  test("a waiter advances once the repository has no in-progress limit", async () => {
    const { config, first } = await setup(false, true);
    holder(first.store, config, 1);
    delete config.repositories.repo!.inFlight;
    park(first.store, config, "issue", "refinement", 1);
    schedule(first.service);
    expect(first.executed).toEqual(["issue"]);
    expect(status(first.store)).not.toBe("waiting-in-flight");
    await first.service.close();
  });

  test("a waiter that is not active is not promoted", async () => {
    const { config, first } = await setup(false, true);
    insertStage(config, "planning", "implementation");
    park(first.store, config, "issue", "refinement", 1, "needs-input");
    schedule(first.service);
    expect(first.executed).toEqual([]);
    expect(status(first.store)).toBe("waiting-in-flight");
    await first.service.close();
  });

  test("the live status names the holders for a waiter not directly before from", async () => {
    const { config, first } = await setup(false, true);
    insertStage(config, "planning", "implementation");
    holder(first.store, config, 1);
    park(first.store, config, "issue", "refinement", 1);
    first.store.setIssueProjection("issue", { stage: "refinement", state: "active", warning: "stale text" });
    expect(card(first.service)).toMatchObject({ waiting: { reason: "Waiting for an in-progress slot in repo: #2" } });
    first.store.upsertIssue({
      id: "holder3", repositoryId: "repo", sourceNumber: 3, sourceUrl: "https://example.test/3", title: "H3", body: "",
      sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
    });
    first.store.setIssueProjection("holder3", { stage: "merge", state: "active", warning: null });
    first.store.setStageState({ issueId: "holder3", stageId: "merge", status: "ready", feedbackCycle: 0, configHash: config.hash });
    first.store.activateEnrollment("holder3");
    expect(card(first.service)).toMatchObject({ waiting: { reason: "Waiting for an in-progress slot in repo: #2, #3" } });
    await first.service.close();
  });

  test("pausing and resuming a repository does not strand a waiter", async () => {
    const { config, first } = await setup(false, true);
    insertStage(config, "planning", "implementation");
    park(first.store, config, "issue", "refinement", 1);
    first.service.pauseRepository("repo", "maintenance", "operator");
    schedule(first.service);
    expect(first.executed).toEqual([]);
    await first.service.resumeRepository("repo");
    schedule(first.service);
    expect(first.executed).toEqual(["issue"]);
    expect(status(first.store)).not.toBe("waiting-in-flight");
    await first.service.close();
  });

  test("after a resume a waiter needing no slot advances even with every slot taken", async () => {
    const { config, first } = await setup(false, true);
    insertStage(config, "planning", "implementation");
    holder(first.store, config, 1);
    park(first.store, config, "issue", "refinement", 1);
    first.service.pauseRepository("repo", "maintenance", "operator");
    await first.service.resumeRepository("repo");
    schedule(first.service);
    expect(first.executed).toEqual(["issue"]);
    expect(status(first.store)).not.toBe("waiting-in-flight");
    await first.service.close();
  });
});

describe("steps on workers", () => {
  /** An item whose next step is the script, while another item holds the only runner of this host. */
  async function scriptNext(placement: "local" | "remote" | "prefer-remote", cursor = "runScript") {
    const { config, first } = await setup(false, false, "script");
    Object.assign(config.settings, { runners: 1 });
    config.repositories.repo!.concurrency = 2;
    const script = config.plans!.find((plan) => plan.repositoryId === "repo")!.stages.find(({ id }) => id === "implementation")!.actions.find(({ id }) => id === "runScript")!;
    Object.assign(script.with, { settings: { placement } });
    addRunningHolder(first.store, config);
    parkInExitGate(first.store, { list: "actions", taskInstanceId: cursor });
    const workers = first.store.workers();
    workers.createEnrollment("pi", "hash", new Date(Date.now() + 60_000).toISOString());
    const worker = workers.join("hash", "key")!.id;
    return { first, workers, worker };
  }

  test("an item that only starts steps on workers needs no runner of this host", async () => {
    const { first } = await scriptNext("remote");
    schedule(first.service);
    expect(first.executed).toEqual(["issue"]);
    await first.service.close();
  });

  test("an item that may still start something here waits for a runner", async () => {
    for (const [placement, cursor] of [["local", "runScript"], ["prefer-remote", "runScript"], ["remote", "implement"]] as const) {
      const { first } = await scriptNext(placement, cursor);
      schedule(first.service);
      expect(first.executed).toEqual([]);
      await first.service.close();
    }
  });

  test("an item gives its runner up while its step is on a worker, and the next item starts at once", async () => {
    const { first, workers, worker } = await scriptNext("local");
    workers.grantLease(worker, "other", { repositoryId: "repo", itemId: "another", stageId: "implementation", stepId: "runScript" });
    await Bun.sleep(0);
    expect(first.executed).toEqual([]);
    workers.grantLease(worker, "job", { repositoryId: "repo", itemId: "holder", stageId: "implementation", stepId: "runScript" });
    await Bun.sleep(0);
    expect(first.executed).toEqual(["issue"]);
    await first.service.close();
  });

  test("an item that waits for a worker is looked at again when one connects", async () => {
    const { first } = await setup(false, false, "script");
    const journal = first.store.executions();
    const epoch = journal.stageEpoch("issue");
    const later = new Date(Date.now() + 60 * 60_000).toISOString();
    const { record } = journal.planExecution({ itemId: "issue", stage: "implementation", stageEpoch: epoch, attempt: 1, list: "actions", taskInstanceId: "runScript" });
    journal.markPending(record.id, { wakeAt: later, deadlineAt: null, message: "Waiting for a worker: no worker is connected", waitFor: { topics: ["workers"], kind: "default" } }, epoch);
    journal.saveCursor({
      issueId: "issue", stage: "implementation", stageEpoch: epoch, attempt: 1, returns: 0, list: "actions",
      taskInstanceId: "runScript", state: "pending", feedback: null, pendingSince: later, wakeAt: later, deadlineAt: null,
    }, epoch);
    schedule(first.service);
    expect(first.executed).toEqual([]);
    expect(dashboardViews(first.service).issueJourney("issue")?.now.reason).toBe("Waiting for a worker: no worker is connected");
    const workers = first.store.workers();
    workers.createEnrollment("pi", "hash", new Date(Date.now() + 60_000).toISOString());
    workers.setPresence(workers.join("hash", "key")!.id, "connected");
    await Bun.sleep(0);
    expect(first.executed).toEqual(["issue"]);
    await first.service.close();
  });
});

describe("gate-only executions", () => {
  async function gateOnlySetup(gate: "ci" | "script", cursor: "exit-gate" | "none" | "script-pending") {
    const { config, first } = await setup(false, false, gate);
    config.settings.runners = 2;
    config.repositories.repo!.concurrency = 1;
    addRunningHolder(first.store, config);
    first.store.setStageState({ issueId: "holder", stageId: "implementation", status: "running", feedbackCycle: 0, configHash: config.hash });
    if (cursor === "exit-gate") parkInExitGate(first.store);
    if (cursor === "script-pending") parkInExitGate(first.store, { list: "actions", taskInstanceId: "runScript" });
    return { config, first };
  }
  test("a passing-gate item with every action recorded done is admitted while the repository permit is held", async () => {
    const { first } = await gateOnlySetup("ci", "exit-gate");
    schedule(first.service);
    expect(first.executed).toEqual(["issue"]);
    await first.service.close();
  });

  test("an item with its agent and script steps recorded done and only a script.succeeded check left is admitted", async () => {
    const { first } = await gateOnlySetup("script", "exit-gate");
    schedule(first.service);
    expect(first.executed).toEqual(["issue"]);
    await first.service.close();
  });

  test("a gate-only execution is not admitted when the global runner limit is reached", async () => {
    const { config, first } = await gateOnlySetup("ci", "exit-gate");
    config.settings.runners = 1;
    schedule(first.service);
    expect(first.executed).toEqual([]);
    await first.service.close();
  });

  test("an item whose agent action is not recorded done waits for the repository permit", async () => {
    const { first } = await gateOnlySetup("ci", "none");
    schedule(first.service);
    expect(first.executed).toEqual([]);
    await first.service.close();
  });

  test("an item with a script step not yet recorded done waits for the repository permit", async () => {
    const { first } = await gateOnlySetup("script", "script-pending");
    schedule(first.service);
    expect(first.executed).toEqual([]);
    await first.service.close();
  });
});
