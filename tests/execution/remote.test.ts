import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, truncate, writeFile } from "node:fs/promises";
import path from "node:path";

import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, TransientScriptError, type TaskResult } from "../../src/tasks/contract";
import { scriptSpecSchema } from "../../src/worker/job-protocol";
import { load } from "../config/run-access-fixture";
import { fakePodman } from "../support/fake-podman";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { BRANCH, git, NOTHING, OK, remoteWorld, type RemoteWorldOptions } from "../support/remote-world";
import { until } from "../support/worker-world";

setDefaultTimeout(60_000);
const registry = createTaskRegistry();
const originalPath = process.env.PATH;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  process.env.PATH = originalPath;
});

const world = (options?: RemoteWorldOptions) => remoteWorld(cleanups, options);
const failure = async (promise: Promise<unknown>) => promise.then(() => { throw new Error("it did not fail"); }, (error: Error) => error);
const resultOf = (result: TaskResult) => {
  const { finishedAt: _at, ...output } = (result as Extract<TaskResult, { status: "pass" }>).output as ScriptContext["results"][string];
  return output;
};

describe("the same step here and on a worker", () => {
  for (const [name, body] of [
    ["a success with output and changes", `cat > request.json; echo "note $CONVEYOR_STAGE_ID $GREETING" >&2; echo new > added.txt; rm kept.txt; test -w "$HOME" && test -w "$TMPDIR" && ${OK}`],
    ["a reported failure", `cat > /dev/null; printf '{"outcome":"failure","summary":"bad","reason":"two tests failed"}'`],
    ["a temporary failure", "cat > /dev/null; echo later >&2; exit 75"],
    ["a crash", "cat > /dev/null; echo broken >&2; exit 3"],
    ["output that is not a result", "cat > /dev/null; echo hello"],
  ] as const) {
    test(`${name} ends the same`, async () => {
      const ends = [];
      for (const placement of ["local", "remote"] as const) {
        const w = await world({ root: { environment: { GREETING: "hi" } } });
        const before = w.worker.client.leases().length;
        const end = await w.run(body, { placement }).then(resultOf, (error: Error) => ({ kind: error.constructor.name, message: error.message.replaceAll(w.base, "") }));
        const request = await readFile(path.join(w.workspace, "request.json"), "utf8").catch(() => "{}");
        ends.push({ end, request: JSON.parse(request.replaceAll(w.base, "")), status: git(w.workspace, "status", "--porcelain") });
        const leases = w.store.events().read({ limit: 1_000 }).filter((event) => event.type === "worker.leaseGranted").length;
        expect({ before, leases }).toEqual({ before: 0, leases: placement === "remote" ? 1 : 0 });
        expect(await w.leftovers()).toEqual(NOTHING);
        for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
        process.env.PATH = originalPath;
      }
      expect(ends[1]!).toEqual(ends[0]!);
    });
  }

  test("a script of the repository, its changes and the declared files are the worker's own copies", async () => {
    const w = await world();
    await writeFile(path.join(w.scripts, "data.txt"), "declared\n");
    await writeFile(path.join(w.workspace, "uncommitted.txt"), "not committed\n");
    await writeFile(path.join(w.workspace, "tools/check.sh"), `cat > /dev/null; cat uncommitted.txt kept.txt > both.txt; ${OK}\n`);
    expect(resultOf(await w.run({ path: path.join(w.workspace, "tools/check.sh") }, { step: { readableFiles: [path.join(w.scripts, "data.txt"), path.join(w.workspace, "kept.txt")] } })).passed).toBe(true);
    expect(await readFile(path.join(w.workspace, "both.txt"), "utf8")).toBe("not committed\nkept\n");
    const [argv] = await w.runs();
    const mounts = argv!.flatMap((argument, index) => (argument === "--volume" ? [argv![index + 1]!.split(":")] : []));
    for (const [source] of mounts) expect(source).toStartWith(path.join(w.base, "worker"));
    expect(mounts.find(([, target]) => target === path.join(w.scripts, "data.txt"))?.[2]).toBe("ro");
    expect(mounts.find(([, target]) => target === "/workspace/kept.txt")?.[2]).toBe("ro");
    expect(mounts.find(([, target]) => target === "/workspace/tools/check.sh")?.[2]).toBe("ro");
  });

  test("without a network policy the container has no network; with one it joins a holder on the worker", async () => {
    const networkOf = async (options: RemoteWorldOptions) => {
      const w = await world(options);
      await w.run(`cat > /dev/null; echo "\${HTTPS_PROXY:-none}" > proxy.txt; ${OK}`);
      const [argv] = await w.runs();
      const holders = (await w.podman.calls()).filter((call) => call[0] === "run" && call.some((argument) => argument.startsWith("conveyor-net-")));
      for (const call of [argv!, ...holders]) expect(call).toContain(`conveyor.owner=${w.identity.workerId}`);
      expect(await w.leftovers()).toEqual(NOTHING);
      return { network: argv![argv!.indexOf("--network") + 1], holders: holders.length, proxy: (await readFile(path.join(w.workspace, "proxy.txt"), "utf8")).trim() };
    };
    expect(await networkOf({})).toEqual({ network: "none", holders: 0, proxy: "none" });
    expect(await networkOf({ deepWorker: true, agentEgress: { httpsHosts: ["registry.example.com"] } })).toEqual({ network: expect.stringMatching(/^container:conveyor-net-/), holders: 1, proxy: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/) });
  });

  test("a step that is not placed on a worker never reaches one", async () => {
    const w = await world({ noWorker: true });
    expect(resultOf(await w.run(`cat > /dev/null; ${OK}`, { placement: "local" })).passed).toBe(true);
  });
});

describe("stopping", () => {
  const waiting = (w: Awaited<ReturnType<typeof world>>) => `cat > /dev/null; echo started >> ${w.seen}/starts; echo changed > changed.txt; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; ${OK}`;
  const started = (w: Awaited<ReturnType<typeof world>>) => until(() => existsSync(`${w.seen}/starts`));
  const starts = async (w: Awaited<ReturnType<typeof world>>) => (await readFile(`${w.seen}/starts`, "utf8")).split("\n").length - 1;

  test("an interrupted step leaves nothing on the worker, and its changes do not come back", async () => {
    const w = await world();
    const stop = new AbortController();
    const step = failure(w.run(waiting(w), { signal: stop.signal }));
    await started(w);
    stop.abort();
    const error = await step;
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.message).toContain("interrupted");
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
  });

  test("a step interrupted before its container started never starts it", async () => {
    const w = await world();
    const stop = new AbortController();
    const step = failure(w.run(waiting(w), { signal: stop.signal }));
    await until(() => w.store.workers().activeLeases().length === 1);
    stop.abort();
    expect((await step).message).toContain("interrupted");
    await until(() => w.store.workers().activeLeases().length === 0);
    expect(existsSync(`${w.seen}/starts`)).toBe(false);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("a short connection loss neither fails the step nor repeats it, and no output is lost", async () => {
    const w = await world();
    const step = w.run(`cat > /dev/null; echo started >> ${w.seen}/starts; printf '{"outcome":"success",'; while [ ! -e ${w.seen}/go ]; do sleep 0.02; done; printf '"summary":"whole"}'; echo changed > changed.txt`);
    await started(w);
    for (let round = 0; round < 3; round += 1) {
      w.cut();
      await until(() => w.presence(w.identity.workerId) === "lost");
      // The script ends while nobody is connected.
      if (round === 2) await writeFile(`${w.seen}/go`, "");
      w.restore();
      await until(() => w.presence(w.identity.workerId) === "connected");
    }
    expect(resultOf(await step).summary).toBe("whole");
    expect(await starts(w)).toBe(1);
    expect(await readFile(path.join(w.workspace, "changed.txt"), "utf8")).toBe("changed\n");
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("a connection lost for longer than the lease ends the container, then the step", async () => {
    const w = await world({ connection: { heartbeatMs: 400, leaseMs: 3_000 } });
    const step = failure(w.run(waiting(w)));
    await started(w);
    w.cut();
    const error = await step;
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error.message).toContain("the run on worker pi was lost");
    expect(await w.leftovers()).toEqual(NOTHING);
    // The retry runs it again from the same files.
    w.restore();
    await until(() => w.presence(w.identity.workerId) === "connected");
    await writeFile(`${w.seen}/go`, "");
    expect(resultOf(await w.run(waiting(w), { resumed: true })).passed).toBe(true);
    expect(await starts(w)).toBe(2);
  });

  test("a step that is not replay-safe is asked what happened before it runs again, and only after the first run ended", async () => {
    const w = await world();
    // The external change is the line in `starts`; `observe` reads it.
    const body = `if grep -q '"phase":"observe"'; then if [ -e ${w.seen}/starts ]; then printf '{"state":"already-applied","operationId":"op-1","result":{"outcome":"success","summary":"was applied"}}'; else printf '{"state":"not-applied"}'; fi; exit; fi; echo applied >> ${w.seen}/starts; sleep 60`;
    const stop = new AbortController();
    const step = failure(w.run(body, { recovery: "reconcile", signal: stop.signal }));
    await started(w);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    // Interrupted while the worker is away: its container may still run, so nothing else starts.
    stop.abort();
    expect(await step).toBeInstanceOf(InfrastructureError);
    expect(await w.run(body, { recovery: "reconcile", resumed: true })).toMatchObject({ status: "pending", message: "Waiting for a worker: an earlier attempt has not ended yet on worker pi" });
    w.restore();
    await until(() => w.store.workers().activeLeases().length === 0);
    await until(() => w.presence(w.identity.workerId) === "connected");
    expect(resultOf(await w.run(body, { recovery: "reconcile", resumed: true }))).toMatchObject({ summary: "was applied", externalOperationId: "op-1" });
    expect(await starts(w)).toBe(1);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("a step that prefers a worker runs here when its working folder holds a protected file", async () => {
    const w = await world();
    const protectedFile = path.join(w.workspace, "service.log");
    await writeFile(protectedFile, "state");
    w.config.settings.logs = protectedFile;
    expect((await failure(w.run(OK))).message).toContain("its working folder holds protected files");
    expect(resultOf(await w.run(OK, { placement: "prefer-remote" })).passed).toBe(true);
    expect(await w.leases()).toEqual([]);
  });

  test("a step that prefers a worker never starts here while an earlier attempt may still run there", async () => {
    const w = await world();
    const stop = new AbortController();
    const step = failure(w.run(waiting(w), { placement: "prefer-remote", signal: stop.signal }));
    await started(w);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    stop.abort();
    await step;
    expect(await w.run(OK, { placement: "prefer-remote", resumed: true })).toMatchObject({ status: "pending", message: "Waiting for a worker: an earlier attempt has not ended yet on worker pi" });
    expect(await starts(w)).toBe(1);
  });

  test("a worker that crashed removes its container and folders when it starts again", async () => {
    const w = await world();
    const step = failure(w.run(waiting(w)));
    await started(w);
    w.cut();
    await until(() => w.presence(w.identity.workerId) === "lost");
    w.worker.stop.abort();
    await w.worker.ended;
    // What a process that had no time to stop leaves behind, next to a container that is not this worker's.
    await writeFile(path.join(w.base, "podman/containers/conveyor-net-crashed"), JSON.stringify({ pid: null, owner: w.identity.workerId }));
    await writeFile(path.join(w.base, "podman/containers/conveyor-script-crashed"), JSON.stringify({ pid: null, owner: w.identity.workerId, network: "container:conveyor-net-crashed" }));
    await writeFile(path.join(w.base, "podman/containers/conveyor-script-other"), JSON.stringify({ pid: null, owner: "someone-else" }));
    await mkdir(path.join(w.base, "worker/runs/crashed"), { recursive: true });
    w.restore();
    await w.startWorker(w.identity);
    expect((await step).message).toContain("was lost");
    expect(await w.leftovers()).toEqual({ ...NOTHING, containers: ["conveyor-script-other"] });
  });

  test("a coordinator that stops ends the step on the worker first", async () => {
    const w = await world();
    const stop = new AbortController();
    const step = failure(w.run(waiting(w), { signal: stop.signal }));
    await started(w);
    stop.abort();
    await step;
    await w.restartCoordinator();
    await until(() => w.presence(w.identity.workerId) === "connected");
    await writeFile(`${w.seen}/go`, "");
    expect(resultOf(await w.run(waiting(w), { resumed: true })).passed).toBe(true);
  });
});

describe("refusing", () => {
  test("a step that cannot leave this host says why and is never started, here or there", async () => {
    const host = process.env.HOME!;
    for (const [options, settings, step, reason] of [
      [{}, { writableRoots: [host] }, {}, "settings.writableRoots names paths of this host"],
      [{}, { toolchainPaths: ["/opt/tool"] }, {}, "settings.toolchainPaths names paths of this host (/opt/tool)"],
      [{}, {}, { sandbox: false }, "sandbox: false runs it directly on this host"],
      [{ noWorkspace: true }, {}, {}, "the item has no worktree"],
      [{ agentEgress: { httpsHosts: [], localServices: [{ name: "database", endpoint: "127.0.0.1:5432", tcp: "127.0.0.1:5432", environment: {} }] } }, {}, {}, "agentEgress.localServices are reachable only from this host (database)"],
    ] as const) {
      const w = await world(options as RemoteWorldOptions);
      const error = await failure(w.run(OK, { settings, step }));
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error.message).toContain("cannot run on a worker");
      expect(error.message).toContain(reason);
      expect(await w.runs()).toEqual([]);
    }
  });

  test("without a worker the step waits without a deadline, names what is missing and looks again when a worker comes", async () => {
    const w = await world({ noWorker: true });
    expect(await w.run(OK)).toEqual({ status: "pending", message: "Waiting for a worker: no worker is connected", unlimited: true, after: 60_000, waitFor: { topics: ["workers"], kind: "default" } });
    expect(await w.runs()).toEqual([]);
  });

  test("a step that prefers a worker runs there when one is free and here when none is", async () => {
    const w = await world({ connection: { machines: { pi: { repositories: ["repo"], publicRepositories: false, labels: ["fast"] } } } });
    expect(resultOf(await w.run(OK, { placement: "prefer-remote" })).passed).toBe(true);
    expect(await w.leases()).toHaveLength(1);
    expect(resultOf(await w.run(OK, { placement: { where: "prefer-remote", labels: ["big"] } })).passed).toBe(true);
    expect(await w.leases()).toHaveLength(1);
    expect(await w.run(OK, { placement: { where: "remote", labels: ["big"] } })).toMatchObject({ status: "pending", message: "Waiting for a worker: no worker with the label big" });
    expect((await w.runs()).length).toBe(2);
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("a step that prefers a worker but uses a path of this host runs here", async () => {
    const w = await world();
    const tools = path.join(w.base, "tools");
    await mkdir(tools);
    expect(resultOf(await w.run(OK, { placement: "prefer-remote", settings: { toolchainPaths: [tools] } })).passed).toBe(true);
    expect(await w.leases()).toEqual([]);
  });

  test("a repository the worker does not accept never reaches it", async () => {
    const w = await world({ connection: { machines: { pi: { repositories: ["other"], publicRepositories: false, labels: [] } } } });
    expect(await w.run(OK)).toMatchObject({ status: "pending", message: "Waiting for a worker: no connected worker accepts the repository repo" });
    expect(await w.cached()).toEqual([]);
    expect(await w.leases()).toEqual([]);
  });

  test("the step's container gets the memory and CPUs it asks for, here and on a worker, and a worker that has less is not chosen", async () => {
    const w = await world();
    const settings = { resources: { memory: "2GiB", cpus: 1.5 } };
    for (const placement of ["remote", "local"] as const) expect(resultOf(await w.run(OK, { placement, settings })).passed).toBe(true);
    const limits = (await w.runs()).map((call) => ["--memory", "--memory-swap", "--cpus"].map((flag) => call[call.indexOf(flag) + 1]));
    expect(limits).toEqual([["2147483648b", "2147483648b", "1.5"], ["2147483648b", "2147483648b", "1.5"]]);
    expect(await w.run(OK, { settings: { resources: { memory: "9GiB" } } })).toMatchObject({ message: "Waiting for a worker: no worker gives a job 9216 MiB of memory" });
  });

  test("a file that is too large takes no place on the worker", async () => {
    const w = await world();
    const large = path.join(w.scripts, "large.bin");
    await writeFile(large, "");
    await truncate(large, 64 * 1024 * 1024 + 1);
    expect((await failure(w.run(OK, { step: { readableFiles: [large] } }))).message).toContain("large.bin is larger than");
    expect(await w.leftovers()).toEqual(NOTHING);
    expect(resultOf(await w.run(OK))).toMatchObject({ passed: true });
  });

  test("a script without an interpreter and a declared program stay executable, and another file does not become it", async () => {
    const w = await world();
    const [script, program, data] = ["run.sh", "program.sh", "data.txt"].map((name) => path.join(w.scripts, name)) as [string, string, string];
    await writeFile(script, `#!/bin/sh\ncat > /dev/null; test -x ${program} && ! test -x ${data} && ${OK}\n`);
    await Promise.all([writeFile(program, "#!/bin/sh\n"), writeFile(data, "data\n")]);
    await Promise.all([chmod(script, 0o755), chmod(program, 0o755)]);
    expect(resultOf(await w.run({ path: script }, { step: { interpreter: [], readableFiles: [program, data] } }))).toMatchObject({ passed: true, summary: "ok" });
  });

  test("a script Git ignores is named, as it never leaves this host", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "ignored.sh"), OK);
    expect((await failure(w.run({ path: path.join(w.workspace, "ignored.sh") }))).message).toContain("ignored.sh did not come with the code");
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("more output than allowed ends the step", async () => {
    const w = await world();
    const error = await failure(w.run("cat > /dev/null; yes | head -c 70000000; sleep 60"));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error).not.toBeInstanceOf(TransientScriptError);
    expect(error.message).toContain("more than 67108864 bytes of output");
    expect(await w.leftovers()).toEqual(NOTHING);
  });

  test("a description with a path outside the working folder, or an option for an image, is not accepted", () => {
    const spec = { job: "a", key: "a", image: { reference: "example.com/app:1", pull: "missing" }, interpreter: [], script: { inside: "check.sh" }, files: [], environment: {}, httpsHosts: null, cache: null, resources: {}, graceMs: 1 };
    expect(scriptSpecSchema.safeParse(spec).success).toBe(true);
    expect(scriptSpecSchema.safeParse({ ...spec, script: { name: "x", bytes: 1, executable: false }, files: [{ target: "/x", bytes: 1, executable: true }] }).success).toBe(true);
    for (const change of [
      { script: { inside: "../secret" } }, { script: { inside: "/etc/passwd" } }, { script: { inside: "a/../../b" } }, { script: { name: "../x", bytes: 1, executable: false } }, { script: { name: "..", bytes: 1, executable: false } },
      { image: { reference: "--privileged", pull: "missing" } }, { files: [{ target: "relative", bytes: 1, executable: false }] }, { cache: { volume: "/etc", target: "/cache" } }, { key: "a b" }, { mounts: ["/etc"] },
    ]) expect(scriptSpecSchema.safeParse({ ...spec, ...change }).success).toBe(false);
  });
});
