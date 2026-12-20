import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ContainerSetupError, type AgentContainer } from "../../../src/isolation/agent-container";
import { resolveFilesystemPath } from "../../../src/core/paths";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { ClaudeCodeRunnerError, runClaudeCode, type ClaudeCodeRunInput } from "../../../src/plugins/claude-code/claude-code";
import { ENGINES, fakeEngines, forwardsOf, HOST, IMAGE, mountsOf, valueOf, values, type Engine } from "../../support/fake-container-engine";
import { git } from "../../support/delivery-world";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";

setDefaultTimeout(30_000);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SECRET = "real-oauth-secret";

async function world(options: { engine?: Engine; sandbox?: "read-only" | "workspace-write"; run?: Partial<ClaudeCodeRunInput>; container?: Partial<AgentContainer>; result?: string } = {}) {
  const fake = await fakeEngines(cleanups, { result: options.result });
  const base = await shortTemporaryDirectory("cv-agt-", { visibleInSandbox: true, socketPath: "state/artifacts/run/net/relay.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const dirs = Object.fromEntries(["ws", "state/artifacts/run", "state/logs", "state/workspaces", "root", "tools", "claude-config", "roots", "toolchain"].map((name) => [name, path.join(base, name)])) as Record<string, string>;
  await Promise.all(Object.values(dirs).map((directory) => mkdir(directory, { recursive: true })));
  const claude = path.join(dirs.tools!, "claude");
  const mcp = path.join(dirs.tools!, "conveyor");
  await Promise.all([claude, mcp].map(async (file) => { await writeFile(file, "#!/bin/sh\ntouch \"$MARKER\"\n"); await chmod(file, 0o755); }));
  await writeFile(path.join(dirs["claude-config"]!, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: SECRET } }));
  const marker = path.join(base, "ran-on-host");
  const stateLocations = [dirs.root!, path.join(base, "state"), path.join(base, "state/artifacts"), path.join(base, "state/logs"), path.join(base, "state/workspaces")].map(resolveFilesystemPath);
  const container: AgentContainer = { engine: options.engine ?? "docker", image: { reference: IMAGE, pull: "missing" }, graceMs: 200, readyTimeoutMs: 1_000, stateLocations, ...options.container };
  // The service's MCP socket is live: the holder is only asked to reach a socket that exists.
  const mcpSocket = path.join(dirs["state/artifacts/run"]!, "..", "mcp.sock");
  const listener = Bun.listen({ unix: mcpSocket, socket: { data() {}, open() {}, close() {} } });
  cleanups.push(() => listener.stop(true));
  const input = (): ClaudeCodeRunInput => ({
    command: claude, workspace: dirs.ws!, artifactsDirectory: dirs["state/artifacts/run"]!, prompt: "do it", sandbox: options.sandbox ?? "workspace-write", automaticApprovals: false,
    mcp: { command: mcp, args: ["__mcp"] },
    env: { ...defaultRunVariables(), CLAUDE_CONFIG_DIR: dirs["claude-config"]!, MARKER: marker },
    egress: { httpsHosts: ["registry.example.com"], controlPlaneHosts: ["api.example.com"], mcp: { port: 4310, socket: mcpSocket } },
    container,
    ...options.run,
  });
  return { fake, base, dirs, claude, mcp, marker, container, mcpSocket, input, run: (override: Partial<ClaudeCodeRunInput> = {}) => runClaudeCode({ ...input(), ...override }) };
}

const rejection = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: Error) => error);

describe("a Claude Code run with an image starts in a container", () => {
  test("AC-1.1: the engine runs the image with the harness as its command, once, after the image is prepared", async () => {
    for (const engine of ENGINES) {
      const w = await world({ engine });
      const envelope = await w.run();
      expect(envelope.stageResult.summary).toBe("in a container");
      const calls = await w.fake.calls();
      const runs = calls.filter((call) => / run /.test(call));
      expect(runs).toHaveLength(2); // the run network's holder and the harness
      // The image was really prepared (inspected) before the first run call.
      const inspected = calls.findIndex((call) => / image inspect /.test(call));
      expect(inspected).toBeGreaterThanOrEqual(0);
      expect(inspected).toBeLessThan(calls.findIndex((call) => / run /.test(call)));
      const [full] = await w.fake.runs();
      const argv = full!.slice(full!.indexOf("--rm"));
      expect(argv.slice(0, 3)).toEqual(["--rm", "--interactive", "--name"]);
      expect(argv[3]).toMatch(/^conveyor-agent-/);
      expect(valueOf(argv, "--platform")).toBe(HOST);
      expect(valueOf(argv, "--pull")).toBe("never");
      expect(valueOf(argv, "--entrypoint")).toBe("");
      expect(valueOf(argv, "--security-opt")).toBe("no-new-privileges");
      expect(valueOf(argv, "--user")).toBe(`${process.getuid!()}:${process.getgid!()}`);
      expect(argv.includes("--userns=keep-id")).toBe(engine === "podman");
      const image = argv.indexOf(IMAGE);
      expect(argv[image + 1]).toBe(w.claude);
      expect(argv.slice(image + 2)).toContain("--output-format");
      expect(await w.fake.stdin()).toBe("do it");
      expect(await w.fake.bwrap()).toBe("");
      expect(existsSync(w.marker)).toBe(false);
    }
  });

  test("AC-1.5: the mounts are exactly the working folder, private run directories, the harness and the commands, and the grants", async () => {
    const real = (value: string) => resolveFilesystemPath(value);
    const checkout = real(path.resolve(import.meta.dir, "../../.."));
    // A source checkout also gives the Conveyor MCP server its sources (a compiled build adds nothing).
    const checkoutMounts = existsSync(path.join(checkout, "node_modules")) ? ["src", "package.json", "node_modules"].map((entry) => path.join(checkout, entry)) : [];
    for (const sandbox of ["workspace-write", "read-only"] as const) {
      const w = await world({ sandbox });
      await w.run({ toolchainPaths: [w.dirs.toolchain!], writableRoots: [w.dirs.roots!] });
      const [argv] = await w.fake.runs();
      const mounts = mountsOf(argv!);
      const home = real(path.join(w.dirs["state/artifacts/run"]!, "home"));
      const scratch = mounts.find((mount) => /conveyor-run-/.test(mount.target))!.target;
      const expected = [
        { source: real(w.dirs.ws!), target: "/workspace", readOnly: sandbox === "read-only" },
        { source: home, target: home, readOnly: false },
        { source: scratch, target: scratch, readOnly: false },
        { source: real(w.claude), target: real(w.claude), readOnly: true },
        { source: real(w.mcp), target: real(w.mcp), readOnly: true },
        { source: real(w.dirs.toolchain!), target: real(w.dirs.toolchain!), readOnly: true },
        { source: real(path.join(w.dirs["state/artifacts/run"]!, "net/shell-prefix")), target: real(path.join(w.dirs["state/artifacts/run"]!, "net/shell-prefix")), readOnly: true },
        ...(sandbox === "workspace-write" ? [{ source: real(w.dirs.roots!), target: real(w.dirs.roots!), readOnly: false }] : []),
        ...checkoutMounts.map((entry) => ({ source: entry, target: entry, readOnly: true })),
      ];
      const sort = (list: typeof expected) => [...list].sort((left, right) => left.target.localeCompare(right.target));
      expect(sort(mounts)).toEqual(sort(expected));
      // The service's Claude Code directory, with the login and every session, is not reachable, nor the mcp socket and the engine socket.
      for (const mount of mounts) {
        expect(path.join(real(w.dirs["claude-config"]!), ".credentials.json").startsWith(`${mount.source}/`)).toBe(false);
        expect(mount.source === w.mcpSocket || /docker\.sock|podman\.sock/.test(mount.source)).toBe(false);
      }
      expect((await w.fake.env()).CLAUDE_CONFIG_DIR).toBe(path.join(home, ".claude-run"));
    }
  });

  test("AC-1.5: a harness under protected service state fails the setup and nothing runs", async () => {
    const w = await world();
    const inState = path.join(w.base, "state/artifacts/claude");
    await writeFile(inState, "#!/bin/sh\n");
    await chmod(inState, 0o755);
    const error = await rejection(w.run({ command: inState }));
    expect(error).toBeInstanceOf(ContainerSetupError);
    expect(error!.message).toContain("protected service location");
    expect(await w.fake.runs()).toHaveLength(0);
    expect(await w.fake.bwrap()).toBe("");
  });

  test("AC-3.1: the working directory is /workspace, bind-mounted read-write, and its paths are /workspace paths inside", async () => {
    const w = await world();
    await writeFile(path.join(w.dirs.ws!, "file.txt"), "x");
    await w.run({ env: { ...w.input().env, PROJECT: path.join(w.dirs.ws!, "sub") } });
    const [argv] = await w.fake.runs();
    expect(valueOf(argv!, "--workdir")).toBe("/workspace");
    expect(values(argv!, "--volume")).toContain(`${resolveFilesystemPath(w.dirs.ws!)}:/workspace`);
    expect((await w.fake.env()).PROJECT).toBe("/workspace/sub");
    // Apart from the mount's own source, the host path of the working folder appears nowhere.
    expect(JSON.stringify(argv!.filter((argument) => !argument.startsWith(`${resolveFilesystemPath(w.dirs.ws!)}:`)))).not.toContain(resolveFilesystemPath(w.dirs.ws!));
  });

  test("AC-3.2: read-only sees /workspace read-only and no writable roots; toolchain paths are read-only at their own path", async () => {
    const readOnly = await world({ sandbox: "read-only" });
    await readOnly.run({ writableRoots: [readOnly.dirs.roots!], toolchainPaths: [readOnly.dirs.toolchain!] });
    const [argv] = await readOnly.fake.runs();
    const mounts = mountsOf(argv!);
    expect(mounts).toContainEqual({ source: resolveFilesystemPath(readOnly.dirs.ws!), target: "/workspace", readOnly: true });
    expect(mounts.some((mount) => mount.target === resolveFilesystemPath(readOnly.dirs.roots!))).toBe(false);
    expect(mounts).toContainEqual({ source: resolveFilesystemPath(readOnly.dirs.toolchain!), target: resolveFilesystemPath(readOnly.dirs.toolchain!), readOnly: true });

    const writable = await world();
    await writable.run({ writableRoots: [path.join(writable.base, "missing"), writable.dirs.roots!] });
    const mounted = mountsOf((await writable.fake.runs())[0]!);
    expect(mounted.some((mount) => mount.target.endsWith("/missing"))).toBe(false);
    expect(mounted.find((mount) => mount.target === resolveFilesystemPath(writable.dirs.roots!))?.readOnly).toBe(false);

    const overlapping = await world();
    const error = await rejection(overlapping.run({ toolchainPaths: [overlapping.dirs.ws!] }));
    expect(error?.message).toContain("agent toolchain path");
    expect(await overlapping.fake.runs()).toHaveLength(0);
    const usr = await rejection((await world()).run({ toolchainPaths: ["/usr/lib"] }));
    expect(usr?.message).toContain("agent toolchain path cannot be mounted: /usr/lib");
  });

  test("AC-4.1: the holder forwards the MCP port to the service socket and the harness joins the holder, never the host", async () => {
    const w = await world();
    await w.run();
    const [holder] = await w.fake.holders();
    expect(forwardsOf(holder!)).toContainEqual({ port: 4310, socket: w.mcpSocket });
    expect(values(holder!, "--volume")).toContain(`${w.mcpSocket}:${w.mcpSocket}:ro`);
    const [argv] = await w.fake.runs();
    const network = valueOf(argv!, "--network")!;
    expect(network).toBe(`container:${holder![holder!.indexOf("--name") + 1]}`);
    expect(JSON.stringify(argv)).not.toContain("host");
    expect(values(argv!, "--volume").some((volume) => volume.includes(w.mcpSocket))).toBe(false);
    const config = (await w.fake.mcpConfig())!;
    expect(config.mcpServers.conveyor!.command).toBe(resolveFilesystemPath(w.mcp));
    expect(mountsOf(argv!).some((mount) => mount.source === resolveFilesystemPath(w.mcp) && mount.readOnly)).toBe(true);
    // The holder is removed when the run ends.
    expect((await w.fake.calls()).some((call) => / rm --force (--time 0 )?conveyor-net-/.test(call))).toBe(true);
    expect(w.fake.containers()).toEqual([]);
  });

  test("AC-4.2: a configured MCP server's command and toolchain directory are mounted read-only; its environment only in the env file", async () => {
    const w = await world();
    const server = path.join(w.dirs.toolchain!, "docs-mcp");
    await writeFile(server, "#!/bin/sh\n");
    await chmod(server, 0o755);
    await w.run({ mcpServers: { docs: { command: server, args: ["--stdio"], env: { DOCS_TOKEN: "docs-secret" } } }, toolchainPaths: [w.dirs.toolchain!] });
    const [argv] = await w.fake.runs();
    const mounts = mountsOf(argv!);
    expect(mounts.some((mount) => mount.target === resolveFilesystemPath(server) && mount.readOnly)).toBe(true);
    const config = (await w.fake.mcpConfig())!;
    expect(config.mcpServers.docs!.command).toBe(resolveFilesystemPath(server));
    // The server's environment is in the private configuration file, never in the engine's arguments.
    expect(config.mcpServers.docs!.env).toEqual({ DOCS_TOKEN: "docs-secret" });
    expect(JSON.stringify(argv)).not.toContain("docs-secret");
  });

  test("AC-5.1: the harness gets the relay's loopback URL and placeholder, never the credential, and the holder forwards the relay port", async () => {
    const w = await world();
    await w.run();
    const env = await w.fake.env();
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:3140");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(env.CONVEYOR_RELAY_PLACEHOLDER);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN!.length).toBeGreaterThan(20);
    const [holder] = await w.fake.holders();
    const relay = forwardsOf(holder!).find((forward) => forward.port === 3140);
    expect(relay?.socket).toBe(path.join(resolveFilesystemPath(w.dirs["state/artifacts/run"]!), "net", "relay.sock"));
    const everything = JSON.stringify([await w.fake.runs(), holder, await w.fake.env()]);
    expect(everything).not.toContain(SECRET);
    for (const mount of mountsOf((await w.fake.runs())[0]!)) {
      expect(path.join(w.dirs["claude-config"]!, ".credentials.json").startsWith(`${mount.source}/`) && mount.source !== w.dirs["claude-config"]).toBe(false);
    }
    const collision = await rejection((await world()).run({ egress: { httpsHosts: [], mcp: { port: 3140, socket: "/x/mcp.sock" } } }));
    expect(collision?.message).toContain("collides");
  });

  test("AC-5.3: the holder forwards the data, control, relay, MCP and declared service ports, and the roles of the proxies are kept", async () => {
    const service = path.join(await shortTemporaryDirectory("cv-svc-", { visibleInSandbox: true }), "db.sock");
    const listener = Bun.listen({ unix: service, socket: { data() {}, open() {}, close() {} } });
    cleanups.push(() => listener.stop(true), () => rm(path.dirname(service), { recursive: true, force: true }));
    const w = await world();
    // The harness's command shell prefix is copied while the run lives: it is removed with the run.
    await w.fake.behave(`p=$(grep '^CLAUDE_CODE_SHELL_PREFIX=' "$envfile"); p=\${p#*=}; cat "$p" > "${w.fake.dir}/prefix"; cat "${w.fake.dir}/result.json"`);
    await w.run({ egress: { ...w.input().egress!, localServices: [{ port: 5432, socket: service }], localServiceEnvironment: { DB_URL: "postgres://127.0.0.1:5432/app" } } });
    const [holder] = await w.fake.holders();
    const ports = forwardsOf(holder!).map((forward) => forward.port);
    expect(ports).toEqual([3128, 3129, 4310, 5432, 3140]);
    expect(new Set(ports).size).toBe(ports.length);
    expect(forwardsOf(holder!).find((forward) => forward.port === 5432)?.socket).toBe(service);
    const env = await w.fake.env();
    // The harness's own proxy is the control-plane one, with the token; the declared service is named for its commands.
    expect(env.HTTPS_PROXY).toMatch(/^http:\/\/conveyor:[^@]+@127\.0\.0\.1:3129$/);
    expect(env.DB_URL).toBe("postgres://127.0.0.1:5432/app");
    const prefix = await readFile(path.join(w.fake.dir, "prefix"), "utf8");
    // Its commands get the data-plane proxy without the token, and lose the harness's own variables.
    expect(prefix).toContain("export HTTPS_PROXY='http://127.0.0.1:3128'");
    expect(prefix).not.toContain("3129");
    expect(prefix).not.toContain("conveyor:");
    expect(prefix).toContain("unset CLAUDE_CONFIG_DIR CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY");
    const [argv] = await w.fake.runs();
    expect(mountsOf(argv!).some((mount) => mount.target === env.CLAUDE_CODE_SHELL_PREFIX && mount.readOnly)).toBe(true);
  });

  test("AC-6.1: a container that cannot start is an infrastructure error; the harness never runs on the host or in Bubblewrap", async () => {
    const w = await world();
    await w.fake.behave('echo "cannot start" >&2; status=125');
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(ContainerSetupError);
    expect(error!.message).toContain("docker");
    expect(error!.message).toContain("cannot start");
    expect(existsSync(w.marker)).toBe(false);
    expect(await w.fake.bwrap()).toBe("");
  });

  test("AC-6.3: an image that cannot be prepared, a missing engine or a missing root service fail before anything starts", async () => {
    const pulling = await world();
    await pulling.fake.flag("fail-inspect");
    await pulling.fake.flag("fail-pull");
    const pullError = await rejection(pulling.run());
    expect(pullError).toBeInstanceOf(ContainerSetupError);
    expect(pullError!.message).toContain("could not pull image");
    expect((await pulling.fake.calls()).some((call) => / run /.test(call))).toBe(false);
    const platform = await world({ container: { image: { reference: IMAGE, pull: "missing", platform: HOST === "linux/amd64" ? "linux/arm64" : "linux/amd64" } } });
    expect((await rejection(platform.run()))?.message).toContain("requires platform");
    const absent = await world();
    process.env.PATH = path.join(absent.base, "nowhere");
    expect((await rejection(absent.run()))?.message).toContain("is not installed");
    expect(await absent.fake.bwrap()).toBe("");
    const rootless = await world();
    await rootless.fake.flag("rootless-docker");
    expect((await rejection(rootless.run()))?.message).toContain("runs rootless or with user-namespace remapping");
    expect((await rootless.fake.calls()).some((call) => / run /.test(call))).toBe(false);
  });

  test("AC-6.4: a run network that cannot be set up fails with nothing left behind", async () => {
    const failing = await world();
    await failing.fake.flag("fail-network");
    const error = await rejection(failing.run());
    expect(error).toBeInstanceOf(ContainerSetupError);
    expect(error!.message).toContain("holder container");
    expect(await failing.fake.runs()).toHaveLength(0);
    expect((await failing.fake.calls()).some((call) => / rm --force (--time 0 )?conveyor-net-/.test(call))).toBe(true);
    expect(existsSync(path.join(failing.dirs["state/artifacts/run"]!, "net", "relay.sock"))).toBe(false);
    const slow = await world({ container: { readyTimeoutMs: 100 } });
    await slow.fake.flag("slow-network");
    expect((await rejection(slow.run()))?.message).toContain("did not start listening");
    // The same artifacts directory is usable by a later run.
    await rm(path.join(slow.fake.dir, "slow-network"));
    expect((await slow.run()).stageResult.summary).toBe("in a container");
  });

  test("AC-6.5: a harness that cannot start is an infrastructure error; one that ran and failed keeps its own kind", async () => {
    const mismatch = await world();
    await mismatch.fake.behave('echo "error while loading shared libraries" >&2; status=127');
    const error = await rejection(mismatch.run());
    expect(error).toBeInstanceOf(ContainerSetupError);
    expect(error!.message).toContain("error while loading shared libraries");
    const failed = await world();
    await failed.fake.behave(`echo '{"type":"result","is_error":true,"result":"boom"}'; status=1`);
    const process_ = await rejection(failed.run());
    expect(process_).toBeInstanceOf(ClaudeCodeRunnerError);
    expect((process_ as ClaudeCodeRunnerError).kind).toBe("process");
    const limited = await world();
    await limited.fake.behave(`echo "usage limit reached" >&2; echo '{"type":"result","is_error":true,"result":"usage limit reached"}'; status=1`);
    expect(((await rejection(limited.run())) as ClaudeCodeRunnerError).kind).toBe("usage-limit");
  });

  test("AC-6.6: a harness that cannot be made available fails closed", async () => {
    const missing = await world();
    const error = await rejection(missing.run({ command: path.join(missing.base, "tools", "absent") }));
    expect(error).toBeInstanceOf(ContainerSetupError);
    expect(error!.message).toContain("absent");
    expect(await missing.fake.runs()).toHaveLength(0);
    expect(await missing.fake.bwrap()).toBe("");
    const inConfiguration = await world();
    const inRoot = path.join(inConfiguration.dirs.root!, "claude");
    await writeFile(inRoot, "#!/bin/sh\n");
    await chmod(inRoot, 0o755);
    expect((await rejection(inConfiguration.run({ command: inRoot })))?.message).toContain("protected service location");
  });

  test("AC-6.7: an interrupted run removes its container by name and a failed removal is reported", async () => {
    const w = await world();
    await w.fake.behave(`: > "${w.fake.dir}/ready"; exec sleep 30`);
    const controller = new AbortController();
    const running = rejection(w.run({ signal: controller.signal, interruptGraceMs: 100 }));
    for (let attempt = 0; attempt < 100 && !existsSync(path.join(w.fake.dir, "ready")); attempt++) await Bun.sleep(50);
    controller.abort();
    const error = (await running) as ClaudeCodeRunnerError;
    expect(error.kind).toBe("interrupted");
    expect((await w.fake.calls()).some((call) => / rm --force (--time 0 )?conveyor-agent-/.test(call))).toBe(true);
    expect(w.fake.containers()).toEqual([]);

    const stuck = await world();
    await stuck.fake.behave(`: > "${stuck.fake.dir}/ready"; exec sleep 30`);
    await stuck.fake.flag("rm-fails");
    const abort = new AbortController();
    const second = rejection(stuck.run({ signal: abort.signal, interruptGraceMs: 100 }));
    for (let attempt = 0; attempt < 100 && !existsSync(path.join(stuck.fake.dir, "ready")); attempt++) await Bun.sleep(50);
    abort.abort();
    const failure = await second;
    expect(failure).toBeInstanceOf(ContainerSetupError);
    expect(failure!.message).toContain("could not be removed");
    expect(await readdir(stuck.dirs["state/artifacts/run"]!).then(() => true)).toBe(true);
  });

  test("AC-6.7: an interruption during setup never starts the harness; a hung removal and an absent container are reported as they are", async () => {
    const early = await world();
    const controller = new AbortController();
    controller.abort();
    const interrupted = await rejection(early.run({ signal: controller.signal, interruptGraceMs: 100 }));
    expect((interrupted as ClaudeCodeRunnerError).kind).toBe("interrupted");
    expect(await early.fake.runs()).toHaveLength(0);
    expect(existsSync(early.marker)).toBe(false);

    // A removal that hangs is cut off after the grace period and reported as the infrastructure failure it is.
    const hung = await world();
    await hung.fake.behave(`: > "${hung.fake.dir}/ready"; exec sleep 30`);
    await hung.fake.flag("rm-hangs");
    const abort = new AbortController();
    const running = rejection(hung.run({ signal: abort.signal, interruptGraceMs: 100 }));
    for (let attempt = 0; attempt < 100 && !existsSync(path.join(hung.fake.dir, "ready")); attempt++) await Bun.sleep(50);
    abort.abort();
    expect(await running).toBeInstanceOf(ContainerSetupError);

    // A client that exits by itself leaves a container the engine already removed: "No such container" is not an error.
    const finished = await world();
    expect((await finished.run()).stageResult.summary).toBe("in a container");
    expect((await finished.fake.calls()).some((call) => / rm --force (--time 0 )?conveyor-agent-/.test(call))).toBe(true);
  });

  test("AC-3.2: a linked worktree keeps its narrow Git access at the host paths the `.git` file names: writable for a writer, read-only for a reader", async () => {
    for (const sandbox of ["workspace-write", "read-only"] as const) {
      const w = await world({ sandbox });
      const repository = path.join(w.base, "origin");
      await mkdir(repository);
      await git(repository, "init", "-q", "-b", "main");
      await writeFile(path.join(repository, "file.txt"), "x");
      await git(repository, "add", ".");
      await git(repository, "commit", "-q", "-m", "first");
      await rm(w.dirs.ws!, { recursive: true });
      await git(repository, "worktree", "add", "-q", "-b", "feature", w.dirs.ws!);
      await w.run();
      const mounts = mountsOf((await w.fake.runs())[0]!);
      const common = resolveFilesystemPath(path.join(repository, ".git"));
      const own = (await readdir(path.join(common, "worktrees")))[0]!;
      for (const directory of [path.join(common, "worktrees", own), path.join(common, "objects"), path.join(common, "refs"), path.join(common, "logs")]) {
        if (!existsSync(directory)) continue;
        expect(mounts).toContainEqual({ source: resolveFilesystemPath(directory), target: resolveFilesystemPath(directory), readOnly: sandbox === "read-only" });
      }
      // Configuration and packed refs resolve names and stay read-only; hooks, other worktrees and the rest of the repository are not mounted.
      expect(mounts).toContainEqual({ source: path.join(common, "config"), target: path.join(common, "config"), readOnly: true });
      expect(mounts.some((mount) => mount.target === common || mount.target === path.join(common, "hooks"))).toBe(false);
    }
  });
});
