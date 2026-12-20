import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { shortTemporaryDirectory } from "./short-temporary-directory";

export const ENGINES = ["docker", "podman"] as const;
export type Engine = (typeof ENGINES)[number];
export const HOST = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
export const IMAGE = "example.com/app:1";

/** What a harness's result looks like for Claude Code's stream-json output. */
export const CLAUDE_RESULT = JSON.stringify({ type: "result", session_id: "s1", structured_output: { version: 1, outcome: "success", status: "done", summary: "in a container", reason: null, metrics: {}, artifacts: [] }, usage: {} });

/**
 * A fake docker and podman. Every call is logged; `run` records its argv (one argument per line) and stdin, registers
 * its container by name and answers like `run.sh` says (default: a Claude Code result); a holder run (the run network)
 * is recorded apart and stays until its stdin closes. Switches are files in the directory: fail-pull, fail-inspect,
 * fail-network, slow-network, rm-fails, rm-hangs, rootless-docker, fail-run-once.
 */
const script = (dir: string, engine: string) => `#!/bin/sh
echo "${engine} $*" >> "${dir}/calls.log"
[ "$1" = "--runtime" ] && shift 2
case "$1" in
  info) if [ -f "${dir}/rootless-docker" ]; then echo '["name=seccomp,profile=builtin","name=rootless"]'; else echo '["name=seccomp,profile=builtin"]'; fi; exit 0 ;;
  image) [ -f "${dir}/fail-inspect" ] && { echo "no such image" >&2; exit 1; }; echo "${HOST}"; exit 0 ;;
  pull)
    [ -f "${dir}/fail-pull" ] && { echo "no matching manifest" >&2; exit 1; }
    exit 0 ;;
  rm)
    shift; [ "$1" = "--force" ] && shift; [ "$1" = "--time" ] && shift 2
    [ -f "${dir}/rm-fails" ] && { echo "device busy" >&2; exit 1; }
    [ -f "${dir}/rm-hangs" ] && exec sleep 30
    [ -e "${dir}/containers/$1" ] || { echo "Error: No such container: $1" >&2; exit 1; }
    rm -f "${dir}/containers/$1"; exit 0 ;;
  run)
    previous=""; holder=""
    for argument in "$@"; do
      case "$previous$argument" in --nameconveyor-net-*) holder="$argument" ;; esac
      previous="$argument"
    done
    if [ -n "$holder" ]; then
      printf '%s\\n' "$@" > "${dir}/holder-$holder"
      echo "$holder" >> "${dir}/holders.log"
      [ -f "${dir}/fail-network" ] && { echo "network setup refused" >&2; exit 1; }
      mkdir -p "${dir}/containers"; : > "${dir}/containers/$holder"
      [ -f "${dir}/slow-network" ] && sleep 5
      echo conveyor-bridge-ready
      cat > /dev/null
      rm -f "${dir}/containers/$holder"; exit 0
    fi
    echo RUN >> "${dir}/runs.log"
    name=""; envfile=""; mcp=""
    for argument in "$@"; do
      printf '%s\\n' "$argument" >> "${dir}/runs.log"
      [ "$envfile" = "next" ] && envfile="$argument"
      [ "$argument" = "--env-file" ] && envfile="next"
      [ "$mcp" = "next" ] && mcp="$argument"
      [ "$argument" = "--mcp-config" ] && mcp="next"
      [ "$name" = "next" ] && name="$argument"
      [ "$argument" = "--name" ] && name="next"
    done
    count=$(grep -c '^RUN$' "${dir}/runs.log")
    [ -n "$envfile" ] && cat "$envfile" > "${dir}/env-$count"
    [ -n "$mcp" ] && [ -f "$mcp" ] && cat "$mcp" > "${dir}/mcp-$count"
    mkdir -p "${dir}/containers"; : > "${dir}/containers/$name"
    if [ -f "${dir}/fail-run-once" ]; then rm "${dir}/fail-run-once"; echo "cannot start" >&2; rm -f "${dir}/containers/$name"; exit 125; fi
    cat > "${dir}/stdin-$count"
    status=0
    if [ -f "${dir}/run.sh" ]; then . "${dir}/run.sh"; else cat "${dir}/result.json"; fi
    rm -f "${dir}/containers/$name"
    exit $status ;;
esac
exit 2
`;

/** A PATH that holds only the fake engines (and a few tools); `bwrap` too when `bubblewrap` is true: it logs and fails. */
export async function fakeEngines(cleanups: Array<() => Promise<unknown> | unknown>, options: { bubblewrap?: boolean; result?: string | undefined } = {}) {
  const dir = await shortTemporaryDirectory("cv-eng-", { visibleInSandbox: true });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  for (const engine of ENGINES) {
    await writeFile(path.join(bin, engine), script(dir, engine));
    await chmod(path.join(bin, engine), 0o755);
  }
  const original = process.env.PATH ?? "";
  for (const tool of ["sh", "grep", "cat", "rm", "mkdir", "sleep", "env", "bash", "git", "touch", "bun"]) {
    const found = Bun.which(tool, { PATH: original });
    if (found) await symlink(found, path.join(bin, tool));
  }
  if (options.bubblewrap !== false) {
    await writeFile(path.join(bin, "bwrap"), `#!/bin/sh\necho "$*" >> "${dir}/bwrap.log"\nexit 1\n`);
    await chmod(path.join(bin, "bwrap"), 0o755);
  }
  await writeFile(path.join(dir, "result.json"), options.result ?? CLAUDE_RESULT);
  process.env.PATH = bin;
  cleanups.push(() => { process.env.PATH = original; });
  const read = async (name: string) => ((await Bun.file(path.join(dir, name)).exists()) ? readFile(path.join(dir, name), "utf8") : "");
  return {
    dir, bin,
    calls: async () => (await read("calls.log")).split("\n").filter(Boolean),
    /** The argv of each harness `run`. */
    runs: async () => (await read("runs.log")).split("RUN\n").filter(Boolean).map((block) => block.split("\n").slice(0, -1)),
    stdin: async (n = 1) => read(`stdin-${n}`),
    /** The environment file the engine was given for the nth harness run. */
    env: async (n = 1) => Object.fromEntries((await read(`env-${n}`)).split("\n").filter(Boolean).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])),
    /** The MCP configuration file the nth harness run was given (`--mcp-config <file>`), read while the run lived. */
    mcpConfig: async (n = 1) => JSON.parse(await read(`mcp-${n}`) || "null") as { mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> } | null,
    holders: async () => Promise.all((await read("holders.log")).split("\n").filter(Boolean).map(async (name) => (await read(`holder-${name}`)).split("\n").slice(0, -1))),
    bwrap: () => read("bwrap.log"),
    containers: () => (existsSync(path.join(dir, "containers")) ? readdirSync(path.join(dir, "containers")) : []),
    behave: (shell: string) => writeFile(path.join(dir, "run.sh"), shell),
    flag: (name: string) => writeFile(path.join(dir, name), ""),
  };
}

export const values = (argv: readonly string[], flag: string) => argv.flatMap((argument, index) => (argument === flag ? [argv[index + 1]!] : []));
export const valueOf = (argv: readonly string[], flag: string) => values(argv, flag)[0] ?? argv.find((argument) => argument.startsWith(`${flag}=`))?.slice(flag.length + 1);
export const mountsOf = (argv: readonly string[]) => values(argv, "--volume").map((value) => { const [source, target, mode] = value.split(":"); return { source: source!, target: target!, readOnly: mode === "ro" }; });
/** The holder's bridge specification: its last argument is the JSON of the forwards. */
export const forwardsOf = (holder: readonly string[]): Array<{ port: number; socket: string }> => JSON.parse(holder.at(-1)!).forwards;
