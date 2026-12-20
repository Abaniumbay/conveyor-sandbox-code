import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, realpathSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { startEgressProxy, type EgressProxy } from "../../src/isolation/egress-proxy";
import { serveMcpSocket } from "../../src/isolation/mcp-socket";
import { agentFilesystemCommand, agentFilesystemPlan, privateTmpCommand, sandboxCommand } from "../../src/isolation/sandbox";
import { prepareCodexEnvironment } from "../../src/plugins/codex/home";
import { bwrapUnavailableReason } from "../support/bwrap";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const unavailable = bwrapUnavailableReason();
const describeSandbox = unavailable ? describe.skip : describe;
if (unavailable) console.warn(`SKIPPED sandbox tests: \`bwrap --unshare-net\` is unavailable (${unavailable})`);

test("private-tmp command mounts an isolated /tmp", () => {
  const launch = privateTmpCommand({ argv: ["codex", "exec"], env: { PATH: "/usr/bin" } });
  expect(launch.argv.slice(0, 5)).toEqual(["bwrap", "--die-with-parent", "--dev-bind", "/", "/"]);
  expect(launch.argv.join(" ")).toContain("--tmpfs /tmp");
  expect(launch.argv.slice(-3)).toEqual(["--", "codex", "exec"]);
});

test("SPEC documents the confined filesystem view for every Codex run", async () => {
  const specification = await readFile(path.join(import.meta.dir, "../../SPEC.md"), "utf8");
  expect(specification).toContain("Every Codex agent process");
  expect(specification).toContain("an empty-root Bubblewrap namespace");
  expect(specification).toContain("does not widen the filesystem view");
  expect(specification).toContain("The service's `CODEX_HOME` is never mounted");
});

test("architecture documents the shared confined mount plan", async () => {
  const architecture = await readFile(path.join(import.meta.dir, "../../docs/architecture.md"), "utf8");
  expect(architecture).toContain("Its Bubblewrap namespace has an empty root");
  expect(architecture).toContain("The service's `CODEX_HOME` is never mounted");
  expect(architecture).toContain("Every repository receives filesystem confinement");
});

test("network isolation normalizes a symlinked run temporary directory", async () => {
  const root = await shortTemporaryDirectory("conveyor-isolation-paths-");
  const target = path.join(root, "target");
  const link = path.join(root, "link");
  const runTmp = path.join(target, "run-tmp");
  try {
    await mkdir(runTmp, { recursive: true });
    await symlink(target, link);
    const launch = sandboxCommand({
      argv: ["echo", "x"],
      env: { TMPDIR: path.join(link, "run-tmp") },
      dataProxySocket: "/tmp/conveyor-proxy.sock",
    });
    const command = launch.argv.join(" ");
    expect(command).not.toContain(link);
    if (runTmp.startsWith("/tmp/")) expect(command).toContain(`--bind ${runTmp} ${runTmp}`);
    else expect(command).not.toContain(`--bind ${runTmp} ${runTmp}`);
    expect(launch.env.TMPDIR).toBe(runTmp);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("network isolation masks an undeclared active host Unix socket in its launch plan", async () => {
  const root = await shortTemporaryDirectory("conveyor-plan-socket-", { socketPath: "host.sock", visibleInSandbox: true });
  const socket = path.join(root, "host.sock");
  const server = await listenUnixSocket(socket);
  try {
    const launch = sandboxCommand({ argv: ["echo", "x"], env: { PATH: process.env.PATH ?? "" }, dataProxySocket: "/tmp/conveyor-proxy.sock" });
    expect(launch.argv).toContain("--ro-bind");
    expect(launch.argv.join("\u0000")).toContain(`--ro-bind\u0000/dev/null\u0000${socket}`);
  } finally {
    await closeServer(server);
    await rm(root, { recursive: true, force: true });
  }
});

test("network isolation retains explicitly forwarded proxy and MCP sockets in its launch plan", async () => {
  const root = await shortTemporaryDirectory("conveyor-forward-sockets-", { socketPath: "data.sock", visibleInSandbox: true });
  const dataSocket = path.join(root, "data.sock");
  const mcpSocket = path.join(root, "mcp.sock");
  const postgresSocket = path.join(root, "postgres.sock");
  const [dataServer, mcpServer, postgresServer] = await Promise.all([
    listenUnixSocket(dataSocket),
    listenUnixSocket(mcpSocket),
    listenUnixSocket(postgresSocket),
  ]);
  try {
    const launch = sandboxCommand({
      argv: ["echo", "x"],
      env: { PATH: process.env.PATH ?? "" },
      dataProxySocket: dataSocket,
      localServices: [{ port: 54_321, socket: postgresSocket }],
      mcp: { port: 41_234, socket: mcpSocket },
    });
    const mounts = launch.argv.join("\u0000");
    expect(mounts).not.toContain(`--ro-bind\u0000/dev/null\u0000${dataSocket}`);
    expect(mounts).not.toContain(`--ro-bind\u0000/dev/null\u0000${mcpSocket}`);
    expect(mounts).not.toContain(`--ro-bind\u0000/dev/null\u0000${postgresSocket}`);
    expectLoopbackOnly(launch.dataEnv);
  } finally {
    await Promise.all([
      closeServer(dataServer),
      closeServer(mcpServer),
      closeServer(postgresServer),
    ]);
    await rm(root, { recursive: true, force: true });
  }
});

const LOOPBACK = ["127.0.0.1", "::1", "localhost"];
function expectLoopbackOnly(env: Record<string, string>) {
  for (const name of ["NO_PROXY", "no_proxy"]) {
    expect([name, (env[name] ?? "").split(",").sort()]).toEqual([name, LOOPBACK]);
  }
  expect(env.NO_PROXY).toBe(env.no_proxy);
}

test("AC-1.1/AC-2.1/AC-6.2: without forwards NO_PROXY and no_proxy list exactly the loopback names", () => {
  const plain = sandboxCommand({ argv: ["echo", "x"], env: { PATH: "/usr/bin" }, dataProxySocket: "/tmp/d.sock" });
  expectLoopbackOnly(plain.env);
  expectLoopbackOnly(plain.dataEnv);
  const control = sandboxCommand({ argv: ["echo", "x"], env: { PATH: "/usr/bin" }, dataProxySocket: "/tmp/d.sock", controlProxySocket: "/tmp/c.sock", controlToken: "token-1" });
  expectLoopbackOnly(control.env);
  expectLoopbackOnly(control.dataEnv);
  expect(control.env.HTTP_PROXY).toBe("");
});

test("AC-3.1/AC-6.2: a declared local service keeps the same loopback list", () => {
  const launch = sandboxCommand({
    argv: ["echo", "x"],
    env: { PATH: "/usr/bin" },
    dataProxySocket: "/tmp/d.sock",
    controlProxySocket: "/tmp/c.sock",
    controlToken: "token-1",
    localServices: [{ port: 54_321, socket: "/tmp/pg.sock" }],
  });
  expectLoopbackOnly(launch.env);
  expectLoopbackOnly(launch.dataEnv);
});

const TOKEN = "per-run-token-1234";
const PROBES = `
import net from "node:net";
const timeout = (ms) => new Promise((resolve) => { const timer = setTimeout(() => resolve({ error: "timeout" }), ms); timer.unref(); });
export function via(proxyUrl, host) {

  const url = new URL(proxyUrl);
  const attempt = new Promise((resolve) => {
    const socket = net.connect(Number(url.port), url.hostname);
    let raw = "";
    socket.on("error", (error) => resolve({ error: error.code ?? String(error) }));
    socket.on("data", (chunk) => {
      raw += chunk.toString();
      if (raw.startsWith("HTTP/1.1 200") && !raw.includes("pong:")) return socket.write("ping");
      if (raw.includes("pong:")) { socket.destroy(); return resolve({ status: 200, echo: raw.split("\\r\\n\\r\\n")[1] }); }
      if (raw.includes("\\r\\n\\r\\n")) { socket.destroy(); resolve({ status: Number(raw.split(" ")[1]) }); }
    });
    const auth = url.username ? "Proxy-Authorization: Basic " + Buffer.from(url.username + ":" + url.password).toString("base64") + "\\r\\n" : "";
    socket.write("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\n" + auth + "\\r\\n");
  });
  return Promise.race([attempt, timeout(3000)]);
}
export function direct(host, port) {
  const attempt = new Promise((resolve) => {
    const socket = net.connect(port, host);
    socket.on("connect", () => { socket.destroy(); resolve({ connected: true }); });
    socket.on("error", (error) => resolve({ error: error.code ?? String(error) }));
  });
  return Promise.race([attempt, timeout(3000)]);
}
`;

const HARNESS = `
import { via, direct } from "./probes.ts";
const mode = process.argv[2];
const own = process.env.HTTPS_PROXY;
if (mode === "child") {
  const proxy = process.env.HTTPS_PROXY;
  const out = {
    model: await via(proxy, "model.fake.test"),
    github: await via(proxy, "api.github.com"),
    registry: await via(proxy, "registry.fake.test"),
    directAddress: await direct("203.0.113.2", 443),
    directHost: await direct("127.0.0.1", Number(process.env.DIRECT_PORT)),
    credentialNames: Object.keys(process.env).filter((name) => /TOKEN|SECRET|PASSWORD|^GH_|CREDENTIAL/i.test(name)),
    leaksToken: Object.values(process.env).some((value) => String(value).includes(process.env.RUN_TOKEN ?? "no-token")),
    proxyUrl: proxy,
  };
  console.log(JSON.stringify(out));
} else {
  const noAuth = new URL(own); noAuth.username = ""; noAuth.password = "";
  const childEnv = JSON.parse(process.env.CHILD_ENV);
  const child = Bun.spawnSync([process.execPath, import.meta.path, "child"], { env: childEnv, stdout: "pipe" });
  console.log(JSON.stringify({
    model: await via(own, "model.fake.test"),
    modelWithoutToken: await via(noAuth.toString(), "model.fake.test"),
    githubViaControl: await via(own, "api.github.com"),
    registryViaControl: await via(own, "registry.fake.test"),
    directAddress: await direct("203.0.113.1", 443),
    child: JSON.parse(child.stdout.toString()),
  }));
}
`;

let directory: string;
let data: EgressProxy;
let control: EgressProxy;
let upstreams: net.Server[] = [];
let hostEchoPort = 0;

async function echo(): Promise<{ server: net.Server; port: number }> {
  const server = net.createServer((socket) => {
    socket.on("data", (chunk) => socket.write(`pong:${chunk}`));
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  upstreams.push(server);
  return { server, port: (server.address() as net.AddressInfo).port };
}

async function listenUnixSocket(socket: string): Promise<net.Server> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socket, () => resolve());
  });
  return server;
}

async function closeServer(server: net.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function sandboxSocketProbe(socketPath: string): Promise<string> {
  const sandboxed = sandboxCommand({
    argv: [process.execPath, "-e", `
      const net = require("node:net");
      const socket = net.connect(process.argv[1]);
      const done = (result) => { console.log(result); process.exit(0); };
      const timeout = setTimeout(() => done("timeout"), 1000);
      socket.on("connect", () => { clearTimeout(timeout); socket.destroy(); done("connected"); });
      socket.on("error", () => { clearTimeout(timeout); done("denied"); });
    `, socketPath],
    env: { PATH: process.env.PATH ?? "" },
    dataProxySocket: data.socketPath,
  });
  const child = Bun.spawn(sandboxed.argv, { env: sandboxed.env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`socket probe exited ${code}: ${err}`);
  return out.trim();
}

async function sandboxServiceProbe(port: number, localServices: readonly { port: number; socket: string }[] = []): Promise<string> {
  const sandboxed = sandboxCommand({
    argv: [process.execPath, "-e", `
      const net = require("node:net");
      const socket = net.connect(Number(process.argv[1]), "127.0.0.1");
      const done = (result) => { console.log(result); process.exit(0); };
      const timeout = setTimeout(() => done("timeout"), 1000);
      socket.on("connect", () => socket.write("ping"));
      socket.on("data", (chunk) => { clearTimeout(timeout); socket.destroy(); done(chunk.toString()); });
      socket.on("error", () => { clearTimeout(timeout); done("denied"); });
    `, String(port)],
    env: { PATH: process.env.PATH ?? "" },
    dataProxySocket: data.socketPath,
    ...(localServices.length > 0 ? { localServices } : {}),
  });
  const child = Bun.spawn(sandboxed.argv, { env: sandboxed.env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`service probe exited ${code}: ${err}`);
  return out.trim();
}

beforeAll(async () => {
  if (unavailable) return;
  directory = await shortTemporaryDirectory("conveyor-sbx-", {
    socketPath: "control.sock",
    visibleInSandbox: true,
  });
  await writeFile(path.join(directory, "probes.ts"), PROBES);
  await writeFile(path.join(directory, "harness.ts"), HARNESS);
  const model = await echo();
  const registry = await echo();
  hostEchoPort = (await echo()).port;
  const addresses: Record<string, string> = {
    "model.fake.test": "203.0.113.1",
    "registry.fake.test": "203.0.113.2",
    "api.github.com": "203.0.113.3",
  };
  const targets: Record<string, number> = { "203.0.113.1": model.port, "203.0.113.2": registry.port };
  const shared = {
    resolve: async (host: string) => (addresses[host] ? [addresses[host]!] : []),
    dial: (address: string) => net.connect(targets[address] ?? 1, "127.0.0.1"),
  };
  data = await startEgressProxy({ socketPath: path.join(directory, "d.sock"), allowedHosts: ["registry.fake.test"], ...shared });
  control = await startEgressProxy({ socketPath: path.join(directory, "c.sock"), allowedHosts: ["model.fake.test"], token: TOKEN, ...shared });
});

afterAll(async () => {
  if (unavailable) return;
  await data.close();
  await control.close();
  for (const server of upstreams) server.close();
  await rm(directory, { recursive: true, force: true });
});

async function runHarness(access: "read-only" | "workspace-write"): Promise<any> {
  const parent = { PATH: process.env.PATH, HOME: process.env.HOME, GH_TOKEN: "ghp_secret", GITHUB_TOKEN: "ghs_secret", HTTPS_PROXY: "http://u:p@corp:3128" };
  const env = await prepareCodexEnvironment({
    artifactsDirectory: path.join(directory, `run-${access}`),
    workspace: directory,
    parent,
    variables: { PATH: process.env.PATH ?? "", RUN_TOKEN: TOKEN, ACCESS: access },
  });
  const sandboxed = sandboxCommand({
    argv: [process.execPath, path.join(directory, "harness.ts")],
    env,
    dataProxySocket: data.socketPath,
    controlProxySocket: control.socketPath,
    controlToken: TOKEN,
  });
  const childEnv = { PATH: env.PATH ?? "", HOME: env.HOME ?? "", ...sandboxed.dataEnv, DIRECT_PORT: String(hostEchoPort) };
  const child = Bun.spawn(sandboxed.argv, { env: { ...sandboxed.env, CHILD_ENV: JSON.stringify(childEnv) }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`harness exited ${code}: ${err}`);
  return JSON.parse(out);
}

describeSandbox("sandboxCommand (bwrap --unshare-net)", () => {
  setDefaultTimeout(30_000);
  test("argv wraps the bridge in a fresh network namespace", () => {
    const sandboxed = sandboxCommand({ argv: ["echo", "x"], env: { PATH: "/usr/bin" }, dataProxySocket: "/tmp/d.sock" });
    expect(sandboxed.argv.slice(0, 7)).toEqual(["bwrap", "--unshare-net", "--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/"]);
    expect(sandboxed.argv).toContain("--proc");
    expect(sandboxed.argv.join(" ")).toContain("--tmpfs /tmp");
    expect(sandboxed.argv).toContain("--");
  });

  test("a run's temp directory under /tmp stays visible behind the private /tmp", async () => {
    const runTmp = await mkdtemp("/tmp/conveyor-run-");
    try {
      const argv = (env: Record<string, string>) => sandboxCommand({ argv: ["echo", "x"], env, dataProxySocket: "/tmp/d.sock" }).argv.join(" ");
      expect(argv({ TMPDIR: runTmp })).toContain(`--tmpfs /tmp --bind ${runTmp} ${runTmp}`);
      expect(argv({ TMPDIR: "/var/tmp" })).not.toContain("--bind");
      expect(argv({ TMPDIR: "/tmp/conveyor-run-missing" })).not.toContain("--bind");
    } finally {
      await rm(runTmp, { recursive: true, force: true });
    }
  });

  test("a private-tmp launch cannot persist a host /tmp write", async () => {
    const marker = `/tmp/conveyor-private-tmp-${process.pid}-${Date.now()}`;
    const sandboxed = privateTmpCommand({
      argv: ["sh", "-c", `test ! -e ${marker}; echo private > ${marker}; test -e ${marker}`],
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(await Bun.spawn(sandboxed.argv, { env: sandboxed.env }).exited).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  test.each(["read-only", "workspace-write"] as const)(
    "harness reaches the model host only through the token proxy; its commands cannot (%s)",
    async (access) => {
      const result = await runHarness(access);
      expect(result.model).toEqual({ status: 200, echo: "pong:ping" });
      expect(result.modelWithoutToken).toEqual({ status: 407 });
      expect(result.githubViaControl).toEqual({ status: 403 });
      expect(result.registryViaControl).toEqual({ status: 403 });
      expect(result.directAddress.connected).toBeUndefined();
      expect(result.directAddress.error).toMatch(/^E(CONNREFUSED|NETUNREACH)$/);
      expect(result.child.model).toEqual({ status: 403 });
      expect(result.child.github).toEqual({ status: 403 });
      expect(result.child.registry).toEqual({ status: 200, echo: "pong:ping" });
      expect(result.child.directAddress.error).toMatch(/^E(CONNREFUSED|NETUNREACH)$/);
      expect(result.child.directHost.error).toMatch(/^E(CONNREFUSED|NETUNREACH)$/);
      expect(result.child.credentialNames).toEqual([]);
      expect(result.child.leaksToken).toBe(false);
      expect(result.child.proxyUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    },
  );

  test("both access levels see identical network behaviour", async () => {
    const [readOnly, writable] = await Promise.all([runHarness("read-only"), runHarness("workspace-write")]);
    expect(writable.child).toEqual(readOnly.child);
  });

  test("the namespace has a working loopback and no host services", async () => {
    const sandboxed = sandboxCommand({
      argv: [process.execPath, "-e", `
        const net = require("node:net");
        const s = net.connect(${hostEchoPort}, "127.0.0.1");
        s.on("connect", () => { console.log("reached"); process.exit(0); });
        s.on("error", (e) => { console.log(e.code); process.exit(0); });`],
      env: { PATH: process.env.PATH ?? "" },
      dataProxySocket: data.socketPath,
    });
    const child = Bun.spawn(sandboxed.argv, { env: sandboxed.env, stdout: "pipe" });
    expect((await new Response(child.stdout).text()).trim()).toBe("ECONNREFUSED");
  });

  test("forwards a declared Unix service only into the sandbox that declares it", async () => {
    const root = await shortTemporaryDirectory("conveyor-local-service-", { socketPath: "postgres.sock", visibleInSandbox: true });
    const socket = path.join(root, "postgres.sock");
    const port = 45_432;
    const service = net.createServer((connection) => connection.on("data", (chunk) => connection.write(`postgres:${chunk}`)));
    await new Promise<void>((resolve, reject) => {
      service.once("error", reject);
      service.listen(socket, () => resolve());
    });
    try {
      expect(await sandboxServiceProbe(port, [{ port, socket }])).toBe("postgres:ping");
      expect(await sandboxServiceProbe(port)).toBe("denied");
    } finally {
      await closeServer(service);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("propagates the wrapped command's exit code", async () => {
    const sandboxed = sandboxCommand({ argv: ["sh", "-c", "exit 7"], env: { PATH: process.env.PATH ?? "" }, dataProxySocket: data.socketPath });
    expect(await Bun.spawn(sandboxed.argv, { env: sandboxed.env }).exited).toBe(7);
  });

  const pgrep = (pattern: string): boolean => Bun.spawnSync(["pgrep", "-f", pattern]).exitCode === 0;

  test.each(["SIGTERM", "SIGKILL"] as const)("%s to the wrapper leaves no wrapped grandchild running", async (signal) => {
    const marker = signal === "SIGTERM" ? "sleep 41" : "sleep 42";
    const sandboxed = sandboxCommand({ argv: ["sh", "-c", `${marker} & wait`], env: { PATH: process.env.PATH ?? "" }, dataProxySocket: data.socketPath });
    const child = Bun.spawn(sandboxed.argv, { env: sandboxed.env });
    for (let i = 0; i < 50 && !pgrep(marker); i++) await Bun.sleep(100);
    expect(pgrep(marker)).toBe(true);
    child.kill(signal);
    await child.exited;
    for (let i = 0; i < 50 && pgrep(marker); i++) await Bun.sleep(100);
    expect(pgrep(marker)).toBe(false);
  });

  test("host sockets under /tmp are not visible inside the sandbox", async () => {
    const hostSocket = path.join("/tmp", `conveyor-sbx-${process.pid}.sock`);
    const server = net.createServer().listen(hostSocket);
    await new Promise((resolve) => server.once("listening", resolve));
    try {
      const sandboxed = sandboxCommand({ argv: ["sh", "-c", `test -e ${hostSocket} && echo visible || echo hidden`], env: { PATH: process.env.PATH ?? "" }, dataProxySocket: data.socketPath });
      const child = Bun.spawn(sandboxed.argv, { env: sandboxed.env, stdout: "pipe" });
      expect((await new Response(child.stdout).text()).trim()).toBe("hidden");
    } finally {
      server.close();
    }
  });

  test("denies an undeclared host Unix socket outside the temporary-directory masks", async () => {
    const root = await shortTemporaryDirectory("conveyor-host-socket-", { socketPath: "host.sock", visibleInSandbox: true });
    const socket = path.join(root, "host.sock");
    const server = await listenUnixSocket(socket);
    try {
      expect(await sandboxSocketProbe(socket)).toBe("denied");
    } finally {
      await closeServer(server);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("denies a symlink to an undeclared host Unix socket", async () => {
    const root = await shortTemporaryDirectory("conveyor-host-symlink-", { socketPath: "target.sock", visibleInSandbox: true });
    const socket = path.join(root, "target.sock");
    const link = path.join(root, "link.sock");
    const server = await listenUnixSocket(socket);
    try {
      await symlink(socket, link);
      expect(await sandboxSocketProbe(link)).toBe("denied");
    } finally {
      await closeServer(server);
      await rm(root, { recursive: true, force: true });
    }
  });

  test("denies the host Docker socket when present", async () => {
    const dockerSocket = ["/var/run/docker.sock", "/run/docker.sock"].find((socket) => {
      try {
        return statSync(socket).isSocket();
      } catch {
        return false;
      }
    });
    if (!dockerSocket) return;
    expect(await sandboxSocketProbe(dockerSocket)).toBe("denied");
  });

  test("host processes are not visible inside the sandbox", async () => {
    const sandboxed = sandboxCommand({ argv: ["sh", "-c", "ls /proc | grep -c '^[0-9]'"], env: { PATH: process.env.PATH ?? "" }, dataProxySocket: data.socketPath });
    const child = Bun.spawn(sandboxed.argv, { env: sandboxed.env, stdout: "pipe" });
    expect(Number((await new Response(child.stdout).text()).trim())).toBeLessThan(20);
  });

  test("MCP forward exposes only the service's MCP endpoint on the exact port", async () => {
    const socket = path.join(directory, "mcp.sock");
    const server = serveMcpSocket({
      socket,
      handler: async (request) => new Response(JSON.stringify({ path: new URL(request.url).pathname }), { headers: { "content-type": "application/json" } }),
    });
    try {
      const probe = await Bun.serve({ port: 0, fetch: () => new Response("x") });
      const otherPort = probe.port ?? 45_000;
      await probe.stop(true);
      const mcpPort = otherPort + 1 > 65_000 ? otherPort - 1 : otherPort + 1;
      const sandboxed = sandboxCommand({
        argv: [process.execPath, "-e", `
          const base = "http://127.0.0.1:${mcpPort}";
          const mcp = await (await fetch(base + "/internal/mcp", { method: "POST", body: "{}" })).json();
          const other = (await fetch(base + "/internal/other")).status;
          const elsewhere = await fetch("http://127.0.0.1:${otherPort}/").then(() => "reached", (e) => "refused");
          console.log(JSON.stringify({ mcp, other, elsewhere }));`],
        env: { PATH: process.env.PATH ?? "" },
        dataProxySocket: data.socketPath,
        mcp: { port: mcpPort, socket },
      });
      const child = Bun.spawn(sandboxed.argv, { env: sandboxed.env, stdout: "pipe", stderr: "pipe" });
      const out = await new Response(child.stdout).text();
      if (!out) throw new Error(await new Response(child.stderr).text());
      expect(JSON.parse(out)).toEqual({ mcp: { path: "/internal/mcp" }, other: 404, elsewhere: "refused" });
    } finally {
      await server.stop(true);
    }
  });
});

describeSandbox("confined agent git worktree rewrites packed-refs", () => {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  const gitIn = (cwd: string, ...args: string[]) => {
    const child = Bun.spawnSync(["git", "-c", "user.name=C", "-c", "user.email=c@example.com", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    return child.stdout.toString().trim();
  };

  async function repository() {
    const root = await shortTemporaryDirectory("conveyor-pr-", { visibleInSandbox: true });
    roots.push(root);
    const source = path.join(root, "source");
    const workspace = path.join(root, "workspace");
    const artifacts = path.join(root, "artifacts");
    const home = path.join(artifacts, "home");
    const scratch = path.join(artifacts, "scratch");
    for (const directory of [source, home, scratch]) await mkdir(directory, { recursive: true });
    gitIn(source, "init", "--quiet", "-b", "main");
    await writeFile(path.join(source, "file"), "base\n");
    gitIn(source, "add", ".");
    gitIn(source, "commit", "--quiet", "-m", "base");
    gitIn(source, "branch", "packed");
    gitIn(source, "worktree", "add", "--quiet", "-b", "feature", workspace, "main");
    gitIn(source, "pack-refs", "--all");
    return { source, workspace, artifacts, home, scratch };
  }

  async function confined(files: Awaited<ReturnType<typeof repository>>, script: string) {
    const { agentFilesystemCommand } = await import("../../src/isolation/sandbox");
    const env = { PATH: process.env.PATH ?? "", HOME: files.home, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const launch = agentFilesystemCommand({
      command: "/bin/sh", env, workspace: files.workspace, artifacts: files.artifacts, home: files.home, scratch: files.scratch,
      writable: [files.workspace, files.home, files.scratch], writableGit: true, runtime: ["/usr/bin/git"],
    }, ["/bin/sh", "-c", script]);
    const child = Bun.spawnSync(launch.argv, { cwd: files.workspace, env: launch.env, stdout: "pipe", stderr: "pipe" });
    return { code: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
  }
  const ident = "git -c user.name=C -c user.email=c@example.com";

  test("deletes a packed branch", async () => {
    const files = await repository();
    const result = await confined(files, "git branch -D packed");
    expect(result.err).not.toContain("packed-refs.lock");
    expect(result.code).toBe(0);
    expect(gitIn(files.source, "branch", "--list", "packed")).toBe("");
  });

  test("quits a conflicted cherry-pick without sequencer state", async () => {
    const files = await repository();
    gitIn(files.source, "checkout", "--quiet", "packed");
    await writeFile(path.join(files.source, "file"), "other\n");
    gitIn(files.source, "commit", "--quiet", "-am", "other");
    gitIn(files.source, "checkout", "--quiet", "main");
    await writeFile(path.join(files.workspace, "file"), "mine\n");
    gitIn(files.workspace, "commit", "--quiet", "-am", "mine");
    const result = await confined(files, `${ident} cherry-pick packed >/dev/null 2>&1; ${ident} cherry-pick --quit`);
    expect(result.err).not.toContain("packed-refs.lock");
    expect(result.code).toBe(0);
    const gitDir = gitIn(files.workspace, "rev-parse", "--absolute-git-dir");
    expect(existsSync(path.join(gitDir, "sequencer"))).toBe(false);
    expect(existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"))).toBe(false);
  });

  test("rebases updating a packed ref", async () => {
    const files = await repository();
    await writeFile(path.join(files.workspace, "extra"), "x\n");
    gitIn(files.workspace, "add", ".");
    gitIn(files.workspace, "commit", "--quiet", "-m", "feature");
    gitIn(files.workspace, "pack-refs", "--all");
    gitIn(files.source, "checkout", "--quiet", "packed");
    await writeFile(path.join(files.source, "side"), "y\n");
    gitIn(files.source, "add", ".");
    gitIn(files.source, "commit", "--quiet", "-m", "side");
    const result = await confined(files, `${ident} rebase packed`);
    expect(result.err).not.toContain("packed-refs.lock");
    expect(result.code).toBe(0);
    expect(gitIn(files.workspace, "log", "--format=%s", "packed..feature")).toBe("feature");
  });

  test("keeps config and hooks read-only", async () => {
    const files = await repository();
    const common = path.join(files.source, ".git");
    await mkdir(path.join(common, "hooks"), { recursive: true });
    const before = await readFile(path.join(common, "config"), "utf8");
    const result = await confined(files, `echo x >> '${common}/config'; echo cfg=$?; echo x > '${common}/hooks/pre-commit'; echo hook=$?`);
    expect(result.out).not.toContain("cfg=0");
    expect(result.out).not.toContain("hook=0");
    expect(await readFile(path.join(common, "config"), "utf8")).toBe(before);
    expect(existsSync(path.join(common, "hooks", "pre-commit"))).toBe(false);
  });

  test("keeps the common directory read-only when hooks is missing", async () => {
    const files = await repository();
    const common = path.join(files.source, ".git");
    await rm(path.join(common, "hooks"), { recursive: true, force: true });
    const result = await confined(files, `mkdir '${common}/hooks'; echo mk=$?; echo x > '${common}/hooks/post-checkout'; echo hook=$?`);
    expect(result.out).not.toContain("mk=0");
    expect(result.out).not.toContain("hook=0");
    expect(existsSync(path.join(common, "hooks"))).toBe(false);
  });

  test("keeps the common directory read-only when hooks is a symlink", async () => {
    const files = await repository();
    const common = path.join(files.source, ".git");
    const elsewhere = path.join(files.source, "elsewhere-hooks");
    await rm(path.join(common, "hooks"), { recursive: true, force: true });
    await mkdir(elsewhere, { recursive: true });
    await symlink(elsewhere, path.join(common, "hooks"));
    const result = await confined(files, `echo x > '${common}/hooks/post-checkout'; echo hook=$?; rm '${common}/hooks'; echo rm=$?`);
    expect(result.out).not.toContain("hook=0");
    expect(result.out).not.toContain("rm=0");
    expect(existsSync(path.join(elsewhere, "post-checkout"))).toBe(false);
  });
});

describeSandbox("confined agent in a standalone release layout", () => {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  async function layout(options: { manifest: boolean; name?: string }) {
    const root = await shortTemporaryDirectory("conveyor-standalone-", { visibleInSandbox: true });
    roots.push(root);
    const codex = path.join(root, ".codex");
    const releases = path.join(codex, "packages", "standalone", "releases");
    const release = path.join(releases, "1.0.0");
    const other = path.join(releases, "0.9.0");
    for (const directory of [path.join(release, "bin"), path.join(release, "codex-resources"), path.join(other, "bin"), path.join(root, "bin"), path.join(root, "run", "home"), path.join(root, "run", "scratch"), path.join(root, "workspace")]) {
      await mkdir(directory, { recursive: true });
    }
    const executable = path.join(release, "bin", options.name ?? "codex");
    await writeFile(executable, '#!/bin/sh\nexec "$(dirname "$(readlink -f "$0")")/codex-code-mode-host" "$@"\n');
    await writeFile(path.join(release, "bin", "codex-code-mode-host"), "#!/bin/sh\necho host-ran\n");
    await chmod(executable, 0o755);
    await chmod(path.join(release, "bin", "codex-code-mode-host"), 0o755);
    await writeFile(path.join(release, "codex-resources", "resource"), "resource");
    await writeFile(path.join(other, "bin", "codex"), "other release");
    await writeFile(path.join(codex, "auth.json"), "credentials");
    if (options.manifest) await writeFile(path.join(release, "codex-package.json"), "{}");
    await symlink(executable, path.join(root, "bin", "codex"));
    const env = { PATH: `${path.join(root, "bin")}:/usr/bin:/bin`, HOME: path.join(root, "run", "home") };
    const filesystem = { command: "codex", env, workspace: path.join(root, "workspace"), artifacts: path.join(root, "run"), home: env.HOME, scratch: path.join(root, "run", "scratch"), releaseManifest: "codex-package.json" };
    return { root, release, other, codex, filesystem };
  }

  const run = (filesystem: Parameters<typeof agentFilesystemCommand>[0], argv: string[]) => {
    const launch = agentFilesystemCommand(filesystem, argv);
    const child = Bun.spawnSync(launch.argv, { env: launch.env, stdout: "pipe", stderr: "pipe" });
    return { code: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
  };

  test("plan mounts the release root read-only, with its helper and resources", async () => {
    const { release, filesystem } = await layout({ manifest: true });
    const { mounts } = agentFilesystemPlan(filesystem);
    const resolvedRelease = (await import("node:fs")).realpathSync(release);
    expect(mounts.join("\0")).toContain(["--ro-bind", resolvedRelease, resolvedRelease].join("\0"));
    const probe = run(filesystem, ["codex"]);
    expect(probe.err).toBe("");
    const resources = run(filesystem, ["/usr/bin/test", "-f", path.join(resolvedRelease, "codex-resources", "resource")]);
    expect(resources.code).toBe(0);
  });

  test("runs the helper behind a PATH symlink, hides credentials and other releases, and is read-only", async () => {
    const { release, other, codex, filesystem } = await layout({ manifest: true });
    const real = (await import("node:fs")).realpathSync(release);
    const launched = run(filesystem, ["codex"]);
    expect(launched.out.trim()).toBe("host-ran");
    expect(run(filesystem, ["/usr/bin/test", "-e", path.join(codex, "auth.json")]).code).not.toBe(0);
    expect(run(filesystem, ["/usr/bin/test", "-e", path.join((await import("node:fs")).realpathSync(other), "bin", "codex")]).code).not.toBe(0);
    expect(run(filesystem, ["/bin/sh", "-c", `echo x > ${path.join(real, "codex-resources", "resource")}`]).code).not.toBe(0);
  });

  test("a plain single-file executable mounts only itself", async () => {
    const { release, filesystem } = await layout({ manifest: false });
    const real = (await import("node:fs")).realpathSync(release);
    expect(run(filesystem, ["codex"]).code).not.toBe(0);
    expect(run(filesystem, ["/usr/bin/test", "-x", path.join(real, "bin", "codex")]).code).toBe(0);
    expect(run(filesystem, ["/usr/bin/test", "-e", path.join(real, "bin", "codex-code-mode-host")]).code).not.toBe(0);
    expect(agentFilesystemPlan(filesystem).mounts.join("\0")).not.toContain(["--ro-bind", real, real].join("\0"));
  });

  test("a single-file Claude executable under versions/ mounts only itself", async () => {
    const { root, filesystem } = await layout({ manifest: false });
    const versions = path.join(root, "claude", "versions");
    await mkdir(versions, { recursive: true });
    await writeFile(path.join(versions, "2.0.0"), "#!/bin/sh\necho claude\n");
    await writeFile(path.join(versions, "2.0.1"), "sibling");
    await chmod(path.join(versions, "2.0.0"), 0o755);
    const real = (await import("node:fs")).realpathSync(versions);
    const claude = { ...filesystem, command: path.join(real, "2.0.0") };
    expect(run(claude, [claude.command]).out.trim()).toBe("claude");
    expect(run(claude, ["/usr/bin/test", "-e", path.join(real, "2.0.1")]).code).not.toBe(0);
    expect(agentFilesystemPlan(claude).mounts.join("\0")).not.toContain(["--ro-bind", real, real].join("\0"));
  });
});

describe("agent filesystem plan for installation layouts", () => {
  const roots: string[] = [];
  afterAll(async () => {
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  async function install(manifest: boolean) {
    const root = await shortTemporaryDirectory("conveyor-plan-", { visibleInSandbox: true });
    roots.push(root);
    const release = path.join(root, "releases", "1.0.0");
    await mkdir(path.join(release, "bin"), { recursive: true });
    for (const directory of ["workspace", "run/home", "run/scratch"]) await mkdir(path.join(root, directory), { recursive: true });
    await writeFile(path.join(release, "bin", "codex"), "#!/bin/sh\n");
    await chmod(path.join(release, "bin", "codex"), 0o755);
    if (manifest) await writeFile(path.join(release, "codex-package.json"), "{}");
    const env = { PATH: "/usr/bin:/bin" };
    return { release, executable: path.join(release, "bin", "codex"), options: { command: path.join(release, "bin", "codex"), env, workspace: path.join(root, "workspace"), artifacts: path.join(root, "run"), home: path.join(root, "run", "home"), scratch: path.join(root, "run", "scratch"), releaseManifest: "codex-package.json" } };
  }

  const binds = (mounts: string[]) => mounts.flatMap((mount, index) => mount === "--ro-bind" ? [mounts[index + 1]!] : []);

  test("mounts the release root read-only when codex-package.json is a regular file", async () => {
    const { release, options } = await install(true);
    const real = realpathSync(release);
    const { mounts } = agentFilesystemPlan(options);
    expect(binds(mounts)).toContain(real);
    expect(binds(mounts)).not.toContain(path.dirname(real));
  });

  test("mounts only the resolved file when there is no codex-package.json", async () => {
    const { release, executable, options } = await install(false);
    const { mounts } = agentFilesystemPlan(options);
    expect(binds(mounts)).toContain(realpathSync(executable));
    expect(binds(mounts)).not.toContain(realpathSync(release));
  });

  test("a manifest makes no release root when the harness names none", async () => {
    const { release, executable, options } = await install(true);
    const { releaseManifest: _manifest, ...unnamed } = options;
    expect(binds(agentFilesystemPlan(unnamed).mounts)).toContain(realpathSync(executable));
    expect(binds(agentFilesystemPlan(unnamed).mounts)).not.toContain(realpathSync(release));
  });

  test("a directory named codex-package.json does not make a release root", async () => {
    const { release, executable, options } = await install(false);
    await mkdir(path.join(release, "codex-package.json"));
    expect(binds(agentFilesystemPlan(options).mounts)).toEqual(expect.arrayContaining([realpathSync(executable)]));
    expect(binds(agentFilesystemPlan(options).mounts)).not.toContain(realpathSync(release));
  });

  test("a single-file Claude executable under versions/ mounts only itself", async () => {
    const { release, options } = await install(false);
    const versions = path.join(path.dirname(release), "claude-versions");
    await mkdir(versions);
    await writeFile(path.join(versions, "2.0.0"), "#!/bin/sh\n");
    await chmod(path.join(versions, "2.0.0"), 0o755);
    const real = realpathSync(versions);
    const { mounts } = agentFilesystemPlan({ ...options, command: path.join(real, "2.0.0") });
    expect(binds(mounts)).toContain(path.join(real, "2.0.0"));
    expect(binds(mounts)).not.toContain(real);
  });
});
