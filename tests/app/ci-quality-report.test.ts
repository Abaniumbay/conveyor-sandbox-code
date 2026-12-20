import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  parseQualityReport,
  QUALITY_REPORT_MAX_BYTES,
  QUALITY_REPORT_MAX_CHECKS,
  QUALITY_REPORT_MAX_FILE,
  QUALITY_REPORT_MAX_ID,
  QUALITY_REPORT_MAX_MESSAGE,
  QUALITY_REPORT_MAX_SUMMARY,
  QUALITY_REPORT_MAX_TITLE,
  QUALITY_REPORT_MAX_VIOLATIONS,
} from "../../src/app/ci-quality-report";

type Json = Record<string, unknown>;
const violation = (over: Json = {}): Json => ({ file: "src/a.ts", message: "bad", ...over });
const check = (over: Json = {}): Json => ({ id: "lint", title: "Lint", status: "fail", summary: "1 problem", violations: [violation()], ...over });
const report = (over: Json = {}): Json => ({ version: 1, checks: [check()], ...over });
const parse = (value: unknown) => parseQualityReport(typeof value === "string" ? value : JSON.stringify(value));
function rejected(value: unknown): string {
  const result = parse(value);
  if (result.ok) throw new Error(`accepted ${JSON.stringify(value).slice(0, 200)}`);
  return result.reason;
}

describe("quality report validation", () => {
  test("accepts version 1, keeps producer order and an omitted line", () => {
    const input = { version: 1, checks: [check(), check({ id: "a-1", title: "T", status: "pass", summary: "ok", violations: [] })] };
    const result = parse(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report).toEqual(input as never);
    expect(result.report.checks.map((entry) => entry.id)).toEqual(["lint", "a-1"]);
    expect("line" in result.report.checks[0]!.violations[0]!).toBe(false);
    const withLine = parse(report({ checks: [check({ violations: [violation({ line: 3 })] })] }));
    expect(withLine.ok && withLine.report.checks[0]!.violations[0]!.line).toBe(3);
  });

  test("rejects any version other than the number 1", () => {
    for (const version of [2, 0, "1", 1.5]) expect(rejected(report({ version }))).toContain("version");
    const { version: _omitted, ...missing } = report();
    expect(rejected(missing)).toContain("version");
  });

  test("rejects empty, missing and non-array checks", () => {
    expect(rejected(report({ checks: [] }))).toContain("checks");
    expect(rejected({ version: 1 })).toContain("checks");
    expect(rejected(report({ checks: {} }))).toContain("checks");
  });

  test("rejects duplicate check ids and accepts distinct ones", () => {
    const reason = rejected(report({ checks: [check(), check({ title: "Other", status: "pass" })] }));
    expect(reason).toContain("checks");
    expect(reason).toContain('"lint"');
    expect(parse(report({ checks: [check(), check({ id: "lint-2" })] })).ok).toBe(true);
  });

  test("anchors the check id pattern", () => {
    for (const id of ["", "Lint", "lint_x", "lint x", "lint.x", "lint\n", "lïnt"]) expect(rejected(report({ checks: [check({ id })] }))).toContain("checks[0].id");
    for (const id of ["lint", "a-1", "0", "---"]) expect(parse(report({ checks: [check({ id })] })).ok).toBe(true);
  });

  test("status is exactly pass or fail", () => {
    for (const status of ["passed", "PASS", "skip", "", null, true]) expect(rejected(report({ checks: [check({ status })] }))).toContain("status");
    const { status: _omitted, ...missing } = check();
    expect(rejected(report({ checks: [missing] }))).toContain("status");
    for (const status of ["pass", "fail"]) expect(parse(report({ checks: [check({ status })] })).ok).toBe(true);
  });

  test("rejects unknown properties at every level without echoing values", () => {
    const marker = "SECRET-MARKER";
    const cases: Array<[Json, string]> = [
      [report({ generatedAt: marker }), "report: unrecognized key \"generatedAt\""],
      [report({ checks: [check({ duration: marker })] }), "checks[0]: unrecognized key \"duration\""],
      [report({ checks: [check({ violations: [violation({ column: marker })] })] }), "checks[0].violations[0]: unrecognized key \"column\""],
    ];
    for (const [value, where] of cases) {
      const reason = rejected(value);
      expect(reason).toContain(where);
      expect(reason).not.toContain(marker);
    }
    expect(rejected(report({ [`${marker} key!`]: 1 }))).not.toContain(marker);
  });

  test("never echoes an invalid check id in duplicate or violation-count reasons", () => {
    const bad = "Bad SECRET-MARKER";
    const duplicate = rejected(report({ checks: [check({ id: bad }), check({ id: bad })] }));
    expect(duplicate).toContain("duplicate check id at index 1");
    expect(duplicate).not.toContain("SECRET");
    const many = rejected(report({ checks: [check({ id: bad, violations: Array.from({ length: QUALITY_REPORT_MAX_VIOLATIONS + 1 }, () => violation()) })] }));
    expect(many).toContain("checks[0].violations");
    expect(many).toContain(`more than ${QUALITY_REPORT_MAX_VIOLATIONS}`);
    expect(many).not.toContain("SECRET");
    const named = rejected(report({ checks: [check({ violations: Array.from({ length: QUALITY_REPORT_MAX_VIOLATIONS + 1 }, () => violation()) })] }));
    expect(named).toContain('"lint"');
  });

  test("count limits are reported before invalid children are validated", () => {
    const manyChecks = rejected(report({ checks: Array.from({ length: QUALITY_REPORT_MAX_CHECKS + 1 }, () => 5) }));
    expect(manyChecks).toBe(`the report does not match version 1 (checks: must contain at most ${QUALITY_REPORT_MAX_CHECKS} checks)`);
    const manyViolations = rejected(report({ checks: [check({ violations: Array.from({ length: QUALITY_REPORT_MAX_VIOLATIONS + 1 }, () => 5) })] }));
    expect(manyViolations).toContain(`more than ${QUALITY_REPORT_MAX_VIOLATIONS} violations`);
    expect(manyViolations.split(";").length).toBe(1);
  });

  test("rejects missing properties and wrong types with the field path", () => {
    for (const field of ["title", "summary", "violations"]) {
      const { [field]: _omitted, ...rest } = check();
      expect(rejected(report({ checks: [rest] }))).toContain(`checks[0].${field}`);
    }
    for (const field of ["file", "message"]) {
      const { [field]: _omitted, ...rest } = violation();
      expect(rejected(report({ checks: [check({ violations: [rest] })] }))).toContain(`checks[0].violations[0].${field}`);
    }
    expect(rejected(report({ checks: [check({ violations: null })] }))).toContain("violations");
    expect(rejected(report({ checks: [check({ title: 5 })] }))).toContain("title");
    expect(rejected("not json SECRET-MARKER")).toBe("the report is not valid JSON");
    expect(rejected("[]")).toContain("not a JSON object");
    expect(rejected("null")).toContain("not a JSON object");
  });

  test("violation files must be safe repository-relative paths", () => {
    for (const file of ["/etc/passwd", "../x.ts", "a/../b.ts", "a\\b.ts", "C:/x.ts", "", " ", "src/a\u0000.ts", "./a.ts", "a//b.ts"]) {
      expect(rejected(report({ checks: [check({ violations: [violation({ file })] })] }))).toContain("violations[0].file");
    }
    for (const file of ["src/a.ts", "a.ts", "dir/sub/file.name.ts", "..hidden/x"]) expect(parse(report({ checks: [check({ violations: [violation({ file })] })] })).ok).toBe(true);
  });

  test("a supplied line is a positive safe integer", () => {
    for (const line of [0, -1, 1.5, "3", null, 2 ** 53]) expect(rejected(report({ checks: [check({ violations: [violation({ line })] })] }))).toContain("line");
    const huge = JSON.stringify(report()).replace('"message":"bad"', '"message":"bad","line":1e400');
    expect(rejected(huge)).toContain("line");
    for (const line of [1, 100_000]) expect(parse(report({ checks: [check({ violations: [violation({ line })] })] })).ok).toBe(true);
  });

  test("text fields accept their limit and reject one more, naming the limit", () => {
    const fields: Array<[string, number, (value: string) => Json]> = [
      ["id", QUALITY_REPORT_MAX_ID, (value) => report({ checks: [check({ id: value })] })],
      ["title", QUALITY_REPORT_MAX_TITLE, (value) => report({ checks: [check({ title: value })] })],
      ["summary", QUALITY_REPORT_MAX_SUMMARY, (value) => report({ checks: [check({ summary: value })] })],
      ["message", QUALITY_REPORT_MAX_MESSAGE, (value) => report({ checks: [check({ violations: [violation({ message: value })] })] })],
      ["file", QUALITY_REPORT_MAX_FILE, (value) => report({ checks: [check({ violations: [violation({ file: value })] })] })],
    ];
    for (const [name, limit, build] of fields) {
      expect(parse(build("a".repeat(limit))).ok).toBe(true);
      const reason = rejected(build("a".repeat(limit + 1)));
      expect(reason).toContain(name);
      expect(reason).toContain(String(limit));
      expect(reason).not.toContain("aaaa");
    }
  });

  test("limits are finite positive integers documented in docs/configuration.md and SPEC.md", () => {
    const docs = readFileSync("docs/configuration.md", "utf8");
    const spec = readFileSync("SPEC.md", "utf8");
    for (const limit of [QUALITY_REPORT_MAX_BYTES, QUALITY_REPORT_MAX_CHECKS, QUALITY_REPORT_MAX_VIOLATIONS, QUALITY_REPORT_MAX_ID, QUALITY_REPORT_MAX_TITLE, QUALITY_REPORT_MAX_SUMMARY, QUALITY_REPORT_MAX_MESSAGE, QUALITY_REPORT_MAX_FILE]) {
      expect(Number.isSafeInteger(limit) && limit > 0).toBe(true);
      const text = limit.toLocaleString("en-US");
      expect(docs).toContain(text);
      expect(spec).toContain(text);
    }
  });

  test("bounds the number of checks", () => {
    const checks = (count: number) => Array.from({ length: count }, (_, index) => check({ id: `c${index}`, status: "pass", violations: [] }));
    expect(parse(report({ checks: checks(QUALITY_REPORT_MAX_CHECKS) })).ok).toBe(true);
    const reason = rejected(report({ checks: checks(QUALITY_REPORT_MAX_CHECKS + 1) }));
    expect(reason).toContain("checks");
    expect(reason).toContain(String(QUALITY_REPORT_MAX_CHECKS));
  });

  test("bounds the violations of each check and keeps their order", () => {
    const violations = (count: number) => Array.from({ length: count }, (_, index) => violation({ file: `src/f${index}.ts`, message: "SECRET-MARKER" }));
    const two = parse(report({ checks: [check({ violations: violations(QUALITY_REPORT_MAX_VIOLATIONS) }), check({ id: "second", violations: violations(QUALITY_REPORT_MAX_VIOLATIONS) })] }));
    expect(two.ok).toBe(true);
    if (two.ok) expect(two.report.checks[0]!.violations.map((entry) => entry.file).slice(0, 3)).toEqual(["src/f0.ts", "src/f1.ts", "src/f2.ts"]);
    const reason = rejected(report({ checks: [check({ violations: violations(QUALITY_REPORT_MAX_VIOLATIONS + 1) })] }));
    expect(reason).toContain("violations");
    expect(reason).toContain('"lint"');
    expect(reason).toContain(String(QUALITY_REPORT_MAX_VIOLATIONS));
    expect(reason).not.toContain("SECRET");
  });
});
