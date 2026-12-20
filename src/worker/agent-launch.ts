// The launch of an agent run on this worker: the harness installed here, in a container of the run's image, through the
// same local launch as on the coordinator's host. Its model requests and its calls of Conveyor's tools go back to the
// coordinator, so nothing here ever holds a credential.

import { chmod, mkdir, realpath } from "node:fs/promises";
import path from "node:path";

import type { ExecutionBackend, PreparedExecution } from "../execution/types";
import { programPath } from "../isolation/agent-container";
import { OWNER_LABEL, runEngine } from "../isolation/container-launch";
import { prepareImage } from "../isolation/image-preparation";
import { selfCommand } from "../self";
import type { AgentSpec } from "./job-protocol";
import type { PrivateRoots } from "./private-files";
import { serveRoute, type Route } from "./run-routes";

const PROBE_MS = 60_000;

export interface AgentFolders {
  /** The job's private folder. */
  directory: string;
  workspace: string;
  /** The commits the job's repository borrows. */
  objects: string;
  roots: PrivateRoots;
  /** The received files, in the order of the specification. */
  files: readonly string[];
}

export interface AgentLaunchOptions {
  spec: AgentSpec;
  folders: AgentFolders;
  backend: Pick<ExecutionBackend, "agent">;
  /** The executable of the harness on this machine, or undefined when it is not installed. */
  harness: string | undefined;
  open: Parameters<typeof serveRoute>[0]["open"];
  owner: string;
  signal: AbortSignal;
}

const serviceEnvironment = () => Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** The commands, of those that are not on this machine, that the image does not have either. */
async function missingInImage(image: AgentSpec["image"], commands: readonly string[], owner: string): Promise<string[]> {
  if (commands.length === 0) return [];
  await prepareImage({ engine: "podman", ...image });
  const { code, stdout, stderr } = await runEngine("podman", [
    "run", "--rm", "--label", `${OWNER_LABEL}=${owner}`, "--network", "none", "--pull", "never", "--entrypoint", "", image.reference,
    "sh", "-c", 'for c; do command -v "$c" > /dev/null || echo "$c"; done', "sh", ...commands,
  ], serviceEnvironment(), PROBE_MS);
  if (code !== 0) throw new Error(`the image could not be asked for the run's commands: ${stderr.trim() || `exit ${code}`}`);
  return stdout.split("\n").filter(Boolean);
}

/** Writes a small program per command that starts it wherever it is; returns what neither this machine nor the image has. */
async function writePrograms(spec: AgentSpec, directory: string, owner: string): Promise<{ programs: { file: string; target: string }[]; runtime: string[]; missing: string[] }> {
  const [self, ...own] = selfCommand("").slice(0, -1) as [string, ...string[]];
  const found = new Map<string, string>();
  for (const command of new Set(Object.values(spec.programs))) {
    const here = Bun.which(command, { PATH: process.env.PATH ?? "" });
    if (here) found.set(command, await realpath(here));
  }
  const commands = new Map([["conveyor", [self, ...own]], ...Object.entries(spec.programs).map(([name, command]) => [name, [found.get(command) ?? command]] as [string, string[]])]);
  await mkdir(directory, { mode: 0o700 });
  const programs = await Promise.all([...commands].map(async ([name, argv]) => {
    const file = path.join(directory, name);
    await Bun.write(file, `#!/bin/sh\nexec ${argv.map(quote).join(" ")} "$@"\n`);
    await chmod(file, 0o755);
    return { file, target: programPath(name) };
  }));
  const missing = await missingInImage(spec.image, [...new Set(Object.values(spec.programs))].filter((command) => !found.has(command)), owner);
  return { programs, runtime: [self, ...found.values()], missing };
}

/** Sets the run up without starting the harness. */
export async function prepareAgentRun(options: AgentLaunchOptions): Promise<PreparedExecution | { missing: string[] }> {
  const { spec, folders, harness, owner, signal } = options;
  if (!harness) throw new Error(`the harness ${spec.harness} is not installed on this worker`);
  const { programs, runtime, missing } = await writePrograms(spec, path.join(folders.directory, "bin"), owner);
  if (missing.length > 0) return { missing };
  const network = path.join(folders.directory, "net");
  const scratch = path.join(folders.directory, "scratch");
  const empty = spec.emptyFolders.map((target, index) => ({ folder: path.join(folders.directory, `empty-${index}`), target }));
  for (const directory of [network, scratch, ...empty.map(({ folder }) => folder)]) await mkdir(directory, { mode: 0o700 });
  const { home, result } = folders.roots;
  const targets = new Map([
    [home, spec.home], [scratch, spec.scratch], ...(result && spec.result ? [[result, spec.result] as const] : []),
    ...empty.map(({ folder, target }) => [folder, target] as const),
    ...folders.files.map((file, index) => [file, spec.files[index]!.target] as const), ...programs.map(({ file, target }) => [file, target] as const),
  ]);

  const routes: { close(): Promise<void> }[] = [];
  const serve = async (route: Route) => {
    const socketPath = path.join(network, route === "relay" ? "model.sock" : "mcp.sock");
    routes.push(await serveRoute({ socketPath, job: spec.job, route, open: options.open }));
    return socketPath;
  };
  const closeRoutes = async () => { await Promise.all(routes.splice(0).map((route) => route.close())); };
  try {
    const mcp = spec.mcpPort === null ? undefined : { port: spec.mcpPort, socket: await serve("mcp") };
    const relay = spec.relay ? { ...spec.relay, socket: await serve("relay") } : undefined;
    const prepared = await options.backend.agent({
      filesystem: {
        command: harness, env: { PATH: process.env.PATH ?? "" }, workspace: folders.workspace, artifacts: folders.directory, home, scratch,
        ...(result ? { resultDirectory: result } : {}), ...(spec.releaseManifest ? { releaseManifest: spec.releaseManifest } : {}),
        writable: spec.writable ? [folders.workspace, ...empty.map(({ folder }) => folder)] : [], writableGit: spec.writable,
        readable: [...folders.files, ...programs.map(({ file }) => file), folders.objects], runtime,
      },
      directory: network,
      network: { httpsHosts: spec.httpsHosts, controlPlaneHosts: spec.controlPlaneHosts, ...(mcp ? { mcp } : {}), ...(relay ? { relay } : {}) },
      // The worker names every mount itself; a service with state of its own does not run here.
      container: { engine: "podman", image: spec.image, graceMs: spec.graceMs, stateLocations: [], signal, owner, resources: spec.resources, targets },
      stopDescendants: true,
      launch: ({ command }) => ({ argv: [command, ...spec.arguments], environment: spec.environment }),
    });
    return { ...prepared, close: async () => { try { await prepared.close(); } finally { await closeRoutes(); } } };
  } catch (error) {
    await closeRoutes();
    throw error;
  }
}
