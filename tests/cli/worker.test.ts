import { Database } from "bun:sqlite";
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
    const origin = (n: number) => ({ repositoryId: "app", itemId: `app:${n}`, stageId: "verify", stepId: "check" });
    const FACTS = { protocol: 1, version: "1.2.3", architecture: "x64" as const, slots: 3, engine: null, harnesses: { "claude-code": "2.0.1" } };

    async function joined(w: Awaited<ReturnType<typeof world>>, ...names: string[]) {
      for (const name of names) {
        await w.enroll(name);
        expect((await cli(path.join(w.machine, name), "worker", "join", w.url, "--token-file", w.tokenFile)).code).toBe(EXIT.ok);
      }
      return Object.fromEntries(w.store.workers().list().map((worker) => [worker.name, worker.id]));
    }
    /** Grants and ends leases of one worker with distinct, increasing starts, by writing granted_at directly. */
    function seed(w: Awaited<ReturnType<typeof world>>, id: string, count: number, outcome: "released" | "lost" = "released") {
      const database = new Database(path.join(w.home, "state/conveyor.sqlite"));
      try {
        for (let n = 1; n <= count; n++) {
          const lease = w.store.workers().grantLease(id, `job-${id}-${n}`, origin(n))!;
          w.store.workers().endLease(id, lease.id, outcome);
          database.query("UPDATE worker_leases SET granted_at = ? WHERE id = ?").run(new Date(Date.UTC(2026, 0, 1, 0, n)).toISOString(), lease.id);
        }
      } finally {
        database.close();
      }
    }
    const items = (out: string) => [...out.matchAll(/app:\d+/g)].map(([item]) => item);
    const listLine = async (w: Awaited<ReturnType<typeof world>>, name: string) => (await cli(w.home, "worker", "list")).out.split("\n").find((line) => line.startsWith(`${name} `))!;

    test("prints the header exactly as list does, drained and with harnesses, and only the named worker's steps (AC-1.1, AC-1.2, AC-1.3)", async () => {
      const w = await world();
      const ids = await joined(w, "pi", "ox");
      w.store.workers().setPresence(ids.pi!, "connected", FACTS);
      w.store.workers().setPresence(ids.ox!, "connected", { ...FACTS, slots: 1 });
      w.store.workers().grantLease(ids.pi!, "job-1", origin(1));
      w.store.workers().grantLease(ids.ox!, "job-2", origin(2));
      const shown = await cli(w.home, "worker", "show", "ox");
      expect(shown.code).toBe(EXIT.ok);
      expect(shown.out.split("\n")[0]).toBe(await listLine(w, "ox"));
      expect(shown.out).toContain("connected since");
      expect(shown.out).toContain("1/1 jobs, x64, Conveyor 1.2.3");
      expect(items(shown.out)).toEqual(["app:2"]);
      expect(shown.out).not.toContain(await listLine(w, "pi"));
      w.store.workers().setDrained(ids.pi!, true);
      const drained = await cli(w.home, "worker", "show", "pi");
      expect(drained.out.split("\n")[0]).toBe(await listLine(w, "pi"));
      expect(drained.out).toContain(", drained since ");
      expect(drained.out).toContain("claude-code 2.0.1");
    });

    test("lists the 20 newest steps by default, any limit from 1 to 200, and the same in JSON (AC-2.1, AC-2.2, AC-5.1, AC-6.1)", async () => {
      const w = await world();
      const { pi } = await joined(w, "pi");
      w.store.workers().setPresence(pi!, "connected", FACTS);
      seed(w, pi!, 25);
      const text = await cli(w.home, "worker", "show", "pi");
      expect(items(text.out)).toEqual(Array.from({ length: 20 }, (_, n) => `app:${25 - n}`));
      const json = await cli(w.home, "worker", "show", "pi", "--json");
      const document = JSON.parse(json.out) as { worker: Record<string, unknown>; steps: { origin: { itemId: string }; startedAt: string; finishedAt: string; outcome: string }[] };
      expect(document.steps.map((step) => step.origin.itemId)).toEqual(items(text.out));
      expect(document.steps[0]).toMatchObject({ outcome: "released", origin: { repositoryId: "app", stageId: "verify", stepId: "check" } });
      expect(document.worker).toMatchObject({ name: "pi", presence: "connected", facts: { architecture: "x64", slots: 3, version: "1.2.3", harnesses: { "claude-code": "2.0.1" } } });
      expect(json.out).not.toContain("publicKey");
      expect(json.out).not.toContain("revokedAt");
      const starts = document.steps.map((step) => step.startedAt);
      expect([...starts].sort().reverse()).toEqual(starts);
      expect(items((await cli(w.home, "worker", "show", "pi", "--limit", "1")).out)).toEqual(["app:25"]);
      expect(items((await cli(w.home, "worker", "show", "pi", "--limit", "5")).out)).toEqual(["app:25", "app:24", "app:23", "app:22", "app:21"]);
      expect(items((await cli(w.home, "worker", "show", "pi", "--limit", "200")).out)).toHaveLength(25);
      expect(JSON.parse((await cli(w.home, "worker", "show", "pi", "--limit", "3", "--json")).out).steps).toHaveLength(3);
    });

    test("20 leases show all 20 and 21 drop only the oldest (AC-2.2)", async () => {
      for (const [count, expected] of [[20, 20], [21, 20]] as const) {
        const w = await world();
        const { pi } = await joined(w, "pi");
        seed(w, pi!, count);
        const steps = (JSON.parse((await cli(w.home, "worker", "show", "pi", "--json")).out) as { steps: { origin: { itemId: string } }[] }).steps;
        expect(steps).toHaveLength(expected);
        expect(steps.some((step) => step.origin.itemId === "app:1")).toBe(count === 20);
        for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
      }
    });

    test("orders by start, not by end, and leaves out other workers' leases (AC-2.3)", async () => {
      const w = await world();
      const ids = await joined(w, "pi", "ox");
      const grant = (worker: string, n: number) => w.store.workers().grantLease(worker, `job-${n}`, origin(n))!;
      const [a, b, c] = [grant(ids.pi!, 1), grant(ids.pi!, 2), grant(ids.ox!, 3)] as const;
      w.store.workers().endLease(ids.pi!, b.id, "released");
      const database = new Database(path.join(w.home, "state/conveyor.sqlite"));
      for (const [lease, minute] of [[a, 1], [b, 2], [c, 3]] as const) database.query("UPDATE worker_leases SET granted_at = ? WHERE id = ?").run(new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), lease.id);
      database.close();
      const { steps } = JSON.parse((await cli(w.home, "worker", "show", "pi", "--json")).out) as { steps: { origin: { itemId: string } }[] };
      expect(steps.map((step) => step.origin.itemId)).toEqual(["app:2", "app:1"]);
    });

    test("shows repository, item, stage, step, start and duration of a finished step, and running for one that is not (AC-3.1, AC-3.2, AC-4.1)", async () => {
      const w = await world();
      const { pi } = await joined(w, "pi");
      const workers = w.store.workers();
      const finished = workers.grantLease(pi!, "job-1", origin(7))!;
      workers.endLease(pi!, finished.id, "released");
      const lost = workers.grantLease(pi!, "job-2", origin(8))!;
      workers.endLease(pi!, lost.id, "lost");
      workers.grantLease(pi!, "job-3", origin(9));
      const database = new Database(path.join(w.home, "state/conveyor.sqlite"));
      database.query("UPDATE worker_leases SET granted_at = '2026-01-01T10:00:00.000Z', ended_at = '2026-01-01T10:02:05.000Z' WHERE id = ?").run(finished.id);
      database.query("UPDATE worker_leases SET granted_at = '2026-01-01T11:00:00.000Z' WHERE id = ?").run(lost.id);
      database.query("UPDATE worker_leases SET granted_at = '2026-01-01T12:00:00.000Z' WHERE ended_at IS NULL").run();
      database.close();
      const lines = (await cli(w.home, "worker", "show", "pi")).out.split("\n").slice(1);
      expect(lines[2]).toBe("  app  app:7  verify.check  2026-01-01T10:00:00.000Z  2m05s  released");
      expect(lines[1]).toMatch(/app:8 .* lost$/);
      expect(lines[0]).toBe("  app  app:9  verify.check  2026-01-01T12:00:00.000Z  running  running");
      const { steps } = JSON.parse((await cli(w.home, "worker", "show", "pi", "--json")).out) as { steps: { outcome: string; finishedAt: string | null }[] };
      expect(steps.map((step) => step.outcome)).toEqual(["running", "lost", "released"]);
      expect(steps[0]!.finishedAt).toBeNull();
    });

    test("a forgotten or origin-less lease does not break the output (AC-3.3)", async () => {
      const w = await world();
      const { pi } = await joined(w, "pi");
      w.store.workers().grantLease(pi!, "job-1", origin(7));
      w.store.workers().forgetItem("app:7");
      w.store.workers().grantLease(pi!, "job-2");
      const shown = await cli(w.home, "worker", "show", "pi");
      expect(shown.code).toBe(EXIT.ok);
      expect(shown.out).not.toContain("undefined");
      expect(shown.out).not.toContain("null");
      expect(shown.out.match(/\(forgotten item\)/g)).toHaveLength(2);
    });

    test("a lease lost with its worker's connection is shown as lost (AC-4.2)", async () => {
      const w = await world();
      await w.enroll("pi");
      await cli(w.machine, "worker", "join", w.url, "--token-file", w.tokenFile);
      const running = cli(w.machine, "worker");
      while (w.store.workers().list()[0]?.presence !== "connected") await Bun.sleep(5);
      const { id } = w.store.workers().list()[0]!;
      const lease = w.workers!.grant(id, "job-1", origin(1))!;
      w.store.workers().endLease(id, lease.id, "lost");
      expect((await cli(w.home, "worker", "show", "pi")).out).toMatch(/app:1 .* lost$/);
      await cli(w.home, "worker", "revoke", "pi");
      await running;
    });

    test("--limit outside 1 to 200 or not an integer is a usage error naming the range (AC-5.2, AC-5.3)", async () => {
      const w = await world();
      await joined(w, "pi");
      for (const limit of ["0", "201", "-1", "2.5", "abc", "", "1e2"]) {
        expect(await cli(w.home, "worker", "show", "pi", "--limit", limit), `--limit ${JSON.stringify(limit)}`).toMatchObject({ code: EXIT.usage, out: "", err: expect.stringContaining("1 to 200") });
      }
      expect(await cli(w.home, "worker", "show", "ghost", "--limit", "0")).toMatchObject({ code: EXIT.usage, err: expect.stringContaining("1 to 200") });
    });

    test("a worker that never connected, or ran no steps, is shown with the header and says so; one with steps does not (AC-6.2, AC-8.1, AC-8.2, AC-8.3)", async () => {
      const w = await world();
      const { pi } = await joined(w, "pi");
      const never = await cli(w.home, "worker", "show", "pi");
      expect(never.code).toBe(EXIT.ok);
      expect(never.out.split("\n")).toEqual([await listLine(w, "pi"), "It ran no steps."]);
      expect(never.out).toContain("never connected");
      expect(JSON.parse((await cli(w.home, "worker", "show", "pi", "--json")).out)).toMatchObject({ worker: { name: "pi", facts: null }, steps: [] });
      w.store.workers().setPresence(pi!, "connected", FACTS);
      expect((await cli(w.home, "worker", "show", "pi")).out).toContain("It ran no steps.");
      w.store.workers().grantLease(pi!, "job-1", origin(1));
      const busy = await cli(w.home, "worker", "show", "pi");
      expect(busy.out).toContain("app:1");
      expect(busy.out).not.toContain("It ran no steps.");
    });

    test("an unknown name is a usage error naming the known workers; revoked ones are not known; none joined says so (AC-7.1, AC-7.2, AC-7.3, AC-7.4, AC-7.5)", async () => {
      const w = await world();
      expect(await cli(w.home, "worker", "show", "pi")).toMatchObject({ code: EXIT.usage, out: "", err: expect.stringContaining("No worker has joined") });
      await joined(w, "pi", "ox");
      const unknown = await cli(w.home, "worker", "show", "ghost");
      expect(unknown).toMatchObject({ code: EXIT.usage, out: "" });
      for (const name of ["ghost", "ox", "pi"]) expect(unknown.err).toContain(name);
      expect((await cli(w.home, "worker", "revoke", "pi")).code).toBe(EXIT.ok);
      const revoked = await cli(w.home, "worker", "show", "pi");
      expect(revoked.code).toBe(EXIT.usage);
      expect(revoked.err).toContain("known workers: ox");
      expect(await cli(w.home, "worker", "drain", "other")).toMatchObject({ code: EXIT.failure, err: expect.stringContaining("no worker is named other") });
      const bare = await world({ endpoint: false });
      expect(await cli(bare.home, "worker", "show", "pi")).toMatchObject({ code: EXIT.rejected, err: expect.stringContaining("no worker endpoint is configured") });
    });
  });
});
