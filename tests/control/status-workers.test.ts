import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { CommandBus } from "../../src/commands/bus";
import { runCli } from "../../src/cli/main";
import type { ConveyorConfig } from "../../src/config/load";
import type { ControlSources } from "../../src/app/control-sources";
import { createControlHandler, serveControlSocket, status } from "../../src/control/server";
import { createOperatorMcpHandler, OPERATOR_MCP_PATH } from "../../src/operator-mcp/server";
import { hashOperatorToken, newOperatorToken } from "../../src/operator-mcp/tokens";
import { hashEnrollmentToken, newEnrollmentToken } from "../../src/worker/identity";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { workerWorld } from "../support/worker-world";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const INFO = { home: "h", config: "c", logs: "l", database: "d", dashboardUrl: "u", startedAt: "2026-10-06T10:00:00.000Z", supervised: false } as never;

/** A real store, a real coordinator and a control socket; only the running-work input is given. */
async function world() {
  const home = await shortTemporaryDirectory("conveyor-status-workers-", { socketPath: "run/control.sock" });
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const base = await workerWorld(cleanups);
  const { store, coordinator } = base;
  const running: Array<{ issueId: string; repositoryId: string; stageId: string }> = [];
  const unused = (): never => { throw new Error("not used by status"); };
  const sources: ControlSources = {
    config: { settings: { artifacts: "a", runners: 2 }, hash: "h" } as ConveyorConfig,
    store,
    commands: new CommandBus(store.events()),
    isReady: () => true,
    startupStatus: () => ({ state: "ready", repository: null, phase: null }),
    draining: () => null,
    githubOutage: () => null,
    activeWork: () => ({ items: running, steering: 0 }),
    githubCallReport: unused,
    itemNow: () => null,
    waitingReason: () => null,
    hasRunningAgent: () => false,
    canResumeRollupParent: () => false,
    canRetryIssue: () => false,
    retryTargetStage: () => null,
    createIssue: unused,
    drain: unused,
    resumeAdmission: () => false,
  };
  store.upsertRepository({ id: "app", configName: "app", source: "github", address: "owner/app", folder: home, configHash: "h" });
  const worker = (name: string) => {
    const token = newEnrollmentToken();
    store.workers().createEnrollment(name, hashEnrollmentToken(token), new Date(Date.now() + 60_000).toISOString());
    return store.workers().join(hashEnrollmentToken(token), `key-${name}`)!.id;
  };
  const item = (number: number, stageId: string) => {
    const id = `issue-${number}`;
    store.upsertIssue({ id, repositoryId: "app", sourceNumber: number, sourceUrl: `https://x/${number}`, title: `Item ${number}`, body: "", sourceState: "open", sourceStateReason: null, labels: [], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
    running.push({ issueId: id, repositoryId: "app", stageId });
    return id;
  };
  const lease = (workerId: string, issueId: string, stageId: string) =>
    store.workers().grantLease(workerId, `job-${issueId}-${stageId}`, { repositoryId: "app", itemId: issueId, stageId, stepId: "build" })!;
  const serve = async (workers: boolean) => {
    const socket = path.join(home, "run/control.sock");
    const server = await serveControlSocket(socket, createControlHandler(sources, INFO, workers ? { workers: coordinator } : {}));
    cleanups.push(() => server.stop());
    const cli = async (...argv: string[]) => {
      const out: string[] = [];
      const code = await runCli([...argv, "--home", home], { out: (text) => out.push(text), err: () => {}, environment: {}, interactive: false });
      return { code, out: out.join("\n") };
    };
    return cli;
  };
  return { store, coordinator, sources, worker, item, lease, serve };
}

const lines = (output: string) => output.split("\n");

describe("conveyor status with workers", () => {
  test("AC-1.1 a step on a worker ends with ' on <worker>'", async () => {
    const w = await world();
    const pi = w.worker("pi");
    w.lease(pi, w.item(1, "implementation"), "implementation");
    const { code, out } = await (await w.serve(true))("status");
    expect(code).toBe(0);
    expect(lines(out)).toContain("  running app:1 implementation on pi");
    expect(out).toContain("Runners: 1 of 2 busy");
  });

  test("AC-1.2 each step is matched to its own worker", async () => {
    const w = await world();
    const pi = w.worker("pi");
    const arm = w.worker("arm");
    w.lease(arm, w.item(1, "implementation"), "implementation");
    w.lease(pi, w.item(2, "verification"), "verification");
    const out = (await (await w.serve(true))("status")).out;
    expect(lines(out)).toContain("  running app:1 implementation on arm");
    expect(lines(out)).toContain("  running app:2 verification on pi");
  });

  test("AC-2.1 a step on the coordinator ends with ' here'", async () => {
    const w = await world();
    w.worker("pi");
    w.item(1, "implementation");
    expect(lines((await (await w.serve(true))("status")).out)).toContain("  running app:1 implementation here");
  });

  test("AC-2.2 an ended lease does not keep the step on the worker", async () => {
    const w = await world();
    const pi = w.worker("pi");
    const lease = w.lease(pi, w.item(1, "implementation"), "implementation");
    w.store.workers().endLease(pi, lease.id, "released");
    const out = (await (await w.serve(true))("status")).out;
    expect(lines(out)).toContain("  running app:1 implementation here");
    expect(out).not.toContain(" on pi");
  });

  test("AC-3.1 without a workers endpoint the running lines are unchanged", async () => {
    const w = await world();
    const pi = w.worker("pi");
    w.lease(pi, w.item(1, "implementation"), "implementation");
    const out = (await (await w.serve(false))("status")).out;
    expect(out).toMatch(/^  running app:1 implementation$/m);
  });

  test("AC-4.1 --json carries the worker's name in each active entry", async () => {
    const w = await world();
    const pi = w.worker("pi");
    const arm = w.worker("arm");
    w.lease(arm, w.item(1, "implementation"), "implementation");
    w.lease(pi, w.item(2, "verification"), "verification");
    const { out } = await (await w.serve(true))("status", "--json");
    expect(JSON.parse(out).service.active).toEqual([
      { item: "app:1", stage: "implementation", worker: "arm" },
      { item: "app:2", stage: "verification", worker: "pi" },
    ]);
  });

  test("AC-5.1 a coordinator step has worker null, present as a key", async () => {
    const w = await world();
    const pi = w.worker("pi");
    w.item(1, "implementation");
    w.lease(pi, w.item(2, "verification"), "verification");
    const { out } = await (await w.serve(true))("status", "--json");
    const active = JSON.parse(out).service.active as Array<Record<string, unknown>>;
    expect("worker" in active[0]!).toBe(true);
    expect(active[0]!.worker).toBeNull();
    expect(active[1]!.worker).toBe("pi");
  });

  test("AC-6.1 without a workers endpoint the active entries have no worker field", async () => {
    const w = await world();
    const pi = w.worker("pi");
    w.lease(pi, w.item(1, "implementation"), "implementation");
    const { out } = await (await w.serve(false))("status", "--json");
    const active = JSON.parse(out).service.active as Array<Record<string, unknown>>;
    expect(active).toStrictEqual([{ item: "app:1", stage: "implementation" }]);
    expect("worker" in active[0]!).toBe(false);
  });

  test("AC-7.1 GET /v1/status returns the worker field only with a workers hook", async () => {
    const w = await world();
    const pi = w.worker("pi");
    w.lease(pi, w.item(1, "implementation"), "implementation");
    w.item(2, "verification");
    const withHook = createControlHandler(w.sources, INFO, { workers: w.coordinator });
    const without = createControlHandler(w.sources, INFO, {});
    const a = await (await withHook(new Request("http://x/v1/status"))).json() as { active: unknown[] };
    const b = await (await without(new Request("http://x/v1/status"))).json() as { active: Array<Record<string, unknown>> };
    expect(a.active).toEqual([
      { item: "app:1", stage: "implementation", worker: "pi" },
      { item: "app:2", stage: "verification", worker: null },
    ]);
    expect(b.active.map((entry) => "worker" in entry)).toEqual([false, false]);
  });

  test("AC-7.2 the operator MCP conveyor_status returns the same active entries", async () => {
    const w = await world();
    const pi = w.worker("pi");
    w.lease(pi, w.item(1, "implementation"), "implementation");
    w.item(2, "verification");
    // Built as serve.ts builds it: the coordinator is read lazily, after the facade exists.
    let workers: typeof w.coordinator | undefined;
    const token = newOperatorToken();
    const handler = createOperatorMcpHandler({
      facade: { store: w.store, status: () => status(w.sources, INFO, () => workers), waitingReason: () => null, findItem: () => null, createIssue: () => { throw new Error("unused"); }, dispatch: () => { throw new Error("unused"); } } as never,
      tokenIsActive: (hash) => hash === hashOperatorToken(token),
    });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
    cleanups.push(() => void server.stop(true));
    workers = w.coordinator;
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(OPERATOR_MCP_PATH, server.url.href), { requestInit: { headers: { authorization: `Bearer ${token}` } } }) as Parameters<Client["connect"]>[0]);
    try {
      const result = await client.callTool({ name: "conveyor_status", arguments: {} });
      const payload = JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as { active: unknown[] };
      const route = await (await createControlHandler(w.sources, INFO, { workers: w.coordinator })(new Request("http://x/v1/status"))).json() as { active: unknown[] };
      expect(payload.active).toEqual([
        { item: "app:1", stage: "implementation", worker: "pi" },
        { item: "app:2", stage: "verification", worker: null },
      ]);
      expect(payload.active).toEqual(route.active);
    } finally {
      await client.close();
    }
  });
});
