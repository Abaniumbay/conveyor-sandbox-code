import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../../src/app/service";
import { createWebAuth, hashPassword } from "../../../src/web/auth";
import { renderDashboard } from "../../support/render-dashboard";
import { configSchema } from "../../../src/config/schema";
import { createWebHandler } from "../../../src/web/server";
import type { RuntimeIssueContext, ScopedMcpFactory } from "../../../src/app/runtime";
import type { ConveyorConfig } from "../../../src/config/load";
import { ConveyorStore } from "../../../src/db/store";
import { ReviewFindings } from "../../../src/db/review-findings";
import { ItemTodos } from "../../../src/db/todos";
import { ConsoleSink, type LogRecord, log } from "../../../src/log/logger";
import { parseManagedSections } from "../../../src/source/managed-sections";
import { dashboardViews, webDependenciesOf } from "../../support/dashboard";
import { pluginContext, PluginRegistry } from "../../../src/core/plugins";
import { PLUGINS } from "../../../src/plugins";

const temporaryDirectories: string[] = [];

/** The shipped harnesses, which report each runner's quota, as `conveyor serve` registers them. */
const shippedHarnesses = (config: ConveyorConfig) =>
  new PluginRegistry(PLUGINS.filter((plugin) => plugin.role === "harness"), pluginContext(config)).harnesses();

afterEach(async () => {
  log.configure({ sinks: [new ConsoleSink()] });
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

function dashboardResumeConfig(root: string): ConveyorConfig {
  return {
    ...configSchema.parse({
      settings: {
        database: path.join(root, "conveyor.sqlite"),
        logs: path.join(root, "logs"),
        workspaces: path.join(root, "workspaces"),
        artifacts: path.join(root, "artifacts"),
      },
      web: {},
      sources: {
        github: { type: "github" },
      },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: {
          blocked: "conveyor:blocked",
        },
        metadata: {
          closable: "conveyor:closable",
          orderTemplate: "conveyor:order:{number}",
        },
      },
      pipelines: {
        default: {
          successStatuses: ["done"],
          failureStatuses: ["blocked"],
          stages: [
            {
              id: "refinement",
              name: "Refinement",
              run: { agent: "implementer" },
              concurrency: 1,
            },
          ],
        },
      },
      repositories: {
        repo: {
          source: "github",
          address: "owner/my-app",
          folder: root,
          pipeline: "default",
        },
      },
      agents: {},
    }),
    hash: "config-hash",
    root,
    plans: [],
  } satisfies ConveyorConfig;
}

describe("ConveyorService dashboard", () => {
  test("exposes an ordinary drain and a typed upgrade target, then clears them when admission resumes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-drain-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      runners: {}, sources: {}, repositories: {}, agents: {}, pipelines: {},
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: {}, metadata: { closable: "conveyor:closable" } },
    } as unknown as ConveyorConfig;
    const service = new ConveyorService(config, store, {} as never);
    try {
      expect(dashboardViews(service).dashboard("csrf").draining).toBeNull();

      service.drain("operator requested <em>maintenance</em>");
      expect(dashboardViews(service).dashboard("csrf").draining).toEqual({
        reason: "operator requested <em>maintenance</em>",
        upgrade: null,
      });

      service.resumeAdmission();
      expect(dashboardViews(service).dashboard("csrf").draining).toBeNull();

      service.drain("upgrade to 9.9.9", { targetVersion: "9.9.9", releaseTag: "v9.9.9" });
      expect(dashboardViews(service).dashboard("csrf").draining).toEqual({
        reason: "upgrade to 9.9.9",
        upgrade: {
          version: "9.9.9",
          releaseUrl: "https://github.com/Abaniumbay/conveyor/releases/tag/v9.9.9",
        },
      });
    } finally {
      store.close();
    }
  });

  test("serves health and login promptly during cold and expired dashboard quota scans", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-quota-http-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      runners: { codex: { type: "codex" } },
      sources: { github: { type: "github" } },
      repositories: {}, agents: {}, pipelines: {},
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: {}, metadata: { closable: "conveyor:closable" } },
    } as unknown as ConveyorConfig;
    const service = new ConveyorService(config, store, {} as never, { harnesses: shippedHarnesses(config) });
    const auth = createWebAuth({
      username: "operator",
      passwordHash: hashPassword("correct horse", { salt: "0123456789abcdef" }),
      sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes",
      secureCookies: false,
    });
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createWebHandler(webDependenciesOf(service, auth, "operator")) });
    const sessions = path.join(root, "codex", "sessions");
    await mkdir(sessions, { recursive: true });
    for (let index = 0; index < 1_000; index += 1) {
      await writeFile(path.join(sessions, `session-${String(index).padStart(4, "0")}.jsonl`), `${"{}\n".repeat(256)}`);
    }
    const quotaFile = path.join(sessions, "newest.jsonl");
    const reportedAt = new Date();
    await writeFile(quotaFile, JSON.stringify({ timestamp: reportedAt.toISOString(), payload: { type: "token_count", rate_limits: {
      primary: { used_percent: 1, window_minutes: 10080, resets_at: Math.floor(reportedAt.getTime() / 1000) + 7 * 24 * 60 * 60 },
      secondary: { used_percent: 20, window_minutes: 300, resets_at: Math.floor(reportedAt.getTime() / 1000) + 5 * 60 * 60 },
    } } }) + "\n");
    await utimes(quotaFile, reportedAt, reportedAt);
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(root, "codex");
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      const loggedIn = await fetch(`${baseUrl}/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ username: "operator", password: "correct horse" }),
      });
      const cookie = loggedIn.headers.get("set-cookie")!.split(";")[0]!;
      let now = Date.now();
      const dateNow = spyOn(Date, "now").mockImplementation(() => now);
      try {
        const checkHttpResponsiveness = async () => {
          const dashboard = fetch(`${baseUrl}/api/v1/snapshot`, { headers: { cookie } });
          const healthStarted = performance.now();
          const health = fetch(`${baseUrl}/health/live`);
          const loginStarted = performance.now();
          const login = fetch(`${baseUrl}/login`);
          const [dashboardResponse, healthResponse, loginResponse] = await Promise.all([dashboard, health, login]);
          expect(dashboardResponse.status).toBe(200);
          const snapshot = await dashboardResponse.json() as { model: { system: { harnessUsage: Array<{ windows: Record<string, { remaining: number }> }> } } };
          expect(Object.values(snapshot.model.system.harnessUsage[0]!.windows).map((window) => window.remaining)).toContain(99);
          expect(healthResponse.status).toBe(200);
          expect(loginResponse.status).toBe(200);
          expect(performance.now() - healthStarted).toBeLessThan(250);
          expect(performance.now() - loginStarted).toBeLessThan(250);
        };
        await checkHttpResponsiveness();
        now += 30_001;
        await checkHttpResponsiveness();
      } finally {
        dateNow.mockRestore();
      }
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
      server.stop(true);
      store.close();
    }
  });

  test("retries stopped issues at their current stage, retaining labels and recording only supplied feedback after source success", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-retry-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error", "needs-intervention": "conveyor:needs-intervention" },
        metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }, { id: "review", run: { type: "agent", agent: "reviewer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }, { id: "deploy", run: { type: "agent", agent: "deployer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const issues = ["with-note", "without-note", "failed", "stale", "error", "intervention", "closed-merged"].map((id, index) => ({
      id, number: index + 1, url: `https://github.com/owner/repo/issues/${index + 1}`, title: id,
      body: "keep this body", state: id === "closed-merged" ? "closed" as const : "open" as const, stateReason: null,
      labels: ["conveyor", id === "closed-merged" ? "conveyor:deploy" : "conveyor:implementation", `conveyor:${id === "error" ? "error" : id === "intervention" ? "needs-intervention" : "blocked"}`, "conveyor:order:7", "area:web", "priority:high"],
      updatedAt: "2026-10-01T00:00:00Z",
    }));
    const blocker = { id: "blocker", number: 8, url: "https://github.com/owner/repo/issues/8", title: "Blocker", body: "", state: "open" as const, stateReason: null, labels: [], updatedAt: "2026-10-01T00:00:00Z" };
    for (const issue of issues) {
      store.upsertIssue({ id: issue.id, repositoryId: "repo", sourceNumber: issue.number, sourceUrl: issue.url, title: issue.title, body: issue.body, sourceState: issue.state, sourceStateReason: null, labels: issue.labels, sourceUpdatedAt: issue.updatedAt });
      store.setQueueRank(issue.id, issue.number);
      const stoppedState = issue.id === "error" ? "error" : issue.id === "intervention" ? "needs-intervention" : "blocked";
      const stageId = issue.id === "closed-merged" ? "deploy" : "implementation";
      store.setIssueProjection(issue.id, { stage: stageId, state: stoppedState, warning: null });
      store.setStageState({ issueId: issue.id, stageId, status: stoppedState, feedbackCycle: 2, configHash: config.hash });
    }
    store.upsertIssue({ id: blocker.id, repositoryId: "repo", sourceNumber: blocker.number, sourceUrl: blocker.url, title: blocker.title, body: blocker.body, sourceState: blocker.state, sourceStateReason: null, labels: blocker.labels, sourceUpdatedAt: blocker.updatedAt });
    store.setIssueProjection(blocker.id, { stage: null, state: "unlisted", warning: null });
    for (const issue of issues) store.replaceRelationships(issue.id, null, ["blocker"]);
    store.activateEnrollment("closed-merged");
    store.upsertPullRequest({ issueId: "closed-merged", id: "merged-pr", number: 100, url: "https://github.com/owner/repo/pull/100", state: "merged", mergedAt: "2026-10-01T00:00:00Z" });
    const enrollment = store.activateEnrollment("with-note");
    store.recordWorkspace({ id: "existing-worktree", enrollmentId: enrollment.id, path: path.join(root, "existing-worktree"), branch: "conveyor/1-r1-feature", status: "active" });
    store.createRun({ id: "prior-run", issueId: "with-note", stageId: "implementation", attempt: 1, kind: "producer", status: "completed", configHash: config.hash, startedAt: "2026-09-30T00:00:00Z" });
    const execution = store.executions();
    execution.recordCiGateObservation({
      issueId: "with-note", stage: "implementation", expectedEpoch: execution.stageEpoch("with-note"),
      taskKey: "before-retry", headSha: "old-head", outcome: "failed", fingerprint: "old-fingerprint",
      checkNames: ["Tests"], evidence: ["old evidence"], changeUrl: "https://ci/old",
    });
    const replacements: string[][] = [];
    const github = {
      async getIssue(_address: string, number: number) {
        const issue = issues.find((candidate) => candidate.number === number)!;
        return number === 4 ? { ...issue, state: "closed" as const } : issue;
      },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) {
        if (number === 3) throw new Error("source label update failed");
        replacements.push([...labels]);
        const issue = issues.find((candidate) => candidate.number === number)!;
        issue.labels = [...labels, ...issue.labels.filter((label) => !label.startsWith("conveyor:") && label !== "conveyor")];
      },
      async listIssues() { return [...issues, blocker]; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
      async listSubIssues() { return []; }, async listDependencies(_address: string, number: number) { return number <= 7 ? [blocker] : []; },
      async upsertStatusComment() { return 1; },
    };
    const service = new ConveyorService(config, store, github as never);
    const before = dashboardViews(service).dashboard("csrf");
    const closedCard = [...before.stages.flatMap((stage) => stage.issues), ...before.attention.issues].find((issue) => issue.id === "closed-merged");
    expect(closedCard?.retryable).toBe(true);
    await expect(service.retryIssue("with-note", "Android run passed", "operator")).resolves.toMatchObject({ status: "queued", stageId: "implementation" });
    expect(execution.recordCiGateObservation({
      issueId: "with-note", stage: "implementation", expectedEpoch: execution.stageEpoch("with-note"),
      taskKey: "after-retry", headSha: "new-head", outcome: "failed", fingerprint: "old-fingerprint",
      checkNames: ["Tests"], evidence: ["new evidence"], changeUrl: "https://ci/new",
    }).previous).toBeNull();
    await expect(service.retryIssue("without-note", "", "operator")).resolves.toMatchObject({ status: "queued", stageId: "implementation" });
    await expect(service.retryIssue("failed", "do not record this", "operator")).rejects.toThrow("source label update failed");
    await expect(service.retryIssue("stale", "do not record this either", "operator")).rejects.toThrow("inconsistent; refresh before retrying");
    await expect(service.retryIssue("error", "runner recovered", "operator")).resolves.toMatchObject({ status: "queued", stageId: "implementation" });
    await expect(service.retryIssue("intervention", "approval is ready", "operator")).resolves.toMatchObject({ status: "queued", stageId: "implementation" });
    await expect(service.retryIssue("closed-merged", "checkout cleaned", "operator")).resolves.toMatchObject({ status: "queued", stageId: "deploy" });
    expect(store.getIssue("closed-merged")).toMatchObject({ sourceState: "closed", projectedState: "active", projectedStage: "deploy" });
    expect(store.getCurrentPullRequest("closed-merged")?.id).toBe("merged-pr");
    expect(store.listConversationMessages("closed-merged").filter((message) => message.actorType === "user").map((message) => message.message)).toEqual(["checkout cleaned"]);
    expect(replacements).toEqual([
      ["conveyor", "conveyor:implementation", "conveyor:order:7"],
      ["conveyor", "conveyor:implementation", "conveyor:order:7"],
      ["conveyor", "conveyor:implementation", "conveyor:order:7"],
      ["conveyor", "conveyor:implementation", "conveyor:order:7"],
      ["conveyor", "conveyor:deploy", "conveyor:order:7"],
    ]);
    expect(issues[0]!.labels).toContain("priority:high");
    expect(issues[0]!.labels).toContain("area:web");
    expect(store.getIssue("with-note")).toMatchObject({ projectedState: "active", projectedStage: "implementation", body: "keep this body" });
    expect(store.listConversationMessages("with-note").filter((message) => message.actorType === "user").map((message) => message.message)).toEqual(["Android run passed"]);
    expect(store.listConversationMessages("without-note").filter((message) => message.actorType === "user")).toEqual([]);
    expect(store.getStageState("with-note")).toMatchObject({ stageId: "implementation", status: "ready", feedbackCycle: 0 });
    expect(store.getActiveWorkspace("with-note")).toMatchObject({ id: "existing-worktree", path: path.join(root, "existing-worktree"), branch: "conveyor/1-r1-feature" });
    expect(store.listIssueRuns("with-note").map((run) => run.id)).toContain("prior-run");
    expect(store.getIssue("failed")).toMatchObject({ projectedState: "blocked", labels: expect.arrayContaining(["conveyor:blocked"]) });
    expect(store.listConversationMessages("failed").filter((message) => message.actorType === "user")).toEqual([]);
    expect(store.listConversationMessages("stale").filter((message) => message.actorType === "user")).toEqual([]);
    expect(store.listConversationMessages("error").filter((message) => message.actorType === "user").map((message) => message.message)).toEqual(["runner recovered"]);
    expect(store.listConversationMessages("intervention").filter((message) => message.actorType === "user").map((message) => message.message)).toEqual(["approval is ready"]);
    store.close();
  });

  test("marks only eligible stopped dashboard issues retryable and rejects invalid or stale retries without side effects", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-retry-boundaries-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error", "needs-intervention": "conveyor:needs-intervention", "needs-input": "conveyor:needs-input", rejected: "conveyor:rejected" },
        metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: ["refinement", "implementation", "review"].map((id) => ({ id, run: { type: "agent", agent: id === "refinement" ? "refiner" : "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] })) } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: { refiner: { tasks: ["item.createChild"] } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });

    const cases = [
      ["blocked", "blocked", true],
      ["error", "error", true],
      ["intervention", "needs-intervention", true],
      ["active", "active", true],
      ["needs-input", "needs-input", true],
      ["rejected", "rejected", true],
      ["closed", "blocked", true],
      ["unenrolled", "blocked", false],
      ["running", "blocked", true],
      ["rollup", "blocked", true],
      ["refinement-rollup", "blocked", true],
      ["review-rollup", "error", true],
      ["intervention-rollup", "needs-intervention", true],
      ["unlisted", "unlisted", true],
      ["stale-state", "blocked", true],
      ["stale-stage", "blocked", true],
    ] as const;
    const liveIssues = new Map<number, { id: string; number: number; url: string; title: string; body: string; state: "open" | "closed"; stateReason: string | null; labels: string[]; updatedAt: string }>();
    for (const [index, [id, projectedState, enrolled]] of cases.entries()) {
      const number = index + 1;
      const stop = ["blocked", "error", "needs-intervention"].includes(projectedState) ? projectedState : "blocked";
      const stage = id === "review-rollup" ? "review" : id === "refinement-rollup" ? "refinement" : "implementation";
      const labels = [...(enrolled ? ["conveyor"] : []), `conveyor:${stage}`, `conveyor:${stop}`];
      if (id === "rollup") labels.push("conveyor:order:7", "team:keep");
      const sourceIssue = {
        id, number, url: `https://github.com/owner/repo/issues/${number}`, title: id, body: "",
        state: id === "closed" ? "closed" as const : "open" as const, stateReason: null, labels, updatedAt: "2026-10-01T00:00:00Z",
      };
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: sourceIssue.url, title: id, body: "", sourceState: sourceIssue.state, sourceStateReason: null, labels, sourceUpdatedAt: sourceIssue.updatedAt });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: id === "unlisted" ? null : stage, state: projectedState, warning: null });
      store.setStageState({ issueId: id, stageId: stage, status: projectedState, feedbackCycle: 0, configHash: config.hash });
      const liveLabels = id === "active" || id === "stale-state"
        ? ["conveyor", "conveyor:implementation"]
        : id === "stale-stage"
          ? ["conveyor", "conveyor:review", "conveyor:blocked"]
          : labels;
      liveIssues.set(number, { ...sourceIssue, labels: liveLabels });
    }
    const child = {
      id: "rollup-child", number: 20, url: "https://github.com/owner/repo/issues/20", title: "child", body: "", state: "open" as const, stateReason: null,
      labels: ["conveyor", "conveyor:implementation"], updatedAt: "2026-10-01T00:00:00Z",
    };
    store.upsertIssue({ id: child.id, repositoryId: "repo", sourceNumber: child.number, sourceUrl: child.url, title: child.title, body: child.body, sourceState: child.state, sourceStateReason: null, labels: child.labels, sourceUpdatedAt: child.updatedAt });
    store.setIssueProjection(child.id, { stage: "implementation", state: "active", warning: null });
    store.replaceRelationships(child.id, { parentId: "rollup", siblingOrder: null }, []);
    const reviewChild = { ...child, id: "review-rollup-child", number: 21, url: "https://github.com/owner/repo/issues/21", title: "review child" };
    store.upsertIssue({ id: reviewChild.id, repositoryId: "repo", sourceNumber: reviewChild.number, sourceUrl: reviewChild.url, title: reviewChild.title, body: reviewChild.body, sourceState: reviewChild.state, sourceStateReason: null, labels: reviewChild.labels, sourceUpdatedAt: reviewChild.updatedAt });
    store.setIssueProjection(reviewChild.id, { stage: "implementation", state: "active", warning: null });
    store.replaceRelationships(reviewChild.id, { parentId: "review-rollup", siblingOrder: null }, []);
    const refinementChild = { ...child, id: "refinement-rollup-child", number: 23, url: "https://github.com/owner/repo/issues/23", title: "refinement child" };
    store.upsertIssue({ id: refinementChild.id, repositoryId: "repo", sourceNumber: refinementChild.number, sourceUrl: refinementChild.url, title: refinementChild.title, body: refinementChild.body, sourceState: refinementChild.state, sourceStateReason: null, labels: refinementChild.labels, sourceUpdatedAt: refinementChild.updatedAt });
    store.setIssueProjection(refinementChild.id, { stage: "implementation", state: "active", warning: null });
    store.replaceRelationships(refinementChild.id, { parentId: "refinement-rollup", siblingOrder: null }, []);
    const interventionChild = { ...child, id: "intervention-rollup-child", number: 22, url: "https://example.com/issues/22", title: "intervention child" };
    store.upsertIssue({ id: interventionChild.id, repositoryId: "repo", sourceNumber: interventionChild.number, sourceUrl: interventionChild.url, title: interventionChild.title, body: interventionChild.body, sourceState: interventionChild.state, sourceStateReason: null, labels: interventionChild.labels, sourceUpdatedAt: interventionChild.updatedAt });
    store.setIssueProjection(interventionChild.id, { stage: "implementation", state: "active", warning: null });
    store.replaceRelationships(interventionChild.id, { parentId: "intervention-rollup", siblingOrder: null }, []);
    liveIssues.set(child.number, child);
    liveIssues.set(reviewChild.number, reviewChild);
    liveIssues.set(refinementChild.number, refinementChild);
    liveIssues.set(interventionChild.number, interventionChild);
    const sourceChildren = new Map<string, typeof child[]>([
      ["rollup", [child]],
      ["refinement-rollup", [refinementChild]],
      ["review-rollup", [reviewChild]],
      ["intervention-rollup", [interventionChild]],
    ]);
    store.createRun({ id: "active-run", issueId: "running", stageId: "implementation", attempt: 1, kind: "producer", status: "running", configHash: config.hash, startedAt: "2026-10-01T00:00:00Z" });

    store.activateEnrollment("closed");
    store.upsertPullRequest({ issueId: "closed", id: "unmerged-pr", number: 101, url: "https://github.com/owner/repo/pull/101", state: "open" });

    const replacements: string[][] = [];
    const closedRollups: number[] = [];
    let loseResumeResponseFor: number | null = null;
    const github = {
      async getIssue(_address: string, number: number) {
        const issue = liveIssues.get(number);
        if (!issue) throw new Error("not found");
        return issue;
      },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) {
        replacements.push([...labels]);
        const live = liveIssues.get(number)!;
        live.labels = [...labels, ...live.labels.filter((label) => label !== "conveyor" && !label.startsWith("conveyor:"))];
        if (loseResumeResponseFor === number) {
          loseResumeResponseFor = null;
          throw new Error("connection closed after GitHub applied the labels");
        }
      },
      async closeIssue(_address: string, number: number, reason: "completed") {
        const live = liveIssues.get(number)!;
        closedRollups.push(number);
        live.state = "closed";
        live.stateReason = reason;
      },
      async listIssues() { return [...liveIssues.values()]; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
      async listSubIssues(_address: string, number: number) {
        const parent = [...liveIssues.values()].find((issue) => issue.number === number);
        return sourceChildren.get(parent?.id ?? "") ?? [];
      },
      async listDependencies() { return []; },
      async upsertStatusComment() { return 1; },
    };
    const service = new ConveyorService(config, store, github as never);
    const dashboard = dashboardViews(service).dashboard("csrf");
    const cards = [...dashboard.stages.flatMap((stage) => stage.issues), ...dashboard.attention.issues, ...dashboard.backlog];
    const retryableById = Object.fromEntries(cards.map((issue) => [issue.id, issue.retryable]));
    expect(retryableById).toMatchObject({ blocked: true, error: true, intervention: true, "refinement-rollup": true });
    expect(retryableById).toMatchObject({ active: false, "needs-input": false, rejected: false, closed: false, unenrolled: false, running: false, rollup: false, "review-rollup": false });
    expect(retryableById).not.toHaveProperty("unlisted");

    const resumableRollupById = Object.fromEntries(cards.map((issue) => [issue.id, issue.resumableRollup]));
    expect(resumableRollupById).toMatchObject({ rollup: true, "review-rollup": true, "intervention-rollup": true, "refinement-rollup": false });
    expect(dashboardViews(service).issueDetails("csrf", "rollup")?.resumableRollup).toBe(true);
    const refinementDetails = dashboardViews(service).issueDetails("csrf", "refinement-rollup")!;
    expect(refinementDetails).toMatchObject({ retryable: true, resumableRollup: false });
    const refinementHtml = renderDashboard({ ...dashboard, selectedIssue: refinementDetails });
    expect(refinementHtml).toContain("data-retry-form");
    expect(refinementHtml).not.toContain("data-resume-rollup-form");

    const rejectedIds = ["active", "needs-input", "rejected", "closed", "unenrolled", "running", "rollup", "review-rollup", "unlisted", "stale-state", "stale-stage"];
    for (const id of rejectedIds) {
      await expect(service.retryIssue(id, "must not be recorded", "operator")).rejects.toThrow();
      expect(store.listConversationMessages(id)).toEqual([]);
    }
    await expect(service.retryIssue("missing", "", "operator")).rejects.toThrow("issue not found");
    await expect(service.retryIssue("blocked", "x".repeat(4_001), "operator")).rejects.toThrow("4000 characters");
    expect(store.listChildren("review-rollup").map((child) => child.issueId)).toEqual(["review-rollup-child"]);
    expect(store.listConversationMessages("blocked")).toEqual([]);
    expect(replacements).toEqual([]);

    const rollup = store.getIssue("rollup")!;
    const rollupLive = liveIssues.get(rollup.sourceNumber)!;
    const sourceStopLabels = [...rollupLive.labels];
    const rollupProjection = { stage: rollup.projectedStage, state: rollup.projectedState };
    const rollupHistory = store.listIssueRuns("rollup");
    sourceChildren.set("rollup", []);
    await expect(service.resumeRollupParent("rollup")).rejects.toThrow("no longer has children");
    expect(rollupLive.labels).toEqual(sourceStopLabels);
    expect(store.getIssue("rollup")).toMatchObject({ projectedStage: rollupProjection.stage, projectedState: rollupProjection.state });
    expect(store.listIssueRuns("rollup")).toEqual(rollupHistory);
    expect(store.getLatestSourceMutationByKeyPrefix("rollup-resume:rollup:")).toBeNull();
    sourceChildren.set("rollup", [child]);
    rollupLive.labels = ["conveyor", "conveyor:implementation", "conveyor:order:7", "team:keep"];
    await expect(service.resumeRollupParent("rollup")).rejects.toThrow("refresh before resuming");
    expect(rollupLive.labels).toEqual(["conveyor", "conveyor:implementation", "conveyor:order:7", "team:keep"]);
    expect(store.getIssue("rollup")).toMatchObject({ projectedStage: rollupProjection.stage, projectedState: rollupProjection.state });
    expect(store.listIssueRuns("rollup")).toEqual(rollupHistory);
    rollupLive.labels = sourceStopLabels;

    const blockedLabels = [...liveIssues.get(store.getIssue("blocked")!.sourceNumber)!.labels];
    const blockedProjection = store.getIssue("blocked")!;
    const blockedHistory = store.listIssueRuns("blocked");
    await expect(service.resumeRollupParent("blocked")).rejects.toThrow("not eligible");
    expect(liveIssues.get(store.getIssue("blocked")!.sourceNumber)!.labels).toEqual(blockedLabels);
    expect(store.getIssue("blocked")).toMatchObject({ projectedStage: blockedProjection.projectedStage, projectedState: blockedProjection.projectedState });
    expect(store.listIssueRuns("blocked")).toEqual(blockedHistory);

    const completedReviewChild = liveIssues.get(reviewChild.number)!;
    completedReviewChild.labels = ["conveyor", "conveyor:implementation", "conveyor:done"];
    completedReviewChild.state = "closed";
    completedReviewChild.stateReason = "completed";
    await service.reconcileAll();
    expect(store.getIssue("review-rollup")?.projectedState).toBe("error");
    expect(liveIssues.get(store.getIssue("review-rollup")!.sourceNumber)?.state).toBe("open");

    const question = store.openQuestion({ issueId: "intervention-rollup", runId: null, prompt: "May children continue?", reason: "Operator decision", options: [] });
    await expect(service.resumeRollupParent("intervention-rollup")).rejects.toThrow("not eligible");
    store.answerQuestion(question.id, "operator", "yes");

    store.createRun({ id: "rollup-live-run", issueId: "rollup", stageId: "implementation", attempt: 1, kind: "producer", status: "running", configHash: config.hash, startedAt: "2026-10-01T00:00:00Z" });
    const runningHistory = store.listIssueRuns("rollup");
    await expect(service.resumeRollupParent("rollup")).rejects.toThrow("not eligible");
    expect(store.listIssueRuns("rollup")).toEqual(runningHistory);
    store.finishRun("rollup-live-run", {
      status: "completed", exitCode: 0, result: { outcome: "success" }, sessionId: null, finishedAt: "2026-10-01T00:01:00Z",
      usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, amount: 0, currency: "USD", source: "test", durationMs: 1 },
    });

    for (const [parentId, childId] of [["rollup", "rollup-child"], ["review-rollup", "review-rollup-child"], ["intervention-rollup", "intervention-rollup-child"]] as const) {
      if (parentId === "intervention-rollup") loseResumeResponseFor = store.getIssue(parentId)!.sourceNumber;
      const resumed = await service.commands.dispatch("item.resumeRollup", { issueId: parentId }, {
        kind: "cli", id: null, name: "operator", role: "superuser",
      });
      expect(resumed.result).toEqual({ stageId: parentId === "review-rollup" ? "review" : "implementation" });
      const live = liveIssues.get(store.getIssue(parentId)!.sourceNumber)!;
      expect(live.labels).toContain("conveyor");
      expect(live.labels).toContain(parentId === "review-rollup" ? "conveyor:review" : "conveyor:implementation");
      expect(live.labels).not.toEqual(expect.arrayContaining(["conveyor:blocked", "conveyor:error", "conveyor:needs-intervention"]));
      expect(store.getIssue(parentId)?.projectedState).toBe(parentId === "review-rollup" ? "done" : "active");
      expect(store.listActiveIssueRuns().filter((run) => run.issueId === parentId)).toEqual([]);
      expect(store.getIssue(childId)?.projectedState).toBe(parentId === "review-rollup" ? "done" : "active");
    }
    expect(liveIssues.get(store.getIssue("rollup")!.sourceNumber)?.labels).toEqual(["conveyor", "conveyor:implementation", "conveyor:order:7", "team:keep"]);
    expect(store.getIssue("rollup-child")?.projectedState).toBe("active");
    expect(closedRollups).toContain(store.getIssue("review-rollup")!.sourceNumber);
    expect(store.getLatestSourceMutationByKeyPrefix("rollup-resume:rollup:")?.status).toBe("succeeded");
    expect(store.getLatestSourceMutationByKeyPrefix("rollup-resume:intervention-rollup:")?.status).toBe("succeeded");

    // A process can stop after recording GitHub's completed mutation but before
    // it refreshes this projection. Retrying only needs to reconcile the source;
    // it must not plan a second label update or create a parent run.
    const replacementsBeforeRecovery = replacements.length;
    store.setIssueProjection("rollup", { stage: "implementation", state: "blocked", warning: null });
    await expect(service.resumeRollupParent("rollup")).resolves.toEqual({ stageId: "implementation" });
    expect(replacements).toHaveLength(replacementsBeforeRecovery);
    expect(store.getIssue("rollup")?.projectedState).toBe("active");
    expect(store.listActiveIssueRuns().filter((run) => run.issueId === "rollup")).toEqual([]);
    store.close();
  });

  test("renders Claude quota stored with epoch-seconds resetsAt as remaining capacity, not Stale", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-claude-quota-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      runners: { claude: { type: "claude-code" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: { implementer: { runner: "claude" } },
    } as unknown as ConveyorConfig;
    store.createRun({
      id: "claude-quota-run", issueId: null, stageId: "implementation", attempt: 1,
      kind: "producer", status: "running", configHash: config.hash, startedAt: new Date().toISOString(),
    });
    store.appendRunEvent("claude-quota-run", "execution", { agentId: "implementer" });
    const nowSeconds = Math.floor(Date.now() / 1000);
    store.appendRunEvent("claude-quota-run", "harness", { type: "rate_limit_event", rate_limit_info: {
      status: "allowed", resetsAt: nowSeconds + 3600, rateLimitType: "five_hour",
      unifiedWindows: {
        five_hour: { utilization: 0.18, resetsAt: nowSeconds + 3600 },
        seven_day: { utilization: 0.06, resetsAt: nowSeconds + 86400 },
      },
    } });

    const service = new ConveyorService(config, store, {} as never, { harnesses: shippedHarnesses(config) });
    const html = renderDashboard(dashboardViews(service).dashboard("csrf"));
    expect(html).toContain("82% left");
    expect(html).toContain("94% left");
    expect(html).not.toContain("Stale");
    store.close();
  });

  test("building a dashboard shares one item list and caches per-item lookups", async () => {
    const listings = async (count: number) => {
      const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-cost-"));
      temporaryDirectories.push(root);
      const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
      const config = {
        hash: "config-hash", root,
        settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
        web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
        labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
        pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
        repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
        agents: {},
      } as unknown as ConveyorConfig;
      store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
      for (let number = 1; number <= count; number += 1) {
        const id = `item-${number}`;
        store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`, title: id, body: "", sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
        store.setQueueRank(id, number);
        store.setIssueProjection(id, { stage: "implementation", state: "active", warning: null });
        store.setStageState({ issueId: id, stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
      }
      const service = new ConveyorService(config, store, {} as never);
      const listIssues = spyOn(store, "listIssues");
      const getIssue = spyOn(store, "getIssue");
      const getStageState = spyOn(store, "getStageState");
      const listChildren = spyOn(store, "listChildren");
      const costSummary = spyOn(store, "costSummary");
      const costSummaryByStage = spyOn(store, "costSummaryByStage");
      const countFinishedIssues = spyOn(store, "countFinishedIssues");
      expect(dashboardViews(service).dashboard("csrf").stages.flatMap((stage) => stage.issues)).toHaveLength(count);
      const calls = {
        listIssues: listIssues.mock.calls.length,
        getIssue: getIssue.mock.calls.map(([issueId]) => issueId),
        getStageState: getStageState.mock.calls.map(([issueId]) => issueId),
        listChildren: listChildren.mock.calls.map(([issueId]) => issueId),
        stageCostQueries: costSummary.mock.calls.filter(([filters]) => filters?.stageId !== undefined).length,
        groupedCostQueries: costSummaryByStage.mock.calls.length,
        doneCounts: countFinishedIssues.mock.calls.length,
      };
      const dashboard = spyOn(dashboardViews(service), "dashboard");
      const listCallsBeforeDetails = listIssues.mock.calls.length;
      expect(dashboardViews(service).issueDetails("csrf", "item-1")).toMatchObject({
        id: "item-1",
        title: "item-1",
        csrfToken: "csrf",
      });
      const detailCalls = {
        detailsDashboardCalls: dashboard.mock.calls.length,
        detailsListCalls: listIssues.mock.calls.length - listCallsBeforeDetails,
      };
      store.close();
      return { calls, detailCalls };
    };
    const { calls, detailCalls } = await listings(12);
    expect(calls.listIssues).toBe(1);
    expect(calls.getIssue).toHaveLength(0);
    expect(calls.stageCostQueries).toBe(0);
    expect(calls.groupedCostQueries).toBe(1);
    expect(calls.doneCounts).toBe(1);
    expect(detailCalls.detailsDashboardCalls).toBe(0);
    expect(detailCalls.detailsListCalls).toBe(0);
    for (const lookups of [calls.getStageState, calls.listChildren]) {
      expect(new Set(lookups).size).toBe(lookups.length);
    }
  });

  test("a card carries the item's todo list with done/total progress and the current item", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-todos-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "build", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    for (const [id, number] of [["with-todos", 1], ["without", 2]] as const) {
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`, title: id, body: "", sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:build"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: "build", state: "active", warning: null });
      store.setStageState({ issueId: id, stageId: "build", status: "ready", feedbackCycle: 0, configHash: config.hash });
    }
    const items = [
      { id: "t1", text: "Repository", status: "done" as const },
      { id: "t2", text: "Endpoint", status: "pending" as const },
    ];
    new ItemTodos(store.sqlite()).set("with-todos", items, "run-1", "2026-10-03T10:00:00Z");

    const service = new ConveyorService(config, store, {} as never);
    const cards = dashboardViews(service).dashboard("csrf").stages.flatMap((stage) => stage.issues);
    expect(cards.find((card) => card.id === "with-todos")!.todos).toEqual({ finished: 1, total: 2, skipped: 0, current: "Endpoint", items });
    expect(cards.find((card) => card.id === "without")!.todos).toBeNull();
    store.close();
  });

  test("builds direct Done details with the same relations and presentation as its board card", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-direct-done-details-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const add = (id: string, number: number, sourceState: "open" | "closed", sourceStateReason: string | null, state: string) => {
      store.upsertIssue({
        id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`,
        title: id, body: "", sourceState, sourceStateReason, labels: ["conveyor", "conveyor:implementation"],
        sourceUpdatedAt: "2026-10-01T00:00:00Z",
      });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: "implementation", state, warning: null });
      store.setStageState({ issueId: id, stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    };
    add("done-parent", 1, "closed", "not_planned", "done");
    add("completed-child", 2, "closed", "completed", "done");
    add("offboarded-blocker", 3, "closed", "completed", "unlisted");
    add("ancestor", 4, "open", null, "active");
    store.replaceRelationships("completed-child", { parentId: "done-parent", siblingOrder: 1 }, []);
    store.replaceRelationships("done-parent", { parentId: "ancestor", siblingOrder: 1 }, ["offboarded-blocker"]);
    new ItemTodos(store.sqlite()).set("done-parent", [
      { id: "t1", text: "Keep this detail", status: "in_progress" },
    ], null, "2026-10-01T00:00:00Z");
    store.saveIndicator("done-parent", "head", {
      id: "quality", label: "Quality", state: "passing", detail: "Checks passed", progress: "1/1", url: null,
      observedAt: "2026-10-01T00:00:00Z", entries: [{ name: "Check", state: "passed", url: null, startedAt: "2026-10-01T00:00:00Z", completedAt: "2026-10-01T00:01:00Z" }], reference: null,
    }, true);
    store.openQuestion({ issueId: "done-parent", runId: null, prompt: "Confirm release?", reason: "Owner confirmation", options: [], allowFreeText: true });

    const service = new ConveyorService(config, store, {} as never);
    const boardCard = dashboardViews(service).dashboard("csrf").done.issues.find((card) => card.id === "done-parent");
    expect(boardCard).toBeDefined();
    expect(dashboardViews(service).issueDetails("csrf", "done-parent")).toEqual(boardCard!);
    expect(boardCard).toMatchObject({
      state: "done",
      reason: "GitHub close reason: not planned.",
      parent: { id: "ancestor" },
      children: [{ id: "completed-child" }],
      dependencies: [{ id: "offboarded-blocker" }],
      todos: { current: "Keep this detail" },
      indicators: [{ id: "quality", detail: "Checks passed" }],
      needsAttention: true,
    });
    store.close();
  });

  test("item details carry the recorded test plan, null without one, and drop malformed cases", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-detail-test-plan-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [
        { id: "build", name: "Build", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
      ] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const bodyWith = (plan: unknown) => `## Test Plan\n\n<!-- conveyor:test-plan:start -->\n\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`\n<!-- conveyor:test-plan:end -->`;
    const good = { id: "T1", criterionId: "AC-1", kind: "behaviour", proves: "shows it", boundary: "b", setup: "s", action: "a", expected: "e" };
    const add = (id: string, number: number, body: string) => {
      store.upsertIssue({ id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`, title: id, body, sourceState: "open", sourceStateReason: null, labels: ["conveyor", "conveyor:build"], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage: "build", state: "active", warning: null });
      store.setStageState({ issueId: id, stageId: "build", status: "ready", feedbackCycle: 0, configHash: config.hash });
    };
    add("planned", 1, bodyWith({ criteriaDigest: "d", cases: [good], constraints: { mustNotTouch: ["src/engine"], reuse: ["testPlanOf"], redLines: [] } }));
    add("plain", 2, "No plan here");
    add("malformed", 3, bodyWith({ criteriaDigest: "d", cases: [null, 7, "x", { id: "T9" }, good], constraints: { mustNotTouch: "nope", reuse: [1, "ok"] } }));
    add("bad-constraints", 4, bodyWith({ criteriaDigest: "d", cases: [good], constraints: 5 }));

    const service = new ConveyorService(config, store, {} as never);
    const views = dashboardViews(service);
    expect(views.issueDetails("csrf", "planned")?.testPlan).toEqual({
      cases: [{ id: "T1", criterionId: "AC-1", kind: "behaviour", proves: "shows it" }],
      constraints: { mustNotTouch: ["src/engine"], reuse: ["testPlanOf"], redLines: [] },
    });
    expect(views.issueDetails("csrf", "plain")?.testPlan).toBeNull();
    expect(views.issueDetails("csrf", "malformed")?.testPlan).toEqual({
      cases: [{ id: "T1", criterionId: "AC-1", kind: "behaviour", proves: "shows it" }],
      constraints: { mustNotTouch: [], reuse: ["ok"], redLines: [] },
    });
    expect(views.issueDetails("csrf", "bad-constraints")?.testPlan).toBeNull();
    expect(views.dashboard("csrf").stages.flatMap((column) => column.issues)).toHaveLength(4);
    store.close();
  });

  test("projects detail stage badges from board position and recorded stage history", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-detail-stage-badges-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [
        { id: "build", name: "Build", icon: "🛠️", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
        { id: "review", name: "Review", run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] },
      ] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] } },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const add = (id: string, number: number, stage: "build" | "review" | null, state: string, sourceState: "open" | "closed", labels: string[]) => {
      store.upsertIssue({
        id, repositoryId: "repo", sourceNumber: number, sourceUrl: `https://github.com/owner/repo/issues/${number}`,
        title: id, body: "", sourceState, sourceStateReason: sourceState === "closed" ? "completed" : null, labels,
        sourceUpdatedAt: "2026-10-01T00:00:00Z",
      });
      store.setQueueRank(id, number);
      store.setIssueProjection(id, { stage, state, warning: null });
      store.setStageState({ issueId: id, stageId: stage ?? "review", status: "ready", feedbackCycle: 0, configHash: config.hash });
    };
    add("in-build", 1, "build", "active", "open", ["conveyor", "conveyor:build"]);
    add("in-review", 2, "review", "active", "open", ["conveyor", "conveyor:review"]);
    add("backlog", 3, "build", "active", "open", ["conveyor"]);
    add("done", 4, "build", "done", "closed", ["conveyor", "conveyor:build"]);
    add("unlisted", 5, null, "unlisted", "closed", ["conveyor"]);

    const service = new ConveyorService(config, store, {} as never);
    const model = dashboardViews(service).dashboard("csrf");
    const staged = model.stages.flatMap((column) => column.issues);
    expect(staged.find((card) => card.id === "in-build")).toMatchObject({ stageBadge: { name: "Build", icon: "🛠️" } });
    expect(staged.find((card) => card.id === "in-review")).toMatchObject({ stageBadge: { name: "Review", icon: null } });
    expect(model.backlog.find((card) => card.id === "backlog")).toMatchObject({ stageBadge: { name: "Backlog", icon: null } });
    expect(model.done.issues.find((card) => card.id === "done")).toMatchObject({ stageBadge: { name: "Done", icon: null } });
    expect(dashboardViews(service).issueDetails("csrf", "in-build")).toMatchObject({ stageBadge: { name: "Build", icon: "🛠️" } });
    expect(dashboardViews(service).issueDetails("csrf", "backlog")).toMatchObject({ stageBadge: { name: "Backlog", icon: null } });
    expect(dashboardViews(service).issueDetails("csrf", "done")).toMatchObject({ stageBadge: { name: "Done", icon: null } });
    expect(dashboardViews(service).issueDetails("csrf", "unlisted")).toBeNull();
    store.close();
  });

  test("marks Conveyor-paused refinement items without a stage label as resumable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-resume-paused-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = dashboardResumeConfig(root);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    store.upsertIssue({
      id: "paused-refinement", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.com/issues/1",
      title: "Paused refinement", body: "", sourceState: "open", labels: ["conveyor", "conveyor:paused"], sourceUpdatedAt: "2026-10-21T00:00:00Z",
    });
    store.setIssueProjection("paused-refinement", { stage: null, state: "paused", warning: null });

    const service = new ConveyorService(config, store, {} as never);
    const detail = dashboardViews(service).issueDetails("csrf", "paused-refinement");
    const dashboard = dashboardViews(service).dashboard("csrf");
    const card = [...dashboard.backlog, ...dashboard.attention.issues].find((issue) => issue.id === "paused-refinement");
    expect(detail).toMatchObject({ stage: null, state: "paused", resumable: true });
    expect(card).toMatchObject({ stage: null, state: "paused", resumable: true });
    store.upsertIssue({
      id: "enrolled-paused", repositoryId: "repo", sourceNumber: 2, sourceUrl: "https://example.com/issues/2",
      title: "Enrolled paused", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-21T00:00:00Z",
    });
    store.setIssueProjection("enrolled-paused", { stage: null, state: "paused", warning: null });
    expect(dashboardViews(service).issueDetails("csrf", "enrolled-paused")).toMatchObject({ resumable: false });
    store.close();
  });

  test("marks paused refinement items with retained stage labels as resumable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-resume-staged-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = dashboardResumeConfig(root);
    const sourceIssue = {
      id: "github:owner/my-app#1",
      number: 1,
      url: "https://example.com/issues/1",
      title: "Paused refinement",
      body: "",
      state: "open" as const,
      stateReason: null,
      labels: ["conveyor", "conveyor:refinement", "conveyor:blocked"],
      updatedAt: "2026-10-21T00:00:00Z",
    };
    const source = {
      async getIssue() { return sourceIssue; },
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) { sourceIssue.labels = [...labels]; },
      async listSubIssues() { return []; },
      async listDependencies() { return []; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
    };
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    store.upsertIssue({
      id: "paused-refinement",
      repositoryId: "repo",
      sourceNumber: 1,
      sourceUrl: sourceIssue.url,
      title: sourceIssue.title,
      body: sourceIssue.body,
      sourceState: "open",
      labels: sourceIssue.labels,
      sourceUpdatedAt: sourceIssue.updatedAt,
    });
    store.setIssueProjection("paused-refinement", { stage: "refinement", state: "blocked", warning: null });

    const service = new ConveyorService(config, store, source as never);
    service.drain("tests");
    await service.pauseIssue("paused-refinement", "operator");

    expect(sourceIssue.labels).toEqual(["conveyor", "conveyor:refinement", "conveyor:blocked", "conveyor:paused"]);
    expect(store.getIssue("paused-refinement")).toMatchObject({
      projectedStage: "refinement",
      projectedState: "paused",
    });
    expect(dashboardViews(service).issueDetails("csrf", "paused-refinement")).toMatchObject({
      stage: "refinement",
      state: "paused",
      resumable: true,
    });
    await service.close();
  });

  test("resumes a paused refinement item through the dashboard endpoint", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-resume-endpoint-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = dashboardResumeConfig(root);
    const sourceIssue = {
      id: "github:owner/my-app#1", number: 1, url: "https://example.com/issues/1", title: "Paused refinement", body: "",
      state: "open" as const, stateReason: null, labels: ["conveyor", "conveyor:paused"] as string[], updatedAt: "2026-10-21T00:00:00Z",
    };
    const source = {
      async getIssue() { return sourceIssue; },
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) { sourceIssue.labels = [...labels]; },
      async listSubIssues() { return []; },
      async listDependencies() { return []; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
    };
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    store.upsertIssue({
      id: "paused-refinement", repositoryId: "repo", sourceNumber: 1, sourceUrl: sourceIssue.url,
      title: sourceIssue.title, body: "", sourceState: "open", labels: sourceIssue.labels, sourceUpdatedAt: sourceIssue.updatedAt,
    });
    store.setIssueProjection("paused-refinement", { stage: null, state: "paused", warning: null });

    const service = new ConveyorService(config, store, source as never);
    service.drain("tests");
    const auth = createWebAuth({
      username: "operator",
      passwordHash: hashPassword("correct horse", { salt: "0123456789abcdef" }),
      sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes",
      secureCookies: false,
    });
    const session = auth.createSession();
    if (!session) throw new Error("expected configured web authentication");
    const handler = createWebHandler(webDependenciesOf(service, auth, "operator"));

    const response = await handler(new Request("https://example.com/api/issues/paused-refinement/resume", {
      method: "POST",
      headers: { cookie: session.cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: session.csrfToken }),
    }));

    expect(response.status).toBe(202);
    expect(sourceIssue.labels).toContain("conveyor");
    expect(sourceIssue.labels).not.toContain("conveyor:paused");
    await service.close();
  });

  test("a parent's children carry their station and signal, and each child its parent's progress", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-families-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const stage = (id: string) => ({ id, run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] });
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done", blocked: "conveyor:blocked" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [stage("refinement"), { ...stage("implementation"), description: "Writes the change.", icon: "🛠️" }, stage("review")] } },
      repositories: {
        repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] },
        other: { source: "github", address: "owner/other", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] },
      },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    store.upsertRepository({ id: "other", configName: "other", source: "github", address: "owner/other", folder: root, configHash: config.hash });
    for (const item of [
      { id: "parent", number: 1, stage: "implementation", state: "active", sourceState: "open" as const },
      { id: "working", number: 2, stage: "implementation", state: "active", sourceState: "open" as const },
      { id: "stopped", number: 3, stage: "review", state: "blocked", sourceState: "open" as const },
      { id: "finished", number: 4, stage: "review", state: "done", sourceState: "closed" as const },
      { id: "unrelated", number: 5, stage: "implementation", state: "active", sourceState: "open" as const },
      { id: "mislabelled", number: 6, stage: "implementation", state: "inconsistent", sourceState: "open" as const },
      { id: "unrelated-history", number: 7, stage: "review", state: "done", sourceState: "closed" as const },
      { id: "completed-dependent", number: 8, stage: "review", state: "done", sourceState: "closed" as const },
      { id: "queued", number: 9, stage: "unstaged", state: "active", sourceState: "open" as const },
      { id: "other", repository: "other", number: 1, stage: "implementation", state: "active", sourceState: "open" as const },
    ]) {
      const repository = item.repository ?? "repo";
      store.upsertIssue({ id: item.id, repositoryId: repository, sourceNumber: item.number, sourceUrl: `https://github.com/owner/${repository}/issues/${item.number}`, title: item.id, body: "", sourceState: item.sourceState, sourceStateReason: item.sourceState === "closed" ? "completed" : null, labels: ["conveyor", `conveyor:${item.stage}`], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
      store.setQueueRank(item.id, item.number);
      store.setIssueProjection(item.id, { stage: item.stage, state: item.state, warning: null });
      store.setStageState({ issueId: item.id, stageId: item.stage, status: "ready", feedbackCycle: 0, configHash: config.hash });
    }
    ["queued", "working", "stopped", "finished"].forEach((child, index) => store.replaceRelationships(child, { parentId: "parent", siblingOrder: index + 1 }, []));
    // "unrelated" waits on a stopped item and on a finished one.
    store.replaceRelationships("unrelated", null, ["stopped", "finished", "mislabelled"]);
    // A completed dependent is context for its still-current prerequisite.
    store.replaceRelationships("completed-dependent", null, ["working"]);

    const model = dashboardViews(new ConveyorService(config, store, {} as never)).dashboard("csrf");
    const cards = [...model.stages.flatMap((column) => column.issues), ...model.done.issues];
    const card = (id: string) => cards.find((candidate) => candidate.id === id)!;
    // Backlog, the three stages, then Done: five stations.
    expect(card("parent").children.map(({ id, satisfied, station, signal }) => ({ id, satisfied, station, signal }))).toEqual([
      { id: "queued", satisfied: false, station: { index: 0, count: 5, name: "Backlog" }, signal: expect.anything() },
      { id: "working", satisfied: false, station: { index: 2, count: 5, name: "Implementation" }, signal: "wait" },
      { id: "stopped", satisfied: false, station: { index: 3, count: 5, name: "Review" }, signal: "stop" },
      { id: "finished", satisfied: true, station: { index: 4, count: 5, name: "Done" }, signal: undefined },
    ]);
    // The details dialog's view model gives every child the same station.
    expect(dashboardViews(new ConveyorService(config, store, {} as never)).issueDetails("csrf", "parent")!.children.map(({ id, station }) => ({ id, station }))).toEqual([
      { id: "queued", station: { index: 0, count: 5, name: "Backlog" } },
      { id: "working", station: { index: 2, count: 5, name: "Implementation" } },
      { id: "stopped", station: { index: 3, count: 5, name: "Review" } },
      { id: "finished", station: { index: 4, count: 5, name: "Done" } },
    ]);
    expect(card("working").parentProgress).toEqual({ done: 1, total: 4 });
    expect(card("stopped").parent).toMatchObject({ id: "parent", number: 1 });
    expect(card("parent").parentProgress).toBeNull();
    // A stage's configured description reaches its column, for the information dialog.
    expect(model.stages.map((column) => [column.id, column.description])).toEqual([["stage:refinement", null], ["stage:implementation", "Writes the change."], ["stage:review", null]]);
    expect(model.stages.map((column) => column.icon)).toEqual([null, "🛠️", null]);
    expect(card("unrelated").parentProgress).toBeNull();
    // A dependency that is not finished says whether it is moving, and its state in words.
    expect(card("unrelated").dependencies.map(({ id, satisfied, signal, state }) => ({ id, satisfied, signal, state })).sort((a, b) => a.id.localeCompare(b.id))).toEqual([
      { id: "finished", satisfied: true, signal: undefined, state: undefined },
      // Inconsistent labels hold an item until someone repairs them: stopped, like a blocked one.
      { id: "mislabelled", satisfied: false, signal: "stop", state: "Inconsistent" },
      { id: "stopped", satisfied: false, signal: "stop", state: "Blocked" },
    ]);
    expect(model.graph.nodes.map((node) => node.id).sort()).toEqual([
      "completed-dependent", "finished", "mislabelled", "other", "parent", "queued", "stopped", "unrelated", "working",
    ]);
    expect(model.graph.nodes.find((node) => node.id === "other")).toMatchObject({ repository: "other", context: false });
    expect(model.graph.relationships.some((relationship) => relationship.from === "other" || relationship.to === "other")).toBe(false);
    expect(model.graph.nodes.find((node) => node.id === "finished")).toMatchObject({ context: true, state: "Done" });
    expect(model.graph.nodes.find((node) => node.id === "completed-dependent")).toMatchObject({ context: true, state: "Done" });
    expect(model.graph.nodes.find((node) => node.id === "stopped")).toMatchObject({ signal: "stop", context: false });
    expect(model.graph.nodes.some((node) => node.id === "unrelated-history")).toBe(false);
    expect(model.graph.relationships).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "parent-child", from: "parent", to: "working" }),
      expect.objectContaining({ kind: "dependency", from: "stopped", to: "unrelated", status: "stopped" }),
      expect.objectContaining({ kind: "dependency", from: "finished", to: "unrelated", status: "satisfied" }),
      expect.objectContaining({ kind: "dependency", from: "working", to: "completed-dependent", status: "outstanding" }),
    ]));
    const filtered = dashboardViews(new ConveyorService(config, store, {} as never)).dashboard("csrf", {
      view: "graph", column: null, page: 1, doneLimit: 20, runId: null, issueId: null,
      repositoryIds: ["repo"], graphStage: "review",
    });
    // The selected Review item retains its parent and directly dependent item as context, but
    // unrelated current work and context that is not directly linked to it do not leak through.
    expect(filtered.graph.nodes.map((node) => node.id).sort()).toEqual(["parent", "stopped", "unrelated"]);
    expect(filtered.graph.nodes.find((node) => node.id === "parent")).toMatchObject({ context: true });
    expect(filtered.graph.nodes.find((node) => node.id === "unrelated")).toMatchObject({ context: true });
    expect(filtered.graph.relationships).toEqual(expect.arrayContaining([
      { kind: "parent-child", from: "parent", to: "stopped", status: null },
      { kind: "dependency", from: "stopped", to: "unrelated", status: "stopped" },
    ]));
    expect(filtered.graphFilters).toEqual({
      repositories: ["repo"], stage: "review",
      stages: [{ id: "refinement", name: "Refinement" }, { id: "implementation", name: "Implementation" }, { id: "review", name: "Review" }],
    });
    store.replaceRelationships("unrelated", null, ["finished"]);
    const refreshed = dashboardViews(new ConveyorService(config, store, {} as never)).dashboard("csrf");
    expect(refreshed.graph.relationships).not.toContainEqual(expect.objectContaining({ kind: "dependency", from: "stopped", to: "unrelated" }));
    expect(refreshed.graph.relationships).toContainEqual(expect.objectContaining({ kind: "dependency", from: "finished", to: "unrelated", status: "satisfied" }));
    // The parent's own dependency holds its children back as a status line, not as a dependency of theirs.
    store.replaceRelationships("parent", null, ["mislabelled"]);
    const views = dashboardViews(new ConveyorService(config, store, {} as never));
    const held = [...views.dashboard("csrf").stages.flatMap((column) => column.issues), ...views.dashboard("csrf").done.issues].find((candidate) => candidate.id === "working")!;
    const details = views.issueDetails("csrf", "working")!;
    for (const card of [held, details]) {
      expect(card.dependencies).toEqual([]);
      expect(card.waiting).toMatchObject({ kind: "waiting", reason: "Waiting: parent #1 is blocked by #6" });
      expect("inheritedDependencies" in card).toBe(false);
    }
    store.close();
  });

  test("a user conversation message clears a recoverable stop and queues the current stage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-resume-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1 },
      web: { listen: "127.0.0.1:4300" },
      sources: { github: { type: "github" } },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: {
          done: "conveyor:done",
          blocked: "conveyor:blocked",
          rejected: "conveyor:reject",
          "needs-input": "conveyor:needs-input",
        },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          successStatuses: ["done"],
          failureStatuses: ["blocked"],
          stages: [{
            id: "implementation",
            run: { type: "agent", agent: "implementer" },
            concurrency: 1,
            failurePolicies: {},
            afterSuccess: [],
          }],
        },
      },
      repositories: {
        repo: {
          source: "github",
          address: "owner/repo",
          folder: root,
          baseBranch: "main",
          pipeline: "default",
          concurrency: 1,
          systemLabels: [],
        },
      },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const sourceIssues = [
      {
        id: "issue",
        number: 1,
        url: "https://github.com/owner/repo/issues/1",
        title: "Feature",
        body: "",
        state: "open",
        stateReason: null,
        labels: ["conveyor", "conveyor:implementation", "conveyor:blocked", "conveyor:order:3"],
        updatedAt: "2026-09-29T00:00:00Z",
      },
      {
        id: "blocker",
        number: 2,
        url: "https://github.com/owner/repo/issues/2",
        title: "Dependency",
        body: "",
        state: "open",
        stateReason: null,
        labels: [],
        updatedAt: "2026-09-29T00:00:00Z",
      },
    ];
    for (const sourceIssue of sourceIssues) {
      store.upsertIssue({
        id: sourceIssue.id,
        repositoryId: "repo",
        sourceNumber: sourceIssue.number,
        sourceUrl: sourceIssue.url,
        title: sourceIssue.title,
        body: sourceIssue.body,
        sourceState: sourceIssue.state,
        sourceStateReason: sourceIssue.stateReason,
        labels: sourceIssue.labels,
        sourceUpdatedAt: sourceIssue.updatedAt,
      });
    }
    store.setQueueRank("issue", 10);
    store.setIssueProjection("issue", { stage: "implementation", state: "blocked", warning: null });
    store.setStageState({ issueId: "issue", stageId: "implementation", status: "blocked", feedbackCycle: 2, configHash: config.hash });
    store.beginStageTransition({
      id: "blocked-transition",
      issueId: "issue",
      fromStage: "implementation",
      toStage: "implementation",
      kind: "stopped",
      sourceMutationId: null,
      detail: {
        reason: "The deployment API rejected the configured token with HTTP 401. A repository owner must replace the expired token before implementation can continue.",
        requiredFixes: ["Replace the expired deployment API token."],
        resultStatus: "blocked",
      },
    });
    store.completeStageTransition("blocked-transition");
    store.setIssueProjection("blocker", { stage: null, state: "unlisted", warning: null });
    store.replaceRelationships("issue", null, ["blocker"]);
    const replaced: string[][] = [];
    const github = {
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) {
        replaced.push([...labels]);
        sourceIssues[0]!.labels = [...labels];
      },
      async listIssues() { return sourceIssues; },
      async getIssue(_address: string, number: number) { return sourceIssues.find((candidate) => candidate.number === number)!; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
      async listSubIssues() { return []; },
      async listDependencies(_address: string, number: number) {
        return number === 1 ? [sourceIssues[1]!] : [];
      },
      async upsertStatusComment() { return 1; },
    };
    const service = new ConveyorService(config, store, github as never);
    store.seedDashboardSuperuser("operator", "persisted-hash");

    expect(dashboardViews(service).dashboard("csrf").stages[0]?.issues[0]).toMatchObject({
      state: "blocked",
      reason: "The deployment API rejected the configured token with HTTP 401. A repository owner must replace the expired token before implementation can continue.",
    });
    expect(dashboardViews(service).issueJourney("issue")?.now).toMatchObject({
      state: "stopped",
      reason: "The deployment API rejected the configured token with HTTP 401. A repository owner must replace the expired token before implementation can continue.",
    });

    await expect(service.postIssueMessage("issue", "The API access blocker is resolved; please continue.", "operator")).resolves.toMatchObject({
      status: "queued",
      stageId: "implementation",
    });

    expect(replaced).toEqual([["conveyor", "conveyor:implementation", "conveyor:order:3"]]);
    expect(store.getIssue("issue")).toMatchObject({ projectedState: "active", projectedStage: "implementation" });
    expect(store.getStageState("issue")).toMatchObject({ stageId: "implementation", status: "ready", feedbackCycle: 0 });
    expect(store.listConversationMessages("issue").map((message) => ({ actor: message.actorName, message: message.message }))).toEqual([
      { actor: "operator", message: "The API access blocker is resolved; please continue." },
      { actor: "Conveyor", message: expect.stringContaining("Queued implementation") },
    ]);
    expect(dashboardViews(service).issueConversation("issue")?.messages[0]).toMatchObject({ actorName: "operator", actorAvatar: "🐼" });
    expect(dashboardViews(service).dashboard("csrf").activeWork.runnerCount).toBe(0);
    store.close();
  });

  test("a conversation message answers an open structured question before resuming", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-answer-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: {
        artifacts: path.join(root, "artifacts"),
        workspaces: path.join(root, "workspaces"),
        runners: 1,
        retries: {
          infrastructureAttempts: 5,
          usageLimitAttempts: "unlimited",
          minBackoff: 30_000,
          maxBackoff: 1_800_000,
        },
      },
      web: { listen: "127.0.0.1:4300" },
      sources: { github: { type: "github" } },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", "needs-input": "conveyor:needs-input" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          successStatuses: ["done"],
          failureStatuses: ["needs-input"],
          stages: [{ id: "refinement", run: { type: "agent", agent: "refiner" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }],
        },
      },
      repositories: {
        repo: { source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [] },
      },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const sourceIssue = {
      id: "issue",
      number: 1,
      url: "https://github.com/owner/repo/issues/1",
      title: "Feature",
      body: "",
      state: "open",
      stateReason: null,
      labels: ["conveyor", "conveyor:refinement", "conveyor:needs-input"],
      updatedAt: "2026-09-29T00:00:00Z",
    };
    store.upsertIssue({ id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: sourceIssue.url, title: sourceIssue.title, body: "", sourceState: "open", labels: sourceIssue.labels, sourceUpdatedAt: sourceIssue.updatedAt });
    store.setIssueProjection("issue", { stage: "refinement", state: "needs-input", warning: null });
    store.setStageState({ issueId: "issue", stageId: "refinement", status: "needs-input", feedbackCycle: 0, configHash: config.hash });
    const question = store.openQuestion({ issueId: "issue", runId: null, prompt: "Which layout?", reason: "A choice is required", options: [], allowFreeText: true });
    const comments: string[] = [];
    const github = {
      async addComment(_address: string, _number: number, markdown: string) { comments.push(markdown); return 1; },
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) { sourceIssue.labels = [...labels]; },
      async listIssues() { return [sourceIssue]; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "write" as const; },
      async listSubIssues() { return []; },
      async listDependencies() { return []; },
      async upsertStatusComment() { return 1; },
    };
    const service = new ConveyorService(config, store, github as never);

    await service.postIssueMessage("issue", "Use the compact layout.", "operator");

    expect(store.getQuestion(question.id)).toMatchObject({
      status: "answered",
      answer: { answer: "Use the compact layout." },
      answerSource: "operator",
    });
    expect(comments[0]).toContain("Use the compact layout.");
    expect(store.listConversationMessages("issue")[0]).toMatchObject({
      actorType: "user",
      actorName: "operator",
      questionId: question.id,
      message: "**Question:** Which layout?\n\n**Accepted answer:** Use the compact layout.",
    });
    await service.close();
  });

  test("turns explicit MCP progress into shared conversation and exposes live handoff context", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-conversation-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces") },
      web: { listen: "127.0.0.1:4300" },
      repositories: {},
      pipelines: {},
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo",
      configName: "repo",
      source: "github",
      address: "owner/repo",
      folder: root,
      configHash: config.hash,
    });
    store.upsertIssue({
      id: "issue",
      repositoryId: "repo",
      sourceNumber: 1,
      sourceUrl: "https://github.com/owner/repo/issues/1",
      title: "Feature",
      body: "",
      sourceState: "open",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.upsertIssue({
      id: "child",
      repositoryId: "repo",
      sourceNumber: 2,
      sourceUrl: "https://github.com/owner/repo/issues/2",
      title: "Child feature",
      body: "",
      sourceState: "open",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.replaceRelationships("child", { parentId: "issue", siblingOrder: 1 }, []);
    store.createRun({
      id: "run-1",
      issueId: "issue",
      stageId: "implementation",
      attempt: 1,
      kind: "producer",
      status: "running",
      configHash: config.hash,
      startedAt: "2026-09-29T00:00:00Z",
    });
    const issue = store.getIssue("issue")!;
    const context: RuntimeIssueContext = {
      issue,
      repository: { id: "repo", address: "owner/repo", folder: root, baseBranch: "main" },
      workspace: { path: root, branch: "conveyor/1" },
      sourceGuidance: "Never close issues.",
    };
    const service = new ConveyorService(config, store, {} as never);
    const factory = (service as unknown as { mcpFactory(): ScopedMcpFactory }).mcpFactory();
    const lease = await factory.create({
      runId: "run-1",
      stageId: "implementation",
      context,
      allowedTools: ["conversation.get", "run.report_progress"],
      actor: { id: "implementer", name: "Implementer", title: "Senior Developer" },
    });
    const control = JSON.parse(await readFile(path.join(root, "artifacts/run-1/mcp-context.json"), "utf8")) as {
      control: { token: string };
    };
    await expect(
      service.postIssueMessage("issue", "Keep this backward compatible.", "operator"),
    ).resolves.toEqual({ status: "delivered", stageId: "implementation" });
    await service.handleMcp({
      tool: "run.report_progress",
      input: { message: "Compatibility is preserved; focused tests pass." },
    }, control.control.token);
    expect(await service.handleMcp({ tool: "conversation.get", input: {} }, control.control.token)).toMatchObject({
      messages: [
        { actorType: "user", message: "Keep this backward compatible." },
        { actorName: "Implementer", actorTitle: "Senior Developer", message: "Compatibility is preserved; focused tests pass." },
      ],
    });
    expect(store.listRunEvents("run-1")).toMatchObject([
      { type: "report_progress", payload: { message: "Compatibility is preserved; focused tests pass." } },
    ]);
    await lease.close();
    store.close();
  });

  test("atomically creates child issues with managed criteria and configured system labels", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-child-contract-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces") },
      web: { listen: "127.0.0.1:4300" },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: [
            { id: "refinement" },
            { id: "implementation" },
          ],
        },
      },
      repositories: {
        repo: {
          source: "github",
          address: "owner/repo",
          folder: root,
          baseBranch: "main",
          pipeline: "default",
          systemLabels: ["ci", "mobile", "web"],
        },
      },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo",
      configName: "repo",
      source: "github",
      address: "owner/repo",
      folder: root,
      configHash: config.hash,
    });
    store.upsertIssue({
      id: "parent",
      repositoryId: "repo",
      sourceNumber: 1,
      sourceUrl: "https://github.com/owner/repo/issues/1",
      title: "Parent",
      body: "Parent body",
      sourceState: "open",
      labels: ["conveyor", "conveyor:refinement"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.createRun({
      id: "run-child",
      issueId: "parent",
      stageId: "refinement",
      attempt: 1,
      kind: "producer",
      status: "running",
      configHash: config.hash,
      startedAt: "2026-09-29T00:00:00Z",
    });
    let createInput: {
      address: string;
      parentNumber: number;
      title: string;
      body: string;
      labels: readonly string[];
    } | null = null;
    const github = {
      async getIssue(_address: string, issueNumber: number) {
        return {
          id: "parent",
          number: issueNumber,
          url: "https://github.com/owner/repo/issues/1",
          title: "Parent",
          body: "Parent body",
          state: "open" as const,
          stateReason: null,
          labels: ["conveyor", "conveyor:refinement"],
          updatedAt: "2026-09-29T00:00:00Z",
        };
      },
      async createChildIssue(input: NonNullable<typeof createInput>) {
        createInput = input;
        return {
          id: "child",
          number: 2,
          url: "https://github.com/owner/repo/issues/2",
          title: input.title,
          body: input.body,
          state: "open" as const,
          stateReason: null,
          labels: [...input.labels],
          updatedAt: "2026-09-29T00:01:00Z",
        };
      },
    };
    const service = new ConveyorService(config, store, github as never);
    const factory = (service as unknown as { mcpFactory(): ScopedMcpFactory }).mcpFactory();
    const lease = await factory.create({
      runId: "run-child",
      stageId: "refinement",
      context: {
        issue: store.getIssue("parent")!,
        repository: { id: "repo", address: "owner/repo", folder: root, baseBranch: "main" },
        workspace: { path: root, branch: "conveyor/1" },
        sourceGuidance: "Create complete child contracts.",
      },
      allowedTools: ["source.create_child"],
      actor: { id: "refiner", name: "Refiner", title: "Product Owner" },
    });
    const control = JSON.parse(await readFile(path.join(root, "artifacts/run-child/mcp-context.json"), "utf8")) as {
      control: { token: string };
    };

    const child = await service.handleMcp({
      tool: "source.create_child",
      input: {
        title: "CI child",
        body: "Human-owned child context.",
        acceptanceCriteria: [
          { id: "AC-1", text: "Runs in GitHub Actions." },
          { id: "AC-2", text: "Uploads diagnostics.", completed: true },
        ],
        systemLabels: ["ci", "mobile", "not-configured"],
      },
    }, control.control.token) as { body: string; labels: string[] };

    expect(createInput).not.toBeNull();
    expect(createInput!.labels).toEqual([
      "conveyor",
      "conveyor:implementation",
      "ci",
      "mobile",
    ]);
    expect(parseManagedSections(createInput!.body).sections["acceptance-criteria"]).toBe(
      "## Acceptance Criteria\n\n- [ ] Runs in GitHub Actions. <!-- conveyor:criterion:AC-1 -->\n" +
      "- [x] Uploads diagnostics. <!-- conveyor:criterion:AC-2 -->",
    );
    expect(child.body).toBe(createInput!.body);
    expect(child.labels).toEqual([...createInput!.labels]);

    await lease.close();
    store.close();
  });

  test("moves a roll-up parent to the leftmost unfinished child stage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-relationships-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 3 },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: [
            { id: "refinement" },
            { id: "implementation" },
            { id: "review" },
          ],
        },
      },
      repositories: {
        repo: { source: "github", address: "owner/my-app", folder: root, pipeline: "default" },
      },
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo",
      configName: "repo",
      source: "github",
      address: "owner/repo",
      folder: root,
      configHash: config.hash,
    });
    for (const issue of [
      { id: "parent", number: 1, stage: "refinement", state: "active", labels: ["conveyor", "conveyor:refinement", "conveyor:no-split", "conveyor:order:4"] },
      { id: "child", number: 2, stage: "implementation", state: "blocked", labels: ["conveyor", "conveyor:implementation", "conveyor:blocked"] },
      { id: "later-child", number: 3, stage: "review", state: "active", labels: ["conveyor", "conveyor:review"] },
      { id: "done-child", number: 4, stage: "refinement", state: "done", labels: ["conveyor", "conveyor:refinement", "conveyor:done"] },
    ]) {
      store.upsertIssue({
        id: issue.id,
        repositoryId: "repo",
        sourceNumber: issue.number,
        sourceUrl: `https://github.com/owner/repo/issues/${issue.number}`,
        title: issue.id,
        body: "",
        sourceState: "open",
        labels: issue.labels,
        sourceUpdatedAt: "2026-09-29T00:00:00Z",
      });
      store.setIssueProjection(issue.id, {
        stage: issue.stage,
        state: issue.state,
        warning: null,
      });
    }
    store.beginStageTransition({
      id: "parent-refinement-passed",
      issueId: "parent",
      fromStage: "refinement",
      toStage: "implementation",
      kind: "advance",
      sourceMutationId: null,
      detail: { reason: "Refinement complete", requiredFixes: [], resultStatus: "done", actor: null },
    });
    store.completeStageTransition("parent-refinement-passed");
    const sourceIssue = (
      id: string,
      number: number,
      labels: string[],
    ) => ({
      id,
      number,
      url: `https://github.com/new-owner/repo/issues/${number}`,
      title: id,
      body: "",
      state: "open" as const,
      stateReason: null,
      labels,
      updatedAt: "2026-09-29T00:00:00Z",
    });
    const replaced: Array<{ number: number; labels: readonly string[] }> = [];
    const source = {
      async listSubIssues(_address: string, number: number) {
        return number === 1
          ? [
              sourceIssue("github:new-owner/repo#2", 2, ["conveyor", "conveyor:implementation", "conveyor:blocked"]),
              sourceIssue("github:new-owner/repo#3", 3, ["conveyor", "conveyor:review"]),
              sourceIssue("github:new-owner/repo#4", 4, ["conveyor", "conveyor:refinement", "conveyor:done"]),
            ]
          : [];
      },
      async listDependencies(_address: string, number: number) {
        return number === 1
          ? [sourceIssue("github:new-owner/repo#2", 2, ["conveyor", "conveyor:implementation", "conveyor:blocked"])]
          : [];
      },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) {
        replaced.push({ number, labels });
      },
    };
    const records: LogRecord[] = [];
    log.configure({ sinks: [{ write(record) { records.push(record); } }] });
    const service = new ConveyorService(config, store, source as never);

    await (service as unknown as {
      reconcileRelationships(repositoryId: string, address: string): Promise<void>;
    }).reconcileRelationships("repo", "new-owner/repo");

    expect(store.listChildren("parent")).toEqual([
      { issueId: "child", siblingOrder: 1 },
      { issueId: "later-child", siblingOrder: 2 },
      { issueId: "done-child", siblingOrder: 3 },
    ]);
    expect(store.getIssue("child")?.parentId).toBe("parent");
    expect(store.listDependencies("parent")).toEqual(["child"]);
    expect(replaced).toEqual([{
      number: 1,
      labels: ["conveyor", "conveyor:implementation", "conveyor:no-split", "conveyor:order:4"],
    }]);
    expect(store.getStageState("parent")).toMatchObject({
      stageId: "implementation",
      status: "awaiting-source",
    });
    expect(store.listStageTransitions("parent").find((transition) => transition.kind === "rollup")).toMatchObject({
      fromStage: "refinement",
      toStage: "implementation",
      kind: "rollup",
      status: "completed",
    });
    expect(records).toContainEqual(expect.objectContaining({
      message: "Roll-up stage transition completed",
      item: "repo:1",
      sourceStage: "refinement",
      targetStage: "implementation",
      reason: "Following the earliest unfinished child stage: implementation",
    }));
    store.close();
  });

  test("keeps merge-closed descendants in roll-ups through post-merge work", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-rollup-completion-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", "needs-intervention": "conveyor:needs-intervention" },
        metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: ["implementation", "review", "deploy"].map((id) => ({
            id,
            run: { type: "agent", agent: "worker" },
          })),
        },
      },
      repositories: {
        repo: { source: "github", address: "owner/my-app", folder: root, pipeline: "default" },
      },
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    store.upsertIssue({
      id: "merged-child",
      repositoryId: "repo",
      sourceNumber: 3,
      sourceUrl: "https://example.com/3",
      title: "Merged child",
      body: "",
      sourceState: "closed",
      sourceStateReason: null,
      labels: ["conveyor", "conveyor:deploy", "conveyor:needs-intervention"],
      sourceUpdatedAt: "2026-10-01T00:00:00Z",
    });
    store.setIssueProjection("merged-child", { stage: "deploy", state: "needs-intervention", warning: null });
    store.activateEnrollment("merged-child");
    store.upsertPullRequest({
      issueId: "merged-child",
      id: "pr-3",
      number: 30,
      url: "https://example.com/pull/30",
      state: "closed",
      mergedAt: "2026-10-01T00:00:00Z",
    });
    const sourceIssues = [
      { id: "parent", number: 1, title: "Parent", state: "open" as const, labels: ["conveyor", "conveyor:review", "conveyor:done", "conveyor:closable"] },
      { id: "intermediate", number: 2, title: "Intermediate", state: "closed" as const, labels: ["conveyor", "conveyor:review", "conveyor:done"] },
      { id: "merged-child", number: 3, title: "Merged child", state: "closed" as const, labels: ["conveyor", "conveyor:deploy", "conveyor:needs-intervention"] },
      { id: "manual-child", number: 4, title: "Manual child", state: "closed" as const, labels: ["conveyor", "conveyor:review"] },
      { id: "dependent", number: 5, title: "Dependent", state: "open" as const, labels: ["conveyor", "conveyor:implementation"] },
    ].map((issue) => ({
      ...issue,
      url: `https://example.com/${issue.number}`,
      body: "",
      stateReason: null,
      updatedAt: "2026-10-01T00:00:00Z",
    }));
    const replacements: Array<{ number: number; labels: readonly string[] }> = [];
    const source = {
      async listIssues() { return sourceIssues; },
      async getIssueProvenance() {
        return { enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" } };
      },
      async collaboratorPermission() { return "admin" as const; },
      async repositoryVisibility() { return "private" as const; },
      async listSubIssues(_address: string, number: number) {
        if (number === 1) return sourceIssues.filter((issue) => [2, 4].includes(issue.number));
        if (number === 2) return sourceIssues.filter((issue) => issue.number === 3);
        return [];
      },
      async listDependencies(_address: string, number: number) {
        return number === 5 ? sourceIssues.filter((issue) => issue.number === 3) : [];
      },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) {
        replacements.push({ number, labels });
        const issue = sourceIssues.find((candidate) => candidate.number === number);
        if (issue) issue.labels = [...labels];
      },
    };
    const service = new ConveyorService(config, store, source as never);

    await service.reconcileAll();

    expect(replacements).toEqual([{ number: 1, labels: ["conveyor", "conveyor:deploy"] }]);
    expect(store.getStageState("parent")).toMatchObject({ stageId: "deploy", status: "awaiting-source" });

    await service.reconcileAll();

    expect(replacements).toHaveLength(1);
    expect(store.getIssue("parent")).toMatchObject({
      projectedStage: "deploy",
      labels: ["conveyor", "conveyor:deploy"],
    });
    expect(store.listStageTransitions("parent").filter((transition) => transition.kind === "rollup")).toHaveLength(1);

    const board = dashboardViews(service).dashboard("csrf");
    const deploy = board.stages.find((column) => column.id === "stage:deploy")!;
    expect(deploy.issues.find((card) => card.id === "parent")).toMatchObject({
      state: "active",
      closable: false,
      children: expect.arrayContaining([
        expect.objectContaining({ id: "intermediate", satisfied: false }),
        expect.objectContaining({ id: "manual-child", satisfied: true }),
      ]),
    });
    expect(deploy.issues.find((card) => card.id === "merged-child")).toMatchObject({
      state: "needs-intervention",
      parent: expect.objectContaining({ id: "intermediate", satisfied: false }),
    });
    expect(board.done.issues.some((card) => card.id === "parent")).toBe(false);

    const intermediateDetails = dashboardViews(service).issueDetails("csrf", "intermediate")!;
    expect(intermediateDetails.children).toContainEqual(expect.objectContaining({
      id: "merged-child",
      satisfied: false,
      signal: "stop",
      station: expect.objectContaining({ name: "Deploy" }),
    }));
    const dependentDetails = dashboardViews(service).issueDetails("csrf", "dependent")!;
    expect(dependentDetails.dependencies).toContainEqual(expect.objectContaining({
      id: "merged-child",
      satisfied: true,
    }));
    store.close();
  });

  test("keeps ordinary roll-up and child scheduling available without refinement", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-no-refinement-rollup-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: { default: { stages: [{ id: "implementation" }, { id: "review" }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default" } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    for (const issue of [
      { id: "parent", number: 1, stage: "implementation", labels: ["conveyor", "conveyor:implementation"] },
      { id: "child", number: 2, stage: "review", labels: ["conveyor", "conveyor:review"] },
    ]) {
      store.upsertIssue({ id: issue.id, repositoryId: "repo", sourceNumber: issue.number, sourceUrl: `https://example.test/${issue.number}`, title: issue.id, body: "", sourceState: "open", labels: issue.labels, sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      store.setIssueProjection(issue.id, { stage: issue.stage, state: "active", warning: null });
      store.setQueueRank(issue.id, issue.number);
    }
    store.setStageState({ issueId: "child", stageId: "review", status: "ready", feedbackCycle: 0, configHash: config.hash });
    const writes: Array<{ number: number; labels: readonly string[] }> = [];
    const source = {
      async listSubIssues(_address: string, number: number) {
        return number === 1 ? [{ id: "github:owner/repo#2", number: 2, url: "https://example.test/2", title: "child", body: "", state: "open" as const, stateReason: null, labels: ["conveyor", "conveyor:review"], updatedAt: "2026-01-01T00:00:00Z" }] : [];
      },
      async listDependencies() { return []; },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) { writes.push({ number, labels }); },
    };
    const service = new ConveyorService(config, store, source as never);
    await (service as unknown as { reconcileRelationships(repositoryId: string, address: string): Promise<void> }).reconcileRelationships("repo", "owner/repo");

    expect(writes).toEqual([{ number: 1, labels: ["conveyor", "conveyor:review"] }]);
    expect(store.getStageState("parent")).toMatchObject({ stageId: "review", status: "awaiting-source" });
    expect((service as unknown as { schedulerCandidates(): Array<{ id: string; eligible: boolean }> }).schedulerCandidates())
      .toContainEqual(expect.objectContaining({ id: "child", eligible: true }));
    store.close();
  });

  test("keeps ordinary roll-up and child scheduling available after later-stage enrollment", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-later-enrollment-rollup-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: { default: { stages: [{ id: "refinement" }, { id: "implementation" }, { id: "review" }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default" } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    for (const issue of [
      { id: "parent", number: 1, stage: "implementation", labels: ["conveyor", "conveyor:implementation"] },
      { id: "child", number: 2, stage: "review", labels: ["conveyor", "conveyor:review"] },
    ]) {
      store.upsertIssue({ id: issue.id, repositoryId: "repo", sourceNumber: issue.number, sourceUrl: `https://example.test/${issue.number}`, title: issue.id, body: "", sourceState: "open", labels: issue.labels, sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      store.setIssueProjection(issue.id, { stage: issue.stage, state: "active", warning: null });
      store.setQueueRank(issue.id, issue.number);
    }
    store.setStageState({ issueId: "child", stageId: "review", status: "ready", feedbackCycle: 0, configHash: config.hash });
    const writes: Array<{ number: number; labels: readonly string[] }> = [];
    const source = {
      async listSubIssues(_address: string, number: number) {
        return number === 1 ? [{ id: "github:owner/repo#2", number: 2, url: "https://example.test/2", title: "child", body: "", state: "open" as const, stateReason: null, labels: ["conveyor", "conveyor:review"], updatedAt: "2026-01-01T00:00:00Z" }] : [];
      },
      async listDependencies() { return []; },
      async replaceConveyorLabels(_address: string, number: number, labels: readonly string[]) { writes.push({ number, labels }); },
    };
    const service = new ConveyorService(config, store, source as never);
    await (service as unknown as { reconcileRelationships(repositoryId: string, address: string): Promise<void> }).reconcileRelationships("repo", "owner/repo");

    expect(writes).toEqual([{ number: 1, labels: ["conveyor", "conveyor:review"] }]);
    expect(store.getStageState("parent")).toMatchObject({ stageId: "review", status: "awaiting-source" });
    expect((service as unknown as { schedulerCandidates(): Array<{ id: string; eligible: boolean }> }).schedulerCandidates())
      .toContainEqual(expect.objectContaining({ id: "child", eligible: true }));
    store.close();
  });

  test("keeps stopped parents parked after a partial split", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-stopped-rollup-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash", root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor", stageTemplate: "conveyor:{stage}",
        states: {
          blocked: "conveyor:blocked",
          error: "conveyor:error",
          "needs-input": "conveyor:needs-input",
          "needs-intervention": "conveyor:needs-intervention",
          rejected: "conveyor:rejected",
          done: "conveyor:done",
        },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: { default: { stages: [{ id: "design" }, { id: "build" }] } },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default" } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash });
    const sourceIssues = [
      { id: "blocked-parent", number: 1, labels: ["conveyor", "conveyor:design", "conveyor:blocked"], state: "blocked" },
      { id: "input-parent", number: 2, labels: ["conveyor", "conveyor:design", "conveyor:needs-input"], state: "needs-input" },
      { id: "child-one", number: 3, labels: ["conveyor", "conveyor:build"], state: "active" },
      { id: "child-two", number: 4, labels: ["conveyor", "conveyor:build"], state: "active" },
      { id: "error-parent", number: 5, labels: ["conveyor", "conveyor:design", "conveyor:error"], state: "error" },
      { id: "intervention-parent", number: 6, labels: ["conveyor", "conveyor:design", "conveyor:needs-intervention"], state: "needs-intervention" },
      { id: "rejected-parent", number: 7, labels: ["conveyor", "conveyor:design", "conveyor:rejected"], state: "rejected" },
      { id: "child-three", number: 8, labels: ["conveyor", "conveyor:build"], state: "active" },
      { id: "child-four", number: 9, labels: ["conveyor", "conveyor:build"], state: "active" },
      { id: "child-five", number: 10, labels: ["conveyor", "conveyor:build"], state: "active" },
    ];
    for (const issue of sourceIssues) {
      store.upsertIssue({ id: issue.id, repositoryId: "repo", sourceNumber: issue.number, sourceUrl: `https://example.test/${issue.number}`, title: issue.id, body: "", sourceState: "open", labels: issue.labels, sourceUpdatedAt: "2026-01-01T00:00:00Z" });
      store.setIssueProjection(issue.id, { stage: issue.id.startsWith("child") ? "build" : "design", state: issue.state, warning: `${issue.state} reason` });
    }
    store.replaceRelationships("child-one", { parentId: "blocked-parent", siblingOrder: 1 }, []);
    store.replaceRelationships("child-two", { parentId: "input-parent", siblingOrder: 1 }, []);
    store.replaceRelationships("child-three", { parentId: "error-parent", siblingOrder: 1 }, []);
    store.replaceRelationships("child-four", { parentId: "intervention-parent", siblingOrder: 1 }, []);
    store.replaceRelationships("child-five", { parentId: "rejected-parent", siblingOrder: 1 }, []);
    const writes: string[][] = [];
    const records: LogRecord[] = [];
    log.configure({ sinks: [{ write(record) { records.push(record); } }] });
    const source = {
      async listSubIssues(_address: string, number: number) {
        const childId = new Map([
          [1, "child-one"], [2, "child-two"], [5, "child-three"], [6, "child-four"], [7, "child-five"],
        ]).get(number);
        return sourceIssues.filter((issue) => issue.id === childId).map((issue) => ({ ...issue, url: `https://example.test/${issue.number}`, title: issue.id, body: "", state: "open" as const, stateReason: null, updatedAt: "2026-01-01T00:00:00Z" }));
      },
      async listDependencies() { return []; },
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) { writes.push([...labels]); },
    };
    const service = new ConveyorService(config, store, source as never);
    await (service as unknown as { reconcileRelationships(repositoryId: string, address: string): Promise<void> }).reconcileRelationships("repo", "owner/repo");
    await (service as unknown as { reconcileRelationships(repositoryId: string, address: string): Promise<void> }).reconcileRelationships("repo", "owner/repo");
    expect(writes).toEqual([]);
    for (const [parentId, state, childId] of [
      ["blocked-parent", "blocked", "child-one"],
      ["input-parent", "needs-input", "child-two"],
      ["error-parent", "error", "child-three"],
      ["intervention-parent", "needs-intervention", "child-four"],
      ["rejected-parent", "rejected", "child-five"],
    ] as const) {
      expect(store.getIssue(parentId)).toMatchObject({ projectedStage: "design", projectedState: state, warning: `${state} reason` });
      expect(store.listStageTransitions(parentId)).toEqual([]);
      expect(store.listChildren(parentId).map((child) => child.issueId)).toEqual([childId]);
    }
    expect(records.filter((record) => record.message.includes("roll-up"))).toEqual([]);
    store.close();
  });

  test("leaves an active parent's question and projection untouched while externally linked children reconcile", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-parked-parent-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { "needs-input": "conveyor:needs-input" },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: [
            { id: "discover", run: { type: "agent", agent: "refiner" } },
            { id: "build", run: { type: "agent", agent: "refiner" } },
          ],
        },
      },
      repositories: { repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default" } },
      sources: {},
      agents: { refiner: { name: "Refiner", title: "Product Owner", runner: "codex" } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash,
    });
    for (const issue of [
      { id: "parent", number: 1, title: "Parent", labels: ["conveyor", "conveyor:discover"] },
      { id: "child", number: 2, title: "Child", labels: ["conveyor", "conveyor:build"] },
    ]) {
      store.upsertIssue({
        id: issue.id, repositoryId: "repo", sourceNumber: issue.number,
        sourceUrl: `https://github.com/owner/repo/issues/${issue.number}`,
        title: issue.title, body: "", sourceState: "open", labels: issue.labels, sourceUpdatedAt: "2026-09-29T00:00:00Z",
      });
      store.setIssueProjection(issue.id, { stage: issue.id === "parent" ? "discover" : "build", state: "active", warning: null });
    }
    store.createRun({ id: "parent-run", issueId: "parent", stageId: "discover", attempt: 1, kind: "producer", status: "running", configHash: config.hash, startedAt: "2026-09-29T00:00:00Z" });
    store.openQuestion({
      issueId: "parent", runId: "parent-run", prompt: "Which scope?", reason: "A decision is needed", options: ["small", "large"], allowFreeText: false,
    });
    const writes: string[][] = [];
    const source = {
      async listSubIssues(_address: string, number: number) {
        return number === 1 ? [{
          id: "github:owner/repo#2", number: 2, url: "https://github.com/owner/repo/issues/2", title: "Child", body: "",
          state: "open" as const, stateReason: null, labels: ["conveyor", "conveyor:build"], updatedAt: "2026-09-29T00:00:00Z",
        }] : [];
      },
      async listDependencies() { return []; },
      async replaceConveyorLabels(_address: string, _number: number, labels: readonly string[]) { writes.push([...labels]); },
    };
    const service = new ConveyorService(config, store, source as never);

    await (service as unknown as {
      reconcileRelationships(repositoryId: string, address: string): Promise<void>;
    }).reconcileRelationships("repo", "owner/repo");

    expect(store.listChildren("parent")).toEqual([{ issueId: "child", siblingOrder: 1 }]);
    expect(store.getIssue("parent")).toMatchObject({ projectedStage: "discover", projectedState: "active" });
    expect(writes).toEqual([]);
    expect(dashboardViews(service).dashboard("csrf").needsYou).toEqual([]);
    expect(dashboardViews(service).dashboard("csrf").questions.map((question) => question.prompt)).toEqual(["Which scope?"]);

    // Paused, offboarded, or closed items keep their question, but no longer ask the owner.
    const parent = {
      id: "parent", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://github.com/owner/repo/issues/1",
      title: "Parent", body: "", sourceUpdatedAt: "2026-09-29T00:00:00Z",
    };
    store.upsertIssue({ ...parent, sourceState: "open", labels: [] });
    expect(dashboardViews(service).dashboard("csrf").questions).toEqual([]);
    expect(dashboardViews(service).dashboard("csrf").needsYou).toEqual([]);
    store.setIssueProjection("parent", { stage: null, state: "unlisted", warning: null });
    expect(dashboardViews(service).dashboard("csrf").questions).toEqual([]);
    expect(dashboardViews(service).dashboard("csrf").needsYou).toEqual([]);
    const account = store.createDashboardUser("reader", "hash");
    store.putPushSubscription(account.id, "https://push.example/active", { p256dh: "key", auth: "secret" });
    store.setPushPreferences(account.id, { questions: true, stopped: false, done: false });
    store.recordPushEvent({ id: "parent-question", category: "questions", target: "parent" });
    await webDependenciesOf(service, {} as never, "reader", {
      publicKey: "public", privateKey: "private", subject: "mailto:ops@example.test",
    }).dispatchPushEvents?.();
    expect(store.pendingPushEvents()).toEqual([{ id: "parent-question", category: "questions", target: "parent" }]);
    store.upsertIssue({ ...parent, sourceState: "closed", labels: ["conveyor", "conveyor:discover", "conveyor:needs-input"] });
    expect(dashboardViews(service).dashboard("csrf").questions).toEqual([]);
    expect(dashboardViews(service).dashboard("csrf").needsYou).toEqual([]);
    expect(store.listOpenQuestions()).toHaveLength(1);
    store.close();
  });

  test("keeps stopped first-stage backlog items on the board", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-stopped-backlog-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: {
          blocked: "conveyor:blocked",
          error: "conveyor:error",
          "needs-input": "conveyor:needs-input",
          "needs-intervention": "conveyor:needs-intervention",
          rejected: "conveyor:rejected",
        },
        metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: [
            { id: "refinement", run: { type: "agent", agent: "refiner" } },
            { id: "implementation", run: { type: "agent", agent: "implementer" } },
          ],
        },
        alternate: {
          stages: [
            { id: "triage", run: { type: "agent", agent: "triager" } },
            { id: "refinement", run: { type: "agent", agent: "refiner" } },
          ],
        },
      },
      repositories: {
        repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default" },
        alternate: { source: "github", address: "owner/alternate", folder: root, pipeline: "alternate" },
      },
      sources: {},
      agents: {},
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: root, configHash: config.hash,
    });
    store.upsertRepository({
      id: "alternate", configName: "alternate", source: "github", address: "owner/alternate", folder: root, configHash: config.hash,
    });

    const stoppedStates = ["needs-input", "needs-intervention", "blocked", "error", "rejected"] as const;
    for (const [index, state] of stoppedStates.entries()) {
      const id = `stopped-${state}`;
      store.upsertIssue({
        id, repositoryId: "repo", sourceNumber: index + 1, sourceUrl: `https://github.com/owner/repo/issues/${index + 1}`,
        title: `Stopped ${state}`, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-01T00:00:00Z",
      });
      store.setIssueProjection(id, { stage: "refinement", state, warning: null });
      store.setStageState({
        issueId: id,
        stageId: "refinement",
        status: state === "needs-input" ? "ready" : state,
        feedbackCycle: 0,
        configHash: config.hash,
      });
      const enrollment = store.activateEnrollment(id);
      store.recordWorkspace({
        id: `workspace-${state}`,
        enrollmentId: enrollment.id,
        path: path.join(root, `workspace-${state}`),
        branch: `conveyor/${index + 1}-stopped-${state}`,
        status: "active",
      });
    }
    store.openQuestion({
      issueId: "stopped-needs-input", runId: null, prompt: "Which scope?", reason: "A decision is needed", options: [], allowFreeText: true,
    });

    store.upsertIssue({
      id: "conflicting", repositoryId: "repo", sourceNumber: 6, sourceUrl: "https://github.com/owner/repo/issues/6",
      title: "Conflicting labels", body: "", sourceState: "open",
      labels: ["conveyor", "conveyor:refinement", "conveyor:implementation"], sourceUpdatedAt: "2026-10-01T00:00:00Z",
    });
    store.setIssueProjection("conflicting", { stage: "refinement", state: "blocked", warning: null });
    store.setStageState({ issueId: "conflicting", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: config.hash });
    store.upsertIssue({
      id: "closed", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://github.com/owner/repo/issues/7",
      title: "Closed", body: "", sourceState: "closed", labels: ["conveyor"], sourceUpdatedAt: "2026-10-01T00:00:00Z",
    });
    store.setIssueProjection("closed", { stage: "refinement", state: "blocked", warning: null });
    store.setStageState({ issueId: "closed", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: config.hash });
    store.upsertIssue({
      id: "unenrolled", repositoryId: "repo", sourceNumber: 8, sourceUrl: "https://github.com/owner/repo/issues/8",
      title: "Unenrolled", body: "", sourceState: "open", labels: [], sourceUpdatedAt: "2026-10-01T00:00:00Z",
    });
    store.setIssueProjection("unenrolled", { stage: "refinement", state: "blocked", warning: null });
    store.setStageState({ issueId: "unenrolled", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: config.hash });
    store.upsertIssue({
      id: "wrong-first-stage", repositoryId: "alternate", sourceNumber: 9, sourceUrl: "https://github.com/owner/alternate/issues/9",
      title: "Stopped at a non-first stage", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-10-01T00:00:00Z",
    });
    store.setIssueProjection("wrong-first-stage", { stage: "refinement", state: "needs-input", warning: null });
    store.setStageState({ issueId: "wrong-first-stage", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: config.hash });
    const alternateEnrollment = store.activateEnrollment("wrong-first-stage");
    store.recordWorkspace({
      id: "workspace-wrong-first-stage", enrollmentId: alternateEnrollment.id, path: path.join(root, "workspace-wrong-first-stage"),
      branch: "conveyor/9-wrong-first-stage", status: "active",
    });

    const service = new ConveyorService(config, store, {} as never);
    const dashboard = dashboardViews(service).dashboard("csrf");
    const reloaded = dashboardViews(service).dashboard("csrf");
    const boardCards = [...dashboard.backlog, ...dashboard.stages.flatMap((stage) => stage.issues)];

    expect(dashboard.backlog.map((issue) => issue.id)).toEqual(stoppedStates.map((state) => `stopped-${state}`));
    expect(boardCards).toHaveLength(stoppedStates.length);
    expect(dashboard.attention.issues.map((issue) => issue.id)).toEqual(["wrong-first-stage", "conflicting", "unenrolled"]);
    expect(dashboard.needsYou).toEqual(expect.arrayContaining(stoppedStates.map((state) => expect.objectContaining({
      id: `stopped-${state}`, state,
    }))));
    expect(dashboard.needsYou.filter((issue) => issue.id === "stopped-needs-input")).toHaveLength(1);
    expect(boardCards).toEqual(expect.arrayContaining(stoppedStates.map((state) => expect.objectContaining({
      id: `stopped-${state}`, state, needsAttention: true,
    }))));
    expect(dashboard.questions).toEqual([expect.objectContaining({ issueId: "stopped-needs-input", prompt: "Which scope?" })]);
    expect(dashboard.counts).toEqual({ board: stoppedStates.length, attention: dashboard.attention.totalIssues });
    expect(dashboard.counts.board).toBe(dashboard.backlog.length + dashboard.stages.reduce(
      (total, stage) => total + stage.totalIssues,
      0,
    ));
    expect(dashboard.counts.attention).toBe(dashboard.attention.totalIssues);
    expect(reloaded.backlog.map((issue) => issue.id)).toEqual(dashboard.backlog.map((issue) => issue.id));
    expect(store.getIssue("stopped-needs-input")).toMatchObject({
      labels: ["conveyor"], projectedStage: "refinement", projectedState: "needs-input",
    });
    store.close();
  });

  test("keeps closed post-merge stopped work in Needs you", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-post-merge-attention-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      ...configSchema.parse({
        settings: {
          database: path.join(root, "conveyor.sqlite"),
          logs: path.join(root, "logs"),
          workspaces: path.join(root, "workspaces"),
          artifacts: path.join(root, "artifacts"),
        },
        web: {},
        sources: {},
        agents: {},
        labels: {
          enrollment: "conveyor",
          stageTemplate: "conveyor:{stage}",
          states: {
            blocked: "conveyor:blocked",
            error: "conveyor:error",
            "needs-input": "conveyor:needs-input",
            "needs-intervention": "conveyor:needs-intervention",
            rejected: "conveyor:rejected",
            done: "conveyor:done",
          },
          metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
        },
        pipelines: {
          default: {
            successStatuses: ["done"],
            failureStatuses: ["error"],
            stages: [
              { id: "implementation", run: { agent: "implementer" }, concurrency: 1 },
              { id: "merge", run: { agent: "merger" }, concurrency: 1 },
              { id: "deploy", run: { agent: "deployer" }, concurrency: 1 },
            ],
          },
        },
        repositories: { repo: { source: "github", address: "owner/my-app", folder: root, pipeline: "default" } },
      }),
      hash: "config-hash",
      root,
      plans: [],
    } satisfies ConveyorConfig;
    store.upsertRepository({
      id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash,
    });

    const add = (input: {
      id: string;
      number: number;
      sourceState: "open" | "closed";
      state: string;
      enrolled: boolean;
      pullRequest: "merged" | "open" | null;
      projectedStage?: string;
    }) => {
      const warning = `Action required for ${input.id}`;
      store.upsertIssue({
        id: input.id,
        repositoryId: "repo",
        sourceNumber: input.number,
        sourceUrl: `https://example.com/issues/${input.number}`,
        title: input.id,
        body: "",
        sourceState: input.sourceState,
        labels: [
          ...(input.enrolled ? ["conveyor"] : []),
          "conveyor:deploy",
          `conveyor:${input.state}`,
        ],
        sourceUpdatedAt: "2026-10-01T00:00:00Z",
      });
      store.setIssueProjection(input.id, { stage: input.projectedStage ?? "deploy", state: input.state, warning });
      store.setStageState({ issueId: input.id, stageId: "deploy", status: input.state, feedbackCycle: 0, configHash: config.hash });
      if (!input.enrolled) return;
      store.activateEnrollment(input.id);
      if (input.pullRequest) {
        store.upsertPullRequest({
          issueId: input.id,
          id: `pr-${input.id}`,
          number: 100 + input.number,
          url: `https://example.com/pulls/${input.number}`,
          state: input.pullRequest,
          ...(input.pullRequest === "merged" ? { mergedAt: "2026-10-01T00:00:00Z" } : {}),
        });
      }
    };

    const stoppedStates = ["needs-intervention", "blocked", "error", "rejected", "needs-input"] as const;
    for (const [index, state] of stoppedStates.entries()) {
      add({
        id: `closed-${state}`,
        number: index + 1,
        sourceState: "closed",
        state,
        enrolled: true,
        pullRequest: "merged",
      });
    }
    store.openQuestion({
      issueId: "closed-needs-input",
      runId: null,
      prompt: "Which deployment target?",
      reason: "A deployment decision is needed",
      options: [],
      allowFreeText: true,
    });
    add({ id: "open-stopped", number: 6, sourceState: "open", state: "blocked", enrolled: true, pullRequest: null });
    add({ id: "closed-without-pr", number: 7, sourceState: "closed", state: "blocked", enrolled: true, pullRequest: null });
    add({ id: "closed-without-merge", number: 8, sourceState: "closed", state: "blocked", enrolled: true, pullRequest: "open" });
    add({
      id: "closed-without-workflow",
      number: 9,
      sourceState: "closed",
      state: "blocked",
      enrolled: true,
      pullRequest: "merged",
      projectedStage: "retired",
    });
    store.openQuestion({
      issueId: "closed-without-workflow",
      runId: null,
      prompt: "Should this retired work run?",
      reason: "This must not be actionable outside the configured workflow",
      options: [],
      allowFreeText: true,
    });
    add({ id: "paused", number: 10, sourceState: "closed", state: "blocked", enrolled: false, pullRequest: null });
    add({ id: "unlisted", number: 11, sourceState: "closed", state: "unlisted", enrolled: true, pullRequest: "merged" });

    const service = new ConveyorService(config, store, {} as never);
    const dashboard = dashboardViews(service).dashboard("csrf");
    const filtered = dashboardViews(service).dashboard("csrf", {
      view: "board", repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: null,
      repositoryIds: [], q: "not on this board", state: "running", recentTypes: [], recentCursor: null,
    });

    expect(dashboard.needsYou).toEqual(expect.arrayContaining(stoppedStates.map((state, index) => expect.objectContaining({
      id: `closed-${state}`,
      state,
      reason: state === "needs-input"
        ? "A deployment decision is needed. Answer needed: Which deployment target?"
        : `Action required for closed-${state}`,
      url: `https://example.com/issues/${index + 1}`,
    }))));
    expect(dashboard.needsYou.map((issue) => issue.id).sort()).toEqual([
      ...stoppedStates.map((state) => `closed-${state}`),
      "open-stopped",
    ].sort());
    expect(dashboard.questions).toEqual([expect.objectContaining({ issueId: "closed-needs-input" })]);
    expect(dashboard.needsYou.filter((issue) => issue.id === "closed-needs-input")).toHaveLength(1);
    expect(filtered.needsYou).toEqual(dashboard.needsYou);
    expect(filtered.questions).toEqual(dashboard.questions);
    const html = renderDashboard(dashboard);
    expect(html).toContain('Needs you <span data-needs-you-count="true">(6)</span>');
    expect(html).toContain('<a class="needs-you-action action-button action-button--secondary" href="/issues/repo/1">Open</a>');
    store.close();
  });

  test("places untouched, staged, closed, and invalid issues in distinct lanes", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "config-hash",
      root,
      settings: { workspaces: path.join(root, "workspaces"), runners: 3 },
      runners: { codex: { type: "codex" }, claude: { type: "claude-code" } },
      labels: {
        enrollment: "conveyor",
        stageTemplate: "conveyor:{stage}",
        states: { done: "conveyor:done", blocked: "conveyor:blocked" },
        metadata: { closable: "conveyor:closable", noSplit: "conveyor:no-split", paused: "conveyor:paused", orderTemplate: "conveyor:order:{number}" },
      },
      pipelines: {
        default: {
          stages: [
            { id: "refinement", run: { type: "agent", agent: "refiner" } },
            { id: "implementation", name: "Build", run: { type: "agent", agent: "implementer" } },
            {
              id: "ci",
              actions: [{ task: "agent.run", with: { agents: ["implementer", "refiner"] } }],
              exitGate: [{ task: "change.merged" }],
            },
          ],
        },
      },
      agents: {
        refiner: { name: "Refiner", title: "Product Owner", runner: "codex" },
        implementer: { name: "Implementer", title: "Senior Developer", runner: "claude" },
      },
      repositories: {
        earlier: { source: "github", address: "owner/earlier", folder: root, pipeline: "default" },
        repo: { source: "github", address: "owner/repo", folder: root, pipeline: "default", extraTrustedLogins: ["reviewer[bot]"] },
      },
      sources: { github: { type: "github" } },
    } as unknown as ConveyorConfig;
    store.upsertRepository({
      id: "repo",
      configName: "repo",
      source: "github",
      address: "owner/repo",
      folder: root,
      configHash: config.hash,
    });
    for (let number = 1; number <= 25; number += 1) {
      const id = `github:owner/repo#${number}`;
      store.upsertIssue({
        id,
        repositoryId: "repo",
        sourceNumber: number,
        sourceUrl: `https://github.com/owner/repo/issues/${number}`,
        title: `Done issue ${number}`,
        body: "",
        sourceState: "closed",
        sourceStateReason: "completed",
        labels: ["conveyor", "conveyor:done"],
        sourceUpdatedAt: `2026-09-29T00:${String(number).padStart(2, "0")}:00Z`,
      });
      store.setIssueProjection(id, {
        stage: null,
        state: "done",
        warning: number === 1
          ? "issue was closed before a correlated Conveyor PR merge"
          : null,
      });
    }
    store.replaceRelationships(
      "github:owner/repo#25",
      { parentId: "github:owner/repo#1", siblingOrder: 1 },
      [],
    );
    store.upsertIssue({
      id: "github:owner/repo#26",
      repositoryId: "repo",
      sourceNumber: 26,
      sourceUrl: "https://github.com/owner/repo/issues/26",
      title: "Untouched backlog issue",
      body: "",
      sourceState: "open",
      labels: ["conveyor"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#26", {
      stage: "refinement",
      state: "active",
      warning: null,
    });
    store.setStageState({
      issueId: "github:owner/repo#26",
      stageId: "refinement",
      status: "ready",
      feedbackCycle: 0,
      configHash: config.hash,
    });
    store.upsertIssue({
      id: "github:owner/repo#27",
      repositoryId: "repo",
      sourceNumber: 27,
      sourceUrl: "https://github.com/owner/repo/issues/27",
      title: "Implementation issue",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:implementation"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#27", {
      stage: "implementation",
      state: "active",
      warning: null,
    });
    store.replaceRelationships(
      "github:owner/repo#27",
      null,
      ["github:owner/repo#1"],
    );
    store.createRun({
      id: "active-run",
      issueId: "github:owner/repo#27",
      stageId: "implementation",
      attempt: 1,
      kind: "producer",
      status: "running",
      configHash: config.hash,
      startedAt: "2026-09-29T00:01:00Z",
    });
    store.appendRunEvent("active-run", "execution", { agentId: "implementer" });
    store.appendRunEvent("active-run", "harness", { type: "rate_limit_event", rate_limit_info: { unifiedWindows: {
      five_hour: { utilization: 0.14, resetsAt: "2026-10-03T18:30:00.000Z" },
    } } });
    for (let sequence = 1; sequence <= 7; sequence += 1) {
      store.appendRunEvent("active-run", "progress", { message: `Step ${sequence}` });
    }
    store.createRun({
      id: "older-run",
      issueId: "github:owner/repo#27",
      stageId: "implementation",
      attempt: 0,
      kind: "producer",
      status: "succeeded",
      configHash: config.hash,
      startedAt: "2026-09-29T00:00:30Z",
    });
    store.upsertIssue({
      id: "github:owner/repo#28",
      repositoryId: "repo",
      sourceNumber: 28,
      sourceUrl: "https://github.com/owner/repo/issues/28",
      title: "Open done issue without a stage",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:done"],
      sourceUpdatedAt: "2026-09-29T00:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#28", {
      stage: null,
      state: "done",
      warning: null,
    });
    store.upsertIssue({
      id: "github:owner/repo#29",
      repositoryId: "repo",
      sourceNumber: 29,
      sourceUrl: "https://github.com/owner/repo/issues/29",
      title: "Closed by its merged PR while delivery continues",
      body: "",
      sourceState: "closed",
      sourceStateReason: "completed",
      labels: ["conveyor", "conveyor:implementation"],
      sourceUpdatedAt: "2026-09-29T01:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#29", {
      stage: "implementation",
      state: "active",
      warning: null,
    });
    store.setStageState({
      issueId: "github:owner/repo#29",
      stageId: "implementation",
      status: "running",
      feedbackCycle: 0,
      configHash: config.hash,
    });
    store.upsertIssue({
      id: "github:owner/repo#30",
      repositoryId: "repo",
      sourceNumber: 30,
      sourceUrl: "https://github.com/owner/repo/issues/30",
      title: "Finished roll-up parent",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:implementation", "conveyor:done", "conveyor:no-split"],
      sourceUpdatedAt: "2026-09-29T02:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#30", {
      stage: "implementation",
      state: "done",
      warning: null,
    });
    store.replaceRelationships(
      "github:owner/repo#27",
      { parentId: "github:owner/repo#30", siblingOrder: 1 },
      ["github:owner/repo#1"],
    );
    store.upsertIssue({
      id: "github:owner/repo#31",
      repositoryId: "repo",
      sourceNumber: 31,
      sourceUrl: "https://github.com/owner/repo/issues/31",
      title: "Waiting for CI",
      body: "",
      sourceState: "open",
      labels: ["conveyor", "conveyor:implementation"],
      sourceUpdatedAt: "2026-09-29T03:00:00Z",
    });
    store.setIssueProjection("github:owner/repo#31", {
      stage: "implementation",
      state: "active",
      warning: "Waiting for CI for 7c0ea55",
    });
    store.setStageState({
      issueId: "github:owner/repo#31",
      stageId: "implementation",
      status: "ready",
      feedbackCycle: 0,
      configHash: config.hash,
    });
    store.setRepositoryTrustStatus({
      repositoryId: "repo",
      visibility: "public",
      checkedAt: "2026-09-29T03:00:00Z",
      warning: null,
    });
    new ReviewFindings(store.sqlite()).importNative("github:owner/repo#31", [{
      providerKey: "review-1",
      author: "outside-reviewer",
      trusted: false,
      body: "Never expose this skipped review body",
      url: "https://example.com/reviews/1",
      path: null,
      line: null,
      resolved: false,
    }], "head", "2026-09-29T03:00:00Z");
    const journal = store.executions();
    const epoch = journal.stageEpoch("github:owner/repo#31");
    const pending = journal.planExecution({
      itemId: "github:owner/repo#31",
      stage: "implementation",
      stageEpoch: epoch,
      attempt: 1,
      list: "exit-gate",
      taskInstanceId: "ciGate",
    }).record;
    journal.markPending(pending.id, {
      wakeAt: "2099-09-29T03:12:00Z",
      deadlineAt: "2099-09-29T12:00:00Z",
      message: "Waiting for CI for 7c0ea55",
    }, epoch);
    journal.saveCursor({
      issueId: "github:owner/repo#31",
      stage: "implementation",
      stageEpoch: epoch,
      attempt: 1,
      returns: 0,
      list: "exit-gate",
      taskInstanceId: "ciGate",
      state: "pending",
      feedback: null,
      pendingSince: "2026-09-29T03:02:00Z",
      wakeAt: "2099-09-29T03:12:00Z",
      deadlineAt: "2099-09-29T12:00:00Z",
    }, epoch);

    const service = new ConveyorService(config, store, {} as never, { harnesses: shippedHarnesses(config) });
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(root, "empty-codex-home");
    const dashboard = dashboardViews(service).dashboard("csrf", {
      view: "board",
      column: null,
      page: 1,
      doneLimit: 20,
      runId: null,
      issueId: "github:owner/repo#27",
    });
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    const implementation = dashboard.stages.find((column) => column.id === "stage:implementation");
    expect(dashboard.harnessUsage.map((harness) => harness.id)).toEqual(["codex", "claude"]);
    expect(dashboard.harnessUsage[0]?.windows).toEqual({});
    expect(dashboard.harnessUsage[1]?.windows.fiveHour?.remaining).toBeCloseTo(86);

    expect(dashboard.stages.map((column) => column.name)).toEqual(["Refinement", "Build", "CI"]);
    expect(implementation).toMatchObject({
      actors: [{ type: "agent", name: "Implementer", title: "Senior Developer" }],
      totalIssues: 4,
      page: 1,
      totalPages: 1,
    });
    expect(dashboard.stages.find((column) => column.id === "stage:ci")?.actors).toEqual([
      { type: "agent", name: "Implementer", title: "Senior Developer" },
      { type: "agent", name: "Refiner", title: "Product Owner" },
    ]);
    expect(implementation?.issues.map((issue) => issue.number)).toEqual([27, 29, 30, 31]);
    expect(implementation?.issues[0]).toMatchObject({
      dependencies: [{ number: 1, satisfied: true }],
      working: true,
    });
    expect(implementation?.issues[1]).toMatchObject({ working: true });
    expect(implementation?.issues[2]).toMatchObject({
      children: [expect.objectContaining({ number: 27, satisfied: false })],
    });
    expect(implementation?.issues[3]).toMatchObject({
      activity: "implementation › ciGate",
      waiting: {
        reason: "Waiting for CI for 7c0ea55",
        since: "2026-09-29T03:02:00Z",
        nextCheckAt: "2099-09-29T03:12:00Z",
        deadline: "2099-09-29T12:00:00Z",
      },
    });
    expect(dashboardViews(service).issueJourney("github:owner/repo#31")).toMatchObject({
      now: {
        stage: "implementation",
        state: "waiting",
        reason: "Waiting for CI for 7c0ea55",
        since: "2026-09-29T03:02:00Z",
      },
      skippedReviews: [{
        author: "outside-reviewer",
        url: "https://example.com/reviews/1",
        skippedAt: "2026-09-29T03:00:00Z",
        active: true,
      }],
    });
    expect(JSON.stringify(dashboardViews(service).issueJourney("github:owner/repo#31"))).not.toContain("Never expose this skipped review body");
    const findingStore = new ReviewFindings(store.sqlite());
    findingStore.importNative("github:owner/repo#31", [{
      providerKey: "thread:T9", author: "owner", trusted: true, body: "Rename this", url: "https://example.com/reviews/2", path: "a.ts", line: 4, resolved: false,
    }], "head", "2026-09-29T03:01:00Z");
    const finding = findingStore.list("github:owner/repo#31").find((f) => f.providerKey === "thread:T9")!;
    expect(dashboardViews(service).issueJourney("github:owner/repo#31")?.findings).toEqual([
      { id: finding.id, type: "general", state: "open", author: "owner", location: "a.ts:4", url: "https://example.com/reviews/2", summary: "Rename this" },
    ]);
    const reclassifications = () => store.events().read({ type: "finding.changed" }).filter((event) => (event.payload as { change: string }).change === "reclassified");
    const superuser = { kind: "user" as const, id: "operator", name: "operator", role: "superuser" as const };
    await service.commands.dispatch("finding.reclassify", { issueId: "github:owner/repo#31", findingId: finding.id, type: "security" }, superuser);
    expect(findingStore.get("github:owner/repo#31", finding.id)).toMatchObject({ type: "security", body: "Rename this", url: "https://example.com/reviews/2" });
    expect(reclassifications().map((event) => event.payload)).toEqual([{ findingId: finding.id, type: "security", change: "reclassified" }]);
    await service.commands.dispatch("finding.reclassify", { issueId: "github:owner/repo#31", findingId: finding.id, type: "security" }, superuser);
    expect(reclassifications()).toHaveLength(1);
    await expect(service.commands.dispatch("finding.reclassify", { issueId: "github:owner/repo#31", findingId: finding.id, type: "bug" }, { ...superuser, role: "user" })).rejects.toThrow();
    expect(findingStore.get("github:owner/repo#31", finding.id)?.type).toBe("security");
    store.setIssueProjection("github:owner/repo#31", {
      stage: null,
      state: "unlisted",
      warning: null,
    });
    const repositoryDetail = dashboardViews(service).dashboard("csrf", {
      view: "repository",
      repositoryId: "repo",
      column: null,
      page: 1,
      doneLimit: 20,
      runId: null,
      issueId: null,
    }).repositories.find((repository) => repository.id === "repo");
    expect(repositoryDetail?.skippedReviewItems).toContainEqual({
      number: 31,
      title: "Waiting for CI",
      count: 1,
    });
    expect(dashboardViews(service).issueJourney("github:owner/repo#31")).toMatchObject({
      skippedReviews: [{ author: "outside-reviewer", url: "https://example.com/reviews/1" }],
    });
    expect(await webDependenciesOf(service, {} as never, "operator").getIssueRoute({ repository: "repo", number: 31 }))
      .toEqual({ id: "github:owner/repo#31", repository: "repo", number: 31 });
    const offboardedDashboard = dashboardViews(service).dashboard("csrf", {
      view: "repository",
      repositoryId: "repo",
      column: null,
      page: 1,
      doneLimit: 20,
      runId: null,
      issueId: "github:owner/repo#31",
    });
    // An item that left Conveyor has no card, not even a read-only history one.
    expect(offboardedDashboard.selectedIssue).toBeNull();
    expect(dashboardViews(service).issueDetails("csrf", "github:owner/repo#31")).toBeNull();
    expect(dashboard.repositories.find((repository) => repository.id === "repo")?.trust).toEqual({
      visibility: "public",
      checkedAt: "2026-09-29T03:00:00Z",
      warning: null,
      permissionThreshold: "write, maintain, or admin",
      extraTrustedLogins: ["reviewer[bot]"],
      ignoredInputCategories: ["native review findings", "post-enrollment issue title and body edits", "enrollment labels"],
    });
    expect(dashboard.activeWork).toMatchObject({
      runnerCount: 2,
      runnerCapacity: 3,
      runs: [
        { id: "active-run", issueNumber: 27, stageId: "implementation", kind: "producer", repositoryColor: 2 },
        { issueNumber: 29, stageId: "implementation", kind: "orchestration", repositoryColor: 2 },
      ],
    });
    const boardCards = [...dashboard.stages.flatMap((stage) => stage.issues), ...dashboard.backlog];
    const boardCard = boardCards.find((card) => card.repository === "repo");
    expect(boardCard).toBeDefined();
    for (const run of dashboard.activeWork.runs) expect(run.repositoryColor).toBe(boardCard!.repositoryColor);
    expect(dashboard.selectedIssue).toMatchObject({
      id: "github:owner/repo#27",
      repository: "repo",
      repositoryColor: 2,
    });
    expect(dashboardViews(service).issueActivity("github:owner/repo#27")).toMatchObject({
      issueId: "github:owner/repo#27",
      runs: [{ id: "active-run" }],
      nextRunBefore: "active-run",
    });
    expect(dashboardViews(service).issueActivity("github:owner/repo#27")?.runs).toHaveLength(1);
    expect(dashboardViews(service).issueActivity("github:owner/repo#27")?.runs[0]?.events).toHaveLength(5);
    expect(dashboardViews(service).issueActivity("github:owner/repo#27")?.runs[0]?.events[0]).toMatchObject({
      type: "progress",
      payload: { message: "Step 7" },
    });
    expect(dashboard.backlog.map((issue) => issue.number)).toEqual([26]);
    expect(dashboard.done).toMatchObject({ totalIssues: 26 });
    expect(dashboard.done.issues).toHaveLength(20);
    expect(dashboard.done.issues[0]).toMatchObject({
      number: 25,
      state: "completed",
      tone: "success",
      inconsistent: false,
      noSplit: false,
    });
    expect(dashboard.done.issues.some((issue) => issue.number === 30)).toBe(false);
    expect(dashboard.attention).toMatchObject({ name: "Label problems", totalIssues: 1 });
    expect(dashboard.attention.issues[0]).toMatchObject({
      number: 28,
      reason: "No valid configured stage label is present.",
    });
    expect(dashboard.counts).toEqual({ board: 5, attention: 1 });

    const expanded = dashboardViews(service).dashboard("csrf", {
      view: "board",
      column: null,
      page: 1,
      doneLimit: 40,
      runId: null,
      issueId: null,
    });
    expect(expanded.done.issues).toHaveLength(25);
    await service.close();
    store.close();
  });

  test("shows the jobs of each worker on the item they run for and in the list of workers", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-workers-"));
    temporaryDirectories.push(root);
    const config = dashboardResumeConfig(root);
    const store = await ConveyorStore.open(config.settings.database);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    store.upsertIssue({
      id: "github:owner/my-app#31", repositoryId: "repo", sourceNumber: 31, sourceUrl: "https://github.com/owner/my-app/issues/31",
      title: "Runs on a worker", body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-12-20T00:00:00Z",
    });
    store.setIssueProjection("github:owner/my-app#31", { stage: "refinement", state: "active", warning: null });
    const service = new ConveyorService(config, store, {} as never);
    const workers = store.workers();
    for (const name of ["pi", "idle"]) {
      workers.createEnrollment(name, `hash-${name}`, new Date(Date.now() + 60_000).toISOString());
      workers.join(`hash-${name}`, `key-${name}`);
    }
    const pi = workers.list().find(({ name }) => name === "pi")!;
    workers.setPresence(pi.id, "connected", { protocol: 2, version: "1.0.0", architecture: "arm64", slots: 4, engine: null, harnesses: {} });
    const lease = workers.grantLease(pi.id, "job", { repositoryId: "repo", itemId: "github:owner/my-app#31", stageId: "verify", stepId: "check" })!;
    expect(dashboardViews(service).issueJourney("github:owner/my-app#31")?.workerJobs).toEqual([
      { id: lease.id, worker: "pi", stageId: "verify", stepId: "check", startedAt: lease.grantedAt, finishedAt: null, lost: false },
    ]);
    Object.assign(config, { workers: { listen: "127.0.0.1:0", url: "wss://workers.example.com/worker", heartbeatMs: 15_000, leaseMs: 300_000, machines: { pi: { repositories: ["repo"], publicRepositories: false, labels: [], slots: 2 } } } });
    const listed = dashboardViews(service).dashboard("csrf").workers!;
    expect(listed.find(({ name }) => name === "pi")).toMatchObject({
      accepts: true, slots: 2, architecture: "arm64", jobs: [{ id: lease.id, repository: "repo", issueNumber: 31, stageId: "verify", stepId: "check", since: lease.grantedAt }],
    });
    expect(listed.find(({ name }) => name === "idle")).toMatchObject({ accepts: false, slots: null, jobs: [], drained: false });
    workers.setDrained(pi.id, true);
    expect(dashboardViews(service).dashboard("csrf").workers!.find(({ name }) => name === "pi")).toMatchObject({ presence: "connected", drained: true });
    store.close();
  });

  test("keeps every open card while filtering Done text and repositories before its limit", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-board-filters-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = {
      hash: "filters", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1 },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: {}, metadata: { closable: "conveyor:closable" } },
      sources: { github: { type: "github" } }, runners: { codex: { type: "codex" } },
      agents: { worker: { name: "Alice", title: "Backend agent", runner: "codex" }, betaWorker: { name: "Beatrice", title: "Beta agent", runner: "codex" } },
      pipelines: {
        default: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "worker" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] },
        beta: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: [{ id: "implementation", run: { type: "agent", agent: "betaWorker" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] }] },
      },
      repositories: {
        alpha: { source: "github", address: "owner/alpha", folder: root, baseBranch: "main", pipeline: "default", concurrency: 1, systemLabels: [], refinement: { fields: ["Effort"] } },
        beta: { source: "github", address: "owner/beta", folder: root, baseBranch: "main", pipeline: "beta", concurrency: 1, systemLabels: [], refinement: { fields: ["Effort"] } },
      },
    } as unknown as ConveyorConfig;
    for (const id of ["alpha", "beta"]) store.upsertRepository({ id, configName: id, source: "github", address: `owner/${id}`, folder: root, configHash: config.hash });
    const add = (id: string, repositoryId: "alpha" | "beta", number: number, state: "open" | "closed", title: string, updatedAt: string) => {
      store.upsertIssue({ id, repositoryId, sourceNumber: number, sourceUrl: `https://github.com/owner/${repositoryId}/issues/${number}`, title, body: "private body phrase", sourceState: state, sourceStateReason: state === "closed" ? "done" : null, labels: ["conveyor", "conveyor:implementation", "backend"], sourceUpdatedAt: updatedAt, issueType: "Feature" });
      store.setIssueMetadata(id, { fields: { Effort: "Large" } });
      store.setIssueProjection(id, { stage: "implementation", state: state === "closed" ? "done" : "active", warning: null });
      store.setStageState({ issueId: id, stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
    };
    for (let index = 1; index <= 21; index += 1) add(`open-${index}`, index % 2 ? "alpha" : "beta", index, "open", `Open ${index}`, "2026-10-01T00:00:00Z");
    add("target", "alpha", 245, "closed", "Needle title", "2026-09-01T00:00:00Z");
    for (let index = 1; index <= 21; index += 1) add(`done-${index}`, "beta", 300 + index, "closed", `Recent ${index}`, `2026-10-${String(index).padStart(2, "0")}T00:00:00Z`);
    const service = new ConveyorService(config, store, {} as never);
    const all = dashboardViews(service).dashboard("csrf");
    expect(all.stages[0]?.issues).toHaveLength(21);
    expect(all.stages[0]?.totalPages).toBe(1);
    expect((all.stages[0]?.issues.find((issue) => issue.repository === "alpha")?.searchActors ?? []).map((actor) => actor.name)).toEqual(["Alice"]);
    expect((all.stages[0]?.issues.find((issue) => issue.repository === "beta")?.searchActors ?? []).map((actor) => actor.name)).toEqual(["Beatrice"]);
    expect(all.done.issues.map((issue) => issue.id)).not.toContain("target");
    const cardCosts = spyOn(store, "costSummary");
    const beforeHistory = dashboardViews(service).dashboard("csrf");
    const cardsBeforeHistory = cardCosts.mock.calls.length;
    const visibleDoneBeforeHistory = beforeHistory.done.issues.map((issue) => issue.id);
    for (let index = 1; index <= 350; index += 1) {
      add(`history-${index}`, "beta", 1_000 + index, "closed", `Archived ${index}`, "2025-01-01T00:00:00Z");
    }
    const afterHistory = dashboardViews(service).dashboard("csrf");
    // Done history affects its count, but not the bounded card work or open-board projections.
    expect(afterHistory.done.totalIssues).toBe(beforeHistory.done.totalIssues + 350);
    expect(afterHistory.done.issues.map((issue) => issue.id)).toEqual(visibleDoneBeforeHistory);
    expect(afterHistory.counts).toEqual(beforeHistory.counts);
    expect(afterHistory.attention.totalIssues).toBe(beforeHistory.attention.totalIssues);
    expect(afterHistory.repositories.map(({ id, backlog, stages, done }) => ({ id, backlog, stages, done: id === "beta" ? done - 350 : done })))
      .toEqual(beforeHistory.repositories.map(({ id, backlog, stages, done }) => ({ id, backlog, stages, done })));
    expect(cardCosts.mock.calls.length - cardsBeforeHistory).toBe(cardsBeforeHistory);
    const filters = (q: string, repositoryIds: string[]) => ({ view: "board" as const, repositoryId: null, column: null, page: 1, doneLimit: 20, runId: null, issueId: null, q, repositoryIds, state: null });
    const byNumber = dashboardViews(service).dashboard("csrf", filters("#245", []));
    expect(byNumber.done.issues.map((issue) => issue.id)).toEqual(["target"]);
    const byFieldsAndAgent = dashboardViews(service).dashboard("csrf", filters("BACKEND feature large alice", ["alpha"]));
    expect(byFieldsAndAgent.done.issues.map((issue) => issue.id)).toEqual(["target"]);
    expect(dashboardViews(service).dashboard("csrf", filters("private body phrase", [])).done.totalIssues).toBe(0);
    // The database count uses the same literal search and enrollment predicates as the rendered
    // Done cards. In particular, closed offboarded relationship stubs are not board items, and
    // SQLite LIKE metacharacters in a user query are ordinary text for the board filter.
    store.upsertIssue({ id: "unlisted", repositoryId: "beta", sourceNumber: 900, sourceUrl: "https://github.com/owner/beta/issues/900", title: "Offboarded history", body: "", sourceState: "closed", sourceStateReason: "done", labels: ["conveyor"], sourceUpdatedAt: "2026-10-03T00:00:00Z" });
    store.setIssueProjection("unlisted", { stage: "implementation", state: "unlisted", warning: null });
    add("literal-query", "beta", 901, "closed", "Literal _% query", "2026-10-03T00:00:00Z");
    add("wildcard-only", "beta", 902, "closed", "Literal AX query", "2026-10-03T00:00:00Z");
    expect(dashboardViews(service).dashboard("csrf").done.totalIssues).toBe(afterHistory.done.totalIssues + 2);
    const literalSearch = dashboardViews(service).dashboard("csrf", filters("literal _%", []));
    expect(literalSearch.done.totalIssues).toBe(1);
    expect(literalSearch.done.issues.map((issue) => issue.id)).toEqual(["literal-query"]);
    // Owner-action work belongs to its panel, not the board filter model.
    expect(byNumber.needsYou).toEqual(all.needsYou);
    store.close();
  });

  describe("worker capacity", () => {
    const facts = (slots: number) => ({ protocol: 2, version: "1.0.0", architecture: "arm64" as const, slots, engine: null, harnesses: {} });
    const workersConfig = (machines: Record<string, unknown> = {}) => ({ listen: "127.0.0.1:0", url: "wss://workers.example.com/worker", heartbeatMs: 15_000, leaseMs: 300_000, machines });

    async function setup(names: string[], withConfig: boolean, machines: Record<string, unknown> = {}) {
      const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-capacity-"));
      temporaryDirectories.push(root);
      const config = dashboardResumeConfig(root);
      const store = await ConveyorStore.open(config.settings.database);
      store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
      for (const n of [31, 32, 33, 34]) {
        store.upsertIssue({ id: `github:owner/my-app#${n}`, repositoryId: "repo", sourceNumber: n, sourceUrl: `https://github.com/owner/my-app/issues/${n}`, title: `Job ${n}`, body: "", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-12-20T00:00:00Z" });
        store.setIssueProjection(`github:owner/my-app#${n}`, { stage: "refinement", state: "active", warning: null });
      }
      const service = new ConveyorService(config, store, {} as never);
      const workers = store.workers();
      for (const name of names) {
        workers.createEnrollment(name, `hash-${name}`, new Date(Date.now() + 60_000).toISOString());
        workers.join(`hash-${name}`, `key-${name}`);
      }
      if (withConfig) Object.assign(config, { workers: workersConfig(machines) });
      const id = (name: string) => workers.list().find((worker) => worker.name === name)!.id;
      const lease = (name: string, n: number) => workers.grantLease(id(name), `job-${n}`, { repositoryId: "repo", itemId: `github:owner/my-app#${n}`, stageId: "verify", stepId: "check" })!;
      return { store, service, workers, id, lease };
    }

    test("counts connected and draining workers out of all listed ones, and their slots and jobs", async () => {
      const { store, service, workers, id, lease } = await setup(["pi", "drain", "gone", "idle"], true, { pi: { repositories: ["repo"], publicRepositories: false, labels: [], slots: 2 } });
      workers.setPresence(id("pi"), "connected", facts(4));
      workers.setPresence(id("drain"), "draining", facts(3));
      workers.setPresence(id("gone"), "connected", facts(8));
      lease("pi", 31); lease("drain", 32); lease("drain", 33); lease("gone", 34);
      workers.setPresence(id("gone"), "lost");
      const view = dashboardViews(service).dashboard("csrf");
      expect(view.workerCapacity).toEqual({ connectedWorkers: 2, totalWorkers: 4, slots: 5, slotsInUse: 3 });
      const counted = view.workers!.filter(({ presence }) => presence !== "lost");
      expect(view.workerCapacity!.slots).toBe(counted.reduce((sum, { slots }) => sum + (slots ?? 0), 0));
      store.close();
    });

    test("never counts lost or never-connected workers, and a drained flag does not change presence", async () => {
      const lost = await setup(["gone", "idle"], true);
      lost.workers.setPresence(lost.id("gone"), "connected", facts(6));
      lost.lease("gone", 31);
      lost.workers.setPresence(lost.id("gone"), "lost");
      expect(dashboardViews(lost.service).dashboard("csrf").workerCapacity).toEqual({ connectedWorkers: 0, totalWorkers: 2, slots: 0, slotsInUse: 0 });
      lost.store.close();
      const drained = await setup(["pi"], true);
      drained.workers.setPresence(drained.id("pi"), "connected", facts(2));
      drained.workers.setDrained(drained.id("pi"), true);
      expect(dashboardViews(drained.service).dashboard("csrf").workerCapacity).toMatchObject({ connectedWorkers: 1, totalWorkers: 1 });
      drained.store.close();
    });

    test("is zero without a joined worker and absent without a workers endpoint", async () => {
      const empty = await setup([], true);
      const view = dashboardViews(empty.service).dashboard("csrf");
      expect(view.workers).toEqual([]);
      expect(view.workerCapacity).toEqual({ connectedWorkers: 0, totalWorkers: 0, slots: 0, slotsInUse: 0 });
      empty.store.close();
      const absent = await setup(["pi"], false);
      const result = dashboardViews(absent.service).dashboard("csrf");
      expect(Object.hasOwn(result, "workers")).toBe(false);
      expect(Object.hasOwn(result, "workerCapacity")).toBe(false);
      absent.store.close();
    });
  });
});

describe("board column order", () => {
  test("columns follow the stage list with skipped stages kept, and ci-gate sits between review and merge across pipelines", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-columns-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const stage = (id: string) => ({ id, run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] });
    const repository = (pipeline: string) => ({ source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline, concurrency: 1, systemLabels: [] });
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done", blocked: "conveyor:blocked" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: {
        delivery: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: ["refinement", "implementation", "review", "merge", "cleanup"].map(stage) },
        "paid-ci-delivery": { successStatuses: ["done"], failureStatuses: ["blocked"], stages: ["refinement", "implementation", "review", "ci-gate", "merge", "cleanup"].map(stage) },
      },
      repositories: { one: repository("delivery"), two: repository("paid-ci-delivery") },
      agents: {},
    } as unknown as ConveyorConfig;
    const model = dashboardViews(new ConveyorService(config, store, {} as never)).dashboard("csrf");
    expect(model.stages.map((column) => column.id)).toEqual(["refinement", "implementation", "review", "ci-gate", "merge", "cleanup"].map((id) => `stage:${id}`));
  });

  test("two repositories on one stages list, one skipping verify, show the same columns in list order", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-columns-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const stage = (id: string) => ({ id, run: { type: "agent", agent: "implementer" }, concurrency: 1, failurePolicies: {}, afterSuccess: [] });
    const repository = (extra: object) => ({ source: "github", address: "owner/repo", folder: root, baseBranch: "main", pipeline: "stages", concurrency: 1, systemLabels: [], ...extra });
    const config = {
      hash: "config-hash", root,
      settings: { artifacts: path.join(root, "artifacts"), workspaces: path.join(root, "workspaces"), runners: 1, labelPrefix: "conveyor" },
      web: { listen: "127.0.0.1:4300" }, sources: { github: { type: "github" } },
      labels: { enrollment: "conveyor", stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done", blocked: "conveyor:blocked" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
      pipelines: { stages: { successStatuses: ["done"], failureStatuses: ["blocked"], stages: ["refinement", "implementation", "verify", "ci-gate", "review", "merge", "cleanup"].map(stage) } },
      repositories: { gated: repository({ overrides: { stages: { "ci-gate": {} } } }), skipping: repository({ overrides: { stages: { verify: { skip: true } } } }) },
      agents: {},
    } as unknown as ConveyorConfig;
    const model = dashboardViews(new ConveyorService(config, store, {} as never)).dashboard("csrf");
    expect(model.stages.map((column) => column.id)).toEqual(["refinement", "implementation", "verify", "ci-gate", "review", "merge", "cleanup"].map((id) => `stage:${id}`));
  });
});

describe("pause eligibility", () => {
  test("flags only open enrolled staged items as pausable and paused items as paused and resumable", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "conveyor-dashboard-pausable-"));
    temporaryDirectories.push(root);
    const store = await ConveyorStore.open(path.join(root, "conveyor.sqlite"));
    const config = dashboardResumeConfig(root);
    store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/my-app", folder: root, configHash: config.hash });
    const add = (id: string, n: number, labels: string[], sourceState: "open" | "closed", stage: string | null, state: string) => {
      store.upsertIssue({
        id, repositoryId: "repo", sourceNumber: n, sourceUrl: `https://example.com/issues/${n}`,
        title: id, body: "", sourceState, labels, sourceUpdatedAt: "2026-10-21T00:00:00Z",
      });
      store.setIssueProjection(id, { stage: stage as never, state: state as never, warning: null });
    };
    add("running", 1, ["conveyor"], "open", "refinement", "active");
    add("queued", 2, ["conveyor"], "open", "refinement", "queued");
    add("paused", 3, ["conveyor", "conveyor:paused"], "open", "refinement", "paused");
    add("backlog", 4, ["conveyor"], "open", null, "queued");
    add("closed", 5, ["conveyor"], "closed", "refinement", "active");
    add("done", 6, ["conveyor"], "open", "refinement", "done");

    const service = new ConveyorService(config, store, {} as never);
    const dashboard = dashboardViews(service).dashboard("csrf");
    const cards = [
      ...dashboard.backlog, ...dashboard.attention.issues, ...dashboard.done.issues,
      ...dashboard.stages.flatMap((stage) => [...stage.issues]),
    ] as Array<{ id: string; pausable: boolean; paused: boolean; resumable: boolean }>;
    const expected: Record<string, { pausable: boolean; paused: boolean; resumable?: boolean }> = {
      running: { pausable: true, paused: false },
      queued: { pausable: true, paused: false },
      paused: { pausable: false, paused: true, resumable: true },
      backlog: { pausable: false, paused: false },
      closed: { pausable: false, paused: false },
      done: { pausable: false, paused: false },
    };
    for (const [id, flags] of Object.entries(expected)) {
      const card = cards.find((c) => c.id === id);
      if (card) expect(card).toMatchObject(flags);
      expect(dashboardViews(service).issueDetails("csrf", id)).toMatchObject(flags);
    }
    expect(cards.find((c) => c.id === "running")).toBeDefined();
    expect(cards.find((c) => c.id === "paused")).toBeDefined();
    store.close();
  });
});
