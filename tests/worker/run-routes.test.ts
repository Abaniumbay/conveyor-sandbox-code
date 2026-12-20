import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";

import { joinCoordinator } from "../../src/worker/client";
import { ROUTE_REQUEST, serveRoute, type Route } from "../../src/worker/run-routes";
import { jobRequest, until, workerWorld } from "../support/worker-world";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Call { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer; closed: boolean }

/** A run's own endpoint on the coordinator, and a worker that runs the job and serves the route to its agent. */
async function running(respond: (response: http.ServerResponse, call: Call) => unknown, serves: Route = "mcp") {
  const world = await workerWorld(cleanups);
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-routes-"));
  const calls: Call[] = [];
  const endpoint = http.createServer(async (request, response) => {
    const body: Buffer[] = [];
    for await (const part of request) body.push(part as Buffer);
    const call: Call = { method: request.method!, url: request.url!, headers: request.headers, body: Buffer.concat(body), closed: false };
    response.once("close", () => { call.closed = !response.writableFinished; });
    calls.push(call);
    await respond(response, call);
  });
  const mcp = path.join(directory, "run.sock");
  await new Promise<void>((resolve) => endpoint.listen(mcp, resolve));
  cleanups.push(async () => {
    endpoint.closeAllConnections();
    endpoint.close();
    await rm(directory, { recursive: true, force: true });
  });
  const connect = async (name: string) => {
    const worker = world.start(await joinCoordinator(world.url, world.enroll(name)));
    await worker.connected();
    return worker.client;
  };
  const client = await connect("pi");
  const job = world.coordinator.take(jobRequest("job-1"));
  client.hold(job.lease, () => undefined);
  const close = job.routes({ mcp });
  /** The agent's side of a route, as `from` serves it. */
  const agent = async (from = client, route: Route = serves) => {
    const socketPath = path.join(directory, `${crypto.randomUUID().slice(0, 8)}.sock`);
    const served = await serveRoute({ socketPath, job: "job-1", route, open: (signal) => from.open(ROUTE_REQUEST, signal) });
    cleanups.push(() => served.close());
    return (url: string, init: RequestInit = {}) => fetch(`http://localhost${url}`, { ...init, unix: socketPath });
  };
  return { ...world, calls, connect, client, job, close, agent, ask: await agent() };
}

const bytes = (size: number) => Buffer.from(Array.from({ length: size }, (_, index) => (index * 31 + (index >> 8)) % 256));

describe("requests of an agent on a worker", () => {
  test("a request and its answer pass unchanged, larger than a stream's window", async () => {
    const [sent, returned] = [bytes(700_000), bytes(900_000)];
    const run = await running((response) => response.writeHead(201, { "x-answer": "yes", "content-type": "application/json" }).end(returned));
    const response = await run.ask("/internal/mcp?x=1", { method: "POST", body: sent, headers: { "x-conveyor-call-id": "call-1" } });
    expect(response.status).toBe(201);
    expect(response.headers.get("x-answer")).toBe("yes");
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(Buffer.from(await response.arrayBuffer()).equals(returned)).toBe(true);
    expect(run.calls).toHaveLength(1);
    expect(run.calls[0]).toMatchObject({ method: "POST", url: "/internal/mcp?x=1", headers: { "x-conveyor-call-id": "call-1" } });
    expect(run.calls[0]!.body.equals(sent)).toBe(true);
  });

  test("an answer that streams arrives as it is written", async () => {
    const rest = Promise.withResolvers<void>();
    const run = await running(async (response) => { response.write("first"); await rest.promise; response.end(" second"); });
    const reader = (await run.ask("/")).body!.getReader();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe("first");
    rest.resolve();
    expect(Buffer.from((await reader.read()).value!).toString()).toBe(" second");
  });

  test("a connection lost while the request is worked on neither repeats nor fails it", async () => {
    const finish = Promise.withResolvers<void>();
    const run = await running(async (response) => { await finish.promise; response.end("changed"); });
    const response = run.ask("/", { method: "POST", body: "change it" });
    await until(() => run.calls.length === 1);
    run.cut();
    await until(() => !run.job.connected());
    finish.resolve();
    run.restore();
    expect(await (await response).text()).toBe("changed");
    expect(run.calls).toHaveLength(1);
  });

  test("a connection lost in the middle of an answer continues where it stopped", async () => {
    const finish = Promise.withResolvers<void>();
    const [first, second] = [bytes(150_000), bytes(170_000).reverse()];
    const run = await running(async (response) => { response.write(first); await finish.promise; response.end(second); });
    const reader = (await run.ask("/")).body!.getReader();
    const received: Uint8Array[] = [];
    const size = () => received.reduce((sum, part) => sum + part.byteLength, 0);
    while (size() < first.byteLength) received.push((await reader.read()).value!);
    run.cut();
    await until(() => !run.job.connected());
    finish.resolve();
    run.restore();
    for (let part = await reader.read(); !part.done; part = await reader.read()) received.push(part.value);
    expect(Buffer.concat(received).equals(Buffer.concat([first, second]))).toBe(true);
    expect(run.calls).toHaveLength(1);
  });

  test("an agent that goes away ends its request, also while the answer is still silent", async () => {
    const run = await running(() => undefined);
    const left = new AbortController();
    const response = run.ask("/", { signal: left.signal });
    response.catch(() => undefined);
    await until(() => run.calls.length === 1);
    left.abort();
    await until(() => run.calls[0]!.closed);
  });
});

describe("who may use a run's routes", () => {
  const refused = async (response: Response) => {
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("this worker has no such run");
  };

  test("another worker may not, however large its request is", async () => {
    const run = await running((response) => response.end("ok"));
    const other = await run.agent(await run.connect("arm"));
    await refused(await other("/", { method: "POST", body: bytes(2_000_000) }));
    expect(run.calls).toHaveLength(0);
    expect(await (await run.ask("/")).text()).toBe("ok");
  });

  test("nobody may after the run, and a request under way ends with it", async () => {
    const run = await running(() => undefined);
    const open = run.ask("/");
    await until(() => run.calls.length === 1);
    run.close();
    expect((await open).status).toBe(502);
    await until(() => run.calls[0]!.closed);
    await refused(await run.ask("/"));
    expect(run.calls).toHaveLength(1);
  });

  test("nobody may after the lease ended", async () => {
    const run = await running((response) => response.end("ok"));
    run.client.release(run.job.lease);
    expect(await run.job.ended).toBe("released");
    await refused(await run.ask("/"));
    expect(run.calls).toHaveLength(0);
  });

  test("an endpoint the run does not have is refused", async () => {
    const run = await running((response) => response.end("ok"));
    await refused(await (await run.agent(run.client, "relay"))("/v1/messages"));
    expect(run.calls).toHaveLength(0);
  });
});
