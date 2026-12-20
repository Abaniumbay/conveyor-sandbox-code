import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import type { ControlSources } from "../../src/app/control-sources";
import { EXIT } from "../../src/cli/args";
import { systemd } from "../../src/cli/commands/service";
import { runCli } from "../../src/cli/main";
import { CommandBus } from "../../src/commands/bus";
import { createControlHandler, serveControlSocket, type ControlInfo } from "../../src/control/server";
import { ConveyorStore } from "../../src/db/store";
import { log, type LogRecord } from "../../src/log/logger";
import { currentVersion, stageRelease } from "../../src/release/install";
import { BUILD } from "../../src/version";
import { WorkerCoordinator } from "../../src/worker/coordinator";
import { fakePodman } from "../support/fake-podman";
import { fakeRelease } from "../support/fake-release";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function cli(home: string, ...argv: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli([...argv, "--home", home], { out: (text) => out.push(text), err: (text) => err.push(text), environment: {}, interactive: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A port nothing listens on: the worker's proof names the address, so it is chosen before the coordinator starts. */
function freePort(): number {
  const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() });
  const port = probe.port!;
  void probe.stop(true);
  return port;
}

async function world(options: { endpoint?: boolean; version?: string } = {}) {
  const root = await shortTemporaryDirectory("conveyor-worker-", { socketPath: "main/run/control.sock" });
  const [home, machine] = [path.join(root, "main"), path.join(root, "pi")];
  await mkdir(path.join(home, "state"), { recursive: true });
  const store = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
  const port = freePort();
  const url = `ws://127.0.0.1:${port}/worker`;
  const workers = options.endpoint === false ? undefined : new WorkerCoordinator({ workers: store.workers(), url, heartbeatMs: 2_000, leaseMs: 60_000, machines: {}, visibility: () => "private", version: options.version ?? BUILD.version });
  workers?.listen({ hostname: "127.0.0.1", port });
  const commands = new CommandBus(store.events());
  // The worker routes read only the store and the command bus.
  const control = await serveControlSocket(path.join(home, "run/control.sock"), createControlHandler({ store, commands } as unknown as ControlSources, { home, supervised: false } as ControlInfo, { workers }));
  cleanups.push(async () => {
    await control.stop();
    await workers?.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const tokenFile = path.join(root, "token");
  const enroll = async (name: string) => {
    const { code, out } = await cli(home, "worker", "enroll", name, "--json");
    expect(code).toBe(EXIT.ok);
    const enrollment = JSON.parse(out) as { url: string; token: string };
    await writeFile(tokenFile, `${enrollment.token}\n`);
    return enrollment;
  };
  return { home, machine, store, workers, url, tokenFile, enroll };
}

describe("conveyor worker", () => {
  test("a machine joins, connects, is listed and is revoked", async () => {
    const w = await world();
    expect((await w.enroll("pi")).url).toBe(w.url);
    expect((await cli(w.home, "worker", "list")).out).toBe("No worker has joined.");
    expect(await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile)).toMatchObject({ code: EXIT.ok, out: "Joined. Start the worker with: conveyor worker" });
    const identity = path.join(w.machine, "worker.json");
    expect((await stat(identity)).mode & 0o777).toBe(0o600);
    expect((await cli(w.home, "worker", "list")).out).toContain("never connected");

    const running = cli(w.machine, "worker", "--slots", "3");
    while (w.store.workers().list()[0]!.presence !== "connected") await Bun.sleep(5);
    expect((await cli(w.home, "worker", "list")).out).toMatch(/^pi {2}connected since .* 0\/3 jobs, (arm64|x64), Conveyor /);
    const listed = (await cli(w.home, "worker", "list", "--json")).out;
    expect(JSON.parse(listed)).toEqual([expect.objectContaining({ name: "pi", presence: "connected", jobs: [] })]);
    expect(listed).not.toContain((JSON.parse(await readFile(identity, "utf8")) as { publicKey: string }).publicKey);

    expect(await cli(w.home, "worker", "revoke", "pi")).toMatchObject({ code: EXIT.ok, out: "Revoked worker pi." });
    expect(await running).toMatchObject({ code: EXIT.rejected, err: expect.stringContaining("revoked") });
    expect((await cli(w.home, "worker", "list")).out).toBe("No worker has joined.");
    expect(w.store.events().read({ limit: 100 }).map((event) => event.type).filter((type) => type.startsWith("worker."))).toEqual([
      "worker.enrollmentCreated", "worker.joined", "worker.presenceChanged", "worker.revoked", "worker.presenceChanged",
    ]);
    // Enrolling and revoking are commands, and the token is in no event.
    expect(w.store.events().read({ limit: 100 }).filter((event) => event.type === "command.accepted")).toHaveLength(2);
    expect(JSON.stringify(w.store.events().read({ limit: 100 }))).not.toContain("cvwk_");
  });

  test("a worker reports the memory and CPUs it can hold a container to, and the list names the steps it runs", async () => {
    const w = await world();
    const before = process.env.PATH;
    cleanups.push(() => { process.env.PATH = before; });
    const podman = await fakePodman(path.join(w.home, "podman"));
    const info = (controllers: string[]) => writeFile(path.join(w.home, "podman/info.json"), JSON.stringify({ host: { cgroupControllers: controllers, memTotal: 4096, cpus: 4 } }));
    const facts = async () => {
      const running = cli(w.machine, "worker");
      while (w.store.workers().list()[0]!.presence !== "connected") await Bun.sleep(5);
      return { running, facts: w.store.workers().list()[0]!.facts! };
    };
    await info(["cpu", "pids"]);
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    const { running, facts: reported } = await facts();
    // Its kernel has no memory controller, so it promises no memory.
    expect(reported).toMatchObject({ cpus: 4 });
    expect(reported.memory).toBeUndefined();
    const { id } = w.store.workers().list()[0]!;
    w.store.workers().grantLease(id, "job", { repositoryId: "app", itemId: "app:7", stageId: "verify", stepId: "check" });
    expect((await cli(w.home, "worker", "list")).out).toMatch(/1\/1 jobs.*\n {2}app:7 verify\.check since /);
    expect((await podman.calls()).filter(([command]) => command === "info")).toHaveLength(1);
    await cli(w.home, "worker", "revoke", "pi");
    await running;
  });

  test("a drained worker takes no job until it is resumed, also once its jobs ended", async () => {
    const w = await world();
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    const running = cli(w.machine, "worker");
    while (w.store.workers().list()[0]!.presence !== "connected") await Bun.sleep(5);
    const { id } = w.store.workers().list()[0]!;
    const lease = w.workers!.grant(id, "job-1")!;
    expect(await cli(w.home, "worker", "drain", "pi")).toMatchObject({ code: EXIT.ok, out: "Worker pi takes no new jobs. It still runs 1; conveyor worker list shows when they ended." });
    expect((await cli(w.home, "worker", "list")).out).toContain(", drained since ");
    w.store.workers().endLease(id, lease.id, "released");
    expect(w.workers!.accepts(id)).toBe(false);
    expect(w.workers!.grant(id, "job-2")).toBeNull();
    expect(JSON.parse((await cli(w.home, "worker", "drain", "pi", "--json")).out)).toEqual({ name: "pi", drained: true, jobs: 0 });
    expect(await cli(w.home, "worker", "resume", "pi")).toMatchObject({ code: EXIT.ok, out: "Worker pi takes jobs again." });
    expect(w.workers!.accepts(id)).toBe(true);
    expect(await cli(w.home, "worker", "drain", "other")).toMatchObject({ code: EXIT.failure, err: expect.stringContaining("no worker is named other") });
    await cli(w.home, "worker", "revoke", "pi");
    await running;
  });

  test("a worker that runs as a service ends once the coordinator's release is in place, and its log reaches the coordinator", async () => {
    const w = await world({ version: "99.0.0" });
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    const prefix = path.join(w.home, "prefix");
    await stageRelease(await fakeRelease(w.home, "99.0.0"), prefix);
    const before = { ...systemd };
    const invocation = process.env.INVOCATION_ID;
    cleanups.push(() => { Object.assign(systemd, before); if (invocation === undefined) delete process.env.INVOCATION_ID; else process.env.INVOCATION_ID = invocation; });
    systemd.prefix = async () => prefix;
    process.env.INVOCATION_ID = "test";
    const records: LogRecord[] = [];
    cleanups.push(log.attach({ write: (record) => records.push(record) }));
    // It warns about this while it starts, before it is connected.
    await mkdir(path.join(w.machine, "worker"), { recursive: true });
    await writeFile(path.join(w.machine, "worker/storage.json"), "{");
    expect((await cli(w.machine, "worker")).code).toBe(EXIT.ok);
    expect(await currentVersion(prefix)).toBe("99.0.0");
    expect(records).toContainEqual(expect.objectContaining({ level: "warn", message: "On a worker: The record of used images and caches could not be read", worker: "pi" }));
  });

  test("a worker started by hand does not change its release; it says how to", async () => {
    const w = await world({ version: "99.0.0" });
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    const records: LogRecord[] = [];
    cleanups.push(log.attach({ write: (record) => records.push(record) }));
    const invocation = process.env.INVOCATION_ID;
    cleanups.push(() => { if (invocation !== undefined) process.env.INVOCATION_ID = invocation; });
    delete process.env.INVOCATION_ID;
    const running = cli(w.machine, "worker");
    while (!records.some(({ message }) => message.includes("upgrade it with conveyor upgrade"))) await Bun.sleep(5);
    expect(w.store.workers().list()[0]!.presence).toBe("connected");
    await cli(w.home, "worker", "revoke", "pi");
    await running;
  });

  test("a used token and a machine that already joined are refused", async () => {
    const w = await world();
    await w.enroll("pi");
    expect((await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile)).code).toBe(EXIT.ok);
    expect(await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile)).toMatchObject({ code: EXIT.failure, err: expect.stringContaining("already joined") });
    expect(await cli(`${w.machine}-2`, "worker", "join", w.url, "--token-file", w.tokenFile)).toMatchObject({ code: EXIT.rejected, err: expect.stringContaining("already used") });
  });

  test("a name in use, an invalid name, an unknown name and an unencrypted address are refused with the reason", async () => {
    const w = await world();
    await w.enroll("pi");
    await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
    expect(await cli(w.home, "worker", "enroll", "pi")).toMatchObject({ code: EXIT.rejected, err: expect.stringContaining("already named pi") });
    expect(await cli(w.home, "worker", "enroll", "My Pi")).toMatchObject({ code: EXIT.usage, err: expect.stringContaining("lowercase") });
    expect(await cli(w.home, "worker", "revoke", "other")).toMatchObject({ code: EXIT.failure, err: "no worker is named other" });
    expect(await cli(`${w.machine}-2`, "worker", "join", "ws://workers.example.com/worker", "--token-file", w.tokenFile)).toMatchObject({ code: EXIT.usage, err: expect.stringContaining("wss://") });
  });

  test("without a worker endpoint the commands say what to configure", async () => {
    const w = await world({ endpoint: false });
    for (const argv of [["list"], ["enroll", "pi"], ["revoke", "pi"]]) {
      expect(await cli(w.home, "worker", ...argv)).toMatchObject({ code: EXIT.rejected, err: expect.stringContaining("set workers.url") });
    }
  });

  test("a machine that has not joined cannot run as a worker", async () => {
    const w = await world();
    expect(await cli(w.machine, "worker")).toMatchObject({ code: EXIT.config, err: expect.stringContaining("conveyor worker join") });
  });

  test("a home whose path is too long for a job's sockets is refused before the worker connects", async () => {
    const w = await world();
    const home = path.join(w.machine, "h".repeat(80));
    const { url } = await w.enroll("pi");
    expect((await cli(home, "worker", "join", url, "--token-file", w.tokenFile)).code).toBe(EXIT.ok);
    expect(await cli(home, "worker")).toMatchObject({ code: EXIT.config, err: expect.stringContaining("shorter path") });
    expect(w.store.workers().list()).toEqual([expect.objectContaining({ name: "pi", facts: null })]);
  });

  describe("worker show", () => {
    const origin = (n: string) => ({ repositoryId: `repo-${n}`, itemId: `item-${n}`, stageId: "verify", stepId: `step-${n}` });
    /** Joins the workers by name; returns their ids. */
    async function joined(w: Awaited<ReturnType<typeof world>>, ...names: string[]) {
      for (const name of names) {
        await w.enroll(name);
        await cli(path.join(w.machine, name), "worker", "join", w.url, "--token-file", w.tokenFile);
      }
      return Object.fromEntries(w.store.workers().list().map(({ name, id }) => [name, id])) as Record<string, string>;
    }
    /** Grants and ends `count` leases for the worker, newest last. */
    async function ran(w: Awaited<ReturnType<typeof world>>, id: string, count: number, prefix = "step", pause = 3) {
      for (let n = 1; n <= count; n++) {
        const label = String(n).padStart(2, "0");
        const lease = w.store.workers().grantLease(id, `${prefix}-job-${label}`, { repositoryId: "repo", itemId: "item-1", stageId: "verify", stepId: `${prefix}-${label}` })!;
        w.store.workers().endLease(id, lease.id, "released");
        await Bun.sleep(pause);
      }
    }
    const facts = { protocol: 1, version: "1.2.3", architecture: "arm64" as const, slots: 3, engine: { name: "podman", version: "5.0.0" }, harnesses: { codex: "0.9.0", "claude-code": "2.0.0" } };
    const lines = (out: string) => out.split("\n");

    test("its header is what worker list prints for that worker, and nothing of the others", async () => {
      const w = await world();
      const ids = await joined(w, "pi", "zed");
      w.store.workers().setPresence(ids.pi!, "connected", facts);
      w.store.workers().grantLease(ids.pi!, "job-now", { repositoryId: "repo-a", itemId: "item-9", stageId: "verify", stepId: "check" });
      w.store.workers().setDrained(ids.pi!, true);
      const list = lines((await cli(w.home, "worker", "list")).out);
      const piBlock = list.slice(0, 2);
      const zedLine = list.find((line) => line.startsWith("zed  "))!;
      const shown = await cli(w.home, "worker", "show", "pi");
      expect(shown.code).toBe(EXIT.ok);
      expect(lines(shown.out).slice(0, 2)).toEqual(piBlock);
      expect(piBlock[0]).toMatch(/^pi {2}connected since \S+, drained since \S+ {2}1\/3 jobs, arm64, Conveyor 1.2.3, podman 5.0.0, codex 0.9.0, claude-code 2.0.0$/);
      expect(shown.out).not.toContain("zed");
      const zed = await cli(w.home, "worker", "show", "zed");
      expect(zed.err).toBe("");
      expect(zed.code).toBe(EXIT.ok);
      expect(lines(zed.out)[0]).toBe(zedLine);
      expect(zedLine).toMatch(/^zed {2}lost since \S+ {2}never connected$/);
    });

    test("a lost worker prints in the same form and the public key is never shown", async () => {
      const w = await world();
      const ids = await joined(w, "pi");
      w.store.workers().setPresence(ids.pi!, "connected", facts);
      w.store.workers().setPresence(ids.pi!, "lost");
      const key = w.store.workers().get(ids.pi!)!.publicKey;
      const shown = await cli(w.home, "worker", "show", "pi");
      expect(lines(shown.out)[0]).toBe(lines((await cli(w.home, "worker", "list")).out)[0]!);
      expect(shown.out).toMatch(/^pi {2}lost since /);
      expect(shown.out).not.toContain(key);
      expect((await cli(w.home, "worker", "show", "pi", "--json")).out).not.toContain(key);
    });

    test("it prints the 20 latest steps, the newest first, and only the named worker's", async () => {
      const w = await world();
      const ids = await joined(w, "pi", "zed");
      await ran(w, ids.pi!, 25);
      await ran(w, ids.zed!, 1, "zed-only");
      const shown = await cli(w.home, "worker", "show", "pi");
      expect(shown.code).toBe(EXIT.ok);
      const steps = lines(shown.out).slice(1);
      expect(steps).toHaveLength(20);
      expect(steps.map((line) => /step-(\d\d)/.exec(line)![1])).toEqual(Array.from({ length: 20 }, (_, n) => String(25 - n).padStart(2, "0")));
      expect(shown.out).not.toContain("zed-only");
      expect((await cli(w.home, "worker", "show", "zed")).out).toContain("zed-only-01");
      expect((await cli(w.home, "worker", "show", "zed")).out).not.toContain("step-01");
    });

    test("each step shows its repository, item, stage, step, start, duration and how its lease ended", async () => {
      const w = await world();
      const ids = await joined(w, "pi");
      const first = w.store.workers().grantLease(ids.pi!, "job-1", { repositoryId: "repo-a", itemId: "item-9", stageId: "verify", stepId: "check" })!;
      await Bun.sleep(25);
      w.store.workers().endLease(ids.pi!, first.id, "released");
      await Bun.sleep(3);
      const second = w.store.workers().grantLease(ids.pi!, "job-2", { repositoryId: "repo-b", itemId: "item-10", stageId: "build", stepId: "compile" })!;
      await Bun.sleep(25);
      w.store.workers().endLease(ids.pi!, second.id, "lost");
      const json = JSON.parse((await cli(w.home, "worker", "show", "pi", "--json")).out) as { steps: { startedAt: string; durationMs: number }[] };
      const [newest, older] = lines((await cli(w.home, "worker", "show", "pi")).out).slice(1);
      expect(newest).toContain("repo-b item-10 build.compile");
      expect(newest).toContain(`started ${json.steps[0]!.startedAt}`);
      expect(newest).toMatch(/ \d+ ms /);
      expect(json.steps[0]!.durationMs).toBeGreaterThanOrEqual(25);
      expect(newest).toContain("lost");
      expect(newest).not.toContain("released");
      expect(older).toContain("repo-a item-9 verify.check");
      expect(older).toContain(`started ${json.steps[1]!.startedAt}`);
      expect(older).toContain("released");
      expect(older).not.toContain("lost");
    });

    test("a step still running is labelled running, with no end and no duration", async () => {
      const w = await world();
      const ids = await joined(w, "pi");
      w.store.workers().grantLease(ids.pi!, "job-1", origin("a"));
      const step = lines((await cli(w.home, "worker", "show", "pi")).out).find((line) => line.startsWith("repo-a"))!;
      expect(step).toContain("running");
      expect(step).not.toMatch(/released|lost| ms/);
      const { steps } = JSON.parse((await cli(w.home, "worker", "show", "pi", "--json")).out) as { steps: unknown[] };
      expect(steps).toEqual([expect.objectContaining({ lease: "running", endedAt: null, durationMs: null })]);
    });

    test("the duration of an ended step is from its grant to its end, not its age", async () => {
      const w = await world();
      const ids = await joined(w, "pi");
      const lease = w.store.workers().grantLease(ids.pi!, "job-1", origin("a"))!;
      await Bun.sleep(30);
      w.store.workers().endLease(ids.pi!, lease.id, "released");
      await Bun.sleep(200);
      const { steps } = JSON.parse((await cli(w.home, "worker", "show", "pi", "--json")).out) as { steps: { startedAt: string; endedAt: string; durationMs: number }[] };
      const [step] = steps;
      expect(step!.durationMs).toBeGreaterThanOrEqual(30);
      expect(step!.durationMs).toBeLessThan(200);
      expect(step!.durationMs).toBe(Date.parse(step!.endedAt) - Date.parse(step!.startedAt));
    });

    test("--limit sets the number of steps from 1 to 200, and more than it ran prints what exists", async () => {
      const w = await world();
      const ids = await joined(w, "pi");
      await ran(w, ids.pi!, 205, "s", 0);
      const count = async (...argv: string[]) => {
        const shown = await cli(w.home, "worker", "show", "pi", ...argv);
        expect(shown.code).toBe(EXIT.ok);
        expect(shown.out.match(/^pi /gm)).toHaveLength(1);
        return lines(shown.out).slice(1);
      };
      expect(await count("--limit", "5")).toHaveLength(5);
      expect(await count("--limit", "1")).toHaveLength(1);
      expect(await count("--limit=3")).toHaveLength(3);
      expect(await count("--limit", "200")).toHaveLength(200);
      const other = await world();
      const otherIds = await joined(other, "pi");
      await ran(other, otherIds.pi!, 3);
      expect(lines((await cli(other.home, "worker", "show", "pi", "--limit", "50")).out)).toHaveLength(4);
    });

    test("a limit outside 1 to 200 or not an integer is a usage error that prints nothing", async () => {
      const w = await world();
      const ids = await joined(w, "pi");
      await ran(w, ids.pi!, 3);
      for (const value of ["0", "201", "-1", "1000", "abc", "1.5", "10x", ""]) {
        for (const extra of [[], ["--json"]]) {
          const shown = await cli(w.home, "worker", "show", "pi", "--limit", value, ...extra);
          expect([shown.code, shown.out]).toEqual([EXIT.usage, ""]);
          expect(shown.err).toContain("--limit");
          expect(shown.err).toContain("1 to 200");
        }
      }
      expect(await cli(w.home, "worker", "show", "pi", "--limit")).toMatchObject({ code: EXIT.usage, out: "" });
      expect(await cli(w.home, "worker", "show")).toMatchObject({ code: EXIT.usage, out: "" });
    });

    test("--json gives the list entry of the worker plus its steps, with the same order and limit", async () => {
      const w = await world();
      const ids = await joined(w, "pi");
      w.store.workers().setPresence(ids.pi!, "connected", facts);
      await ran(w, ids.pi!, 25);
      const lost = w.store.workers().grantLease(ids.pi!, "job-lost", origin("lost"))!;
      w.store.workers().endLease(ids.pi!, lost.id, "lost");
      await Bun.sleep(3);
      w.store.workers().grantLease(ids.pi!, "job-run", origin("run"));
      const shown = JSON.parse((await cli(w.home, "worker", "show", "pi", "--json")).out) as { steps: { stepId: string; lease: string }[] };
      const { steps, ...header } = shown;
      const listed = JSON.parse((await cli(w.home, "worker", "list", "--json")).out) as Record<string, unknown>[];
      expect(header).toEqual(listed[0]!);
      expect(steps).toHaveLength(20);
      expect(steps.slice(0, 2).map(({ stepId, lease }) => [stepId, lease])).toEqual([["step-run", "running"], ["step-lost", "lost"]]);
      expect(steps[2]).toMatchObject({ stepId: "step-25", lease: "released" });
      expect(steps[19]!.stepId).toBe("step-08");
      const text = lines((await cli(w.home, "worker", "show", "pi")).out).filter((line) => line.startsWith("repo"));
      expect(text.map((line) => /\.(step-\w+)/.exec(line)?.[1])).toEqual(steps.map(({ stepId }) => stepId));
      const two = JSON.parse((await cli(w.home, "worker", "show", "pi", "--json", "--limit", "2")).out) as { steps: unknown[] };
      expect(two.steps).toHaveLength(2);
      expect((JSON.parse((await cli(w.home, "worker", "show", "pi", "--json", "--limit", "200")).out) as { steps: unknown[] }).steps).toHaveLength(27);
      expect(await cli(w.home, "worker", "show", "pi", "--json", "--limit", "201")).toMatchObject({ code: EXIT.usage, out: "" });
    });

    test("an unknown worker is a usage error that names the known workers", async () => {
      const w = await world();
      expect(await cli(w.home, "worker", "show", "pi")).toMatchObject({ code: EXIT.usage, out: "", err: expect.stringContaining("no worker has joined") });
      await joined(w, "pi", "zed");
      for (const extra of [[], ["--json"]]) {
        const shown = await cli(w.home, "worker", "show", "other", ...extra);
        expect([shown.code, shown.out]).toEqual([EXIT.usage, ""]);
        expect(shown.err).toContain("no worker is named other");
        expect(shown.err).toContain("pi");
        expect(shown.err).toContain("zed");
      }
      expect(await cli(w.home, "worker", "show", "PI")).toMatchObject({ code: EXIT.usage, err: expect.stringContaining("pi") });
      await cli(w.home, "worker", "revoke", "pi");
      const revoked = await cli(w.home, "worker", "show", "pi");
      expect(revoked.code).toBe(EXIT.usage);
      expect(revoked.err).toContain("zed");
      expect(revoked.err).not.toMatch(/known workers are .*pi/);
    });

    test("a worker that ran no step prints its header and says so; --json gives an empty list", async () => {
      const w = await world();
      const ids = await joined(w, "pi", "zed");
      w.store.workers().setPresence(ids.zed!, "connected", facts);
      for (const name of ["pi", "zed"]) {
        const shown = await cli(w.home, "worker", "show", name);
        expect(shown.err).toBe("");
        expect(shown.code).toBe(EXIT.ok);
        expect(lines(shown.out)).toHaveLength(2);
        expect(lines(shown.out)[0]).toStartWith(`${name}  `);
        expect(lines(shown.out)[1]).toBe(`${name} ran no steps.`);
        expect(shown.out).not.toMatch(/released|lost since.*running/);
      }
      expect(JSON.parse((await cli(w.home, "worker", "show", "pi", "--json")).out)).toMatchObject({ name: "pi", facts: null, steps: [] });
    });

    test("its help names the argument and the option", async () => {
      const w = await world();
      const help = await cli(w.home, "worker", "show", "--help");
      expect(help.code).toBe(EXIT.ok);
      expect(help.out).toContain("<name>");
      expect(help.out).toContain("--limit <n>");
    });
  });
});
