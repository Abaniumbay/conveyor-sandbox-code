import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { InfrastructureError } from "../../src/tasks/contract";
import { IssueExecutor } from "../../src/app/issue-executor";
import { ConveyorService } from "../../src/app/service";
import { deliveryWorld } from "../support/delivery-world";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-infra-retry-"));
  directories.push(root);
  const repositoryPath = path.join(root, "repo");
  await mkdir(repositoryPath);
  await writeFile(path.join(root, "instructions.md"), "Work.");
  await writeFile(path.join(root, "config.yml"), `
settings:
  database: ${root}/db.sqlite
  logs: ${root}/logs
  workspaces: ${root}/workspaces
  artifacts: ${root}/artifacts
  retries: { infrastructureAttempts: 2, usageLimitAttempts: unlimited, minBackoff: 1s, maxBackoff: 4s }
web: {}
sources: { github: { type: github } }
runners: { codex: { type: codex } }
agents: { worker: { runner: codex, instructions: ./instructions.md } }
checks: {}
labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error", needs-intervention: "conveyor:needs-intervention" }
  metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }
pipelines:
  default:
    successStatuses: [done]
    failureStatuses: [blocked, error]
    stages:
      - id: implementation
        run: { agent: worker }
        concurrency: 1
repositories:
  repo:
    source: github
    address: owner/repo
    folder: ${repositoryPath}
    pipeline: default
`);
  const config = await loadConfig(path.join(root, "config.yml"));
  const store = await ConveyorStore.open(config.settings.database);
  const labels: string[][] = [];
  const github = {
    async replaceConveyorLabels(_address: string, _number: number, next: readonly string[]) { labels.push([...next]); },
  };
  const service = new ConveyorService(config, store, github as never);
  const internals = service as unknown as Record<string, unknown>;
  internals.updateStatusComment = async () => {};
  internals.schedule = () => {};
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: repositoryPath, configHash: config.hash });
  store.upsertIssue({
    id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Feature", body: "",
    sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
  store.setStageState({ issueId: "issue", stageId: "implementation", status: "error", feedbackCycle: 0, configHash: config.hash });
  const execute = (issue: StoredIssue) =>
    (internals.execute as (i: StoredIssue, s: AbortSignal) => Promise<void>).call(service, issue, new AbortController().signal);
  return { service, store, labels, execute, internals };
}

describe("infrastructure failures", () => {
  test("back off, then stop the item as error with the reason once the attempts are used up", async () => {
    const { service, store, labels, execute, internals } = await setup();
    const delays: number[] = [];
    internals.retryLater = (_issueId: string, delayMs: number) => { delays.push(delayMs); };
    const spy = spyOn(IssueExecutor.prototype, "execute").mockRejectedValue(new Error("conversation message must not exceed 4000 characters"));
    try {
      await execute(store.getIssue("issue")!);
      await execute(store.getIssue("issue")!);
      expect(delays).toEqual([1_000, 2_000]);
      expect(labels).toEqual([]);
      await execute(store.getIssue("issue")!);
      expect(delays).toEqual([1_000, 2_000]);
      expect(labels).toEqual([["conveyor", "conveyor:error", "conveyor:implementation"]]);
      const notes = store.listConversationMessages("issue").map((message) => message.message);
      expect(notes).toEqual([expect.stringContaining("stopped after 3 failed attempts")]);
      expect(notes[0]).toContain("conversation message must not exceed 4000 characters");
    } finally {
      spy.mockRestore();
      await service.close();
    }
  });

  test("an item whose context cannot fit stops as error on the first failed save, without retry, and the note names the key and the setting", async () => {
    // Same limit, two different largest keys: the base context's "repository", and an oversized agent summary's "agent".
    for (const [summary, key] of [[undefined, "repository"], ["x".repeat(3_000), "agent"]] as const) {
      const world = await deliveryWorld({ ...(summary === undefined ? {} : { agentSummary: summary }), settings: { history: { contextSummaryBytes: 1_000 } } });
      try {
        await world.step();
        expect(world.labelWrites).toHaveLength(1);
        expect(world.labelWrites[0]).toContain("conveyor:error");
        expect(world.store.getIssue("issue")!.warning ?? "").not.toContain("will retry");
        const notes = world.store.listConversationMessages("issue").map((message) => message.message);
        const note = notes.filter((message) => message.includes("settings.history.contextSummaryBytes"));
        expect(note).toHaveLength(1);
        expect(note[0]).toMatch(new RegExp(`is \\d+ bytes, over the 1000 byte limit; largest key is "${key}"`));
        expect(note[0]).toContain("Raise settings.history.contextSummaryBytes");
        expect(note[0]).not.toContain("failed attempts");
        await world.step();
        expect(world.labelWrites).toHaveLength(1);
      } finally {
        await world.close();
      }
    }
  });

  test("a failed label write of the context-size stop is retried without running the stage again", async () => {
    let failures = 1;
    const world = await deliveryWorld({
      settings: { history: { contextSummaryBytes: 400 }, retries: { minBackoff: "10ms", maxBackoff: "20ms" } },
      onGithubCall: (method) => { if (method === "replaceConveyorLabels" && failures-- > 0) throw new Error("label write refused"); },
    });
    try {
      await world.step();
      expect(world.labelWrites).toEqual([]);
      const runs = world.agentRuns.length;
      const deadline = Date.now() + 5_000;
      while (world.labelWrites.length === 0 && Date.now() < deadline) await Bun.sleep(20);
      expect(world.labelWrites).toHaveLength(1);
      expect(world.labelWrites[0]).toContain("conveyor:error");
      expect(world.agentRuns).toHaveLength(runs);
    } finally {
      await world.close();
    }
  });

  test("a plain failure keeps the retry backoff and stops only when the attempts are used up", async () => {
    const world = await deliveryWorld({ agentFailure: new Error("runner crashed") });
    try {
      const attempts = world.config.settings.retries.infrastructureAttempts;
      const warnings: string[] = [];
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        await world.step();
        warnings.push(world.store.getIssue("issue")!.warning ?? "");
        expect(world.labelWrites).toEqual([]);
        world.store.setStageState({ issueId: "issue", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
      }
      expect(warnings[0]).toContain("will retry in 30 seconds");
      expect(warnings[1]).toContain("will retry in 1 minute");
      await world.step();
      expect(world.labelWrites.at(-1)).toContain("conveyor:error");
      expect(world.store.listConversationMessages("issue").at(-1)!.message).toContain("failed attempts: runner crashed");
    } finally {
      await world.close();
    }
  });

  test("a sandbox setup failure is retried like other infrastructure failures and the stop reason names the sandbox error", async () => {
    const error = new InfrastructureError("Codex sandbox could not start commands: bwrap: No permissions to create a new namespace");
    const world = await deliveryWorld({ agentFailure: error });
    try {
      const attempts = world.config.settings.retries.infrastructureAttempts;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        await world.step();
        expect(world.store.getIssue("issue")!.warning).toContain("will retry");
        expect(world.labelWrites).toEqual([]);
        // The backoff timer's resume: the stage is ready to run again.
        world.store.setStageState({ issueId: "issue", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: world.config.hash });
      }
      await world.step();
      expect(world.agentRuns.length).toBeGreaterThan(0);
      expect(world.labelWrites.at(-1)).toContain("conveyor:error");
      const notes = world.store.listConversationMessages("issue").map((message) => message.message);
      expect(notes.at(-1)).toContain("bwrap: No permissions to create a new namespace");
    } finally {
      await world.close();
    }
  });

  test("a success resets the count", async () => {
    const { service, store, execute, internals } = await setup();
    const delays: number[] = [];
    internals.retryLater = (_issueId: string, delayMs: number) => { delays.push(delayMs); };
    internals.reconcileRepository = async () => {};
    const spy = spyOn(IssueExecutor.prototype, "execute").mockRejectedValueOnce(new Error("boom"));
    try {
      await execute(store.getIssue("issue")!);
      spy.mockResolvedValueOnce({ kind: "parked", stageId: "implementation", reason: "pending", wakeAt: null });
      await execute(store.getIssue("issue")!);
      spy.mockRejectedValueOnce(new Error("boom"));
      await execute(store.getIssue("issue")!);
      expect(delays).toEqual([1_000, 1_000]);
    } finally {
      spy.mockRestore();
      await service.close();
    }
  });
});
