import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { removeContainer, renderContainerArgv, withoutInheritedProxies } from "../../src/isolation/container-launch";
import { bwrapUnavailableReason } from "../support/bwrap";
import { startContainerNetwork, type ContainerNetworkOptions, type ContainerRunNetwork } from "../../src/isolation/container-network";
import { hostPlatform } from "../../src/isolation/image-preparation";
import type { EgressInput } from "../../src/isolation/run-network";
import { agentFilesystemPlan, dataProxyEndpoint, PROXY_VARIABLES, sandboxCommand } from "../../src/isolation/sandbox";
import { startScriptLaunch } from "../../src/isolation/script-network";
import { REAL_ENGINES, TEST_IMAGE, unusableReason } from "../support/container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(60_000);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function directory(prefix = "cv-cn-"): Promise<string> {
  const created = await shortTemporaryDirectory(prefix, { visibleInSandbox: true, socketPath: "net/service-65535.sock" });
  cleanups.push(() => rm(created, { recursive: true, force: true }));
  return created;
}

/** A host listener answering each connection with `reply` and counting connections. */
async function listener(host: string, reply = "") {
  let count = 0;
  const server = net.createServer((connection) => { count += 1; connection.on("error", () => undefined); connection.end(reply); });
  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { port: (server.address() as net.AddressInfo).port, connections: () => count };
}

/** Echo server that answers each line with `pong:<line>` (what a tunnelled connection reaches). */
async function echo() {
  const server = net.createServer((connection) => { connection.on("error", () => undefined); connection.on("data", (chunk) => connection.write(`pong:${chunk.toString().trim()}\n`)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as net.AddressInfo).port;
}

/** A policy whose names resolve to an unroutable address that `dial` replaces with the echo server. */
async function policy(httpsHosts: string[], extra: Partial<EgressInput> = {}) {
  const port = await echo();
  const dialed: Array<[string, number]> = [];
  const egress: EgressInput = {
    httpsHosts, controlPlaneHosts: undefined, ...extra,
    resolve: async () => ["203.0.113.7"],
    dial: (address, target) => { dialed.push([address, target]); return net.connect(port, "127.0.0.1"); },
  };
  return { egress, dialed };
}

const USER = { uid: process.getuid?.() ?? 1000, gid: process.getgid?.() ?? 1000 };

describe("the network of a container with a fake engine", () => {
  /** An engine that logs its calls, says the holder is ready and stays until its stdin closes. */
  async function fakeEngine() {
    const dir = await directory("cv-cne-");
    const executable = path.join(dir, "engine");
    writeFileSync(executable, `#!/bin/sh
echo "$*" >> "${dir}/calls.log"
case "$1" in
  run) echo conveyor-bridge-ready; cat > /dev/null ;;
  rm) exit 0 ;;
esac
`);
    chmodSync(executable, 0o755);
    const calls = async () => ((await Bun.file(path.join(dir, "calls.log")).exists()) ? (await readFile(path.join(dir, "calls.log"), "utf8")).split("\n").filter(Boolean) : []);
    return { executable, calls };
  }
  const options = (executable: string, directoryPath: string, egress: EgressInput | undefined): ContainerNetworkOptions => ({
    directory: directoryPath, egress,
    engine: { engine: "podman", executable, env: { PATH: process.env.PATH ?? "" }, image: "example.com/app:1", platform: hostPlatform(), user: USER, timeoutMs: 5000, readyTimeoutMs: 5000 },
  });
  const net0 = async (egress: EgressInput | undefined, engine?: Awaited<ReturnType<typeof fakeEngine>>) => {
    const fake = engine ?? (await fakeEngine());
    const base = await directory();
    const started = await startContainerNetwork(options(fake.executable, path.join(base, "net"), egress));
    cleanups.push(() => started.close());
    return { fake, base, started };
  };

  test("AC-1.1: without a policy the network is none and no engine call is made", async () => {
    const { fake, started } = await net0(undefined);
    expect(started.network).toEqual({ mode: "none" });
    expect(started.environment).toEqual({});
    expect(await fake.calls()).toEqual([]);
  });

  test("AC-5.2: the variables are the shared builder's, port shift included, and the declared service variables follow", async () => {
    const { egress } = await policy(["api.example.com"], {
      localServices: [{ port: 3128, tcp: { host: "127.0.0.1", port: 59990 } }, { port: 3130, tcp: { host: "127.0.0.1", port: 59991 } }],
      localServiceEnvironment: { DB_URL: "tcp://127.0.0.1:3128" },
    });
    const { started } = await net0(egress);
    const viaBuilder = dataProxyEndpoint([3128, 3130]).env;
    const viaSandbox = sandboxCommand({ argv: ["true"], env: {}, dataProxySocket: "/x/data.sock", localServices: [{ port: 3128, socket: "/x/a" }, { port: 3130, socket: "/x/b" }] }).dataEnv;
    for (const name of PROXY_VARIABLES) {
      expect(started.environment[name]).toBe(viaBuilder[name]!);
      expect(started.environment[name]).toBe(viaSandbox[name]!);
    }
    expect(started.environment.HTTPS_PROXY).toBe("http://127.0.0.1:3132");
    expect(started.environment.DB_URL).toBe("tcp://127.0.0.1:3128");
    expect(started.network.mode).toBe("container");
  });

  (bwrapUnavailableReason() ? test.skip : test)("AC-5.1: the variables equal the ones a Bubblewrap launch of the same policy gives", async () => {
    for (const ports of [[], [3128, 3130]]) {
      const services = ports.map((port) => ({ port, tcp: { host: "127.0.0.1", port: 59990 + port } }));
      const { egress } = await policy(["api.example.com"], services.length ? { localServices: services } : {});
      const { started } = await net0(egress);
      const root = await directory("cv-cnb-");
      const parts = Object.fromEntries(["workspace", "artifacts", "home", "scratch"].map((name) => [name, path.join(root, name)])) as Record<"workspace" | "artifacts" | "home" | "scratch", string>;
      await Promise.all(Object.values(parts).map((dir) => mkdir(dir, { recursive: true })));
      const env = { PATH: process.env.PATH ?? "" };
      const launch = await startScriptLaunch({ directory: path.join(await directory("cv-cnn-"), "net"), egress, filesystem: agentFilesystemPlan({ command: "true", env, ...parts }), argv: ["true"], env });
      cleanups.push(() => launch.close());
      for (const name of PROXY_VARIABLES) expect(started.environment[name], name).toBe(launch.env[name]!);
    }
  });

  test("AC-4.4: no credential, control-plane or MCP route is built from a policy that carries them", async () => {
    const { egress } = await policy(["api.example.com"], { controlPlaneHosts: ["model.example.com"], mcp: { port: 8123, socket: "/nowhere/mcp.sock" } });
    const { fake, base, started } = await net0(egress);
    expect(JSON.stringify(started.environment)).not.toMatch(/conveyor:|8123|mcp|relay/i);
    expect(readdirSync(path.join(base, "net")).sort()).toEqual(["data.sock", "holder-environment"]);
    expect((await fake.calls()).join("\n")).not.toMatch(/8123|mcp|control/i);
  });

  test("AC-6.3: a socket path that is too long is refused before anything starts", async () => {
    const { egress } = await policy(["api.example.com"]);
    const fake = await fakeEngine();
    const long = path.join(await directory(), "n".repeat(120));
    await expect(startContainerNetwork(options(fake.executable, long, egress))).rejects.toThrow(/path is longer than/);
    expect(existsSync(long)).toBe(false);
    expect(await fake.calls()).toEqual([]);
  });

  test("AC-6.2: a holder that exits before it is ready is a setup error that names the engine's message and removes everything", async () => {
    const { egress } = await policy(["api.example.com"]);
    const dir = await directory("cv-cnf-");
    const executable = path.join(dir, "engine");
    writeFileSync(executable, `#!/bin/sh\necho "$*" >> "${dir}/calls.log"\ncase "$1" in run) echo "network setup refused" >&2; exit 1 ;; esac\nexit 1\n`);
    chmodSync(executable, 0o755);
    const base = path.join(await directory(), "net");
    await expect(startContainerNetwork(options(executable, base, egress))).rejects.toThrow(/network setup refused/);
    expect(existsSync(path.join(base, "data.sock"))).toBe(false);
    // A following launch on the same directory passes once the engine works.
    const ok = await fakeEngine();
    const second = await startContainerNetwork(options(ok.executable, base, egress));
    await second.close();
  });

  test("AC-6.2: a holder that never says it is ready is given up on after the bound", async () => {
    const { egress } = await policy(["api.example.com"]);
    const dir = await directory("cv-cns-");
    const executable = path.join(dir, "engine");
    writeFileSync(executable, `#!/bin/sh\ncase "$1" in run) exec sleep 30 ;; esac\nexit 0\n`);
    chmodSync(executable, 0o755);
    const started = Date.now();
    await expect(startContainerNetwork({ ...options(executable, path.join(await directory(), "net"), egress), engine: { ...options(executable, "", egress).engine, readyTimeoutMs: 300 } })).rejects.toThrow(/did not start listening within 300ms/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  test("AC-6.4: close removes the holder and the sockets, is repeatable, ends live connections and frees the directory; two live networks on one directory are refused", async () => {
    const { egress } = await policy(["api.example.com"]);
    const fake = await fakeEngine();
    const base = path.join(await directory(), "net");
    const first = await startContainerNetwork(options(fake.executable, base, egress));
    await expect(startContainerNetwork(options(fake.executable, base, egress))).rejects.toThrow(/already in use/);
    const client = net.connect(path.join(base, "data.sock"));
    await new Promise<void>((resolve) => client.once("connect", () => resolve()));
    const ended = new Promise<void>((resolve) => client.once("close", () => resolve()));
    await first.close();
    await first.close();
    await ended;
    expect(existsSync(path.join(base, "data.sock"))).toBe(false);
    expect((await fake.calls()).filter((call) => /^rm --force (--time 0 )?conveyor-net-/.test(call))).toHaveLength(1);
    const second = await startContainerNetwork(options(fake.executable, base, egress));
    await second.close();
  });
});

for (const engine of REAL_ENGINES) {
  const reason = unusableReason(engine);
  if (reason) console.warn(`SKIPPED real-runtime container network tests for ${engine}: ${reason}`);
  (reason ? describe.skip : describe)(`the network of a container in a real ${engine}`, () => {
    const executable = Bun.which(engine) ?? engine;
    const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));

    /** Starts the run network and runs `script` (sh) in a container of the bare test image that joins it. */
    async function probe(egress: EgressInput, script: string): Promise<{ stdout: string; network: ContainerRunNetwork }> {
      const base = await directory();
      const network = await startContainerNetwork({
        directory: path.join(base, "net"), egress,
        engine: { engine, executable, env, image: TEST_IMAGE, platform: hostPlatform(), user: USER, timeoutMs: 30_000, readyTimeoutMs: 30_000 },
      });
      cleanups.push(() => network.close());
      const name = `conveyor-probe-${Math.random().toString(16).slice(2, 10)}`;
      cleanups.push(() => removeContainer(engine, executable, name, env, 10_000));
      const environmentFile = path.join(base, "environment");
      const environment = withoutInheritedProxies(engine, { ...network.environment, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" });
      await writeFile(environmentFile, Object.entries(environment).map(([key, value]) => `${key}=${value}\n`).join(""));
      const child = Bun.spawn([executable, ...renderContainerArgv({ engine, name, image: TEST_IMAGE, platform: hostPlatform(), workdir: "/", mounts: [], network: network.network, environment, environmentFile, user: USER, command: ["sh", "-c", script] })], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return { stdout, network };
    }

    /** CONNECT through the proxy the container's own HTTPS_PROXY names, then send `ping`; prints `target|first line|rest`. */
    const CONNECT = (targets: string[]) => `
url=\${HTTPS_PROXY#http://}; host=\${url%%:*}; port=\${url##*:}
for target in ${targets.join(" ")}; do
  answer=$( (printf 'CONNECT %s HTTP/1.1\\r\\nHost: %s\\r\\n\\r\\n' "$target" "$target"; sleep 1; echo ping) | nc -w 4 "$host" "$port" | tr -d '\\r' | tr '\\n' ' ')
  echo "$target|$answer"
done`;
    const answers = (stdout: string) => Object.fromEntries(stdout.split("\n").filter((line) => line.includes("|")).map((line) => [line.slice(0, line.indexOf("|")), line.slice(line.indexOf("|") + 1)]));

    test("AC-2.1, AC-2.2, AC-3.1: a resolved host is tunnelled once; every other target is refused and never dialed", async () => {
      const { egress, dialed } = await policy(["registry.example.com"]);
      const { stdout } = await probe(egress, CONNECT(["registry.example.com:443", "api.example.com:443", "registry.example.com:8443", "203.0.113.7:443"]));
      const seen = answers(stdout);
      expect(seen["registry.example.com:443"]).toMatch(/^HTTP\/1\.1 200 .*pong:ping/);
      for (const refused of ["api.example.com:443", "registry.example.com:8443", "203.0.113.7:443"]) expect(seen[refused]).toMatch(/^HTTP\/1\.1 403/);
      expect(dialed).toEqual([["203.0.113.7", 443]]);
    });

    test("AC-3.2 and AC-3.3: a direct dial reaches no host listener and no public address; an empty allowlist refuses every host", async () => {
      const loopback = await listener("127.0.0.1");
      const wildcard = await listener("0.0.0.0");
      const lan = Object.values(os.networkInterfaces()).flat().find((address) => address && !address.internal && address.family === "IPv4")?.address ?? "127.0.0.1";
      const direct = [`203.0.113.7 443`, `127.0.0.1 ${loopback.port}`, `${lan} ${wildcard.port}`, `172.17.0.1 ${wildcard.port}`, `10.0.2.2 ${wildcard.port}`];
      const dials = direct.map((target) => `nc -w 2 ${target} < /dev/null > /dev/null 2>&1 && echo "direct|reached ${target}"`).join("\n");
      const { egress, dialed } = await policy([]);
      const { stdout } = await probe(egress, `${dials}\n${CONNECT(["anything.example.com:443"])}\necho "ns|$(readlink /proc/self/ns/net)"`);
      expect(stdout).not.toContain("reached");
      expect(loopback.connections()).toBe(0);
      expect(wildcard.connections()).toBe(0);
      expect(answers(stdout)["anything.example.com:443"]).toMatch(/^HTTP\/1\.1 403/);
      expect(dialed).toEqual([]);
      expect(answers(stdout).ns).not.toBe(readlinkSync("/proc/self/ns/net"));
    });

    test("AC-4.1 and AC-4.2: declared TCP and Unix services answer at their endpoint, an undeclared listener does not, the socket path is not visible", async () => {
      const tcp = await listener("127.0.0.1", "pong-tcp");
      const undeclared = await listener("127.0.0.1", "nope");
      const socket = path.join(await directory("cv-cnu-"), "svc.sock");
      const unix = net.createServer((connection) => { connection.on("error", () => undefined); connection.end("pong-unix"); });
      await new Promise<void>((resolve) => unix.listen(socket, () => resolve()));
      cleanups.push(() => new Promise<void>((resolve) => unix.close(() => resolve())));
      const { egress } = await policy([], {
        localServices: [{ port: 45701, tcp: { host: "127.0.0.1", port: tcp.port } }, { port: 45702, socket }],
        localServiceEnvironment: { SERVICE_URL: "http://127.0.0.1:45701" },
      });
      const { stdout } = await probe(egress, `echo "tcp|$(echo ping | nc -w 3 127.0.0.1 45701)"\necho "unix|$(echo ping | nc -w 3 127.0.0.1 45702)"\nnc -w 2 127.0.0.1 ${undeclared.port} < /dev/null > /dev/null 2>&1 && echo "other|reached"\necho "env|$SERVICE_URL"\nls ${socket} > /dev/null 2>&1 && echo "visible|yes"`);
      const seen = answers(stdout);
      expect(seen.tcp).toBe("pong-tcp");
      expect(seen.unix).toBe("pong-unix");
      expect(seen.env).toBe("http://127.0.0.1:45701");
      expect(stdout).not.toMatch(/other\|reached|visible\|yes/);
      expect(undeclared.connections()).toBe(0);
    });
  });
}
