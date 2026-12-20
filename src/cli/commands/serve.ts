import { ConveyorService } from "../../app/service";
import { webDependencies } from "../../app/web-sources";
import { ReleaseCoordinator } from "../../control/releases";
import { releaseStateFile } from "../../release/state";
import { createControlHandler, serveControlSocket, operatorItemTarget, status as controlStatus, type ControlInfo } from "../../control/server";
import { ConsoleSink, FileSink, log, Redactor } from "../../log/logger";
import { mcpSocketPath, serveMcpSocket } from "../../isolation/mcp-socket";
import { pluginContext, PluginRegistry } from "../../core/plugins";
import { githubItems, PLUGINS } from "../../plugins";
import { BUILD, versionLine } from "../../version";
import { createWebAuth } from "../../web/auth";
import { pushConfiguration } from "../../web/push";
import { createOperatorMcpHandler } from "../../operator-mcp/server";
import { createWebHandler } from "../../web/server";
import { resolveSessionSecret } from "../../web/session-secret";
import { localBackend } from "../../execution/local";
import { placedBackend } from "../../execution/remote";
import { WorkerCoordinator } from "../../worker/coordinator";
import { CliError, EXIT, type ExitCode } from "../args";
import { claimPidFile } from "../process-lock";

/** serve exits with this after a requested restart; the service unit restarts it. */
export const RESTART_EXIT_CODE = 75;
/** Leave the supervisor time to record a failed stop before its 90 second stop timeout. */
export const SUPERVISED_RESTART_SHUTDOWN_TIMEOUT_MS = 25_000;
import { loadCommandConfig, type Command } from "../command";

/**
 * Gives a supervised restart a bounded chance to finish cleanup. The caller must force the
 * process out when this reports a timeout because the abandoned work can still keep Bun alive.
 */
export async function waitForSupervisedRestartShutdown(
  cleanup: Promise<void>,
  options: {
    timeoutMs?: number;
    scheduleTimeout?: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout> | number;
  } = {},
): Promise<{ exitCode: number; timedOut: boolean }> {
  const timeoutMs = options.timeoutMs ?? SUPERVISED_RESTART_SHUTDOWN_TIMEOUT_MS;
  let timeout!: ReturnType<typeof setTimeout> | number;
  const deadline = new Promise<true>((resolve) => {
    timeout = (options.scheduleTimeout ?? setTimeout)(() => resolve(true), timeoutMs);
  });
  try {
    const timedOut = await Promise.race([cleanup.then(() => false), deadline]);
    return timedOut ? { exitCode: EXIT.failure, timedOut: true } : { exitCode: RESTART_EXIT_CODE, timedOut: false };
  } finally {
    clearTimeout(timeout);
  }
}

export function listenAddress(value: string): { hostname: string; port: number } {
  const separator = value.lastIndexOf(":");
  const hostname = value.slice(0, separator).replace(/^\[|\]$/g, "");
  const port = Number(value.slice(separator + 1));
  if (!hostname || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`invalid listen address: ${value}`);
  }
  return { hostname, port };
}

/** The shutdown step in progress, so a timeout can say what it was waiting for. */
export type ShutdownStep = "service close" | "web server stop" | "MCP socket stop";

/** What a timed-out shutdown was still waiting for: the step, and in service close the busy conditions. */
export function stalledShutdownFields(step: ShutdownStep | null, service: Pick<ConveyorService, "busyConditions">): { step: ShutdownStep | null; busy?: string[] } {
  return step === "service close" ? { step, busy: service.busyConditions() } : { step };
}

/**
 * Keep every agent-control transport alive until active stages have settled. Open event streams
 * end when shutdown begins: the web server stop waits for open requests, and a live stream never ends alone.
 */
export async function stopAgentTransportsAfterService(
  service: Pick<ConveyorService, "close">,
  server: { stop(closeActiveConnections?: boolean): void | Promise<void> },
  mcpSocket: { stop(): void | Promise<void> } | null,
  options: { onStep?: (step: ShutdownStep) => void; endStreams?: () => void } = {},
): Promise<void> {
  options.endStreams?.();
  options.onStep?.("service close");
  await service.close();
  options.onStep?.("web server stop");
  await server.stop(false);
  options.onStep?.("MCP socket stop");
  await mcpSocket?.stop();
}

export const serve: Command = {
  name: "serve",
  summary: "run Conveyor in the foreground (the service unit runs this)",
  details: [
    "CONVEYOR_USERNAME with CONVEYOR_PASSWORD_HASH still seed the first administrator when no account",
    "exists (compatibility); `conveyor init` is the supported way.",
  ].join("\n"),
  async run(context) {
    // Warnings go through the service log (and its file), not straight to stderr.
    const config = await loadCommandConfig({ ...context, err: () => {} });
    // Before anything is opened: direct upgrade/rollback must see this process as running.
    await claimPidFile(context.paths.run).catch((error: unknown) => {
      throw new CliError(error instanceof Error ? error.message : String(error), EXIT.failure);
    });
    const { logging } = config.settings;
    log.configure({
      level: logging.level,
      redactor: new Redactor(config.secrets ?? []),
      sinks: [new ConsoleSink(logging.format), new FileSink(config.settings.logs, logging.maxFileMegabytes * 1024 * 1024, logging.keepFiles)],
    });
    for (const warning of config.warnings ?? []) log.warn(warning);
    const plugins = new PluginRegistry(PLUGINS, pluginContext(config));
    const { client: itemSource, calls: githubCalls, waitEvents } = githubItems(plugins.context);
    let workers: WorkerCoordinator | undefined;
    const service = await ConveyorService.create(config, itemSource, { plugins, githubCalls, execution: placedBackend(localBackend, () => workers), ...(waitEvents ? { waitEvents } : {}) });
    // The presentations (web routes, control socket, operator MCP) take narrow sources, never the service.
    const web = service.webSources();
    const control = service.controlSources();
    const bootstrapUsername = process.env.CONVEYOR_USERNAME;
    const bootstrapHash = process.env.CONVEYOR_PASSWORD_HASH;
    if (bootstrapUsername && bootstrapHash) web.store.seedDashboardSuperuser(bootstrapUsername, bootstrapHash);
    const accounts = web.store.dashboardAccounts();
    if (accounts.length === 0) {
      await service.close();
      throw new CliError(`no dashboard account exists: run conveyor init${context.options.home ? ` --home ${context.paths.home}` : ""}`, EXIT.failure);
    }
    const auth = createWebAuth({
      passwordHash: undefined,
      sessionSecret: await resolveSessionSecret(config.web.sessionSecret, config.settings.database),
      secureCookies: config.web.publicUrl?.startsWith("https://") ?? false,
      accountById: (id) => web.store.dashboardAccountById(id),
      accountByUsername: (name) => web.store.dashboardAccountByUsername(name),
    });
    if (!auth.isConfigured) {
      await service.close();
      throw new CliError("the session secret must be at least 32 bytes (web.sessionSecret or CONVEYOR_SESSION_SECRET)", EXIT.config);
    }
    const operator = accounts.find((account) => account.role === "superuser")?.username ?? accounts[0]!.username;
    // The dashboard is a plugin: it reads what the service exposes to it and follows its events.
    const dashboard = plugins.presentation("dashboard", { events: service.events, sources: service.dashboardSources() });
    if (!dashboard) {
      await service.close();
      throw new CliError("this build ships no dashboard plugin", EXIT.failure);
    }
    const streamsShutdown = new AbortController();
    const webRoutes = {
      ...webDependencies(web, auth, operator, pushConfiguration(config.web.push)),
      ...dashboard.reads,
      shutdown: streamsShutdown.signal,
      handleOperatorMcp: createOperatorMcpHandler({
        facade: {
          store: control.store,
          status: () => controlStatus(control, controlInfo, () => workers),
          waitingReason: (issueId) => control.waitingReason(issueId),
          findItem: (reference) => operatorItemTarget(control, reference),
          createIssue: (input) => control.createIssue(input),
          dispatch: (name, input) => control.commands.dispatch(name, input, { kind: "cli", id: null, name: "operator MCP client", role: "superuser" }),
        },
        tokenIsActive: (hash) => control.store.operatorMcpTokenIsActive(hash),
      }),
    };
    const handler = createWebHandler(webRoutes);
    const server = Bun.serve({
      ...listenAddress(config.web.listen),
      fetch: handler,
      error(error) {
        log.error("Dashboard request failed", {}, error);
        return new Response("Internal server error", { status: 500 });
      },
    });
    // Sandboxed agents reach the MCP endpoint (only) through this Unix socket via the sandbox bridge.
    const mcpSocket = (Object.values(config.repositories).some((repository) => repository.agentEgress?.allowLoopbackMcp) || Object.values(config.runners ?? {}).some((runner) => runner.type === "claude-code"))
      ? serveMcpSocket({ socket: mcpSocketPath(config.settings.artifacts), handler })
      : null;
    const dashboardUrl = config.web.publicUrl ?? server.url.href;
    let requestStop: (reason: string, exitCode?: number, afterClose?: () => Promise<void>) => void = () => {};
    const supervised = Boolean(process.env.INVOCATION_ID);
    const releases = new ReleaseCoordinator(control, context.paths.home, {
      supervised,
      restartExitCode: RESTART_EXIT_CODE,
      stop: (reason, code, afterClose) => requestStop(reason, code, afterClose),
    });
    // Bookkeeping of past switches must not keep the service from starting; a later upgrade or
    // rollback reports the same problem when it reads the file.
    await releases.onStartup().catch((error: unknown) => log.error("Could not record the outcome of the last release switch", { file: releaseStateFile(context.paths.home) }, error));
    const controlInfo: ControlInfo = {
      home: context.paths.home,
      config: context.paths.config,
      logs: config.settings.logs,
      database: config.settings.database,
      dashboardUrl,
      startedAt: new Date().toISOString(),
      supervised,
    };
    if (config.workers) {
      const { listen, ...endpoint } = config.workers;
      workers = new WorkerCoordinator({
        workers: control.store.workers(), ...endpoint, version: BUILD.version,
        visibility: (repositoryId) => control.store.repositoryTrustStatus(repositoryId)?.visibility ?? "unknown",
      });
      try {
        workers.listen(listenAddress(listen));
      } catch (error) {
        await server.stop(true);
        await mcpSocket?.stop();
        await service.close();
        throw new CliError(`cannot open the worker endpoint on ${listen}: ${error instanceof Error ? error.message : String(error)}`, EXIT.failure);
      }
    }
    const controlSocket = await serveControlSocket(context.paths.controlSocket, createControlHandler(control, controlInfo, { restart: () => requestStop("restart requested", RESTART_EXIT_CODE), releases, workers })).catch(async (error: unknown) => {
      await server.stop(true);
      await mcpSocket?.stop();
      await service.close();
      throw new CliError(error instanceof Error ? error.message : String(error), EXIT.failure);
    });
    service.start();
    const dispatchPushEvents = () => Promise.resolve(webRoutes.dispatchPushEvents?.()).catch((error: unknown) => log.error("Push notification delivery failed", {}, error));
    const pushTimer = setInterval(() => void dispatchPushEvents(), 5_000);
    void dispatchPushEvents();
    log.info(`${versionLine()} started`, {
      version: BUILD.version, commit: BUILD.commit, config: config.hash.slice(0, 12), listen: server.url.href, dashboard: dashboardUrl,
      home: context.paths.home, logs: config.settings.logs,
    });

    const exitCode = await new Promise<number>((resolve) => {
      let stopping = false;
      let shutdownStep: ShutdownStep | null = null;
      requestStop = (reason, code = EXIT.ok, afterClose) => {
        if (stopping) return;
        stopping = true;
        log.info("Stopping Conveyor", { reason });
        void (async () => {
          const cleanup = (async () => {
            clearInterval(pushTimer);
            await controlSocket.stop();
            // Keep both transports available until active stages have completed or been interrupted.
            await stopAgentTransportsAfterService(service, server, mcpSocket, { onStep: (step) => { shutdownStep = step; }, endStreams: () => streamsShutdown.abort() });
          })();
          try {
            const result = supervised && code === RESTART_EXIT_CODE
              ? await waitForSupervisedRestartShutdown(cleanup)
              : (await cleanup, { exitCode: code, timedOut: false });
            if (result.timedOut) {
              log.error("Conveyor shutdown timed out; forcing exit", { reason, timeoutMs: SUPERVISED_RESTART_SHUTDOWN_TIMEOUT_MS, ...stalledShutdownFields(shutdownStep, service) });
              process.exit(EXIT.failure);
              return resolve(EXIT.failure);
            }
            // Rollback restoration mutates several files and is recoverable on failure. It must
            // finish after the bounded service shutdown rather than being cut off mid-restore.
            await afterClose?.().catch((error: unknown) => log.error("Finishing the stop failed", { reason }, error));
            log.info("Conveyor stopped", { reason });
            resolve(result.exitCode);
          } catch (error) {
            log.error("Conveyor shutdown failed", { reason }, error);
            if (supervised && code === RESTART_EXIT_CODE) {
              process.exit(EXIT.failure);
              return resolve(EXIT.failure);
            }
            resolve(EXIT.failure);
          }
        })();
      };
      process.on("SIGINT", () => requestStop("SIGINT"));
      process.on("SIGTERM", () => requestStop("SIGTERM"));
    });
    return exitCode as ExitCode;
  },
};
