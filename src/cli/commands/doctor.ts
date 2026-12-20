import { DEFAULT_RUN_ENVIRONMENT, resolveRunEnvironment, type EnvironmentSettings } from "../../isolation/run-environment";
import { access, constants, mkdtemp, rm, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { tmpdir } from "node:os";

import { ConfigError, loadConfig, type ConveyorConfig } from "../../config/load";
import { dashboardAccountCount } from "../../db/store";
import { scriptCommand } from "../../self";
import { publicRepositoryTrustPolicy } from "../../source/trust";
import { CALL_SOURCES } from "../../source/calls";
import type { GitHubCallReport } from "../../app/control-sources";
import { EXIT } from "../args";
import { imageSettingsSchema, type ImageSettings } from "../../config/image-settings";
import { isHarnessRunner, type McpServers, type RunnerConfig } from "../../config/schema";
import type { HarnessPlugin } from "../../core/plugins";
import { resolveMcpServers, stageAgents, type ResolvedMcpServer } from "../../config/mcp-servers";
import { probeAgentMcpServers } from "../../isolation/mcp-probe";
import { resolveRunAccess } from "../../config/run-access";
import { agentEgressFor } from "../../isolation/agent-egress";
import { protectedServiceLocations, resolveToolchainPaths } from "../../isolation/toolchain-paths";
import { resolveFilesystemPath } from "../../core/paths";
import { printJson, type Command, type CommandContext } from "../command";
import { inspectSandboxedScriptSteps } from "./config";
import { control, serviceRunning } from "../control-client";
import { autoUpgradeSummary } from "./service";
import { filesystemPressure, filesystemPressureDetail, type FilesystemMeasure, type FilesystemPressure } from "../filesystem-pressure";
import { DOCKER_IDENTITY_FIX, dockerIdentityProblem } from "../../isolation/container-launch";
import { hostPlatform, prepareImage } from "../../isolation/image-preparation";
import { redactSecrets } from "../../config/compose";
import { doctorItemSource, PLUGINS, type DoctorItemSource, type DoctorTransport } from "../plugins";

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
  /** What to do about a warning or failure. */
  fix?: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  filesystems: FilesystemPressure[];
}

export interface DoctorCommand {
  (argv: string[], timeoutMs?: number): Promise<{ code: number; output: string }>;
}

type ToolFinder = (command: string) => string | null;

export interface DoctorRuntime {
  /** Starts an agent's MCP servers inside its sandbox and returns those that did not answer. */
  probeMcp?: typeof probeAgentMcpServers;
  execute?: DoctorCommand;
  findTool?: ToolFinder;
  /** How long the container engine may take to answer `info`, in milliseconds. */
  containerProbeTimeoutMs?: number;
}

interface AgentSandboxConfig {
  agents: Record<string, { runner: string }>;
  runners: Record<string, RunnerConfig>;
  repositories: Record<string, { agentEgress?: object | undefined }>;
}

const run: DoctorCommand = async (argv, timeoutMs = 15_000) => {
  try {
    const child = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, output: `${stdout}${stderr}`.trim() };
  } catch (error) {
    return { code: 127, output: error instanceof Error ? error.message : String(error) };
  }
};

const findTool: ToolFinder = (command) => Bun.which(command);

function tool(name: string, command: string, install: string, find: ToolFinder = findTool): DoctorCheck | null {
  return find(command) ? null : { name, status: "fail", detail: `${command} is not on PATH`, fix: install };
}

/** The shipped plugin of a harness type, which supplies its runners' doctor check. */
function harnessPlugin(type: string): HarnessPlugin | undefined {
  return PLUGINS.find((plugin): plugin is HarnessPlugin => plugin.role === "harness" && plugin.type === type);
}

/** Whether any configured agent runs on a harness: every harness runs in Conveyor's bubblewrap sandbox. */
function agentSandboxConfigured(config: Pick<AgentSandboxConfig, "agents" | "runners">): boolean {
  return Object.values(config.agents).some((agent) => {
    const runner = config.runners[agent.runner];
    return runner !== undefined && isHarnessRunner(runner);
  });
}

/** Checks the namespace and mount capabilities the agent sandbox needs for repositories with egress. */
export async function configuredAgentSandboxChecks(
  config: AgentSandboxConfig,
  execute: DoctorCommand = run,
): Promise<DoctorCheck[]> {
  if (!agentSandboxConfigured(config)) return [];
  const repositories = Object.values(config.repositories);
  const checks: DoctorCheck[] = [];
  if (repositories.some((repository) => repository.agentEgress)) {
    const namespaces = await execute(["bwrap", "--unshare-net", "--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/", "--", "true"]);
    checks.push(namespaces.code === 0
      ? { name: "Agent sandbox namespaces", status: "ok", detail: "bwrap can create network and PID namespaces" }
      : {
          name: "Agent sandbox namespaces",
          status: "fail",
          detail: `bwrap cannot create the network and PID namespaces required for agent egress isolation: ${namespaces.output}`,
          fix: "allow unprivileged user namespaces and network/PID namespace creation for bwrap (for example: sysctl kernel.apparmor_restrict_unprivileged_userns=0, or an AppArmor profile for bwrap)",
        });
    const mounts = await execute(["bwrap", "--unshare-net", "--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/", "--proc", "/proc", "--tmpfs", "/tmp", "--", "true"]);
    checks.push(mounts.code === 0
      ? { name: "Agent sandbox mounts", status: "ok", detail: "bwrap can create the required filesystem mounts" }
      : {
          name: "Agent sandbox mounts",
          status: "fail",
          detail: `bwrap cannot create the filesystem mounts required for agent egress isolation: ${mounts.output}`,
          fix: "allow bwrap to create the bind, proc, and tmpfs mounts in its mount namespace (for example: grant bwrap mount permissions in the host's AppArmor profile)",
        });
  }
  return checks;
}

/**
 * Starts each MCP server a repository's runs start, once per repository, inside the sandbox of the
 * runs that use it with the repository's resolved definition, and asks it to initialize.
 */
export async function mcpServerChecks(
  config: ConveyorConfig,
  probe: typeof probeAgentMcpServers = probeAgentMcpServers,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const workspace = await mkdtemp(path.join(tmpdir(), "conveyor-doctor-workspace-"));
  try {
    for (const [repositoryId, repository] of Object.entries(config.repositories).sort(([a], [b]) => a.localeCompare(b))) {
      // Each server is probed once, in the sandbox of a run that starts it: the one granting the most paths and hosts.
      const groups = new Map<string, { agentId: string; stageId: string; servers: Record<string, ResolvedMcpServer> }>();
      const servers: string[] = [];
      const chosen = new Map<string, { agentId: string; stageId: string; server: ResolvedMcpServer; weight: number }>();
      for (const stage of config.pipelines[repository.pipeline ?? ""]?.stages ?? []) {
        for (const agentId of [...stageAgents(config, repository, stage)].sort()) {
          if (!config.agents[agentId]) continue;
          for (const [name, server] of Object.entries(resolveMcpServers(config, { repositoryId, stageId: stage.id, agentId }))) {
            const access = resolveRunAccess(config, { repositoryId, stageId: stage.id, agentId });
            const weight = access.writableRoots.length + access.toolchainPaths.length + access.httpsHosts.length;
            if (!chosen.has(name)) servers.push(name);
            if (weight > (chosen.get(name)?.weight ?? -1)) chosen.set(name, { agentId, stageId: stage.id, server, weight });
          }
        }
      }
      for (const name of servers) {
        const one = chosen.get(name)!;
        const key = `${one.stageId}\0${one.agentId}`;
        const group = groups.get(key) ?? { agentId: one.agentId, stageId: one.stageId, servers: {} };
        group.servers[name] = one.server;
        groups.set(key, group);
      }
      const failures = new Map<string, string>();
      for (const group of groups.values()) {
        const access = resolveRunAccess(config, { repositoryId, stageId: group.stageId, agentId: group.agentId });
        const definition = config.agents[group.agentId]!;
        const readOnly = definition.workspaceAccess === "read-only";
        const writableRoots = readOnly ? [] : access.writableRoots.filter((root) => existsSync(root)).map(resolveFilesystemPath);
        const toolchainPaths = access.toolchainPaths.length > 0 ? resolveToolchainPaths(access.toolchainPaths, protectedServiceLocations({ ...config, root: config.root })) : undefined;
        const runner = config.runners[definition.runner ?? ""];
        const egress = repository.agentEgress
          ? agentEgressFor(config, repositoryId, { resolvedHttpsHosts: access.httpsHosts, controlPlaneHosts: runner && "controlPlaneHosts" in runner ? runner.controlPlaneHosts : undefined })
          : undefined;
        for (const failure of await probe(group.servers, {
          // What the run's commands get: the root's and the using agent's own settings.environment.
          workspace, env: resolveRunEnvironment([{ values: config.settings.environment ?? DEFAULT_RUN_ENVIRONMENT }, { values: definition.environment ?? {} }]).variables, writableRoots, readOnly,
          ...(toolchainPaths ? { toolchainPaths } : {}),
          ...(egress ? { egress } : {}),
        })) failures.set(failure.server, failure.detail);
      }
      for (const server of servers) {
        const detail = failures.get(server);
        checks.push(detail === undefined
          ? { name: `mcp ${repositoryId}/${server}`, status: "ok", detail: "answered initialize" }
          : {
              name: `mcp ${repositoryId}/${server}`,
              status: "fail",
              detail: `MCP server ${server} of repository ${repositoryId} did not answer initialize: ${detail}`,
              fix: "run the server's command by hand to see its error; if the message mentions namespaces or bwrap, allow unprivileged user namespaces (see docs/operations.md)",
            });
      }
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
  return checks;
}

/** Reports resolved toolchain paths (per repository) and writable roots (per write-capable agent) that are absent on the host; never creates them. */
export function runAccessPathChecks(config: ConveyorConfig): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const agents = Object.entries(config.agents).sort(([a], [b]) => a.localeCompare(b));
  const repositories = Object.entries(config.repositories).sort(([a], [b]) => a.localeCompare(b));
  const placesOf = (repositoryId: string) => [
    { repositoryId },
    ...(config.pipelines?.[config.repositories[repositoryId]?.pipeline ?? ""]?.stages ?? []).map((stage) => ({ repositoryId, stageId: stage.id })),
  ];
  for (const [repositoryId] of repositories) {
    const declared = new Set<string>();
    for (const [agentId] of agents) for (const place of placesOf(repositoryId)) for (const dir of resolveRunAccess(config, { ...place, agentId }).toolchainPaths) declared.add(dir);
    for (const dir of declared) {
      if (existsSync(dir)) continue;
      checks.push({
        name: `toolchain path ${dir}`, status: "warn",
        detail: `toolchain path ${dir} of repository ${repositoryId} does not exist on this host; its agents run without it`,
        fix: `install the toolchain at ${dir}, or remove it from the toolchainPaths of repository ${repositoryId}`,
      });
    }
  }
  for (const [agentId, definition] of agents) {
    if (definition.workspaceAccess === "read-only") continue;
    const declared = new Set<string>();
    for (const dir of resolveRunAccess(config, { agentId }).writableRoots) declared.add(dir);
    for (const [repositoryId] of repositories) for (const place of placesOf(repositoryId)) for (const dir of resolveRunAccess(config, { ...place, agentId }).writableRoots) declared.add(dir);
    for (const dir of declared) {
      if (existsSync(dir)) continue;
      checks.push({
        name: `writable root ${dir}`, status: "warn",
        detail: `writable root ${dir} of agent ${agentId} does not exist on this host; the agent cannot write there`,
        fix: `create ${dir}, or remove it from the writableRoots of agent ${agentId}`,
      });
    }
  }
  return checks;
}

async function portAvailable(hostname: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, hostname, () => server.close(() => resolve(true)));
  });
}

/** Every check; `serviceRunning` tells whether the listen port may legitimately be taken. */
export async function doctorReport(
  home: string,
  configPath: string,
  serviceRunning: () => Promise<boolean>,
  github?: DoctorTransport,
  measureFilesystem?: FilesystemMeasure,
  runtime: DoctorRuntime = {},
): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const filesystems: FilesystemPressure[] = [];
  const execute = runtime.execute ?? run;
  const find = runtime.findTool ?? findTool;
  const homeInfo = await stat(home).catch(() => undefined);
  if (!homeInfo?.isDirectory()) {
    checks.push({ name: "home", status: "fail", detail: `${home} does not exist`, fix: `conveyor init --home ${home}` });
  } else {
    const writable = await access(home, constants.W_OK).then(() => true, () => false);
    checks.push(writable
      ? { name: "home", status: "ok", detail: home }
      : { name: "home", status: "fail", detail: `${home} is not writable by this user`, fix: "run Conveyor as the account that owns its home" });
  }

  let config: ConveyorConfig | null = null;
  try {
    config = await loadConfig(configPath, undefined, { home, plugins: PLUGINS });
    checks.push({ name: "configuration", status: "ok", detail: `${configPath} (${config.hash.slice(0, 12)})` });
    for (const warning of config.warnings ?? []) checks.push({ name: "configuration", status: "warn", detail: warning });
  } catch (error) {
    checks.push({
      name: "configuration",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
      fix: error instanceof ConfigError ? "fix the configuration, then run conveyor config check" : "conveyor init",
    });
  }

  const git = tool("git", "git", "install Git (for example: sudo apt install git)", find);
  checks.push(git ?? { name: "git", status: "ok", detail: (await execute(["git", "--version"])).output });

  const bash = tool("bash", "bash", "install bash (for example: sudo apt install bash); Conveyor runs every agent's commands with it", find);
  if (bash) checks.push(bash);

  const gh = tool("github cli", "gh", "install the GitHub CLI: https://cli.github.com", find);
  if (gh) checks.push(gh);
  else {
    const status = await execute(["gh", "auth", "status"]);
    checks.push(status.code === 0
      ? { name: "github cli", status: "ok", detail: "authenticated" }
      : { name: "github cli", status: "fail", detail: "gh is not authenticated", fix: "gh auth login (as the account Conveyor runs under)" });
  }

  const githubReady = !gh && checks[checks.length - 1]?.status === "ok";
  const bwrap = tool("sandbox", "bwrap", "install bubblewrap (for example: sudo apt install bubblewrap)", find);
  if (bwrap) checks.push(bwrap);
  else {
    const probe = await execute(["bwrap", "--unshare-net", "--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/", "true"]);
    checks.push(probe.code === 0
      ? { name: "sandbox", status: "ok", detail: "bwrap can create network and PID namespaces" }
      : { name: "sandbox", status: "fail", detail: `bwrap cannot create namespaces: ${probe.output}`, fix: "allow unprivileged user namespaces (for example: sysctl kernel.apparmor_restrict_unprivileged_userns=0, or an AppArmor profile for bwrap)" });
    if (config && agentSandboxConfigured(config)) checks.push(...await configuredAgentSandboxChecks(config, execute));
  }

  if (config) {
    filesystems.push(...await filesystemPressure({ artifacts: config.settings.artifacts, temporary: tmpdir() }, measureFilesystem));
    for (const filesystem of filesystems) {
      checks.push({
        name: `${filesystem.name} filesystem`,
        status: filesystem.status === "ok" ? "ok" : "warn",
        detail: filesystemPressureDetail(filesystem),
      });
    }
    const used = new Set(Object.values(config.agents).map((agent) => agent.runner));
    for (const name of [...used].sort()) {
      const runner = config.runners[name];
      if (!runner || !isHarnessRunner(runner)) continue;
      const check = harnessPlugin(runner.type)?.doctor?.({ runnerName: name, runner, findTool: find });
      if (check) checks.push(check);
    }
    checks.push(...runAccessPathChecks(config));
    checks.push(...await mcpServerChecks(config, runtime.probeMcp));
    for (const command of scriptInterpreters(config)) {
      const missing = tool(`script interpreter ${command}`, command, command === "bun"
        ? "install Bun (https://bun.sh), or set an interpreter for the scripts that need another one"
        : `install ${command}, or change the scripts' interpreter`, find);
      checks.push(missing ?? { name: `script interpreter ${command}`, status: "ok", detail: find(command)! });
    }
    checks.push(...scriptSetupChecks(config, home));
    checks.push(...await containerChecks(config, runtime.containerProbeTimeoutMs ?? 15_000));
    for (const [id, repository] of Object.entries(config.repositories)) {
      const probe = await execute(["git", "-C", repository.folder, "rev-parse", "--is-inside-work-tree"]);
      checks.push(probe.code === 0
        ? { name: `repository ${id}`, status: "ok", detail: repository.folder }
        : { name: `repository ${id}`, status: "fail", detail: `${repository.folder} is not a Git checkout`, fix: `git clone the repository into ${repository.folder}` });
    }
    const adapter = doctorItemSource(github, githubReady, config.settings.labelPrefix);
    checks.push(...await repositoryTrustChecks(config, adapter));
    if (adapter) checks.push(...await issueMetadataChecks(config, adapter));
    const accounts = await accountCount(config.settings.database);
    checks.push(accounts > 0
      ? { name: "dashboard", status: "ok", detail: `${accounts} account(s)` }
      : { name: "dashboard", status: "fail", detail: "no dashboard account exists", fix: `conveyor init --home ${home}` });
    const separator = config.web.listen.lastIndexOf(":");
    const hostname = config.web.listen.slice(0, separator).replace(/^\[|\]$/g, "");
    const port = Number(config.web.listen.slice(separator + 1));
    if (await portAvailable(hostname, port)) checks.push({ name: "listen", status: "ok", detail: `${config.web.listen} is free` });
    else if (await serviceRunning()) checks.push({ name: "listen", status: "ok", detail: `${config.web.listen} is served by the running Conveyor` });
    else checks.push({ name: "listen", status: "fail", detail: `${config.web.listen} is in use by another process`, fix: "stop that process or change web.listen" });
  }
  return { checks, filesystems };
}

/** One failing check per sandboxed script step that cannot be set up and per agent step no worker can run; one ok check when every such step can. */
function scriptSetupChecks(config: ConveyorConfig, home: string): DoctorCheck[] {
  const { checked, errors } = inspectSandboxedScriptSteps(config, home);
  if (errors.length === 0) {
    return checked > 0
      ? [{ name: "script setup", status: "ok", detail: "every sandboxed script step can be set up" }]
      : [];
  }
  return errors.map((error) => ({
    name: `script setup ${error.repository}/${error.stage}/${error.step}`,
    status: "fail" as const,
    detail: error.reason,
    fix: "move the file into the configuration folder, grant a different path, or set `sandbox: false` on the step; a step that no worker can run needs `placement: local`",
  }));
}

/** Every distinct image setting configured at the root, a repository, a native stage or a script step, by reference. */
function configuredImages(config: ConveyorConfig): Map<string, ImageSettings[]> {
  const images = new Map<string, ImageSettings[]>();
  const add = (candidate: unknown) => {
    if (candidate === undefined) return;
    // An invalid image is the configuration check's to report; it must not reach the engine.
    const parsed = imageSettingsSchema.safeParse(candidate);
    if (!parsed.success) return;
    const variant = parsed.data;
    const variants = images.get(variant.reference) ?? [];
    if (!variants.some((seen) => seen.platform === variant.platform && seen.pull === variant.pull)) variants.push(variant);
    images.set(variant.reference, variants);
  };
  type Level = { settings?: { image?: unknown } };
  type Action = { task?: string; with?: { settings?: { image?: unknown } } };
  add(config.settings.image);
  for (const repository of Object.values(config.repositories)) add(repository.settings?.image);
  for (const pipeline of Object.values(config.pipelines ?? {})) {
    for (const stage of pipeline.stages) {
      add((stage as Level).settings?.image);
      for (const action of (stage as { actions?: Action[] }).actions ?? []) {
        if (action.task === "script.run") add(action.with?.settings?.image);
      }
    }
  }
  // The compiled plans carry each script step as it runs, with the repository's overrides merged in.
  for (const plan of config.plans) {
    for (const stage of plan.stages) {
      if (stage.skipped || stage.legacy) continue;
      for (const action of stage.actions) {
        if (action.task === "script.run") add((action.with as Action["with"])?.settings?.image);
      }
    }
  }
  return images;
}

/** Control characters would let a diagnostic from an engine rewrite neighbouring lines of the text report. */
function printable(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, (char) => (char === "\n" ? "\\n" : char === "\t" ? "\\t" : `\\x${char.charCodeAt(0).toString(16).padStart(2, "0")}`));
}

/** The container runtime and each configured image; nothing unless a root containerRuntime or some image is configured. */
async function containerChecks(config: ConveyorConfig, timeoutMs: number): Promise<DoctorCheck[]> {
  const runtime = config.settings.containerRuntime;
  const images = configuredImages(config);
  if (!runtime && images.size === 0) return [];
  const secrets = config.secrets ?? [];
  // Only the dynamic text is redacted: statuses and the fixed check names must stay what the CLI reads.
  const hide = (text: string) => redactSecrets(text, secrets);
  const checks: DoctorCheck[] = [];
  if (runtime) {
    const check = await containerRuntimeCheck(runtime.engine, timeoutMs);
    checks.push({ ...check, detail: hide(check.detail), ...(check.fix ? { fix: hide(check.fix) } : {}) });
  }
  const host = hostPlatform();
  for (const [reference, variants] of images) {
    const name = `container image ${hide(reference)}`;
    const failures: string[] = [];
    let mismatch = false;
    const note = (message: string) => {
      if (!failures.includes(message)) failures.push(message);
    };
    for (const image of variants) {
      const incompatible = image.platform !== undefined && image.platform !== host;
      mismatch ||= incompatible;
      // prepareImage rejects a platform mismatch before it looks for an engine, so none is contacted without a runtime.
      if (!runtime && !incompatible) continue;
      try {
        await prepareImage({ engine: runtime?.engine ?? "docker", reference: image.reference, pull: image.pull, ...(image.platform ? { platform: image.platform } : {}) });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        note(message.includes(reference) && message.includes(host) ? message : `${message} (image ${reference}, host platform ${host})`);
      }
    }
    if (!runtime) note(`image ${reference} for host platform ${host} cannot be prepared: settings.containerRuntime is not set at the root`);
    let fix = "check the image reference and its platform, or set another settings.image";
    if (!runtime) fix = "set settings.containerRuntime at the root of the configuration";
    else if (!mismatch && Bun.which(runtime.engine, { PATH: process.env.PATH ?? "" }) === null) fix = `install ${runtime.engine} and make it available on PATH`;
    checks.push(failures.length === 0
      ? { name, status: "ok", detail: hide(`${reference} is available for ${host}`) }
      : { name, status: "fail", detail: hide(failures.join("; ")), fix: hide(fix) });
  }
  return checks;
}

async function containerRuntimeCheck(engine: "docker" | "podman", timeoutMs: number): Promise<DoctorCheck> {
  const name = "container runtime";
  const executable = Bun.which(engine, { PATH: process.env.PATH ?? "" });
  if (executable === null) {
    return { name, status: "fail", detail: `${engine} is not installed or not found on PATH`, fix: `install ${engine} and make it available on PATH` };
  }
  const format = engine === "docker" ? "{{json .SecurityOptions}}" : "{{.Host.Security.Rootless}}";
  const startFix = engine === "docker" ? "start docker and let the service user reach its daemon" : "set podman up for the service user, in rootless mode";
  let stdout: string;
  let stderr: string;
  let code: number;
  try {
    const child = Bun.spawn([executable, "info", "--format", format], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    output.catch(() => undefined);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    const result = await Promise.race([output, deadline]);
    clearTimeout(timer);
    if (result === "timeout") {
      // A helper that inherited the pipes can keep them open after the engine is killed, so the output is not awaited.
      child.kill("SIGKILL");
      return { name, status: "fail", detail: `${engine} info did not answer within ${Math.round(timeoutMs / 1000)} seconds`, fix: startFix };
    }
    [stdout, stderr, code] = result;
  } catch (error) {
    return { name, status: "fail", detail: `${engine} info could not run: ${error instanceof Error ? error.message : String(error)}`, fix: startFix };
  }
  if (code !== 0) {
    return { name, status: "fail", detail: `${engine} info failed: ${stderr.trim() || `exit ${code}`}`, fix: startFix };
  }
  if (engine === "docker") {
    // The same question a run asks before it starts a container, so doctor and a run agree.
    const problem = dockerIdentityProblem(stdout);
    return problem === null
      ? { name, status: "ok", detail: "docker runs containers as the service user" }
      : { name, status: "fail", detail: problem, fix: DOCKER_IDENTITY_FIX };
  }
  return stdout.trim() === "true"
    ? { name, status: "ok", detail: "podman runs rootless" }
    : { name, status: "fail", detail: "podman is not running rootless", fix: "run podman as a non-root user so it is rootless" };
}

/** Backwards-compatible checks-only API for callers that do not need structured capacity data. */
export async function doctorChecks(
  home: string,
  configPath: string,
  serviceRunning: () => Promise<boolean>,
  github?: DoctorTransport,
  measureFilesystem?: FilesystemMeasure,
  runtime?: DoctorRuntime,
): Promise<DoctorCheck[]> {
  return (await doctorReport(home, configPath, serviceRunning, github, measureFilesystem, runtime)).checks;
}

/**
 * Reports the configured protections for public repositories. Visibility is read from GitHub so
 * a missing or unavailable source is always reported as uncertainty, rather than protection.
 */
export async function repositoryTrustChecks(
  config: ConveyorConfig,
  adapter: Pick<DoctorItemSource, "repositoryVisibility" | "collaboratorPermission" | "authenticatedLogin"> | null,
): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  for (const [id, repository] of Object.entries(config.repositories)) {
    const extras = repository.extraTrustedLogins ?? [];
    const policy = `The effective default permission threshold is ${publicRepositoryTrustPolicy.permissionThreshold}; extra trusted logins: ${extras.length === 0 ? "none" : extras.join(", ")}. Conveyor ignores untrusted ${publicRepositoryTrustPolicy.ignoredInputCategories.join(", ")}.`;
    if (!adapter) {
      checks.push({
        name: `repository trust ${id}`,
        status: "warn",
        detail: `cannot determine whether ${repository.address} is public, so public-repository trust safeguards cannot be confirmed`,
        fix: `authenticate GitHub credentials with read access to ${repository.address}, then run conveyor doctor`,
      });
      continue;
    }
    try {
      const visibility = await adapter.repositoryVisibility(repository.address);
      if (visibility !== "public") {
        checks.push({ name: `repository trust ${id}`, status: "ok", detail: `This repository is private; the public-source status is not required. ${policy}` });
        continue;
      }
      // Probe the same GitHub endpoint the trust policy uses with a guaranteed user login. An
      // organization repository owner is not itself a valid collaborator-login probe.
      try {
        const login = await adapter.authenticatedLogin();
        await adapter.collaboratorPermission(repository.address, login);
        checks.push({ name: `repository trust ${id}`, status: "ok", detail: `This repository is public and GitHub author-permission lookups are available. ${policy}` });
      } catch (error) {
        checks.push({
          name: `repository trust ${id}`,
          status: "warn",
          detail: `This repository is public, but GitHub author-permission lookups cannot be confirmed: ${error instanceof Error ? error.message : String(error)}. ${policy}`,
          fix: `check GitHub access to collaborator permissions for ${repository.address}, then run conveyor doctor`,
        });
      }
    } catch (error) {
      checks.push({
        name: `repository trust ${id}`,
        status: "warn",
        detail: `cannot determine whether ${repository.address} is public, so public-repository trust safeguards cannot be confirmed: ${error instanceof Error ? error.message : String(error)}`,
        fix: `check GitHub read access to ${repository.address}, then run conveyor doctor`,
      });
    }
  }
  return checks;
}

/**
 * For each repository that configures refinement outputs: can the credentials read and write the
 * organization's issue types and issue fields? Read-only; no issue is changed.
 */
export async function issueMetadataChecks(config: ConveyorConfig, adapter: Pick<DoctorItemSource, "probeIssueMetadata">): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  for (const [id, repository] of Object.entries(config.repositories)) {
    const outputs = repository.refinement;
    if (!outputs) continue;
    const wantsType = outputs.require.type;
    const wantsFields = outputs.fields.length > 0;
    if (!wantsType && !wantsFields) continue;
    const owner = repository.address.split("/")[0]!;
    const access = await adapter.probeIssueMetadata(repository.address);
    const fixRead = `give the GitHub credentials read access to ${owner}'s organization issue types and fields (gh auth refresh -s read:org, or a token with organization "Issue types/fields: read")`;
    const capability = (name: string, state: typeof access.types, wanted: boolean, noun: string) => {
      if (!wanted) return;
      if (state === "ok") checks.push({ name: `${name} ${id}`, status: "ok", detail: `${noun} readable for ${owner}` });
      else if (state === "none") checks.push({ name: `${name} ${id}`, status: "ok", detail: `${owner} defines no ${noun}; refinement will not require them` });
      else checks.push({
        name: `${name} ${id}`,
        status: "fail",
        detail: state === "denied" ? `the GitHub credentials cannot read ${noun} for ${owner} (repository ${repository.address})` : `${noun} for ${owner} could not be read`,
        fix: state === "denied" ? fixRead : "retry; if it persists check gh auth status and network access",
      });
    };
    capability("issue types", access.types, wantsType, "issue types");
    capability("issue fields", access.fields, wantsFields, "issue fields");
    if (access.canWrite === false) {
      checks.push({
        name: `issue metadata write ${id}`,
        status: "fail",
        detail: `the GitHub credentials cannot write issue types or issue-field values on ${repository.address}`,
        fix: `grant the account or token issue-management access to ${repository.address}; for a fine-grained token use "Issues: read and write"`,
      });
    } else if (access.canWrite === true) {
      checks.push({ name: `issue metadata write ${id}`, status: "ok", detail: `can write issue types and issue fields on ${repository.address}` });
    }
  }
  return checks;
}

/** The commands the configured operator scripts start with (their interpreters, `bun` by default). */
export function scriptInterpreters(config: ConveyorConfig): string[] {
  const commands = new Set<string>();
  const add = (script: unknown, interpreter: unknown) => {
    if (typeof script !== "string") return;
    const argv = scriptCommand(script, Array.isArray(interpreter) ? interpreter.map(String) : undefined);
    if (argv.length > 1) commands.add(argv[0]!);
  };
  for (const plan of config.plans) {
    for (const stage of plan.stages) {
      for (const task of [...stage.actions, ...stage.exitGate]) {
        if (task.task === "script.run") add(task.with.script, task.with.interpreter);
      }
    }
  }
  for (const pipeline of Object.values(config.pipelines)) {
    for (const stage of pipeline.stages) {
      if ("run" in stage && stage.run.type === "script") add(stage.run.script, stage.run.interpreter);
    }
  }
  for (const check of Object.values(config.checks)) add(check.script, check.interpreter);
  return [...commands].sort();
}

async function accountCount(database: string): Promise<number> {
  if (!(await stat(database).catch(() => undefined))) return 0;
  // Read-only: a diagnostic must never migrate the database.
  return dashboardAccountCount(database);
}

/** The doctor line for the running service's GitHub requests of the last hour and its rate limit. */
export function githubCallCheck(report: GitHubCallReport): DoctorCheck {
  const sources = CALL_SOURCES.filter((source) => report.bySource[source]).map((source) => `${source} ${report.bySource[source]}`);
  const since = Date.parse(report.countingSince) > Date.now() - report.windowMs ? ` since the service started at ${report.countingSince}` : " in the last hour";
  const calls = `${report.total} call${report.total === 1 ? "" : "s"}${since}${sources.length > 0 ? ` (${sources.join(", ")})` : ""}`;
  const limit = report.rateLimit;
  if (!limit) return { name: "GitHub calls", status: "ok", detail: `${calls}; the rate limit could not be read` };
  const remaining = `${limit.remaining} of ${limit.limit} requests left until ${limit.resetAt}`;
  return limit.remaining < limit.limit * 0.2
    ? { name: "GitHub calls", status: "warn", detail: `${calls}; only ${remaining}`, fix: "find the busiest source above; with healthy webhooks, waits and the reconcile read GitHub far less" }
    : { name: "GitHub calls", status: "ok", detail: `${calls}; ${remaining}` };
}

const SYMBOL = { ok: "ok  ", warn: "warn", fail: "FAIL" } as const;

export function printChecks(context: Pick<CommandContext, "out">, checks: readonly DoctorCheck[]): void {
  const text = (check: DoctorCheck, value: string) => (check.name.startsWith("container ") ? printable(value) : value);
  context.out(checks.map((check) => `${SYMBOL[check.status]}  ${text(check, check.name)}: ${text(check, check.detail)}${check.fix ? `\n        fix: ${text(check, check.fix)}` : ""}`).join("\n"));
}

export const doctor: Command = {
  name: "doctor",
  summary: "check the home, configuration, repository trust safeguards and external prerequisites, with fixes",
  async run(context) {
    const { checks, filesystems } = await doctorReport(context.paths.home, context.paths.config, () => serviceRunning(context));
    const calls = await control<GitHubCallReport>(context, "GET", "/v1/github-calls").catch(() => null);
    if (calls) checks.push(githubCallCheck(calls));
    checks.push({ name: "Auto-upgrade", status: "ok", detail: await autoUpgradeSummary() });
    const failed = checks.some((check) => check.status === "fail");
    if (context.json) printJson(context, { ok: !failed, checks, filesystems, warnings: filesystems.filter((filesystem) => filesystem.status === "warn") });
    else printChecks(context, checks);
    return failed ? EXIT.failure : EXIT.ok;
  },
};
