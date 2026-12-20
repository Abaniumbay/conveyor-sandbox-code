import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { loadConfig } from "../../src/config/load";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const directories: string[] = [];
const originalPath = process.env.PATH;
afterEach(async () => {
  process.env.PATH = originalPath;
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const CRITERIA = "<!-- conveyor:acceptance-criteria:start -->\n- [ ] It works <!-- conveyor:criterion:a -->\n<!-- conveyor:acceptance-criteria:end -->\n";

/** A real service and stage executor over a configuration whose image step runs through a fake docker whose first pull fails. */
async function setup() {
  const root = await shortTemporaryDirectory("cv-svc-", { visibleInSandbox: true });
  directories.push(root);
  const repositoryPath = path.join(root, "repo");
  // The configuration folder holds nothing a script may be granted: declared files and the repository live beside it.
  await mkdir(repositoryPath);
  await mkdir(path.join(root, "config"));
  await writeFile(path.join(root, "config", "worker.md"), "Work.");
  await writeFile(path.join(root, "config", "deploy.ts"), "// runs in the container\n");
  // The fake docker: the image is never local, the first pull fails, and `run` answers with a result.
  const bin = path.join(root, "bin");
  await mkdir(bin);
  await writeFile(path.join(bin, "docker"), `#!/bin/sh
echo "$*" >> "${root}/docker.log"
case "$1" in
  info) echo '["name=seccomp"]' ;;
  image) echo "no such image" >&2; exit 1 ;;
  pull) if [ -f "${root}/pulled" ]; then exit 0; fi; : > "${root}/pulled"; echo "registry unreachable" >&2; exit 1 ;;
  rm) echo "Error: No such container: $2" >&2; exit 1 ;;
  run) cat > /dev/null; echo '{"outcome":"success","summary":"in the container"}' ;;
esac
`);
  await chmod(path.join(bin, "docker"), 0o755);
  process.env.PATH = `${bin}:${originalPath}`;
  await writeFile(path.join(root, "config", "config.yml"), `
settings:
  database: ${root}/state/db.sqlite
  logs: ${root}/state/logs
  workspaces: ${root}/state/workspaces
  artifacts: ${root}/state/artifacts
  image: { reference: example.com/app:1 }
  containerRuntime: { engine: docker }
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
          - { id: runScript, task: script.run, with: { script: ./deploy.ts, recovery: replay-safe } }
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
  return { service, store, delays, execute, root };
}

describe("a container setup failure in a real stage", () => {
  test("AC-6.4: the infrastructure retry applies, the first attempt records no result, and the next records the container's", async () => {
    const { service, store, delays, execute, root } = await setup();
    const results = () => Object.keys(store.executions().getContext("issue")?.context.script?.results ?? {});
    try {
      await execute();
      expect(delays).toEqual([20]);
      expect(store.getIssue("issue")).toMatchObject({ projectedState: "active", projectedStage: "implementation" });
      expect(store.getIssue("issue")?.warning).toContain("will retry");
      expect(store.getIssue("issue")?.warning).toContain("registry unreachable");
      expect(results()).toEqual([]);
      // The backoff timer's resume: the stage is ready to run again.
      store.setStageState({ issueId: "issue", stageId: "implementation", status: "ready", feedbackCycle: 0, configHash: store.getStageState("issue")!.configHash });
      await execute();
      expect(results()).toEqual(["runScript"]);
      expect(store.executions().getContext("issue")?.context.script?.results.runScript).toMatchObject({ passed: true, summary: "in the container" });
      const log = (await Bun.file(path.join(root, "docker.log")).text()).split("\n");
      expect(log.filter((line) => line.startsWith("run "))).toHaveLength(1);
    } finally {
      await service.close();
    }
  });
});
