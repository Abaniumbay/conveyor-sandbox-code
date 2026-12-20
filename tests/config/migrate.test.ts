import { afterEach, expect, test } from "bun:test";
import { cp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";

import { EXIT } from "../../src/cli/args";
import { runCli } from "../../src/cli/main";
import type { ConveyorConfig } from "../../src/config/load";
import type { CompiledPipeline } from "../../src/tasks/plan";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const LEGACY = path.join(import.meta.dir, "../fixtures/legacy-pipeline");
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const root = await shortTemporaryDirectory("conveyor-migrate-", { socketPath: "home/run/control.sock" });
  directories.push(root);
  const src = path.join(root, "source");
  const file = path.join(src, "conveyor.yaml");
  const target = path.join(root, "target");
  const home = path.join(root, "home");
  const cli = async (...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli([...argv, "--home", home], {
      out: (text) => out.push(text), err: (text) => err.push(text), environment: {}, interactive: false,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const script = async (relative: string) => {
    const filename = path.join(src, relative);
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, "export {};\n");
    return filename;
  };
  const core = {
    settings: { database: path.join(root, "state.sqlite"), logs: path.join(root, "logs"), workspaces: path.join(root, "ws"), artifacts: path.join(root, "art") },
    labels: { stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
    sources: { github: { type: "github" } },
  };
  const repository = (name: string, pipeline?: string) => ({
    source: "github", address: `owner/${name}`, folder: path.join(root, name), ...(pipeline && { pipeline }),
  });
  const entrypoint = (directory: string) => path.join(directory, "conveyor.yaml");
  async function configJson<T>(command: "check" | "show", input: string): Promise<T> {
    const result = await cli("config", command, "--json", "--config", input);
    expect(result.code, result.err).toBe(EXIT.ok);
    return JSON.parse(result.out) as T;
  }
  return {
    root, src, file, target, core, repository, script, cli, entrypoint,
    migrate: (input = file, output = target, ...options: string[]) =>
      cli("config", "migrate", "--from", input, "--to", output, "--preserve-script-host", ...options),
    check: (input = entrypoint(target)) => configJson<Check>("check", input),
    show: (input = entrypoint(target)) => configJson<ConveyorConfig>("show", input),
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type ScriptWith = { script: string; recovery: string; sandbox?: boolean };
type Stage = ReturnType<typeof scriptStage>;
type Override = { with?: ScriptWith; wait?: { timeout: string } };
type RepositoryFile = { pipeline?: string; overrides: { stages: Record<string, {
  skip?: boolean;
  actions?: Record<string, Override>;
  "exit-gate"?: Record<string, { with: { run: string } }>;
}> } };
type Check = { valid: boolean; plans: CompiledPipeline[]; scriptSteps: Array<{ repository: string; stage: string; step: string; hostExecution: string }> };
type LegacyPipeline = { pipelines: Record<"service-delivery", { stages: Array<Stage | { id: string; run: { script?: string } }> }> };

async function yaml<T>(filename: string): Promise<T> {
  return parse(await readFile(filename, "utf8"), { logLevel: "silent" }) as T;
}

function scriptStage(id: string, script: string, recovery = "replay-safe", actionId: string | null = `${id}Script`, gateId = "succeeded") {
  return {
    id, concurrency: 1,
    actions: [{ ...(actionId === null ? {} : { id: actionId }), task: "script.run", with: { script, recovery } as ScriptWith }],
    "exit-gate": [{ id: gateId, task: "script.succeeded", with: { run: actionId ?? "script.run" } }],
  };
}

async function stagesFixture(f: Fixture) {
  return [
    scriptStage("deploy", await f.script("scripts/deploy.ts"), "reconcile", "deployScript", "deployed"),
    scriptStage("verify", await f.script("scripts/verify.ts")),
  ] as const;
}

async function pipelineFixture(f: Fixture) {
  const pipelines = {
    main: { stages: [
      scriptStage("verify", await f.script("scripts/verify.ts")),
      scriptStage("deploy", await f.script("scripts/deploy.ts")),
    ] },
    docs: { stages: [scriptStage("build", await f.script("scripts/build.ts"))] },
  };
  const repositories = { app: f.repository("app", "main"), guide: f.repository("guide", "docs"), reference: f.repository("reference", "docs") };
  return { pipelines, repositories };
}

async function writeConfig(f: Fixture, definitions: object, repositories: object, extra = "") {
  await mkdir(f.src, { recursive: true });
  await writeFile(f.file, "# Source configuration\n" + stringify({ ...f.core, ...definitions, repositories }) + extra);
}

function stage(check: Check, repository: string, id: string) {
  const result = check.plans.find((plan) => plan.repositoryId === repository)?.stages.find((stage) => stage.id === id);
  if (!result) throw new Error(`Missing stage ${repository}/${id}`);
  return result;
}

function action(check: Check, repository: string, stageId: string, id: string) {
  const result = stage(check, repository, stageId).actions.find((action) => action.id === id);
  if (!result) throw new Error(`Missing action ${repository}/${stageId}/${id}`);
  return result;
}

function expectExplicit(check: Check, ...steps: string[]) {
  expect(check.valid).toBe(true);
  expect(check.scriptSteps.map(({ repository, stage, step, hostExecution }) =>
    `${repository}/${stage}/${step}:${hostExecution}`).sort()).toEqual(steps.map((step) => `${step}:explicit`).sort());
}

function override(withBlock: ScriptWith, id = "deployScript") {
  return { stages: { deploy: { actions: { [id]: { with: withBlock } } } } };
}

async function repositoryOverride(f: Fixture, name = "app", output = f.target) {
  return yaml<RepositoryFile>(path.join(output, "repositories", `${name}.yaml`));
}

async function overriddenStages(f: Fixture) {
  const stages = await stagesFixture(f);
  const alternate = { script: await f.script("scripts/alt.ts"), recovery: "replay-safe" };
  await writeConfig(f, { stages }, {
    app: { ...f.repository("app"), overrides: override(alternate) }, web: f.repository("web"),
  });
  return alternate;
}

test("AC-1.1 marks installation-wide script steps", async () => {
  const f = await fixture();
  const stages = await stagesFixture(f);
  await writeConfig(f, { stages }, { app: f.repository("app") });
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  const written = await yaml<{ stages: Stage[] }>(f.entrypoint(f.target));
  expect(written.stages.map((s) => s.actions)).toEqual(stages.map((s) =>
    s.actions.map((a) => ({ ...a, with: { ...a.with, sandbox: false } }))));
  expectExplicit(await f.check(), "app/deploy/deployScript", "app/verify/verifyScript");
});

test("AC-1.2 marks multiple actions regardless of their existing sandbox values", async () => {
  const f = await fixture();
  const stages = await stagesFixture(f);
  const explicitHost = { script: await f.script("scripts/host.ts"), recovery: "replay-safe", sandbox: false };
  const explicitTrue = { script: await f.script("scripts/true.ts"), recovery: "replay-safe", sandbox: true };
  stages[0].actions.push({ id: "explicitHost", task: "script.run", with: explicitHost }, { id: "explicitTrue", task: "script.run", with: explicitTrue });
  await writeConfig(f, { stages }, { app: f.repository("app") });
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  const written = await yaml<{ stages: Stage[] }>(f.entrypoint(f.target));
  expect(written.stages.map((s) => s.actions)).toEqual(stages.map((s) =>
    s.actions.map((a) => ({ ...a, with: { ...a.with, sandbox: false } }))));
  expect(written.stages[0]?.actions[1]?.with).toEqual(explicitHost);
});

test("AC-2.1 marks named pipelines selected by repositories", async () => {
  const f = await fixture();
  const { pipelines, repositories } = await pipelineFixture(f);
  await writeConfig(f, { pipelines }, repositories);
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  const written = await yaml<typeof pipelines>(path.join(f.target, "pipelines.yaml"));
  expect(written.main.stages.map((s) => s.actions[0]?.with.sandbox)).toEqual([false, false]);
  expect(written.docs.stages.map((s) => s.actions[0]?.with.sandbox)).toEqual([false]);
  expectExplicit(await f.check(), "app/verify/verifyScript", "app/deploy/deployScript", "guide/build/buildScript", "reference/build/buildScript");
});

test("AC-2.2 marks an unused pipeline without changing its gate", async () => {
  const f = await fixture();
  const { pipelines, repositories } = await pipelineFixture(f);
  const audit = scriptStage("audit", await f.script("scripts/audit.ts"), "replay-safe", "auditScript", "audited");
  await writeConfig(f, { pipelines: { ...pipelines, spare: { stages: [audit] } } }, repositories);
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  const written = await yaml<{ spare: { stages: Stage[] } }>(path.join(f.target, "pipelines.yaml"));
  expect(written.spare.stages[0]?.actions[0]?.with).toEqual({ ...audit.actions[0]!.with, sandbox: false });
  expect(written.spare.stages[0]?.["exit-gate"]).toEqual(audit["exit-gate"]);
});

test("AC-3.1 marks a replacement with block on an installation-wide stage", async () => {
  const f = await fixture();
  const alternate = await overriddenStages(f);
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  const expected = { ...alternate, sandbox: false };
  expect((await repositoryOverride(f)).overrides.stages.deploy?.actions?.deployScript?.with).toEqual(expected);
  const check = await f.check();
  expect(action(check, "app", "deploy", "deployScript").with).toEqual(expected);
  expectExplicit(check, "app/deploy/deployScript", "app/verify/verifyScript", "web/deploy/deployScript", "web/verify/verifyScript");
});

test("AC-3.2 a wait-only override still inherits the base with block", async () => {
  const f = await fixture();
  const deploy = scriptStage("deploy", await f.script("scripts/deploy.ts"));
  const wait = { wait: { timeout: "1s" } };
  await writeConfig(f, { pipelines: { main: { stages: [deploy] } } }, {
    app: { ...f.repository("app", "main"), overrides: { stages: { deploy: { actions: { deployScript: wait } } } } },
  });
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  expect((await repositoryOverride(f)).overrides.stages.deploy?.actions?.deployScript).toEqual(wait);
  const check = await f.check();
  const compiled = action(check, "app", "deploy", "deployScript");
  expect(compiled.wait?.timeoutMs).toBe(1000);
  expect(compiled.with).toEqual({ ...deploy.actions[0]?.with, sandbox: false });
  expectExplicit(check, "app/deploy/deployScript");
});

test("AC-3.3 leaves an overridden gate unchanged", async () => {
  const f = await fixture();
  const deploy = scriptStage("deploy", await f.script("scripts/deploy.ts"), "replay-safe", "deployScript", "deployed");
  const gate = { with: { run: "deployScript" } };
  await writeConfig(f, { pipelines: { main: { stages: [deploy] } } }, {
    app: { ...f.repository("app", "main"), overrides: { stages: { deploy: { "exit-gate": { deployed: gate } } } } },
  });
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  expect((await repositoryOverride(f)).overrides.stages.deploy?.["exit-gate"]?.deployed).toEqual(gate);
  const check = await f.check();
  expect(stage(check, "app", "deploy").exitGate.find((entry) => entry.id === "deployed")?.with).toEqual(gate.with);
  expectExplicit(check, "app/deploy/deployScript");
});

test("AC-3.4 marks overrides using the selected pipeline and implicit action ID", async () => {
  const f = await fixture();
  const pipelines = {
    main: { stages: [scriptStage("deploy", await f.script("scripts/main.ts"), "replay-safe", null)] },
    docs: { stages: [scriptStage("deploy", await f.script("scripts/docs.ts"), "replay-safe", null)] },
  };
  const app = { script: await f.script("scripts/app.ts"), recovery: "reconcile" };
  const web = { script: await f.script("scripts/web.ts"), recovery: "replay-safe", sandbox: true };
  await writeConfig(f, { pipelines }, {
    app: { ...f.repository("app", "main"), overrides: override(app, "script.run") },
    web: { ...f.repository("web", "docs"), overrides: override(web, "script.run") },
  });
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  const check = await f.check();
  for (const [name, pipeline, withBlock] of [["app", "main", app], ["web", "docs", web]] as const) {
    const written = await repositoryOverride(f, name);
    expect(written.pipeline).toBe(pipeline);
    expect(written.overrides.stages.deploy?.actions?.["script.run"]?.with).toEqual({ ...withBlock, sandbox: false });
    expect(action(check, name, "deploy", "script.run").with).toEqual({ ...withBlock, sandbox: false });
  }
});

test("AC-3.5 preserves a skip-only stage override", async () => {
  const f = await fixture();
  const deploy = scriptStage("deploy", await f.script("scripts/deploy.ts"));
  await writeConfig(f, { pipelines: { main: { stages: [deploy] } } }, {
    app: { ...f.repository("app", "main"), overrides: { stages: { deploy: { skip: true } } } },
    web: f.repository("web", "main"),
  });
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  expect((await repositoryOverride(f)).overrides.stages.deploy).toEqual({ skip: true });
  const check = await f.check();
  expect(stage(check, "app", "deploy")).toMatchObject({ skipped: true, actions: [], exitGate: [] });
  expectExplicit(check, "web/deploy/deployScript");
});

async function mixedFixture(f: Fixture) {
  await cp(LEGACY, f.src, { recursive: true });
  const filename = path.join(f.src, "20-pipeline.yaml");
  const document = await yaml<LegacyPipeline>(filename);
  const audit = scriptStage("audit", await f.script("scripts/audit.ts"));
  document.pipelines["service-delivery"].stages.push(audit);
  return { filename, document, audit };
}

async function expectLegacyStages(f: Fixture, before: Check, after: Check, source: string) {
  const input = (await yaml<LegacyPipeline>(path.join(source, "20-pipeline.yaml"))).pipelines["service-delivery"];
  const output = (await yaml<LegacyPipeline["pipelines"]>(path.join(f.target, "pipelines.yaml")))["service-delivery"];
  for (const id of ["deploy", "verify"]) {
    const run = (stages: LegacyPipeline["pipelines"]["service-delivery"]["stages"]) => {
      const match = stages.find((entry) => entry.id === id);
      if (!match || !("run" in match)) throw new Error(`Missing legacy stage ${id}`);
      return match.run;
    };
    expect(run(output.stages)).toEqual(run(input.stages));
    expect(run(output.stages)).not.toHaveProperty("sandbox");
    expect(stage(after, "service", id)).toEqual(stage(before, "service", id));
    expect(stage(after, "service", id).legacy).toBe(true);
  }
}

test("AC-4.1 preserves legacy stage, check and harness contracts", async () => {
  const f = await fixture();
  const result = await f.migrate(LEGACY);
  expect(result.code, result.err).toBe(EXIT.ok);
  const after = await f.check();
  await expectLegacyStages(f, await f.check(LEGACY), after, LEGACY);
  const input = await yaml<{ checks: Record<string, object> }>(path.join(LEGACY, "10-agents.yaml"));
  const checks = await yaml<Record<string, object>>(path.join(f.target, "checks.yaml"));
  for (const name of ["refinement-exit", "implementation-exit"]) {
    expect(checks[name]).toEqual(input.checks[name]);
    expect(checks[name]).not.toHaveProperty("sandbox");
  }
  expect((await yaml<{ codex: { sandbox: string } }>(path.join(f.target, "harnesses.yaml"))).codex.sandbox).toBe("workspace-write");
  expectExplicit(after);
});

test("AC-4.2 marks only native scripts in a mixed pipeline", async () => {
  const f = await fixture();
  const { filename, document } = await mixedFixture(f);
  await writeFile(filename, stringify(document));
  const result = await f.migrate(f.src);
  expect(result.code, result.err).toBe(EXIT.ok);
  const after = await f.check();
  await expectLegacyStages(f, await f.check(f.src), after, f.src);
  expectExplicit(after, "service/audit/auditScript");
});

test("AC-5.1 preserves native script paths relative to their included files", async () => {
  const f = await fixture();
  const deploy = await f.script("definitions/scripts/deploy.ts");
  const alternate = await f.script("repositories/scripts/alt.ts");
  await writeFile(f.file, stringify(f.core) + "stages: !include definitions/stages.yaml\nrepositories: !include_dir_named repositories/\n");
  await writeFile(path.join(f.src, "definitions/stages.yaml"), stringify([scriptStage("deploy", "./scripts/deploy.ts")]));
  await writeFile(path.join(f.src, "repositories/app.yaml"), stringify(f.repository("app")));
  await writeFile(path.join(f.src, "repositories/web.yaml"), stringify({
    ...f.repository("web"), overrides: override({ script: "./scripts/alt.ts", recovery: "replay-safe" }),
  }));
  const before = await f.check(f.file);
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  const after = await f.check();
  for (const [repo, script] of [["app", deploy], ["web", alternate]] as const) {
    expect((await stat(script)).isFile()).toBe(true);
    expect(action(before, repo, "deploy", "deployScript").with.script).toBe(script);
    expect(action(after, repo, "deploy", "deployScript").with).toEqual({ script, recovery: "replay-safe", sandbox: false });
  }
});

test("AC-5.2 preserves relative paths of legacy stage and check scripts", async () => {
  const f = await fixture();
  await cp(LEGACY, f.src, { recursive: true });
  const deploy = await f.script("scripts/deploy.ts");
  const refine = await f.script("scripts/refine.ts");
  const pipelineFile = path.join(f.src, "20-pipeline.yaml");
  const agentFile = path.join(f.src, "10-agents.yaml");
  await writeFile(pipelineFile, (await readFile(pipelineFile, "utf8")).replace(/script: [^,}]+deploy-service\.ts/, "script: ./scripts/deploy.ts"));
  await writeFile(agentFile, (await readFile(agentFile, "utf8")).replace(/script: .*refinement-exit\.ts/, "script: ./scripts/refine.ts"));
  const result = await f.migrate(f.src);
  expect(result.code, result.err).toBe(EXIT.ok);
  for (const input of [f.src, f.entrypoint(f.target)]) {
    expect(action(await f.check(input), "service", "deploy", "legacy.produce").with.stage).toMatchObject({ run: { script: deploy } });
    expect((await f.show(input)).checks["refinement-exit"]?.script).toBe(refine);
  }
});

async function snapshot(root: string) {
  const files = new Map<string, Buffer | null>();
  for (const name of (await readdir(root, { recursive: true })).sort()) {
    const filename = path.join(root, name);
    files.set(name, (await stat(filename)).isDirectory() ? null : await readFile(filename));
  }
  return files;
}

async function mergedFixture(f: Fixture) {
  const stages = [scriptStage("deploy", "./scripts/deploy.ts")];
  const repositories = { app: { ...f.repository("app"), overrides: override({ script: "./scripts/alt.ts", recovery: "replay-safe" }) } };
  await f.script("scripts/deploy.ts");
  await f.script("scripts/alt.ts");
  await mkdir(path.join(f.src, "instructions"));
  await writeFile(path.join(f.src, "instructions/worker.md"), "Check the output.\n");
  for (const [name, data] of Object.entries({
    "00-core": f.core, "10-stages": { stages }, "20-repositories": { repositories },
    "30-agents": { runners: { codex: { type: "codex" } }, agents: {
      worker: { name: "Worker", title: "Checker", runner: "codex", workspaceAccess: "read-only", instructions: "./instructions/worker.md" },
    } },
  })) {
    await writeFile(path.join(f.src, `${name}.yaml`), stringify(data));
  }
}

test("AC-6.1 preserves every source entry and byte with a directory input", async () => {
  const f = await fixture();
  await mergedFixture(f);
  const before = await snapshot(f.src);
  const result = await f.migrate(f.src);
  expect(result.code, result.err).toBe(EXIT.ok);
  expect(await snapshot(f.src)).toEqual(before);
  const written = await yaml<{ stages: Stage[] }>(f.entrypoint(f.target));
  expect(written.stages[0]?.actions[0]?.with.sandbox).toBe(false);
});

test("AC-6.2 preserves entrypoint bytes when the target exists and is empty", async () => {
  const f = await fixture();
  await writeConfig(f, { stages: await stagesFixture(f) }, { app: f.repository("app") });
  await mkdir(f.target);
  const before = await readFile(f.file);
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  expect(await readFile(f.file)).toEqual(before);
  expect((await yaml<{ stages: Stage[] }>(f.file)).stages.map((s) => s.actions[0]?.with.sandbox)).toEqual([undefined, undefined]);
  expect((await yaml<{ stages: Stage[] }>(f.entrypoint(f.target))).stages.map((s) => s.actions[0]?.with.sandbox)).toEqual([false, false]);
});

test("AC-6.3 refuses an occupied target and preserves its files and the input", async () => {
  const f = await fixture();
  await writeConfig(f, { stages: await stagesFixture(f) }, { app: f.repository("app") });
  await mkdir(f.target);
  await writeFile(path.join(f.target, "keep.txt"), "retain me\n");
  const before = await readFile(f.file);
  const targetBefore = await snapshot(f.target);
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.config);
  expect(result.err).toContain("must not exist or must be an empty directory");
  expect(await snapshot(f.target)).toEqual(targetBefore);
  expect(await readFile(f.file)).toEqual(before);
});

test("AC-6.4 requires a target and leaves the input intact", async () => {
  const f = await fixture();
  await writeConfig(f, { stages: await stagesFixture(f) }, { app: f.repository("app") });
  const before = await snapshot(f.src);
  const result = await f.cli("config", "migrate", "--from", f.file, "--preserve-script-host");
  expect(result.code, result.err).toBe(EXIT.usage);
  expect(result.err).toContain("--to is required");
  expect(await snapshot(f.src)).toEqual(before);
});

test("AC-6.5 refuses a target inside a directory input", async () => {
  const f = await fixture();
  await mergedFixture(f);
  const alias = path.join(f.root, "alias");
  await symlink(f.src, alias);
  const before = await snapshot(f.src);
  for (const directory of [f.src, alias]) {
    const result = await f.migrate(f.src, path.join(directory, "migrated"));
    expect(result.code, result.err).toBe(EXIT.config);
    expect(result.err).toContain("overlaps the source directory");
    expect(await snapshot(f.src)).toEqual(before);
  }
});

test("AC-7.1 retains flagless behavior for stages and named pipelines", async () => {
  for (const named of [false, true]) {
    const f = await fixture();
    const { pipelines, repositories } = await pipelineFixture(f);
    const stages = named ? pipelines.main.stages : await stagesFixture(f);
    const existing = stages[1]?.actions[0];
    if (!existing) throw new Error("Missing second fixture action");
    existing.with.sandbox = false;
    await writeConfig(f, named ? { pipelines } : { stages }, named ? repositories : { app: f.repository("app") });
    const control = path.join(f.root, "control");
    const result = await f.cli("config", "migrate", "--from", f.file, "--to", control);
    expect(result.code, result.err).toBe(EXIT.ok);
    expect(result.out).toContain("Compiled plans identical: yes");
    expect(result.out).toContain("Effective configuration identical: yes");
    const compared = await f.cli("config", "compare", f.file, f.entrypoint(control));
    expect(compared.code, compared.err).toBe(EXIT.ok);
    const readStages = async (target: string) => named
      ? (await yaml<typeof pipelines>(path.join(target, "pipelines.yaml"))).main.stages
      : (await yaml<{ stages: Stage[] }>(f.entrypoint(target))).stages;
    const sandbox = (stages: Stage[]) => stages.map((s) => s.actions[0]?.with.sandbox);
    expect(sandbox(await readStages(control))).toEqual([undefined, false]);
    const optedIn = await f.migrate();
    expect(optedIn.code, optedIn.err).toBe(EXIT.ok);
    expect(sandbox(await readStages(f.target))).toEqual([false, false]);
  }
});

const session = "s".repeat(40);
const hook = "fixture-hook-secret";
const webSecret = "web:\n  sessionSecret: !secret session\n";

test("AC-7.2 keeps secret references and limits secret values to secrets.yaml in both modes", async () => {
  const f = await fixture();
  await writeConfig(f, { stages: await stagesFixture(f) }, { app: f.repository("app") }, webSecret);
  await writeFile(f.file, (await readFile(f.file, "utf8")).replace("    type: github\n", "    type: github\n    webhookSecret: !secret hook\n"));
  await writeFile(path.join(f.src, "secrets.yaml"), stringify({ session, hook, unused: "unused-fixture-secret" }));
  for (const preserve of [false, true]) {
    const target = path.join(f.root, `target-${preserve}`);
    const result = await f.cli("config", "migrate", "--from", f.file, "--to", target, ...(preserve ? ["--preserve-script-host"] : []));
    expect(result.code, result.err).toBe(EXIT.ok);
    const checked = await f.check(f.entrypoint(target));
    expect(checked.valid).toBe(true);
    expect(await readFile(f.entrypoint(target), "utf8")).toContain("sessionSecret: !secret session");
    expect(await readFile(path.join(target, "providers.yaml"), "utf8")).toContain("webhookSecret: !secret hook");
    expect(await readFile(path.join(target, ".gitignore"), "utf8")).toContain("secrets.yaml");
    const secrets = path.join(target, "secrets.yaml");
    expect(await yaml<Record<string, string>>(secrets)).toEqual({ session, hook });
    expect((await stat(secrets)).mode & 0o777).toBe(0o600);
    for (const bytes of [result.out, result.err, ...[...(await snapshot(target)).entries()]
      .filter(([name]) => name !== "secrets.yaml").map(([, bytes]) => bytes?.toString() ?? "")]) {
      expect(bytes).not.toContain(session);
      expect(bytes).not.toContain(hook);
    }
    const written = await yaml<{ stages: Stage[] }>(f.entrypoint(target));
    expect(written.stages.map((s) => s.actions[0]?.with.sandbox)).toEqual(preserve ? [false, false] : [undefined, undefined]);
  }
});

test("AC-8.1 preserves effective configuration and plans apart from the script marks", async () => {
  const f = await fixture();
  const { filename, document, audit } = await mixedFixture(f);
  Object.assign(audit.actions[0]!, { wait: { timeout: "1s" }, onFail: { stop: "needs-intervention" } });
  await writeFile(filename, stringify(document));
  const repositoryFile = path.join(f.src, "30-repositories.yaml");
  const repositories = await yaml<{ repositories: Record<string, object> }>(repositoryFile);
  const replacement = { script: await f.script("scripts/alternate.ts"), recovery: "reconcile" };
  Object.assign(repositories.repositories.service!, {
    overrides: { stages: { audit: { actions: { auditScript: { with: replacement } } } } },
  });
  repositories.repositories.web = {
    ...f.repository("web", "service-delivery"), overrides: { stages: { audit: { skip: true } } },
  };
  await writeFile(repositoryFile, stringify(repositories));
  const agents = path.join(f.src, "10-agents.yaml");
  const instructions = path.join(f.src, "instructions/mitra.md");
  await mkdir(path.dirname(instructions));
  await writeFile(instructions, "Verify the result.\n");
  await writeFile(agents, (await readFile(agents, "utf8")).replace(/instructions: .*mitra\.md/, "instructions: ./instructions/mitra.md"));
  const core = path.join(f.src, "00-core.yaml");
  const { settings, ...coreConfig } = await yaml<{ settings: Record<string, unknown> }>(core);
  const config = {
    ...coreConfig,
    settings: { ...settings, runners: 2 },
    ...await yaml<object>(agents),
    ...document,
    ...repositories,
  };
  await writeFile(f.file, stringify(config) + webSecret);
  await writeFile(path.join(f.src, "secrets.yaml"), stringify({ session }));

  const before = await f.check(f.file);
  const result = await f.migrate();
  expect(result.code, result.err).toBe(EXIT.ok);
  const after = await f.check();
  expectExplicit(after, "service/audit/auditScript");
  const compiled = action(after, "service", "audit", "auditScript");
  expect(compiled.with).toEqual({ ...action(before, "service", "audit", "auditScript").with, sandbox: false });
  delete compiled.with.sandbox;
  expect(after.plans).toEqual(before.plans);
  const beforeShow = await f.show(f.file);
  const afterShow = await f.show();
  const comparable = ({ root: _root, hash: _hash, mode: _mode, import: _import, ...rest }: ConveyorConfig) => rest;
  const auditWith = (config: ConveyorConfig) => {
    const stage = config.pipelines["service-delivery"]?.stages.find((entry) => entry.id === "audit");
    if (!stage || !("actions" in stage)) throw new Error("Missing native audit stage");
    return stage.actions[0]?.with;
  };
  const replacedWith = (config: ConveyorConfig) => config.repositories.service?.overrides?.stages.audit?.actions?.auditScript?.with;
  for (const getWith of [auditWith, replacedWith]) {
    const marked = getWith(afterShow);
    expect(marked).toEqual({ ...getWith(beforeShow), sandbox: false });
    if (!marked) throw new Error("Missing migrated with block");
    delete marked.sandbox;
  }
  const rawPipeline = await yaml<LegacyPipeline["pipelines"]>(path.join(f.target, "pipelines.yaml"));
  const rawAudit = rawPipeline["service-delivery"].stages.find((entry) => entry.id === "audit");
  expect(rawAudit).toEqual({ ...audit, actions: audit.actions.map((entry) => ({ ...entry, with: { ...entry.with, sandbox: false } })) });
  expect((await repositoryOverride(f, "service")).overrides.stages.audit?.actions?.auditScript?.with).toEqual({ ...replacement, sandbox: false });
  const verifier = afterShow.agents.mitra;
  if (!verifier || !beforeShow.agents.mitra) throw new Error("Missing verifier");
  expect(await readFile(verifier.instructions)).toEqual(await readFile(instructions));
  verifier.instructions = beforeShow.agents.mitra.instructions;
  expect(comparable(afterShow)).toEqual(comparable(beforeShow));
});

test("AC-8.2 accepts intentional marks in text and JSON verification", async () => {
  const f = await fixture();
  const alternate = await overriddenStages(f);
  for (const json of [false, true]) {
    const target = path.join(f.root, `report-${json}`);
    const entrypoint = f.entrypoint(target);
    const result = await f.migrate(f.file, target, ...(json ? ["--json"] : []));
    expect(result.code, result.err).toBe(EXIT.ok);
    if (json) {
      expect(JSON.parse(result.out)).toMatchObject({ entrypoint, identical: true, differences: [] });
    } else {
      expect(result.out).toContain(`Wrote ${entrypoint}`);
      expect(result.out).toContain("Compiled plans identical: yes");
      expect(result.out).toContain("Effective configuration identical: yes");
      expect(result.out).not.toContain("identical: NO");
    }
    expect((await yaml<{ stages: Stage[] }>(entrypoint)).stages[0]?.actions[0]?.with.sandbox).toBe(false);
    expect((await repositoryOverride(f, "app", target)).overrides.stages.deploy?.actions?.deployScript?.with).toEqual({ ...alternate, sandbox: false });
    expectExplicit(await f.check(entrypoint), "app/deploy/deployScript", "app/verify/verifyScript", "web/deploy/deployScript", "web/verify/verifyScript");
  }
});

test("config migrate help documents the host preservation option", async () => {
  const f = await fixture();
  const result = await f.cli("config", "migrate", "--help");
  expect(result.code, result.err).toBe(EXIT.ok);
  expect(result.out).toContain("--preserve-script-host");
});

test("the host preservation option cannot use the beside-source writer", async () => {
  const f = await fixture();
  const { pipelines, repositories } = await pipelineFixture(f);
  await writeConfig(f, { pipelines }, repositories);
  const before = await snapshot(f.src);
  const result = await f.migrate(f.file, f.target, "--stages");
  expect(result.code, result.err).toBe(EXIT.usage);
  expect(result.err).toContain("--preserve-script-host cannot be combined with --stages");
  expect(await snapshot(f.src)).toEqual(before);
});
