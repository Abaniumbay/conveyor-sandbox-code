// A whole delivery world with fakes at the outside edges only: the packaged default
// configuration (examples/config, included with `!include builtin:`) with one repository, real git (a bare origin, a clone and the real
// WorkspaceManager), a fake code host, CI provider, GitHub items adapter and harness, and real
// `bun run` deploy/verify scripts. `drive` stands in for the reconciler between stages: it applies
// the labels the engine wrote and makes the next stage ready.

import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";

import type { CiChange, CiProvider, CiRun, CiTestReportLocator } from "../../src/app/ci-provider";
import { ConveyorService } from "../../src/app/service";
import { CodeHostRegistry } from "../../src/codehost/registry";
import type { ChangeDelivery, ChangeRequest, CodeHost } from "../../src/codehost/types";
import { loadConfig } from "../../src/config/load";
import { DEFAULT_CI_TYPE } from "../../src/core/plugins";
import { ConveyorStore, type StoredIssue } from "../../src/db/store";
import { CriterionApprovals, criterionTextHash } from "../../src/db/review-records";
import type { Harness, HarnessRunInput } from "../../src/harness/types";
import { codexProfile } from "../../src/plugins/codex/profile";
import { claudeCodeProfile } from "../../src/plugins/claude-code/profile";
import { EMPTY_USAGE, UNAVAILABLE_COST, type RunEnvelope } from "../../src/runner/result";
import { criteriaDigest, parseManagedSections, renderTestPlanSection, upsertManagedSection } from "../../src/source/managed-sections";
import type { SourceIssue } from "../../src/source/types";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { renderBreakdownPlan } from "../../src/tasks/breakdown";
import { dispatchTool } from "../../src/tasks/dispatch";
import { criteriaOf } from "../../src/tasks/item";
import type { WaitEventListenerFactory } from "../../src/source/events";
import { githubPlugins } from "./plugins";
import { z } from "zod";

/** A provider schema that accepts any entry: these tests are not about provider configuration. */
const anyProvider = z.object({ type: z.string() }).passthrough();

const EXAMPLES = path.resolve(import.meta.dir, "../../examples");
export const REQUIRED_DESCRIPTION = "The implementation explains how the feature satisfies its pull-request criterion.";
export const CRITERIA_BODY = "<!-- conveyor:acceptance-criteria:start -->\n- [ ] The pull request explains how it works <!-- conveyor:criterion:works -->\n<!-- conveyor:acceptance-criteria:end -->\n";

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = Bun.spawn(["git", "-c", "user.email=t@example.test", "-c", "user.name=Tests", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}

export interface DeliveryWorld {
  root: string;
  config: Awaited<ReturnType<typeof loadConfig>>;
  store: ConveyorStore;
  service: ConveyorService;
  host: FakeHost;
  ci: { runs: CiRun[]; starts: number; reruns: number; lists: number };
  /** Every agent invocation: the stage it ran for, in order. */
  agentRuns: string[];
  /** Every prompt an agent was started with, in order, with the stage it ran for. */
  prompts: Array<{ stage: string; prompt: string }>;
  /** Every read of the quality report locator: the commit asked for, in order. */
  qualityReads: string[];
  /** Every distinct head the fake code host has had, in order. */
  heads: string[];
  /** Every script invocation (`deploy` or `verify`), in order. */
  scriptRuns: string[];
  /** The label sets the engine wrote to the source, in order. */
  labelWrites: string[][];
  /** The stages the item was executed at, one entry per execute call. */
  executed: string[];
  /** Executes the item's current stage once, as the scheduler would. */
  step(): Promise<void>;
  /** Runs the item until it is done (or the step limit); returns the stages it advanced through. */
  drive(limit?: number): Promise<void>;
  /** GitHub closes the source issue, as a person or a late auto-close would, and delivers the signed `issues.closed` webhook. */
  closeIssueOnGitHub(): Promise<void>;
  /** GitHub delivers the signed `issues` webhook of `action` for the issue as it is now. */
  deliverIssueEvent(action: string, deliveryId: string): Promise<void>;
  /** A person edits the issue's labels on GitHub; the next sync reads them. */
  editLabelsOnGitHub(edit: (labels: string[]) => string[]): void;
  /** The labels the source issue carries now. */
  sourceLabels(): string[];
  close(): Promise<void>;
}

/** What a test hook is told, and the one thing it may do: push a real new commit, which becomes the head. */
export interface HookEvent { stage: string; count: number; host: FakeHost; pushCommit(name: string): Promise<string> }

export interface FakeHost extends CodeHost {
  headSha: string;
  merges: Array<{ id: string; expectedHeadSha?: string }>;
  state: ChangeRequest["state"];
  descriptionUpdates: number;
  humanBodyEdits: number;
  pushes: number;
  ensures: number;
  checklistUpdates: number;
}

function fakeHost(options: { afterChecklistUpdate?: () => void; onHead?: (sha: string) => void } = {}): FakeHost {
  const id = "github:owner/conveyor#pr-5";
  let body = "";
  let headSha = "";
  const host: FakeHost = {
    get headSha() { return headSha; },
    set headSha(value: string) { headSha = value; if (value) options.onHead?.(value); },
    merges: [],
    state: "open",
    descriptionUpdates: 0,
    humanBodyEdits: 0,
    pushes: 0,
    ensures: 0,
    checklistUpdates: 0,
    async pushBranch(input) {
      host.pushes += 1;
      await git(input.workspace.path, "push", "--set-upstream", "origin", input.workspace.branch);
      host.headSha = await git(input.workspace.path, "rev-parse", "HEAD");
      return { pushed: true };
    },
    async ensureChange() { host.ensures += 1; return change(); },
    async getChange() { return change(); },
    async readFileAtRevision() { return "feature\n"; },
    async listChangedPaths(input) {
      // The authoritative head read: an expected head that is no longer the head has moved.
      if (input.expectedHeadSha !== undefined && input.expectedHeadSha !== host.headSha) return { available: false, reason: "head-moved" };
      return { available: true, paths: [] };
    },
    sourceFileUrl(input) { return `https://example.com/${input.headSha}/${input.path}#L${input.line}`; },
    async mergeChange(input) {
      host.merges.push({ id: input.id, ...(input.expectedHeadSha ? { expectedHeadSha: input.expectedHeadSha } : {}) });
      host.state = "merged";
      return { merged: true, sha: "merge-sha" };
    },
    async setChangeChecklist(input) {
      host.checklistUpdates += 1;
      body = upsertManagedSection(body, "acceptance-criteria", input.markdown, parseManagedSections(body).revision);
      options.afterChecklistUpdate?.();
    },
    async setChangeDescription(input) {
      const updated = upsertManagedSection(body, "description", input.markdown, parseManagedSections(body).revision);
      if (updated !== body) host.descriptionUpdates += 1;
      body = updated;
      return change();
    },
    async getChangeDelivery(): Promise<ChangeDelivery> {
      const current = change();
      return {
        change: current, checks: [],
        pullRequest: {
          number: 5, url: current.url, state: current.state, merged: current.state === "merged", mergedAt: null,
          mergeCommitSha: current.state === "merged" ? "merge-sha" : null, draft: false, mergeState: "clean",
          headBranch: "", headSha: host.headSha, baseBranch: "main",
        },
      };
    },
    async createFinding() { return { url: "https://example.test/finding", projection: "comment:1" }; },
    async resolveFindingProjection() {},
    async resolveNativeFinding() {},
    async deleteBranch() { return "deleted" as const; },
    async listReviewArtifacts() { return []; },
    async listReviewThreadStates() { return []; },
  };
  const change = (): ChangeRequest => ({
    id, number: 5, url: "https://github.com/owner/conveyor/pull/5", state: host.state, headSha: host.headSha,
    draft: false, mergeable: true, body,
  });
  return host;
}

const envelope = (summary: string): RunEnvelope => ({
  stageResult: { outcome: "success", status: "done", summary, reason: null, metrics: {} },
  sessionId: null, usage: { ...EMPTY_USAGE }, cost: { ...UNAVAILABLE_COST }, durationMs: 1, exitCode: 0, artifacts: [], stderr: "",
});

export async function deliveryWorld(options: {
  requireDescription?: boolean;
  pauseBeforeChangeEnsure?: boolean;
  pauseBeforeCiStart?: boolean;
  /** CI fails the first head with this log; the implementation attempt that follows pushes a new head, which passes. */
  ciFailsFirstHead?: string;
  deployScript?: string;
  /** Leave the deploy and verify steps on the default sandbox instead of `sandbox: false`. */
  sandboxedScripts?: boolean;
  interruptGrace?: string;
  /** GitHub closes the issue after the merge, as `Closes #n` does. False models a dropped auto-close. Default true. */
  githubClosesIssue?: boolean;
  /** Use the public service scheduling and pause lifecycle instead of the delivery driver. */
  publicLifecycle?: boolean;
  /** Called with the name of every request the service makes to GitHub, as it is made. */
  onGithubCall?: (method: string) => void | Promise<void>;
  /** Every agent invocation fails with this error before doing any work, as a crashed runner does. */
  agentFailure?: Error;
  /** The summary every agent run reports, in place of "<stage> done". */
  agentSummary?: string;
  /** Extra `settings` entries of the configuration, such as `history` or `retries`. */
  settings?: Record<string, unknown>;
  /** The service's pull request event listener. */
  waitEvents?: WaitEventListenerFactory;
  /** Reads a commit's CI runs instead of the fake provider, as a test that goes through the GitHub client does. */
  ciList?: CiProvider["list"];
  /** The repository's CI settings: its mode and the quality report locator. Default: required, JUnit only. */
  ci?: { mode?: "required" | "advisory"; quality?: CiTestReportLocator };
  /** The runs CI lists for a head, in place of `world.ci.runs`; `heads` is every head so far, oldest first. */
  ciRunsFor?: (head: string, heads: readonly string[]) => CiRun[] | undefined;
  /** The quality report the provider serves for a head (`null`: none; `heads` as above). */
  qualityReport?: (head: string, heads: readonly string[]) => string | null;
  /** The JUnit report the provider serves for a head, in place of the one with the linked test. */
  junitReport?: (head: string) => string;
  /** Implementation runs after the first push a new head, as a fix after a return does: all of them, or those the function accepts (by run number). */
  pushOnReturn?: boolean | ((run: number) => boolean);
  /** Called as an agent for `stage` starts, `count` being how many times that stage has run its agent. */
  onAgent?: (event: HookEvent) => void | Promise<void>;
  /** Called as the driver executes `stage`, `count` being how many times it has executed it. */
  onExecute?: (event: HookEvent) => void | Promise<void>;
} = {}): Promise<DeliveryWorld> {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-delivery-world-"));
  const directory = path.join(root, "config");
  await mkdir(directory, { recursive: true });

  // Real git: a bare origin and the repository clone the worktrees are cut from.
  const origin = path.join(root, "origin.git");
  const folder = path.join(root, "repos", "conveyor");
  await mkdir(folder, { recursive: true });
  await git(root, "init", "--bare", "-b", "main", origin);
  await git(folder, "init", "-b", "main");
  await git(folder, "remote", "add", "origin", origin);
  await writeFile(path.join(folder, "README.md"), "# repo\n");
  await git(folder, "add", "README.md");
  await git(folder, "commit", "-m", "initial");
  await git(folder, "push", "--set-upstream", "origin", "main");

  // Operator scripts are real `bun run` scripts; they record each run.
  const scriptLog = path.join(root, "scripts.log");
  const script = (name: string) => `import { appendFileSync } from "node:fs";\nawait Bun.stdin.text();\nappendFileSync(${JSON.stringify(scriptLog)}, "${name}\\n");\nconsole.log(JSON.stringify({ outcome: "success", summary: "${name} done" }));\n`;
  await writeFile(path.join(root, "deploy.ts"), options.deployScript ?? script("deploy"));
  await writeFile(path.join(root, "verify.ts"), script("verify"));

  // The delivery flows test delivery, not confinement: their scripts run on the host (and log outside the workspace),
  // unless a test asks for the default sandbox.
  const scriptMode = options.sandboxedScripts ? {} : { sandbox: false };
  const example = parse(await readFile(path.join(EXAMPLES, "local/repositories.example.yaml"), "utf8")) as { repositories: Record<string, any> };
  const repository = { ...example.repositories.service, address: "owner/conveyor", folder };
  if (options.ci) repository.ci = { ...repository.ci, ...(options.ci.mode ? { mode: options.ci.mode } : {}), ...(options.ci.quality ? { quality: options.ci.quality } : {}) };
  repository.overrides = {
    stages: {
      deploy: { actions: { deployScript: { with: { script: path.join(root, "deploy.ts"), recovery: "replay-safe", ...scriptMode } } } },
      verify: { actions: { verifyScript: { with: { script: path.join(root, "verify.ts"), recovery: "replay-safe", ...scriptMode } } } },
    },
  };
  const entrypoint = path.join(directory, "conveyor.yaml");
  await writeFile(entrypoint, [
    stringify({
      settings: {
        database: path.join(root, "data/conveyor.sqlite"), logs: path.join(root, "data/logs"),
        workspaces: path.join(root, "data/worktrees"), artifacts: path.join(root, "data/artifacts"),
        ...(options.interruptGrace === undefined ? {} : { interruptGrace: options.interruptGrace }),
        ...options.settings,
      },
      repositories: { conveyor: repository },
    }),
    ...["providers", "harnesses", "agents", "stages"].map((section) => `${section}: !include builtin:${section}.yaml`),
    "",
  ].join("\n"));
  const config = await loadConfig(entrypoint, undefined, { home: root });
  const store = await ConveyorStore.open(config.settings.database, { contextSummaryBytes: config.settings.history.contextSummaryBytes });
  store.upsertRepository({ id: "conveyor", configName: "conveyor", source: "github", address: "owner/conveyor", folder, configHash: config.hash });

  const heads: string[] = [];
  const qualityReads: string[] = [];
  const prompts: Array<{ stage: string; prompt: string }> = [];
  let pauseBeforeCiStart = options.pauseBeforeCiStart ?? false;
  const host = fakeHost({
    onHead: (sha) => { if (!heads.includes(sha)) heads.push(sha); },
    afterChecklistUpdate: () => {
      if (!pauseBeforeCiStart) return;
      pauseBeforeCiStart = false;
      store.pauseRepository("conveyor", "operator", "Pause before CI dispatch");
    },
  });
  const ci = {
    runs: [{ id: "1", name: "Tests", url: "https://ci.test/1", state: options.ciFailsFirstHead === undefined ? "passed" : "failed", canRerun: false, hasLog: true }] as CiRun[],
    starts: 0,
    reruns: 0,
    lists: 0,
  };
  const provider: CiProvider = {
    async start() { ci.starts += 1; return []; },
    async list(change: CiChange, commit: string) { ci.lists += 1; return options.ciList ? options.ciList(change, commit) : options.ciRunsFor?.(commit, heads) ?? ci.runs; },
    async rerun() { ci.reruns += 1; },
    async definitions() { return { defined: true, provable: true, summary: "Tests workflow" }; },
    async log() { return options.ciFailsFirstHead ?? ""; },
    async reports(_change: CiChange, commit: string, _runs: readonly CiRun[], locator: CiTestReportLocator) {
      if (options.ci?.quality && locator.artifact === options.ci.quality.artifact) {
        qualityReads.push(commit);
        const content = options.qualityReport?.(commit, heads) ?? null;
        return content === null ? [] : [{ runId: "1", artifactId: "2", path: "quality-report.json", content }];
      }
      return [{ runId: "1", artifactId: "1", path: locator.path, content: options.junitReport?.(commit) ?? '<testsuite><testcase name="feature"/></testsuite>' }];
    },
  };
  const agentRuns: string[] = [];
  let implementationRuns = 0;
  const labelWrites: string[][] = [];
  let sourceIssue: SourceIssue | null = null;
  const github = {
    replaceConveyorLabels: async (_address: string, number: number, requested: string[], preserveLabels: readonly string[] = []) => {
      if (!sourceIssue || sourceIssue.number !== number) throw new Error(`unknown source issue ${number}`);
      // Same contract as GitHubAdapter: a preserved label keeps its current presence and
      // cannot be added or removed through the requested list.
      const preserve = new Set(preserveLabels);
      const labels = [
        ...requested.filter((label) => !preserve.has(label)),
        ...sourceIssue.labels.filter((label) => preserve.has(label)),
      ];
      labelWrites.push([...labels]);
      sourceIssue = { ...sourceIssue, labels: [...labels], updatedAt: new Date(Math.max(Date.now(), Date.parse(sourceIssue.updatedAt) + 1)).toISOString() };
    },
    addComment: async () => 1,
    listIssues: async () => sourceIssue ? [sourceIssue] : [],
    getIssue: async (_address: string, number: number) => {
      if (!sourceIssue || sourceIssue.number !== number) throw new Error(`unknown source issue ${number}`);
      return sourceIssue;
    },
    getIssueProvenance: async () => ({
      enrollment: { login: "maintainer" }, title: { login: "maintainer" }, body: { login: "maintainer" },
    }),
    collaboratorPermission: async () => "write" as const,
    listSubIssues: async () => [],
    listDependencies: async () => [],
    upsertStatusComment: async () => 1,
    // The organization defines issue types and the Effort field; mirror the metadata
    // written by the simulated refinement tool as GitHub's current field snapshot.
    listIssueTypes: async () => ["Task", "Bug", "Feature"],
    listIssueFields: async () => [{ id: 1, name: "Effort", dataType: "single_select", options: ["High", "Medium", "Low"] }],
    getIssueFieldValues: async () => store.getIssue("issue")?.metadata.fields ?? {},
  };

  const pushCommit = async (name: string): Promise<string> => {
    const workspace = store.getActiveWorkspace("issue");
    if (!workspace) throw new Error("the item has no workspace to push from");
    await writeFile(path.join(workspace.path, `${name}.txt`), `${name}\n`);
    await git(workspace.path, "add", `${name}.txt`);
    await git(workspace.path, "commit", "-m", `Push ${name}`);
    await git(workspace.path, "push", "origin", workspace.branch);
    host.headSha = await git(workspace.path, "rev-parse", "HEAD");
    return host.headSha;
  };
  const harness: Harness = {
    id: "fake",
    capabilities: { sessionResume: false },
    profile: codexProfile,
    async run(input: HarnessRunInput): Promise<RunEnvelope> {
      const stage = /"stageId": "([\w-]+)"/.exec(input.prompt)?.[1] ?? "unknown";
      agentRuns.push(stage);
      prompts.push({ stage, prompt: input.prompt });
      await options.onAgent?.({ stage, count: agentRuns.filter((entry) => entry === stage).length, host, pushCommit });
      if (options.agentFailure) throw options.agentFailure;
      if (stage === "refinement") {
        // darya: criteria, a system label, the type, Effort and the Refinement section, as the item.set* tools would write them.
        const issue = store.getIssue("issue")!;
        let body = `${CRITERIA_BODY}\n<!-- conveyor:refinement:start -->\n## Refinement\n\nA small feature.\n<!-- conveyor:refinement:end -->\n`;
        body = upsertManagedSection(body, "breakdown", renderBreakdownPlan({ decision: "no-split", review: "proposed" }), parseManagedSections(body).revision);
        store.upsertIssue({ ...issue, body, labels: [...issue.labels, "backend"], sourceUpdatedAt: new Date().toISOString() });
        // item.setType / item.setFields keep the type and Effort in the store as well as on GitHub.
        store.setIssueMetadata(issue.id, { type: "Feature", fields: { Effort: "Low" } });
      } else if (stage === "refinement-review") {
        const issue = store.getIssue("issue")!;
        const body = upsertManagedSection(issue.body, "breakdown", renderBreakdownPlan({ decision: "no-split", review: "approved" }), parseManagedSections(issue.body).revision);
        store.upsertIssue({ ...issue, body, sourceUpdatedAt: new Date().toISOString() });
      } else if (stage === "planning") {
        // tara: the plan item.setTestPlan would record, one case for the criterion.
        const issue = store.getIssue("issue")!;
        const plan = renderTestPlanSection({
          criteriaDigest: criteriaDigest(criteriaOf(issue.body)),
          cases: [{ id: "works.1", criterionId: "works", proves: "the pull request explains how it works", boundary: "none", setup: "a change", action: "read the description", expected: "it explains", kind: "behaviour" }],
          constraints: { mustNotTouch: [], reuse: [], redLines: [] },
        });
        const body = upsertManagedSection(issue.body, "test-plan", plan, parseManagedSections(issue.body).revision);
        store.upsertIssue({ ...issue, body, sourceUpdatedAt: new Date().toISOString() });
      } else if (stage === "implementation") {
        implementationRuns += 1;
        if (implementationRuns === 1) {
          // kaveh: writes a failing-test claim before Conveyor creates the change.
          await writeFile(path.join(input.workspace, "feature.txt"), "feature\n");
          await git(input.workspace, "add", "feature.txt");
          await git(input.workspace, "commit", "-m", "Add the feature");
          const run = store.listRunsForStage("issue", "implementation", "producer")[0];
          if (!run) throw new Error("the implementation tool call requires its active run");
          const actor = { id: "kaveh", name: "Kaveh", title: "Senior Developer" };
          await dispatchTool(
            {
              name: "change.recordCriterionTests",
              input: { criteria: [{ criterionId: "works", tests: [{ name: "feature", file: "feature.txt", caseId: "works.1" }] }] },
              actor,
              grant: { runId: run.id, stageId: "implementation", issueScoped: true, actor, tasks: new Set(["change.recordCriterionTests"]) },
            },
            {
              registry: createTaskRegistry(),
              deps: () => ({
                store, config, items: github as never,
                repository: { id: "conveyor", address: "owner/conveyor", folder, baseBranch: "main" },
                issueId: "issue", sourceGuidance: "", git: {} as never, workspaces: {} as never,
                codeHost: host,
              }),
              liveHeadSha: async () => store.getCurrentPullRequest("issue") ? host.headSha : null,
              store,
            },
          );
          const branch = await git(input.workspace, "rev-parse", "--abbrev-ref", "HEAD");
          await git(input.workspace, "push", "--set-upstream", "origin", branch);
          host.headSha = await git(input.workspace, "rev-parse", "HEAD");
          if (options.pauseBeforeChangeEnsure) store.pauseRepository("conveyor", "operator", "Pause before opening change");
        } else if ((options.ciFailsFirstHead !== undefined || (typeof options.pushOnReturn === "function" ? options.pushOnReturn(implementationRuns) : options.pushOnReturn)) && implementationRuns >= 2) {
          // kaveh: fixes the failing check and pushes new work, which is a new head whose CI passes.
          await writeFile(path.join(input.workspace, `fix-${implementationRuns}.txt`), "fix\n");
          await git(input.workspace, "add", `fix-${implementationRuns}.txt`);
          await git(input.workspace, "commit", "-m", "Fix the failing check");
          const branch = await git(input.workspace, "rev-parse", "--abbrev-ref", "HEAD");
          await git(input.workspace, "push", "origin", branch);
          host.headSha = await git(input.workspace, "rev-parse", "HEAD");
          if (options.ciFailsFirstHead !== undefined) ci.runs = [{ id: "2", name: "Tests", url: "https://ci.test/2", state: "passed", canRerun: false, hasLog: true }];
        } else if (options.requireDescription) {
          // kaveh: follows the criterion's request through the granted agent tool, not a human body edit.
          const run = store.listRunsForStage("issue", "implementation", "producer")[0];
          const pullRequest = store.getCurrentPullRequest("issue");
          if (!run || !pullRequest) throw new Error("the implementation tool call requires its active run and pull request");
          const actor = { id: "kaveh", name: "Kaveh", title: "Senior Developer" };
          await dispatchTool(
            {
              name: "change.setMetadata",
              input: { description: REQUIRED_DESCRIPTION },
              actor,
              grant: { runId: run.id, stageId: "implementation", issueScoped: true, actor, tasks: new Set(["change.setMetadata"]) },
            },
            {
              registry: createTaskRegistry(),
              deps: () => ({
                store, config, items: github as never,
                repository: { id: "conveyor", address: "owner/conveyor", folder, baseBranch: "main" },
                issueId: "issue", sourceGuidance: "", git: {} as never, workspaces: {} as never,
                codeHost: host,
              }),
              liveHeadSha: async () => host.headSha,
              store,
            },
          );
        }
      } else if (stage === "review") {
        // shirin approves only after the implementation agent has supplied the requested explanation.
        const issue = store.getIssue("issue")!;
        const body = (await host.getChange({ address: "owner/conveyor", id: "github:owner/conveyor#pr-5" })).body ?? "";
        const description = parseManagedSections(body).sections.description;
        if (!options.requireDescription || description === REQUIRED_DESCRIPTION) {
          const approvals = new CriterionApprovals(store.sqlite());
          for (const criterion of criteriaOf(issue.body)) {
            approvals.approve({
              issueId: issue.id, criterionId: criterion.id, reviewer: "shirin", headSha: host.headSha,
              checkedAt: new Date().toISOString(), textHash: criterionTextHash(criterion.text),
            });
          }
        }
      }
      return envelope(options.agentSummary ?? `${stage} done`);
    },
  };

  const observed = options.onGithubCall
    ? new Proxy(github, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? (...args: unknown[]) => {
          const held = options.onGithubCall!(String(property));
          return held ? held.then(() => value(...args)) : value(...args);
        } : value;
      },
    })
    : github;
  // The public lifecycle reads CI from the simulated GitHub; otherwise the fake CI provider answers.
  const plugins = options.publicLifecycle
    ? githubPlugins(config, observed as never)
    : githubPlugins(config, observed as never, undefined, [{ role: "ci", configSchema: anyProvider, type: DEFAULT_CI_TYPE, create: () => provider }]);
  const service = new ConveyorService(config, store, observed as never, {
    plugins,
    harnesses: { codex: harness, "claude-code": { ...harness, profile: claudeCodeProfile } },
    codeHosts: new CodeHostRegistry().register("github", host),
    ...(options.waitEvents ? { waitEvents: options.waitEvents } : {}),
  });
  if (!options.publicLifecycle) {
    Object.assign(service as object, {
      reconcileRepository: async () => {}, updateStatusComment: async () => {}, schedule: () => {},
    });
  }

  store.upsertIssue({
    id: "issue", repositoryId: "conveyor", sourceNumber: 1, sourceUrl: "https://github.com/owner/conveyor/issues/1",
    title: "Add the feature", body: "A feature request.", sourceState: "open", labels: ["conveyor", "conveyor:refinement"],
    sourceUpdatedAt: "2026-01-01T00:00:00Z",
  });
  sourceIssue = {
    id: "issue", number: 1, url: "https://github.com/owner/conveyor/issues/1", title: "Add the feature", body: "A feature request.",
    state: "open", labels: ["conveyor", "conveyor:refinement"], updatedAt: "2026-01-01T00:00:00Z",
  };
  store.setIssueProjection("issue", { stage: "refinement", state: "active", warning: null });
  store.setQueueRank("issue", store.nextQueueRank());
  store.setStageState({ issueId: "issue", stageId: "refinement", status: "ready", feedbackCycle: 0, configHash: config.hash });

  const executed: string[] = [];
  const world: DeliveryWorld = {
    root, config, store, service, host, ci, agentRuns, prompts, qualityReads, heads, labelWrites, executed,
    get scriptRuns() {
      try { return readFileSync(scriptLog, "utf8").split("\n").filter(Boolean); } catch { return []; }
    },
    async step() {
      await (service as unknown as { execute(i: StoredIssue, s: AbortSignal): Promise<void> }).execute(store.getIssue("issue")!, new AbortController().signal);
    },
    async drive(limit = 40) {
      const controller = new AbortController();
      for (let step = 0; step < limit; step++) {
        const state = store.getStageState("issue")!;
        if (state.status === "done") return;
        if (state.status === "awaiting-source") {
          // The reconciler: read back the labels the engine wrote and make the next stage ready.
          const labels = labelWrites.at(-1)!;
          const issue = store.getIssue("issue")!;
          store.upsertIssue({ ...issue, labels, sourceUpdatedAt: new Date().toISOString() });
          if (labels.includes("conveyor:done")) {
            store.setIssueProjection("issue", { stage: state.stageId, state: "done", warning: null });
            store.setStageState({ issueId: "issue", stageId: state.stageId, status: "done", feedbackCycle: 0, configHash: config.hash });
          } else {
            store.setIssueProjection("issue", { stage: state.stageId, state: "active", warning: null });
            store.setStageState({ issueId: "issue", stageId: state.stageId, status: "ready", feedbackCycle: 0, configHash: config.hash });
          }
          continue;
        }
        if (host.state === "merged" && options.githubClosesIssue !== false) {
          const issue = store.getIssue("issue")!;
          if (issue.sourceState !== "closed") store.upsertIssue({ ...issue, sourceState: "closed", sourceStateReason: "completed", sourceUpdatedAt: new Date().toISOString() });
        }
        // CI's settle window is wall-clock: age the first sighting instead of waiting for it.
        store.sqlite().query("UPDATE ci_marks SET created_at = ? WHERE kind = 'first-seen'").run("2000-01-01T00:00:00.000Z");
        executed.push(state.stageId);
        await options.onExecute?.({ stage: state.stageId, count: executed.filter((entry) => entry === state.stageId).length, host, pushCommit });
        await (service as unknown as { execute(i: StoredIssue, s: AbortSignal): Promise<void> }).execute(store.getIssue("issue")!, controller.signal);
      }
      throw new Error(`the item did not finish in ${limit} steps; at ${JSON.stringify(store.getStageState("issue"))}`);
    },
    async closeIssueOnGitHub() {
      sourceIssue = { ...sourceIssue!, state: "closed", stateReason: "completed", updatedAt: new Date(Date.now() + 5).toISOString() };
      await world.deliverIssueEvent("closed", "close-1");
    },
    async deliverIssueEvent(action, deliveryId) {
      const body = new TextEncoder().encode(JSON.stringify({
        action, repository: { full_name: "owner/conveyor" }, sender: { login: "maintainer" },
        issue: {
          id: 1, number: 1, html_url: sourceIssue!.url, title: sourceIssue!.title, body: sourceIssue!.body, state: sourceIssue!.state,
          state_reason: sourceIssue!.stateReason ?? null, labels: sourceIssue!.labels, updated_at: sourceIssue!.updatedAt,
        },
      }));
      const secret = "delivery-world-secret";
      const previous = process.env.CONVEYOR_GITHUB_WEBHOOK_SECRET;
      // The driver stubs the reconciler; the retry the webhook triggers needs the real one to read the source back.
      const stub = Object.getOwnPropertyDescriptor(service, "reconcileRepository");
      if (stub) delete (service as unknown as Record<string, unknown>).reconcileRepository;
      process.env.CONVEYOR_GITHUB_WEBHOOK_SECRET = secret;
      try {
        const signature = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
        await service.handleWebhook(body, new Headers({ "x-hub-signature-256": signature, "x-github-delivery": deliveryId, "x-github-event": "issues" }));
        await service.webhooksSettled();
      } finally {
        if (stub) Object.defineProperty(service, "reconcileRepository", stub);
        if (previous === undefined) delete process.env.CONVEYOR_GITHUB_WEBHOOK_SECRET;
        else process.env.CONVEYOR_GITHUB_WEBHOOK_SECRET = previous;
      }
    },
    editLabelsOnGitHub(edit) {
      sourceIssue = { ...sourceIssue!, labels: edit([...sourceIssue!.labels]), updatedAt: new Date(Math.max(Date.now(), Date.parse(sourceIssue!.updatedAt) + 1)).toISOString() };
    },
    sourceLabels() { return [...sourceIssue!.labels]; },
    async close() { await service.close(); await rm(root, { recursive: true, force: true }); },
  };
  return world;
}
