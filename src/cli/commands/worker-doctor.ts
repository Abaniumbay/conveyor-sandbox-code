// conveyor worker doctor: what this machine needs to run jobs for a coordinator, and how to add what is missing.

import { readFile, stat, statfs } from "node:fs/promises";
import { userInfo } from "node:os";
import path from "node:path";

import { assertServiceUser } from "../../isolation/container-launch";
import { probeCoordinator } from "../../worker/client";
import { coordinatorUrl } from "../../worker/protocol";
import { EXIT } from "../args";
import { printJson, type Command } from "../command";
import { printChecks, type DoctorCheck } from "./doctor";
import { installedHarnesses, podmanInfo, readIdentity, versionOf, type PodmanInfo } from "./worker";
import { systemd } from "./service";

const GIB = 1024 ** 3;
/** A job's images and code do not fit in less. */
const NEEDED_SPACE = 10 * GIB;
const MAX_CLOCK_DIFFERENCE_MS = 30_000;
const SUBORDINATE_IDS = 65_536;

/** What the checks read of the machine; tests replace it. */
export const machine = {
  user: (): { name: string; uid: number; gid: number } => { const { username, uid, gid } = userInfo(); return { name: username, uid, gid }; },
  /** A file of the system, or null. */
  read: (file: string): Promise<string | null> => readFile(file, "utf8").catch(() => null),
  exists: (file: string): Promise<boolean> => stat(file).then(() => true, () => false),
  freeBytes: async (folder: string): Promise<number> => { const { bavail, bsize } = await statfs(folder); return bavail * bsize; },
};

const gibibytes = (bytes: number) => `${(bytes / GIB).toFixed(1)} GiB`;

function accountCheck({ name, uid, gid }: ReturnType<typeof machine.user>): DoctorCheck {
  try {
    assertServiceUser({ uid, gid });
    return { name: "Account", status: "ok", detail: name };
  } catch {
    return { name: "Account", status: "fail", detail: "a worker cannot run as root", fix: "run it under an ordinary account" };
  }
}

async function podmanCheck(version: string | null, info: PodmanInfo | Error): Promise<DoctorCheck> {
  const check = (status: DoctorCheck["status"], detail: string, fix?: string): DoctorCheck => ({ name: "Podman", status, detail, ...(fix ? { fix } : {}) });
  if (!version) return check("fail", "not installed", "install Podman 4 or later (Debian, Ubuntu, Raspberry Pi OS: sudo apt install podman uidmap)");
  if (Number.parseInt(version, 10) < 4) return check("fail", `${version} is too old`, "install Podman 4 or later");
  if (info instanceof Error) return check("fail", `${version} does not work for this account: ${info.message}`, "run podman info and solve what it reports");
  return check("ok", version);
}

async function userNamespaceCheck({ name, uid }: ReturnType<typeof machine.user>): Promise<DoctorCheck> {
  const short: string[] = [];
  for (const file of ["/etc/subuid", "/etc/subgid"]) {
    const lines = ((await machine.read(file)) ?? "").split("\n").map((line) => line.split(":"));
    const ids = lines.filter(([owner]) => owner === name || owner === String(uid)).reduce((sum, [, , count]) => sum + (Number(count) || 0), 0);
    if (ids < SUBORDINATE_IDS) short.push(file);
  }
  return short.length === 0
    ? { name: "User namespaces", status: "ok", detail: "the account has subordinate ids" }
    : { name: "User namespaces", status: "fail", detail: `${name} has fewer than ${SUBORDINATE_IDS} subordinate ids in ${short.join(" and ")}`, fix: `sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 ${name} && podman system migrate (choose another range if another account has this one)` };
}

async function lingeringCheck(name: string): Promise<DoctorCheck> {
  return (await machine.exists(path.join("/var/lib/systemd/linger", name)))
    ? { name: "Lingering", status: "ok", detail: "the account's services run without a login" }
    : { name: "Lingering", status: "fail", detail: "containers cannot be limited, or end, when nobody is logged in", fix: `sudo loginctl enable-linger ${name}` };
}

async function limitChecks(info: PodmanInfo): Promise<DoctorCheck[]> {
  const given = info.host.cgroupControllers ?? [];
  const kernel = (await machine.read("/sys/fs/cgroup/cgroup.controllers"))?.trim().split(/\s+/) ?? null;
  const delegate = "let systemd delegate it: put [Service] and Delegate=cpu memory pids, each on a line, in /etc/systemd/system/user@.service.d/delegate.conf and restart the machine";
  return (["memory", "cpu"] as const).map((controller) => {
    const name = controller === "memory" ? "Memory limit" : "CPU limit";
    if (given.includes(controller)) return { name, status: "ok", detail: "a container can be held to it" };
    const detail = `a container cannot be held to it, so a step with resources.${controller === "memory" ? "memory" : "cpus"} never runs here`;
    if (!kernel) return { name, status: "warn", detail, fix: "start the machine with cgroup v2: add systemd.unified_cgroup_hierarchy=1 to the kernel's command line" };
    if (kernel.includes(controller)) return { name, status: "warn", detail, fix: delegate };
    return { name, status: "warn", detail, fix: `add cgroup_enable=${controller} to the kernel's command line (Raspberry Pi OS: the one line of /boot/firmware/cmdline.txt) and restart the machine` };
  });
}

async function spaceChecks(folders: readonly (readonly [string, string])[]): Promise<DoctorCheck[]> {
  return Promise.all(folders.map(async ([what, folder]): Promise<DoctorCheck> => {
    const name = `Disk space for ${what}`;
    const free = await machine.freeBytes(folder).catch(() => null);
    if (free === null) return { name, status: "warn", detail: `${folder} could not be measured` };
    const detail = `${gibibytes(free)} free at ${folder}`;
    return free >= NEEDED_SPACE ? { name, status: "ok", detail } : { name, status: "warn", detail, fix: `free at least ${gibibytes(NEEDED_SPACE)}, or move the folder to a larger disk` };
  }));
}

async function coordinatorChecks(address: string): Promise<DoctorCheck[]> {
  try {
    await probeCoordinator(address);
  } catch (error) {
    return [{ name: "Connection", status: "fail", detail: `${address}: ${error instanceof Error ? error.message : String(error)}`, fix: "check this machine's network and clock, that Conveyor runs on the coordinator, and that its reverse proxy passes WebSocket connections on" }];
  }
  const checks: DoctorCheck[] = [{ name: "Connection", status: "ok", detail: `the coordinator answers at ${address}` }];
  const asked = Date.now();
  const told = await fetch(coordinatorUrl(address).replace(/^ws/, "http"), { signal: AbortSignal.timeout(10_000) }).then(({ headers }) => Date.parse(headers.get("date") ?? ""), () => NaN);
  const difference = Math.abs(told - (asked + Date.now()) / 2);
  if (Number.isNaN(difference)) return checks;
  const name = "Clock";
  return [...checks, difference <= MAX_CLOCK_DIFFERENCE_MS
    ? { name, status: "ok", detail: "agrees with the coordinator's" }
    : { name, status: "warn", detail: `${Math.round(difference / 1000)} seconds away from the coordinator's`, fix: "sudo timedatectl set-ntp true" }];
}

export async function workerChecks(home: string): Promise<DoctorCheck[]> {
  const user = machine.user();
  const version = await versionOf("podman");
  const [info, harnesses, identity, prefix, homeExists] = await Promise.all([
    version ? podmanInfo().catch((error: unknown) => (error instanceof Error ? error : new Error(String(error)))) : new Error("not installed"),
    installedHarnesses(), readIdentity(home).catch((error: unknown) => (error instanceof Error ? error : new Error(String(error)))), systemd.prefix(), machine.exists(home),
  ]);
  const found = Object.entries(harnesses).map(([harness, number]) => `${harness} ${number}`);
  const works = info instanceof Error ? null : info;
  return [
    accountCheck(user),
    await podmanCheck(version, info),
    await userNamespaceCheck(user),
    await lingeringCheck(user.name),
    ...(works ? await limitChecks(works) : []),
    ...(await spaceChecks([["code", homeExists ? home : path.dirname(home)], ...(works?.store ? [["images", works.store.graphRoot] as const] : [])])),
    found.length > 0
      ? { name: "Harnesses", status: "ok", detail: found.join(", ") }
      : { name: "Harnesses", status: "warn", detail: "none found, so only script steps run here", fix: "install claude or codex on this account's PATH, without logging in" },
    prefix
      ? { name: "Upgrades", status: "ok", detail: "as a service, it follows the coordinator's release" }
      : { name: "Upgrades", status: "warn", detail: "this conveyor is not an installed release, so the worker cannot follow the coordinator's", fix: "install a release with install.sh" },
    ...(identity instanceof Error
      ? [{ name: "Connection", status: "fail" as const, detail: identity.message, fix: "run conveyor worker enroll <name> on the coordinator, then conveyor worker join <coordinator-url> here" }]
      : await coordinatorChecks(identity.coordinator)),
  ];
}

export const workerDoctor: Command = {
  name: "worker doctor",
  summary: "check that this machine can run jobs as a worker, with a fix for each thing that is missing",
  details: "Run it under the worker's account. It changes nothing and does not disturb a running worker.",
  async run(context) {
    const checks = await workerChecks(context.paths.home);
    const failed = checks.some(({ status }) => status === "fail");
    if (context.json) printJson(context, { ok: !failed, checks });
    else printChecks(context, checks);
    return failed ? EXIT.failure : EXIT.ok;
  },
};
