import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { bwrapUnavailableReason } from "../support/bwrap";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const CRITERIA = "<!-- conveyor:acceptance-criteria:start -->\n- [ ] It works <!-- conveyor:criterion:a -->\n<!-- conveyor:acceptance-criteria:end -->\n";
const unavailable = bwrapUnavailableReason();
if (unavailable) console.warn(`SKIPPED the sandboxed half of the setup-failure retry test: \`bwrap\` is unavailable (${unavailable})`);

/** A real service and stage executor over a real configuration whose only step declares a file that does not exist yet. */
async function setup() {
  const root = await shortTemporaryDirectory("cv-svc-", { visibleInSandbox: true });
  directories.push(root);
  const repositoryPath = path.join(root, "repo");
  const declared = path.join(root, "assets", "data.json");
  // The configuration folder holds nothing a script may be granted: declared files and the repository live beside it.
  await mkdir(repositoryPath);
  await mkdir(path.dirname(declared));
  await mkdir(path.join(root, "config"));
  await writeFile(path.join(root, "config", "worker.md"), "Work.");
  await writeFile(path.join(root, "config", "deploy.ts"), `
await new Response(Bun.stdin.stream()).text();
await Bun.write("ran", "1");
console.log(JSON.stringify({ outcome: "success", summary: "deployed" }));
`);
  await writeFile(path.join(root, "config", "config.yml"), `
settings:
  database: ${root}/state/db.sqlite
  logs: ${root}/state/logs
  workspaces: ${root}/state/workspaces
  artifacts: ${root}/state/artifacts
  retries: { infrastructureAttempts: 2, usageLimitAttempts: unlimited, minBackoff: 20ms, maxBackoff: 40ms }
web: {}
sources: { github: { type: github } }
runners: { codex: { type: codex } }
agents: { worker: { runner: codex, instructions: ./worker.md } }
labels:
  enrollment: conveyor
  stageTemplate: "conveyor:{stage}"
  states: { done: "conveyor:done", blocked: "conveyor:blocked", error: "conveyor:error", needs-intervention: "conveyor:needs-intervention" }
  metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" }
pipelines:
  default:
    stages:
      - id: implementation
        concurrency: 1
        actions:
          - { id: runScript, task: script.run, with: { script: ./deploy.ts, recovery: replay-safe, readableFiles: [${declared}] } }
        exit-gate: [{ id: scriptGate, task: script.succeeded, with: { run: runScript } }]
repositories:
  repo:
    source: github
    address: owner/repo
    folder: ${repositoryPath}
    pipeline: default
`);
  const config = await loadConfig(path.join(root, "config", "config.yml"), createTaskRegistry());
  const store = await ConveyorStore.open(config.settings.database);
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: repositoryPath, configHash: config.hash });
  const labelWrites: string[][] = [];
  const github = {
    async replaceConveyorLabels(_address: string, _number: number, labels: string[]) { labelWrites.push([...labels]); },
    async upsertStatusComment() { return 1; },
    async addComment() { return 1; },
  };
  const service = new ConveyorService(config, store, github as never);
  const internals = service as unknown as Record<string, unknown>;
  internals.updateStatusComment = async () => {};
  internals.schedule = () => {};
  const delays: number[] = [];
  internals.retryLater = (_issueId: string, delayMs: number) => { delays.push(delayMs); };
  store.upsertIssue({
    id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Feature", body: CRITERIA,
    sourceState: "open", labels: ["conveyor", "conveyor:implementation"], sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
  store.setQueueRank("issue", store.nextQueueRank());
  store.setStageState({ issueId: "issue", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: config.hash });
  store.activateEnrollment("issue");
  const execute = () =>
    (internals.execute as (i: StoredIssue, s: AbortSignal) => Promise<void>).call(service, store.getIssue("issue")!, new AbortController().signal);
  return { service, store, labelWrites, delays, execute, declared, repositoryPath };
}

describe("a sandbox setup failure in a real stage", () => {
  test("AC-13.1 AC-14.1: the bounded infrastructure retry applies, no result is recorded, and a later good run records one", async () => {
    const { service, store, labelWrites, delays, execute, declared, repositoryPath } = await setup();
    // The backoff timer's resume: the stage is ready to run again.
    const resume = () => store.setStageState({ issueId: "issue", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: store.getStageState("issue")!.configHash });
    const results = () => Object.keys(store.executions().getContext("issue")?.context.script?.results ?? {});
    try {
      await execute();
      expect(delays).toEqual([20]);
      expect(store.getIssue("issue")).toMatchObject({ projectedState: "active", projectedStage: "implementation" });
      expect(store.getIssue("issue")?.warning).toContain("will retry");
      expect(store.getIssue("issue")?.warning).toContain("data.json");
      expect(results()).toEqual([]);
      resume();
      await execute();
      expect(delays).toEqual([20, 40]);
      expect(results()).toEqual([]);
      resume();
      await execute();
      expect(delays).toEqual([20, 40]);
      expect(labelWrites).toEqual([["conveyor", "conveyor:error", "conveyor:implementation"]]);
      const notes = store.listConversationMessages("issue").map((message) => message.message);
      expect(notes).toEqual([expect.stringContaining("stopped after 3 failed attempts")]);
      expect(notes[0]).toContain("data.json");
      expect(store.getIssue("issue")?.projectedState).not.toBe("waiting");
      expect(results()).toEqual([]);
      expect(existsSync(path.join(repositoryPath, "ran"))).toBe(false);
      if (unavailable) return;

      await writeFile(declared, "{}");
      store.setIssueProjection("issue", { stage: "implementation", state: "active", warning: null });
      resume();
      await execute();
      expect(results()).toEqual(["runScript"]);
      expect(store.executions().getContext("issue")?.context.script?.results.runScript).toMatchObject({ passed: true, summary: "deployed" });
      expect(existsSync(path.join(repositoryPath, "ran"))).toBe(true);
    } finally {
      await service.close();
    }
  });
});
