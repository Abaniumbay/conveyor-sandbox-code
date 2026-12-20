import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { EXIT, type ExitCode } from "../../src/cli/args";
import { systemd } from "../../src/cli/commands/service";
import { runCli } from "../../src/cli/main";

const original = { ...systemd };
const directories: string[] = [];
let calls: string[][] = [];

beforeEach(() => {
  calls = [];
  systemd.systemctl = async (args) => { calls.push(["systemctl", ...args]); return { code: 0, stdout: "", stderr: "" }; };
  systemd.enableLinger = async (account) => { calls.push(["enable-linger", account]); return { code: 0, stdout: "", stderr: "" }; };
  systemd.isRoot = () => true;
});

afterEach(async () => {
  Object.assign(systemd, original);
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/** A machine whose account `pi` joined a coordinator and has a release installed. */
async function machine() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-worker-service-"));
  directories.push(root);
  const accountHome = path.join(root, "users/pi");
  const home = path.join(accountHome, ".conveyor");
  await mkdir(home, { recursive: true });
  await writeFile(path.join(home, "worker.json"), "{}");
  const prefix = path.join(accountHome, ".local/share/conveyor");
  await mkdir(prefix, { recursive: true });
  const units = path.join(root, "systemd");
  await mkdir(units);
  systemd.unitDirectory = units;
  systemd.prefix = async () => prefix;
  const uid = process.getuid!();
  systemd.account = async (name) => (name === "pi" ? { name, uid, gid: uid, group: "pi", home: accountHome } : name === "root" ? { name, uid: 0, gid: 0, group: "root", home: "/root" } : null);
  return { accountHome, home, prefix, units, uid };
}

async function install(...argv: string[]) {
  const out: string[] = [];
  const code = await runCli(["worker", "install", ...argv], { out: (text) => out.push(text), err: (text) => out.push(text), environment: {}, interactive: false });
  return { code, text: out.join("\n") };
}

describe("conveyor worker install", () => {
  test("writes a unit for the account, keeps its services running without a login, and starts it", async () => {
    const m = await machine();
    expect(await install("--account", "pi", "--slots", "2", "--path", "/usr/bin:/opt/bin")).toMatchObject({ code: EXIT.ok, text: expect.stringContaining("2 jobs at once") });
    const unit = path.join(m.units, "conveyor-worker.service");
    const lines = (await readFile(unit, "utf8")).split("\n");
    for (const line of [
      "User=pi", "Group=pi", `Environment=HOME=${m.accountHome}`, "Environment=PATH=/usr/bin:/opt/bin", `Environment=XDG_RUNTIME_DIR=/run/user/${m.uid}`,
      `After=network-online.target user@${m.uid}.service`, `ExecStart=${m.prefix}/current/conveyor worker --home ${m.home} --slots 2`,
      "Restart=always", "RestartPreventExitStatus=5 3", "WantedBy=multi-user.target",
    ]) expect(lines).toContain(line);
    expect((await stat(unit)).mode & 0o777).toBe(0o644);
    expect(calls).toEqual([["enable-linger", "pi"], ["systemctl", "daemon-reload"], ["systemctl", "enable", "conveyor-worker.service"], ["systemctl", "restart", "conveyor-worker.service"]]);
  });

  /** What is wrong, the options, and what the refusal says. */
  const refused: [string, (m: Awaited<ReturnType<typeof machine>>) => unknown, string[], ExitCode, string][] = [
    ["without root", () => { systemd.isRoot = () => false; }, ["--account", "pi"], EXIT.failure, "run it with sudo"],
    ["for root itself", () => undefined, ["--account", "root"], EXIT.usage, "must not run as root"],
    ["for an unknown account", () => undefined, ["--account", "nobody-here"], EXIT.usage, "no account named nobody-here"],
    ["for a machine that has not joined", (m) => rm(path.join(m.home, "worker.json")), ["--account", "pi"], EXIT.failure, "conveyor worker join as pi"],
    ["from a checkout", () => { systemd.prefix = async () => null; }, ["--account", "pi"], EXIT.usage, "not from a checkout"],
    ["with a wrong number of slots", () => undefined, ["--account", "pi", "--slots", "0"], EXIT.usage, "--slots must be"],
    ["when the account owns neither its home nor the release", (m) => { systemd.account = async (name) => ({ name, uid: m.uid + 1, gid: m.uid + 1, group: name, home: m.accountHome }); }, ["--account", "pi"], EXIT.failure, "sudo chown -R pi:"],
    ["when lingering cannot be enabled", () => { systemd.enableLinger = async () => ({ code: 1, stdout: "", stderr: "no logind" }); }, ["--account", "pi"], EXIT.failure, "no logind"],
  ];
  for (const [when, prepare, argv, code, reason] of refused) {
    test(`is refused ${when}, and nothing is installed`, async () => {
      const m = await machine();
      await prepare(m);
      const result = await install(...argv);
      expect(result.text).toContain(reason);
      expect(result.code).toBe(code);
      expect(await readdir(m.units)).toEqual([]);
      expect(calls.filter(([command]) => command === "systemctl")).toEqual([]);
    });
  }
});
