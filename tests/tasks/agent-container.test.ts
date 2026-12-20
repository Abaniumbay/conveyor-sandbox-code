import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath } from "../../src/core/paths";
import { ConveyorStore } from "../../src/db/store";
import type { Harness } from "../../src/harness/types";
import { mcpSocketPath } from "../../src/isolation/mcp-socket";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { runClaudeCode } from "../../src/plugins/claude-code/claude-code";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { InfrastructureError, runTask } from "../../src/tasks/contract";
import type { TaskContext } from "../../src/tasks/context";
import type { TaskDeps } from "../../src/tasks/deps";
import type { ItemTracker } from "../../src/source/types";
import type { GitOps } from "../../src/workspace/git";
import { load } from "../config/run-access-fixture";
import { fakeEngines, HOST, IMAGE, mountsOf, valueOf } from "../support/fake-container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

setDefaultTimeout(30_000);
const registry = createTaskRegistry();
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const image = (reference: string, extra: Record<string, unknown> = {}) => ({ reference, ...extra });
interface Levels {
  root?: Record<string, unknown>;
  repo?: Record<string, unknown>;
  other?: Record<string, unknown>;
  /** `settings` of the stage the agent runs in, and of the one it does not run in. */
  stage?: Record<string, unknown>;
  elsewhere?: Record<string, unknown>;
  mcpServers?: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
  runtime?: boolean;
  /** `false`: no Bubblewrap on PATH at all; default: one that logs its arguments and fails. */
  bubblewrap?: boolean;
}

async function world(levels: Levels = {}) {
  const fake = await fakeEngines(cleanups, { bubblewrap: levels.bubblewrap !== false });
  const base = await shortTemporaryDirectory("cv-agk-", { visibleInSandbox: true, socketPath: "artifacts/run-0000000000000000/net/relay.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const dir = (name: string) => path.join(base, name);
  await Promise.all(["db", "ws", "tools", "artifacts", "root"].map((name) => mkdir(dir(name), { recursive: true })));
  const claude = dir("tools/claude");
  const mcp = dir("tools/conveyor");
  for (const file of [claude, mcp]) { await writeFile(file, `#!/bin/sh\ntouch "${base}/ran-on-host"\n`); await chmod(file, 0o755); }
  // The service's MCP socket is live, as the service's own listener makes it.
  const listener = Bun.listen({ unix: mcpSocketPath(dir("artifacts")), socket: { data() {}, open() {}, close() {} } });
  cleanups.push(() => listener.stop(true));
  const store = await ConveyorStore.open(dir("db/db.sqlite"));
  cleanups.push(() => store.close?.());
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "o/r", folder: "/f", configHash: "h" });
  store.upsertIssue({ id: "i1", repositoryId: "repo", sourceNumber: 7, sourceUrl: "https://x/7", title: "Fix it", body: "Body", sourceState: "open", labels: ["conveyor"], sourceUpdatedAt: "2026-01-01T00:00:00Z" });
  const enrollment = store.activateEnrollment("i1");
  store.recordWorkspace({ id: "w1", enrollmentId: enrollment.id, path: dir("ws"), branch: "conveyor/7", status: "active" });
  const instructions = dir("root/kaveh.md");
  await mkdir(dir("root"), { recursive: true });
  await writeFile(instructions, "You are Kaveh.");
  // The real configuration, loaded and validated like the service does; only the paths of this world and the runner's executable are set.
  const config = await load({
    root: {
      database: dir("db/db.sqlite"), logs: dir("state/logs"), workspaces: dir("state/workspaces"), artifacts: dir("artifacts"),
      interruptGrace: "200ms",
      ...(levels.runtime === false ? {} : { containerRuntime: { engine: "docker" } }),
      ...levels.root,
      ...(levels.mcpServers ? { mcpServers: levels.mcpServers } : {}),
    },
    repositories: { repo: levels.repo ? { settings: levels.repo } : {}, other: levels.other ? { settings: levels.other } : {} },
    stagesOf: { repo: { implementation: levels.stage ?? {}, review: levels.elsewhere ?? {} } },
    agents: {
      kaveh: { extra: { instructions, name: "Kaveh", title: "Implementer" } },
      shirin: { extra: { instructions, name: "Shirin", title: "Reviewer" } },
    },
  });
  Object.assign(config.runners.claude!, { command: claude, sandbox: "workspace-write", automaticApprovals: true });
  let started = 0;
  const harness: Harness = {
    id: "claude-code",
    capabilities: { sessionResume: false },
    profile: claudeCodeProfile,
    run: (input) => { started += 1; return runClaudeCode({ ...input, env: { ...input.env, CLAUDE_CONFIG_DIR: dir("claude-config") } }); },
  };
  await mkdir(dir("claude-config"), { recursive: true });
  const deps: TaskDeps = {
    store, config, items: {} as ItemTracker, git: {} as GitOps,
    workspaces: { create: async () => ({ path: dir("ws"), branch: "conveyor/7", baseRevision: "0".repeat(40) }), restore: async () => undefined, ensureScratch: async (workspacePath: string) => { await mkdir(`${workspacePath}.tmp`, { recursive: true }); }, remove: async () => undefined },
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" },
    issueId: "i1", sourceGuidance: "GUIDE", signal: new AbortController().signal,
    harnesses: { "claude-code": harness },
    delivery: async () => ({ pullRequest: null, checks: [] }),
    // The lease the service makes: a private context file of the run in the artifacts, named by `--context`.
    mcp: { create: async ({ runId }: { runId: string }) => {
      const context = path.join(dir("artifacts"), runId, "mcp-context.json");
      await mkdir(path.dirname(context), { recursive: true });
      await writeFile(context, "{}", { mode: 0o600 });
      return { configuration: { command: mcp, args: ["__mcp", "--context", context] }, close: () => undefined };
    } },
  };
  const context: Partial<TaskContext> = { run: { stage: "implementation", attempt: 1, feedback: null, taskInstanceId: "implement", stageEpoch: 1, maxAttempts: 3, enteredAt: "2026-01-01T00:00:00Z" } };
  const run = (settings: { stage?: string; agents?: string[] } = {}, repository = "repo") =>
    runTask(registry.require("agent.run"), {
      context, deps: { ...deps, repository: { ...deps.repository, id: repository } }, config: settings.agents ? { agents: settings.agents } : { agent: "kaveh" },
      instance: { id: "implement", stage: settings.stage ?? "implementation", idempotencyKey: "key-1", resumed: false },
    });
  return { fake, base, dir, claude, mcp, store, config, run, started: () => started };
}

/** The one run the agent task recorded, read from the store. */
const recorded = (w: Awaited<ReturnType<typeof world>>) => {
  const runs = w.store.listRunsForStage("i1", "implementation", "producer");
  expect(runs).toHaveLength(1);
  return runs[0]!;
};

const rejection = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: Error) => error);
const imageOfRun = async (w: Awaited<ReturnType<typeof world>>) => {
  const [argv] = await w.fake.runs();
  return argv![argv!.indexOf("--env-file") + 2];
};

describe("an agent run takes its image from the most specific level", () => {
  test("AC-1.2: the root, repository or native stage image, as a whole object", async () => {
    const other = HOST === "linux/amd64" ? "linux/arm64" : "linux/amd64";
    const root = await world({ root: { image: image("example.com/a:1") } });
    expect((await root.run()).status).toBe("pass");
    expect(await imageOfRun(root)).toBe("example.com/a:1");

    // The root's pull policy and platform would pull, or fail on a platform mismatch, if the repository's image inherited them.
    const repository = await world({ root: { image: image("example.com/a:1", { pull: "always", platform: other }) }, repo: { image: image("example.com/b:1") } });
    await repository.run();
    expect(await imageOfRun(repository)).toBe("example.com/b:1");
    expect((await repository.fake.calls()).some((call) => / pull /.test(call))).toBe(false);
    expect((await repository.fake.calls()).some((call) => / image inspect /.test(call))).toBe(true);

    const stage = await world({ root: { image: image("example.com/a:1") }, repo: { image: image("example.com/b:1") }, stage: { image: image("example.com/c:1", { pull: "always", platform: HOST }) } });
    await stage.run();
    expect(await imageOfRun(stage)).toBe("example.com/c:1");
    // The stage's own pull policy applies: the image is pulled although B's policy would have found it present.
    expect((await stage.fake.calls()).some((call) => / pull --platform \S+ example.com\/c:1$/.test(call))).toBe(true);

    const only = await world({ stage: { image: image("example.com/c:1") } });
    await only.run();
    expect(await imageOfRun(only)).toBe("example.com/c:1");
  });

  test("AC-1.3: Bubblewrap is not invoked, not even by the probe of the configured MCP servers", async () => {
    const w = await world({ root: { image: image(IMAGE) }, bubblewrap: false });
    const server = w.dir("tools/docs-mcp");
    await writeFile(server, "#!/bin/sh\n");
    await chmod(server, 0o755);
    w.config.settings.mcpServers = { docs: { command: server, args: [], env: {} } } as never;
    expect((await w.run()).status).toBe("pass");
    expect(await w.fake.bwrap()).toBe("");
    expect((await w.fake.runs())).toHaveLength(1);
    // Without any Bubblewrap on PATH the run still completes: the server is resolved, mounted and started in the container.
    expect(existsSync(path.join(w.fake.bin, "bwrap"))).toBe(false);
    expect(mountsOf((await w.fake.runs())[0]!).some((mount) => mount.target === resolveFilesystemPath(server) && mount.readOnly)).toBe(true);
    expect(existsSync(`${w.base}/ran-on-host`)).toBe(false);
  });

  test("AC-2.2: an image at another repository or stage does not containerize the run", async () => {
    const other = await world({ other: { image: image(IMAGE) } });
    await rejection(other.run());
    expect(await other.fake.bwrap()).not.toBe("");
    expect(await other.fake.runs()).toHaveLength(0);
    expect((await other.fake.calls()).some((call) => / run /.test(call))).toBe(false);

    const elsewhere = await world({ elsewhere: { image: image(IMAGE) } });
    await rejection(elsewhere.run());
    expect(await elsewhere.fake.bwrap()).not.toBe("");
    expect((await elsewhere.fake.calls()).some((call) => / run /.test(call))).toBe(false);
  });

  test("AC-2.1: without an image the run keeps the Bubblewrap launch although a container runtime is configured; no engine is called", async () => {
    // The configured runtime is only used by an imaged run: this one goes to Bubblewrap (a logging one that fails), and no engine is ever called.
    const w = await world();
    await rejection(w.run());
    expect(await w.fake.bwrap()).toContain("--unshare-pid");
    expect(await w.fake.bwrap()).toContain("--die-with-parent");
    expect(await w.fake.calls()).toEqual([]);
    expect(w.config.settings.containerRuntime).toEqual({ engine: "docker" });
  });

  test("AC-4.4: an MCP server that cannot be made available fails as an infrastructure error before any container starts", async () => {
    const missing = await world({ root: { image: image(IMAGE) }, mcpServers: { docs: { command: "/nonexistent/docs-mcp", args: [], env: {} } } });
    const error = await rejection(missing.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toContain("docs");
    expect(error!.message).toContain("does not exist");
    expect(missing.fake.containers()).toEqual([]);
    expect((await missing.fake.calls()).filter((call) => / run /.test(call))).toHaveLength(0);
    expect(await missing.fake.bwrap()).toBe("");
    expect(recorded(missing).status).toBe("failed");

    const guarded = await world({ root: { image: image(IMAGE) } });
    const inState = guarded.dir("artifacts/docs-mcp");
    await writeFile(inState, "#!/bin/sh\n");
    await chmod(inState, 0o755);
    guarded.config.settings.mcpServers = { docs: { command: inState, args: [], env: {} } } as never;
    const second = await rejection(guarded.run());
    expect(second).toBeInstanceOf(InfrastructureError);
    expect(second!.message).toContain("protected service location");
    expect((await guarded.fake.calls()).filter((call) => / run /.test(call))).toHaveLength(0);
    expect(recorded(guarded).status).toBe("failed");
    // A bare name is searched on PATH; one that is not there fails as well, and a symbolic link is mounted at its target.
    const bare = await world({ root: { image: image(IMAGE) }, mcpServers: { docs: { command: "docs-mcp-absent", args: [], env: {} } } });
    expect((await rejection(bare.run()))?.message).toContain("does not exist on PATH");
    const linked = await world({ root: { image: image(IMAGE) } });
    const target = linked.dir("tools/docs-real");
    await writeFile(target, "#!/bin/sh\n");
    await chmod(target, 0o755);
    await symlink(target, linked.dir("tools/docs-link"));
    linked.config.settings.mcpServers = { docs: { command: linked.dir("tools/docs-link"), args: [], env: {} } } as never;
    await linked.run();
    expect(mountsOf((await linked.fake.runs())[0]!).some((mount) => mount.target === resolveFilesystemPath(target) && mount.readOnly)).toBe(true);
    expect((await linked.fake.mcpConfig())!.mcpServers.docs!.command).toBe(resolveFilesystemPath(target));
  });

  test("AC-6.1: a container that cannot start is an infrastructure error and no fallback agent runs", async () => {
    const w = await world({ root: { image: image(IMAGE) } });
    await w.fake.behave('echo "cannot start" >&2; status=125');
    const error = await rejection(w.run({ agents: ["kaveh", "shirin"] }));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toContain("docker");
    expect(error!.message).toContain("cannot start");
    expect(w.started()).toBe(1);
    expect(await w.fake.runs()).toHaveLength(1);
    expect(existsSync(`${w.base}/ran-on-host`)).toBe(false);
    expect(await w.fake.bwrap()).toBe("");
    expect(recorded(w).status).toBe("failed");
  });

  test("AC-6.2: the infrastructure error is what the executor retries, and the retried run starts a new container", async () => {
    const w = await world({ root: { image: image(IMAGE) } });
    await w.fake.flag("fail-run-once");
    const first = await rejection(w.run());
    expect(first).toBeInstanceOf(InfrastructureError);
    expect((await w.run()).status).toBe("pass");
    expect(await w.fake.runs()).toHaveLength(2);
    expect(await w.fake.bwrap()).toBe("");
  });

  test("AC-6.3: an image without a configured container runtime is an infrastructure error and nothing starts", async () => {
    const w = await world({ root: { image: image(IMAGE) }, runtime: false });
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toContain("settings.containerRuntime");
    expect((await w.fake.calls())).toEqual([]);
    expect(await w.fake.bwrap()).toBe("");
  });

  test("AC-1.1: the run's container is the harness of an agent task, with the prompt on stdin", async () => {
    const w = await world({ root: { image: image(IMAGE) } });
    await w.run();
    expect(await w.fake.stdin()).toContain("You are Kaveh.");
    expect(valueOf((await w.fake.runs())[0]!, "--workdir")).toBe("/workspace");
  });

  test("AC-6.3: an image that cannot be prepared, a missing engine or a rootless docker fail as infrastructure errors; nothing starts", async () => {
    const failures: Array<[string, (w: Awaited<ReturnType<typeof world>>) => Promise<void>, string]> = [
      ["pull", async (w) => { await w.fake.flag("fail-inspect"); await w.fake.flag("fail-pull"); }, "could not pull image"],
      ["platform", async (w) => { w.config.settings.image = { reference: IMAGE, pull: "missing", platform: HOST === "linux/amd64" ? "linux/arm64" : "linux/amd64" } as never; }, "requires platform"],
      ["engine", async (w) => { await rm(path.join(w.fake.bin, "docker")); }, "is not installed"],
      ["rootless", async (w) => { await w.fake.flag("rootless-docker"); }, "runs rootless or with user-namespace remapping"],
    ];
    for (const [, prepare, message] of failures) {
      const w = await world({ root: { image: image(IMAGE) } });
      await prepare(w);
      const error = await rejection(w.run());
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toContain(message);
      expect((await w.fake.calls()).some((call) => / run /.test(call))).toBe(false);
      expect(w.fake.containers()).toEqual([]);
      expect(await w.fake.bwrap()).toBe("");
      expect(recorded(w).status).toBe("failed");
    }
  });

  test("AC-6.6: a harness that is missing or in protected state, and a root service, fail as infrastructure errors; nothing runs on the host", async () => {
    const missing = await world({ root: { image: image(IMAGE) } });
    (missing.config.runners.claude as { command: string }).command = missing.dir("tools/absent");
    const absent = await rejection(missing.run());
    expect(absent).toBeInstanceOf(InfrastructureError);
    expect(absent!.message).toContain("absent");

    const protectedState = await world({ root: { image: image(IMAGE) } });
    const inState = protectedState.dir("artifacts/claude");
    await writeFile(inState, "#!/bin/sh\n");
    await chmod(inState, 0o755);
    (protectedState.config.runners.claude as { command: string }).command = inState;
    const inside = await rejection(protectedState.run());
    expect(inside).toBeInstanceOf(InfrastructureError);
    expect(inside!.message).toContain("protected service location");

    const root = await world({ root: { image: image(IMAGE) } });
    const uid = spyOn(process, "getuid").mockReturnValue(0);
    try {
      const rooted = await rejection(root.run());
      expect(rooted).toBeInstanceOf(InfrastructureError);
      expect(rooted!.message).toContain("the service runs as root");
    } finally {
      uid.mockRestore();
    }
    for (const w of [missing, protectedState, root]) {
      expect((await w.fake.calls()).some((call) => / run /.test(call))).toBe(false);
      expect(await w.fake.bwrap()).toBe("");
      expect(existsSync(`${w.base}/ran-on-host`)).toBe(false);
      expect(recorded(w).status).toBe("failed");
    }
  });

  test("AC-4.1: the run's MCP lease is given to the container: its context file is mounted read-only and named by the server's arguments", async () => {
    const w = await world({ root: { image: image(IMAGE) } });
    await w.run();
    const argv = (await w.fake.runs())[0]!;
    const config = (await w.fake.mcpConfig())!;
    const args = config.mcpServers.conveyor!.args;
    expect(args.slice(0, 2)).toEqual(["__mcp", "--context"]);
    const context = args[2]!;
    expect(mountsOf(argv)).toContainEqual({ source: resolveFilesystemPath(context), target: resolveFilesystemPath(context), readOnly: true });
    // Only that file of the artifacts root: its directory is not mounted, and the route to the service is the MCP port of the holder.
    expect(mountsOf(argv).some((mount) => mount.source === path.dirname(resolveFilesystemPath(context)) || mount.source === resolveFilesystemPath(w.dir("artifacts")))).toBe(false);
    const [holder] = await w.fake.holders();
    expect(JSON.parse(holder!.at(-1)!).forwards.some((forward: { port: number }) => forward.port === Number(w.config.web.listen.split(":").pop()))).toBe(true);
  });

  test("AC-3.1: a server argument naming the working folder names /workspace in the harness's configuration", async () => {
    const w = await world({ root: { image: image(IMAGE) } });
    const server = w.dir("tools/docs-mcp");
    await writeFile(server, "#!/bin/sh\n");
    await chmod(server, 0o755);
    w.config.settings.mcpServers = { docs: { command: server, args: ["{workspace}/docs"], env: {} } } as never;
    await w.run();
    expect((await w.fake.mcpConfig())!.mcpServers.docs!.args).toEqual(["/workspace/docs"]);
  });

  test("AC-6.4: a run network that cannot be set up is an infrastructure error with nothing left behind, and a later run starts normally", async () => {
    const w = await world({ root: { image: image(IMAGE) } });
    await w.fake.flag("fail-network");
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toContain("holder container");
    expect(await w.fake.runs()).toHaveLength(0);
    expect((await w.fake.calls()).some((call) => / rm --force conveyor-net-/.test(call))).toBe(true);
    expect(w.fake.containers()).toEqual([]);
    const sockets = await Array.fromAsync(new Bun.Glob("**/*.sock").scan({ cwd: w.dir("artifacts"), dot: true }));
    expect(sockets.filter((socket) => !socket.endsWith("mcp.sock"))).toEqual([]);
    expect(await w.fake.bwrap()).toBe("");
    // The same artifacts directory serves a later run.
    expect(recorded(w).status).toBe("failed");
    await rm(path.join(w.fake.dir, "fail-network"));
    expect((await w.run()).status).toBe("pass");
    expect(await w.fake.runs()).toHaveLength(1);
  });
});
