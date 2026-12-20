import { resolveMcpServers } from "../../src/config/mcp-servers";
import { afterEach, describe, expect, test } from "bun:test";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse, stringify } from "yaml";

import { loadConfig, type ConveyorConfig } from "../../src/config/load";
import { BUILTIN_FILES } from "../../src/config/builtin";
import { PLUGINS } from "../../src/plugins";
import { FINDING_TYPES } from "../../src/engine/finding-types";
import { referenceConfigDirectory, referenceConfigEntrypoint, referenceYamlFiles } from "./reference-fixture";

const bases: string[] = [];
afterEach(async () => {
  await Promise.all(bases.splice(0).map((base) => rm(base, { recursive: true, force: true })));
});

async function loadReference(): Promise<ConveyorConfig> {
  const { entrypoint, base } = await referenceConfigEntrypoint();
  bases.push(base);
  return loadConfig(entrypoint, undefined, { plugins: PLUGINS });
}

const EXAMPLES = path.resolve(import.meta.dir, "../../examples");

describe("reference configuration", () => {
  test("the example configuration uses stages: and loads without a deprecation warning", async () => {
    const config = await loadReference();
    expect(config.warnings ?? []).toEqual([]);
    expect(config.stages?.map((stage) => stage.id)).toContain("implementation");
  });

  test("loads and compiles the generic delivery plan", async () => {
    const config = await loadReference();
    expect(config.plans.map((plan) => plan.repositoryId)).toEqual(["service"]);
    expect(config.plans[0]!.id).toBe("stages");
    for (const plan of config.plans) expect(plan.stages.map((stage) => stage.id)).toEqual(["refinement", "refinement-review", "work-breakdown", "planning", "implementation", "quality", "review", "merge", "deploy", "verify", "cleanup"]);
  });

  test("the packaged quality stage is check-only, returns to implementation, and leaves the CI gate and review stage as they are", async () => {
    const config = await loadReference();
    const stages = config.plans[0]!.stages;
    const byId = (id: string) => stages.find((stage) => stage.id === id)!;
    const quality = byId("quality");
    expect(config.stages?.map((stage) => stage.id)).toEqual(stages.map((stage) => stage.id));
    expect(quality.actions).toEqual([]);
    expect(quality.exitGate).toHaveLength(1);
    expect(quality.exitGate[0]).toMatchObject({ task: "change.qualityPassed", onFail: { return: "implementation" } });
    expect((quality.exitGate[0] as { with?: unknown }).with ?? {}).toEqual({});

    const implementation = byId("implementation");
    expect(implementation.exitGate.map((task) => task.id)).toEqual(["pushed", "criteriaSynced", "criterionTests", "ciDefined", "ciGate", "criterionTestReports"]);
    expect(implementation.exitGate.find((task) => task.id === "ciGate")).toMatchObject({ task: "ci.passed", wait: { timeoutMs: 3 * 3_600_000, pollMs: 60_000 } });
    expect(implementation.exitGate.find((task) => task.id === "criterionTestReports")).toMatchObject({ task: "change.criterionTestsPassed" });
    expect(byId("review").actions.map((task) => task.id)).toEqual(["ciSettled", "criterionTests", "review"]);

    const users = stages.filter((stage) => [...stage.actions, ...stage.exitGate].some((task) => task.task === "change.qualityPassed"));
    expect(users.map((stage) => stage.id)).toEqual(["quality"]);
  });

  test("the packaged merge action precedes its merged gate, which inherits the task wait default", async () => {
    const config = await loadReference();
    const merge = config.plans[0]!.stages.find((stage) => stage.id === "merge")!;

    expect(merge.actions.map((task) => task.task)).toEqual(["change.reviewThreadsResolved", "change.merge"]);
    expect(merge.exitGate).toHaveLength(1);
    expect(merge.exitGate[0]).toMatchObject({
      task: "change.merged",
      wait: config.settings.taskDefaults.wait,
    });
  });

  test("the packaged review exit gate requires every counted review thread to be resolved", async () => {
    const config = await loadReference();
    const review = config.plans[0]!.stages.find((stage) => stage.id === "review")!;
    expect(review.exitGate.find((task) => task.task === "change.reviewThreadsResolved")).toMatchObject({
      id: "reviewThreads", onFail: { return: "implementation" },
    });
  });

  test("the packaged merge stage re-checks the review threads right before the merge, after the manual approval", async () => {
    const config = await loadReference();
    const merge = config.plans[0]!.stages.find((stage) => stage.id === "merge")!;
    expect(merge.actions.map((task) => task.task).indexOf("change.reviewThreadsResolved")).toBe(merge.actions.map((task) => task.task).indexOf("change.merge") - 1);
    expect(merge.actions[0]).toMatchObject({ onFail: { return: "implementation" } });
  });

  test("has no AI verifier, no checks and no legacy stages", async () => {
    const config = await loadReference();
    expect(config.checks).toEqual({});
    expect(Object.keys(config.agents).sort()).toEqual(["darya", "jamshid", "kaveh", "omid", "parisa", "roya", "shaghayegh", "shirin", "tara"]);
    for (const stage of config.stages!) expect("run" in stage).toBe(false);
    for (const plan of config.plans) {
      for (const stage of plan.stages) {
        expect(stage.legacy).toBe(false);
        for (const task of [...stage.actions, ...stage.exitGate]) {
          expect(task.task).not.toMatch(/^legacy\.|verify/);
        }
      }
    }
  });

  test("reviews a refinement plan before the built-in pipeline creates its children", async () => {
    const config = await loadReference();
    const stages = config.stages!;
    const refinement = stages.find((stage) => stage.id === "refinement")!;
    const review = stages.find((stage) => stage.id === "refinement-review")!;
    const breakdown = stages.find((stage) => stage.id === "work-breakdown")!;

    if (!("exitGate" in refinement)) throw new Error("The built-in refinement stage must use native tasks.");
    expect("childrenStartAt" in refinement).toBe(false);
    expect(refinement.exitGate.map((gate) => gate.task)).toEqual(expect.arrayContaining([
      "item.criteriaDefined", "item.labelsValid", "item.refinementComplete", "breakdown.planComplete",
    ]));
    expect(review).toMatchObject({
      actions: [{ task: "agent.run", with: { agent: "parisa" } }],
      exitGate: [{ task: "breakdown.reviewed", onFail: { return: "refinement" } }],
    });
    expect(breakdown).toMatchObject({
      childrenStartAt: "next",
      actions: [{ task: "agent.run", with: { agent: "roya" } }],
      exitGate: [{ task: "breakdown.complete", onFail: { return: "refinement" } }],
    });
    expect(config.agents.darya!.tasks).not.toContain("item.createChild");
    expect(config.agents.parisa!.tasks).toEqual(expect.arrayContaining(["breakdown.reviewPlan"]));
    expect(config.agents.roya!.tasks).toEqual(expect.arrayContaining(["breakdown.createChildren"]));
  });

  test("planning runs between work breakdown and implementation, gated on the recorded test plan", async () => {
    const config = await loadReference();
    const ids = config.plans[0]!.stages.map((stage) => stage.id);
    expect(ids.indexOf("planning")).toBe(ids.indexOf("implementation") - 1);
    expect(ids.indexOf("planning")).toBe(ids.indexOf("work-breakdown") + 1);
    const planning = config.plans[0]!.stages.find((stage) => stage.id === "planning")!;
    expect(planning.actions).toMatchObject([{ task: "agent.run", with: { agent: "tara" } }]);
    expect(planning.exitGate.map((gate) => gate.task)).toContain("item.testPlanComplete");
    expect(config.agents.tara!.tasks).toContain("item.setTestPlan");
    expect(config.agents.tara!.instructions).not.toBe(config.agents.kaveh!.instructions);
  });

  test("the planner, implementer and reviewer instructions use the test plan", async () => {
    const config = await loadReference();
    const read = (agent: string) => readFile(config.agents[agent]!.instructions, "utf8");
    const planner = await read("tara");
    for (const word of ["item.setTestPlan", "AC-n.m", "proves", "boundary", "setup", "action", "expected", "kind", "mustNotTouch", "reuse", "redLines", "manual"]) expect(planner).toContain(word);
    expect(planner).toMatch(/`manual` case[^\n]*owner checks after merge[^\n]*linked test[^\n]*block delivery/);
    const kaveh = await read("kaveh");
    expect(kaveh).toMatch(/Read the test plan/);
    expect(kaveh).toMatch(/write the planned tests first/);
    expect(kaveh).toMatch(/fails for the intended reason before you change the code/);
    expect(kaveh).toMatch(/change\.recordCriterionTests[^\n]*set `caseId`/);
    for (const reviewer of ["shaghayegh", "shirin"]) {
      const text = await read(reviewer);
      expect(text).toMatch(/check the change against each planned case/);
      expect(text).toMatch(/constraints/);
    }
  });

  test("Omid receives the allowlisted Operator skill and no broader board controls", async () => {
    const config = await loadReference();
    const omid = config.agents.omid!;
    expect([...omid.tasks].sort()).toEqual([
      "agent.reportBlocker", "agent.reportMilestone", "agent.reportProgress", "agent.reportRationale", "agent.reportResult",
      "operator.findItem", "operator.getBoard", "operator.getItemHistory", "operator.moveBacklogItem", "operator.retryItem",
    ]);
    expect(omid.workspaceAccess).toBe("confined");
    expect(await readFile(path.join(EXAMPLES, "config/agents.yaml"), "utf8")).toContain("instructions: ../../skills/conveyor-operator/SKILL.md");
    const guidance = await readFile(path.resolve(EXAMPLES, "../skills/conveyor-operator/SKILL.md"), "utf8");
    expect(guidance).toContain("Inspect first, before mutation.");
    expect(guidance).toContain("must not silently bypass or replace the normal issue pipeline");
    expect(guidance).toContain("Never close a source issue.");
    expect(guidance).toContain("not on this configured board");
    expect(guidance).toContain("Never search files");
  });

  test("every native stage has a non-empty exit gate", async () => {
    const config = await loadReference();
    for (const plan of config.plans) for (const stage of plan.stages) expect(stage.exitGate.length).toBeGreaterThan(0);
  });

  test("every script.run declares its recovery mode", async () => {
    const config = await loadReference();
    const scripts = config.plans.flatMap((plan) =>
      plan.stages.flatMap((stage) => stage.actions.filter((task) => task.task === "script.run").map((task) => ({ plan, stage, task }))),
    );
    expect(scripts).toHaveLength(2);
    for (const { task } of scripts) expect(["replay-safe", "reconcile"]).toContain(task.with.recovery as string);
    const deploy = (repository: string) =>
      scripts.find(({ plan, stage }) => plan.repositoryId === repository && stage.id === "deploy")!.task;
    expect(deploy("service").with.recovery).toBe("reconcile");
    expect(String(deploy("service").with.script)).toContain("deploy-service");
  });

  test("the generic GitHub Actions provider supplies required CI", async () => {
    const config = await loadReference();
    const gates = (repository: string) => {
      const plan = config.plans.find((candidate) => candidate.repositoryId === repository)!;
      const implementation = plan.stages.find((stage) => stage.id === "implementation")!;
      const reviewStage = plan.stages.find((stage) => stage.id === "review")!;
      return {
        actions: implementation.actions.map((task) => task.id),
        gate: implementation.exitGate.map((task) => task.id),
        reviewActions: reviewStage.actions.map((task) => task.id),
        review: reviewStage.exitGate.map((task) => task.id),
      };
    };
    expect(config.repositories.service!.ci.mode).toBe("required");
    expect(config.repositories.service!.ci.provider).toBe("actions");
    expect(config.repositories.service!.ci.junit).toEqual({ artifact: "junit-test-results", path: "**/junit.xml" });
    const { actions, gate, reviewActions, review } = gates("service");
    expect(actions).toEqual(["workspace", "implement", "ensureChange", "startCi"]);
    expect(actions).toContain("startCi");
    expect(gate).toEqual(["pushed", "criteriaSynced", "criterionTests", "ciDefined", "ciGate", "criterionTestReports"]);
    const implementation = config.plans[0]!.stages.find((stage) => stage.id === "implementation")!;
    expect(implementation.exitGate.find((task) => task.id === "criterionTests")).toMatchObject({
      task: "change.criterionTestsVerified", kind: "check", onFail: null,
    });
    expect(implementation.exitGate.find((task) => task.id === "criterionTestReports")).toMatchObject({
      task: "change.criterionTestsPassed", kind: "check", onFail: null,
    });
    expect(reviewActions).toEqual(["ciSettled", "criterionTests", "review"]);
    expect(review).toContain("ciHead");
  });

  test("every repository restricts agent egress", async () => {
    const config = await loadReference();
    for (const repository of Object.values(config.repositories)) {
      expect(repository.agentEgress?.allowLoopbackMcp).toBe(true);
      expect(repository.settings.httpsHosts?.length).toBeGreaterThan(0);
    }
  });

  test("the packaged defaults are section values, and every file is embedded as a builtin", async () => {
    expect(await referenceYamlFiles()).toEqual(["agents.yaml", "harnesses.yaml", "providers.yaml", "stages.yaml"]);
    const onDisk = [...await referenceYamlFiles(), ...(await readdir(path.join(EXAMPLES, "config/instructions"))).map((file) => `instructions/${file}`)];
    // `pipelines.yaml` is a deprecated builtin kept so installations created before `stages:` still load.
    expect(Object.keys(BUILTIN_FILES).filter((file) => file !== "pipelines.yaml").sort()).toEqual(onDisk.sort());
    expect(BUILTIN_FILES["pipelines.yaml"]).toBeDefined();
    for (const file of await referenceYamlFiles()) {
      const text = await readFile(path.join(EXAMPLES, "config", file), "utf8");
      expect(BUILTIN_FILES[file]).toBe(text);
      // A section value, not a document: no top-level section keys.
      const document = parse(text, { maxAliasCount: -1 }) as Record<string, unknown>;
      for (const key of ["repositories", "settings", "checks", "web", "import", "agents", "pipelines", "providers", "harnesses"]) expect(document).not.toHaveProperty(key);
    }
    for (const content of Object.values(BUILTIN_FILES)) expect(content).not.toMatch(/AmirRaptoR|midgame-actions|midgame-delivery|allowedHumanLogins/);
  });

  test("the agent instructions name no verifier and use only canonical task names", async () => {
    const dir = path.join(EXAMPLES, "config/instructions");
    for (const file of ["darya", "kaveh", "reviewer", "omid"]) {
      const text = await readFile(path.join(dir, `${file}.md`), "utf8");
      expect(text).not.toMatch(/mitra|verifier/i);
      expect(text).not.toMatch(/\b(source|run|delivery)\.[a-z]+_[a-z_]+|workspace\.(request|get_)\w*/);
    }
  });

  describe("packaged implementer instructions on repository quality checks", () => {
    const kaveh = (): string => BUILTIN_FILES["instructions/kaveh.md"]!;
    const lines = (text: string): string[] => text.split("\n");
    const prePush = (text: string): string | undefined =>
      lines(text).find((l) => /quality (command|check)/i.test(l) && /document/i.test(l) && /before (you )?push/i.test(l));
    const fixLine = (text: string): string | undefined => lines(text).find((l) => /gate/i.test(l) && /violation/i.test(l) && /fix/i.test(l));
    const disputeLine = (text: string): string | undefined => lines(text).find((l) => /(dispute|disagree|object)/i.test(l) && /limit/i.test(l));
    const suppressLine = (text: string): string | undefined => lines(text).find((l) => /(never|do not|must not)[^\n]*(add|adding)[^\n]*suppress/i.test(l));
    const raiseLine = (text: string): string | undefined => lines(text).find((l) => /(never|do not|must not)[^\n]*rais(e|ing)[^\n]*limit/i.test(l));

    test("AC-1.1 requires running a repository-documented quality command before pushing", () => {
      const line = prePush(kaveh());
      expect(line).toBeDefined();
      expect(line).toMatch(/when the repository documents/i);
      expect(line).toMatch(/\b(must|never push)\b/i);
      expect(line).not.toMatch(/consider|\bmay\b/i);
    });

    test("AC-1.2 leaves quality commands, limits and checks to the repository and names none", () => {
      const line = prePush(kaveh())!;
      expect(line).toMatch(/repositor(y|ies)[^\n]*(own|define|document)[^\n]*(command|limit|check)/i);
      expect(line).not.toMatch(/eslint|bun run|npm run|\d/i);
    });

    test("AC-1.3 both implementers receive the same quality passage as the embedded copy", async () => {
      const config = await loadReference();
      const embedded = kaveh();
      for (const name of ["kaveh", "jamshid"]) {
        const text = await readFile(config.agents[name]!.instructions, "utf8");
        expect(text).toBe(embedded);
        expect(prePush(text)).toBeDefined();
      }
    });

    test("AC-2.1 requires fixing a valid reported violation in the change", () => {
      const line = fixLine(kaveh());
      expect(line).toBeDefined();
      expect(line).toMatch(/fix[^\n]*violation[^\n]*(in|within) the change|valid[^\n]*violation[^\n]*fix/i);
      expect(line).toMatch(/\bmust\b/i);
      expect(line).toMatch(/pipeline returns/i);
    });

    test("AC-2.2 places the violation rule in feedback step 9 and keeps the failing-check rule", () => {
      const text = kaveh();
      const step9 = text.indexOf("9. If feedback is supplied");
      const next = text.indexOf("## Todo list");
      expect(step9).toBeGreaterThan(-1);
      const region = text.slice(step9, next);
      expect(region).toContain(fixLine(text)!.trim());
      expect(text).toContain("Never weaken, skip or delete the failing check");
    });

    test("AC-3.1 tells the implementer to explain a disputed limit in the item", () => {
      const line = disputeLine(kaveh());
      expect(line).toBeDefined();
      expect(line).toMatch(/explain[^\n]*objection[^\n]*(in the item|agent\.reportProgress)/i);
      expect(line).toMatch(/stays as reported until the owner or (the )?repository/i);
    });

    test("AC-3.2 keeps the dispute path separate from fixing and from raising or suppressing", () => {
      const text = kaveh();
      const line = disputeLine(text)!;
      expect(line).not.toBe(fixLine(text));
      expect(line).not.toMatch(/\b(raise|suppress|loosen|relax)/i);
    });

    test("AC-4.1 prohibits adding a suppression and names its forms", () => {
      const line = suppressLine(kaveh());
      expect(line).toBeDefined();
      expect(line).toMatch(/ignore comments/i);
      expect(line).toMatch(/disable directives/i);
      expect(line).toMatch(/baseline/i);
      expect(line).toMatch(/allowlist/i);
    });

    test("AC-5.1 prohibits raising the limit", () => {
      expect(raiseLine(kaveh())).toBeDefined();
    });

    test("AC-5.2 states the dispute and both prohibitions in one passage", () => {
      const text = lines(kaveh());
      const idx = [disputeLine, suppressLine, raiseLine].map((f) => text.indexOf(f(kaveh())!));
      expect(idx.every((i) => i >= 0)).toBe(true);
      expect(Math.max(...idx) - Math.min(...idx)).toBeLessThanOrEqual(3);
      expect(lines(kaveh()).find((l) => suppressLine(l) && /violation/i.test(l))).toBeDefined();
    });
  });

  test("packaged implementer and reviewer instructions record and approve criteria incrementally", () => {
    const kaveh = BUILTIN_FILES["instructions/kaveh.md"]!;
    expect(kaveh).toContain("as soon as that criterion's proving test is committed, immediately record its exact test name");
    expect(kaveh).toContain("omit `headSha` before a change exists, otherwise use the live current head from `change.get`");
    expect(kaveh).toContain("Record one criterion at a time; do not wait for the remaining criteria or the end of the run");
    expect(kaveh).toContain("individually in the item details");

    const reviewer = BUILTIN_FILES["instructions/reviewer.md"]!;
    expect(reviewer).toContain("As soon as you trace each non-manual acceptance criterion to code and credible test evidence at the current head");
    expect(reviewer).toContain("do not wait for the remaining criteria, the end of the review, or the findings round");
    expect(reviewer).toContain("immediately withdraw it with `change.uncheckCriterion`");
    expect(reviewer).toContain("whole review in one findings round");
    expect(reviewer).toContain("criterion explicitly marked manual or post-deployment");
  });

  test("reviews go to Shaghayegh on Claude Code first, then Shirin on Codex; a writable Claude agent without network is refused", async () => {
    const config = await loadReference();
    expect(config.runners[config.agents.shaghayegh!.runner]!.type).toBe("claude-code");
    expect(config.runners[config.agents.shirin!.runner]!.type).toBe("codex");
    const { entrypoint, directory, base } = await referenceConfigEntrypoint();
    bases.push(base);
    const agentsFile = path.join(directory, "defaults/agents.yaml");
    const agents = parse(await readFile(agentsFile, "utf8"), { maxAliasCount: -1 }) as Record<string, { access?: string }>;
    agents.shaghayegh!.access = "workspace-write";
    await writeFile(agentsFile, stringify(agents));
    await expect(loadConfig(entrypoint, undefined, { plugins: PLUGINS })).rejects.toThrow("defaults/agents.yaml: shaghayegh runs on Claude Code with access: workspace-write, which needs network: true");
  });

  test("Kaveh compacts long sessions, and Kaveh and Darya get a code index limited to lookups", async () => {
    const config = await loadReference();
    expect(config.agents.kaveh!.harnessSettings).toEqual({ model_auto_compact_token_limit: 80000 });
    const editingOrShell = /create|replace|insert|delete|rename|write|edit|execute|shell|onboarding|activate/;
    for (const agent of ["kaveh", "darya"]) {
      const serena = resolveMcpServers(config, { agentId: agent }).serena!;
      expect(serena.args).toContain("{workspace}");
      expect(serena.gitExclude).toEqual([".serena/"]);
      expect(serena.enabledTools).toContain("find_symbol");
      expect(serena.enabledTools!.filter((tool) => editingOrShell.test(tool))).toEqual([]);
    }
  });

  test("a Claude Code agent with harnessSettings is refused", async () => {
    const { entrypoint, directory, base } = await referenceConfigEntrypoint();
    bases.push(base);
    const agentsFile = path.join(directory, "defaults/agents.yaml");
    const agents = parse(await readFile(agentsFile, "utf8"), { maxAliasCount: -1 }) as Record<string, Record<string, unknown>>;
    agents.shaghayegh!.harnessSettings = { model_auto_compact_token_limit: 1 };
    await writeFile(agentsFile, stringify(agents));
    await expect(loadConfig(entrypoint, undefined, { plugins: PLUGINS })).rejects.toThrow("defaults/agents.yaml: shaghayegh runs on Claude Code, which does not take harnessSettings");
  });

  test("implementation falls back from Kaveh on Codex to Jamshid on Claude Code (Haiku), with the same tools and worktree access", async () => {
    const config = await loadReference();
    const jamshid = config.agents.jamshid!;
    const kaveh = config.agents.kaveh!;
    expect(config.runners[jamshid.runner]!.type).toBe("claude-code");
    expect(jamshid).toMatchObject({ name: "Jamshid", model: "claude-haiku-4-5-20251001", workspaceAccess: "workspace-write", network: true });
    expect(jamshid.instructions).toBe(kaveh.instructions);
    expect([...jamshid.tasks].sort()).toEqual([...kaveh.tasks].sort());
    expect(jamshid.writableRoots).toEqual(kaveh.writableRoots);
    expect(resolveMcpServers(config, { agentId: "jamshid" }).serena!.args).toContain("--context=claude-code");
    {
      for (const stage of config.stages!) {
        if (stage.id !== "implementation" || !("actions" in stage)) continue;
        const implement = (stage.actions as Array<{ id: string; with?: { agents?: string[] } }>).find((action) => action.id === "implement");
        expect(implement?.with?.agents).toEqual(["kaveh", "jamshid"]);
      }
    }
  });

  test("the instructions mention the tasks each agent is granted to do its new duties", async () => {
    const config = await loadReference();
    const read = (agent: string) => readFile(config.agents[agent]!.instructions, "utf8");
    const mentions = async (agent: string, names: string[]) => {
      const text = await read(agent);
      for (const name of names) {
        expect(text).toContain(name);
        expect(config.agents[agent]!.tasks).toContain(name);
      }
    };
    await mentions("darya", ["item.setTitle", "item.setCriteria", "item.setSystemLabels", "item.setDependencies", "breakdown.setPlan", "item.setType", "item.setFields", "item.setRefinement", "item.addFollowUp"]);
    await mentions("parisa", ["breakdown.reviewPlan"]);
    await mentions("roya", ["breakdown.createChildren"]);
    const darya = await read("darya");
    expect(darya).toMatch(/`Bug` when the issue reports wrong existing behavior, `Feature` for a new capability, `Task` otherwise/);
    expect(darya).toMatch(/`Effort`[^\n]*refined scope/);
    expect(darya).toMatch(/`Priority` only when the issue text states one/);
    expect(darya).toMatch(/roll-up parent likewise gets only its configured type, fields and Refinement section/);
    expect(darya).toMatch(/reuse those children and depend on them; never recreate a finished child/);
    expect(darya).toMatch(/An item's children are never its dependencies/);
    expect(darya).toMatch(/ordering between children[^\n]*(on the children|each child)/i);
    expect(darya).toMatch(/When no system labels are configured, skip the tool entirely/);
    expect(darya).toMatch(/When there is no `refinement` configuration, skip `item\.setType` and `item\.setFields`; do not assume that an Effort field is required/);
    await mentions("kaveh", ["todo.get", "todo.set", "todo.update", "workspace.push", "workspace.fetch", "ci.getLogs", "change.resolveFinding", "change.listFindings", "item.addFollowUp"]);
    for (const reviewer of ["shaghayegh", "shirin"]) {
      await mentions(reviewer, ["change.comment", "change.checkCriterion", "change.listFindings", "change.resolveFinding"]);
      const text = await read(reviewer);
      for (const type of FINDING_TYPES) expect(text).toMatch(new RegExp(`^- \`${type}\`: .+\\.$`, "m"));
      expect(text).toMatch(/unsure[^\n]*choose `general`/);
    }
  });
});

describe("reference refinement outputs", () => {
  test("the generic repository may write Effort and Priority and requires the type, Effort and the Refinement section", async () => {
    const config = await loadReference();
    expect(config.repositories.service!.refinement).toEqual({ fields: ["Effort", "Priority"], require: { type: true, fields: ["Effort"], section: true } });
  });

  test("every refinement stage ends with the outputs gate", async () => {
    const config = await loadReference();
    for (const plan of config.plans) {
      const refinement = plan.stages.find((stage) => stage.id === "refinement")!;
      expect(refinement.exitGate.map((task) => task.task)).toContain("item.refinementComplete");
    }
  });

  test("a required field must also be writable", async () => {
    const { entrypoint, base } = await referenceConfigEntrypoint();
    bases.push(base);
    const file = path.join(path.dirname(entrypoint), "repositories/service.yaml");
    const text = await readFile(file, "utf8");
    const broken = text.replace("    fields:\n      - Effort\n    section", "    fields:\n      - Size\n    section");
    expect(broken).not.toBe(text);
    await writeFile(file, broken);
    await expect(loadConfig(entrypoint)).rejects.toThrow("required field Size must also be listed in fields");
  });
});
