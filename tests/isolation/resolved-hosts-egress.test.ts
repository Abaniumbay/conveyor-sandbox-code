import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { resolveRunAccess } from "../../src/config/run-access";
import { agentEgressFor } from "../../src/isolation/agent-egress";
import { startRunNetwork } from "../../src/isolation/run-network";
import { load, type Levels } from "../config/run-access-fixture";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function echoServer(): Promise<number> {
  const server = net.createServer((socket) => {
    socket.on("data", (chunk) => socket.write(`pong:${chunk}`));
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as net.AddressInfo).port;
}

function status(socket: string, target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const connection = net.connect(socket);
    let raw = "";
    connection.on("error", reject);
    connection.on("data", (chunk) => {
      raw += chunk.toString();
      const end = raw.indexOf("\r\n");
      if (end >= 0) resolve(Number(raw.slice(0, end).split(" ")[1]));
    });
    connection.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
    cleanups.push(() => void connection.destroy());
  });
}

interface Run { repositoryId?: string; stageId?: string; agentId?: string }

/** The data proxy of a run, built as the services build it: loader, resolver, agentEgressFor, run network. */
async function network(levels: Levels, run: Run = {}) {
  const config = await load(levels);
  const resolved = resolveRunAccess(config, { repositoryId: run.repositoryId ?? "repo", stageId: run.stageId ?? "implementation", agentId: run.agentId ?? "worker" });
  const egress = agentEgressFor(config, run.repositoryId ?? "repo", { resolvedHttpsHosts: resolved.httpsHosts, sandboxed: true });
  const echoPort = await echoServer();
  const dialed: Array<[string, number]> = [];
  const directory = await shortTemporaryDirectory("conveyor-resolved-", { socketPath: "data.sock" });
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const started = await startRunNetwork({
    directory,
    policy: {
      ...egress!,
      controlPlaneHosts: [],
      resolve: async () => ["203.0.113.7"],
      dial: (address, port) => {
        dialed.push([address, port]);
        return net.connect(echoPort, "127.0.0.1");
      },
    },
  });
  cleanups.push(() => started.close());
  return { socket: path.join(directory, "data.sock"), dialed, egress };
}

const agentEgress = { agentEgress: {} };

describe("resolved httpsHosts through the run's data proxy", () => {
  test("AC-1.2: the root host is tunnelled on 443", async () => {
    const { socket, dialed } = await network({ root: { httpsHosts: ["root.example.com"] }, repositories: { repo: { extra: agentEgress } } });
    expect(await status(socket, "root.example.com:443")).toBe(200);
    expect(dialed).toEqual([["203.0.113.7", 443]]);
  });

  test("AC-2.2: a stage's host is tunnelled on its stage and refused on another", async () => {
    const levels: Levels = { stages: { review: { httpsHosts: ["review.example.com"] } }, repositories: { repo: { extra: agentEgress } } };
    const review = await network(levels, { stageId: "review" });
    expect(await status(review.socket, "review.example.com:443")).toBe(200);
    expect(review.dialed).toHaveLength(1);
    const implementation = await network(levels, { stageId: "implementation" });
    expect(await status(implementation.socket, "review.example.com:443")).toBe(403);
    expect(implementation.dialed).toEqual([]);
  });

  test("AC-3.2: a repository's host is refused on another repository's run", async () => {
    const levels: Levels = { repositories: { one: { settings: { httpsHosts: ["one.example.com"] }, extra: agentEgress }, two: { extra: agentEgress } } };
    const one = await network(levels, { repositoryId: "one" });
    expect(await status(one.socket, "one.example.com:443")).toBe(200);
    expect(one.dialed).toHaveLength(1);
    const two = await network(levels, { repositoryId: "two" });
    expect(await status(two.socket, "one.example.com:443")).toBe(403);
    expect(two.dialed).toEqual([]);
  });

  test("AC-4.2: a repository without agentEgress has an empty policy and the proxy refuses the hosts", async () => {
    const { socket, dialed, egress } = await network({ root: { httpsHosts: ["root.example.com"] } });
    expect(egress?.httpsHosts).toEqual([]);
    expect(await status(socket, "root.example.com:443")).toBe(403);
    expect(dialed).toEqual([]);
  });

  test("AC-6.1: unlisted hosts and near-misses are refused, the listed hosts tunnelled", async () => {
    const { socket, dialed } = await network({
      root: { httpsHosts: ["root.example.com"] },
      repositories: { repo: { settings: { httpsHosts: ["repo.example.com"] }, extra: agentEgress } },
      agents: { worker: { settings: { httpsHosts: ["agent.example.com"] } } },
    });
    for (const target of ["unlisted.example.com:443", "sub.root.example.com:443", "ROOT.example.com:443", "root.example.com:8443", "93.184.216.34:443"]) {
      expect([target, await status(socket, target)]).toEqual([target, 403]);
    }
    expect(dialed).toEqual([]);
    for (const host of ["root", "repo", "agent"]) expect(await status(socket, `${host}.example.com:443`)).toBe(200);
    expect(dialed).toHaveLength(3);
  });
});
