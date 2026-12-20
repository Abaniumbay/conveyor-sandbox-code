import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { resolveFilesystemPath } from "../../src/core/paths";
import { scriptRunVariables } from "../../src/config/run-environment";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext, TaskContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, TransientScriptError, type TaskResult } from "../../src/tasks/contract";
import type { TaskDeps } from "../../src/tasks/deps";
import { checkSandboxedScriptSetup, startSandboxedScript } from "../../src/tasks/script-sandbox";
import { load, type Levels } from "../config/run-access-fixture";
import { bwrapUnavailableReason } from "../support/bwrap";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const unavailable = bwrapUnavailableReason();
if (unavailable) console.warn(`SKIPPED sandboxed script tests: \`bwrap\` is unavailable (${unavailable})`);
const describeSandbox = unavailable ? describe.skip : describe;
setDefaultTimeout(30_000);

const registry = createTaskRegistry();
const RECOVERING = path.join(import.meta.dir, "../fixtures/scripts/recovering.ts");
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Pass = Extract<TaskResult, { status: "pass" }>;
const output = (result: TaskResult) => (result as Pass).output as ScriptContext["results"][string];
const summaryOf = (result: TaskResult) => JSON.parse(output(result).summary) as Record<string, any>;

/** What every probe script starts with: the request on stdin and a `done` that prints the JSON result. */
const PRELUDE = `
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
const input = JSON.parse(await new Response(Bun.stdin.stream()).text());
const pidns = () => readlinkSync("/proc/self/ns/pid");
const nspid = () => readFileSync("/proc/self/status", "utf8").split("\\n").find((line) => line.startsWith("NSpid:")).split(/\\s+/).slice(1);
const attempt = (action) => { try { action(); return true; } catch { return false; } };
const done = (summary, extra = {}) => console.log(JSON.stringify({ outcome: "success", summary: typeof summary === "string" ? summary : JSON.stringify(summary), ...extra }));
`;

interface World {
  base: string;
  workspace: string;
  repository: string;
  config: Awaited<ReturnType<typeof load>>;
  /** Writes a Bun script under the fixture directory and returns its path. */
  script(name: string, body: string): Promise<string>;
  /** Runs `script.run` for the stage `implementation` with the given step configuration. */
  run(config: Record<string, unknown>, options?: { resumed?: boolean; key?: string; signal?: AbortSignal; recovery?: string }): Promise<TaskResult>;
}

async function world(declared: Levels | ((base: string) => Levels) = {}): Promise<World> {
  const base = await shortTemporaryDirectory("cv-sbx-", { visibleInSandbox: true });
  const levels = typeof declared === "function" ? declared(base) : declared;
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, repository, scripts] = ["ws", "repo", "scripts"].map((name) => path.join(base, name)) as [string, string, string];
  await Promise.all([workspace, repository, scripts].map((directory) => mkdir(directory, { recursive: true })));
  const config = await load({
    ...levels,
    root: {
      artifacts: `${base}/state/artifacts`, database: `${base}/state/db.sqlite`, logs: `${base}/state/logs`, workspaces: `${base}/state/workspaces`,
      interruptGrace: "100ms", ...levels.root,
    },
  });
  const deps = {
    store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => ({ path: workspace }) },
    config,
    repository: { id: "repo", address: "owner/repo", folder: repository, baseBranch: "main" },
    issueId: "i1",
  } as unknown as TaskDeps;
  const context = {
    repository: { ...deps.repository, ciMode: "disabled", systemLabels: [] },
    run: { stage: "implementation", attempt: 2, taskInstanceId: "deploy", feedback: "try again" },
  } as unknown as Partial<TaskContext>;
  return {
    base, workspace, repository, config,
    async script(name, body) {
      const file = path.join(scripts, name);
      await writeFile(file, `${PRELUDE}\n${body}\n`);
      return file;
    },
    run: (stepConfig, options = {}) =>
      runTask(registry.require("script.run"), {
        context, deps: { ...deps, ...(options.signal ? { signal: options.signal } : {}) },
        config: { recovery: options.recovery ?? "replay-safe", ...stepConfig },
        instance: { id: "deploy", stage: "implementation", idempotencyKey: options.key ?? "key-1", resumed: options.resumed ?? false },
      }),
  };
}

/** A host directory outside /tmp that a world's levels may name before the world exists. */
const grant = (base: string, name: string) => path.join(base, "grants", name);
async function directory(w: World, name: string): Promise<string> {
  await mkdir(grant(w.base, name), { recursive: true });
  return grant(w.base, name);
}

/** Host processes whose command line holds the token. */
function processesWith(token: string): string[] {
  return readdirSync("/proc").filter((entry) => /^\d+$/.test(entry) && Number(entry) !== process.pid).filter((entry) => {
    try {
      return readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(token);
    } catch {
      return false;
    }
  });
}

async function eventually(condition: () => boolean, ms = 3000): Promise<boolean> {
  for (const deadline = Date.now() + ms; Date.now() < deadline;) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return condition();
}

const PROBE = `
const canary = process.env.CANARY;
done({
  nspid: nspid(), pidns: pidns(), cwd: process.cwd(), home: process.env.HOME, tmpdir: process.env.TMPDIR,
  canary: canary ? attempt(() => readFileSync(canary, "utf8")) : null,
  parents: (() => { const names = []; for (let pid = process.ppid; pid > 1; ) { try { const status = readFileSync("/proc/" + pid + "/status", "utf8"); names.push(status.match(/Name:\\s*(.*)/)[1]); pid = Number(status.match(/PPid:\\s*(\\d+)/)[1]); } catch { break; } } return names; })(),
});
`;

describeSandbox("script.run sandbox default", () => {
  test("AC-1.1: a step that omits sandbox runs inside Bubblewrap with an empty root, not on the host", async () => {
    const w = await world();
    const canary = path.join(await directory(w, "other"), "canary.txt");
    await writeFile(canary, "secret");
    const script = await w.script("probe.ts", PROBE);
    const result = await w.run({ script, settings: { environment: { CANARY: canary } } });
    const seen = summaryOf(result);
    expect(output(result).passed).toBe(true);
    expect(seen.pidns).not.toBe(readlinkSync("/proc/self/ns/pid"));
    expect(seen.cwd).toBe(resolveFilesystemPath(w.workspace));
    expect(seen.canary).toBe(false);
    expect(seen.home).not.toBe(process.env.HOME);
  });

  test("AC-1.2: the default also confines a step whose interpreter is [] and executes the script itself", async () => {
    const w = await world();
    const script = path.join(w.base, "scripts", "direct.sh");
    await writeFile(script, `#!/bin/sh
cat > /dev/null
printf '{"outcome":"success","summary":"%s"}' "$(readlink /proc/self/ns/pid)"
`);
    await chmod(script, 0o755);
    const result = await w.run({ script, interpreter: [] });
    expect(output(result)).toMatchObject({ passed: true, summary: expect.stringMatching(/^pid:\[\d+\]$/) });
    expect(output(result).summary).not.toBe(readlinkSync("/proc/self/ns/pid"));
  });

  test("AC-2.1: sandbox: false starts the process directly on the host with the service HOME and TMPDIR", async () => {
    const w = await world();
    const canary = path.join(await directory(w, "other"), "canary.txt");
    await writeFile(canary, "secret");
    const script = await w.script("probe.ts", PROBE);
    const saved = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
    process.env.HOME = "/home/service-user";
    process.env.TMPDIR = path.join(w.base, "service-tmp");
    try {
      await mkdir(process.env.TMPDIR);
      const seen = summaryOf(await w.run({ script, sandbox: false, settings: { environment: { CANARY: canary } } }));
      expect(seen.nspid).toHaveLength(1);
      expect(seen.pidns).toBe(readlinkSync("/proc/self/ns/pid"));
      expect(seen.canary).toBe(true);
      expect(seen.home).toBe("/home/service-user");
      expect(seen.tmpdir).toBe(process.env.TMPDIR);
      expect(seen.parents).not.toContain("bwrap");
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("AC-5.2: the launch receives the union of writable roots; an unlisted directory stays unwritable and a repeated root is fine", async () => {
    const names = ["w-root", "w-repo", "w-stage", "w-step", "w-other"];
    const w = await world((base) => ({
      root: { writableRoots: [grant(base, "w-root"), grant(base, "w-repo")] },
      repositories: { repo: { settings: { writableRoots: [grant(base, "w-repo")] } } },
      stages: { implementation: { writableRoots: [grant(base, "w-stage")] } },
    }));
    const dirs = await Promise.all(names.map((name) => directory(w, name)));
    const script = await w.script("write.ts", `
const result = {};
for (const dir of ${JSON.stringify(dirs)}) result[dir] = attempt(() => writeFileSync(dir + "/from-script", "x"));
done(result);
`);
    const seen = summaryOf(await w.run({ script, settings: { writableRoots: [dirs[3]!] } }));
    for (const dir of dirs.slice(0, 4)) {
      expect(seen[dir]).toBe(true);
      expect(existsSync(path.join(dir, "from-script"))).toBe(true);
    }
    expect(seen[dirs[4]!]).toBe(false);
    expect(existsSync(path.join(dirs[4]!, "from-script"))).toBe(false);
  });

  test("AC-6.2: the launch receives the union of toolchain paths, read-only; an unlisted directory is invisible", async () => {
    const names = ["t-root", "t-repo", "t-stage", "t-step", "t-other"];
    const w = await world((base) => ({
      root: { toolchainPaths: [grant(base, "t-root"), grant(base, "t-repo")] },
      repositories: { repo: { settings: { toolchainPaths: [grant(base, "t-repo")] } } },
      stages: { implementation: { toolchainPaths: [grant(base, "t-stage")] } },
    }));
    const dirs = await Promise.all(names.map((name) => directory(w, name)));
    await Promise.all(dirs.map((dir) => writeFile(path.join(dir, "marker.txt"), path.basename(dir))));
    const script = await w.script("toolchain.ts", `
const result = {};
for (const dir of ${JSON.stringify(dirs)}) result[dir] = { marker: attempt(() => readFileSync(dir + "/marker.txt", "utf8")), wrote: attempt(() => writeFileSync(dir + "/from-script", "x")) };
done(result);
`);
    const result = await w.run({ script, settings: { toolchainPaths: [dirs[3]!] } });
    const seen = summaryOf(result);
    expect(output(result).passed).toBe(true);
    for (const dir of dirs.slice(0, 4)) expect(seen[dir]).toEqual({ marker: true, wrote: false });
    expect(seen[dirs[4]!]).toEqual({ marker: false, wrote: false });
    expect(dirs.some((dir) => existsSync(path.join(dir, "from-script")))).toBe(false);
  });

  test("AC-7.2: with agentEgress the script's proxy allows exactly the union of the four levels", async () => {
    const w = await world({
      root: { httpsHosts: ["root.example.com"] },
      repositories: { repo: { settings: { httpsHosts: ["repo.example.com"] }, extra: { agentEgress: {} } } },
      stages: { implementation: { httpsHosts: ["stage.example.com"] } },
    });
    const hosts = ["root.example.com", "repo.example.com", "stage.example.com", "step.example.com", "unlisted.example.com"];
    const script = await w.script("connect.ts", `
const proxy = new URL(process.env.HTTPS_PROXY);
const connect = (host) => new Promise((resolve) => {
  let reply = "";
  const socket = net.connect(Number(proxy.port), proxy.hostname, () => socket.write("CONNECT " + host + ":443 HTTP/1.1\\r\\nHost: " + host + ":443\\r\\n\\r\\n"));
  socket.on("data", (chunk) => { reply += chunk; if (reply.includes("\\r\\n")) { socket.destroy(); resolve(reply.split("\\r\\n")[0]); } });
  socket.on("error", (error) => resolve("error: " + error.message));
  setTimeout(() => { socket.destroy(); resolve("timeout"); }, 8000);
});
const result = {};
for (const host of ${JSON.stringify(hosts)}) result[host] = await connect(host);
done(result);
`);
    const seen = summaryOf(await w.run({ script, settings: { httpsHosts: ["step.example.com"] } }));
    for (const host of hosts.slice(0, 4)) {
      // Offline the listed hosts cannot resolve (502); what matters is that the allowlist did not refuse them.
      expect(seen[host]).not.toContain("403");
      expect(seen[host]).not.toStartWith("error");
    }
    expect(seen["unlisted.example.com"]).toContain("403");
  });

  test("AC-8.2: the sandbox reads the declared file, read-only, and only that file", async () => {
    const w = await world();
    const folder = await directory(w, "assets");
    const declared = path.join(folder, "data.json");
    const sibling = path.join(folder, "sibling.json");
    await Promise.all([writeFile(declared, '{"k":1}'), writeFile(sibling, "{}")]);
    const script = await w.script("read.ts", `
done({
  declared: attempt(() => readFileSync(${JSON.stringify(declared)}, "utf8")) ? readFileSync(${JSON.stringify(declared)}, "utf8") : null,
  sibling: attempt(() => readFileSync(${JSON.stringify(sibling)}, "utf8")),
  overwrote: attempt(() => writeFileSync(${JSON.stringify(declared)}, "changed")),
});
`);
    const result = await w.run({ script, readableFiles: [declared] });
    expect(output(result).passed).toBe(true);
    expect(summaryOf(result)).toEqual({ declared: '{"k":1}', sibling: false, overwrote: false });
    expect(await readFile(declared, "utf8")).toBe('{"k":1}');
  });

  test("AC-9.1: the environment is the configured allowlist plus the run context, with private HOME and TMPDIR", async () => {
    const w = await world({
      root: { environment: { PATH: null, ROOT_VALUE: "root", LEVEL: "root" } },
      repositories: { repo: { settings: { environment: { LEVEL: "repository" } } } },
    });
    const script = await w.script("env.ts", `
const home = process.env.HOME;
const tmp = process.env.TMPDIR;
done({ env: process.env, wroteHome: attempt(() => writeFileSync(home + "/h.txt", "x")), wroteTmp: attempt(() => writeFileSync(tmp + "/t.txt", "x")) });
`);
    const saved = process.env.SERVICE_TOKEN;
    process.env.SERVICE_TOKEN = "service-only";
    let seen: Record<string, any>;
    try {
      const settings = { environment: { LEVEL: "step", DEPLOY_TOKEN: "listed" } };
      seen = summaryOf(await w.run({ script, settings }));
      const probe = await w.script("env-probe.ts", `done({ env: process.env });`);
      seen.hostEnv = summaryOf(await w.run({ script: probe, sandbox: false, settings })).env;
    } finally {
      if (saved === undefined) delete process.env.SERVICE_TOKEN;
      else process.env.SERVICE_TOKEN = saved;
    }
    // Bubblewrap adds PWD with --chdir; it is named here and must be the working folder.
    const { HOME, TMPDIR, PWD: sandboxPwd, ...rest } = seen.env;
    expect(typeof sandboxPwd).toBe("string");
    expect(rest).toMatchObject({
      ROOT_VALUE: "root", LEVEL: "step", DEPLOY_TOKEN: "listed",
      CONVEYOR_RUN_ID: "key-1", CONVEYOR_REPOSITORY_ID: "repo", CONVEYOR_ITEM_ID: "i1", CONVEYOR_STAGE_ID: "implementation",
    });
    expect(rest.PATH).toBe(process.env.PATH!);
    expect(rest.SERVICE_TOKEN).toBeUndefined();
    // Apart from HOME and TMPDIR the sandbox adds and drops nothing against the host launch of the same step.
    const { HOME: hostHome, TMPDIR: hostTmp, PWD: hostPwd, ...hostRest } = seen.hostEnv;
    expect(rest).toEqual(hostRest);
    expect(HOME).not.toBe(TMPDIR);
    expect([HOME, TMPDIR]).not.toContain(process.env.HOME);
    expect([HOME, TMPDIR]).not.toContain(process.env.TMPDIR);
    expect(seen.wroteHome).toBe(true);
    expect(seen.wroteTmp).toBe(true);
    expect(existsSync(path.join(process.env.HOME ?? "/nonexistent", "h.txt"))).toBe(false);
  });

  test("AC-9.2: with agentEgress the run network's variables replace the service's and the script has its own network namespace", async () => {
    const echo = net.createServer((connection) => connection.on("data", (chunk) => connection.write(`echo:${chunk}`)).on("error", () => {}));
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise((resolve) => echo.close(() => resolve(undefined))));
    const port = (echo.address() as net.AddressInfo).port;
    const w = await world({
      root: { environment: { PATH: null, HTTPS_PROXY: "http://host-proxy.example.com:3128" } },
      repositories: { repo: { extra: { agentEgress: { localServices: [{ name: "db", tcp: `127.0.0.1:${port}`, endpoint: "127.0.0.1:45433", environment: { DB_URL: "postgres://127.0.0.1:45433/app" } }] } } } },
    });
    const script = await w.script("net.ts", `
const reply = await new Promise((resolve) => {
  const socket = net.connect(45433, "127.0.0.1", () => socket.write("ping"));
  socket.on("data", (chunk) => { socket.destroy(); resolve(String(chunk)); });
  socket.on("error", (error) => resolve("error: " + error.message));
});
done({
  https: process.env.HTTPS_PROXY, http: process.env.HTTP_PROXY, all: process.env.ALL_PROXY, db: process.env.DB_URL,
  namespace: readlinkSync("/proc/self/ns/net"),
  interfaces: readFileSync("/proc/net/dev", "utf8").split("\\n").slice(2).map((line) => line.split(":")[0].trim()).filter(Boolean),
  reply,
});
`);
    const seen = summaryOf(await w.run({ script }));
    expect(seen.https).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(seen.http).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(seen.all).toMatch(/127\.0\.0\.1:\d+/);
    expect(seen.db).toBe("postgres://127.0.0.1:45433/app");
    expect(seen.interfaces).toEqual(["lo"]);
    expect(seen.namespace).not.toBe(readlinkSync("/proc/self/ns/net"));
    expect(seen.reply).toBe("echo:ping");
  });

  test("AC-9.3: without agentEgress no connection variables are managed and the host network is kept", async () => {
    const w = await world({ root: { environment: { PATH: null, HTTPS_PROXY: "http://host-proxy.example.com:3128" } } });
    const script = await w.script("net.ts", `done({ https: process.env.HTTPS_PROXY, http: process.env.HTTP_PROXY ?? null, namespace: readlinkSync("/proc/self/ns/net") });`);
    const seen = summaryOf(await w.run({ script }));
    expect(seen.https).toBe("http://host-proxy.example.com:3128");
    expect(seen.http).toBeNull();
    expect(seen.namespace).toBe(readlinkSync("/proc/self/ns/net"));
  });

  test("AC-10.1: a sandboxed invocation receives the same request as a host invocation, with the stable key", async () => {
    const w = await world();
    const script = await w.script("echo.ts", "done(input);");
    const sandboxed = summaryOf(await w.run({ script }));
    const host = summaryOf(await w.run({ script, sandbox: false }));
    expect(sandboxed).toMatchObject({
      phase: "apply", idempotencyKey: "key-1", taskInstanceId: "deploy", runId: "key-1", stageId: "implementation",
      issue: { id: "i1", sourceNumber: 7 }, workspace: resolveFilesystemPath(w.workspace),
      repository: { folder: resolveFilesystemPath(w.repository) }, attempt: 2, feedback: "try again",
    });
    expect(sandboxed.context).toBeDefined();
    expect(sandboxed).toEqual(host);
  });

  test("AC-11.1: one JSON result on stdout is the captured result, including the optional fields and a bounded tail", async () => {
    const w = await world();
    const ok = await w.script("ok.ts", `done("deployed it", { externalOperationId: "op-1", artifactUrl: "https://example.com/a" });`);
    const passed = output(await w.run({ script: ok }));
    expect(passed).toMatchObject({ passed: true, recovery: "replay-safe", externalOperationId: "op-1", summary: "deployed it", artifactUrl: "https://example.com/a" });
    expect(Number.isNaN(Date.parse(passed.finishedAt))).toBe(false);
    expect(passed.outputTail).toContain("deployed it");
    const broken = await w.script("broken.ts", `console.log(JSON.stringify({ outcome: "failure", summary: "it broke", reason: "boom", pad: "x".repeat(10240) }));`);
    const failed = output(await w.run({ script: broken }));
    expect(failed).toMatchObject({ passed: false, reason: "boom" });
    expect(Buffer.byteLength(failed.outputTail)).toBeLessThanOrEqual(4096);
    const gate = await runTask(registry.require("script.succeeded"), {
      context: { script: { results: { deploy: failed } } } as unknown as Partial<TaskContext>, deps: undefined as never, config: { run: "deploy" },
      instance: { id: "gate", stage: "implementation", idempotencyKey: "", resumed: false },
    });
    expect(gate).toMatchObject({ status: "fail", message: "boom" });
  });

  test("AC-11.2: exit 75, transient: true and non-JSON stdout keep their outcomes in the sandbox", async () => {
    const w = await world();
    const tempfail = await w.script("tempfail.ts", `process.stderr.write("busy\\n"); process.exit(75);`);
    const transient = await w.script("transient.ts", `console.log(JSON.stringify({ transient: true, summary: "not ready" }));`);
    const garbage = await w.script("garbage.ts", `console.log("not json");`);
    const first = await w.run({ script: tempfail }).catch((error: unknown) => error);
    expect(first).toBeInstanceOf(TransientScriptError);
    expect((first as Error).message).toContain("tempfail.ts");
    expect((first as Error).message).toContain("busy");
    expect(await w.run({ script: transient }).catch((error: unknown) => error)).toBeInstanceOf(TransientScriptError);
    const last = await w.run({ script: garbage }).catch((error: unknown) => error);
    expect(last).toBeInstanceOf(InfrastructureError);
    expect((last as Error).message).toMatch(/output is not JSON/);
  });

  describe("reconcile", () => {
    async function recovering(control: Record<string, unknown>) {
      const w = await world();
      await writeFile(path.join(w.workspace, "control.json"), JSON.stringify(control));
      const script = path.join(w.base, "scripts", "recovering.ts");
      await Bun.write(script, Bun.file(RECOVERING));
      const calls = async () => (await readFile(path.join(w.workspace, "calls.log"), "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line));
      return { w, script, calls };
    }
    const success = (summary = "done") => ({ version: 1, outcome: "success", status: "deployed", summary, reason: null });

    test("AC-12.1: a resumed step's first sandboxed request is observe under the original key; already-applied is recorded without applying", async () => {
      const { w, script, calls } = await recovering({ observe: { state: "already-applied", operationId: "op-9", result: success() } });
      const result = output(await w.run({ script }, { recovery: "reconcile", resumed: true }));
      const log = await calls();
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ phase: "observe", idempotencyKey: "key-1" });
      expect(log[0].pidns).not.toBe(readlinkSync("/proc/self/ns/pid"));
      expect(result).toMatchObject({ passed: true, recovery: "reconcile", externalOperationId: "op-9" });
    });

    test("AC-12.2: not-applied applies sandboxed under the same key; indeterminate stops without applying; not resumed only applies", async () => {
      const notApplied = await recovering({ observe: { state: "not-applied" }, apply: success() });
      expect(output(await notApplied.w.run({ script: notApplied.script }, { recovery: "reconcile", resumed: true })).passed).toBe(true);
      const log = await notApplied.calls();
      expect(log.map((call) => call.phase)).toEqual(["observe", "apply"]);
      expect(log.map((call) => call.idempotencyKey)).toEqual(["key-1", "key-1"]);
      expect(log.every((call) => call.pidns !== readlinkSync("/proc/self/ns/pid"))).toBe(true);

      const unknown = await recovering({ observe: { state: "indeterminate", reason: "cannot tell" } });
      expect(await unknown.w.run({ script: unknown.script }, { recovery: "reconcile", resumed: true })).toEqual({ status: "fail", message: "cannot tell", route: { stop: "needs-intervention" } });
      expect((await unknown.calls()).map((call) => call.phase)).toEqual(["observe"]);

      const fresh = await recovering({ apply: success() });
      await fresh.w.run({ script: fresh.script }, { recovery: "reconcile", resumed: false });
      expect((await fresh.calls()).map((call) => call.phase)).toEqual(["apply"]);

      const invalid = await recovering({ observe: { state: "maybe" } });
      expect(await invalid.w.run({ script: invalid.script }, { recovery: "reconcile", resumed: true }).catch((error: unknown) => error)).toBeInstanceOf(InfrastructureError);
    });
  });

  test("AC-16.1: interrupting a running sandboxed script ends its process tree", async () => {
    const w = await world();
    const token = `tree-${crypto.randomUUID()}`;
    const script = await w.script("hang.ts", `
const spawn = (command) => Bun.spawn(["sh", "-c", command], { stdio: ["ignore", "ignore", "ignore"] });
spawn("sleep 300; : ${token}-a");
spawn("trap '' TERM; sleep 300; : ${token}-b");
writeFileSync("ready", "1");
await new Promise(() => {});
`);
    const controller = new AbortController();
    const running = w.run({ script }, { signal: controller.signal }).catch((error: unknown) => error);
    expect(await eventually(() => existsSync(path.join(w.workspace, "ready")), 10_000)).toBe(true);
    expect(await eventually(() => processesWith(token).length >= 2)).toBe(true);
    const started = performance.now();
    controller.abort();
    const error = await running;
    expect(performance.now() - started).toBeLessThan(2000);
    expect(error).toBeInstanceOf(InfrastructureError);
    expect((error as Error).message).toMatch(/interrupted/);
    expect(await eventually(() => processesWith(token).length === 0)).toBe(true);
  });
});

/** Setup failures need Bubblewrap installed on the service's PATH, but never start a namespace. */
const describeSetup = Bun.which("bwrap") ? describe : describe.skip;
describeSetup("script.run sandbox setup failures", () => {
  test("AC-8.3 AC-13.2 AC-14.2: every setup failure is an InfrastructureError, runs nothing and returns no result", async () => {
    const w = await world();
    const missing = path.join(w.base, "grants", "missing.json");
    const folder = await directory(w, "a-directory");
    const ran = path.join(w.workspace, "ran");
    const script = await w.script("mark.ts", `writeFileSync("ran", "1"); done("ran");`);
    const withoutBwrap = await directory(w, "no-bwrap");
    const rows: Array<[string, Record<string, unknown>, RegExp]> = [
      ["declared file missing", { readableFiles: [missing] }, /does not exist.*missing\.json/],
      ["declared file is a directory", { readableFiles: [folder] }, /not a regular file.*a-directory/],
      ["toolchain path missing", { settings: { toolchainPaths: [path.join(w.base, "grants", "no-sdk")] } }, /no-sdk/],
      ["writable root is the service database directory", { settings: { writableRoots: [path.dirname(w.config.settings.database)] } }, /protected service location/],
      ["interpreter not installed", { interpreter: ["no-such-interpreter"] }, /no-such-interpreter/],
      ["bubblewrap not on the script's PATH", { interpreter: [process.execPath], settings: { environment: { PATH: withoutBwrap } } }, /bubblewrap|bwrap/],
    ];
    for (const [label, step, message] of rows) {
      const error = await w.run({ script, ...step }).then(() => undefined, (caught: unknown) => caught);
      expect([label, (error as Error | undefined)?.name]).toEqual([label, "InfrastructureError"]);
      expect(error).not.toBeInstanceOf(TransientScriptError);
      expect([label, (error as Error).message]).toEqual([label, expect.stringMatching(message)]);
      expect([label, existsSync(ran)]).toEqual([label, false]);
    }
  });
});

describeSetup("sandboxed script setup check", () => {
  type Step = { writableRoots?: string[]; toolchainPaths?: string[]; environment?: Record<string, string | null> };
  interface Case { script: string; interpreter?: string[]; readableFiles?: string[]; step?: Step; workspace?: string | null; skip?: boolean }
  const options = (w: World, c: Case) => ({
    config: w.config, repositoryId: "repo", repositoryFolder: w.repository, workspace: c.workspace === undefined ? w.workspace : c.workspace, stageId: "implementation",
    script: c.script, interpreter: c.interpreter ?? [process.execPath], readableFiles: c.readableFiles, step: c.step,
  });
  const check = async (w: World, c: Case) => checkSandboxedScriptSetup({ ...options(w, c), ...(c.skip ? { skipWorkingFolderChecks: true } : {}) });
  const launch = async (w: World, c: Case): Promise<Error | undefined> => {
    const env = scriptRunVariables(w.config, { runId: "run", repositoryId: "repo", itemId: "i1", stageId: "implementation", step: c.step?.environment });
    const started = await startSandboxedScript({ ...options(w, c), instanceKey: "k", env }).then(
      async (script) => { await script.close(); return undefined; },
      (error: unknown) => error as Error,
    );
    return started;
  };
  const file = async (target: string, content = "x") => { await mkdir(path.dirname(target), { recursive: true }); await writeFile(target, content); return target; };
  const valid = (w: World) => w.script("ok.ts", `done("ok");`);
  const LOCATION = /would expose the protected service location/;

  test("a refused step removes the private directories a crashed attempt left behind", async () => {
    const w = await world();
    const left = () => readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"));
    const env = scriptRunVariables(w.config, { runId: "run", repositoryId: "repo", itemId: "i1", stageId: "implementation" });
    // Never closed, as when the service dies during the step.
    await startSandboxedScript({ ...options(w, { script: await valid(w) }), instanceKey: "k", env });
    expect(left()).not.toEqual([]);
    expect((await launch(w, { script: await valid(w), step: { writableRoots: ["/tmp"] } }))?.message).toContain("/tmp");
    expect(left()).toEqual([]);
  });

  test("AC-1.1: a script in the logs directory fails", async () => {
    const w = await world();
    const script = await file(path.join(w.config.settings.logs, "job.ts"));
    const failure = await check(w, { script });
    expect(failure?.message).toMatch(/script file .*job\.ts.* would expose the protected service location/);
  });

  test("AC-1.2: a script in the configuration folder is no failure", async () => {
    const w = await world();
    const script = await file(path.join(w.config.root, "job.ts"));
    expect(await check(w, { script })).toBeUndefined();
  });

  test("AC-1.3: a symlink into the logs directory fails", async () => {
    const w = await world();
    const real = await file(path.join(w.config.settings.logs, "real.ts"));
    const link = path.join(w.base, "scripts", "link.ts");
    await symlink(real, link);
    const failure = await check(w, { script: link });
    expect(failure?.message).toContain("would expose the protected service location");
    expect(failure?.message).toContain(resolveFilesystemPath(w.config.settings.logs));
  });

  test("AC-2.1: a readable file in the logs directory fails", async () => {
    const w = await world();
    const notes = await file(path.join(w.config.settings.logs, "notes.txt"));
    const failure = await check(w, { script: await valid(w), readableFiles: [notes] });
    expect(failure?.message).toMatch(/script declared file .*notes\.txt.* would expose the protected service location/);
  });

  test("AC-2.2: a relative readable file resolves against the working folder", async () => {
    const w = await world();
    await file(path.join(w.config.settings.logs, "rel.txt"));
    const failure = await check(w, { script: await valid(w), readableFiles: ["../state/logs/rel.txt"] });
    // The plan names the grant by its resolved path, relative text already resolved against the working folder.
    expect(failure?.message).toContain(path.join(w.config.settings.logs, "rel.txt"));
    expect(failure?.message).toContain("would expose the protected service location");
  });

  test("AC-3.1: a step writable root in the database directory fails", async () => {
    const w = await world();
    const database = path.dirname(w.config.settings.database);
    await mkdir(database, { recursive: true });
    const failure = await check(w, { script: await valid(w), step: { writableRoots: [database] } });
    expect(failure?.message).toMatch(/script writable root .* would expose the protected service location/);
  });

  test("AC-3.2: a root-level writable root fails too", async () => {
    const w = await world((base) => ({ root: { writableRoots: [`${base}/state/logs`] } }));
    await mkdir(w.config.settings.logs, { recursive: true });
    const failure = await check(w, { script: await valid(w) });
    expect(failure?.message).toMatch(/script writable root .* would expose the protected service location/);
  });

  test("AC-4.1: a toolchain path in the logs directory fails", async () => {
    const w = await world();
    await mkdir(w.config.settings.logs, { recursive: true });
    const failure = await check(w, { script: await valid(w), step: { toolchainPaths: [w.config.settings.logs] } });
    expect(failure?.message).toMatch(/script toolchain path .* would expose the protected service location/);
  });

  test("AC-5.1: an interpreter name not on PATH fails", async () => {
    const w = await world();
    const failure = await check(w, { script: await valid(w), interpreter: ["no-such-interpreter"] });
    expect(failure?.message).toMatch(/cannot confine a command that is not installed: no-such-interpreter \(searched PATH:/);
  });

  test("AC-5.2: a missing or non-executable absolute interpreter fails", async () => {
    const w = await world();
    const script = await valid(w);
    const missing = path.join(w.base, "missing-bin", "interp");
    const plain = await file(path.join(w.base, "bin", "plain"));
    await chmod(plain, 0o644);
    for (const interpreter of [missing, plain]) {
      const failure = await check(w, { script, interpreter: [interpreter] });
      expect(failure?.message).toMatch(/not installed/);
      expect(failure?.message).toContain(interpreter);
    }
  });

  test("AC-6.1: the check's message equals the launch's for every failing configuration", async () => {
    const rows: Array<[string, (w: World) => Promise<Case>]> = [
      ["script in logs", async (w) => ({ script: await file(path.join(w.config.settings.logs, "job.ts")) })],
      ["script symlink into logs", async (w) => {
        const real = await file(path.join(w.config.settings.logs, "real.ts"));
        const link = path.join(w.base, "scripts", "link.ts");
        await symlink(real, link);
        return { script: link };
      }],
      ["readable file in logs", async (w) => ({ script: await valid(w), readableFiles: [await file(path.join(w.config.settings.logs, "notes.txt"))] })],
      ["writable root in database dir", async (w) => {
        await mkdir(path.dirname(w.config.settings.database), { recursive: true });
        return { script: await valid(w), step: { writableRoots: [path.dirname(w.config.settings.database)] } };
      }],
      ["toolchain in logs", async (w) => {
        await mkdir(w.config.settings.logs, { recursive: true });
        return { script: await valid(w), step: { toolchainPaths: [w.config.settings.logs] } };
      }],
      ["missing interpreter name", async (w) => ({ script: await valid(w), interpreter: ["no-such-interpreter"] })],
      ["missing absolute interpreter", async (w) => ({ script: await valid(w), interpreter: [path.join(w.base, "missing-bin", "interp")] })],
    ];
    for (const [label, build] of rows) {
      const w = await world();
      const c = await build(w);
      const failure = await check(w, c);
      const error = await launch(w, c);
      expect([label, failure === undefined, error === undefined]).toEqual([label, false, false]);
      expect([label, failure!.message]).toEqual([label, error!.message]);
      expect(failure!.message).not.toBe("");
    }
  });

  test("AC-6.2: parity with the working folder under a protected ancestor", async () => {
    const w = await world();
    const workspace = path.join(w.config.settings.workspaces, "item-1");
    await mkdir(workspace, { recursive: true });
    const secret = await file(path.join(w.config.settings.artifacts, "secret.txt"));
    const c = { script: await valid(w), readableFiles: [secret], workspace };
    const failure = await check(w, c);
    const error = await launch(w, c);
    expect(failure?.message).toMatch(/script declared file .*secret\.txt.* would expose the protected service location/);
    expect(failure?.message).toBe(error?.message);
  });

  test("AC-6.3: with two faults the first failure is the same", async () => {
    const w = await world();
    const c = { script: await file(path.join(w.config.settings.logs, "job.ts")), interpreter: ["no-such-interpreter"] };
    const failure = await check(w, c);
    const error = await launch(w, c);
    expect(failure).toBeDefined();
    expect(failure!.message).toBe(error!.message);
  });

  test("AC-6.4: Bubblewrap missing from the script's own PATH fails like the launch", async () => {
    const w = await world();
    const empty = await directory(w, "no-bwrap");
    const c = { script: await valid(w), step: { environment: { PATH: empty } } };
    const failure = await check(w, c);
    const error = await launch(w, c);
    expect(failure?.message).toMatch(/requires bubblewrap on PATH/);
    expect(failure!.message).toBe(error!.message);
  });

  const validCase = async (w: World, extra: Partial<Case> = {}): Promise<Case> => ({
    script: await valid(w),
    readableFiles: [await file(path.join(await directory(w, "files"), "data.txt"))],
    step: { writableRoots: [await directory(w, "w")], toolchainPaths: [await directory(w, "t")] },
    ...extra,
  });
  const listing = (root: string): string[] =>
    !existsSync(root) ? [] : readdirSync(root, { recursive: true, withFileTypes: true }).map((entry) => `${entry.parentPath ?? root}/${entry.name}:${entry.isDirectory() ? "d" : statSync(path.join(entry.parentPath ?? root, entry.name)).size}`).sort();

  test("AC-7.1: a valid step has no failure and creates no artifacts directory", async () => {
    const w = await world();
    expect(await check(w, await validCase(w))).toBeUndefined();
    expect(existsSync(w.config.settings.artifacts)).toBe(false);
  });

  test("AC-7.2: nothing under an existing artifacts directory changes", async () => {
    const w = await world();
    await file(path.join(w.config.settings.artifacts, "keep.txt"));
    const before = listing(w.config.settings.artifacts);
    const c = await validCase(w);
    expect(await check(w, c)).toBeUndefined();
    expect(await check(w, c)).toBeUndefined();
    expect(listing(w.config.settings.artifacts)).toEqual(before);
  });

  test("AC-8.1: a missing working folder is no failure when its checks are skipped", async () => {
    const w = await world();
    expect(await check(w, await validCase(w, { workspace: path.join(w.base, "not-yet", "workspace"), skip: true }))).toBeUndefined();
  });

  test("AC-8.2: the same missing working folder fails without the skip, as the launch does", async () => {
    const w = await world();
    const c = await validCase(w, { workspace: path.join(w.base, "not-yet", "workspace") });
    const failure = await check(w, c);
    expect(failure?.message).toMatch(/script working folder does not exist: .*workspace/);
    expect(failure?.message).toBe((await launch(w, c))?.message);
  });

  test("AC-8.3: without a workspace the repository folder resolves relative paths", async () => {
    const w = await world();
    await file(path.join(w.repository, "data.json"));
    const script = await valid(w);
    expect(await check(w, { script, workspace: null, readableFiles: ["data.json"], skip: true })).toBeUndefined();
    const failure = await check(w, { script, workspace: null, readableFiles: ["absent.json"], skip: true });
    expect(failure?.message).toMatch(/declared file does not exist/);
    expect(failure?.message).toContain("absent.json");
  });

  test("AC-8.4: skipping keeps the protected-location checks", async () => {
    const w = await world();
    const script = await file(path.join(w.config.settings.logs, "job.ts"));
    expect((await check(w, { script, workspace: path.join(w.base, "not-yet", "workspace"), skip: true }))?.message).toMatch(LOCATION);
  });

  test("AC-8.5: skipping covers the working folder's overlap with the configuration folder", async () => {
    const w = await world();
    const c = { script: await valid(w), workspace: w.config.root };
    expect(await check(w, { ...c, skip: true })).toBeUndefined();
    const failure = await check(w, c);
    expect(failure?.message).toMatch(/would expose the configuration folder/);
    expect(failure?.message).toBe((await launch(w, c))?.message);
  });
});

describeSandbox("script.run without an effective image keeps its launch", () => {
  /** A fake docker in front of the real PATH: it logs every call, and nothing is expected to reach it. */
  async function fakeEngine(w: World): Promise<string> {
    const bin = path.join(w.base, "fake-bin");
    const log = path.join(w.base, "engine.log");
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(bin, "docker"), `#!/bin/sh\necho "$*" >> "${log}"\nexit 1\n`);
    await chmod(path.join(bin, "docker"), 0o755);
    const original = process.env.PATH;
    process.env.PATH = `${bin}:${original}`;
    cleanups.push(() => { process.env.PATH = original; });
    return log;
  }
  const containerRuntime = { engine: "docker" };

  test("AC-1.3: a step with no image runs in Bubblewrap and a step with sandbox: false stays on the host; neither touches the engine", async () => {
    const none = await world({ root: { containerRuntime } });
    const log = await fakeEngine(none);
    // With --unshare-pid Bubblewrap is the reaper at PID 1 of the sandbox: the probe has to look at PID 1 as well.
    const probe = PROBE.replace("pid > 1", "pid >= 1");
    const confined = summaryOf(await none.run({ script: await none.script("probe.ts", probe) }));
    expect(confined.parents).toContain("bwrap");
    expect(confined.pidns).not.toBe(readlinkSync("/proc/self/ns/pid"));
    expect(existsSync(log)).toBe(false);

    const imaged = await world({ root: { containerRuntime, image: { reference: "example.com/app:1" } } });
    const imagedLog = await fakeEngine(imaged);
    const serviceHome = process.env.HOME;
    process.env.HOME = "/home/service-user";
    let host: ReturnType<typeof summaryOf>;
    try {
      host = summaryOf(await imaged.run({ script: await imaged.script("probe.ts", probe), sandbox: false }));
    } finally {
      process.env.HOME = serviceHome;
    }
    expect(host.home).toBe("/home/service-user");
    expect(host.pidns).toBe(readlinkSync("/proc/self/ns/pid"));
    expect(host.parents).not.toContain("bwrap");
    expect(existsSync(imagedLog)).toBe(false);
  });
});
