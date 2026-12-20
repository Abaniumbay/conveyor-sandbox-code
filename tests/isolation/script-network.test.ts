import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import type { ConveyorConfig } from "../../src/config/load";
import { agentEgressFor } from "../../src/isolation/agent-egress";
import { mcpSocketPath } from "../../src/isolation/mcp-socket";
import { MAX_SOCKET_PATH, type EgressInput } from "../../src/isolation/run-network";
import { agentFilesystemPlan } from "../../src/isolation/sandbox";
import { startScriptLaunch, type ScriptLaunch } from "../../src/isolation/script-network";
import { bwrapUnavailableReason } from "../support/bwrap";
import { itemConfig } from "../support/item-world";
import { startRelayUpstream } from "../support/relay-upstream";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const unavailable = bwrapUnavailableReason();
const describeSandbox = unavailable ? describe.skip : describe;
if (unavailable) console.warn(`SKIPPED script network tests: \`bwrap --unshare-net\` is unavailable (${unavailable})`);
setDefaultTimeout(30_000);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The repository block goes through the real configuration schema, so its defaults apply. */
function config(agentEgress: unknown, root = "/data", listen = "127.0.0.1:8123"): ConveyorConfig {
  const repository = { source: "github", address: "owner/app", folder: root, pipeline: "default" };
  return itemConfig(root, { web: { listen }, repositories: { app: { ...repository, agentEgress }, legacy: repository } });
}

/** Ports the sandboxes use for their own endpoints; a host listener must never be handed one. */
const SANDBOX_PORTS = [3128, 3129, 3140, 45433, 45434, 45555];

/** Answers each newline-terminated line with `<label>:<line>` and tracks its open connections. */
function echoServer(label: string) {
  let count = 0;
  const open = new Set<net.Socket>();
  const server = net.createServer((connection) => {
    count += 1;
    open.add(connection);
    connection.once("close", () => open.delete(connection));
    let pending = "";
    connection.on("data", (chunk) => {
      pending += chunk.toString();
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        connection.write(`${label}:${pending.slice(0, end)}\n`);
        pending = pending.slice(end + 1);
      }
    });
    connection.on("error", () => {});
  });
  const stop = () => new Promise<void>((resolve) => { for (const connection of open) connection.destroy(); server.close(() => resolve()); });
  cleanups.push(stop);
  return { server, stop, connections: () => count, open: () => open.size };
}

async function listen(label: string): Promise<{ port: number; connections: () => number; open: () => number }> {
  for (;;) {
    const echo = echoServer(label);
    await new Promise<void>((resolve, reject) => {
      echo.server.once("error", reject);
      echo.server.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (echo.server.address() as net.AddressInfo).port;
    if (!SANDBOX_PORTS.includes(port)) return { port, connections: echo.connections, open: echo.open };
    await echo.stop();
  }
}

async function listenUnix(socket: string, label: string): Promise<{ connections: () => number }> {
  const echo = echoServer(label);
  await new Promise<void>((resolve, reject) => {
    echo.server.once("error", reject);
    echo.server.listen(socket, () => resolve());
  });
  return { connections: echo.connections };
}

async function until(condition: () => boolean, ms = 5000): Promise<boolean> {
  for (const deadline = Date.now() + ms; Date.now() < deadline;) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return condition();
}

/** Sends `ping` from the host to a Unix socket and returns the reply line. */
function converse(socket: string): Promise<{ reply: string; closed: () => boolean; connection: net.Socket }> {
  return new Promise((resolve, reject) => {
    const connection = net.connect(socket);
    let closed = false;
    let reply = "";
    connection.once("close", () => { closed = true; });
    connection.on("error", reject);
    connection.on("connect", () => connection.write("ping\n"));
    connection.on("data", (chunk) => {
      reply += chunk.toString();
      if (reply.includes("\n")) resolve({ reply: reply.trim(), closed: () => closed, connection });
    });
  });
}

async function directory(prefix: string, socketPath?: string): Promise<string> {
  const created = await shortTemporaryDirectory(prefix, { visibleInSandbox: true, ...(socketPath ? { socketPath } : {}) });
  cleanups.push(() => rm(created, { recursive: true, force: true }));
  return created;
}

const env = () => ({ PATH: process.env.PATH ?? "" });

/** A prepared plan over fresh workspace/artifacts/home/scratch directories under `base`. */
async function plan(base?: string, command = process.execPath) {
  const root = base ?? (await directory("conveyor-script-"));
  const directories = Object.fromEntries(["workspace", "artifacts", "home", "scratch"].map((name) => {
    const full = path.join(root, name);
    mkdirSync(full, { recursive: true });
    return [name, full];
  })) as Record<"workspace" | "artifacts" | "home" | "scratch", string>;
  return { root, ...directories, plan: agentFilesystemPlan({ command, env: env(), ...directories }) };
}

/** A run network directory deliberately outside the prepared plan's mounts. */
const networkDirectory = async () => path.join(await directory("conveyor-net-", "net/service-45433.sock"), "net");

interface Probe { stdout: string; stderr: string; code: number }

async function run(launch: ScriptLaunch, cwd?: string): Promise<Probe> {
  const child = Bun.spawn(launch.argv, { env: launch.env, stdout: "pipe", stderr: "pipe", ...(cwd ? { cwd } : {}) });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout: stdout.trim(), stderr, code };
}

async function launch(egress: EgressInput | undefined, script: string, args: string[] = [], options: { directory?: string; base?: Awaited<ReturnType<typeof plan>>; command?: string } = {}) {
  const prepared = options.base ?? (await plan());
  const started = await startScriptLaunch({
    directory: options.directory ?? (await networkDirectory()),
    egress,
    filesystem: prepared.plan,
    argv: [options.command ?? process.execPath, "-e", script, ...args],
    env: env(),
  });
  // Bounded, so a close that hangs fails its own case instead of the teardown of the next.
  cleanups.push(() => Promise.race([started.close(), new Promise<void>((resolve) => setTimeout(resolve, 5000))]));
  return started;
}

const CONNECT_DIRECT = `
  const connect = (port, host, ms = 1500) => new Promise((resolve) => {
    const net = require("node:net");
    const socket = net.connect(port, host);
    const timer = setTimeout(() => { socket.destroy(); resolve("timeout"); }, ms);
    socket.on("connect", () => { clearTimeout(timer); socket.destroy(); resolve("connected"); });
    socket.on("error", () => { clearTimeout(timer); resolve("error"); });
  });
`;

/** Whether the probe really is in a private, loopback-only namespace; a direct dial to a documentation address only happens then. */
const ISOLATION = `
  const fs = require("node:fs");
  const interfaces = () => fs.readFileSync("/proc/net/dev", "utf8").split("\\n").slice(2).map((line) => line.split(":")[0].trim()).filter(Boolean);
  const isolated = (hostNamespace) => fs.readlinkSync("/proc/self/ns/net") !== hostNamespace && interfaces().join() === "lo";
`;

const NAMESPACE_PROBE = `${CONNECT_DIRECT}${ISOLATION}
  (async () => {
    const [host, port, hostNamespace] = process.argv.slice(1);
    const guarded = !isolated(hostNamespace);
    console.log(JSON.stringify({ ns: fs.readlinkSync("/proc/self/ns/net"), interfaces: interfaces(), direct: guarded ? "guarded" : await connect(Number(port), host) }));
    process.exit(0);
  })();
`;

/** CONNECTs through HTTPS_PROXY to each target (tunnelling a ping where it is allowed) and reports the statuses and its own proxy variables. */
const CONNECT_PROBE = `
  const net = require("node:net");
  const proxy = new URL(process.env.HTTPS_PROXY);
  const attempt = (target) => new Promise((resolve) => {
    const socket = net.connect(Number(proxy.port), proxy.hostname);
    const timer = setTimeout(() => { socket.destroy(); resolve("timeout"); }, 5000);
    const done = (value) => { clearTimeout(timer); socket.destroy(); resolve(value); };
    let raw = "";
    let status;
    socket.on("error", () => done("error"));
    socket.on("connect", () => socket.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n"));
    socket.on("data", (chunk) => {
      raw += chunk.toString();
      if (status === undefined) {
        const end = raw.indexOf("\\r\\n\\r\\n");
        if (end < 0) return;
        status = raw.split(" ")[1];
        raw = raw.slice(end + 4);
        if (status !== "200") return done(status);
        socket.write("ping\\n");
      }
      if (raw.includes("\\n")) done("200:" + raw.trim());
    });
  });
  (async () => {
    const results = {};
    for (const target of process.argv.slice(1)) results[target] = await attempt(target);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /proxy/i.test(name)));
    console.log(JSON.stringify({ results, env }));
    process.exit(0);
  })();
`;

function seams() {
  const dialed: Array<[string, number]> = [];
  let echo: Awaited<ReturnType<typeof listen>> | undefined;
  return {
    dialed,
    async start() {
      echo = await listen("pong");
    },
    upstreams: () => echo?.open() ?? 0,
    resolve: async () => ["203.0.113.7"],
    dial: (address: string, port: number) => {
      dialed.push([address, port]);
      return net.connect(echo!.port, "127.0.0.1");
    },
  };
}

async function allowing(httpsHosts: string[], resolvedHttpsHosts?: string[]) {
  const offline = seams();
  await offline.start();
  const egress = agentEgressFor(config({ httpsHosts }), "app", { ...(resolvedHttpsHosts ? { resolvedHttpsHosts } : {}) })!;
  return { offline, egress: { ...egress, resolve: offline.resolve, dial: offline.dial } as EgressInput };
}

const hostNamespace = () => readlinkSync("/proc/self/ns/net");
const entries = (directory: string) => (existsSync(directory) ? readdirSync(directory).sort() : []);
const PROXY_URLS = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy", "npm_config_https_proxy", "npm_config_proxy"];

describeSandbox("script launch with egress: its own network namespace", () => {
  test("AC-1.1: the namespace differs from the host's, has only a loopback and cannot reach a host listener", async () => {
    const host = await listen("host");
    const egress = agentEgressFor(config({ httpsHosts: [] }), "app", {})!;
    const probe = await run(await launch(egress, NAMESPACE_PROBE, ["127.0.0.1", String(host.port), hostNamespace()]));
    expect(probe.code).toBe(0);
    const seen = JSON.parse(probe.stdout);
    expect(seen.ns).not.toBe(hostNamespace());
    expect(seen.interfaces).toEqual(["lo"]);
    expect(seen.direct).toBe("error");
    expect(host.connections()).toBe(0);
  });

  test("AC-1.2: an empty allowlist without services still gets a private namespace and no route out", async () => {
    const egress = agentEgressFor(config({}), "app", {})!;
    expect(egress.httpsHosts).toEqual([]);
    const probe = await run(await launch(egress, NAMESPACE_PROBE, ["203.0.113.7", "443", hostNamespace()]));
    const seen = JSON.parse(probe.stdout);
    expect(seen.ns).not.toBe(hostNamespace());
    expect(seen.interfaces).toEqual(["lo"]);
    expect(["error", "timeout"]).toContain(seen.direct);
  });

  test("a script interpreter behind a symlink is launched by the path the prepared plan mounts", async () => {
    const link = path.join(await directory("conveyor-link-"), "runtime");
    symlinkSync(process.execPath, link);
    const egress = agentEgressFor(config({}), "app", {})!;
    const probe = await run(await launch(egress, `console.log("ran")`, [], { base: await plan(undefined, link), command: link }));
    expect(probe).toMatchObject({ stdout: "ran", code: 0 });
  });
});

describeSandbox("script launch: the data-plane proxy", () => {
  test("AC-2.1: a listed host is tunnelled through the proxy named in the script's environment", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const started = await launch(egress, CONNECT_PROBE, ["api.example.com:443"]);
    expect(started.env.HTTPS_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const probe = await run(started);
    expect(probe.code).toBe(0);
    const seen = JSON.parse(probe.stdout);
    expect(seen.results).toEqual({ "api.example.com:443": "200:pong:ping" });
    // Every planned variant reaches the script itself and names the proxy it just used.
    for (const name of PROXY_URLS) expect([name, seen.env[name]]).toEqual([name, started.env.HTTPS_PROXY]);
    expect(offline.dialed).toEqual([["203.0.113.7", 443]]);
  });

  test("AC-2.2: the allowlist is the caller-resolved list, not the repository's own", async () => {
    const { offline, egress } = await allowing(["repo.example.com"], ["resolved.example.com"]);
    const probe = await run(await launch(egress, CONNECT_PROBE, ["resolved.example.com:443", "repo.example.com:443"]));
    const { results } = JSON.parse(probe.stdout);
    expect(results["resolved.example.com:443"]).toBe("200:pong:ping");
    expect(results["repo.example.com:443"]).toBe("403");
    expect(offline.dialed).toEqual([["203.0.113.7", 443]]);
  });

  test("a relative run directory still reaches the proxy from the script's own working directory", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const prepared = await plan();
    const relative = path.relative(process.cwd(), await networkDirectory());
    expect(path.isAbsolute(relative)).toBe(false);
    const started = await launch(egress, CONNECT_PROBE, ["api.example.com:443"], { base: prepared, directory: relative });
    const probe = await run(started, prepared.workspace);
    expect(JSON.parse(probe.stdout).results).toEqual({ "api.example.com:443": "200:pong:ping" });
    expect(offline.dialed).toEqual([["203.0.113.7", 443]]);
  });

  test("AC-3.1: destinations outside the allowlist are refused with 403 and never dialed", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const targets = ["other.example.com:443", "sub.api.example.com:443", "API.example.com:443", "api.example.com:8443", "198.51.100.9:443"];
    const probe = await run(await launch(egress, CONNECT_PROBE, targets));
    const { results } = JSON.parse(probe.stdout);
    for (const target of targets) expect([target, results[target]]).toEqual([target, "403"]);
    expect(offline.dialed).toEqual([]);
  });

  test("AC-3.2: a script cannot reach a destination directly, ignoring the proxy", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const host = await listen("host");
    const probe = await run(await launch(egress, `${CONNECT_DIRECT}${ISOLATION}
      (async () => {
        const [port, hostNamespace] = process.argv.slice(1);
        const toHost = await connect(Number(port), "127.0.0.1");
        console.log(JSON.stringify([toHost, isolated(hostNamespace) ? await connect(443, "203.0.113.7") : "guarded"]));
        process.exit(0);
      })();`, [String(host.port), hostNamespace()]));
    const [toHost, toExternal] = JSON.parse(probe.stdout);
    expect(toHost).toBe("error");
    expect(["error", "timeout"]).toContain(toExternal);
    expect(host.connections()).toBe(0);
    expect(offline.dialed).toEqual([]);
  });
});

describeSandbox("script launch: declared local services", () => {
  const SERVICE_PROBE = `${CONNECT_DIRECT}
    const net = require("node:net");
    const talk = (port) => new Promise((resolve) => {
      const socket = net.connect(port, "127.0.0.1");
      let reply = "";
      const timer = setTimeout(() => { socket.destroy(); resolve("timeout"); }, 3000);
      socket.on("connect", () => socket.write("ping\\n"));
      socket.on("data", (chunk) => { reply += chunk.toString(); if (reply.includes("\\n")) { clearTimeout(timer); socket.destroy(); resolve(reply.trim()); } });
      socket.on("error", () => { clearTimeout(timer); resolve("denied"); });
    });
    (async () => {
      const [service, other] = process.argv.slice(1).map(Number);
      console.log(JSON.stringify({ reply: await talk(service), other: other ? await connect(other, "127.0.0.1") : undefined, env: process.env }));
      process.exit(0);
    })();
  `;

  test("AC-4.1: a loopback TCP service answers at its endpoint with its variables; an undeclared listener does not", async () => {
    const declared = await listen("declared");
    const undeclared = await listen("undeclared");
    const egress = agentEgressFor(config({
      httpsHosts: [],
      localServices: [{ name: "cache", tcp: `127.0.0.1:${declared.port}`, endpoint: "127.0.0.1:45433", environment: { CACHE_URL: "redis://127.0.0.1:45433" } }],
    }), "app", {})!;
    const probe = await run(await launch(egress, SERVICE_PROBE, ["45433", String(undeclared.port)]));
    expect(probe.code).toBe(0);
    const seen = JSON.parse(probe.stdout);
    expect(seen.reply).toBe("declared:ping");
    expect(seen.env.CACHE_URL).toBe("redis://127.0.0.1:45433");
    expect(seen.other).toBe("error");
    expect(undeclared.connections()).toBe(0);
  });

  test("AC-4.2: a Unix-socket service outside the prepared plan is reachable at its endpoint", async () => {
    const serviceDirectory = await directory("conveyor-svc-", "pg.sock");
    const socket = path.join(serviceDirectory, "pg.sock");
    const server = await listenUnix(socket, "unix");
    const egress = agentEgressFor(config({
      httpsHosts: [],
      localServices: [{ name: "pg", socket, endpoint: "127.0.0.1:45434", environment: { PGHOST: "127.0.0.1" } }],
    }), "app", {})!;
    const probe = await run(await launch(egress, SERVICE_PROBE, ["45434"]));
    const seen = JSON.parse(probe.stdout);
    expect(seen.reply).toBe("unix:ping");
    expect(seen.env.PGHOST).toBe("127.0.0.1");
    expect(server.connections()).toBe(1);
  });

  test("a service's own PATH reaches the script but not the Bubblewrap process that starts it", async () => {
    const declared = await listen("declared");
    const egress = agentEgressFor(config({
      httpsHosts: [],
      localServices: [{ name: "cache", tcp: `127.0.0.1:${declared.port}`, endpoint: "127.0.0.1:45433", environment: { PATH: "/service/bin" } }],
    }), "app", {})!;
    const started = await launch(egress, SERVICE_PROBE, ["45433"]);
    expect(started.env.PATH).toBe(env().PATH);
    const probe = await run(started);
    expect(probe.code).toBe(0);
    expect(JSON.parse(probe.stdout).env.PATH).toBe("/service/bin");
  });

  test("a Unix-socket service source that is not a socket is refused", async () => {
    const serviceDirectory = await directory("conveyor-svc-");
    const notSocket = path.join(serviceDirectory, "plain.txt");
    writeFileSync(notSocket, "not a socket");
    for (const source of [notSocket, serviceDirectory]) {
      const egress = agentEgressFor(config({ httpsHosts: [], localServices: [{ name: "pg", socket: source, endpoint: "127.0.0.1:45434" }] }), "app", {})!;
      await expect(launch(egress, "")).rejects.toThrow(/is not a Unix socket/);
    }
  });

  test("AC-4.3: with no declared services no service port is open and no service variable is set", async () => {
    const egress = agentEgressFor(config({ httpsHosts: [] }), "app", {})!;
    const started = await launch(egress, SERVICE_PROBE, ["45433"]);
    const probe = await run(started);
    const seen = JSON.parse(probe.stdout);
    expect(seen.reply).toBe("denied");
    // The script's environment is what was supplied plus the network-owned proxy variables, nothing else.
    const supplied = Object.keys(env());
    expect(Object.keys(started.env).filter((key) => !supplied.includes(key) && !/proxy/i.test(key))).toEqual([]);
    // Bubblewrap and the runtime may add their own working-directory variables; no service or relay variable appears.
    const runtimeKeys = ["PWD", "OLDPWD", "SHLVL", "_"];
    expect(Object.keys(seen.env).filter((key) => !(key in started.env) && !runtimeKeys.includes(key))).toEqual([]);
  });
});

describeSandbox("script launch: no MCP route, credential relay or control plane", () => {
  test("AC-5.1: with allowLoopbackMcp the script launch forwards no MCP port and exposes no MCP socket", async () => {
    const shared = await directory("conveyor-mcp-", "artifacts/mcp.sock");
    mkdirSync(path.join(shared, "artifacts"));
    const mcpSocket = mcpSocketPath(path.join(shared, "artifacts"));
    const server = await listenUnix(mcpSocket, "mcp");
    const mcpPort = 45_555;
    const egress = agentEgressFor(config({ allowLoopbackMcp: true, httpsHosts: [] }, shared, `127.0.0.1:${mcpPort}`), "app", {})!;
    expect(egress.mcp).toEqual({ port: mcpPort, socket: mcpSocket });
    // The run's own artifacts directory lies below the shared one, which therefore stays unmounted.
    const base = await plan(path.join(shared, "run"));
    const started = await launch(egress, `${CONNECT_DIRECT}
      (async () => {
        const fs = require("node:fs");
        console.log(JSON.stringify({ port: await connect(Number(process.argv[1]), "127.0.0.1"), socket: fs.existsSync(process.argv[2]) }));
        process.exit(0);
      })();`, [String(mcpPort), mcpSocket], { base });
    const spec = JSON.parse(started.argv[started.argv.length - 1]!) as { forwards: Array<{ port: number; socket: string }> };
    expect(spec.forwards.filter((forward) => forward.port === mcpPort || forward.socket === mcpSocket)).toEqual([]);
    expect(JSON.parse((await run(started)).stdout)).toEqual({ port: "error", socket: false });
    expect(server.connections()).toBe(0);
  });

  test("a Unix socket that the prepared mounts would show, the MCP socket included, is masked from the script", async () => {
    const root = await directory("conveyor-mask-", "artifacts/mcp.sock");
    const base = await plan(root);
    const mcpSocket = mcpSocketPath(base.artifacts);
    const other = path.join(base.workspace, "other.sock");
    const servers = [await listenUnix(mcpSocket, "mcp"), await listenUnix(other, "other")];
    const egress = agentEgressFor(config({ allowLoopbackMcp: true, httpsHosts: [] }, root, "127.0.0.1:45555"), "app", {})!;
    expect(egress.mcp?.socket).toBe(mcpSocket);
    const talk = `
      const net = require("node:net");
      const reach = (socket) => new Promise((resolve) => {
        const connection = net.connect(socket);
        connection.on("connect", () => { connection.destroy(); resolve("connected"); });
        connection.on("error", () => resolve("error"));
      });
      (async () => { console.log(JSON.stringify([await reach(process.argv[1]), await reach(process.argv[2])])); process.exit(0); })();
    `;
    expect(JSON.parse((await run(await launch(egress, talk, [mcpSocket, other], { base }))).stdout)).toEqual(["error", "error"]);
    expect(servers.map((server) => server.connections())).toEqual([0, 0]);
  });

  test("the loopback MCP listener and socket cannot be declared as local services", async () => {
    const root = await directory("conveyor-mcp-", "artifacts/mcp.sock");
    mkdirSync(path.join(root, "artifacts"));
    const mcpSocket = mcpSocketPath(path.join(root, "artifacts"));
    await listenUnix(mcpSocket, "mcp");
    const viaTcp = agentEgressFor(config({ httpsHosts: [], localServices: [{ name: "web", tcp: "127.0.0.1:45555", endpoint: "127.0.0.1:45433" }] }, root, "127.0.0.1:45555"), "app", {})!;
    await expect(launch(viaTcp, "")).rejects.toThrow(/loopback MCP listener/);
    const viaSocket = agentEgressFor(config({ httpsHosts: [], localServices: [{ name: "mcp", socket: mcpSocket, endpoint: "127.0.0.1:45433" }] }, root, "127.0.0.1:45555"), "app", {})!;
    await expect(launch(viaSocket, "")).rejects.toThrow(/MCP socket/);
  });

  test("AC-6.1: a relay in the policy starts no relay, forwards no relay port and sets no relay variables", async () => {
    const upstream = await startRelayUpstream();
    cleanups.push(() => upstream.close());
    let reads = 0;
    const egress: EgressInput = {
      httpsHosts: [],
      relay: { upstream: `https://localhost:${upstream.port}`, credential: () => { reads += 1; return "secret"; }, ca: upstream.cert },
    };
    const networkPath = await networkDirectory();
    const started = await launch(egress, `${CONNECT_DIRECT}
      (async () => {
        console.log(JSON.stringify({ relay: await connect(3140, "127.0.0.1"), env: process.env }));
        process.exit(0);
      })();`, [], { directory: networkPath });
    const seen = JSON.parse((await run(started)).stdout);
    expect(seen.relay).toBe("error");
    expect(seen.env.CONVEYOR_RELAY_URL).toBeUndefined();
    expect(seen.env.CONVEYOR_RELAY_PLACEHOLDER).toBeUndefined();
    expect(existsSync(path.join(networkPath, "relay.sock"))).toBe(false);
    expect(upstream.connections()).toBe(0);
    expect(reads).toBe(0);
  });

  test("AC-6.2: there is no control-plane proxy or token; the control-plane host is just another denied host", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const networkPath = await networkDirectory();
    const started = await launch({ ...egress, controlPlaneHosts: ["model.example.com"] }, CONNECT_PROBE, ["model.example.com:443"], { directory: networkPath });
    for (const [name, value] of Object.entries(started.env)) {
      if (/proxy/i.test(name)) expect([name, value.includes("conveyor:") || value.includes("@")]).toEqual([name, false]);
    }
    expect(existsSync(path.join(networkPath, "control.sock"))).toBe(false);
    expect(readdirSync(networkPath)).toEqual(["data.sock"]);
    const seen = JSON.parse((await run(started)).stdout);
    expect(seen.results).toEqual({ "model.example.com:443": "403" });
    // What the script itself receives: the data-plane proxy without credentials, and the usual empty bypass list.
    for (const name of PROXY_URLS) {
      const proxy = new URL(seen.env[name]);
      expect([name, proxy.username, proxy.password]).toEqual([name, "", ""]);
    }
    for (const value of [seen.env.NO_PROXY, seen.env.no_proxy]) expect(value.split(",").sort()).toEqual(["127.0.0.1", "::1", "localhost"]);
    expect(offline.dialed).toEqual([]);
  });

  test("AC-5.1/AC-6.1: a proxy-aware client reaches a loopback server the script started, and a non-allowed host is still refused", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const started = await launch(egress, `
      (async () => {
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("loopback-ok") });
        const get = async (url) => { try { const r = await fetch(url, { signal: AbortSignal.timeout(5000) }); return { status: r.status, body: await r.text() }; } catch { return { error: true }; } };
        const loopback = await get("http://127.0.0.1:" + server.port + "/");
        const name = await get("http://localhost:" + server.port + "/");
        const other = await get("http://other.example.com/");
        const otherTls = await get("https://other.example.com/");
        console.log(JSON.stringify({ loopback, name, other, otherTls }));
        process.exit(0);
      })();`);
    const result = await run(started);
    expect(result.code).toBe(0);
    const seen = JSON.parse(result.stdout);
    expect(seen.loopback).toEqual({ status: 200, body: "loopback-ok" });
    expect(seen.name).toEqual({ status: 200, body: "loopback-ok" });
    for (const refused of [seen.other, seen.otherTls]) expect(refused.error === true || refused.status === 403).toBe(true);
    expect(offline.dialed).toEqual([]);
  });
});

describeSandbox("script launch without agentEgress: filesystem only", () => {
  test("AC-7.1: the script shares the host network and gets no bridge or proxy variables", async () => {
    expect(agentEgressFor(config({}), "legacy", {})).toBeUndefined();
    const host = await listen("host");
    const started = await launch(undefined, `${CONNECT_DIRECT}
      (async () => {
        console.log(JSON.stringify({ ns: require("node:fs").readlinkSync("/proc/self/ns/net"), direct: await connect(Number(process.argv[1]), "127.0.0.1"), env: process.env }));
        process.exit(0);
      })();`, [String(host.port)]);
    expect(started.argv.slice(0, started.argv.indexOf("--"))).not.toContain("--unshare-net");
    expect(started.argv.slice(started.argv.indexOf("--") + 1).slice(0, 2)).toEqual([process.execPath, "-e"]);
    expect(started.env.HTTPS_PROXY).toBeUndefined();
    const seen = JSON.parse((await run(started)).stdout);
    expect(seen.ns).toBe(hostNamespace());
    expect(seen.direct).toBe("connected");
    expect(host.connections()).toBe(1);
    expect(Object.keys(seen.env).filter((key) => /proxy/i.test(key))).toEqual([]);
  });

  test("a symlinked interpreter is launched by its mounted path without egress as well", async () => {
    const link = path.join(await directory("conveyor-link-"), "runtime");
    symlinkSync(process.execPath, link);
    const probe = await run(await launch(undefined, `console.log("ran")`, [], { base: await plan(undefined, link), command: link }));
    expect(probe).toMatchObject({ stdout: "ran", code: 0 });
  });

  test("AC-7.2: the prepared plan still applies, and close() is trivially repeatable", async () => {
    const outside = await directory("conveyor-outside-");
    writeFileSync(path.join(outside, "secret.txt"), "outside");
    const base = await plan();
    writeFileSync(path.join(base.workspace, "inside.txt"), "inside");
    const networkPath = await networkDirectory();
    const started = await launch(undefined, `
      const fs = require("node:fs");
      const read = (file) => { try { return fs.readFileSync(file, "utf8"); } catch (error) { return error.code; } };
      console.log(JSON.stringify([read(process.argv[1]), read(process.argv[2])]));
    `, [path.join(outside, "secret.txt"), path.join(base.workspace, "inside.txt")], { base, directory: networkPath });
    expect(JSON.parse((await run(started)).stdout)).toEqual(["ENOENT", "inside"]);
    await started.close();
    await started.close();
    expect(existsSync(networkPath)).toBe(false);
  });
});

describeSandbox("script launch cleanup", () => {
  const withService = async () => {
    const declared = await listen("declared");
    return { declared, egress: agentEgressFor(config({ httpsHosts: [], localServices: [{ name: "cache", tcp: `127.0.0.1:${declared.port}`, endpoint: "127.0.0.1:45433" }] }), "app", {})! };
  };

  const refused = (socket: string) => new Promise<string>((resolve) => {
    const connection = net.connect(socket);
    connection.on("connect", () => { connection.destroy(); resolve("connected"); });
    connection.on("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
  });

  test("AC-8.1: close() releases the data proxy and service relay sockets and their live connections, repeatably", async () => {
    const networkPath = await networkDirectory();
    const { declared, egress } = await withService();
    const started = await launch(egress, "", [], { directory: networkPath });
    const sockets = ["data.sock", "service-45433.sock"].map((name) => path.join(networkPath, name));
    expect(entries(networkPath)).toEqual(["data.sock", "service-45433.sock"]);
    expect(await refused(sockets[0]!)).toBe("connected");
    const held = await converse(sockets[1]!);
    expect(held.reply).toBe("declared:ping");
    expect(declared.open()).toBe(1);
    await started.close();
    expect(await until(() => held.closed())).toBe(true);
    expect(await until(() => declared.open() === 0)).toBe(true);
    expect(entries(networkPath)).toEqual([]);
    for (const socket of sockets) expect(["ENOENT", "ECONNREFUSED"]).toContain(await refused(socket));
    await started.close();
  });

  test("close() revokes a Unix-socket service's route without stopping the host service", async () => {
    const serviceDirectory = await directory("conveyor-svc-", "pg.sock");
    const socket = path.join(serviceDirectory, "pg.sock");
    const server = await listenUnix(socket, "unix");
    const networkPath = await networkDirectory();
    const egress = agentEgressFor(config({ httpsHosts: [], localServices: [{ name: "pg", socket, endpoint: "127.0.0.1:45434" }] }), "app", {})!;
    const started = await launch(egress, "", [], { directory: networkPath });
    const held = await converse(path.join(networkPath, "service-45434.sock"));
    expect(held.reply).toBe("unix:ping");
    await started.close();
    expect(await until(() => held.closed())).toBe(true);
    expect((await converse(socket)).reply).toBe("unix:ping");
    expect(server.connections()).toBe(2);
  });

  test("AC-8.2: a launch that fails to start leaves no socket behind", async () => {
    const { egress } = await withService();
    const prepared = await plan();
    const attempt = (directory: string, filesystem = prepared.plan, searched = env().PATH) => startScriptLaunch({ directory, egress, filesystem, argv: [process.execPath], env: { PATH: searched } });
    // (a) the data socket path is too long
    const tooLong = path.join(await networkDirectory(), "x".repeat(MAX_SOCKET_PATH));
    await expect(attempt(tooLong)).rejects.toThrow(/shorter settings\.artifacts/);
    expect(existsSync(tooLong)).toBe(false);
    // (b) bubblewrap cannot be found, or the PATH entry named bwrap is not an executable file
    const withDirectory = await directory("conveyor-bin-");
    mkdirSync(path.join(withDirectory, "bwrap"));
    const withPlainFile = await directory("conveyor-bin-");
    writeFileSync(path.join(withPlainFile, "bwrap"), "", { mode: 0o644 });
    const networkPath = await networkDirectory();
    for (const searched of ["/nonexistent", withDirectory, withPlainFile]) {
      await expect(attempt(networkPath, prepared.plan, searched)).rejects.toThrow(/bubblewrap/);
      expect(entries(networkPath)).toEqual([]);
      expect(await refused(path.join(networkPath, "service-45433.sock"))).toBe("ENOENT");
    }
    // (c) bubblewrap rejects the plan after the proxy and the service relay started
    await expect(attempt(networkPath, { mounts: ["--no-such-option"] })).rejects.toThrow(/bubblewrap failed/);
    expect(entries(networkPath)).toEqual([]);
    expect(await refused(path.join(networkPath, "service-45433.sock"))).toBe("ENOENT");
    expect(await refused(path.join(networkPath, "data.sock"))).toBe("ENOENT");
    // The failed attempts released the directory: a valid launch can use it.
    await launch(egress, "", [], { directory: networkPath });
  });

  test("two live launches cannot share a run directory, and one's cleanup leaves the other's endpoints alone", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const networkPath = await networkDirectory();
    const first = await launch(egress, CONNECT_PROBE, ["api.example.com:443"], { directory: networkPath });
    await expect(launch(egress, "", [], { directory: `${networkPath}/.` })).rejects.toThrow(/already in use/);
    expect(await refused(path.join(networkPath, "data.sock"))).toBe("connected");
    expect(JSON.parse((await run(first)).stdout).results).toEqual({ "api.example.com:443": "200:pong:ping" });
    await first.close();
    expect(entries(networkPath)).toEqual([]);
    const second = await launch(egress, CONNECT_PROBE, ["api.example.com:443"], { directory: networkPath });
    expect(JSON.parse((await run(second)).stdout).results).toEqual({ "api.example.com:443": "200:pong:ping" });
    expect(offline.dialed).toHaveLength(2);
  });

  test("a CONNECT still resolving when the launch closes is never dialed", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    let release: (addresses: string[]) => void = () => {};
    let requested = false;
    const networkPath = await networkDirectory();
    const started = await launch({ ...egress, resolve: () => { requested = true; return new Promise<string[]>((resolve) => { release = resolve; }); } }, "", [], { directory: networkPath });
    const client = net.connect(path.join(networkPath, "data.sock"));
    client.on("error", () => {});
    client.on("connect", () => client.write("CONNECT api.example.com:443 HTTP/1.1\r\nHost: api.example.com:443\r\n\r\n"));
    expect(await until(() => requested)).toBe(true);
    await started.close();
    release(["203.0.113.7"]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(offline.dialed).toEqual([]);
    client.destroy();
  });

  test("AC-8.3: close() does not hang while a script holds an established tunnel open, and releases its upstream", async () => {
    const { offline, egress } = await allowing(["api.example.com"]);
    const networkPath = await networkDirectory();
    const started = await launch(egress, `
      const net = require("node:net");
      const proxy = new URL(process.env.HTTPS_PROXY);
      const socket = net.connect(Number(proxy.port), proxy.hostname);
      let raw = "";
      let established = false;
      socket.on("connect", () => socket.write("CONNECT api.example.com:443 HTTP/1.1\\r\\nHost: api.example.com:443\\r\\n\\r\\n"));
      socket.on("data", (chunk) => {
        raw += chunk.toString();
        if (!established) {
          const end = raw.indexOf("\\r\\n\\r\\n");
          if (end < 0) return;
          if (raw.split(" ")[1] !== "200") { console.log("refused:" + raw.split(" ")[1]); process.exit(4); }
          established = true;
          raw = raw.slice(end + 4);
          socket.write("ping\\n");
        }
        if (raw.includes("\\n")) { console.log("tunnel-open:" + raw.trim()); raw = ""; }
      });
      socket.on("close", () => { console.log("tunnel-closed"); process.exit(0); });
      setTimeout(() => process.exit(3), 20000);
    `, [], { directory: networkPath });
    const child = Bun.spawn(started.argv, { env: started.env, stdout: "pipe", stderr: "pipe" });
    cleanups.push(() => child.kill());
    const reader = child.stdout.getReader();
    let output = "";
    const read = async (marker: string) => {
      while (!output.includes(marker)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`probe ended before ${marker}: ${output}`);
        output += new TextDecoder().decode(value);
      }
    };
    await read("tunnel-open:pong:ping");
    expect(output).not.toContain("tunnel-closed");
    expect(offline.dialed).toEqual([["203.0.113.7", 443]]);
    expect(offline.upstreams()).toBe(1);
    const closed = await Promise.race([started.close().then(() => "closed"), new Promise((resolve) => setTimeout(() => resolve("hung"), 5000))]);
    expect(closed).toBe("closed");
    expect(existsSync(path.join(networkPath, "data.sock"))).toBe(false);
    expect(await until(() => offline.upstreams() === 0)).toBe(true);
    await read("tunnel-closed");
  });
});
