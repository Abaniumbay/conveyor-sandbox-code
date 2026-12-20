import { accessSync, constants, existsSync, statSync } from "node:fs";
import path from "node:path";

import { resolveFilesystemPath } from "../core/paths";
import { agentFilesystemPlan, type AgentFilesystemOptions, type AgentFilesystemPlan, type SandboxedCommand } from "./sandbox";
import { overlaps } from "./toolchain-paths";

/** What a native script step may see in its otherwise empty mount namespace. Every path is already resolved by the caller. */
export interface ScriptFilesystemOptions {
  /** The configured interpreter and its leading arguments; the first entry is an absolute executable or a name on `env.PATH`. */
  interpreter: readonly string[];
  /** The exact script file, absolute; only this file is mounted, never its folder. */
  script: string;
  /** The script's environment. `HOME` and `TMPDIR` are always the private home and scratch directories. */
  env: Record<string, string>;
  /** The active workspace; it wins over `repository` and is the working directory. */
  workspace?: string;
  /** The repository folder, the working directory when there is no workspace. */
  repository?: string;
  artifacts: string;
  home: string;
  scratch: string;
  writable?: readonly string[];
  readable?: readonly string[];
  /** Explicitly declared auxiliary files, absolute, mounted read-only as exact files. A missing one or a directory fails. */
  readableFiles?: readonly string[];
  toolchain?: readonly string[];
  runtime?: readonly string[];
  /**
   * Service state no mount may expose, compared by canonical path. A mount that equals, contains or lies
   * inside one fails setup. The working folder alone may contain protected files; they are masked. The caller
   * leaves the working folder itself out of this list.
   */
  protectedLocations?: readonly string[];
  /**
   * Folders holding Conveyor configuration documents. No directory mount (working folder, writable, readable
   * or toolchain root) may equal, contain or lie inside one; only exact files (the script and declared files)
   * are mounted from it.
   */
  configurationFolders?: readonly string[];
  /** Skips the working folder's existence and its overlap with the configuration folders and protected locations. */
  skipWorkingFolderChecks?: boolean;
  /** Validates only: the working folder and the private directories need not exist, nothing is created. */
  validateOnly?: boolean;
}

/** The filesystem plan plus the command line to run inside it. */
export interface ScriptFilesystemPlan extends AgentFilesystemPlan {
  /** The resolved interpreter, its arguments and the canonical script path. */
  argv: string[];
  /** The host's bubblewrap. */
  bubblewrap: string;
}

/** Mount points of the empty root the plan builds; no grant may replace them. */
const RESERVED = ["/tmp", "/usr", "/dev", "/proc"];

/** The first executable regular file named by `command`, canonical; a name is searched on `searchPath`. */
function resolveInterpreter(command: string, searchPath: string | undefined): string | undefined {
  const usable = (candidate: string): string | undefined => {
    try {
      const real = resolveFilesystemPath(candidate);
      if (!statSync(real).isFile()) return undefined;
      accessSync(real, constants.X_OK);
      return real;
    } catch {
      return undefined;
    }
  };
  if (path.isAbsolute(command)) return usable(command);
  for (const directory of (searchPath ?? "").split(path.delimiter)) {
    const found = directory ? usable(path.join(directory, command)) : undefined;
    if (found) return found;
  }
  return undefined;
}

/** The guards every access grant of a script passes, shared by the Bubblewrap launch and the container launch so that both refuse the same grants with the same messages. */
export function scriptGrantGuards(input: { protectedLocations?: readonly string[] | undefined; configurationFolders?: readonly string[] | undefined }) {
  const locations = [...new Set((input.protectedLocations ?? []).map((location) => resolveFilesystemPath(location)))];
  const configuration = [...new Set((input.configurationFolders ?? []).map((location) => resolveFilesystemPath(location)))];
  const isDirectory = (real: string) => existsSync(real) && statSync(real).isDirectory();
  const via = (real: string, declared: string) => (real === path.resolve(declared) ? "" : ` (resolves to ${real})`);

  const reserve = (label: string, declared: string, real: string, writable: boolean) => {
    const conflict = real === "/" || RESERVED.includes(real) || (writable && real.startsWith("/usr/"));
    if (conflict) throw new Error(`script ${label} "${declared}"${via(real, declared)} would replace a fixed mount of the sandbox`);
  };
  /** The canonical source of an access grant, refused when it would expose a protected location. */
  const guard = (label: string, declared: string, writable = false): string => {
    const real = resolveFilesystemPath(declared);
    reserve(label, declared, real, writable);
    const clash = locations.find((location) => overlaps(real, location));
    if (clash) throw new Error(`script ${label} "${declared}"${via(real, declared)} would expose the protected service location ${clash}`);
    return real;
  };
  /** A directory mount also may not reach the configuration documents beside an exact script or asset. */
  const directory = (label: string, declared: string, writable = false): string => {
    const real = guard(label, declared, writable);
    const folder = isDirectory(real) ? configuration.find((location) => overlaps(real, location)) : undefined;
    if (folder) throw new Error(`script ${label} "${declared}"${via(real, declared)} would expose the configuration folder ${folder}`);
    return real;
  };

  const file = (label: string, declared: string): string => {
    if (!path.isAbsolute(declared)) throw new Error(`script ${label} must be an absolute path resolved by the caller: ${declared}`);
    const real = guard(label, declared);
    if (!existsSync(real)) throw new Error(`script ${label} does not exist: ${declared}`);
    if (!statSync(real).isFile()) throw new Error(`script ${label} is not a regular file: ${declared}`);
    return real;
  };
  return { locations, configuration, isDirectory, reserve, guard, directory, file };
}

function prepare(options: ScriptFilesystemOptions): { agent: AgentFilesystemOptions; argv: string[] } {
  const { locations, configuration, isDirectory, reserve, directory, file } = scriptGrantGuards(options);

  const declaredFolder = options.workspace || options.repository;
  if (!declaredFolder) throw new Error("script filesystem confinement requires a workspace or repository folder as the working folder");
  const folder = resolveFilesystemPath(declaredFolder);
  const skipFolder = options.skipWorkingFolderChecks === true;
  if (!skipFolder && !isDirectory(folder)) throw new Error(`script working folder does not exist: ${declaredFolder}`);
  reserve("working folder", declaredFolder, folder, false);
  const configurationClash = skipFolder ? undefined : configuration.find((location) => overlaps(folder, location));
  if (configurationClash) throw new Error(`script working folder "${declaredFolder}" would expose the configuration folder ${configurationClash}`);
  // Protected files inside the working folder are masked; anything else that overlaps it is refused.
  const hidden: string[] = [];
  for (const location of skipFolder ? [] : locations) {
    if (!overlaps(folder, location)) continue;
    const maskable = location.startsWith(`${folder}/`) && existsSync(location) && statSync(location).isFile();
    if (!maskable) throw new Error(`script working folder "${declaredFolder}" would expose the protected service location ${location}`);
    hidden.push(location);
  }

  const script = file("file", options.script);
  const readableFiles = (options.readableFiles ?? []).map((declared) => file("declared file", declared));
  const writable = (options.writable ?? []).map((declared) => (resolveFilesystemPath(declared) === folder ? folder : directory("writable root", declared, true)));
  const readable = (options.readable ?? []).map((declared) => directory("readable path", declared));
  const toolchain = (options.toolchain ?? []).map((declared) => directory("toolchain path", declared));

  const artifacts = resolveFilesystemPath(options.artifacts);
  const home = resolveFilesystemPath(options.home);
  const scratch = resolveFilesystemPath(options.scratch);
  for (const [label, real, declared] of [["artifacts directory", artifacts, options.artifacts], ["private home", home, options.home], ["scratch directory", scratch, options.scratch]] as const) {
    reserve(label, declared, real, true);
  }
  // A later read-only bind over an equal or enclosing directory would cover the earlier writable mount.
  const writableSet = [...writable, artifacts, home, scratch];
  readable.forEach((real, index) => {
    const covered = isDirectory(real) ? writableSet.find((location) => location === real || location.startsWith(`${real}/`)) : undefined;
    if (covered) throw new Error(`script readable path "${options.readable?.[index]}" would cover the writable path ${covered}`);
  });

  const [command, ...interpreterArguments] = options.interpreter;
  if (!command) throw new Error("script filesystem confinement requires an interpreter");
  const executable = resolveInterpreter(command, options.env.PATH);
  if (!executable) throw new Error(`cannot confine a command that is not installed: ${command} (searched PATH: ${options.env.PATH ?? "unset"}). Install it, or set the interpreter to an installed executable or an absolute path.`);

  const environment = { ...options.env, HOME: home, TMPDIR: scratch };
  const agent: AgentFilesystemOptions = {
    command: executable,
    env: environment,
    workspace: folder,
    ...(options.validateOnly ? { unprepared: true } : {}),
    artifacts,
    home,
    scratch,
    writable,
    readable: [...readable, ...readableFiles, script],
    hidden,
    toolchain,
    workingDirectory: folder,
    ...(options.runtime ? { runtime: options.runtime } : {}),
    script: {
      protectedLocations: [...locations, ...configuration],
      // Conveyor's own executable is mounted as one exact read-only file (it is the sandbox's network bridge), and a
      // standard install keeps it under ~/.local/share, which is protected. The folder around it stays refused.
      trusted: [folder, artifacts, home, scratch, script, resolveFilesystemPath(process.execPath), ...readableFiles, ...readable.filter((real) => !isDirectory(real))],
      readOnlyLast: [executable],
      environment,
    },
  };
  return { agent, argv: [executable, ...interpreterArguments, script] };
}

/**
 * The empty-root filesystem for a native script step: the agent plan with the script and declared files as
 * exact read-only mounts and every mount source checked against the protected service locations first.
 * Throws before any process can start. Wrap it with `sandboxCommand` for an egress launch.
 */
export function scriptFilesystemPlan(options: ScriptFilesystemOptions): ScriptFilesystemPlan {
  const { agent, argv } = prepare(options);
  const plan = agentFilesystemPlan(agent);
  return { mounts: plan.mounts, bubblewrap: plan.bubblewrap!, argv };
}

/**
 * The filesystem-only launch of a script. Bubblewrap is found on the service's own PATH and starts with an
 * empty environment; the script's environment is applied inside the namespace.
 */
export function scriptFilesystemCommand(options: ScriptFilesystemOptions): SandboxedCommand {
  const plan = scriptFilesystemPlan(options);
  return { argv: [plan.bubblewrap, "--unshare-pid", "--die-with-parent", ...plan.mounts, "--", ...plan.argv], env: {}, dataEnv: {} };
}
