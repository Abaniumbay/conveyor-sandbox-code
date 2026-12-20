import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { renderTaskDocs } from "../../scripts/generate-task-docs";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import { defineGroup, pass, TaskRegistry } from "../../src/tasks/contract";

describe("docs/tasks.md", () => {
  test("matches the generator output", async () => {
    const actual = await readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8");
    if (actual !== renderTaskDocs(createTaskRegistry())) {
      throw new Error("docs/tasks.md is out of date: run `bun run scripts/generate-task-docs.ts`");
    }
  });

  test("AC-D.1: docs freshness", async () => {
    const tasks = await readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8");
    expect(tasks).toContain("runs confined in Bubblewrap by default");
    expect(tasks).toContain("`sandbox: false` runs it directly on the service host");
    const config = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const section = config.split(/^## /m).find((part) => part.startsWith("Operator scripts\n")) ?? "";
    const text = section.replaceAll(/\s+/g, " ");
    expect(text).toContain("`with: { sandbox: false }`");
    expect(text).toContain("runs confined in Bubblewrap by default");
    expect(text).toContain("only opt-out");
    expect(text).toContain("`agentEgress`");
    expect(text).toContain("`readableFiles`");
    expect(text).toContain("`conveyor config migrate --preserve-script-host --to <dir>`");
    expect(text).toContain("`conveyor config check`");
    expect(text).toContain("explicit host execution");
    expect(text).not.toContain("implicit host execution");
    expect(text).not.toContain("every script step runs on the host");
  });

  test("documents the review thread gate and tells the implementer to answer and resolve bot threads", async () => {
    const [taskDocs, pipelineDocs, instructions] = await Promise.all([
      readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8"),
      readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8"),
      readFile(path.join(import.meta.dir, "../../examples/config/instructions/kaveh.md"), "utf8"),
    ]);
    expect(taskDocs).toContain("`change.reviewThreadsResolved`");
    expect(pipelineDocs).toContain("change.reviewThreadsResolved");
    expect(pipelineDocs).toContain("right before `change.merge`");
    expect(instructions).toContain("a bot");
    expect(instructions).toContain("change.reviewThreadsResolved");
    expect(instructions).toContain("answer each one with `change.resolveFinding`");
  });

  test("documents lease pushes before a change request exists", async () => {
    const [taskDocs, instructions, specification] = await Promise.all([
      readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8"),
      readFile(path.join(import.meta.dir, "../../examples/config/instructions/kaveh.md"), "utf8"),
      readFile(path.join(import.meta.dir, "../../SPEC.md"), "utf8"),
    ]);

    for (const text of [taskDocs, instructions, specification]) {
      expect(text).toContain("workspace.fetch");
      expect(text).toContain("rebase");
    }
    expect(taskDocs).toContain("refs/remotes/origin/<branch>");
    expect(taskDocs).toContain("forceWithLease");
    expect(taskDocs).toContain("fetch the base and feature branch");
    expect(taskDocs).toContain("retaining every published change");
    expect(taskDocs).toContain("retained changes are missing");
    expect(instructions).toContain("refs/remotes/origin/<branch>");
    expect(instructions).toContain("forceWithLease");
    expect(instructions).toContain("A stale lease means the remote moved");
    expect(instructions).toContain("A missing-change refusal means reconcile or reapply");
    expect(specification).toContain("remote branch live");
    expect(specification).toContain("force-with-lease");
    expect(specification).toContain("retaining every published change");
    expect(specification).toContain("published change is missing");
  });

  test("documents implementation criterion-test evidence before CI and review", async () => {
    const [configuration, specification] = await Promise.all([
      readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8"),
      readFile(path.join(import.meta.dir, "../../SPEC.md"), "utf8"),
    ]);

    expect(configuration).toContain("The packaged implementation gate verifies linked criterion tests after the change is ensured and before it waits for CI");
    expect(configuration).toContain("uses the gate's default retry");
    expect(configuration).toContain("same verification remains at review entry as a safety net");
    expect(configuration).toContain("`ci.junit` binds criterion-test execution evidence");
    expect(configuration).toContain("classname#name");
    expect(configuration).toContain("Implementers record each non-manual criterion's test evidence as soon as its proving test is committed");
    expect(configuration).toContain("reviewers approve each traced non-manual criterion as they review");
    expect(specification).toContain("The implementation exit gate runs `change.criterionTestsVerified` after the change is ensured and before it waits for CI");
    expect(specification).toContain("Review entry runs the source verification again as a safety net if the change moved");
    expect(specification).toContain("`change.criterionTestsPassed` runs after `ci.passed`");
    expect(specification).toContain("Reviewers approve each non-manual criterion as soon as they trace it to code and credible test evidence");
  });

  test("explains the semantics an operator needs", () => {
    const text = renderTaskDocs(new TaskRegistry());
    for (const word of ["load", "check", "act", "tool", "pass", "pending", "fail", "instance id", "implicit", "when", "wait", "onFail", "exit gate"]) {
      expect(text.toLowerCase()).toContain(word.toLowerCase());
    }
    expect(text).toContain("No tasks are registered yet");
  });

  test("renders one table per group", () => {
    const registry = new TaskRegistry();
    registry.register(
      defineGroup("demo", [
        { name: "demo.act", kind: "act", description: "Does it", reads: ["item"], writes: ["agent"], invalidates: ["workspace"], run: () => pass() },
        { name: "demo.gate", kind: "check", description: "Checks it", reads: ["item"], writes: [], invalidates: [], run: () => pass() },
      ]),
    );
    const text = renderTaskDocs(registry);
    expect(text).toContain("### demo");
    expect(text).toContain("| `demo.act` | act | item | writes agent; invalidates workspace | Does it |");
    expect(text).toContain("| `demo.gate` | check | item | - | Checks it |");
  });
});

describe("return-to-refinement documentation", () => {
  test("the agent.run description lists the status and both refusal conditions", async () => {
    const docs = await readFile(path.join(import.meta.dir, "../../docs/tasks.md"), "utf8");
    const row = docs.split("\n").find((line) => line.includes("`agent.run`"))!;
    expect(row).toContain("`return-to-refinement`");
    expect(row).toContain("`refinement` stage");
    expect(row).toContain("refused when there is no reason or the stages have no `refinement` stage");
    expect(row).toContain("`return-to-planning`");
  });

  test("the packaged planner instructions send criterion problems to refinement", async () => {
    const { BUILTIN_FILES } = await import("../../src/config/builtin");
    const text = BUILTIN_FILES["instructions/test-planner.md"]!;
    expect(text).toContain("return-to-refinement");
    expect(text).toContain("naming the criterion and the change it needs");
    expect(text).toContain("untestable as written");
    expect(text).toContain("`[Manual]` marker");
    expect(text).toContain("bundles several behaviours");
    expect(text).toContain("contradicts another criterion");
    expect(text).not.toContain("report a blocker or ask one question");
    expect(text).toContain("do not invent cases");
    expect(text).toContain("## Tool failures");
    expect(text).toContain("GitHub unavailable");
    expect(text).toContain("Never edit criteria");
  });
});
