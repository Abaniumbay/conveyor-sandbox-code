import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  RunnerProcessError,
  RunnerProtocolError,
  runProcess,
  runJsonProcess,
} from "../../src/runner/json-process";
import { defaultRunVariables } from "../../src/isolation/run-environment";
import { scriptFilesystemPlan } from "../../src/isolation/script-filesystem";
import { startScriptLaunch } from "../../src/isolation/script-network";
import { bwrapUnavailableReason } from "../support/bwrap";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

/** A script run is given its environment; these tests give it the root default's. */
const RUN_ENV = defaultRunVariables();

const temporaryDirectories: string[] = [];

async function script(source: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-runner-"));
  temporaryDirectories.push(directory);
  const filename = path.join(directory, "stage.ts");
  await writeFile(filename, source);
  return filename;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

async function waitForFile(filename: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await Bun.file(filename).exists()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${filename}`);
}

async function processIsGone(pid: number): Promise<boolean> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    return stat.split(" ")[2] === "Z";
  } catch (error) {
    if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ESRCH")) return true;
    throw error;
  }
}

async function waitForProcessExit(pid: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await processIsGone(pid)) return;
    await Bun.sleep(10);
  }
  throw new Error(`process ${pid} was still running`);
}

async function processGroup(pid: number): Promise<number> {
  const child = Bun.spawn(["ps", "-o", "pgid=", "-p", String(pid)], { stdout: "pipe", stderr: "pipe" });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  if (exitCode !== 0) throw new Error(`could not read process group for ${pid}`);
  return Number(stdout.trim());
}

describe("runJsonProcess", () => {
  test("sends JSON input and normalizes the producer result", async () => {
    const filename = await script(`
      const input = await new Response(Bun.stdin.stream()).json();
      console.error("working on " + input.issue.id);
      console.log(JSON.stringify({
        version: 1,
        outcome: "success",
        status: "done",
        summary: "handled " + input.issue.id,
        reason: null,
        metrics: { files: 2 },
        usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 3 },
        cost: { amount: 0.02, currency: "USD", source: "reported" },
        artifacts: [{ name: "report", path: "/tmp/report.json" }]
      }));
    `);

    const result = await runJsonProcess({ env: RUN_ENV,
      command: [process.execPath, filename],
      cwd: path.dirname(filename),
      input: { issue: { id: "issue-12" } },
    });

    expect(result.stageResult).toEqual({
      outcome: "success",
      status: "done",
      summary: "handled issue-12",
      reason: null,
      metrics: { files: 2 },
    });
    expect(result.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cachedTokens: 3,
    });
    expect(result.cost).toEqual({
      amount: 0.02,
      currency: "USD",
      source: "reported",
    });
    expect(result.artifacts).toEqual([
      { name: "report", path: "/tmp/report.json" },
    ]);
    expect(result.stderr).toContain("working on issue-12");
    expect(result.exitCode).toBe(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("uses resolved cwd, path-valued environment, and script context", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-runner-paths-"));
    temporaryDirectories.push(directory);
    const target = path.join(directory, "target");
    const link = path.join(directory, "link");
    await mkdir(path.join(target, "workspace"), { recursive: true });
    await mkdir(path.join(target, "repository"));
    await mkdir(path.join(target, "cache"));
    await symlink(target, link);
    const filename = await script(`
      const input = await new Response(Bun.stdin.stream()).json();
      console.log(JSON.stringify({
        version: 1, outcome: "success", status: "done", summary: "ok", reason: null,
        metrics: { cwd: process.cwd(), cache: process.env.CACHE, workspace: input.workspace.path, repository: input.repository.folder }, artifacts: []
      }));
    `);

    const result = await runJsonProcess({
      command: [process.execPath, filename],
      cwd: path.join(link, "workspace"),
      env: { ...RUN_ENV, CACHE: path.join(link, "cache") },
      input: {
        workspace: { path: path.join(link, "workspace") },
        repository: { folder: path.join(link, "repository") },
      },
    });

    expect(result.stageResult.metrics).toEqual({
      cwd: path.join(target, "workspace"),
      cache: path.join(target, "cache"),
      workspace: path.join(target, "workspace"),
      repository: path.join(target, "repository"),
    });
  });

  test("rejects stdout containing anything except one result object", async () => {
    const filename = await script(`
      console.log(JSON.stringify({
        version: 1,
        outcome: "success",
        status: "done",
        summary: "ok",
        reason: null
      }));
      console.log("debug noise");
    `);

    await expect(
      runJsonProcess({ env: RUN_ENV,
        command: [process.execPath, filename],
        cwd: path.dirname(filename),
        input: {},
      }),
    ).rejects.toBeInstanceOf(RunnerProtocolError);
  });

  test("reports a nonzero exit with captured stderr", async () => {
    const filename = await script(`
      console.error("deploy failed clearly");
      process.exit(7);
    `);

    try {
      await runJsonProcess({ env: RUN_ENV,
        command: [process.execPath, filename],
        cwd: path.dirname(filename),
        input: {},
      });
      throw new Error("expected process failure");
    } catch (error) {
      expect(error).toBeInstanceOf(RunnerProcessError);
      expect(error).toMatchObject({ exitCode: 7 });
      expect(String(error)).toContain("deploy failed clearly");
    }
  });

  test("terminates a process that exceeds its configured timeout", async () => {
    const filename = await script(`
      await Bun.sleep(10_000);
      console.log("never reached");
    `);

    await expect(
      runJsonProcess({ env: RUN_ENV,
        command: [process.execPath, filename],
        cwd: path.dirname(filename),
        input: {},
        timeoutMs: 50,
        interruptGraceMs: 10,
      }),
    ).rejects.toThrow(/timed out/i);
  });

  test("starts the command as the leader of its own process group", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-runner-group-"));
    temporaryDirectories.push(directory);
    const pidFile = path.join(directory, "pid");
    const controller = new AbortController();
    const execution = runProcess({ env: RUN_ENV,
      command: ["sh", "-c", `echo $$ > ${pidFile}; sleep 2`],
      cwd: directory,
      input: {},
      signal: controller.signal,
      interruptGraceMs: 50,
    });

    await waitForFile(pidFile);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    expect(await processGroup(pid)).toBe(pid);

    controller.abort();
    await expect(execution).rejects.toThrow(/interrupted/i);
  });

  test("interrupting a shell stage terminates its background child", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-runner-child-"));
    temporaryDirectories.push(directory);
    const pidFile = path.join(directory, "child-pid");
    const controller = new AbortController();
    const execution = runProcess({ env: RUN_ENV,
      command: ["sh", "-c", `sleep 2 & echo $! > ${pidFile}; wait`],
      cwd: directory,
      input: {},
      signal: controller.signal,
      interruptGraceMs: 50,
    });

    await waitForFile(pidFile);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    controller.abort();

    await expect(execution).rejects.toThrow(/interrupted/i);
    await waitForProcessExit(pid);
  });

  test("force-kills a SIGTERM-ignoring descendant after the grace period", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-runner-force-kill-"));
    temporaryDirectories.push(directory);
    const pidFile = path.join(directory, "child-pid");
    const controller = new AbortController();
    const graceMs = 50;
    const execution = runProcess({ env: RUN_ENV,
      command: ["sh", "-c", `(trap '' TERM; sleep 2) & echo $! > ${pidFile}; exit 0`],
      cwd: directory,
      input: {},
      signal: controller.signal,
      interruptGraceMs: graceMs,
    });

    await waitForFile(pidFile);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    const interruptedAt = performance.now();
    controller.abort();

    await expect(execution).rejects.toThrow(/interrupted/i);
    expect(performance.now() - interruptedAt).toBeLessThan(500);
    await waitForProcessExit(pid);
  });

  test("does not wait for a SIGTERM-responsive stdout holder after its parent exits", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-runner-stdout-holder-"));
    temporaryDirectories.push(directory);
    const pidFile = path.join(directory, "child-pid");
    const controller = new AbortController();
    const execution = runProcess({ env: RUN_ENV,
      command: ["sh", "-c", `sleep 2 2>/dev/null & echo $! > ${pidFile}; exit 0`],
      cwd: directory,
      input: {},
      signal: controller.signal,
      interruptGraceMs: 100,
    });

    await waitForFile(pidFile);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    const interruptedAt = performance.now();
    controller.abort();

    await expect(execution).rejects.toThrow(/interrupted/i);
    expect(performance.now() - interruptedAt).toBeLessThan(500);
    await waitForProcessExit(pid);
  });

  test("times out a shell stage and terminates its background child", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-runner-timeout-child-"));
    temporaryDirectories.push(directory);
    const pidFile = path.join(directory, "child-pid");
    const execution = runProcess({ env: RUN_ENV,
      command: ["sh", "-c", `sleep 2 & echo $! > ${pidFile}; wait`],
      cwd: directory,
      input: {},
      timeoutMs: 30,
      interruptGraceMs: 50,
    });

    await waitForFile(pidFile);
    const pid = Number((await readFile(pidFile, "utf8")).trim());

    const startedAt = Date.now();
    await expect(execution).rejects.toThrow(/timed out/i);
    expect(Date.now() - startedAt).toBeLessThan(500);
    await waitForProcessExit(pid);
  });

  test("cancels cleanly when the process group already exited", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-runner-gone-group-"));
    temporaryDirectories.push(directory);
    const pidFile = path.join(directory, "child-pid");
    const controller = new AbortController();
    const execution = runProcess({ env: RUN_ENV,
      command: ["sh", "-c", `setsid sh -c 'sleep 0.1' & echo $! > ${pidFile}; exit 0`],
      cwd: directory,
      input: {},
      signal: controller.signal,
      interruptGraceMs: 50,
    });

    await waitForFile(pidFile);
    await Bun.sleep(20);
    controller.abort();
    await expect(execution).rejects.toThrow(/interrupted/i);
  });

  test("falls back to the direct child when its process group is gone", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-runner-group-fallback-"));
    temporaryDirectories.push(directory);
    const pidFile = path.join(directory, "child-pid");
    const controller = new AbortController();
    const originalKill = process.kill;
    let groupSignals = 0;
    Object.defineProperty(process, "kill", {
      configurable: true,
      value: ((pid: number, signal?: NodeJS.Signals | number): boolean => {
        if (pid < 0) {
          groupSignals += 1;
          throw Object.assign(new Error("group gone"), { code: "ESRCH" });
        }
        return Reflect.apply(originalKill, process, [pid, signal]) as boolean;
      }) as typeof process.kill,
    });
    try {
      const execution = runProcess({ env: RUN_ENV,
        command: ["sh", "-c", `echo $$ > ${pidFile}; exec sleep 2`],
        cwd: directory,
        input: {},
        signal: controller.signal,
        interruptGraceMs: 50,
      });
      await waitForFile(pidFile);
      const pid = Number((await readFile(pidFile, "utf8")).trim());
      const interruptedAt = performance.now();
      controller.abort();

      await expect(execution).rejects.toThrow(/interrupted/i);
      expect(performance.now() - interruptedAt).toBeLessThan(500);
      expect(groupSignals).toBeGreaterThan(0);
      await waitForProcessExit(pid);
    } finally {
      Object.defineProperty(process, "kill", { configurable: true, value: originalKill });
    }
  });

  test("force-kills a stderr-holding descendant after its direct parent exits", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-runner-stderr-holder-"));
    temporaryDirectories.push(directory);
    const pidFile = path.join(directory, "child-pid");
    const controller = new AbortController();
    const execution = runProcess({ env: RUN_ENV,
      command: ["sh", "-c", `(trap '' TERM; sleep 2) >/dev/null & echo $! > ${pidFile}; exit 0`],
      cwd: directory,
      input: {},
      signal: controller.signal,
      interruptGraceMs: 50,
    });

    await waitForFile(pidFile);
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    const interruptedAt = performance.now();
    controller.abort();

    await expect(execution).rejects.toThrow(/interrupted/i);
    expect(performance.now() - interruptedAt).toBeLessThan(500);
    await waitForProcessExit(pid);
  });

  test("accepts result with omitted metrics field", async () => {
    const filename = await script(`
      console.log(JSON.stringify({
        version: 1,
        outcome: "success",
        status: "done",
        summary: "handled without metrics",
        reason: null,
        artifacts: []
      }));
    `);

    const result = await runJsonProcess({ env: RUN_ENV,
      command: [process.execPath, filename],
      cwd: path.dirname(filename),
      input: {},
    });

    expect(result.stageResult).toEqual({
      outcome: "success",
      status: "done",
      summary: "handled without metrics",
      reason: null,
      metrics: {},
    });
    expect(result.exitCode).toBe(0);
  });

  test("accepts result with empty metrics object", async () => {
    const filename = await script(`
      console.log(JSON.stringify({
        version: 1,
        outcome: "success",
        status: "done",
        summary: "handled with empty metrics",
        reason: null,
        metrics: {},
        artifacts: []
      }));
    `);

    const result = await runJsonProcess({ env: RUN_ENV,
      command: [process.execPath, filename],
      cwd: path.dirname(filename),
      input: {},
    });

    expect(result.stageResult).toEqual({
      outcome: "success",
      status: "done",
      summary: "handled with empty metrics",
      reason: null,
      metrics: {},
    });
    expect(result.exitCode).toBe(0);
  });
});

const unavailable = bwrapUnavailableReason();
if (unavailable) console.warn(`SKIPPED sandboxed runProcess tests: \`bwrap\` is unavailable (${unavailable})`);
const describeSandbox = unavailable ? describe.skip : describe;

function hostProcessesWith(token: string): string[] {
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
    await Bun.sleep(25);
  }
  return condition();
}

describeSandbox("runProcess timeout over the sandboxed script launch", () => {
  /** A sandboxed script that starts two sleepers (one ignoring TERM), signals readiness, and waits. */
  async function sandboxedHang(egress: { httpsHosts: string[] } | undefined) {
    const root = await shortTemporaryDirectory("cv-timeout-", { visibleInSandbox: true });
    temporaryDirectories.push(root);
    const token = `tree-${crypto.randomUUID()}`;
    const dirs = Object.fromEntries(["workspace", "artifacts", "home", "scratch", "net"].map((name) => [name, path.join(root, name)])) as Record<string, string>;
    await Promise.all(Object.values(dirs).map((directory) => mkdir(directory, { recursive: true })));
    const file = path.join(root, "hang.ts");
    await writeFile(file, `
import { writeFileSync } from "node:fs";
await new Response(Bun.stdin.stream()).text();
const spawn = (command) => Bun.spawn(["sh", "-c", command], { stdio: ["ignore", "ignore", "ignore"] });
spawn("sleep 300; : ${token}-a");
spawn("trap '' TERM; sleep 300; : ${token}-b");
writeFileSync("ready", "1");
await new Promise(() => {});
`);
    const env = { PATH: process.env.PATH ?? "" };
    const plan = scriptFilesystemPlan({
      interpreter: ["bun", "run"], script: file, env, workspace: dirs.workspace!, artifacts: dirs.artifacts!, home: dirs.home!, scratch: dirs.scratch!, writable: [dirs.workspace!],
    });
    const launch = await startScriptLaunch({ directory: path.join(dirs.net!, "run"), egress, filesystem: plan, argv: plan.argv, env: { ...env, HOME: dirs.home!, TMPDIR: dirs.scratch! } });
    return { launch, token, workspace: dirs.workspace!, net: path.join(dirs.net!, "run") };
  }

  test("AC-15.1: the timeout ends the whole process tree of a filesystem-only launch", async () => {
    const { launch, token, workspace } = await sandboxedHang(undefined);
    const started = performance.now();
    const error = await runProcess({ command: launch.argv, cwd: workspace, env: launch.env, input: {}, timeoutMs: 1500, interruptGraceMs: 100 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RunnerProcessError);
    expect((error as Error).message).toMatch(/timed out/);
    expect(performance.now() - started).toBeLessThan(5000);
    expect(existsSync(path.join(workspace, "ready"))).toBe(true);
    expect(await eventually(() => hostProcessesWith(token).length === 0)).toBe(true);
    await launch.close();
  });

  test("AC-15.2: the same holds for the egress launch, and its run network directory can be reused", async () => {
    const { launch, token, workspace, net } = await sandboxedHang({ httpsHosts: ["a.example.com"] });
    const error = await runProcess({ command: launch.argv, cwd: workspace, env: launch.env, input: {}, timeoutMs: 1500, interruptGraceMs: 100 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RunnerProcessError);
    expect((error as Error).message).toMatch(/timed out/);
    expect(await eventually(() => hostProcessesWith(token).length === 0)).toBe(true);
    await launch.close();
    const again = await startScriptLaunch({
      directory: net, egress: { httpsHosts: ["a.example.com"] }, filesystem: scriptFilesystemPlan({
        interpreter: ["bun", "run"], script: path.join(path.dirname(workspace), "hang.ts"), env: { PATH: process.env.PATH ?? "" },
        workspace, artifacts: path.join(path.dirname(workspace), "artifacts"), home: path.join(path.dirname(workspace), "home"), scratch: path.join(path.dirname(workspace), "scratch"),
      }),
      argv: ["bun"], env: { PATH: process.env.PATH ?? "" },
    });
    await again.close();
  });
});
