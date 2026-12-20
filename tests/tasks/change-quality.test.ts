import { describe, expect, test } from "bun:test";

import type { CiChange, CiRun, CiTestReportLocator } from "../../src/app/ci-provider";
import type { ChangedPathsResult } from "../../src/codehost/types";
import { changeTopic, ciTopic } from "../../src/events/topics";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ChangeContext, TaskContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, type TaskResult } from "../../src/tasks/contract";

const registry = createTaskRegistry();
const LOCATOR: CiTestReportLocator = { artifact: "quality-evidence", path: "**/gate-result.json" };
const REPORT_PATH = "out/gate-result.json";
const SHA = "0123456789abcdef0123456789abcdef01234567";
const NOW = new Date("2026-01-01T12:00:00.000Z");
type Check = { id: string; title: string; status: "pass" | "fail"; summary: string; violations: { file: string; line?: number; message: string }[] };
const check = (id: string, status: "pass" | "fail", extra: Partial<Check> = {}): Check => ({ id, title: id[0]!.toUpperCase() + id.slice(1), status, summary: `${id} summary`, violations: [], ...extra });
const report = (checks: Check[]) => JSON.stringify({ version: 1, checks });
const entry = (content: string, path = REPORT_PATH, error?: string) => ({ runId: "r1", artifactId: "a1", path, content, ...(error === undefined ? {} : { error }) });
const changeOf = (headSha: string): ChangeContext => ({
  ref: { provider: "github", id: "github:o/r#pr-5", number: 5 }, url: "https://x/pull/5", state: "open", draft: false,
  headSha, baseBranch: "main", mergeable: "yes", mergeCommitSha: null, criteria: [], projectedCriterionIds: [], projectionError: null,
  findings: [], reviewThreads: { importedHeadSha: headSha, threads: [] },
});
const runOf = (name: string, state: CiRun["state"]): CiRun => ({ id: name, name, url: null, state, canRerun: false, hasLog: false });

/** The CI the provider reports for the head: its runs, the checks still awaiting start and when the head was first seen. */
interface Ci { runs: CiRun[]; awaitingStart?: string[]; firstSeenAgoMs?: number }
const settledCi: Ci = { runs: [runOf("Tests", "passed")] };
/** The live head of the pull request, shared by the code host and the provider so a test can move it mid-retrieval. */
interface Live { head: string; log: string[] }

interface Options {
  mode?: "required" | "advisory" | "disabled"; quality?: CiTestReportLocator | null; head?: string; ci?: Ci; change?: ChangeContext | null;
  reports?: (commit: string, live: Live) => Promise<unknown[]> | unknown[]; live?: Live; headError?: Error; headResult?: ChangedPathsResult; noReports?: boolean;
}
async function run(options: Options = {}) {
  const head = options.head ?? "h1";
  const live = options.live ?? { head, log: [] };
  const calls = { reports: [] as unknown[][], list: 0, head: 0 };
  const ci = options.ci ?? settledCi;
  const provider = {
    async list(_change: CiChange, _head: string) { calls.list++; return ci.runs; },
    ...(options.noReports ? {} : { async reports(...args: unknown[]) { calls.reports.push(args); live.log.push("reports"); return options.reports ? options.reports(args[1] as string, live) : []; } }),
  };
  const mode = options.mode ?? "required";
  const quality = options.quality === undefined ? LOCATOR : options.quality;
  const context: Partial<TaskContext> = {
    repository: { id: "repo", address: "o/r", ciMode: mode } as TaskContext["repository"],
    change: "change" in options ? options.change : changeOf(head),
  };
  const deps = {
    config: { repositories: { repo: { ci: { mode, ...(quality === null ? {} : { quality }) } } } },
    repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" }, issueId: "i1",
    clock: () => NOW,
    store: {
      executions: () => ({
        markCi: (_issue: string, _head: string, _kind: string, _name: string, _at: string) => ({ fresh: false, at: new Date(NOW.getTime() - (ci.firstSeenAgoMs ?? 60_000)).toISOString() }),
        ciMarks: (_issue: string, _head: string, kind: string) => (kind === "started" ? ci.awaitingStart ?? [] : []),
      }),
    },
    codeHost: {
      async listChangedPaths(input: { expectedHeadSha: string }): Promise<ChangedPathsResult> {
        calls.head++; live.log.push("head");
        if (options.headError) throw options.headError;
        if (options.headResult) return options.headResult;
        return live.head === input.expectedHeadSha ? { available: true, paths: [] } : { available: false, reason: "head-moved" };
      },
    },
    ci: { provider: () => provider },
  };
  const result = await runTask(registry.require("change.qualityPassed"), { context, config: {}, deps, instance: { id: "quality", stage: "review", idempotencyKey: "k", resumed: false } } as never);
  return { result, calls };
}
const message = (result: TaskResult) => (result as { message: string }).message;
const failed = async (options: Options) => { const { result } = await run(options); expect(result.status).toBe("fail"); return message(result); };
const withReport = (checks: Check[], extra: Options = {}): Options => ({ reports: () => [entry(report(checks))], ...extra });
const violations = (n: number, file = "src/f.ts") => Array.from({ length: n }, (_, i) => ({ file, line: i + 1, message: `v${String(i + 1).padStart(2, "0")}` }));
const shownLines = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `    src/f.ts:${from + i} v${String(from + i).padStart(2, "0")}`);
/** The lines under one failed check's heading, up to the next heading. */
const block = (text: string, id: string): string[] => {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`- ${id} (`));
  expect(start).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, index) => index > start && line.startsWith("- "));
  return lines.slice(start + 1, end === -1 ? undefined : end);
};

describe("change.qualityPassed", () => {
  const running: Ci = { runs: [runOf("Tests", "running")] };
  const untouched = (calls: { reports: unknown[][]; list: number; head: number }) => {
    expect(calls.reports).toEqual([]);
    expect(calls.list).toBe(0);
    expect(calls.head).toBe(0);
  };

  test("AC-1.1 passes without reading anything when no quality locator is configured", async () => {
    const { result, calls } = await run({ quality: null, ci: running });
    expect(result.status).toBe("pass");
    expect((result as { output: { message: string } }).output.message).toContain("no quality report is configured");
    untouched(calls);
    const bare = await run({ quality: null, change: null });
    expect(bare.result.status).toBe("pass");
    untouched(bare.calls);
  });

  test("AC-2.1 passes immediately with CI disabled even with a locator", async () => {
    const { result, calls } = await run({ mode: "disabled", ci: running });
    expect(result.status).toBe("pass");
    expect((result as { output: { message: string } }).output.message).toContain("no quality report is configured");
    untouched(calls);
    expect((await run({ mode: "required", ci: running })).result.status).toBe("pending");
  });

  test("AC-3.1 is pending while the head's CI is unfinished and never reads reports", async () => {
    const shapes: Ci[] = [
      { runs: [runOf("Tests", "queued")] },
      { runs: [runOf("Tests", "running")] },
      { runs: [], awaitingStart: ["Tests"] },
      { runs: [runOf("Lint", "passed"), runOf("Tests", "running")] },
    ];
    for (const ci of shapes) {
      const { result, calls } = await run({ ci });
      expect(result.status).toBe("pending");
      expect(message(result)).toContain("CI");
      expect(calls.reports).toEqual([]);
      expect(calls.head).toBe(0);
    }
  });

  test("AC-3.2 waits for the head's checks to register before judging a missing report", async () => {
    const early = await run({ ci: { runs: [], firstSeenAgoMs: 5_000 } });
    expect(early.result.status).toBe("pending");
    expect(message(early.result)).toContain("register");
    expect((early.result as { after?: number }).after).toBe(25_000);
    expect(early.calls.reports).toEqual([]);
    expect(early.calls.head).toBe(0);
    const edge = await run({ ci: { runs: [], firstSeenAgoMs: 29_999 } });
    expect(edge.result.status).toBe("pending");
    const late = await run({ ci: { runs: [], firstSeenAgoMs: 30_000 } });
    expect(late.result.status).toBe("fail");
    expect(late.calls.reports).toHaveLength(1);
  });

  test("AC-3.3 and AC-4.1 wake on the head's CI topic and the change topic", async () => {
    for (const mode of ["required", "advisory"] as const) {
      for (const ci of [{ runs: [runOf("Tests", "running")] }, { runs: [runOf("Tests", "queued")] }, { runs: [], awaitingStart: ["Tests"] }] satisfies Ci[]) {
        const { result, calls } = await run({ mode, ci });
        expect(result.status).toBe("pending");
        const wait = (result as { waitFor: { kind: string; topics: string[] } }).waitFor;
        expect(wait.kind).toBe("ci");
        expect(wait.topics).toContain(ciTopic("o/r", "h1"));
        expect(wait.topics).toContain(changeTopic("o/r", 5));
        expect(calls.reports).toEqual([]);
      }
    }
  });

  test("AC-4.2 an advisory CI that settled with unrelated non-green runs still evaluates the report", async () => {
    const ci: Ci = { runs: [runOf("Lint", "failed"), runOf("Docs", "cancelled"), runOf("Win", "skipped"), runOf("Tests", "passed")] };
    const ok = await run({ mode: "advisory", ci, reports: () => [entry(report([check("lint", "pass")]))] });
    expect(ok.result.status).toBe("pass");
    expect(ok.calls.reports).toHaveLength(1);
    const bad = await failed({ mode: "advisory", ci, ...withReport([check("lint", "fail")]) });
    expect(bad).toContain("lint");
    expect(bad).not.toContain("CI run");
  });

  test("AC-5.1 passes with one valid report and asks the provider for the live head with the locator and runs", async () => {
    const { result, calls } = await run({ head: SHA, reports: () => [entry(report([check("lint", "pass"), check("size", "pass")]))] });
    expect(result.status).toBe("pass");
    expect(calls.reports).toHaveLength(1);
    const [, commit, runs, locator, options] = calls.reports[0]!;
    expect(commit).toBe(SHA);
    expect(locator).toEqual(LOCATOR);
    expect(runs).toEqual([runOf("Tests", "passed")]);
    expect(options).toEqual({ maxBytes: 1_048_576 });
  });

  test("AC-5.2 the status decides, not the presence of violations", async () => {
    const { result } = await run(withReport([check("lint", "pass", { violations: [{ file: "src/a.ts", line: 3, message: "note" }] })]));
    expect(result.status).toBe("pass");
  });

  test("AC-5.3 one failed check among passing ones fails", async () => {
    expect((await run(withReport([check("a", "pass"), check("b", "pass"), check("c", "fail")]))).result.status).toBe("fail");
  });

  test("AC-6.1 a missing report names the artifact, pattern and full head", async () => {
    const { result } = await run({ head: SHA, quality: { artifact: "quality-evidence", path: "reports/**/gate-result.json" }, reports: () => [] });
    expect(result.status).toBe("fail");
    for (const part of ["quality-evidence", "reports/**/gate-result.json", SHA]) expect(message(result)).toContain(part);
    expect((result as { route?: unknown }).route).toBeUndefined();
  });

  test("AC-6.2 a missing report waits for unfinished CI and fails once an advisory CI settled", async () => {
    const waiting = await run({ ci: running, reports: () => [] });
    expect(waiting.result.status).toBe("pending");
    expect(waiting.calls.reports).toEqual([]);
    const text = await failed({ mode: "advisory", head: SHA, quality: { artifact: "evidence-bundle", path: "out/verdict.json" }, ci: { runs: [runOf("Lint", "failed")] }, reports: () => [] });
    for (const part of ["evidence-bundle", "out/verdict.json", SHA]) expect(text).toContain(part);
  });

  test("AC-7.1 multiple matches are ambiguous and name the count and paths", async () => {
    const ok = report([check("a", "pass")]);
    const text = await failed({ head: SHA, reports: () => [entry(ok, "a/gate-result.json"), entry(ok, "b/gate-result.json")] });
    for (const part of ["ambiguous", "2", "a/gate-result.json", "b/gate-result.json", "quality-evidence"]) expect(text).toContain(part);
    expect(text).not.toContain("passed");
    expect(text).not.toContain(SHA);
  });

  test("AC-7.2 ambiguity wins over a malformed match", async () => {
    const text = await failed({ reports: () => [entry(report([check("a", "pass")]), "a/q.json"), entry("not json", "b/q.json")] });
    expect(text).toContain("ambiguous");
    expect(text).toContain("a/q.json");
    expect(text).toContain("b/q.json");
    expect(text).not.toContain("not valid JSON");
  });

  test("AC-7.3 a large match set shows the count, a bounded list of paths and an omitted count, without the head", async () => {
    const ok = report([check("a", "pass")]);
    const text = await failed({ head: SHA, reports: () => Array.from({ length: 1_500 }, (_, i) => entry(ok, `dir-${i}/${"p".repeat(300)}/gate-result.json`)) });
    expect(text).toContain("1500 files");
    expect(text).toContain("and 1495 more omitted");
    expect(text).toContain("dir-4/");
    expect(text).not.toContain("dir-5/");
    expect(text.length).toBeLessThan(2_000);
    expect(text).not.toContain(SHA);
  });

  test("AC-8.1 a malformed single report is unusable and never echoes report text", async () => {
    const variants: [string, string][] = [
      ["SECRET-TOKEN not json", "not valid JSON"],
      ["[]", "JSON object"],
      [JSON.stringify({ version: 2, checks: [] }), "version"],
      [report([check("a", "pass", { status: "maybe" as never })]), "status"],
      [JSON.stringify({ version: 1, checks: [{ ...check("a", "pass"), "SECRET-TOKEN x": 1 }] }), "unrecognized"],
      [JSON.stringify({ version: 1, checks: [{ ...check("a", "pass"), "unexpected-field": 1 }] }), "unrecognized"],
      [report([check("dupe-id", "pass"), check("dupe-id", "pass")]), "duplicate check id"],
      [report([check("many-violations", "fail", { violations: violations(201) })]), "more than"],
      [report([check("a", "fail", { violations: [{ file: "../etc/passwd", message: "x" }] })]), "file"],
    ];
    for (const [content, rule] of variants) {
      const text = await failed({ reports: () => [entry(content)] });
      for (const part of ["unusable", "quality-evidence", REPORT_PATH, rule]) expect(text).toContain(part);
      for (const echoed of ["SECRET-TOKEN", "unexpected-field", "dupe-id", "many-violations"]) expect(text).not.toContain(echoed);
      expect(text).not.toContain("No quality report matched");
      expect(text).not.toContain("failed check");
      expect(text.length).toBeLessThan(1_500);
    }
  });

  test("AC-8.3 an unusable report with a very long path stays bounded", async () => {
    const text = await failed({ reports: () => [entry("not json", `${"p".repeat(100_000)}/gate-result.json`)] });
    for (const part of ["unusable", "quality-evidence", "p".repeat(50), "not valid JSON"]) expect(text).toContain(part);
    expect(text).not.toContain("p".repeat(1_000));
    expect(text.length).toBeLessThan(2_000);
  });

  test("AC-8.2 a provider-flagged error or oversize content is unusable", async () => {
    const flagged = await failed({ reports: () => [entry("", REPORT_PATH, "larger than the limit")] });
    for (const part of ["unusable", "quality-evidence", REPORT_PATH, "larger than the limit"]) expect(flagged).toContain(part);
    const big = await failed({ reports: () => [entry("x".repeat(1_048_577))] });
    for (const part of ["unusable", REPORT_PATH, "1048576"]) expect(big).toContain(part);
  });

  test("AC-9.1 names each failed check by id, title and summary in order and omits passing ones", async () => {
    const text = await failed(withReport([
      check("lint", "fail", { title: "Lint rules", summary: "3 files violate lint" }),
      check("types", "pass", { title: "Types", summary: "types are fine" }),
      check("size", "fail", { title: "Bundle size", summary: "bundle is 12 kB over budget" }),
    ]));
    const order = ["lint", "Lint rules", "3 files violate lint", "size", "Bundle size", "bundle is 12 kB over budget"].map((part) => text.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(text).not.toContain("types are fine");
    expect(text).not.toContain("types");
  });

  test("AC-9.2 a failed check without violations still reports id, title and summary", async () => {
    const text = await failed(withReport([check("docs", "fail", { title: "Docs", summary: "README is stale" })]));
    for (const part of ["docs", "Docs", "README is stale"]) expect(text).toContain(part);
  });

  // 50 checks of 20 maximal violations would exceed the 1 MiB byte limit, so each check carries 10 (500 in all).
  const largest = (summaryChar: string): Check[] => Array.from({ length: 50 }, (_, i) => ({
    id: `${String(i).padStart(2, "0")}-${"c".repeat(61)}`, title: `${String(i).padStart(2, "0")}${"t".repeat(198)}`, status: "fail" as const,
    summary: `${String(i).padStart(2, "0")}${summaryChar.repeat(998)}`,
    violations: Array.from({ length: 10 }, (_, j) => ({ file: "f".repeat(512), line: j + 1, message: `${"m".repeat(990)}${j}` })),
  }));

  test("AC-9.3 the message stays within its byte budget for the largest accepted report and keeps every check's identity, summary start and violation accounting", async () => {
    const checks = largest("s");
    const content = report(checks);
    expect(new TextEncoder().encode(content).length).toBeLessThan(1_048_576);
    const text = await failed({ reports: () => [entry(content)] });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32_000);
    let from = 0;
    for (const item of checks) {
      for (const part of [item.id, item.title, item.summary.slice(0, 100)]) {
        const at = text.indexOf(part, from);
        expect(at).toBeGreaterThanOrEqual(from);
        from = at;
      }
      const lines = block(text, item.id);
      const shown = lines.filter((line) => !line.includes("omitted")).length;
      const omitted = lines.filter((line) => line.includes("omitted")).map((line) => Number(/and (\d+) more/.exec(line)![1])).reduce((a, b) => a + b, 0);
      expect(shown + omitted).toBe(10);
    }
    expect([...text.matchAll(/omitted/g)].length).toBeGreaterThan(0);
  });

  test("AC-9.3 the budget counts bytes, so multibyte summaries still fit the retry context", async () => {
    const text = await failed({ reports: () => [entry(report(largest("界")))] });
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32_000);
    expect(Buffer.byteLength(JSON.stringify({ message: text }))).toBeLessThan(65_536 / 2);
    expect(text).not.toContain("�");
  });

  test("AC-9.3 a realistic report keeps every full summary", async () => {
    const checks = Array.from({ length: 5 }, (_, i) => check(`c${i}`, "fail", { summary: `${i}${"s".repeat(999)}` }));
    const text = await failed(withReport(checks));
    for (const item of checks) expect(text).toContain(item.summary);
  });

  test("AC-10.1 a violation with a line is shown as file:line message", async () => {
    const text = await failed(withReport([check("lint", "fail", { violations: [{ file: "src/a.ts", line: 12, message: "Unused import" }, { file: "src/deep/b.ts", line: 1, message: "Missing header" }] })]));
    expect(text.indexOf("src/a.ts:12 Unused import")).toBeGreaterThan(-1);
    expect(text.indexOf("src/deep/b.ts:1 Missing header")).toBeGreaterThan(text.indexOf("src/a.ts:12 Unused import"));
  });

  test("AC-11.1 a violation without a line is shown as file message", async () => {
    const text = await failed(withReport([check("lint", "fail", { violations: [{ file: "src/b.ts", message: "Missing header" }, { file: "src/a.ts", line: 7, message: "Too long" }, { file: "README.md", message: "Stale" }] })]));
    const order = ["src/b.ts Missing header", "src/a.ts:7 Too long", "README.md Stale"].map((part) => text.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    for (const part of ["src/b.ts:", "README.md:", "undefined", "null"]) expect(text).not.toContain(part);
  });

  test("AC-12.1 more than 20 violations show the first 20 in order and the exact omitted count", async () => {
    const text = await failed(withReport([check("lint", "fail", { violations: violations(25) })]));
    expect(block(text, "lint")).toEqual([...shownLines(20), "    ... and 5 more violations omitted"]);
  });

  test("AC-12.2 exactly 20 shows no suffix and 21 omits one", async () => {
    const twenty = await failed(withReport([check("lint", "fail", { violations: violations(20) })]));
    expect(block(twenty, "lint")).toEqual(shownLines(20));
    expect(twenty).not.toContain("omitted");
    const twentyOne = await failed(withReport([check("lint", "fail", { violations: violations(21) })]));
    expect(block(twentyOne, "lint")).toEqual([...shownLines(20), "    ... and 1 more violation omitted"]);
  });

  test("AC-12.3 the limit is per check and each check owns its own lines", async () => {
    const one = Array.from({ length: 25 }, (_, i) => ({ file: "src/one.ts", line: i + 1, message: `one-${i + 1}` }));
    const two = Array.from({ length: 25 }, (_, i) => ({ file: "src/two.ts", line: i + 1, message: `two-${i + 1}` }));
    const text = await failed(withReport([check("one", "fail", { violations: one }), check("two", "fail", { violations: two })]));
    const expected = (file: string, tag: string) => [...Array.from({ length: 20 }, (_, i) => `    ${file}:${i + 1} ${tag}-${i + 1}`), "    ... and 5 more violations omitted"];
    expect(block(text, "one")).toEqual(expected("src/one.ts", "one"));
    expect(block(text, "two")).toEqual(expected("src/two.ts", "two"));
    const many = await failed(withReport([check("one", "fail", { violations: violations(200) })]));
    expect(block(many, "one")).toEqual([...shownLines(20), "    ... and 180 more violations omitted"]);
  });

  test("AC-12.4 a passing check's violations are never shown or counted", async () => {
    const text = await failed(withReport([
      check("lint", "fail", { violations: violations(2) }),
      check("size", "pass", { violations: violations(30).map((violation) => ({ ...violation, message: "PASSING-NOTE" })) }),
    ]));
    expect(block(text, "lint")).toEqual(shownLines(2));
    expect(text).not.toContain("PASSING-NOTE");
    expect(text).not.toContain("omitted");
  });

  test("AC-13.1 a head that moves during retrieval discards every outcome and waits; the retry judges only the replacement head", async () => {
    const outcomes = [report([check("a", "pass")]), "[]", report([check("a", "fail")]), "not json"];
    for (const [index, content] of outcomes.entries()) {
      const live: Live = { head: "h1", log: [] };
      const { result, calls } = await run({ live, reports: (_commit, state) => { state.head = "h2"; return index === 1 ? [] : [entry(content)]; } });
      expect(result.status).toBe("pending");
      expect(message(result)).toContain("h1");
      expect((result as { waitFor: { topics: string[] } }).waitFor.topics).toContain(changeTopic("o/r", 5));
      expect(calls.reports).toHaveLength(1);
      expect(live.log).toEqual(["head", "reports", "head"]);
      // The retry: the change is now at h2 and its report is the only evidence read.
      const retry = await run({ head: "h2", live, reports: () => [entry(report([check("a", "pass")]))] });
      expect(retry.result.status).toBe("pass");
      expect(retry.calls.reports.map((args) => args[1])).toEqual(["h2"]);
    }
  });

  test("AC-13.2 a head already different from the loaded one waits without reading reports", async () => {
    const { result, calls } = await run({ live: { head: "h2", log: [] } });
    expect(result.status).toBe("pending");
    expect(message(result)).toContain("h1");
    expect(calls.reports).toEqual([]);
  });

  test("AC-13.3 re-evaluation reads only the replacement head", async () => {
    const { result, calls } = await run({ head: "h2", reports: () => [entry(report([check("a", "pass")]))] });
    expect(result.status).toBe("pass");
    expect(calls.reports.map((args) => args[1])).toEqual(["h2"]);
  });

  test("AC-14.1 a provider error is an infrastructure error", async () => {
    const cause = new Error("503 Service Unavailable");
    const first = run({ reports: () => { throw cause; } });
    await expect(first).rejects.toBeInstanceOf(InfrastructureError);
    await first.catch((error: InfrastructureError) => expect(error.cause).toBe(cause));
    await expect(run({ reports: () => { throw new InfrastructureError("rate limited"); } })).rejects.toBeInstanceOf(InfrastructureError);
  });

  test("AC-14.2 a provider that cannot read reports is an infrastructure error", async () => {
    await expect(run({ noReports: true })).rejects.toBeInstanceOf(InfrastructureError);
  });

  test("AC-14.3 an error reading the live head, or a head that cannot be verified, is an infrastructure error", async () => {
    let read = false;
    const rejected = run({ headError: new Error("GitHub unavailable"), reports: () => { read = true; return []; } });
    await expect(rejected).rejects.toBeInstanceOf(InfrastructureError);
    expect(read).toBe(false);
    await expect(run({ headResult: { available: false, reason: "failed" } })).rejects.toBeInstanceOf(InfrastructureError);
  });
});

test("the check records the head its gate passed for, which change.merge binds the merge to", () => {
  expect(registry.require("change.qualityPassed").checkpoint).toEqual({ name: "qualityPassed", scope: "gate" });
});
