// The packaged `quality` stage through the whole delivery pipeline: real stage executor, compiled
// packaged plan and gate, with fakes only for CI, the code host and the harness.
import { afterEach, describe, expect, test } from "bun:test";

import type { CiRun } from "../../src/app/ci-provider";
import { dashboardViews } from "../support/dashboard";
import { deliveryWorld, type DeliveryWorld, type HookEvent } from "../support/delivery-world";

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

const LOCATOR = { artifact: "quality-report", path: "quality-report.json" };
type Violation = { file: string; line?: number; message: string };
const check = (id: string, status: "pass" | "fail", extra: { title?: string; summary?: string; violations?: Violation[] } = {}) =>
  ({ id, title: extra.title ?? id, status, summary: extra.summary ?? `${id} summary`, violations: extra.violations ?? [] });
const report = (...checks: ReturnType<typeof check>[]) => JSON.stringify({ version: 1, checks });
const PASSING = report(check("lint", "pass"), check("size", "pass"));
const NO_TODO = report(check("no-todo", "fail", { title: "No TODO markers", summary: "TODOs remain", violations: [{ file: "src/a.ts", line: 3, message: "TODO left" }] }));
const RUN = (name: string, state: CiRun["state"], id = "1"): CiRun => ({ id, name, url: `https://ci.test/${id}`, state, canRerun: false, hasLog: true });
const required = { quality: LOCATOR } as const;
const advisory = { mode: "advisory", quality: LOCATOR } as const;
/** The report for the head the n-th time it is read, by head order: `byHead[0]` is the first head. */
const byHead = (...reports: string[]) => (head: string, heads: readonly string[]) => reports[Math.min(heads.indexOf(head), reports.length - 1)]!;

/** Runs the item one driver step at a time until `done` holds. */
async function until(w: DeliveryWorld, done: () => boolean, limit = 80): Promise<void> {
  for (let step = 0; step < limit; step++) {
    if (done()) return;
    try { await w.drive(1); } catch (error) { if (!/did not finish/.test(String(error))) throw error; }
  }
  throw new Error(`condition not reached; at ${JSON.stringify(w.store.getStageState("issue"))}`);
}
const stageNow = (w: DeliveryWorld) => w.store.getStageState("issue")!;

const transitions = (w: DeliveryWorld) => w.store.listStageTransitions("issue");
const fromQuality = (w: DeliveryWorld) => transitions(w).filter((transition) => transition.fromStage === "quality");
const MERGES = (w: DeliveryWorld) => w.host.merges.map((merge) => merge.expectedHeadSha);

describe("the packaged quality stage in a whole delivery", () => {
  test("AC-1.3: a default delivery runs quality between implementation and review without an agent run for it", async () => {
    world = await deliveryWorld();
    const w = world;
    await w.drive();
    expect([...new Set(w.executed)]).toEqual(["refinement", "refinement-review", "work-breakdown", "planning", "implementation", "quality", "review", "merge", "deploy", "verify", "cleanup"]);
    expect(w.agentRuns).not.toContain("quality");
    expect(w.store.getStageState("issue")?.status).toBe("done");
  });

  test("AC-2.1: quality is entered only after ci.passed passed for the head, reads the report at that head and leaves the CI checkpoint alone", async () => {
    world = await deliveryWorld({ ci: required, qualityReport: byHead(PASSING) });
    const w = world;
    w.ci.runs = [RUN("Tests", "running")];
    await expect(w.drive(25)).rejects.toThrow("did not finish");
    expect(w.store.getStageState("issue")!.stageId).toBe("implementation");
    expect(w.executed).not.toContain("quality");
    expect(w.qualityReads).toEqual([]);

    w.ci.runs = [RUN("Tests", "passed")];
    const before = { value: null as unknown };
    let ciAtQualityStart: unknown = null;
    // Drive the item to the quality stage, then record the checkpoint on each side of it.
    while (w.store.getStageState("issue")!.stageId !== "quality") await w.step();
    ciAtQualityStart = w.store.executions().getContext("issue")!.context.checkpoints.ciPassed;
    expect((ciAtQualityStart as { sha: string }).sha).toBe(w.host.headSha);
    expect(w.qualityReads).toEqual([]);
    before.value = structuredClone(ciAtQualityStart);
    await w.drive();
    expect(w.executed).toContain("quality");
    expect(w.qualityReads[0]).toBe(w.host.headSha);
    expect(w.store.executions().getContext("issue")!.context.checkpoints.ciPassed).toEqual(before.value as never);
  });

  test("AC-2.2: a red required check never reaches quality and keeps the CI failure route", async () => {
    world = await deliveryWorld({ ciFailsFirstHead: "not ok 1 - feature fails", ci: required, qualityReport: byHead(NO_TODO, PASSING) });
    const w = world;
    await w.drive();
    // The red check follows the CI failure route inside implementation: a second attempt, never a return from quality.
    expect(w.agentRuns.filter((stage) => stage === "implementation")).toHaveLength(2);
    expect(fromQuality(w).map((transition) => transition.kind)).toEqual(["advance"]);
    expect(transitions(w).some((transition) => transition.kind === "stopped")).toBe(false);
    expect(w.heads).toHaveLength(2);
    expect(new Set(w.qualityReads)).toEqual(new Set([w.heads[1]!]));
    expect(MERGES(w)).toEqual([w.heads[1]]);
    expect(w.store.getStageState("issue")?.status).toBe("done");
  });

  test("AC-2.3: a passing quality report cannot advance a head whose linked tests did not pass", async () => {
    world = await deliveryWorld({ ci: required, qualityReport: byHead(PASSING), junitReport: () => "<testsuite/>" });
    const w = world;
    await expect(w.drive(30)).rejects.toThrow("did not finish");
    expect(w.executed).not.toContain("quality");
    expect(w.qualityReads).toEqual([]);
    expect(w.host.merges).toEqual([]);
  });

  test("AC-3.1: without ci.quality the quality stage advances in one visit without waiting for CI", async () => {
    world = await deliveryWorld();
    const w = world;
    await until(w, () => stageNow(w).stageId === "quality" && stageNow(w).status === "ready");
    const lists = w.ci.lists;
    await until(w, () => stageNow(w).status === "awaiting-source");
    expect(w.store.getStageState("issue")!.status).toBe("awaiting-source");
    expect(w.labelWrites.at(-1)).toContain("conveyor:review");
    expect(w.ci.lists).toBe(lists);
    expect(w.qualityReads).toEqual([]);
    expect(w.store.getIssue("issue")!.warning).toBeNull();
    expect(w.executed.filter((stage) => stage === "quality")).toHaveLength(1);
  });

  test("AC-3.2: advisory CI without ci.quality does not make quality wait while CI is running", async () => {
    world = await deliveryWorld({ ci: { mode: "advisory" } });
    const w = world;
    w.ci.runs = [RUN("Tests", "running")];
    await until(w, () => stageNow(w).stageId === "quality" && stageNow(w).status === "ready");
    const lists = w.ci.lists;
    await until(w, () => stageNow(w).status === "awaiting-source");
    expect(w.store.getStageState("issue")!.status).toBe("awaiting-source");
    expect(w.labelWrites.at(-1)).toContain("conveyor:review");
    expect(w.ci.lists).toBe(lists);
    expect(w.qualityReads).toEqual([]);
  });

  test("AC-4.1: a passing report advances to review and merges the same head", async () => {
    world = await deliveryWorld({ ci: required, qualityReport: byHead(PASSING) });
    const w = world;
    await w.drive();
    expect(fromQuality(w).map((transition) => [transition.kind, transition.toStage])).toEqual([["advance", "review"]]);
    expect(w.executed.indexOf("quality")).toBeLessThan(w.executed.indexOf("review"));
    const { checkpoints } = w.store.executions().getContext("issue")!.context;
    expect(checkpoints.reviewPassed?.sha).toBe(w.host.headSha);
    expect(MERGES(w)).toEqual([w.host.headSha]);
    expect(w.store.getStageState("issue")?.status).toBe("done");
  });

  test("AC-4.2: with advisory CI a passing report advances even when an unrelated check is red", async () => {
    world = await deliveryWorld({ ci: advisory, qualityReport: byHead(PASSING), ciRunsFor: () => [RUN("Lint-legacy", "failed", "7"), RUN("Quality", "passed", "8")] });
    const w = world;
    await w.drive();
    expect(fromQuality(w).map((transition) => [transition.kind, transition.toStage])).toEqual([["advance", "review"]]);
    expect(w.store.getStageState("issue")?.status).toBe("done");
  });

  test("AC-5.1: a failing report returns to implementation, not a stop", async () => {
    world = await deliveryWorld({ ci: required, qualityReport: byHead(NO_TODO) });
    const w = world;
    await until(w, () => fromQuality(w).length > 0);
    expect(fromQuality(w).map((transition) => [transition.kind, transition.toStage])).toEqual([["correction", "implementation"]]);
    expect(transitions(w).some((transition) => transition.kind === "stopped")).toBe(false);
    await until(w, () => stageNow(w).stageId === "implementation" && stageNow(w).status === "ready");
    expect(stageNow(w).stageId).toBe("implementation");
    expect(w.labelWrites.at(-1)).toContain("conveyor:implementation");
    expect(w.labelWrites.flat()).not.toContain("conveyor:needs-intervention");
    expect(w.executed).not.toContain("review");
    expect(w.executed).not.toContain("merge");
    expect(w.host.merges).toEqual([]);
  });

  test.each([
    ["no report", () => null, /quality-report[\s\S]*quality-report\.json[\s\S]*[0-9a-f]{40}/],
    ["an unusable report", () => "not json", /unusable/],
  ])("AC-5.2: %s also returns to implementation with an actionable message", async (_name, content, message) => {
    world = await deliveryWorld({ ci: required, qualityReport: content });
    const w = world;
    await until(w, () => fromQuality(w).length > 0);
    expect(fromQuality(w).map((transition) => [transition.kind, transition.toStage])).toEqual([["correction", "implementation"]]);
    expect(transitions(w).some((transition) => transition.kind === "stopped")).toBe(false);
    const sent = dashboardViews(w.service).issueConversation("issue")!.messages.filter((entry) => entry.stageId === "quality").map((entry) => entry.message).join("\n");
    expect(sent).toMatch(message);
  });

  test("AC-5.3: a fixed head that passes quality reaches review and merges once", async () => {
    world = await deliveryWorld({ ci: required, pushOnReturn: true, qualityReport: byHead(NO_TODO, PASSING) });
    const w = world;
    await w.drive();
    expect(w.agentRuns.filter((stage) => stage === "implementation")).toHaveLength(2);
    expect(w.executed.filter((stage) => stage === "quality").length).toBeGreaterThanOrEqual(2);
    expect(w.heads).toHaveLength(2);
    expect(MERGES(w)).toEqual([w.heads[1]]);
    expect(new Set(w.qualityReads)).toEqual(new Set(w.heads));
  });

  test("AC-6.1: the next implementation attempt receives the quality diagnostic through the conversation", async () => {
    world = await deliveryWorld({ ci: required, pushOnReturn: true, qualityReport: byHead(NO_TODO, PASSING) });
    const w = world;
    await w.drive();
    const diagnostic = ["no-todo", "No TODO markers", "src/a.ts:3 TODO left"];
    const sent = dashboardViews(w.service).issueConversation("issue")!.messages.filter((entry) => entry.stageId === "quality").map((entry) => entry.message).join("\n");
    for (const part of diagnostic) expect(sent).toContain(part);
    const implementation = w.prompts.filter((entry) => entry.stage === "implementation");
    expect(implementation).toHaveLength(2);
    for (const part of diagnostic) {
      expect(implementation[1]!.prompt).toContain(part);
      expect(implementation[0]!.prompt).not.toContain(part);
    }
  });

  test("AC-6.2: a large report is bounded but keeps every failed check's identity", async () => {
    const violations = Array.from({ length: 60 }, (_, index) => ({ file: "src/a.ts", line: index + 1, message: `v${index + 1}` }));
    const large = report(
      check("a-one", "fail", { title: "Alpha check", violations }), check("b-two", "fail", { title: "Beta check" }), check("c-three", "fail", { title: "Gamma check" }),
    );
    world = await deliveryWorld({ ci: required, pushOnReturn: true, qualityReport: byHead(large, PASSING) });
    const w = world;
    await w.drive();
    const second = w.prompts.filter((entry) => entry.stage === "implementation")[1]!.prompt;
    for (const part of ["a-one", "b-two", "c-three", "Alpha check", "Beta check", "Gamma check", "... and 40 more violations omitted", "src/a.ts:20 v20"]) expect(second).toContain(part);
    expect(second).not.toContain("src/a.ts:21 v21");
  });
});

describe("the stored quality diagnostic", () => {
  test("AC-7.2: keeps the report's markup exactly as the report supplied it", async () => {
    const title = "<img src=x onerror=alert(1)>";
    const summary = "<script>alert(1)</script>";
    const message = "[click](javascript:alert(1)) <b>bold</b>";
    const hostile = report(check("markup", "fail", { title, summary, violations: [{ file: "src/a.ts", line: 3, message }] }));
    world = await deliveryWorld({ ci: required, qualityReport: byHead(hostile) });
    const w = world;
    await until(w, () => fromQuality(w).length > 0);
    const sent = dashboardViews(w.service).issueConversation("issue")!.messages.filter((entry) => entry.stageId === "quality").map((entry) => entry.message).join("\n");
    for (const literal of [title, summary, message]) expect(sent).toContain(literal);
  });
});

describe("a head replaced after quality passed", () => {
  /** The review agent's run is when the replacement head is pushed. */
  const replaceInReview = () => async ({ stage, count, pushCommit }: HookEvent) => { if (stage === "review" && count === 1) await pushCommit("replacement"); };
  const reportsOf = (...reports: string[]) => byHead(...reports);

  test("AC-8.1: with required CI the replacement head passes CI and quality again before it merges", async () => {
    world = await deliveryWorld({ ci: required, pushOnReturn: true, onAgent: replaceInReview(), qualityReport: reportsOf(PASSING, NO_TODO, PASSING) });
    const w = world;
    await w.drive();
    expect(w.heads).toHaveLength(3);
        const review = w.store.listStageTransitions("issue").find((transition) => transition.fromStage === "review");
    expect(review).toMatchObject({ kind: "correction", toStage: "implementation" });
    expect(MERGES(w)).toEqual([w.heads[2]]);
    expect(w.qualityReads.lastIndexOf(w.heads[2]!)).toBeGreaterThan(-1);
    expect(w.store.executions().getContext("issue")!.context.checkpoints.reviewPassed?.sha).toBe(w.heads[2]!);
  });

  test("AC-8.2: with advisory CI a replacement head is not merged on the strength of the earlier quality pass", async () => {
    world = await deliveryWorld({ ci: advisory, pushOnReturn: (run) => run >= 3, onAgent: replaceInReview(), qualityReport: reportsOf(PASSING, NO_TODO, PASSING) });
    const w = world;
    await w.drive();
        expect(MERGES(w)).not.toContain(w.heads[1]);
    expect(MERGES(w)).toEqual([w.heads.at(-1)]);
    const final = w.heads.at(-1)!;
    expect(w.qualityReads).toContain(final);
    expect(w.store.executions().getContext("issue")!.context.checkpoints.reviewPassed?.sha).toBe(final);
    const sent = dashboardViews(w.service).issueConversation("issue")!.messages.filter((entry) => entry.stageId === "quality").map((entry) => entry.message).join("\n");
    expect(sent).toContain("no-todo");
  });

  test("AC-8.3: a passing replacement head is read by quality before it merges", async () => {
    world = await deliveryWorld({ ci: advisory, onAgent: replaceInReview(), qualityReport: reportsOf(PASSING) });
    const w = world;
    await w.drive();
    const merged = w.host.merges.map((merge) => merge.expectedHeadSha);
    expect(merged).toEqual([w.heads[1]]);
    expect(w.qualityReads).toContain(w.heads[1]!);
    expect(w.executed.lastIndexOf("quality")).toBeGreaterThan(w.executed.indexOf("review"));
  });

  test("AC-8.4: a head replaced after review passed but before merge is not merged unchecked", async () => {
    world = await deliveryWorld({
      ci: advisory, pushOnReturn: true, qualityReport: reportsOf(PASSING, NO_TODO, PASSING),
      onExecute: async ({ stage, count, pushCommit }) => { if (stage === "merge" && count === 1) await pushCommit("replacement"); },
    });
    const w = world;
    await w.drive();
        expect(MERGES(w)).not.toContain(w.heads[1]);
    expect(MERGES(w)).toEqual([w.heads.at(-1)]);
    expect(w.qualityReads).toContain(w.heads.at(-1)!);
    expect(w.store.getStageState("issue")?.status).toBe("done");
  });
});
