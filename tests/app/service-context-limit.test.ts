import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorService } from "../../src/app/service";
import { CodeHostRegistry } from "../../src/codehost/registry";
import type { ConveyorConfig } from "../../src/config/load";
import { configSchema } from "../../src/config/schema";
import type { TaskContext } from "../../src/tasks/context";

const directories: string[] = [];
const services: ConveyorService[] = [];

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function config(root: string, history: { contextSummaryBytes: number } | undefined): ConveyorConfig {
  const parsed = configSchema.parse({
    settings: {
      database: path.join(root, "conveyor.sqlite"),
      logs: path.join(root, "logs"),
      artifacts: path.join(root, "artifacts"),
      workspaces: path.join(root, "workspaces"),
      runners: 1,
      ...(history ? { history } : {}),
    },
    sources: { github: { type: "github" } },
    labels: {
      enrollment: "conveyor",
      stageTemplate: "conveyor:{stage}",
      states: {},
      metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" },
    },
    pipelines: {
      default: {
        successStatuses: ["done"],
        failureStatuses: ["blocked"],
        stages: [{ id: "implementation", concurrency: 1, actions: [], "exit-gate": [{ id: "acknowledge", task: "item.followUps", manual: true }] }],
      },
    },
    repositories: {
      app: { source: "github", address: "owner/my-app", folder: root, pipeline: "default" },
    },
    agents: {},
  });
  return { ...parsed, hash: "context-limit-test", root, plans: [] };
}

/** Starts a service with the given history settings and an item whose context can be saved. */
async function startService(history?: { contextSummaryBytes: number }): Promise<ConveyorService> {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-context-limit-"));
  directories.push(root);
  const itemSource = {};
  const service = await ConveyorService.create(config(root, history), itemSource as never, { codeHosts: new CodeHostRegistry() });
  services.push(service);
  service.store.upsertRepository({
    id: "repo-1", configName: "app", source: "github", address: "owner/my-app", folder: root, configHash: "context-limit-test",
  });
  service.store.upsertIssue({
    id: "issue-1", repositoryId: "repo-1", sourceNumber: 1, sourceUrl: "https://example.com/1", title: "T", body: "B",
    sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
  });
  return service;
}

/** A stage context whose JSON takes exactly `bytes` UTF-8 bytes. */
function contextOf(bytes: number): TaskContext {
  const build = (summary: string): TaskContext => ({
    schemaVersion: 1,
    configHash: "context-limit-test",
    run: {
      stage: "implementation", stageEpoch: 0, attempt: 1, maxAttempts: 3, taskInstanceId: "t1",
      enteredAt: "2026-01-01T00:00:00.000Z", feedback: null,
    },
    repository: { id: "repo-1", address: "owner/my-app", folder: "/srv/my-app", baseBranch: "main", ciMode: "required", systemLabels: [] },
    item: {
      id: "issue-1", number: 1, title: "T", url: "u", labels: [], state: "open",
      criteria: [], children: [], dependencies: [], systemLabels: [],
    },
    checkpoints: { ciPassed: null, reviewPassed: null },
    agent: { agentId: "a", status: "s", summary, reason: null, sessionId: null, runId: "r" },
  });
  const context = build("x".repeat(bytes - Buffer.byteLength(JSON.stringify(build("")))));
  expect(Buffer.byteLength(JSON.stringify(context))).toBe(bytes);
  return context;
}

function save(service: ConveyorService, context: TaskContext): number {
  return service.store.executions().saveContext("issue-1", context, { stage: "implementation", taskInstanceId: "t1", expectedEpoch: 0 });
}

describe("stage context limit", () => {
  test("a configured limit above the default lets the service save a context over 65,536 bytes", async () => {
    const service = await startService({ contextSummaryBytes: 262144 });
    expect(save(service, contextOf(65_537))).toBe(1);
    expect(service.store.executions().getContext("issue-1")?.version).toBe(1);
  });

  test("a configured limit below the default accepts a context of exactly that size", async () => {
    const service = await startService({ contextSummaryBytes: 32768 });
    expect(save(service, contextOf(32_768))).toBe(1);
  });

  test("a configured limit below the default rejects a context one byte over it", async () => {
    const service = await startService({ contextSummaryBytes: 32768 });
    expect(() => save(service, contextOf(32_769))).toThrow(/over the 32768 byte limit/);
    expect(service.store.executions().getContext("issue-1")).toBeNull();
  });

  test("a rejection names the configured limit", async () => {
    const service = await startService({ contextSummaryBytes: 40000 });
    expect(() => save(service, contextOf(40_001))).toThrow("Context for issue-1 is 40001 bytes, over the 40000 byte limit");
  });

  test("without the setting the service accepts a context of exactly 65,536 bytes", async () => {
    const service = await startService();
    expect(save(service, contextOf(65_536))).toBe(1);
  });

  test("without the setting the service rejects a context of 65,537 bytes", async () => {
    const service = await startService();
    expect(() => save(service, contextOf(65_537))).toThrow(/over the 65536 byte limit/);
  });
});
