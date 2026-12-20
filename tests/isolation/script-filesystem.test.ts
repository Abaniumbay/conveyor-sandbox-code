import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir } from "node:os";
import path from "node:path";

import { startEgressProxy, type EgressProxy } from "../../src/isolation/egress-proxy";
import { agentFilesystemPlan, sandboxCommand } from "../../src/isolation/sandbox";
import { sourceCheckoutRuntime } from "../../src/self";
import { scriptFilesystemCommand, scriptFilesystemPlan, type ScriptFilesystemOptions } from "../../src/isolation/script-filesystem";
import { bwrapUnavailableReason } from "../support/bwrap";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const unavailable = bwrapUnavailableReason();
const describeSandbox = unavailable ? describe.skip : describe;
if (unavailable) console.warn(`SKIPPED script filesystem tests: \`bwrap --unshare-net\` is unavailable (${unavailable})`);
setDefaultTimeout(30_000);

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await shortTemporaryDirectory("conveyor-sfs-", { socketPath: "artifacts/d.sock", visibleInSandbox: true });
  roots.push(root);
  const f = {
    root,
    workspace: path.join(root, "workspace"),
    repo: path.join(root, "repo"),
    artifacts: path.join(root, "artifacts"),
    home: path.join(root, "artifacts", "home"),
    scratch: path.join(root, "artifacts", "scratch"),
    config: path.join(root, "config"),
    serviceHome: path.join(root, "service-home"),
    extraRoot: path.join(root, "extra-root"),
    toolchain: path.join(root, "toolchain"),
    interp: path.join(root, "interp"),
    script: path.join(root, "config", "scripts", "job.sh"),
  };
  for (const directory of [
    f.workspace, f.repo, f.home, f.scratch, f.extraRoot, f.interp,
    path.join(f.config, "scripts"), path.join(f.config, "assets"), path.join(f.config, "env"),
    path.join(f.toolchain, "bin"), path.join(f.toolchain, "lib"),
    path.join(f.serviceHome, "data", "nested"), path.join(f.serviceHome, "secrets"), path.join(f.serviceHome, "logs"),
  ]) await mkdir(directory, { recursive: true });
  const files: Record<string, string> = {
    [path.join(f.workspace, "marker.txt")]: "ws",
    [path.join(f.repo, "marker.txt")]: "repo",
    [path.join(f.repo, "repo-marker.txt")]: "repo-only",
    [path.join(f.repo, "ordinary.txt")]: "ordinary",
    [path.join(f.repo, "conveyor.local.secret")]: "TOP-SECRET-TEXT",
    [path.join(f.config, "conveyor.yaml")]: "secret-config",
    [path.join(f.config, "scripts", "job.sh")]: "echo job-ran\n",
    [path.join(f.config, "scripts", "secret-helper.sh")]: "echo helper\n",
    [path.join(f.config, "assets", "data.json")]: '{"a":1}',
    [path.join(f.config, "assets", "other.json")]: '{"b":2}',
    [path.join(f.config, "env", "token.txt")]: "token",
    [path.join(f.toolchain, "bin", "tool.sh")]: "echo tool-ran\n",
    [path.join(f.toolchain, "lib", "data.txt")]: "d",
    [path.join(f.serviceHome, "data", "conveyor.db")]: "db",
    [path.join(f.serviceHome, "secrets", "token")]: "service-token",
    [path.join(f.serviceHome, "logs", "service.log")]: "log",
  };
  for (const [file, content] of Object.entries(files)) await writeFile(file, content);
  return f;
}

type Files = Awaited<ReturnType<typeof fixture>>;

const protectedFor = (f: Files) => [
  path.join(f.serviceHome, "data"), path.join(f.serviceHome, "secrets"), path.join(f.serviceHome, "logs"), path.join(f.config, "conveyor.yaml"),
];

type Overrides = Partial<ScriptFilesystemOptions> & { withoutWorkspace?: true };

function options(f: Files, overrides: Overrides = {}): ScriptFilesystemOptions {
  const { withoutWorkspace, ...rest } = overrides;
  const settings: ScriptFilesystemOptions = {
    interpreter: ["/bin/sh"],
    script: f.script,
    env: { PATH: process.env.PATH ?? "", HOME: f.home, TMPDIR: f.scratch },
    workspace: f.workspace,
    artifacts: f.artifacts,
    home: f.home,
    scratch: f.scratch,
    protectedLocations: protectedFor(f),
    configurationFolders: [f.config],
    ...rest,
  };
  if (withoutWorkspace) delete settings.workspace;
  return settings;
}

type Mode = "filesystem" | "egress";

/** Writes `body` as the script and runs it in a real sandbox, directly or through the egress wrapper. */
async function run(f: Files, body: string, overrides: Overrides = {}, mode: Mode = "filesystem") {
  const settings = options(f, overrides);
  if (settings.script === f.script) await writeFile(f.script, body);
  else if (!existsSync(settings.script)) await writeFile(settings.script, body);
  // The data proxy's socket lives in the mounted artifacts directory, so the in-namespace bridge can reach it.
  let proxy: EgressProxy | undefined;
  try {
    let launch;
    if (mode === "filesystem") launch = scriptFilesystemCommand(settings);
    else {
      const plan = scriptFilesystemPlan(settings);
      proxy = await startEgressProxy({
        socketPath: path.join(f.artifacts, "d.sock"),
        allowedHosts: ["registry.example.com"],
        resolve: async () => [],
        dial: () => net.connect(1, "127.0.0.1"),
      });
      launch = sandboxCommand({ argv: plan.argv, env: { PATH: process.env.PATH ?? "" }, dataProxySocket: proxy.socketPath, filesystem: plan });
    }
    const child = Bun.spawn(launch.argv, { env: launch.env, cwd: f.root, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { out, err, code };
  } finally {
    await proxy?.close();
  }
}

/** Whether the mounts hold this exact `<operation> <source> <target>` triple. */
const hasMount = (mounts: readonly string[], operation: string, source: string, target = source) =>
  mounts.some((mount, index) => mount === operation && mounts[index + 1] === source && mounts[index + 2] === target);

const tree = (directory: string) => readdirSync(directory, { recursive: true }).map(String).sort();

function git(cwd: string, ...args: string[]): string {
  const child = Bun.spawnSync(["git", "-c", "user.name=C", "-c", "user.email=c@example.com", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (child.exitCode !== 0) throw new Error(child.stderr.toString());
  return child.stdout.toString().trim();
}

/** A source repository with two linked worktrees: `workspace` (the script's) and `other`. */
async function repositories() {
  const f = await fixture();
  const source = path.join(f.root, "source");
  const other = path.join(f.root, "other");
  await mkdir(source);
  git(source, "init", "--quiet", "-b", "main");
  await writeFile(path.join(source, "file"), "base\n");
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "base");
  await rm(f.workspace, { recursive: true });
  git(source, "worktree", "add", "--quiet", "-b", "feature", f.workspace, "main");
  git(source, "worktree", "add", "--quiet", "-b", "other", other, "main");
  git(source, "pack-refs", "--all");
  const common = path.join(realpathSync(source), ".git");
  await mkdir(path.join(common, "hooks"), { recursive: true });
  await writeFile(path.join(common, "hooks", "pre-commit"), "hook-secret");
  await writeFile(path.join(common, "info", "private-note"), "note-secret");
  await writeFile(path.join(common, "worktrees", "other", "marker-private"), "private");
  return { f, source, other, common, head: git(source, "rev-parse", "main") };
}

const real = (value: string) => realpathSync(value);
const lines = (out: string, count: number) => out.split("\n").slice(0, count);
const resolverFiles = ["/etc/resolv.conf", "/etc/hosts", "/etc/nsswitch.conf"];
const trustStore = "/etc/ssl/certs";

// The synthetic proxy probe: a script run by Bun asks the in-namespace bridge's data port for a refused host.
const PROXY_PROBE = `
const net = require("node:net");
const socket = net.connect(3128, "127.0.0.1");
let raw = "";
const done = (text) => { console.log(text); process.exit(0); };
setTimeout(() => done("timeout"), 5000);
socket.on("data", (chunk) => { raw += chunk; if (raw.includes("\\r\\n")) done(raw.split("\\r\\n")[0]); });
socket.on("error", (error) => done("error " + error.code));
socket.write("CONNECT blocked.example.org:443 HTTP/1.1\\r\\nHost: blocked.example.org:443\\r\\n\\r\\n");
`;

describeSandbox("script filesystem: working folder", () => {
  test("AC-1.1 the active workspace is the working directory", async () => {
    const f = await fixture();
    const result = await run(f, "pwd -P; cat marker.txt");
    expect(result.code).toBe(0);
    expect(lines(result.out, 2)).toEqual([real(f.workspace), "ws"]);
    // The workspace is writable only when the caller grants it.
    const denied = await run(f, "echo x > written.txt 2>/dev/null && echo written || echo denied");
    expect(denied.out).toBe("denied\n");
    expect(existsSync(path.join(f.workspace, "written.txt"))).toBe(false);
    const granted = await run(f, "echo x > written.txt && echo written", { writable: [f.workspace] });
    expect(granted.out).toBe("written\n");
    expect(await readFile(path.join(f.workspace, "written.txt"), "utf8")).toBe("x\n");
  });

  test("AC-1.2 the workspace wins over a supplied repository folder", async () => {
    const f = await fixture();
    const result = await run(f, `pwd -P; test -e ${f.repo}/repo-marker.txt && echo repo-visible || echo repo-hidden`, { repository: f.repo });
    expect(lines(result.out, 2)).toEqual([real(f.workspace), "repo-hidden"]);
  });

  test("AC-1.3 the egress launch has the same working directory and reaches the real data proxy", async () => {
    const f = await fixture();
    const result = await run(f, "pwd -P; cat marker.txt", {}, "egress");
    expect(result.code).toBe(0);
    expect(lines(result.out, 2)).toEqual([real(f.workspace), "ws"]);
    const probe = path.join(f.config, "scripts", "probe.js");
    const proxied = await run(f, PROXY_PROBE, { interpreter: [process.execPath], script: probe }, "egress");
    expect(proxied.out.trim()).toStartWith("HTTP/1.1 403");
  });

  test("AC-2.1 the repository folder is the working directory without a workspace", async () => {
    const f = await fixture();
    const result = await run(f, "pwd -P; cat marker.txt", { withoutWorkspace: true, repository: f.repo });
    expect(result.code).toBe(0);
    expect(lines(result.out, 2)).toEqual([real(f.repo), "repo"]);
  });

  test("AC-2.2 a symlinked repository folder is mounted by its canonical path", async () => {
    const f = await fixture();
    const link = path.join(f.root, "repo-link");
    await symlink(f.repo, link);
    const result = await run(f, "pwd -P; cat marker.txt", { withoutWorkspace: true, repository: link });
    expect(result.code).toBe(0);
    expect(lines(result.out, 2)).toEqual([real(f.repo), "repo"]);
  });
});

describe("script filesystem: setup failures", () => {
  test("AC-2.3 a missing working folder fails before bwrap starts", async () => {
    const f = await fixture();
    expect(() => scriptFilesystemPlan(options(f, { withoutWorkspace: true }))).toThrow("requires a workspace or repository folder");
    const missing = path.join(f.root, "no-such-repo");
    expect(() => scriptFilesystemCommand(options(f, { withoutWorkspace: true, repository: missing }))).toThrow(`script working folder does not exist: ${missing}`);
  });

  test("AC-8.3 a missing, file or run-overlapping toolchain directory fails setup", async () => {
    const f = await fixture();
    const missing = path.join(f.root, "no-toolchain");
    const asFile = path.join(f.toolchain, "bin", "tool.sh");
    for (const declared of [missing, asFile, f.root]) {
      expect(() => scriptFilesystemPlan(options(f, { toolchain: [declared], protectedLocations: [], configurationFolders: [] }))).toThrow(declared);
    }
  });

  test("AC-9.2 an interpreter named on PATH is resolved to an executable file and a missing one fails", async () => {
    const f = await fixture();
    const plan = scriptFilesystemPlan(options(f, { interpreter: ["sh"] }));
    expect(path.isAbsolute(plan.argv[0]!)).toBe(true);
    expect(plan.argv[0]).toBe(realpathSync(Bun.which("sh")!));
    expect(plan.argv.at(-1)).toBe(real(f.script));
    expect(() => scriptFilesystemPlan(options(f, { interpreter: ["definitely-not-installed-xyz"] }))).toThrow("cannot confine a command that is not installed");
  });

  test("AC-9.2 a PATH entry that is a directory or not executable never shadows or replaces the executable", async () => {
    const f = await fixture();
    const unusable = path.join(f.root, "unusable");
    await mkdir(path.join(unusable, "sh"), { recursive: true });
    await mkdir(path.join(unusable, "plain"), { recursive: true });
    await writeFile(path.join(unusable, "plain", "sh"), "not executable");
    const searched = [unusable, path.join(unusable, "plain"), process.env.PATH ?? ""].join(path.delimiter);
    const launch = scriptFilesystemCommand(options(f, { interpreter: ["sh", "-e"], env: { PATH: searched } }));
    expect(launch.argv.slice(launch.argv.indexOf("--") + 1)).toEqual([realpathSync(Bun.which("sh")!), "-e", real(f.script)]);
    expect(() => scriptFilesystemPlan(options(f, { interpreter: ["sh"], env: { PATH: [unusable, path.join(unusable, "plain")].join(path.delimiter) } }))).toThrow("cannot confine a command that is not installed");
    expect(() => scriptFilesystemPlan(options(f, { interpreter: [path.join(unusable, "plain", "sh")] }))).toThrow("cannot confine a command that is not installed");
  });

  test("AC-9.2 bubblewrap comes from the service's PATH and the script environment only applies inside the namespace", async () => {
    const f = await fixture();
    const fake = path.join(f.root, "fake-bin");
    await mkdir(fake);
    await writeFile(path.join(fake, "bwrap"), "#!/bin/sh\n");
    await chmod(path.join(fake, "bwrap"), 0o755);
    const settings = options(f, { env: { PATH: `${fake}${path.delimiter}${process.env.PATH ?? ""}`, HOME: f.home, TMPDIR: f.scratch, LD_PRELOAD: "/nonexistent/example.so" } });
    const launch = scriptFilesystemCommand(settings);
    expect(launch.argv[0]).toBe(realpathSync(Bun.which("bwrap")!));
    expect(launch.argv[0]).not.toContain("fake-bin");
    expect(launch.env).toEqual({});
    expect(hasMount(launch.argv, "--setenv", "LD_PRELOAD", "/nonexistent/example.so")).toBe(true);
  });

  test("AC-10.1 the script and declared files must be absolute paths resolved by the caller", async () => {
    const f = await fixture();
    const relativeScript = path.relative(process.cwd(), f.script);
    expect(() => scriptFilesystemPlan(options(f, { script: relativeScript }))).toThrow("must be an absolute path");
    const relativeData = path.relative(process.cwd(), path.join(f.config, "assets", "data.json"));
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [relativeData] }))).toThrow("must be an absolute path");
  });

  test("AC-10.2 a symlinked script is bound by its canonical source", async () => {
    const f = await fixture();
    const link = path.join(f.config, "scripts", "link.sh");
    await symlink(f.script, link);
    const plan = scriptFilesystemPlan(options(f, { script: link }));
    expect(hasMount(plan.mounts, "--ro-bind", real(f.script))).toBe(true);
    expect(plan.mounts).not.toContain(link);
    expect(plan.argv.at(-1)).toBe(real(f.script));
  });

  test("AC-11.3 a missing declared file fails setup naming it", async () => {
    const f = await fixture();
    const missing = path.join(f.config, "assets", "absent.json");
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [missing] }))).toThrow(missing);
  });

  test("AC-11.4 a declared directory is rejected as not a regular file", async () => {
    const f = await fixture();
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [path.join(f.config, "assets")] }))).toThrow("is not a regular file");
  });

  test("AC-12.2 one policy keeps the configuration folder and its subfolders out of every directory mount", async () => {
    const f = await fixture();
    const assets = path.join(f.config, "assets");
    for (const folder of [f.config, assets]) {
      expect(() => scriptFilesystemPlan(options(f, { withoutWorkspace: true, repository: folder }))).toThrow(`configuration folder ${real(f.config)}`);
      expect(() => scriptFilesystemPlan(options(f, { workspace: folder }))).toThrow(`configuration folder ${real(f.config)}`);
    }
    for (const key of ["writable", "readable", "toolchain"] as const) {
      expect(() => scriptFilesystemPlan(options(f, { [key]: [f.config] }))).toThrow(path.join(f.config, "conveyor.yaml"));
      expect(() => scriptFilesystemPlan(options(f, { [key]: [assets] }))).toThrow(`configuration folder ${real(f.config)}`);
    }
  });

  test("Conveyor's own executable inside a protected location is mounted alone, read-only", async () => {
    const f = await fixture();
    // A standard install keeps the executable under ~/.local/share, which is protected.
    const executable = real(process.execPath);
    const folder = path.dirname(executable);
    const protectedLocations = [...protectedFor(f), folder];
    const plan = scriptFilesystemPlan(options(f, { protectedLocations }));
    expect(hasMount(plan.mounts, "--ro-bind", executable)).toBe(true);
    expect(hasMount(plan.mounts, "--bind", executable)).toBe(false);
    expect(hasMount(plan.mounts, "--ro-bind", folder)).toBe(false);
    for (const key of ["writable", "readable", "toolchain"] as const) {
      expect(() => scriptFilesystemPlan(options(f, { protectedLocations, [key]: [folder] }))).toThrow(`protected service location ${folder}`);
    }
  });

  test("AC-13.1 a writable root that equals, contains or lies inside a protected location is refused", async () => {
    const f = await fixture();
    for (const [writable, clash] of [
      [f.serviceHome, path.join(f.serviceHome, "data")],
      [path.join(f.serviceHome, "data"), path.join(f.serviceHome, "data")],
      [path.join(f.serviceHome, "data", "nested"), path.join(f.serviceHome, "data")],
      [f.root, path.join(f.serviceHome, "data")],
      [path.join(f.serviceHome, "data", "conveyor.db"), path.join(f.serviceHome, "data")],
    ] as const) {
      expect(() => scriptFilesystemPlan(options(f, { writable: [writable] }))).toThrow(`protected service location ${clash}`);
    }
  });

  test("AC-13.1 a grant never replaces the sandbox's own root, /tmp, /usr, /dev or /proc", async () => {
    const f = await fixture();
    for (const key of ["writable", "readable", "toolchain"] as const) {
      for (const fixed of ["/", "/tmp", "/usr", "/dev", "/proc"]) {
        expect(() => scriptFilesystemPlan(options(f, { [key]: [fixed] }))).toThrow("fixed mount");
      }
    }
    // A write below /usr could never be honoured: the plan leaves /usr read-only.
    expect(() => scriptFilesystemPlan(options(f, { writable: ["/usr/share"] }))).toThrow("fixed mount");
    expect(() => scriptFilesystemPlan(options(f, { withoutWorkspace: true, repository: "/tmp" }))).toThrow("fixed mount");
    const inside = await mkdtemp(path.join("/tmp", "conveyor-sfs-inside-"));
    try {
      const plan = scriptFilesystemPlan(options(f, { writable: [inside] }));
      expect(hasMount(plan.mounts, "--bind", real(inside))).toBe(true);
      expect(plan.mounts.slice(0, 2)).toEqual(["--tmpfs", "/"]);
      expect(plan.mounts.at(-1)).not.toBe("--bind");
    } finally {
      await rm(inside, { recursive: true, force: true });
    }
  });

  test("AC-13.2 toolchain directories and declared files in protected locations are refused", async () => {
    const f = await fixture();
    expect(() => scriptFilesystemPlan(options(f, { toolchain: [path.join(f.serviceHome, "data")] }))).toThrow("protected service location");
    expect(() => scriptFilesystemPlan(options(f, { toolchain: [path.join(f.serviceHome, "data", "nested")] }))).toThrow(`protected service location ${path.join(f.serviceHome, "data")}`);
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [path.join(f.serviceHome, "secrets", "token")] }))).toThrow(path.join(f.serviceHome, "secrets"));
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [path.join(f.config, "conveyor.yaml")] }))).toThrow(path.join(f.config, "conveyor.yaml"));
  });

  test("AC-13.2 implicit mount sources are checked too: runtimes, the interpreter and its shebang", async () => {
    const f = await fixture();
    const token = path.join(f.serviceHome, "secrets", "token");
    expect(() => scriptFilesystemPlan(options(f, { runtime: [token] }))).toThrow(`protected service location ${path.join(f.serviceHome, "secrets")}`);
    const hosted = path.join(f.serviceHome, "data", "runner");
    await writeFile(hosted, "#!/bin/sh\n");
    await chmod(hosted, 0o755);
    expect(() => scriptFilesystemPlan(options(f, { interpreter: [hosted] }))).toThrow("protected service location");
    const shebang = path.join(f.interp, "shebang");
    await writeFile(shebang, `#!${hosted}\n`);
    await chmod(shebang, 0o755);
    expect(() => scriptFilesystemPlan(options(f, { interpreter: [shebang] }))).toThrow(`protected service location ${path.join(f.serviceHome, "data")}`);
  });

  test("AC-13.2 trusted run material and the explicit writable working folder are exempt, narrowly", async () => {
    const f = await fixture();
    // Run directories may sit inside a protected service folder; the working folder may hold masked files.
    const plan = scriptFilesystemPlan(options(f, { protectedLocations: [f.artifacts, path.join(f.repo, "conveyor.local.secret")], withoutWorkspace: true, repository: f.repo, writable: [f.repo] }));
    expect(hasMount(plan.mounts, "--bind", real(f.repo))).toBe(true);
    expect(hasMount(plan.mounts, "--ro-bind", "/dev/null", path.join(real(f.repo), "conveyor.local.secret"))).toBe(true);
    // Another directory that merely contains a protected file is still refused.
    await writeFile(path.join(f.extraRoot, "x"), "x");
    expect(() => scriptFilesystemPlan(options(f, { protectedLocations: [path.join(f.extraRoot, "x")], writable: [f.extraRoot] }))).toThrow("protected service location");
  });

  test("AC-13.3 a symlink to a protected location does not bypass it", async () => {
    const f = await fixture();
    const innocent = path.join(f.config, "assets", "innocent.txt");
    const innocentDirectory = path.join(f.root, "innocent-dir");
    await symlink(path.join(f.serviceHome, "secrets", "token"), innocent);
    await symlink(path.join(f.serviceHome, "data"), innocentDirectory);
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [innocent] }))).toThrow(`resolves to ${real(path.join(f.serviceHome, "secrets", "token"))}`);
    expect(() => scriptFilesystemPlan(options(f, { writable: [innocentDirectory] }))).toThrow(`protected service location ${real(path.join(f.serviceHome, "data"))}`);
    expect(() => scriptFilesystemPlan(options(f, { readableFiles: [path.join(f.config, "assets", "data.json")] }))).not.toThrow();
  });

  test("AC-13.4 a refused setup starts nothing", async () => {
    const f = await fixture();
    const sentinel = path.join(f.scratch, "ran");
    await writeFile(f.script, `echo ran > ${sentinel}\n`);
    const spawn = spyOn(Bun, "spawn");
    const spawnSync = spyOn(Bun, "spawnSync");
    try {
      expect(() => scriptFilesystemCommand(options(f, { writable: [f.serviceHome] }))).toThrow("protected service location");
      expect(() => scriptFilesystemPlan(options(f, { writable: [f.serviceHome] }))).toThrow("protected service location");
      expect(spawn).not.toHaveBeenCalled();
      expect(spawnSync).not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
      spawnSync.mockRestore();
    }
    expect(existsSync(sentinel)).toBe(false);
  });

  test("AC-13.5 a declared asset beside a protected document is not refused", async () => {
    const f = await fixture();
    const settings = options(f, { readableFiles: [path.join(f.config, "assets", "data.json")], protectedLocations: [path.join(f.config, "conveyor.yaml"), f.serviceHome] });
    const plan = scriptFilesystemPlan(settings);
    expect(hasMount(plan.mounts, "--ro-bind", path.join(real(f.config), "assets", "data.json"))).toBe(true);
    expect(hasMount(plan.mounts, "--ro-bind", real(f.script))).toBe(true);
  });

  test("AC-7.2 a read-only directory grant may not cover a writable one", async () => {
    const f = await fixture();
    const pinned = path.join(f.extraRoot, "pinned.txt");
    await writeFile(pinned, "pinned");
    expect(() => scriptFilesystemPlan(options(f, { writable: [f.extraRoot], readable: [f.extraRoot] }))).toThrow("would cover the writable path");
    expect(() => scriptFilesystemPlan(options(f, { writable: [f.extraRoot], readable: [f.root], protectedLocations: [], configurationFolders: [] }))).toThrow("would cover the writable path");
    expect(() => scriptFilesystemPlan(options(f, { readable: [f.artifacts] }))).toThrow("would cover the writable path");
    const plan = scriptFilesystemPlan(options(f, { writable: [f.extraRoot], readable: [pinned] }));
    expect(plan.mounts.lastIndexOf(pinned)).toBeGreaterThan(plan.mounts.indexOf(f.extraRoot));
    expect(hasMount(plan.mounts, "--ro-bind", pinned)).toBe(true);
  });

  test("AC-5.1 HOME and TMPDIR are always the private directories the plan mounts", async () => {
    const f = await fixture();
    const settings = options(f, { env: { PATH: process.env.PATH ?? "", HOME: f.extraRoot, TMPDIR: f.extraRoot }, writable: [f.extraRoot] });
    const { mounts } = scriptFilesystemPlan(settings);
    expect(hasMount(mounts, "--setenv", "HOME", real(f.home))).toBe(true);
    expect(hasMount(mounts, "--setenv", "TMPDIR", real(f.scratch))).toBe(true);
    expect(hasMount(mounts, "--setenv", "HOME", f.extraRoot)).toBe(false);
    expect(hasMount(mounts, "--setenv", "TMPDIR", f.extraRoot)).toBe(false);
  });

  test("AC-14.2 the agent plan is a launch of its own: the script rules never leak into it", async () => {
    const f = await fixture();
    const agent = agentFilesystemPlan({ command: "/bin/sh", env: { PATH: process.env.PATH ?? "" }, workspace: f.workspace, artifacts: f.artifacts, home: f.home, scratch: f.scratch });
    expect(agent.bubblewrap).toBeUndefined();
    expect(agent.mounts).not.toContain("--setenv");
    expect(agent.mounts).not.toContain("--chdir");
  });

  test("AC-14.4 the agent plan keeps the host resolver files and trust store as read-only binds", async () => {
    const f = await fixture();
    const agent = agentFilesystemPlan({ command: "/bin/sh", env: { PATH: process.env.PATH ?? "" }, workspace: f.workspace, artifacts: f.artifacts, home: f.home, scratch: f.scratch });
    for (const file of resolverFiles) expect(hasMount(agent.mounts, "--ro-bind", existsSync(file) ? realpathSync(file) : file, file)).toBe(existsSync(file));
    expect(hasMount(agent.mounts, "--ro-bind", existsSync(trustStore) ? realpathSync(trustStore) : trustStore, trustStore)).toBe(existsSync(trustStore));
    const script = scriptFilesystemPlan(options(f));
    for (const file of resolverFiles) expect(hasMount(script.mounts, "--ro-bind", existsSync(file) ? realpathSync(file) : file, file)).toBe(existsSync(file));
  });

  test("AC-16.2 resolver and trust-store mounts exist only for host paths that exist", async () => {
    const f = await fixture();
    const mounts = scriptFilesystemPlan(options(f)).mounts;
    for (const host of resolverFiles) expect(mounts.includes(host)).toBe(existsSync(host));
    expect(mounts.includes(trustStore)).toBe(existsSync(trustStore));
  });

  test("AC-4.1 agent-only service checkout mounts stay out of a script plan", async () => {
    const f = await fixture();
    const agent = agentFilesystemPlan({ command: "/bin/sh", env: { PATH: process.env.PATH ?? "" }, workspace: f.workspace, artifacts: f.artifacts, home: f.home, scratch: f.scratch });
    const script = scriptFilesystemPlan(options(f));
    const checkout = sourceCheckoutRuntime().map((entry) => realpathSync(entry));
    for (const entry of checkout) {
      expect(agent.mounts).toContain(entry);
      expect(script.mounts).not.toContain(entry);
    }
  });
});

describe("script filesystem: linked worktree metadata is validated", () => {
  test("AC-4.2 a .git file that is not a linked worktree's own layout fails setup", async () => {
    const f = await fixture();
    await writeFile(path.join(f.workspace, ".git"), `gitdir: ${f.extraRoot}\n`);
    expect(() => scriptFilesystemPlan(options(f))).toThrow("unexpected Git metadata");
    await writeFile(path.join(f.workspace, ".git"), "not a pointer\n");
    expect(() => scriptFilesystemPlan(options(f))).toThrow("unexpected Git metadata");
    await mkdir(path.join(f.extraRoot, "worktrees", "workspace"), { recursive: true });
    await writeFile(path.join(f.extraRoot, "worktrees", "workspace", "commondir"), "../..\n");
    await writeFile(path.join(f.extraRoot, "worktrees", "workspace", "gitdir"), `${path.join(f.repo, ".git")}\n`);
    await writeFile(path.join(f.workspace, ".git"), `gitdir: ${path.join(f.extraRoot, "worktrees", "workspace")}\n`);
    expect(() => scriptFilesystemPlan(options(f))).toThrow("belongs to another checkout");
  });

  test("AC-4.2 a worktree whose metadata names another checkout is refused, and an ordinary repository is not", async () => {
    const { f, common } = await repositories();
    expect(() => scriptFilesystemPlan(options(f, { runtime: ["/usr/bin/git"] }))).not.toThrow();
    await writeFile(path.join(common, "worktrees", "workspace", "gitdir"), `${path.join(f.root, "other", ".git")}\n`);
    expect(() => scriptFilesystemPlan(options(f))).toThrow("belongs to another checkout");
    const plain = await fixture();
    git(plain.repo, "init", "--quiet", "-b", "main");
    expect(() => scriptFilesystemPlan(options(plain, { withoutWorkspace: true, repository: plain.repo }))).not.toThrow();
  });

  test("AC-4.2 a grant that overlaps the Git common directory fails setup", async () => {
    const { f, source, common } = await repositories();
    for (const granted of [common, path.join(common, "worktrees"), path.join(common, "hooks"), source]) {
      for (const key of ["writable", "readable", "toolchain"] as const) {
        expect(() => scriptFilesystemPlan(options(f, { [key]: [granted] }))).toThrow("Git common directory");
      }
    }
    // Exact files stay possible: a declared file is never a directory mount.
    expect(() => scriptFilesystemPlan(options(f, { readable: [path.join(common, "hooks", "pre-commit")] }))).not.toThrow();
  });
});

describeSandbox("script filesystem: private directories and writable roots", () => {
  test("AC-5.1 a write under HOME lands in the private home", async () => {
    const f = await fixture();
    const result = await run(f, "mkdir -p $HOME/.cache/x && echo hi > $HOME/.cache/x/f");
    expect(result.code).toBe(0);
    expect(await readFile(path.join(f.home, ".cache", "x", "f"), "utf8")).toBe("hi\n");
  });

  test("AC-5.1 a HOME or TMPDIR naming another mount is replaced by the private directories in both launches", async () => {
    const f = await fixture();
    const env = { PATH: process.env.PATH ?? "", HOME: f.extraRoot, TMPDIR: f.extraRoot };
    for (const mode of ["filesystem", "egress"] as const) {
      const result = await run(f, 'echo "$HOME $TMPDIR"; echo w > $HOME/landed', { env, writable: [f.extraRoot] }, mode);
      expect(result.out.split("\n")[0]).toBe(`${real(f.home)} ${real(f.scratch)}`);
      expect(existsSync(path.join(f.extraRoot, "landed"))).toBe(false);
      expect(await readFile(path.join(f.home, "landed"), "utf8")).toBe("w\n");
      await rm(path.join(f.home, "landed"));
    }
  });

  test("AC-5.2 the service user's real home is not reachable", async () => {
    const f = await fixture();
    // A synthetic home beside the fixture is outside every mount, as the service user's own home is.
    const synthetic = path.join(f.root, "fake-home", ".ssh");
    await mkdir(synthetic, { recursive: true });
    await writeFile(path.join(synthetic, "id_synthetic"), "synthetic-key");
    const result = await run(f, `echo HOME=$HOME; test -e ${synthetic}/id_synthetic && echo synthetic-visible || echo synthetic-hidden; ls -A ${homedir()} 2>&1`);
    const out = result.out.split("\n");
    expect(out).toContain(`HOME=${real(f.home)}`);
    expect(out).toContain("synthetic-hidden");
    expect(result.out).not.toContain("synthetic-key");
    for (const credential of [".ssh", ".aws", ".gnupg", ".claude", ".codex", ".conveyor", ".config", ".git-credentials", ".npmrc"]) expect(out).not.toContain(credential);
  });

  test("AC-6.1 a write under TMPDIR lands in the private scratch directory", async () => {
    const f = await fixture();
    const result = await run(f, "echo s > $TMPDIR/out.txt");
    expect(result.code).toBe(0);
    expect(await readFile(path.join(f.scratch, "out.txt"), "utf8")).toBe("s\n");
  });

  test("AC-6.2 /tmp is private and never reaches the host", async () => {
    const f = await fixture();
    const name = `conveyor-sfs-${process.pid}-${Date.now()}`;
    const result = await run(f, `echo x > /tmp/${name}`);
    expect(result.code).toBe(0);
    expect(existsSync(`/tmp/${name}`)).toBe(false);
  });

  test("AC-7.1 a resolved writable root is writable", async () => {
    const f = await fixture();
    const result = await run(f, `mkdir ${f.extraRoot}/sub && echo w > ${f.extraRoot}/sub/f`, { writable: [f.extraRoot] });
    expect(result.code).toBe(0);
    expect(await readFile(path.join(f.extraRoot, "sub", "f"), "utf8")).toBe("w\n");
  });

  test("AC-7.2 paths outside the writable set stay read-only", async () => {
    const f = await fixture();
    const sibling = path.join(f.root, "ro-sibling");
    const pinned = path.join(f.extraRoot, "pinned.txt");
    await mkdir(sibling);
    await writeFile(path.join(sibling, "marker.txt"), "sibling");
    await writeFile(pinned, "pinned");
    const settings = { writable: [f.extraRoot], readable: [sibling, pinned] };
    expect(hasMount(scriptFilesystemPlan(options(f, settings)).mounts, "--ro-bind", "/usr")).toBe(true);
    const result = await run(f, `
      cat ${sibling}/marker.txt; echo
      echo x > ${sibling}/f 2>/dev/null && echo sibling-written || echo sibling-denied
      echo x > /usr/zz 2>/dev/null && echo usr-written || echo usr-denied
      mkdir /newdir 2>/dev/null && echo new-written || echo new-denied
      echo x >> ${pinned} 2>/dev/null && echo pinned-written || echo pinned-denied
      echo w > ${f.extraRoot}/f && echo root-written
    `, settings);
    expect(result.out.trim().split("\n")).toEqual(["sibling", "sibling-denied", "usr-denied", "new-denied", "pinned-denied", "root-written"]);
    expect(existsSync(path.join(sibling, "f"))).toBe(false);
    expect(await readFile(pinned, "utf8")).toBe("pinned");
  });

  test("AC-7.3 a symlinked writable root is writable through the egress launch", async () => {
    const f = await fixture();
    const link = path.join(f.root, "extra-link");
    await symlink(f.extraRoot, link);
    const result = await run(f, `echo w > ${real(f.extraRoot)}/f`, { writable: [link] }, "egress");
    expect(result.code).toBe(0);
    expect(await readFile(path.join(f.extraRoot, "f"), "utf8")).toBe("w\n");
  });
});

describeSandbox("script filesystem: toolchain, interpreter and files", () => {
  test("AC-8.1 a toolchain directory is readable", async () => {
    const f = await fixture();
    const result = await run(f, `cat ${f.toolchain}/lib/data.txt; sh ${f.toolchain}/bin/tool.sh`, { toolchain: [f.toolchain] });
    expect(result.code).toBe(0);
    expect(result.out).toBe("dtool-ran\n");
  });

  test("AC-8.2 the toolchain mount is read-only", async () => {
    const f = await fixture();
    const result = await run(f, `
      echo x > ${f.toolchain}/lib/new 2>/dev/null && echo created || echo create-denied
      rm ${f.toolchain}/lib/data.txt 2>/dev/null && echo removed || echo remove-denied
    `, { toolchain: [f.toolchain] });
    expect(result.out.trim().split("\n")).toEqual(["create-denied", "remove-denied"]);
    expect(await readFile(path.join(f.toolchain, "lib", "data.txt"), "utf8")).toBe("d");
    expect(existsSync(path.join(f.toolchain, "lib", "new"))).toBe(false);
  });

  test("AC-9.1 the configured interpreter is mounted read-only as an exact file", async () => {
    const f = await fixture();
    const runner = path.join(f.interp, "runner");
    await writeFile(runner, '#!/bin/sh\necho interp-ran\nexec sh "$@"\n');
    await chmod(runner, 0o755);
    await writeFile(path.join(f.interp, "other"), "other");
    const first = await run(f, "echo script-ran", { interpreter: [runner] });
    expect(first.code).toBe(0);
    expect(first.out).toBe("interp-ran\nscript-ran\n");
    const second = await run(f, `
      test -x ${runner} && echo executable
      echo x >> ${runner} 2>/dev/null && echo appended || echo append-denied
      test -e ${f.interp}/other && echo sibling-visible || echo sibling-hidden
    `, { interpreter: [runner] });
    expect(second.out.trim().split("\n")).toEqual(["interp-ran", "executable", "append-denied", "sibling-hidden"]);
    expect(await readFile(runner, "utf8")).toBe('#!/bin/sh\necho interp-ran\nexec sh "$@"\n');
  });

  test("AC-9.1 an interpreter inside a writable root stays read-only while the root accepts writes", async () => {
    const f = await fixture();
    const runner = path.join(f.extraRoot, "runner");
    await writeFile(runner, '#!/bin/sh\nexec sh "$@"\n');
    await chmod(runner, 0o755);
    for (const mode of ["filesystem", "egress"] as const) {
      const result = await run(f, `
        echo x >> ${runner} 2>/dev/null && echo appended || echo append-denied
        echo w > ${f.extraRoot}/independent && echo root-written
      `, { interpreter: [runner], writable: [f.extraRoot] }, mode);
      expect(result.out.trim().split("\n")).toEqual(["append-denied", "root-written"]);
      expect(await readFile(runner, "utf8")).toBe('#!/bin/sh\nexec sh "$@"\n');
      expect(await readFile(path.join(f.extraRoot, "independent"), "utf8")).toBe("w\n");
    }
  });

  test("AC-10.1 a configuration-directory script is mounted read-only", async () => {
    const f = await fixture();
    const first = await run(f, "echo job-ran");
    expect(first.out).toBe("job-ran\n");
    const second = await run(f, `echo job-ran\necho x >> ${f.script} 2>/dev/null && echo appended || echo append-denied`);
    expect(second.out).toBe("job-ran\nappend-denied\n");
    expect(await readFile(f.script, "utf8")).toBe(`echo job-ran\necho x >> ${f.script} 2>/dev/null && echo appended || echo append-denied`);
  });

  test("AC-10.2 a symlinked script is mounted by its canonical source", async () => {
    const f = await fixture();
    await writeFile(f.script, "echo job-ran\n");
    const link = path.join(f.config, "scripts", "link.sh");
    await symlink(f.script, link);
    expect(hasMount(scriptFilesystemPlan(options(f, { script: link })).mounts, "--ro-bind", real(f.script))).toBe(true);
    const result = await run(f, "", { script: link });
    expect(result.code).toBe(0);
    expect(result.out).toBe("job-ran\n");
  });

  test("AC-10.3 the script is present in the egress launch", async () => {
    const f = await fixture();
    const result = await run(f, "echo job-ran", {}, "egress");
    expect(result.code).toBe(0);
    expect(result.out).toBe("job-ran\n");
  });

  test("AC-11.1 a declared auxiliary file is readable and read-only", async () => {
    const f = await fixture();
    const data = path.join(f.config, "assets", "data.json");
    const result = await run(f, `cat ${data}; echo x >> ${data} 2>/dev/null && echo appended || echo append-denied`, { readableFiles: [data] });
    expect(result.out).toBe('{"a":1}append-denied\n');
    expect(await readFile(data, "utf8")).toBe('{"a":1}');
  });

  test("AC-11.2 a declared file is an exact mount without its siblings", async () => {
    const f = await fixture();
    const data = path.join(f.config, "assets", "data.json");
    const result = await run(f, `cat ${f.config}/assets/other.json 2>&1; ls ${f.config}/assets`, { readableFiles: [data] });
    expect(result.out).toContain("No such file");
    expect(result.out).not.toContain('"b":2');
    expect(result.out.trim().split("\n").at(-1)).toBe("data.json");
  });

  test("AC-11.3 a declared file is available through the egress launch", async () => {
    const f = await fixture();
    const data = path.join(f.config, "assets", "data.json");
    const result = await run(f, `cat ${data}`, { readableFiles: [data] }, "egress");
    expect(result.out).toBe('{"a":1}');
  });

  test("AC-12.1 undeclared configuration files are unreachable", async () => {
    const f = await fixture();
    const result = await run(f, `
      for f in conveyor.yaml scripts/secret-helper.sh assets/data.json env/token.txt; do
        test -e ${f.config}/$f && echo visible:$f || echo hidden:$f
      done
      ls ${f.config}/scripts
    `);
    expect(result.out.trim().split("\n")).toEqual([
      "hidden:conveyor.yaml", "hidden:scripts/secret-helper.sh", "hidden:assets/data.json", "hidden:env/token.txt", "job.sh",
    ]);
  });
});

describeSandbox("script filesystem: protected service state", () => {
  const probe = (f: Files) => `
    for f in ${f.serviceHome}/data/conveyor.db ${f.serviceHome}/secrets/token ${f.serviceHome}/logs/service.log ${f.config}/conveyor.yaml; do
      cat $f 2>&1
      test -e $f && echo visible || echo hidden
    done
  `;
  const expected = "hidden\nhidden\nhidden\nhidden";

  test("AC-14.1 synthetic protected state is invisible", async () => {
    const f = await fixture();
    const result = await run(f, probe(f));
    expect(result.out.replace(/cat: [^\n]*\n/g, "").trim()).toBe(expected);
    expect(result.out).not.toContain("service-token");
  });

  test("AC-14.2 a protected file inside the working folder is masked", async () => {
    const f = await fixture();
    const result = await run(f, "cat conveyor.local.secret; echo; cat ordinary.txt", {
      withoutWorkspace: true, repository: f.repo, protectedLocations: [...protectedFor(f), path.join(f.repo, "conveyor.local.secret")],
    });
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("TOP-SECRET-TEXT");
    expect(result.out).toContain("ordinary");
  });

  test("AC-14.3 protected state is invisible through the egress launch", async () => {
    const f = await fixture();
    const result = await run(f, probe(f), {}, "egress");
    expect(result.out.replace(/cat: [^\n]*\n/g, "").trim()).toBe(expected);
  });
});

describeSandbox("script filesystem: host resolver files and trust store", () => {
  test("AC-15.1 resolver files are readable and read-only", async () => {
    const f = await fixture();
    const { mounts } = scriptFilesystemPlan(options(f));
    for (const file of resolverFiles) {
      const before = existsSync(file) ? readFileSync(file) : undefined;
      const result = await run(f, `
        test -e ${file} || { echo absent; exit 0; }
        cat ${file}
        echo x >> ${file} 2>/dev/null && echo appended || echo append-denied
      `);
      if (before) {
        expect(hasMount(mounts, "--ro-bind", realpathSync(file), file)).toBe(true);
        expect(result.out).toBe(`${before.toString("utf8")}append-denied\n`);
        expect(readFileSync(file).equals(before)).toBe(true);
      } else {
        expect(mounts).not.toContain(file);
        expect(result.out).toBe("absent\n");
      }
    }
  });

  test("AC-15.2 a symlinked resolver file is exposed by its canonical source in both launches", async () => {
    const f = await fixture();
    const file = "/etc/resolv.conf";
    if (!existsSync(file) || !lstatSync(file).isSymbolicLink()) return;
    const before = readFileSync(realpathSync(file));
    expect(hasMount(scriptFilesystemPlan(options(f)).mounts, "--ro-bind", realpathSync(file), file)).toBe(true);
    for (const mode of ["filesystem", "egress"] as const) {
      const result = await run(f, `cat ${file}\necho x >> ${file} 2>/dev/null && echo appended || echo append-denied`, {}, mode);
      expect(result.out).toBe(`${before.toString("utf8")}append-denied\n`);
    }
    expect(readFileSync(realpathSync(file)).equals(before)).toBe(true);
  });

  test("AC-16.1 the CA trust store is readable and read-only in both launches", async () => {
    const f = await fixture();
    if (!existsSync(trustStore)) {
      expect(scriptFilesystemPlan(options(f)).mounts).not.toContain(trustStore);
      return;
    }
    // The plan proves the bind is read-only regardless of the host account's own permissions.
    expect(hasMount(scriptFilesystemPlan(options(f)).mounts, "--ro-bind", realpathSync(trustStore), trustStore)).toBe(true);
    const names = readdirSync(trustStore).sort();
    // A regular file, not a link that may point outside the store.
    const entry = names.find((name) => lstatSync(path.join(trustStore, name)).isFile()) ?? names[0]!;
    for (const mode of ["filesystem", "egress"] as const) {
      const result = await run(f, `
        ls ${trustStore} | wc -l
        test -e ${trustStore}/${entry} && echo present || echo absent
        echo x > ${trustStore}/zz 2>/dev/null && echo written || echo write-denied
        rm -rf ${trustStore}/${entry} 2>/dev/null
        test -e ${trustStore}/${entry} && echo kept || echo removed
      `, {}, mode);
      expect(result.out.trim().split("\n")).toEqual([String(names.length), "present", "write-denied", "kept"]);
      expect(readdirSync(trustStore).sort()).toEqual(names);
    }
  });
});

describeSandbox("script filesystem: linked worktrees", () => {
  const gitEnv = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "C", GIT_AUTHOR_EMAIL: "c@example.com", GIT_COMMITTER_NAME: "C", GIT_COMMITTER_EMAIL: "c@example.com" };
  const overrides = (f: Files): Partial<ScriptFilesystemOptions> => ({
    runtime: ["/usr/bin/git"], env: { PATH: process.env.PATH ?? "", HOME: f.home, TMPDIR: f.scratch, ...gitEnv },
  });
  const read = "git log --format=%s -1; git cat-file -p HEAD:file; git rev-parse main";

  test("AC-3.1 Git reads shared objects and refs", async () => {
    const { f, head } = await repositories();
    const result = await run(f, read, overrides(f));
    expect(result.out).toBe(`base\nbase\n${head}\n`);
  });

  test("AC-3.2 a linked worktree's Git access is read-only", async () => {
    const { f, common } = await repositories();
    const snapshot = () => [tree(path.join(common, "objects")), tree(path.join(common, "refs")), readFileSync(path.join(common, "packed-refs"), "utf8")];
    const before = snapshot();
    const result = await run(f, `
      git commit --allow-empty -m x >/dev/null 2>&1 && echo committed || echo commit-denied
      touch ${common}/objects/zz 2>/dev/null && echo touched || echo touch-denied
      touch ${common}/refs/heads/zz 2>/dev/null && echo ref-written || echo ref-denied
      touch ${common}/refs/zz 2>/dev/null && echo refs-written || echo refs-denied
      echo x >> ${common}/packed-refs 2>/dev/null && echo packed-written || echo packed-denied
    `, overrides(f));
    expect(result.out.trim().split("\n")).toEqual(["commit-denied", "touch-denied", "ref-denied", "refs-denied", "packed-denied"]);
    expect(snapshot()).toEqual(before);
  });

  test("AC-3.3 Git works in the egress launch", async () => {
    const { f, head } = await repositories();
    const result = await run(f, read, overrides(f), "egress");
    expect(result.out).toBe(`base\nbase\n${head}\n`);
  });

  const hidden = (common: string, other: string) => `
    test -e ${common}/worktrees/other && echo admin-visible || echo admin-hidden
    ls ${common}/worktrees
    cat ${common}/worktrees/other/HEAD 2>&1
    cat ${common}/worktrees/other/marker-private 2>&1
    test -e ${other} && echo checkout-visible || echo checkout-hidden
    cat ${common}/worktrees/workspace/HEAD
  `;
  const denied = (out: string) => {
    expect(out).toContain("admin-hidden");
    expect(out).toContain("checkout-hidden");
    expect(out.split("\n")).not.toContain("private");
    expect(out.match(/No such file/g)?.length).toBe(2);
    // The active worktree keeps its own administrative files.
    expect(out).toContain("ref: refs/heads/feature");
  };

  test("AC-4.1 another worktree's private metadata is inaccessible", async () => {
    const { f, common, other } = await repositories();
    const result = await run(f, hidden(common, other), overrides(f));
    denied(result.out);
    expect(result.out).toContain("workspace");
    expect(result.out).not.toContain("refs/heads/other");
  });

  test("AC-4.2 only the exact shared Git paths of the source repository are reachable", async () => {
    const { f, common } = await repositories();
    const result = await run(f, `
      cat ${common}/hooks/pre-commit 2>&1
      echo ---top; ls ${common}
      echo ---info; ls ${common}/info
      cat ${common}/info/private-note 2>&1
      cat ${common}/info/exclude >/dev/null && echo exclude-readable
    `, overrides(f));
    expect(result.out).not.toContain("hook-secret");
    expect(result.out).not.toContain("note-secret");
    expect(result.out.match(/No such file/g)?.length).toBe(2);
    const [, rest = ""] = result.out.split("---top\n");
    const [top = "", info = ""] = rest.split("---info\n");
    const entries = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("cat:") && line !== "exclude-readable");
    for (const entry of entries(top)) expect(["objects", "refs", "logs", "packed-refs", "config", "info", "worktrees"]).toContain(entry);
    expect(entries(top)).not.toContain("hooks");
    expect(entries(info)).toEqual(["exclude"]);
    expect(result.out).toContain("exclude-readable");
  });

  test("AC-4.3 another worktree's metadata is hidden in the egress launch", async () => {
    const { f, common, other } = await repositories();
    const result = await run(f, hidden(common, other), overrides(f), "egress");
    denied(result.out);
  });
});
