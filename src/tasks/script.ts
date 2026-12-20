// The `script` task group. `script.run` runs an operator script under the recovery protocol
// documented in docs/tasks.md; `script.succeeded` checks the captured result. A script that ran
// to completion always lets `script.run` pass, even when it reported failure: whether that is
// acceptable is the exit gate's decision (`script.succeeded`), not the action's.

import { z } from "zod";

import { localBackend } from "../execution/local";
import { ExecutionLostError, NoWorkerError, type PreparedExecution } from "../execution/types";
import { collectProcess, resolveProcessInput, RunnerProcessError } from "../runner/json-process";
import { resolveFilesystemPath, resolvePathEnvironment } from "../core/paths";
import { accessSettingsShape } from "../config/access-settings";
import { imageSettingsSchema } from "../config/image-settings";
import { placementSchema } from "../config/placement";
import { resourcesSchema } from "../config/resources";
import { resolvePlacement } from "../config/run-access";
import { scriptRunVariables } from "../config/run-environment";
import { environmentSettingsSchema } from "../isolation/run-environment";
import { scriptCommand } from "../self";
import { CONTAINER_WORKSPACE } from "../isolation/container-launch";
import { log } from "../log/logger";
import { confinedScriptJob } from "./script-sandbox";
import type { ScriptContext, ScriptRecoveryObservation, ScriptRecoveryRequest } from "./context";
import { defineGroup, fail, InfrastructureError, pass, TransientScriptError, type TaskArgs, type TaskDefinition } from "./contract";
import type { TaskDeps, TaskStore } from "./deps";
import { waitForWorker } from "./worker-wait";

/** What the script group uses: the stored item and workspace, the repository folder and the interrupt signal. */
export interface ScriptTaskDeps extends Pick<TaskDeps, "config" | "repository" | "issueId" | "signal" | "execution"> {
  store: Pick<TaskStore, "getIssue" | "getActiveWorkspace">;
}

type Deps = ScriptTaskDeps;
type ScriptResult = ScriptContext["results"][string];
type Recovery = ScriptResult["recovery"];

const OUTPUT_TAIL_BYTES = 4096;
/** EX_TEMPFAIL: a script exits with it to say "temporary failure, try again later". */
const EX_TEMPFAIL = 75;
/** What `docker run` and `podman run` exit with when the container could not be created or its command invoked. */
const ENGINE_FAILURES = [125, 126, 127];

/** The request as a containerized script sees it: the working folder is `/workspace`, as that is the only place it exists there. */
function inContainer(input: Record<string, unknown>, hasWorkspace: boolean): Record<string, unknown> {
  const repository = (value: unknown) => (value && typeof value === "object" ? { ...value, folder: CONTAINER_WORKSPACE } : value);
  return {
    ...input,
    ...(hasWorkspace ? { workspace: CONTAINER_WORKSPACE } : { repository: repository(input.repository) }),
    ...(input.context && typeof input.context === "object"
      ? { context: { ...input.context, ...(hasWorkspace ? {} : { repository: repository((input.context as { repository?: unknown }).repository) }) } }
      : {}),
  };
}

const runConfig = z
  .object({
    script: z.string().min(1, "script must be a path"),
    recovery: z.enum(["replay-safe", "reconcile"], {
      error: 'recovery is required and must be "replay-safe" or "reconcile"',
    }),
    /** The argv prefix the script path is appended to; default `bun run`. `[]` executes the script itself. */
    interpreter: z.array(z.string().min(1)).optional(),
    /** The step's settings: `environment` and the access lists, added to the root's, the repository's and the stage's. */
    settings: z.object({ environment: environmentSettingsSchema.default({}), image: imageSettingsSchema.optional(), placement: placementSchema.optional(), resources: resourcesSchema.optional(), ...accessSettingsShape }).strict().optional(),
    /** Auxiliary files the sandboxed script may read, absolute once loaded (relative ones resolve like `script`). */
    readableFiles: z.array(z.string().min(1)).optional(),
    /** `false` runs the step directly on the service host. Omitted: the script is confined (default). */
    sandbox: z.boolean().optional(),
  })
  .strict();
type RunConfig = z.output<typeof runConfig>;

const succeededConfig = z.object({ run: z.string().min(1, "run must name a script.run instance") }).strict();

/** Today's producer-result JSON, optionally extended with an operation id and an artifact URL. */
const applyOutput = z
  .object({
    outcome: z.enum(["success", "failure"]),
    summary: z.string().trim().min(1),
    reason: z.string().nullable().optional(),
    externalOperationId: z.string().min(1).nullable().optional(),
    artifactUrl: z.string().min(1).nullable().optional(),
  })
  .passthrough();
type ApplyOutput = z.output<typeof applyOutput>;

const observeOutput: z.ZodType<ScriptRecoveryObservation> = z.discriminatedUnion("state", [
  z.object({ state: z.literal("already-applied"), operationId: z.string().min(1).nullable(), result: applyOutput }),
  z.object({ state: z.literal("not-applied") }),
  z.object({ state: z.literal("indeterminate"), reason: z.string().min(1) }),
]) as never;

function tail(text: string): string {
  let out = text.trim().slice(-OUTPUT_TAIL_BYTES);
  while (Buffer.byteLength(out) > OUTPUT_TAIL_BYTES) out = out.slice(1);
  return out;
}

/** A result with `transient: true` is a temporary failure, whatever else it contains. */
function throwIfTransient(script: string, stdout: string): void {
  let decoded: unknown;
  try {
    decoded = JSON.parse(stdout);
  } catch {
    return;
  }
  if (typeof decoded !== "object" || decoded === null || (decoded as { transient?: unknown }).transient !== true) return;
  const { summary, reason } = decoded as { summary?: unknown; reason?: unknown };
  const detail = [reason, summary].find((value): value is string => typeof value === "string" && value.trim() !== "");
  throw new TransientScriptError(`script.run apply: ${script} reported a temporary failure (transient: true)${detail ? `: ${detail.trim()}` : ""}`);
}

function parseOutput<T>(task: string, phase: string, schema: z.ZodType<T>, stdout: string): T {
  let decoded: unknown;
  try {
    decoded = JSON.parse(stdout);
  } catch (error) {
    throw new InfrastructureError(`${task} ${phase} output is not JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "output"}: ${i.message}`).join("; ");
    throw new InfrastructureError(`${task} ${phase} output is invalid: ${issues}`);
  }
  return parsed.data;
}

const toResult = (recovery: Recovery, output: ApplyOutput, operationId: string | null, outputTail: string): ScriptResult => ({
  passed: output.outcome === "success",
  recovery,
  externalOperationId: operationId ?? output.externalOperationId ?? null,
  summary: output.summary,
  reason: output.reason?.trim() || null,
  artifactUrl: output.artifactUrl ?? null,
  outputTail,
  finishedAt: new Date().toISOString(),
});

const run: TaskDefinition<RunConfig, unknown, Deps> = {
  name: "script.run",
  kind: "act",
  description:
    "Runs `<interpreter> <script>` (default `bun run <script>`) in the workspace (or the repository folder) with the script protocol on stdin. `replay-safe` scripts are applied every time; `reconcile` scripts are applied on the first run and, after a restart, observed first and applied only when not yet applied (an indeterminate observation stops for intervention). A script that completes always passes this task; the bounded result is captured per instance in `script`. The script runs confined in Bubblewrap by default (empty filesystem, private home and scratch, the repository's `agentEgress` network policy); `sandbox: false` runs it directly on the service host. `settings.image` (`reference`, `pull`: `missing` or `always`, `platform`: `linux/amd64` or `linux/arm64`) names the container image of a sandboxed step; the most specific level wins. A step with an effective image runs in a container of that image, started by `settings.containerRuntime` (docker or rootless podman) instead of in Bubblewrap: the working folder is mounted read-write at `/workspace` (the working directory), the script is mounted read-only, the process runs as the service user, and the container uses no host network. A failure to prepare the image or start the container is an infrastructure error; the script never runs on the host or in Bubblewrap.",
  reads: ["repository", "run"],
  writes: ["script"],
  invalidates: [],
  config: runConfig,
  async run({ context, config, deps, instance }: TaskArgs<RunConfig, unknown, Deps>) {
    const issue = deps.store.getIssue(deps.issueId);
    if (!issue) throw new InfrastructureError(`issue ${deps.issueId} is not stored`);
    const activeWorkspace = deps.store.getActiveWorkspace(deps.issueId);
    const workspace = activeWorkspace ? resolveFilesystemPath(activeWorkspace.path) : null;
    const repository = { ...deps.repository, folder: resolveFilesystemPath(deps.repository.folder) };
    const call = async (phase: ScriptRecoveryRequest["phase"]) => {
      const request: ScriptRecoveryRequest = { phase, idempotencyKey: instance.idempotencyKey, taskInstanceId: instance.id };
      // The legacy fields keep stage scripts written for `run: { type: script }` working unchanged.
      const input = {
        ...request, context,
        issue, workspace, repository: context.repository ? { ...context.repository, folder: resolveFilesystemPath(context.repository.folder) } : repository,
        runId: instance.idempotencyKey, stageId: instance.stage,
        attempt: context.run?.attempt, feedback: context.run?.feedback ?? null,
      };
      const variables = scriptRunVariables(deps.config, {
        runId: instance.idempotencyKey, repositoryId: deps.repository.id, itemId: String(issue.id), stageId: instance.stage,
        step: config.settings?.environment,
      });
      const folder = workspace ?? repository.folder;
      const execution = deps.execution ?? localBackend;
      const placement = resolvePlacement(deps.config, { repositoryId: deps.repository.id, stageId: instance.stage }, config);
      let prepared: PreparedExecution;
      if (config.sandbox === false) {
        if (placement.where === "remote") throw new InfrastructureError(`script.run ${phase}: the step cannot run on a worker: sandbox: false runs it directly on this host`);
        prepared = await execution.script({
          confinement: "host", command: scriptCommand(config.script, config.interpreter),
          workingDirectory: resolveFilesystemPath(folder), environment: resolvePathEnvironment(variables),
        });
      } else {
        try {
          const confined = (here: boolean) => confinedScriptJob({
            config: deps.config, repositoryId: deps.repository.id, repositoryFolder: repository.folder, workspace,
            stageId: instance.stage, instanceKey: `${instance.id}\0${instance.idempotencyKey}`,
            script: config.script, interpreter: config.interpreter, readableFiles: config.readableFiles, step: config.settings,
            env: variables, signal: deps.signal,
            item: { id: String(issue.id), stepId: instance.id, branch: activeWorkspace?.branch ?? null, baseBranch: deps.repository.baseBranch },
            here,
          });
          prepared = await execution.script(await confined(false)).catch(async (error: unknown) => {
            // A worker that still holds an earlier attempt keeps the step: it must not run twice at once.
            if (!(error instanceof NoWorkerError) || error.earlierAttempt || placement.where !== "prefer-remote") throw error;
            return execution.script(await confined(true));
          });
        } catch (error) {
          if (error instanceof NoWorkerError) throw error;
          // A setup failure is infrastructure: it never runs the script on the host and records no result.
          throw new InfrastructureError(`script.run ${phase}: cannot start ${config.script} in the sandbox: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        }
      }
      const { container } = prepared;
      let failed = false;
      try {
        const request = container ? inContainer(input, workspace !== null) : resolveProcessInput(input);
        return await collectProcess(prepared.start(JSON.stringify(request)), {
          interruptGraceMs: deps.config?.settings?.interruptGraceMs ?? 10_000, signal: deps.signal,
        });
      } catch (error) {
        failed = true;
        if (error instanceof RunnerProcessError && error.exitCode === EX_TEMPFAIL) {
          throw new TransientScriptError(`script.run ${phase}: ${config.script} exited ${EX_TEMPFAIL} (temporary failure)${error.stderr.trim() ? `: ${tail(error.stderr)}` : ""}`, { cause: error });
        }
        if (error instanceof ExecutionLostError) throw new InfrastructureError(`script.run ${phase}: ${error.message}`, { cause: error });
        // The engines themselves exit 125 (the engine failed), 126 (the command cannot be invoked) and 127 (not found) when the container could not
        // start, and write nothing to stdout; a script that exits with one of them after producing output failed on its own.
        if (container && error instanceof RunnerProcessError && error.exitCode !== null && ENGINE_FAILURES.includes(error.exitCode) && error.stdout.trim() === "") {
          throw new InfrastructureError(`script.run ${phase}: the ${container.engine} container for ${config.script} could not start (exit ${error.exitCode})${error.stderr.trim() ? `: ${tail(error.stderr)}` : ""}`, { cause: error });
        }
        if (error instanceof RunnerProcessError) throw new InfrastructureError(`script.run ${phase} failed: ${error.message}`, { cause: error });
        // The engine client could not even be spawned.
        if (container) throw new InfrastructureError(`script.run ${phase}: the ${container.engine} container for ${config.script} could not start: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
        throw error;
      } finally {
        try {
          await prepared.close();
        } catch (error) {
          // A container that may still run must not be reported as a finished step; an earlier failure keeps its own error.
          if (container && !failed) throw new InfrastructureError(`script.run ${phase}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
          if (container) log.warn("Container cleanup failed after a failed script step", { script: config.script }, error);
        }
      }
    };
    const apply = async () => {
      const { stdout } = await call("apply");
      throwIfTransient(config.script, stdout);
      return pass(toResult(config.recovery, parseOutput("script.run", "apply", applyOutput, stdout), null, tail(stdout)));
    };

    const go = async () => {
      if (config.recovery === "replay-safe" || !instance.resumed) return apply();

      const { stdout } = await call("observe");
      const observation = parseOutput("script.run", "observe", observeOutput, stdout);
      if (observation.state === "not-applied") return apply();
      if (observation.state === "indeterminate") {
        return fail(observation.reason, { route: { stop: "needs-intervention" } });
      }
      const applied = applyOutput.parse(observation.result);
      return pass(toResult("reconcile", applied, observation.operationId, tail(stdout)));
    };
    try {
      return await go();
    } catch (error) {
      if (!(error instanceof NoWorkerError)) throw error;
      return waitForWorker(error);
    }
  },
};

const succeeded: TaskDefinition<z.output<typeof succeededConfig>> = {
  name: "script.succeeded",
  kind: "check",
  description: "Passes when the named `script.run` instance's captured result passed; otherwise fails with the script's reason (falling back to its summary) and output tail.",
  reads: ["script"],
  writes: [],
  invalidates: [],
  config: succeededConfig,
  run({ context, config }) {
    const result = context.script?.results[config.run];
    if (!result) return fail(`script ${config.run} has no result`);
    return result.passed ? pass() : fail(result.reason?.trim() || result.summary, { details: result.outputTail });
  },
};

export const scriptGroup = defineGroup<ScriptTaskDeps>("script", [run, succeeded]);
