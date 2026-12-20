import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { EXIT } from "../../src/cli/args";
import { machine } from "../../src/cli/commands/worker-doctor";
import { systemd } from "../../src/cli/commands/service";
import { runCli } from "../../src/cli/main";
import { joinCoordinator } from "../../src/worker/client";
import { fakePodman } from "../support/fake-podman";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { workerWorld } from "../support/worker-world";

const cleanups: (() => unknown)[] = [];
const original = { machine: { ...machine }, systemd: { ...systemd } };
afterEach(async () => {
  Object.assign(machine, original.machine);
  Object.assign(systemd, original.systemd);
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const GIB = 1024 ** 3;
const INFO = { host: { cgroupControllers: ["cpu", "memory", "pids"], memTotal: 4 * GIB, cpus: 4 }, store: { graphRoot: "/images" } };

/** A machine that has everything, and is joined to a coordinator that runs. */
async function world() {
  const home = await shortTemporaryDirectory("conveyor-doctor-", { socketPath: "run/control.sock" });
  const before = process.env.PATH;
  cleanups.push(() => { process.env.PATH = before; return rm(home, { recursive: true, force: true }); });
  // Nothing of the machine the test runs on, which may have a real Podman.
  process.env.PATH = path.join(home, "nothing");
  const podman = path.join(home, "podman");
  await fakePodman(podman);
  const info = (value: unknown) => writeFile(path.join(podman, "info.json"), JSON.stringify(value));
  await info(INFO);
  const claude = path.join(podman, "bin/claude");
  await writeFile(claude, "#!/bin/sh\necho '2.1.0 (Claude Code)'\n");
  await chmod(claude, 0o755);
  const files: Record<string, string> = {
    "/etc/subuid": "other:100000:65536\npi:165536:65536\n", "/etc/subgid": "1000:165536:65536\n", "/sys/fs/cgroup/cgroup.controllers": "cpuset cpu io memory pids\n",
  };
  const state = { files, user: { name: "pi", uid: 1000, gid: 1000 }, lingering: true, free: { [home]: 20 * GIB, "/images": 20 * GIB } as Record<string, number> };
  machine.user = () => state.user;
  machine.read = async (file) => state.files[file] ?? null;
  const exists = machine.exists;
  machine.exists = async (file) => (file === "/var/lib/systemd/linger/pi" ? state.lingering : exists(file));
  machine.freeBytes = async (folder) => state.free[folder]!;
  systemd.prefix = async () => "/opt/conveyor";
  const coordinator = await workerWorld(cleanups);
  const identity = await joinCoordinator(coordinator.url, coordinator.enroll());
  await mkdir(home, { recursive: true });
  await writeFile(path.join(home, "worker.json"), JSON.stringify(identity));
  const doctor = async () => {
    const out: string[] = [];
    const code = await runCli(["worker", "doctor", "--json", "--home", home], { out: (text) => out.push(text), err: (text) => out.push(text), environment: {}, interactive: false });
    return { code, checks: (JSON.parse(out.join("\n")) as { checks: { name: string; status: string; detail: string; fix?: string }[] }).checks };
  };
  /** The checks that are not ok, as "status name: detail → fix". */
  const problems = async () => {
    const { code, checks } = await doctor();
    return { code, problems: checks.filter(({ status }) => status !== "ok").map(({ name, status, detail, fix }) => `${status} ${name}: ${detail} → ${fix}`) };
  };
  return { home, podman, info, claude, state, coordinator, identity, doctor, problems };
}

describe("conveyor worker doctor", () => {
  test("a machine that has everything passes, and a connected worker is not disturbed", async () => {
    const w = await world();
    const worker = w.coordinator.start(w.identity);
    await worker.connected();
    const { code, checks } = await w.doctor();
    expect(checks.filter(({ status }) => status !== "ok")).toEqual([]);
    expect(code).toBe(EXIT.ok);
    expect(checks.map(({ name }) => name)).toEqual(["Account", "Podman", "User namespaces", "Lingering", "Memory limit", "CPU limit", "Disk space for code", "Disk space for images", "Harnesses", "Upgrades", "Connection", "Clock"]);
    expect(w.coordinator.presence(w.identity.workerId)).toBe("connected");
    expect(w.coordinator.store.events().read({ limit: 100 }).filter(({ type }) => type === "worker.presenceChanged")).toHaveLength(1);
  });

  /** What is taken away, and what doctor then says. */
  const missing: [string, (w: Awaited<ReturnType<typeof world>>) => unknown, typeof EXIT.ok | typeof EXIT.failure, RegExp[]][] = [
    ["an ordinary account", (w) => { w.state.user = { name: "pi", uid: 0, gid: 0 }; w.state.files["/etc/subgid"] = "pi:1:65536"; }, EXIT.failure, [/^fail Account: .*root.* → run it under an ordinary account$/]],
    ["Podman", (w) => rm(path.join(w.podman, "bin/podman")), EXIT.failure, [/^fail Podman: not installed → .*apt install podman uidmap/]],
    ["a working Podman", (w) => rm(path.join(w.podman, "info.json")), EXIT.failure, [/^fail Podman: 5\.0\.0 does not work .* → run podman info/s]],
    ["subordinate ids", (w) => { w.state.files["/etc/subgid"] = "pi:100000:1000\n"; }, EXIT.failure, [/^fail User namespaces: .* in \/etc\/subgid → sudo usermod --add-subuids .* pi && podman system migrate/]],
    ["lingering", (w) => { w.state.lingering = false; }, EXIT.failure, [/^fail Lingering: .* → sudo loginctl enable-linger pi$/]],
    ["the kernel's memory controller", (w) => { w.state.files["/sys/fs/cgroup/cgroup.controllers"] = "cpu pids\n"; return w.info({ ...INFO, host: { ...INFO.host, cgroupControllers: ["cpu"] } }); }, EXIT.ok, [/^warn Memory limit: .*resources\.memory.* → add cgroup_enable=memory .*cmdline\.txt/]],
    ["the delegation of the CPU controller", (w) => w.info({ ...INFO, host: { ...INFO.host, cgroupControllers: ["memory"] } }), EXIT.ok, [/^warn CPU limit: .*resources\.cpus.* → .*Delegate=cpu memory pids/]],
    ["cgroup v2", (w) => { delete w.state.files["/sys/fs/cgroup/cgroup.controllers"]; return w.info({ ...INFO, host: { ...INFO.host, cgroupControllers: null } }); }, EXIT.ok, [/^warn Memory limit: .*unified_cgroup_hierarchy/, /^warn CPU limit: .*unified_cgroup_hierarchy/]],
    ["disk space", (w) => { w.state.free["/images"] = 3 * GIB; }, EXIT.ok, [/^warn Disk space for images: 3\.0 GiB free at \/images → free at least 10\.0 GiB/]],
    ["a harness", (w) => rm(w.claude), EXIT.ok, [/^warn Harnesses: none found.* → install claude or codex/]],
    ["an installed release", () => { systemd.prefix = async () => null; }, EXIT.ok, [/^warn Upgrades: .* → install a release with install\.sh$/]],
    ["an identity", (w) => rm(path.join(w.home, "worker.json")), EXIT.failure, [/^fail Connection: this machine has not joined.* → .*conveyor worker enroll .*conveyor worker join/]],
    ["a coordinator that answers", (w) => w.coordinator.cut(), EXIT.failure, [/^fail Connection: ws:.* → check this machine's network/]],
  ];
  for (const [what, takeAway, code, expected] of missing) {
    test(`without ${what} it says so and how to add it`, async () => {
      const w = await world();
      await takeAway(w);
      const found = await w.problems();
      expect(found.problems).toHaveLength(expected.length);
      expected.forEach((pattern, index) => expect(found.problems[index]).toMatch(pattern));
      expect(found.code).toBe(code);
    });
  }

  test("a clock that is wrong is named with how far", async () => {
    const w = await world();
    const { now } = Date;
    cleanups.push(() => { Date.now = now; });
    Date.now = () => now() - 600_000;
    const { problems } = await w.problems();
    // The coordinator's date has whole seconds and may lag a little.
    expect(problems).toEqual([expect.stringMatching(/^warn Clock: (59|60)\d seconds away .* → sudo timedatectl set-ntp true$/)]);
  });
});
