import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";

import { resolveFilesystemPath } from "../../src/core/paths";
import { dataProxyEndpoint, PROXY_VARIABLES } from "../../src/isolation/sandbox";
import { checkSandboxedScriptSetup } from "../../src/tasks/script-sandbox";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ScriptContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, TransientScriptError, type TaskResult } from "../../src/tasks/contract";
import { load } from "../config/run-access-fixture";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";
import { bwrapUnavailableReason } from "../support/bwrap";

setDefaultTimeout(30_000);
const registry = createTaskRegistry();
const ENGINES = ["docker", "podman"] as const;
type Engine = (typeof ENGINES)[number];
const HOST = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
const OTHER = HOST === "linux/amd64" ? "linux/arm64" : "linux/amd64";
const IMAGE = "example.com/app:1";
const originalPath = process.env.PATH;
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  process.env.PATH = originalPath;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Pass = Extract<TaskResult, { status: "pass" }>;
const output = (result: TaskResult) => (result as Pass).output as ScriptContext["results"][string];

/**
 * A fake docker and podman on a PATH that holds only them and a few tools. Every call is logged; `run` records its argv
 * (one argument per line) and stdin (only when `-i`/`--interactive` is given, as the real engines do), registers its
 * container by name and answers like `run.sh` says (default: a success result); `--rm` removes the container when it exits.
 */
const FAKE = (dir: string, engine: string) => `#!/bin/sh
echo "${engine} $*" >> "${dir}/calls.log"
[ "$1" = "--runtime" ] && shift 2
case "$1" in
  info) if [ -f "${dir}/rootless-docker" ]; then echo '["name=seccomp,profile=builtin","name=rootless"]'; else echo '["name=seccomp,profile=builtin"]'; fi; exit 0 ;;
  image) [ -f "${dir}/slow-prepare" ] && sleep 1; [ -f "${dir}/fail-inspect" ] && { echo "no such image" >&2; exit 1; }; echo "${HOST}"; exit 0 ;;
  pull)
    [ -f "${dir}/fail-pull-once" ] && { rm "${dir}/fail-pull-once"; echo "no matching manifest" >&2; exit 1; }
    [ -f "${dir}/fail-pull" ] && { echo "no matching manifest" >&2; exit 1; }
    exit 0 ;;
  rm)
    shift; [ "$1" = "--force" ] && shift; [ "$1" = "--time" ] && shift 2
    [ -f "${dir}/rm-hangs" ] && exec sleep 30
    [ -f "${dir}/rm-fails" ] && { echo "device busy" >&2; exit 1; }
    [ -e "${dir}/containers/$1" ] || { echo "Error: No such container: $1" >&2; exit 1; }
    rm -f "${dir}/containers/$1"; exit 0 ;;
  run)
    previous=""; holder=""
    for argument in "$@"; do
      case "$previous$argument" in --nameconveyor-net-*) holder="$argument" ;; esac
      previous="$argument"
    done
    if [ -n "$holder" ]; then
      # The run network's holder: it lists its arguments apart from the script's runs, says when it is ready and stays until its stdin closes.
      printf '%s\n' "$@" > "${dir}/holder-$holder"
      echo "$holder" >> "${dir}/holders.log"
      [ -f "${dir}/fail-network" ] && { echo "network setup refused" >&2; exit 1; }
      mkdir -p "${dir}/containers"; : > "${dir}/containers/$holder"
      [ -f "${dir}/slow-network" ] && sleep 5
      echo conveyor-bridge-ready
      cat > /dev/null
      rm -f "${dir}/containers/$holder"; exit 0
    fi
    # A named volume (a source without '/') is created on first reference, as docker and podman do.
    for argument in "$@"; do case "$argument" in [!/]*:/*) mkdir -p "${dir}/volumes/\${argument%%:*}" ;; esac; done
    # The ownership helper of a fresh docker volume runs as root and never runs the script.
    case " $* " in *" --user 0:0 "*) exit 0 ;; esac
    echo RUN >> "${dir}/runs.log"
    interactive=""; name=""; remove=""; envfile=""
    for argument in "$@"; do
      printf '%s\\n' "$argument" >> "${dir}/runs.log"
      [ "$envfile" = "next" ] && envfile="$argument"
      [ "$argument" = "--env-file" ] && envfile="next"
      case "$argument" in [!/]*:/*) CACHE_DIR="${dir}/volumes/\${argument%%:*}" ;; esac
      case "$argument" in /*:/conveyor/*) [ -e "\${argument%%:*}" ] && echo "\${argument%%:*}" >> "${dir}/live-mounts" ;; esac
      [ "$name" = "next" ] && name="$argument"
      [ "$argument" = "--name" ] && name="next"
      [ "$argument" = "-i" ] || [ "$argument" = "--interactive" ] && interactive="yes"
      [ "$argument" = "--rm" ] && remove="yes"
    done
    count=$(grep -c '^RUN$' "${dir}/runs.log")
    pwd > "${dir}/cwd-$count"
    [ -n "$envfile" ] && cat "$envfile" > "${dir}/env-$count"
    STDIN="${dir}/stdin-$count"
    if [ -n "$interactive" ]; then cat > "$STDIN"; else : > "$STDIN"; fi
    mkdir -p "${dir}/containers"; : > "${dir}/containers/$name"
    status=0
    if [ -f "${dir}/run.sh" ]; then . "${dir}/run.sh"; else echo '{"outcome":"success","summary":"ok"}'; fi
    [ -n "$remove" ] && rm -f "${dir}/containers/$name"
    exit $status ;;
esac
exit 2
`;

async function fakes(engines: readonly Engine[] = ENGINES, extra: readonly string[] = []) {
  const dir = await shortTemporaryDirectory("cv-eng-", { visibleInSandbox: true });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  for (const engine of engines) {
    await writeFile(path.join(bin, engine), FAKE(dir, engine));
    await chmod(path.join(bin, engine), 0o755);
  }
  for (const tool of ["sh", "grep", "cat", "rm", "mkdir", "sleep", "ls", ...extra]) await symlink(Bun.which(tool, { PATH: originalPath ?? "" })!, path.join(bin, tool));
  process.env.PATH = bin;
  const read = async (name: string) => ((await Bun.file(path.join(dir, name)).exists()) ? readFile(path.join(dir, name), "utf8") : "");
  return {
    dir, bin,
    calls: async () => (await read("calls.log")).split("\n").filter(Boolean),
    /** The argv of each `run`, without the leading `run` word's global flags. */
    runs: async () => (await read("runs.log")).split("RUN\n").filter(Boolean).map((block) => block.split("\n").slice(0, -1)),
    stdin: async (n = 1) => read(`stdin-${n}`),
    cwd: async (n = 1) => (await read(`cwd-${n}`)).trim(),
    /** The environment file the engine was given, as it was during the run. */
    env: async (n = 1) => Object.fromEntries((await read(`env-${n}`)).split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])),
    liveMounts: async () => (await read("live-mounts")).split("\n").filter(Boolean),
    /** The arguments of each run network holder the engine was asked to start. */
    holders: async () => Promise.all((await read("holders.log")).split("\n").filter(Boolean).map(async (name) => (await read(`holder-${name}`)).split("\n").slice(0, -1))),
    containers: () => (existsSync(path.join(dir, "containers")) ? readdirSync(path.join(dir, "containers")) : []),
    behave: (script: string) => writeFile(path.join(dir, "run.sh"), script),
    flag: (name: string) => writeFile(path.join(dir, name), ""),
  };
}

interface Options { repositoryId?: string; repositories?: Record<string, Record<string, unknown>>; engine?: Engine | null; ociRuntime?: string; image?: boolean; environment?: Record<string, string | null>; noWorkspace?: boolean; rootLists?: (base: string) => Record<string, unknown>; agentEgress?: Record<string, unknown> }

async function world(options: Options = {}) {
  const base = await shortTemporaryDirectory("cv-ctr-", { visibleInSandbox: true, socketPath: "state/artifacts/script-net-000000000000/service-65535.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, repository, scripts] = ["ws", "repo", "scripts"].map((name) => path.join(base, name)) as [string, string, string];
  await Promise.all([workspace, repository, scripts].map((directory) => mkdir(directory, { recursive: true })));
  const engine = options.engine === undefined ? "docker" : options.engine;
  const config = await load({
    ...(options.agentEgress || options.repositories ? { repositories: { ...Object.fromEntries(Object.entries(options.repositories ?? {}).map(([id, settings]) => [id, { settings }])), ...(options.agentEgress ? { repo: { ...(options.repositories?.repo ? { settings: options.repositories.repo } : {}), extra: { agentEgress: options.agentEgress } } } : {}) } } : {}),
    root: {
      artifacts: `${base}/state/artifacts`, database: `${base}/state/db.sqlite`, logs: `${base}/state/logs`, workspaces: `${base}/state/workspaces`,
      interruptGrace: "100ms",
      ...(options.image === false ? {} : { image: { reference: IMAGE } }),
      ...(engine ? { containerRuntime: { engine, ...(options.ociRuntime ? { ociRuntime: options.ociRuntime } : {}) } } : {}),
      ...(options.environment ? { environment: options.environment } : {}),
      ...(options.rootLists ? options.rootLists(base) : {}),
    },
  });
  const deps = {
    store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => (options.noWorkspace ? null : { path: workspace }) },
    config,
    repository: { id: options.repositoryId ?? "repo", address: "owner/repo", folder: repository, baseBranch: "main" },
    issueId: "i1",
  };
  const context = {
    repository: { ...deps.repository, ciMode: "disabled", systemLabels: [] },
    run: { stage: "implementation", attempt: 2, taskInstanceId: "deploy", feedback: "try again" },
  };
  const script = path.join(scripts, "job.ts");
  // The fake engine never executes it; if anything else did (the host, Bubblewrap), it leaves this trace in the working folder.
  await writeFile(script, 'await Bun.write(`${process.cwd()}/ran`, "1");\n');
  return {
    base, workspace, repository, script, config,
    run: (stepConfig: Record<string, unknown> = {}, run: { resumed?: boolean; key?: string; signal?: AbortSignal; recovery?: string } = {}) =>
      runTask(registry.require("script.run"), {
        context: context as never, deps: { ...deps, ...(run.signal ? { signal: run.signal } : {}) } as never,
        config: { recovery: run.recovery ?? "replay-safe", script, ...stepConfig },
        instance: { id: "deploy", stage: "implementation", idempotencyKey: run.key ?? "key-1", resumed: run.resumed ?? false },
      }),
  };
}

/** The value after a flag, in either `--flag value` or `--flag=value` form. */
function valueOf(argv: string[], flag: string): string | undefined {
  const index = argv.findIndex((argument) => argument === flag || argument.startsWith(`${flag}=`));
  if (index < 0) return undefined;
  return argv[index]!.includes("=") ? argv[index]!.slice(flag.length + 1) : argv[index + 1];
}
const values = (argv: string[], flag: string) => argv.flatMap((argument, index) => (argument === flag ? [argv[index + 1]!] : []));
const mountsOf = (argv: string[]) => values(argv, "--volume").map((value) => { const [source, target, mode] = value.split(":"); return { source: source!, target: target!, readOnly: mode === "ro" }; });
const rejection = async (promise: Promise<unknown>) => promise.then(() => undefined, (error: Error) => error);

describe("a step with an effective image runs in a container", () => {
  test("AC-1.1: it is started through the configured engine from the image, for both engines", async () => {
    for (const engine of ENGINES) {
      const other = ENGINES.find((candidate) => candidate !== engine)!;
      const fake = await fakes();
      const w = await world({ engine });
      const result = await w.run();
      expect(output(result).passed).toBe(true);
      expect(output(result).summary).toBe("ok");
      const calls = await fake.calls();
      const started = calls.filter((call) => new RegExp(`^${engine}( --runtime \\S+)? run `).test(call));
      expect(started).toHaveLength(1);
      expect(started[0]).toContain(` ${IMAGE} `);
      expect(calls.some((call) => call.startsWith(`${other} `))).toBe(false);
    }
  });

  test("AC-1.2: Bubblewrap is not involved and the interpreter is passed through to be resolved in the image", async () => {
    const fake = await fakes();
    const marker = path.join(fake.dir, "bwrap-ran");
    await writeFile(path.join(fake.bin, "bwrap"), `#!/bin/sh\n: > "${marker}"\n`);
    await chmod(path.join(fake.bin, "bwrap"), 0o755);
    const w = await world();
    for (const withBwrap of [true, false]) {
      if (!withBwrap) await rm(path.join(fake.bin, "bwrap"));
      expect(output(await w.run({ interpreter: ["no-such-interpreter-on-host"] })).passed).toBe(true);
    }
    expect(existsSync(marker)).toBe(false);
    for (const argv of await fake.runs()) expect(argv.slice(-2)).toEqual(["no-such-interpreter-on-host", `/conveyor/script/job.ts`]);
    expect((await fake.runs())[0]!.indexOf("no-such-interpreter-on-host")).toBeGreaterThan((await fake.runs())[0]!.indexOf(IMAGE));
  });

  test("AC-1.4: the container never joins the host network, has no extra privileges, and is gone when the step ends", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      await (await world({ engine })).run();
      const [argv] = await fake.runs();
      const text = argv!.join(" ");
      expect(text).not.toMatch(/--net(work)?[= ]host/);
      expect(text).not.toMatch(/--privileged|--pid[= ]host|--cap-add/);
      expect(valueOf(argv!, "--network")).toBe("none");
      // Preparation is the only pull: the launch asks for the host-platform image that is already local, and runs the command, not an entrypoint.
      expect(valueOf(argv!, "--platform")).toBe(HOST);
      expect(valueOf(argv!, "--pull")).toBe("never");
      expect(valueOf(argv!, "--entrypoint")).toBe("");
      expect(argv!.indexOf("--entrypoint")).toBeLessThan(argv!.indexOf(IMAGE));
      expect(argv).toContain("--rm");
      expect(valueOf(argv!, "--name")).toMatch(/^conveyor-script-/);
      expect(fake.containers()).toEqual([]);
    }
  });

  const waitFor = async (condition: () => boolean) => {
    for (const deadline = Date.now() + 5000; !condition() && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 25));
  };
  const lingering = (token: string) => readdirSync("/proc").filter((entry) => /^\d+$/.test(entry)).filter((entry) => {
    try { return readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(token); } catch { return false; }
  });

  test("AC-1.5: an interrupted step stops and removes the container, not only the engine client", async () => {
    const fake = await fakes(ENGINES, ["touch"]);
    // A duration no other process has, so that only this fake's own sleep is found.
    const token = `29.${process.pid}${Date.now()}`;
    await fake.behave(`sleep ${token}`);
    const w = await world();
    const controller = new AbortController();
    const started = Date.now();
    const pending = w.run({}, { signal: controller.signal });
    await waitFor(() => fake.containers().length > 0);
    expect(fake.containers()).toHaveLength(1);
    controller.abort();
    await rejection(pending);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect((await fake.calls()).some((call) => /^docker rm --force conveyor-script-/.test(call))).toBe(true);
    expect(fake.containers()).toEqual([]);
    await waitFor(() => lingering(token).length === 0);
    expect(lingering(token)).toEqual([]);
  });

  test("AC-1.5: a removal that fails or hangs is an infrastructure error, and one that finds the container gone is not", async () => {
    for (const failure of ["rm-fails", "rm-hangs"]) {
      const fake = await fakes();
      await fake.flag(failure);
      // A container that is still registered once the step ends: its removal is what fails.
      await fake.behave(`echo '{"outcome":"success","summary":"ok"}'; remove=""`);
      const w = await world();
      const started = Date.now();
      const error = await rejection(w.run());
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toMatch(/could not be removed/);
      expect(error!.message).toMatch(failure === "rm-fails" ? /device busy/ : /no answer within/);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
    }
    // The container left by `--rm` is already gone: the default fake answers "No such container" and the step passes (AC-1.1).
  });

  test("AC-1.5: a run interrupted while the image is prepared never starts a container", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      await fake.flag("slow-prepare");
      const w = await world({ engine });
      const controller = new AbortController();
      const pending = w.run({}, { signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 300));
      controller.abort();
      const error = await rejection(pending);
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toMatch(/interrupted/);
      expect(await fake.runs()).toEqual([]);
      expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
    }
  });
});

describe("working folder, script and user", () => {
  test("AC-2.1 and AC-2.2: the working folder is mounted read-write at /workspace, the script read-only as a file", async () => {
    for (const engine of ENGINES) {
      for (const noWorkspace of [false, true]) {
        const fake = await fakes();
        const w = await world({ engine, noWorkspace });
        await w.run();
        const [argv] = await fake.runs();
        const mounts = mountsOf(argv!);
        expect(mounts).toContainEqual({ source: resolveFilesystemPath(noWorkspace ? w.repository : w.workspace), target: "/workspace", readOnly: false });
        expect(valueOf(argv!, "--workdir")).toBe("/workspace");
        // The engine client itself runs in the working folder too.
        expect(await fake.cwd()).toBe(resolveFilesystemPath(noWorkspace ? w.repository : w.workspace));
        const target = argv![argv!.length - 1]!;
        expect(argv!.slice(-3, -1)).toEqual(["bun", "run"]);
        expect(mounts).toContainEqual({ source: resolveFilesystemPath(w.script), target, readOnly: true });
        expect(target).not.toStartWith("/workspace");
      }
    }
  });

  test("AC-2.2: a script inside the working folder is read-only at its /workspace path, for a workspace and for the repository folder", async () => {
    for (const noWorkspace of [false, true]) {
      const fake = await fakes();
      const w = await world({ noWorkspace });
      const folder = noWorkspace ? w.repository : w.workspace;
      await mkdir(path.join(folder, "tools"), { recursive: true });
      const inside = path.join(folder, "tools", "job.ts");
      await writeFile(inside, "// inside\n");
      await w.run({ script: inside });
      const [argv] = await fake.runs();
      expect(argv!.at(-1)).toBe("/workspace/tools/job.ts");
      expect(mountsOf(argv!)).toContainEqual({ source: resolveFilesystemPath(inside), target: "/workspace/tools/job.ts", readOnly: true });
      expect(mountsOf(argv!).filter((mount) => mount.target === "/workspace")).toEqual([{ source: resolveFilesystemPath(folder), target: "/workspace", readOnly: false }]);
    }
  });

  test("AC-2.1: a working folder that is a protected service directory is refused, a folder inside one is allowed", async () => {
    const fake = await fakes();
    const w = await world();
    for (const exact of [w.config.settings.artifacts, w.config.settings.logs]) {
      await mkdir(exact, { recursive: true });
      const error = await rejection(runTask(registry.require("script.run"), {
        context: {} as never, deps: { store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => ({ path: exact }) }, config: w.config, repository: { id: "repo", address: "owner/repo", folder: w.repository, baseBranch: "main" }, issueId: "i1" } as never,
        config: { recovery: "replay-safe", script: w.script },
        instance: { id: "deploy", stage: "implementation", idempotencyKey: "key-1", resumed: false },
      }));
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toMatch(/would expose the protected service location/);
    }
    expect(await fake.runs()).toEqual([]);
    // A workspace under the workspaces directory is the normal case and runs.
    const nested = path.join(w.config.settings.workspaces, "item-1");
    await mkdir(nested, { recursive: true });
    const ok = await runTask(registry.require("script.run"), {
      context: {} as never, deps: { store: { getIssue: () => ({ id: "i1", sourceNumber: 7 }), getActiveWorkspace: () => ({ path: nested }) }, config: w.config, repository: { id: "repo", address: "owner/repo", folder: w.repository, baseBranch: "main" }, issueId: "i1" } as never,
      config: { recovery: "replay-safe", script: w.script },
      instance: { id: "deploy", stage: "implementation", idempotencyKey: "key-2", resumed: false },
    });
    expect(output(ok).passed).toBe(true);
  });

  test("AC-3.2 and AC-4.2: docker maps the service user with --user; podman keeps the id; nothing asks for root", async () => {
    const mapping = `${process.getuid!()}:${process.getgid!()}`;
    for (const engine of ENGINES) {
      for (const ociRuntime of [undefined, "runsc"]) {
        const fake = await fakes();
        await (await world({ engine, ...(ociRuntime ? { ociRuntime } : {}) })).run();
        const [argv] = await fake.runs();
        expect(values(argv!, "--user")).toEqual([mapping]);
        expect(argv!.includes("--userns=keep-id")).toBe(engine === "podman");
        expect(argv!.join(" ")).not.toMatch(/--user[= ]0\b|--user[= ]root|-u root|--privileged|--userns=host|--cap-add/);
        expect(valueOf(argv!, "--security-opt")).toBe("no-new-privileges");
      }
    }
  });

  test("AC-3.2: Docker with a rootless or remapped daemon, which would map the service user to another host id, is a setup failure", async () => {
    const fake = await fakes();
    await fake.flag("rootless-docker");
    const w = await world({ engine: "docker" });
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/rootless or with user-namespace remapping/);
    expect(await fake.runs()).toEqual([]);
    // Podman keeps the service ids through --userns=keep-id and is not affected.
    const podman = await world({ engine: "podman" });
    expect(output(await podman.run()).passed).toBe(true);
  });

  test("AC-7.1 and AC-7.2: the configured OCI runtime is passed to the engine, and none is invented", async () => {
    for (const engine of ENGINES) {
      const withRuntime = await fakes();
      await (await world({ engine, ociRuntime: "runsc" })).run();
      const call = (await withRuntime.calls()).find((line) => / run /.test(line))!;
      expect(call).toMatch(/--runtime runsc/);
      expect(call.indexOf("--runtime runsc")).toBeLessThan(call.indexOf(IMAGE));
      const without = await fakes();
      await (await world({ engine })).run();
      expect((await without.calls()).find((line) => / run /.test(line))).not.toMatch(/--runtime/);
    }
  });
});

describe("the run contract", () => {
  test("AC-5.1: the protocol reaches the script on stdin and the result is recorded, with a bounded output tail", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      const w = await world({ engine });
      const result = await w.run({}, { key: "key-1" });
      const [argv] = await fake.runs();
      expect(argv!.some((argument) => argument === "-i" || argument === "--interactive")).toBe(true);
      const request = JSON.parse(await fake.stdin());
      expect(request).toMatchObject({ phase: "apply", idempotencyKey: "key-1", taskInstanceId: "deploy", runId: "key-1", stageId: "implementation", attempt: 2, feedback: "try again" });
      expect(output(result)).toMatchObject({ passed: true, recovery: "replay-safe", summary: "ok" });
      // More than 4 KiB of non-whitespace inside the JSON itself: only the cap, not trimming, can bring it down.
      await fake.behave(`printf '{"outcome":"success","summary":"big","reason":"${"x".repeat(5000)}","externalOperationId":"op-1","artifactUrl":"https://example.com/a"}'`);
      const big = await w.run({}, { key: "key-2" });
      expect(output(big)).toMatchObject({ summary: "big", externalOperationId: "op-1", artifactUrl: "https://example.com/a" });
      expect(Buffer.byteLength(output(big).outputTail)).toBe(4096);
      expect(output(big).outputTail).toEndWith(`"}`);
    }
  });

  test("AC-5.2: exit 75, transient: true and non-JSON output behave as for Bubblewrap", async () => {
    const fake = await fakes();
    const w = await world();
    await fake.behave(`echo "try later" >&2; status=75`);
    expect(await rejection(w.run())).toBeInstanceOf(TransientScriptError);
    await fake.behave(`echo '{"outcome":"success","summary":"x","transient":true}'`);
    expect(await rejection(w.run())).toBeInstanceOf(TransientScriptError);
    await fake.behave(`echo 'not json'`);
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/output is not JSON/);
  });

  test("AC-5.3: reconcile observes first on a resumed step and applies only when not applied", async () => {
    const answer = (state: string) => `if grep -q '"phase":"observe"' "$STDIN"; then echo '${state}'; else echo '{"outcome":"success","summary":"applied"}'; fi`;
    const applied = { state: "already-applied", operationId: "op-9", result: { outcome: "success", summary: "was applied" } };
    const phases = async (fake: Awaited<ReturnType<typeof fakes>>) => Promise.all((await fake.runs()).map(async (_, index) => JSON.parse(await fake.stdin(index + 1)) as { phase: string; idempotencyKey: string }));

    let fake = await fakes();
    let w = await world();
    await fake.behave(answer(JSON.stringify(applied)));
    let result = await w.run({}, { resumed: true, recovery: "reconcile", key: "k" });
    expect((await phases(fake)).map((p) => p.phase)).toEqual(["observe"]);
    expect(output(result)).toMatchObject({ summary: "was applied", externalOperationId: "op-9", recovery: "reconcile" });

    fake = await fakes();
    w = await world();
    await fake.behave(answer(`{"state":"not-applied"}`));
    result = await w.run({}, { resumed: true, recovery: "reconcile", key: "k" });
    const seen = await phases(fake);
    expect(seen.map((p) => p.phase)).toEqual(["observe", "apply"]);
    expect(seen.map((p) => p.idempotencyKey)).toEqual(["k", "k"]);
    expect(output(result).summary).toBe("applied");

    fake = await fakes();
    w = await world();
    await fake.behave(answer(`{"state":"indeterminate","reason":"cannot tell"}`));
    result = await w.run({}, { resumed: true, recovery: "reconcile" });
    expect(result).toMatchObject({ status: "fail", route: { stop: "needs-intervention" } });
    expect((await phases(fake)).map((p) => p.phase)).toEqual(["observe"]);

    fake = await fakes();
    w = await world();
    await w.run({}, { resumed: false, recovery: "reconcile" });
    expect((await phases(fake)).map((p) => p.phase)).toEqual(["apply"]);
  });

  test("AC-5.4: configured variables pass through a private environment file, HOME and TMPDIR are private mounted directories, nothing else leaks", async () => {
    const saved = { SERVICE_CANARY: process.env.SERVICE_CANARY, HOME: process.env.HOME };
    process.env.SERVICE_CANARY = "leaked";
    process.env.HOME = "/home/service-user";
    try {
      for (const engine of ENGINES) {
        const fake = await fakes();
        const w = await world({ engine, environment: { CANARY: "1", TOKEN: "secret-value-123", PATH: "/opt/tools/bin", HTTPS_PROXY: "http://proxy.example:3128", LANG: null } });
        const result = await w.run();
        expect(output(result).passed).toBe(true);
        const [argv] = await fake.runs();
        const env = await fake.env();
        expect(Object.keys(env)).toEqual(expect.arrayContaining(["CANARY", "TOKEN", "PATH", "HTTPS_PROXY", "CONVEYOR_ITEM_ID", "CONVEYOR_REPOSITORY_ID", "CONVEYOR_RUN_ID", "CONVEYOR_STAGE_ID", "HOME", "TMPDIR"]));
        expect(env).toMatchObject({ CANARY: "1", TOKEN: "secret-value-123", PATH: "/opt/tools/bin", HTTPS_PROXY: "http://proxy.example:3128" });
        // An unconfigured service variable never reaches the script, and the engine's own proxy inheritance is switched off.
        expect(env.SERVICE_CANARY).toBeUndefined();
        expect(env.HTTP_PROXY ?? "").toBe("");
        expect(argv!.includes("--http-proxy=false")).toBe(engine === "podman");
        // Values travel in a private file, not in the engine's arguments.
        expect(argv!.join("\n")).not.toContain("secret-value-123");
        expect(argv!.some((argument) => argument === "--env" || argument.startsWith("--env="))).toBe(false);
        expect(existsSync(valueOf(argv!, "--env-file")!)).toBe(false);
        expect(env.HOME).not.toBe(process.env.HOME);
        expect(env.TMPDIR).not.toBe("/tmp");
        const mounts = mountsOf(argv!);
        const home = mounts.find((mount) => mount.target === env.HOME)!;
        const scratch = mounts.find((mount) => mount.target === env.TMPDIR)!;
        expect(home.readOnly || scratch.readOnly).toBe(false);
        expect(home.source.startsWith(`${resolveFilesystemPath(w.config.settings.artifacts)}/script-`)).toBe(true);
        expect(home.source).toEndWith("/home");
        expect(scratch.source).toEndWith("/scratch");
        // Both directories exist while the container runs and are gone after the step.
        expect(await fake.liveMounts()).toEqual(expect.arrayContaining([home.source, scratch.source]));
        expect(existsSync(home.source)).toBe(false);
        expect(existsSync(scratch.source)).toBe(false);
      }
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });

  test("AC-5.4: without a configured PATH the image's own applies", async () => {
    const fake = await fakes();
    await (await world()).run();
    expect((await fake.env()).PATH).toBeUndefined();
  });

  test("AC-5.5: the request names /workspace for the working folder; every other field matches a host step", async () => {
    const fake = await fakes();
    const w = await world();
    // A configured variable naming the working folder names it at /workspace in the container and at its host path on the host.
    const named = { settings: { environment: { WORKING_FOLDER: resolveFilesystemPath(w.workspace), WORKING_FILE: `${resolveFilesystemPath(w.workspace)}/out.json` } } };
    const probe = path.join(fake.dir, "probe.ts");
    await writeFile(probe, `import { writeFileSync } from "node:fs";\nwriteFileSync("${fake.dir}/host-request", await new Response(Bun.stdin.stream()).text());\nwriteFileSync("${fake.dir}/host-folder", process.env.WORKING_FOLDER ?? "");\nconsole.log(JSON.stringify({ outcome: "success", summary: "ok" }));\n`);
    await w.run({ script: probe, ...named });
    await w.run({ script: probe, sandbox: false, interpreter: [process.execPath], ...named });
    const container = JSON.parse(await fake.stdin());
    expect((await fake.env()).WORKING_FOLDER).toBe("/workspace");
    expect((await fake.env()).WORKING_FILE).toBe("/workspace/out.json");
    const host = JSON.parse(await readFile(path.join(fake.dir, "host-request"), "utf8"));
    expect(await readFile(path.join(fake.dir, "host-folder"), "utf8")).toBe(resolveFilesystemPath(w.workspace));
    expect(container.workspace).toBe("/workspace");
    expect(host.workspace).toBe(resolveFilesystemPath(w.workspace));
    expect(JSON.stringify(container)).not.toContain(resolveFilesystemPath(w.workspace));
    const { workspace: _a, ...containerRest } = container;
    const { workspace: _b, ...hostRest } = host;
    expect(containerRest).toEqual(hostRest);
    const only = await fakes();
    const noWorkspace = await world({ noWorkspace: true });
    await noWorkspace.run();
    const request = JSON.parse(await only.stdin());
    expect(request.workspace).toBeNull();
    expect(request.repository.folder).toBe("/workspace");
    expect(request.context.repository.folder).toBe("/workspace");
  });
});

describe("setup failures", () => {
  const marker = (w: { workspace: string }) => path.join(w.workspace, "ran");
  /** A Bubblewrap that leaves a trace if anything starts it, in front of the step's PATH. */
  async function bwrapTrace(fake: { dir: string; bin: string }) {
    const trace = path.join(fake.dir, "bwrap-ran");
    await writeFile(path.join(fake.bin, "bwrap"), `#!/bin/sh\n: > "${trace}"\n`);
    await chmod(path.join(fake.bin, "bwrap"), 0o755);
    return trace;
  }
  /** Nothing ran: not in a container, not on the host, not in Bubblewrap, and the private directories are gone. */
  const nothingRan = async (fake: Awaited<ReturnType<typeof fakes>>, w: Awaited<ReturnType<typeof world>>, trace: string) => {
    expect(await fake.runs()).toEqual([]);
    expect(existsSync(marker(w))).toBe(false);
    expect(existsSync(trace)).toBe(false);
    expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
  };

  test("AC-6.1: a missing engine or a missing containerRuntime is an infrastructure error and nothing runs", async () => {
    const fake = await fakes([]);
    const trace = await bwrapTrace(fake);
    const missing = await world({ engine: "podman" });
    let error = await rejection(missing.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/podman is not installed/);
    await nothingRan(fake, missing, trace);

    const unset = await world({ engine: null });
    error = await rejection(unset.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/containerRuntime/);
    await nothingRan(fake, unset, trace);
  });

  test("AC-6.2: an image that cannot be prepared is an infrastructure error and no container starts", async () => {
    const rows = [
      { name: "the pull fails", flags: ["fail-pull"], step: { settings: { image: { reference: IMAGE, pull: "always" } } }, message: /no matching manifest/ },
      { name: "the image has another platform", flags: [], step: { settings: { image: { reference: IMAGE, platform: OTHER } } }, message: /requires platform/ },
      { name: "the image is not local and the pull fails", flags: ["fail-pull", "fail-inspect"], step: {}, message: /no matching manifest/ },
    ];
    for (const engine of ENGINES) {
      for (const row of rows) {
        const fake = await fakes();
        const trace = await bwrapTrace(fake);
        await Promise.all(row.flags.map((flag) => fake.flag(flag)));
        const w = await world({ engine });
        const error = await rejection(w.run(row.step));
        expect(error, `${engine}: ${row.name}`).toBeInstanceOf(InfrastructureError);
        expect(error!.message, `${engine}: ${row.name}`).toMatch(row.message);
        await nothingRan(fake, w, trace);
      }
    }
  });

  test("AC-6.3: a container that cannot start is an infrastructure error and the script never runs elsewhere", async () => {
    for (const engine of ENGINES) {
      for (const code of [125, 126, 127]) {
        const fake = await fakes();
        await fake.behave(`echo "cannot start container" >&2; status=${code}`);
        const trace = await bwrapTrace(fake);
        const w = await world({ engine });
        const error = await rejection(w.run());
        expect(error, `${engine} ${code}`).toBeInstanceOf(InfrastructureError);
        expect(error!.message).toMatch(/could not start/);
        expect(error!.message).toMatch(/cannot start container/);
        expect(existsSync(marker(w))).toBe(false);
        expect(existsSync(trace)).toBe(false);
      }
    }
  });

  test("AC-6.4: a failed setup is an infrastructure error, not a script failure, and the next attempt can pass", async () => {
    const fake = await fakes();
    await fake.flag("fail-pull-once");
    await fake.flag("fail-inspect");
    const w = await world();
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error).not.toBeInstanceOf(TransientScriptError);
    expect(output(await w.run()).passed).toBe(true);
  });

  test("AC-6.5: a script's own failure is not a setup failure, whatever status it exits with", async () => {
    const fake = await fakes();
    const w = await world();
    await fake.behave(`echo '{"outcome":"failure","summary":"nope"}'`);
    expect(output(await w.run())).toMatchObject({ passed: false, summary: "nope" });
    await fake.behave(`echo "boom" >&2; status=1`);
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/script\.run apply failed/);
    // A script that produced output and exited 125, 126 or 127 ran: that is its failure, not an engine that could not start it.
    for (const code of [125, 126, 127]) {
      await fake.behave(`echo '{"outcome":"success","summary":"partial"}'; echo "script died" >&2; status=${code}`);
      const overlap = await rejection(w.run());
      expect(overlap).toBeInstanceOf(InfrastructureError);
      expect(overlap!.message).toMatch(/script\.run apply failed/);
      expect(overlap!.message).not.toMatch(/could not start/);
    }
  });
});

describe("host grants of a containerized step (#854)", () => {
  const same = (source: string) => ({ source: resolveFilesystemPath(source), target: resolveFilesystemPath(source) });
  const grantDir = async (base: string, ...names: string[]) => {
    const directory = path.join(base, "grants", ...names);
    await mkdir(directory, { recursive: true });
    return directory;
  };
  /** The Bubblewrap launch's own answer for the same grants: the message the container launch must equal. */
  const oracle = (w: Awaited<ReturnType<typeof world>>, grants: { settings?: Record<string, readonly string[]>; readableFiles?: readonly string[] }) =>
    checkSandboxedScriptSetup({
      config: w.config, repositoryId: "repo", repositoryFolder: w.repository, workspace: w.workspace, stageId: "implementation",
      script: w.script, interpreter: ["sh"], readableFiles: grants.readableFiles, step: grants.settings,
    })!.message;
  const refused = async (w: Awaited<ReturnType<typeof world>>, fake: Awaited<ReturnType<typeof fakes>>, step: Record<string, unknown>, message: string | RegExp) => {
    const error = await rejection(w.run(step));
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error).not.toBeInstanceOf(TransientScriptError);
    expect(error!.message).toMatch(message instanceof RegExp ? message : new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    expect(await fake.runs()).toEqual([]);
    expect((await fake.calls()).some((call) => / run /.test(call))).toBe(false);
    expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
    return error!.message;
  };

  test("AC-1.1: a writableRoots entry, at step or root level, is a read-write mount at the same path", async () => {
    for (const engine of ENGINES) {
      for (const level of ["step", "root"]) {
        const fake = await fakes();
        let out = "";
        const w = await world({ engine, rootLists: (base) => { out = path.join(base, "grants", "out"); return level === "root" ? { writableRoots: [out] } : {}; } });
        await mkdir(out, { recursive: true });
        await w.run(level === "step" ? { settings: { writableRoots: [out] } } : {});
        const mounts = mountsOf((await fake.runs())[0]!);
        expect(mounts.filter((mount) => mount.target === resolveFilesystemPath(out))).toEqual([{ ...same(out), readOnly: false }]);
      }
    }
  });

  test("AC-1.2: a missing root is skipped, a duplicate mounts once, the working folder adds no host-path mount, a symlink mounts its canonical path", async () => {
    let fake = await fakes();
    let a = "";
    let w = await world({ rootLists: (base) => { a = path.join(base, "grants", "a"); return { writableRoots: [a] }; } });
    await mkdir(a, { recursive: true });
    const none = path.join(w.base, "grants", "none");
    expect(output(await w.run({ settings: { writableRoots: [a, none] } })).passed).toBe(true);
    let mounts = mountsOf((await fake.runs())[0]!);
    expect(mounts.filter((mount) => mount.target === resolveFilesystemPath(a))).toEqual([{ ...same(a), readOnly: false }]);
    expect(mounts.some((mount) => mount.source.includes("none") || mount.target.includes("none"))).toBe(false);

    fake = await fakes();
    w = await world();
    const target = await grantDir(w.base, "a");
    const link = path.join(w.base, "grants", "link");
    await symlink(target, link);
    await w.run({ settings: { writableRoots: [link] } });
    mounts = mountsOf((await fake.runs())[0]!);
    expect(mounts).toContainEqual({ ...same(target), readOnly: false });
    expect(mounts.some((mount) => mount.source === link || mount.target === link)).toBe(false);

    fake = await fakes();
    w = await world();
    await w.run({ settings: { writableRoots: [w.workspace] } });
    mounts = mountsOf((await fake.runs())[0]!);
    expect(mounts.filter((mount) => mount.source === resolveFilesystemPath(w.workspace))).toEqual([{ source: resolveFilesystemPath(w.workspace), target: "/workspace", readOnly: false }]);
  });

  test("AC-2.1: a toolchainPaths entry, at step or root level, is a read-only mount at the same path", async () => {
    for (const engine of ENGINES) {
      for (const level of ["step", "root"]) {
        const fake = await fakes();
        let sdk = "";
        const w = await world({ engine, rootLists: (base) => { sdk = path.join(base, "grants", "sdk"); return level === "root" ? { toolchainPaths: [sdk] } : {}; } });
        await mkdir(sdk, { recursive: true });
        await w.run(level === "step" ? { settings: { toolchainPaths: [sdk] } } : {});
        const argv = (await fake.runs())[0]!;
        expect(mountsOf(argv).filter((mount) => mount.target === resolveFilesystemPath(sdk))).toEqual([{ ...same(sdk), readOnly: true }]);
        expect(values(argv, "--volume")).toContain(`${resolveFilesystemPath(sdk)}:${resolveFilesystemPath(sdk)}:ro`);
      }
    }
  });

  test("AC-2.2: a toolchain path that cannot be mounted fails like the Bubblewrap launch and starts nothing", async () => {
    const fake = await fakes();
    const w = await world();
    const missing = path.join(w.base, "grants", "no-sdk");
    const regular = path.join(w.base, "grants", "file.txt");
    await grantDir(w.base);
    await writeFile(regular, "x");
    for (const declared of [missing, regular]) {
      const message = await refused(w, fake, { settings: { toolchainPaths: [declared] } }, `agent toolchain path cannot be mounted: ${declared}`);
      expect(message).toEndWith(`agent toolchain path cannot be mounted: ${declared}`);
    }
  });

  test("AC-2.2: a toolchain path equal to or enclosing the working folder is refused with the Bubblewrap message", async () => {
    const fake = await fakes();
    const w = await world();
    for (const declared of [w.workspace, path.dirname(w.workspace)]) {
      const expected = oracle(w, { settings: { toolchainPaths: [declared] } });
      expect(await refused(w, fake, { settings: { toolchainPaths: [declared] } }, expected)).toEndWith(expected);
    }
  });

  test("AC-3.2: a declared file that is also the script gets one mount at its container path", async () => {
    const fake = await fakes();
    const w = await world();
    const inside = path.join(w.workspace, "job.ts");
    await writeFile(inside, "x");
    await w.run({ script: inside, readableFiles: [inside] });
    const mounts = mountsOf((await fake.runs())[0]!);
    expect(mounts.filter((mount) => mount.target === "/workspace/job.ts")).toHaveLength(1);
    expect(new Set(mounts.map((mount) => mount.target)).size).toBe(mounts.length);
  });

  test("AC-3.1: a readableFiles entry is an exact read-only file mount and its folder is not mounted", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      const w = await world({ engine });
      const docs = await grantDir(w.base, "docs");
      const notes = path.join(docs, "notes.txt");
      await writeFile(notes, "n");
      await writeFile(path.join(docs, "other.txt"), "o");
      await w.run({ readableFiles: [notes] });
      let mounts = mountsOf((await fake.runs())[0]!);
      expect(mounts).toContainEqual({ ...same(notes), readOnly: true });
      const folderOrAncestor = (value: string) => [resolveFilesystemPath(docs), path.dirname(resolveFilesystemPath(docs)), w.base, "/"].some((entry) => value === entry);
      expect(mounts.some((mount) => folderOrAncestor(mount.source) || folderOrAncestor(mount.target))).toBe(false);
      // A relative entry is resolved against the working folder.
      await w.run({ readableFiles: [path.relative(w.workspace, notes)] });
      mounts = mountsOf((await fake.runs())[1]!);
      expect(mounts).toContainEqual({ ...same(notes), readOnly: true });
    }
  });

  test("AC-3.2: a declared file in the working folder is read-only at its /workspace path, a symlinked one mounts its canonical path", async () => {
    const fake = await fakes();
    const w = await world();
    await mkdir(path.join(w.workspace, "data"));
    const seed = path.join(w.workspace, "data", "seed.txt");
    await writeFile(seed, "s");
    await w.run({ readableFiles: [seed] });
    let mounts = mountsOf((await fake.runs())[0]!);
    expect(mounts).toContainEqual({ source: resolveFilesystemPath(seed), target: "/workspace/data/seed.txt", readOnly: true });
    expect(mounts.filter((mount) => mount.target === "/workspace")).toHaveLength(1);

    const docs = await grantDir(w.base, "real");
    const real = path.join(docs, "seed.txt");
    await writeFile(real, "s");
    const link = path.join(w.base, "grants", "seed-link");
    await symlink(real, link);
    await w.run({ readableFiles: [link] });
    mounts = mountsOf((await fake.runs())[1]!);
    expect(mounts).toContainEqual({ ...same(real), readOnly: true });
    expect(mounts.some((mount) => mount.source === link || mount.target === link)).toBe(false);
  });

  test("AC-3.3: a declared file that is missing or a directory fails setup with the Bubblewrap message", async () => {
    const fake = await fakes();
    const w = await world();
    const directory = await grantDir(w.base, "dir");
    const missing = path.join(w.base, "grants", "missing.json");
    await refused(w, fake, { readableFiles: [missing] }, /script declared file does not exist: .*missing\.json/);
    await refused(w, fake, { readableFiles: [directory] }, /script declared file is not a regular file: .*/);
  });

  test("AC-4.1: grants that expose a protected service location fail with the Bubblewrap launch's message", async () => {
    const fake = await fakes();
    const w = await world();
    const { settings } = w.config;
    for (const directory of [path.dirname(settings.database), settings.logs, settings.artifacts]) await mkdir(directory, { recursive: true });
    await writeFile(path.join(settings.artifacts, "secret.txt"), "s");
    const link = path.join(w.base, "grants", "into-logs");
    await grantDir(w.base);
    await symlink(settings.logs, link);
    const rows: Array<{ step: Record<string, unknown>; grants: { settings?: Record<string, string[]>; readableFiles?: string[] }; pattern: RegExp }> = [
      { step: { settings: { writableRoots: [path.dirname(settings.database)] } }, grants: { settings: { writableRoots: [path.dirname(settings.database)] } }, pattern: /script writable root ".*" would expose the protected service location / },
      { step: { settings: { writableRoots: [settings.logs] } }, grants: { settings: { writableRoots: [settings.logs] } }, pattern: /script writable root ".*" would expose the protected service location / },
      { step: { settings: { toolchainPaths: [settings.logs] } }, grants: { settings: { toolchainPaths: [settings.logs] } }, pattern: /script toolchain path ".*" would expose the protected service location / },
      { step: { settings: { toolchainPaths: [w.base] } }, grants: { settings: { toolchainPaths: [w.base] } }, pattern: /script toolchain path ".*" would expose the protected service location / },
      { step: { readableFiles: [path.join(settings.artifacts, "secret.txt")] }, grants: { readableFiles: [path.join(settings.artifacts, "secret.txt")] }, pattern: /script declared file ".*" would expose the protected service location / },
      { step: { settings: { writableRoots: [link] } }, grants: { settings: { writableRoots: [link] } }, pattern: /\(resolves to .*\) would expose the protected service location / },
    ];
    for (const row of rows) {
      const message = await refused(w, fake, row.step, row.pattern);
      expect(message).toEndWith(oracle(w, row.grants));
    }
  });

  test("AC-4.2: the configuration folder is refused as a directory grant, an exact file from it is allowed", async () => {
    const fake = await fakes();
    const w = await world();
    const root = resolveFilesystemPath(w.config.root);
    const inside = path.join(root, "tools");
    await mkdir(inside, { recursive: true });
    const notes = path.join(root, "notes.txt");
    await writeFile(notes, "n");
    for (const [step, grants, pattern] of [
      // Under host /tmp (as on CI) the host /tmp guard, which both launches share, refuses the root first.
      [{ settings: { writableRoots: [root] } }, { settings: { writableRoots: [root] } }, root.startsWith("/tmp/") ? /agent writable root must not be host \/tmp: / : /script writable root ".*" would expose the configuration folder /],
      [{ settings: { toolchainPaths: [inside] } }, { settings: { toolchainPaths: [inside] } }, /script toolchain path ".*" would expose the configuration folder /],
    ] as const) {
      const message = await refused(w, fake, step, pattern);
      expect(message).toEndWith(oracle(w, grants));
    }
    expect(output(await w.run({ readableFiles: [notes] })).passed).toBe(true);
    const mounts = mountsOf((await fake.runs())[0]!);
    expect(mounts).toContainEqual({ ...same(notes), readOnly: true });
    expect(mounts.some((mount) => mount.source === root || mount.target === root || mount.source === inside)).toBe(false);
  });

  test("AC-4.3: a grant that would replace a fixed system location, or the host /tmp, is refused", async () => {
    const fake = await fakes();
    const w = await world();
    for (const [step, grants] of [
      [{ settings: { toolchainPaths: ["/"] } }, { settings: { toolchainPaths: ["/"] } }],
      [{ settings: { writableRoots: ["/tmp"] } }, { settings: { writableRoots: ["/tmp"] } }],
      [{ settings: { toolchainPaths: ["/usr"] } }, { settings: { toolchainPaths: ["/usr"] } }],
    ] as const) {
      const message = await refused(w, fake, step, /would replace a fixed mount of the sandbox|agent writable root must not be host \/tmp: \/tmp/);
      expect(message).toEndWith(oracle(w, grants));
    }
  });

  test("AC-4.4: a refused grant is an infrastructure error without fallback, and the same step runs once the grant is removed", async () => {
    const fake = await fakes();
    const w = await world();
    const logs = w.config.settings.logs;
    await mkdir(logs, { recursive: true });
    await refused(w, fake, { settings: { writableRoots: [logs] } }, /would expose the protected service location/);
    expect(existsSync(path.join(w.workspace, "ran"))).toBe(false);
    expect(output(await w.run()).passed).toBe(true);
  });

  const homeProbe = `home=$(for a in "$@"; do case "$a" in *:/conveyor/home) echo "\${a%%:*}";; esac; done)
[ -e "$home/marker" ] && echo present >> "${"$"}{0%/*}/home-seen" || echo absent >> "$(dirname "$STDIN")/home-seen"
echo "$home" >> "$(dirname "$STDIN")/home-dirs"
touch "$home/marker"; echo '{"outcome":"success","summary":"ok"}'`;

  test("AC-5.1 and AC-5.2: a file written to HOME never reaches the next run, nor does a stale one of a crashed run", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes(ENGINES, ["touch", "dirname"]);
      await fake.behave(homeProbe);
      const w = await world({ engine });
      const key = createHash("sha256").update("key-1").digest("hex").slice(0, 12);
      const stale = path.join(w.config.settings.artifacts, `script-${key}`, "home");
      await mkdir(stale, { recursive: true });
      await writeFile(path.join(stale, "stale.txt"), "x");
      await fake.behave(`${homeProbe}\n[ -e "$home/stale.txt" ] && echo stale >> "$(dirname "$STDIN")/home-seen"`);
      await w.run({}, { key: "key-1" });
      await w.run({}, { key: "key-1" });
      await w.run({}, { key: "key-2" });
      expect((await readFile(path.join(fake.dir, "home-seen"), "utf8")).trim().split("\n")).toEqual(["absent", "absent", "absent"]);
      for (const home of (await readFile(path.join(fake.dir, "home-dirs"), "utf8")).trim().split("\n")) expect(existsSync(home)).toBe(false);
      await rm(path.join(fake.dir, "home-seen"));
      await rm(path.join(fake.dir, "home-dirs"));
      // Two runs alive at once do not share a HOME.
      await fake.behave(`${homeProbe}\nsleep 1`);
      await Promise.all([w.run({}, { key: "p1" }), w.run({}, { key: "p2" })]);
      const homes = (await readFile(path.join(fake.dir, "home-dirs"), "utf8")).trim().split("\n");
      expect(new Set(homes).size).toBe(2);
    }
  });

  test("AC-6.1: with no grants the container has exactly the working folder, script, private home and scratch", async () => {
    for (const engine of ENGINES) {
      for (const noWorkspace of [false, true]) {
        const fake = await fakes();
        const w = await world({ engine, noWorkspace });
        await w.run();
        const argv = (await fake.runs())[0]!;
        const mounts = mountsOf(argv);
        const artifacts = resolveFilesystemPath(w.config.settings.artifacts);
        expect(mounts).toHaveLength(4);
        expect(mounts.map((mount) => mount.target).sort()).toEqual(["/conveyor/home", "/conveyor/scratch", "/conveyor/script/job.ts", "/workspace"]);
        expect(mounts.find((mount) => mount.target === "/workspace")).toEqual({ source: resolveFilesystemPath(noWorkspace ? w.repository : w.workspace), target: "/workspace", readOnly: false });
        for (const target of ["/conveyor/home", "/conveyor/scratch"]) expect(mounts.find((mount) => mount.target === target)!.source.startsWith(`${artifacts}/script-`)).toBe(true);
        expect(argv.some((argument) => ["--mount", "--tmpfs", "--device", "--volumes-from", "--privileged"].includes(argument))).toBe(false);
        expect(argv.join(" ")).not.toMatch(/--net(work)?[= ]host/);
      }
    }
  });

  test("AC-6.2: with all three kinds of grant the mounts are the base four plus the grants, nothing else", async () => {
    const fake = await fakes();
    let root = "";
    const w = await world({ rootLists: (base) => { root = path.join(base, "grants", "r"); return { writableRoots: [root] }; } });
    const [writable, toolchain, docs] = await Promise.all([grantDir(w.base, "w"), grantDir(w.base, "t"), grantDir(w.base, "docs")]);
    await mkdir(root, { recursive: true });
    const file = path.join(docs, "f.txt");
    await writeFile(file, "f");
    await w.run({ settings: { writableRoots: [writable], toolchainPaths: [toolchain] }, readableFiles: [file] });
    const mounts = mountsOf((await fake.runs())[0]!);
    const grants = [{ ...same(writable), readOnly: false }, { ...same(root), readOnly: false }, { ...same(toolchain), readOnly: true }, { ...same(file), readOnly: true }];
    expect(mounts).toHaveLength(8);
    for (const grant of grants) expect(mounts).toContainEqual(grant);
    const ancestors = [path.join(w.base, "grants"), w.base, "/", resolveFilesystemPath(docs)];
    expect(mounts.some((mount) => ancestors.includes(mount.source) || ancestors.includes(mount.target))).toBe(false);
  });

  test("AC-6.3: protected files in the working folder stay masked and are the only mounts besides the base and the grants", async () => {
    const fake = await fakes();
    const w = await world({ noWorkspace: true });
    // A protected location that is a file inside the working folder: a credential file named by the service's environment.
    const hidden = path.join(w.repository, "credentials.json");
    await writeFile(hidden, "secret");
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = hidden;
    cleanups.push(() => { if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved; });
    const sdk = await grantDir(w.base, "sdk");
    await w.run({ settings: { toolchainPaths: [sdk] } });
    const mounts = mountsOf((await fake.runs())[0]!);
    expect(mounts).toHaveLength(6);
    expect(mounts).toContainEqual({ source: "/dev/null", target: "/workspace/credentials.json", readOnly: true });
    expect(mounts).toContainEqual({ ...same(sdk), readOnly: true });
  });
});


describe("the run network of a container", () => {
  const POLICY = { httpsHosts: ["api.example.com"] };
  const SERVICES = {
    httpsHosts: ["api.example.com"],
    localServices: [
      { name: "db", endpoint: "127.0.0.1:3128", tcp: "127.0.0.1:59990", environment: { DB_URL: "tcp://127.0.0.1:3128" } },
      { name: "cache", endpoint: "127.0.0.1:3130", tcp: "127.0.0.1:59991", environment: {} },
    ],
  };
  const HOST_ROUTES = /--net(work)?[= ]host|--pid[= ]host|--privileged|--cap-add|--publish|--add-host|host-gateway|host\.docker\.internal|docker\.sock|(^| )-p /;

  test("AC-1.1: without agentEgress the container has no network at all and no route to the host, and no holder starts", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      expect(output(await (await world({ engine })).run()).passed).toBe(true);
      const runs = await fake.runs();
      expect(runs).toHaveLength(1);
      expect(runs[0]!.join(" ")).not.toMatch(HOST_ROUTES);
      expect(valueOf(runs[0]!, "--network")).toBe("none");
      expect(await fake.holders()).toEqual([]);
    }
  });

  test("AC-1.3 and AC-2.2: with a policy the script joins its holder's namespace, and nothing the engine starts joins the host's", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      expect(output(await (await world({ engine, agentEgress: POLICY })).run()).passed).toBe(true);
      const [script] = await fake.runs();
      const [holder] = await fake.holders();
      expect(await fake.holders()).toHaveLength(1);
      for (const argv of [script!, holder!]) expect(argv.join(" ")).not.toMatch(HOST_ROUTES);
      expect(valueOf(holder!, "--network")).toBe("none");
      expect(valueOf(script!, "--network")).toBe(`container:${valueOf(holder!, "--name")}`);
      expect(valueOf(script!, "--network")).not.toMatch(/^(host|bridge)$/);
      // The holder is gone when the step ends.
      expect(fake.containers()).toEqual([]);
      expect((await fake.calls()).some((call) => /rm --force (--time 0 )?conveyor-net-/.test(call))).toBe(true);
    }
  });

  test("AC-6.5: the script's container mounts nothing of Conveyor; only the holder gets the executable, read-only", async () => {
    const fake = await fakes();
    const w = await world({ agentEgress: POLICY });
    await w.run();
    const [script] = await fake.runs();
    const [holder] = await fake.holders();
    const checkout = path.resolve(import.meta.dir, "../..");
    const targets = mountsOf(script!).map((mount) => mount.target);
    expect(mountsOf(script!).some((mount) => mount.source === resolveFilesystemPath(process.execPath) || mount.source.startsWith(`${checkout}/`))).toBe(false);
    expect(targets.sort()).toEqual(["/conveyor/home", "/conveyor/scratch", "/conveyor/script/job.ts", "/workspace"]);
    const held = mountsOf(holder!);
    expect(held).toContainEqual({ source: resolveFilesystemPath(process.execPath), target: "/conveyor-bridge", readOnly: true });
    expect(held.every((mount) => mount.readOnly)).toBe(true);
    expect(held).toHaveLength(2);
  });

  test("AC-5.1: the script's proxy variables are the shared builder's, with and without declared services shifting the proxy port", async () => {
    for (const engine of ENGINES) {
      for (const [egress, ports] of [[POLICY, []], [SERVICES, [3128, 3130]]] as const) {
        const fake = await fakes();
        await (await world({ engine, agentEgress: egress })).run();
        const env = await fake.env();
        const expected = dataProxyEndpoint(ports).env;
        for (const name of PROXY_VARIABLES) expect(env[name], `${engine} ${name}`).toBe(expected[name]!);
        expect(env.HTTPS_PROXY).toBe(`http://127.0.0.1:${ports.length ? 3132 : 3128}`);
        expect(JSON.stringify(env)).not.toContain("conveyor:");
        if (ports.length) expect(env.DB_URL).toBe("tcp://127.0.0.1:3128");
      }
    }
  });

  test("AC-4.4: a policy asking for loopback MCP gives the script no MCP variable and no extra route", async () => {
    const fake = await fakes();
    await (await world({ agentEgress: { ...POLICY, allowLoopbackMcp: true } })).run();
    const env = await fake.env();
    expect(Object.keys(env).filter((name) => /mcp|relay|token/i.test(name))).toEqual([]);
    const [holder] = await fake.holders();
    expect(holder!.join(" ")).not.toMatch(/mcp|relay|control/i);
  });

  test("AC-5.3: without a policy no proxy variable has a value, and podman does not inject its own", async () => {
    // The test host may itself sit behind a proxy that its environment names: that is configured input, not a network.
    const inherited = Object.fromEntries(PROXY_VARIABLES.map((name) => [name, process.env[name]]));
    for (const name of PROXY_VARIABLES) delete process.env[name];
    cleanups.push(() => { for (const [name, value] of Object.entries(inherited)) if (value !== undefined) process.env[name] = value; });
    for (const engine of ENGINES) {
      const fake = await fakes();
      await (await world({ engine })).run();
      const env = await fake.env();
      for (const name of PROXY_VARIABLES) expect(env[name] ?? "").toBe("");
      expect((await fake.runs())[0]!.includes("--http-proxy=false")).toBe(engine === "podman");
    }
  });

  test("AC-6.1: a declared service socket that is not a socket is an infrastructure error, and nothing runs", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      const trace = path.join(fake.dir, "bwrap-ran");
      await writeFile(path.join(fake.bin, "bwrap"), `#!/bin/sh\n: > "${trace}"\n`);
      await chmod(path.join(fake.bin, "bwrap"), 0o755);
      const w = await world({ engine });
      const notSocket = path.join(w.base, "not-a-socket");
      await writeFile(notSocket, "");
      const failing = await world({ engine, agentEgress: { httpsHosts: [], localServices: [{ name: "db", endpoint: "127.0.0.1:5432", socket: notSocket, environment: {} }] } });
      const error = await rejection(failing.run());
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toContain(`local service socket ${notSocket} is not a Unix socket`);
      expect(await fake.runs()).toEqual([]);
      expect(await fake.holders()).toEqual([]);
      expect(existsSync(path.join(failing.workspace, "ran"))).toBe(false);
      expect(existsSync(trace)).toBe(false);
      expect(readdirSync(failing.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
    }
  });

  test("AC-6.2: a holder that cannot start is an infrastructure error with no fallback, and the next attempt passes", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      await fake.flag("fail-network");
      const trace = path.join(fake.dir, "bwrap-ran");
      await writeFile(path.join(fake.bin, "bwrap"), `#!/bin/sh\n: > "${trace}"\n`);
      await chmod(path.join(fake.bin, "bwrap"), 0o755);
      const w = await world({ engine, agentEgress: POLICY });
      const error = await rejection(w.run());
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(error!.message).toContain("network setup refused");
      expect(await fake.runs()).toEqual([]);
      expect(existsSync(path.join(w.workspace, "ran"))).toBe(false);
      expect(existsSync(trace)).toBe(false);
      expect(fake.containers()).toEqual([]);
      expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
      await rm(path.join(fake.dir, "fail-network"));
      expect(output(await w.run()).passed).toBe(true);
    }
  });

  test("AC-6.2: a run interrupted while the holder starts never starts its script and leaves nothing behind", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      await fake.flag("slow-network");
      const w = await world({ engine, agentEgress: POLICY });
      const controller = new AbortController();
      const pending = w.run({}, { signal: controller.signal });
      const settled = rejection(pending);
      setTimeout(() => controller.abort(), 400);
      const error = await settled;
      expect(error).toBeInstanceOf(InfrastructureError);
      expect(await fake.runs()).toEqual([]);
      expect(existsSync(path.join(w.workspace, "ran"))).toBe(false);
      expect(fake.containers()).toEqual([]);
      expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
    }
  });

  test("AC-6.4: a script container that cannot start releases the holder and the run network, and the error is an infrastructure error", async () => {
    const fake = await fakes();
    await fake.behave(`echo "cannot start container" >&2; status=125`);
    const w = await world({ agentEgress: SERVICES });
    const error = await rejection(w.run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/could not start/);
    expect(fake.containers()).toEqual([]);
    expect(readdirSync(w.config.settings.artifacts).filter((entry) => entry.startsWith("script-"))).toEqual([]);
    await fake.behave(`echo '{"outcome":"success","summary":"ok"}'`);
    expect(output(await w.run()).passed).toBe(true);
  });
});

describe("package cache volume of a repository (#856)", () => {
  const cache = (target = "/cache/npm") => ({ repo: { packageCache: { target } } });
  const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
  const named = (argv: string[]) => mountsOf(argv).filter((mount) => !mount.source.startsWith("/"));

  test("AC-1.1: a repository with packageCache gets one writable named volume at the target, for both engines", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      const w = await world({ engine, repositories: cache() });
      expect(output(await w.run()).passed).toBe(true);
      const runs = await fake.runs();
      expect(runs).toHaveLength(1);
      const mounts = mountsOf(runs[0]!);
      const volumes = named(runs[0]!);
      expect(volumes).toHaveLength(1);
      expect(volumes[0]!.source).toMatch(NAME);
      expect(volumes[0]!.target).toBe("/cache/npm");
      expect(volumes[0]!.readOnly).toBe(false);
      expect(mounts.filter((mount) => mount.source.startsWith("/")).map((mount) => mount.target)).toEqual(["/workspace", "/conveyor/script/job.ts", "/conveyor/home", "/conveyor/scratch"]);
    }
  });

  test("AC-1.2: every containerized step of the repository gets the same volume, also with another step image", async () => {
    const fake = await fakes();
    const w = await world({ repositories: cache() });
    await w.run({}, { key: "k1" });
    await w.run({ settings: { image: { reference: "example.com/other:2" } } }, { key: "k2" });
    const runs = await fake.runs();
    expect(runs).toHaveLength(2);
    expect(runs[1]).toContain("example.com/other:2");
    const [first, second] = runs.map((argv) => named(argv));
    expect(first).toHaveLength(1);
    expect(second).toEqual(first);
  });

  test("AC-1.4: host and Bubblewrap steps ignore the setting and call no engine", async () => {
    const fake = await fakes(ENGINES, bwrapUnavailableReason() === null ? ["bwrap"] : []);
    const ok = path.join(fake.dir, "ok.ts");
    await writeFile(ok, 'console.log(JSON.stringify({ outcome: "success", summary: "ok" }));\n');
    const host = await world({ repositories: cache() });
    expect(output(await host.run({ script: ok, sandbox: false, interpreter: [process.execPath] })).summary).toBe("ok");
    expect(await fake.calls()).toEqual([]);
    expect(await fake.runs()).toEqual([]);
    if (bwrapUnavailableReason() === null) {
      const bubblewrap = await world({ repositories: cache(), image: false, engine: null });
      expect(output(await bubblewrap.run({ script: ok, interpreter: [process.execPath] })).summary).toBe("ok");
      expect(await fake.calls()).toEqual([]);
    }
  });

  test("AC-1.5: Conveyor sets no package-manager variable; a configured one passes through", async () => {
    const names = ["npm_config_cache", "NUGET_PACKAGES", "PUB_CACHE", "PIP_CACHE_DIR"];
    const fake = await fakes();
    await (await world({ repositories: cache() })).run({}, { key: "k1" });
    const environment = await fake.env(1);
    for (const name of names) expect(environment[name]).toBeUndefined();
    await (await world({ repositories: { repo: { packageCache: { target: "/cache/npm" }, environment: { npm_config_cache: "/cache/npm" } } } })).run({}, { key: "k2" });
    const configured = await fake.env(2);
    expect(configured.npm_config_cache).toBe("/cache/npm");
    for (const name of names.slice(1)) expect(configured[name]).toBeUndefined();
  });

  test("AC-2.1: a file one step writes under the target is in the next step, in another workspace", async () => {
    const fake = await fakes();
    await fake.behave(`printf warm > "$CACHE_DIR/pkg.txt"; echo '{"outcome":"success","summary":"wrote"}'`);
    expect(output(await (await world({ repositories: cache() })).run({}, { key: "k1" })).summary).toBe("wrote");
    expect(fake.containers()).toEqual([]);
    await fake.behave(`echo "{\\"outcome\\":\\"success\\",\\"summary\\":\\"$(cat "$CACHE_DIR/pkg.txt")\\"}"`);
    const second = await world({ repositories: cache() });
    expect(output(await second.run({}, { key: "k2" })).summary).toBe("warm");
    expect(fake.containers()).toEqual([]);
  });

  test("AC-3.1: two repositories get different names, each stable; the helper prepares the docker volume once per step", async () => {
    const fake = await fakes();
    const both = { alpha: { packageCache: { target: "/cache" } }, beta: { packageCache: { target: "/cache" } } };
    for (const [id, key] of [["alpha", "k1"], ["beta", "k2"], ["alpha", "k3"]] as const) await (await world({ repositoryId: id, repositories: both })).run({}, { key });
    const [a1, b, a2] = (await fake.runs()).map((argv) => named(argv));
    expect(a1).toHaveLength(1);
    expect(a1).toEqual(a2!);
    expect(b![0]!.source).not.toBe(a1![0]!.source);
    expect(b![0]!.target).toBe("/cache");
    // The ownership helper runs as root only to hand the cache folder over; it is not the step.
    const helpers = (await fake.calls()).filter((call) => / run .*--user 0:0 /.test(call));
    expect(helpers).toHaveLength(3);
    for (const helper of helpers) expect(helper).toMatch(/chown \d+:\d+ \/cache$/);
  });

  test("AC-3.3: one repository's cache is not visible to another", async () => {
    const fake = await fakes();
    const both = { alpha: { packageCache: { target: "/cache" } }, beta: { packageCache: { target: "/cache" } } };
    await fake.behave(`printf x > "$CACHE_DIR/secret"; echo '{"outcome":"success","summary":"w"}'`);
    await (await world({ repositoryId: "alpha", repositories: both })).run({}, { key: "k1" });
    await fake.behave(`echo "{\\"outcome\\":\\"success\\",\\"summary\\":\\"[$(ls "$CACHE_DIR")]\\"}"`);
    expect(output(await (await world({ repositoryId: "beta", repositories: both })).run({}, { key: "k2" })).summary).toBe("[]");
    expect(output(await (await world({ repositoryId: "alpha", repositories: both })).run({}, { key: "k3" })).summary).toBe("[secret]");
  });

  test("AC-4.1: without packageCache, or for a repository without it, no named volume is mounted and no volume command runs", async () => {
    for (const engine of ENGINES) {
      const fake = await fakes();
      await (await world({ engine })).run({}, { key: "k1" });
      await (await world({ engine, repositoryId: "beta", repositories: { alpha: { packageCache: { target: "/cache" } }, beta: {} } })).run({}, { key: "k2" });
      for (const argv of await fake.runs()) {
        expect(named(argv)).toEqual([]);
        expect(mountsOf(argv).map((mount) => mount.target)).toEqual(["/workspace", "/conveyor/script/job.ts", "/conveyor/home", "/conveyor/scratch"]);
      }
      expect((await fake.calls()).filter((call) => / volume |--user 0:0/.test(call))).toEqual([]);
    }
  });

  test("a docker volume that cannot be handed to the service user is an infrastructure error naming the volume", async () => {
    const fake = await fakes();
    await writeFile(path.join(fake.bin, "docker"), (await readFile(path.join(fake.bin, "docker"), "utf8")).replace(`*" --user 0:0 "*) exit 0`, `*" --user 0:0 "*) echo "chown: not permitted" >&2; exit 1`));
    const error = await rejection((await world({ repositories: cache() })).run());
    expect(error).toBeInstanceOf(InfrastructureError);
    expect(error!.message).toMatch(/package cache volume conveyor-cache-\w+ could not be prepared.*not permitted/);
    expect(await fake.runs()).toEqual([]);
  });
});
