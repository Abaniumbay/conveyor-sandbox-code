import { afterEach, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import type { ControlSources } from "../../src/app/control-sources";
import { status } from "../../src/control/server";
import { ConveyorStore } from "../../src/db/store";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

import { createOperatorMcpHandler, OPERATOR_MCP_PATH } from "../../src/operator-mcp/server";
import { defineOperatorTool, type OperatorReadStore } from "../../src/operator-mcp/tool";
import { OPERATOR_TOOLS } from "../../src/operator-mcp/registry";
import { hashOperatorToken, newOperatorToken } from "../../src/operator-mcp/tokens";
import { createWebAuth, hashPassword } from "../../src/web/auth";
import { createWebHandler } from "../../src/web/server";

const STATUS = { ready: true, draining: false, openQuestions: 2 };
const active = new Set<string>();
const stops: Array<() => void> = [];
afterEach(() => {
  active.clear();
  for (const stop of stops.splice(0)) stop();
});

function facade(store: OperatorReadStore = {} as OperatorReadStore) {
  return { store, status: () => STATUS, waitingReason: () => null, findItem: () => null, createIssue: () => { throw new Error("unused"); }, dispatch: () => { throw new Error("no commands in this test"); } };
}

function listen(handler: (request: Request) => Promise<Response>): string {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: handler });
  stops.push(() => void server.stop(true));
  return server.url.href;
}

const call = (url: string, authorization: string | null, name: string) => fetch(new URL(OPERATOR_MCP_PATH, url), {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(authorization === null ? {} : { authorization }) },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
});

describe("operator MCP endpoint", () => {
  test("the registry ships conveyor_status", () => {
    expect(OPERATOR_TOOLS.map((tool) => tool.name)).toContain("conveyor_status");
  });

  test("a valid token lists tools and calls conveyor_status over real HTTP", async () => {
    const token = newOperatorToken();
    const url = listen(createOperatorMcpHandler({ facade: facade(), tokenIsActive: (hash) => hash === hashOperatorToken(token) }));
    const client = new Client({ name: "test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(OPERATOR_MCP_PATH, url), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
    // The SDK's class declares an optional sessionId that exactOptionalPropertyTypes rejects for Transport.
    await client.connect(transport as Parameters<Client["connect"]>[0]);
    try {
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("conveyor_status");
      const result = await client.callTool({ name: "conveyor_status", arguments: {} });
      expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toEqual(STATUS);
    } finally {
      await client.close();
    }
  });

  test("conveyor_status carries the same on field as GET /v1/status (AC-6.2)", async () => {
    const home = await shortTemporaryDirectory("conveyor-mcp-status-");
    const store = await ConveyorStore.open(path.join(home, "conveyor.sqlite"));
    stops.push(() => { store.close(); void rm(home, { recursive: true, force: true }); });
    store.upsertRepository({ id: "app", configName: "app", source: "github", address: "owner/app", folder: home, configHash: "h" });
    for (const number of [1, 2]) {
      store.upsertIssue({ id: `issue-${number}`, repositoryId: "app", sourceNumber: number, sourceUrl: `https://example.com/${number}`, title: `Item ${number}`, body: "", sourceState: "open", sourceStateReason: null, labels: [], sourceUpdatedAt: "2026-10-01T00:00:00Z" });
    }
    store.workers().createEnrollment("build-box", "hash", "2999-01-01T00:00:00.000Z");
    const worker = store.workers().join("hash", "key")!;
    store.workers().grantLease(worker.id, "job-1", { repositoryId: "app", itemId: "issue-1", stageId: "implementation", stepId: "build" });
    const sources = {
      store,
      config: { hash: "h", settings: { artifacts: home, runners: 2 }, workers: { url: "wss://conveyor.example.com/worker", listen: "127.0.0.1:7789" } },
      activeWork: () => ({ items: ["issue-1", "issue-2"].map((issueId) => ({ issueId, repositoryId: "app", stageId: "implementation" })), steering: 0 }),
      githubOutage: () => null, isReady: () => true, startupStatus: () => ({ state: "ready" }), draining: () => null,
    } as unknown as ControlSources;
    const info = { home, config: "c", logs: "l", database: "d", dashboardUrl: "http://127.0.0.1:7788/", startedAt: "2026-10-06T10:00:00.000Z", supervised: false };
    const token = newOperatorToken();
    const url = listen(createOperatorMcpHandler({ facade: { ...facade(), status: () => status(sources, info) } as never, tokenIsActive: (hash) => hash === hashOperatorToken(token) }));
    const client = new Client({ name: "test", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(OPERATOR_MCP_PATH, url), { requestInit: { headers: { authorization: `Bearer ${token}` } } });
    await client.connect(transport as Parameters<Client["connect"]>[0]);
    try {
      const result = await client.callTool({ name: "conveyor_status", arguments: {} });
      const active = (JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as { active: unknown[] }).active;
      expect(active).toEqual([
        { item: "app:1", stage: "implementation", on: "build-box" },
        { item: "app:2", stage: "implementation", on: null },
      ]);
      expect(active).toEqual(status(sources, info).active);
    } finally {
      await client.close();
    }
  });

  test("no Authorization header gets 401 and runs no tool", async () => {
    let runs = 0;
    const tool = defineOperatorTool({ name: "spy", description: "spy", inputSchema: z.object({}), handler: () => { runs += 1; return {}; } });
    const url = listen(createOperatorMcpHandler({ facade: facade(), tokenIsActive: () => true, tools: [tool] }));
    expect((await call(url, null, "spy")).status).toBe(401);
    expect(runs).toBe(0);
  });

  test("unknown, malformed and revoked bearer tokens get 401 and run no tool", async () => {
    let runs = 0;
    const tool = defineOperatorTool({ name: "spy", description: "spy", inputSchema: z.object({}), handler: () => { runs += 1; return {}; } });
    const known = newOperatorToken();
    const revoked = new Set<string>();
    const url = listen(createOperatorMcpHandler({
      facade: facade(),
      tokenIsActive: (hash) => hash === hashOperatorToken(known) && !revoked.has(hash),
      tools: [tool],
    }));
    expect((await call(url, `Bearer ${newOperatorToken()}`, "spy")).status).toBe(401);
    expect((await call(url, "Bearer not a token!", "spy")).status).toBe(401);
    expect((await call(url, `Basic ${known}`, "spy")).status).toBe(401);
    expect((await call(url, "Bearer ", "spy")).status).toBe(401);
    expect(runs).toBe(0);
    expect((await call(url, `Bearer ${known}`, "spy")).status).toBe(200);
    expect(runs).toBe(1);
    revoked.add(hashOperatorToken(known));
    expect((await call(url, `Bearer ${known}`, "spy")).status).toBe(401);
    expect(runs).toBe(1);
  });

  test("no route outside the MCP endpoint dispatches an operator tool", async () => {
    let runs = 0;
    const tool = defineOperatorTool({ name: "spy", description: "spy", inputSchema: z.object({}), handler: () => { runs += 1; return {}; } });
    const token = newOperatorToken();
    const handleOperatorMcp = createOperatorMcpHandler({ facade: facade(), tokenIsActive: () => true, tools: [tool] });
    const handler = createWebHandler({
      auth: createWebAuth({ passwordHash: hashPassword("correct horse", { salt: "0123456789abcdef" }), sessionSecret: "session-secret-that-is-at-least-thirty-two-bytes", secureCookies: false }),
      username: "operator",
      isReady: () => true,
      webhookPath: "/hooks/custom",
      handleWebhook: async () => {},
      handleMcp: async () => ({ ok: true }),
      handleOperatorMcp,
    } as never);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "spy", arguments: {} } });
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` };
    for (const route of ["/", "/internal/mcp", "/mcp", "/operator-mcp/", "/v1/status", "/api/operator-mcp", "/hooks/custom", "/app", "/login", "/questions/1/answer"]) {
      await handler(new Request(new URL(route, "http://localhost"), { method: "POST", headers, body }));
    }
    expect(runs).toBe(0);
    expect((await handler(new Request(new URL(OPERATOR_MCP_PATH, "http://localhost"), { method: "POST", headers, body }))).status).toBe(200);
    expect(runs).toBe(1);
  });
});
