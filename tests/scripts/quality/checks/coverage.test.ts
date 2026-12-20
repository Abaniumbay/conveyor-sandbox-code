import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { checkChangedCoverage } from "../../../../scripts/check-changed-coverage";
import coverage from "../../../../scripts/quality/checks/coverage";
import { changedLines, checkSchema, loadLimits, reportSchema } from "../../../../scripts/quality/contract";

const REPO = path.resolve(import.meta.dir, "../../../..");
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function run(cwd: string, command: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const process = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
  return { code, stdout, stderr };
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  const result = await run(cwd, ["git", "-c", "user.name=Tests", "-c", "user.email=tests@example.com", ...args]);
  if (result.code !== 0) throw new Error(result.stderr);
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  await Promise.all(Object.entries(files).map(async ([file, contents]) => {
    const target = path.join(root, file);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
  }));
}

async function repo(base: Record<string, string>, feature: Record<string, string>, limit = 80): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-coverage-check-"));
  directories.push(root);
  await git(root, "init", "--initial-branch=main", "--quiet");
  await writeFiles(root, { ...base, "quality/limits.json": limitsJson(limit) });
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "--message", "base");
  await git(root, "checkout", "--quiet", "-b", "feature");
  await writeFiles(root, feature);
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "--message", "change");
  return root;
}

function limitsJson(changedLineCoverage: number): string {
  return JSON.stringify({ version: 1, cyclomaticComplexity: 15, functionLines: 80, parameters: 6, changedLineCoverage });
}

function lcov(file: string, hits: number[]): string {
  return `SF:${file}\n${hits.map((count, index) => `DA:${index + 1},${count}`).join("\n")}\nend_of_record\n`;
}

function lines(count: number): string {
  return Array.from({ length: count }, (_, index) => `export const n${index + 1} = ${index + 1};`).join("\n") + "\n";
}

/** 1000 lines where `hit` are covered, line 1 first. */
function bulk(hit: number): string {
  return lcov("src/covered.ts", Array.from({ length: 1000 }, (_, index) => (index < hit ? 1 : 0)));
}

async function runCheck(root: string, current: string, baseline?: string) {
  await writeFiles(root, { "current.lcov": current, ...(baseline === undefined ? {} : { "baseline.lcov": baseline }) });
  const result = await coverage({
    root,
    base: "main",
    limits: await loadLimits(root),
    lcov: path.join(root, "current.lcov"),
    baselineLcov: baseline === undefined ? undefined : path.join(root, "baseline.lcov"),
    changedLines: changedLines(root, "main"),
  });
  checkSchema.parse(result);
  return result;
}

const REWRITE = () => repo({ "src/covered.ts": "export const old = 0;\n" }, { "src/covered.ts": lines(5) });

test("AC-1.1 the check delegates to checkChangedCoverage and computes nothing itself", async () => {
  const source = await readFile(path.join(REPO, "scripts/quality/checks/coverage.ts"), "utf8");
  expect(source).toContain('import { checkChangedCoverage } from "../../check-changed-coverage"');
  expect(source).toMatch(/await checkChangedCoverage\(/);
  expect(source).not.toMatch(/DA:|SF:|diff|Bun\.spawn/);
  expect(source).not.toMatch(/\)\s*\*\s*100/);
  expect(source).not.toMatch(/\/\s*result\.total/);
});

test("AC-1.2 verdict and violated lines equal the script's result", async () => {
  const root = await REWRITE();
  const current = lcov("src/covered.ts", [1, 1, 1, 0, 0]);
  const baseline = lcov("src/covered.ts", [1, 1, 1, 1, 1]);
  const check = await runCheck(root, current, baseline);
  const result = await checkChangedCoverage({ cwd: root, base: "main", lcov: "current.lcov", baselineLcov: "baseline.lcov" });
  expect(check.status === "fail").toBe(!result.passed);
  const withLines = check.violations.filter((violation) => violation.line !== undefined).map((violation) => `${violation.file}:${violation.line}`);
  expect(new Set(withLines)).toEqual(new Set(result.uncovered.map((line) => `${line.file}:${line.line}`)));
  expect(result.uncovered.map((line) => `${line.file}:${line.line}`)).toEqual(["src/covered.ts:4", "src/covered.ts:5"]);
});

test("AC-1.3 the script keeps its default threshold of 80", async () => {
  for (const [hits, passed] of [[[1, 1, 1, 1, 0], true], [[1, 1, 1, 0, 0], false]] as const) {
    const root = await REWRITE();
    await writeFiles(root, { "lcov.info": lcov("src/covered.ts", [...hits]) });
    expect((await checkChangedCoverage({ cwd: root, base: "main", lcov: "lcov.info" })).passed).toBe(passed);
  }
});

test("AC-2.1 below the limit each uncovered changed line is a violation", async () => {
  const check = await runCheck(await REWRITE(), lcov("src/covered.ts", [1, 1, 1, 0, 0]));
  expect(check.id).toBe("coverage");
  expect(check.status).toBe("fail");
  expect(check.title).toMatch(/\S/);
  expect(check.summary).toMatch(/\S/);
  expect(check.violations.map(({ file, line }) => ({ file, line }))).toEqual([{ file: "src/covered.ts", line: 4 }, { file: "src/covered.ts", line: 5 }]);
  for (const violation of check.violations) {
    expect(violation.message).toContain("60.0%");
    expect(violation.message).toContain("80");
  }
});

test("AC-2.2 a new production file without LCOV record is uncovered", async () => {
  const root = await repo({ "README.md": "x\n" }, { "src/new.ts": "export const newCode = () => 1;\n" });
  const check = await runCheck(root, lcov("src/other.ts", [1]));
  expect(check.status).toBe("fail");
  expect(check.violations.map(({ file, line }) => ({ file, line }))).toEqual([{ file: "src/new.ts", line: 1 }]);
});

test("AC-2.3 test files and scripts never produce violations", async () => {
  const root = await repo({ "README.md": "x\n" }, {
    "tests/x.test.ts": "export const t = 1;\n",
    "scripts/tool.ts": "export const s = 1;\n",
    "src/ok.ts": "export const ok = 1;\n",
  });
  const current = lcov("tests/x.test.ts", [0]) + lcov("scripts/tool.ts", [0]) + lcov("src/ok.ts", [1]);
  expect(await runCheck(root, current)).toMatchObject({ status: "pass", violations: [] });
});

test("AC-2.4 no changed production lines passes", async () => {
  const root = await repo({ "README.md": "x\n" }, { "README.md": "y\n" });
  expect(await runCheck(root, lcov("src/a.ts", [1]))).toMatchObject({ status: "pass", violations: [] });
});

test("AC-3.1 at the limit with equal totals passes and does not claim a missing baseline", async () => {
  const hits = lcov("src/covered.ts", [1, 1, 1, 1, 0]);
  const check = await runCheck(await REWRITE(), hits, hits);
  expect(check.status).toBe("pass");
  expect(check.summary).toMatch(/\S/);
  expect(check.summary).not.toMatch(/no main baseline/i);
});

async function thousand(): Promise<string> {
  return repo({ "src/covered.ts": lines(1000) }, { "src/covered.ts": lines(1000).replace("n1 = 1", "n1 = 0") });
}

test("AC-3.2 a drop of exactly 0.1 points is within tolerance", async () => {
  expect((await runCheck(await thousand(), bulk(499), bulk(500))).status).toBe("pass");
});

test("AC-4.1 a total drop fails even when changed lines pass, stating both totals", async () => {
  const check = await runCheck(await REWRITE(), lcov("src/covered.ts", [1, 1, 1, 1, 0]), lcov("src/covered.ts", [1, 1, 1, 1, 1]));
  expect(check.status).toBe("fail");
  expect(check.violations.some((violation) => violation.message.includes("80.0%") && violation.message.includes("100.0%"))).toBe(true);
});

test("AC-4.2 a drop just beyond 0.1 points fails", async () => {
  const check = await runCheck(await thousand(), bulk(498), bulk(500));
  expect(check.status).toBe("fail");
  expect(check.violations.some((violation) => violation.message.includes("49.8%") && violation.message.includes("50.0%"))).toBe(true);
});

test("AC-4.3 non-production coverage does not affect the total comparison", async () => {
  const production = lcov("src/covered.ts", [1, 1, 1, 1, 0]);
  const check = await runCheck(await REWRITE(), production + lcov("tests/helper.ts", [0, 0]), production + lcov("tests/helper.ts", [1, 1]));
  expect(check.status).toBe("pass");
});

test("AC-4.4 an unreadable or production-free baseline rejects", async () => {
  const root = await REWRITE();
  await writeFiles(root, { "current.lcov": lcov("src/covered.ts", [1, 1, 1, 1, 1]) });
  const base = { root, base: "main", limits: await loadLimits(root), lcov: path.join(root, "current.lcov"), changedLines: [] };
  await expect(Promise.resolve(coverage({ ...base, baselineLcov: path.join(root, "missing.lcov") }))).rejects.toThrow("missing.lcov");
  await expect(runCheck(root, lcov("src/covered.ts", [1, 1, 1, 1, 1]), lcov("tests/helper.ts", [1]))).rejects.toThrow("Main LCOV report contains no line coverage");
});

test("AC-5.1 without a baseline only changed lines are judged and the summary says so", async () => {
  const root = await REWRITE();
  const many = lcov("src/covered.ts", [1, 1, 1, 1, 0]) + lcov("src/other.ts", [0, 0, 0, 0, 0, 0, 0, 0]);
  const passing = await runCheck(root, many);
  expect(passing.status).toBe("pass");
  expect(passing.summary).toMatch(/no main baseline/i);
  expect(passing.violations).toEqual([]);
  const failing = await runCheck(await REWRITE(), lcov("src/covered.ts", [1, 1, 1, 0, 0]));
  expect(failing.status).toBe("fail");
  expect(failing.summary).toMatch(/no main baseline/i);
});

test("AC-5.2 with a baseline the summary does not claim it is missing", async () => {
  const hits = lcov("src/covered.ts", [1, 1, 1, 1, 0]);
  expect((await runCheck(await REWRITE(), hits, hits)).summary).not.toMatch(/no main baseline/i);
});

test("AC-6.1 the threshold comes from the limits file", async () => {
  const root = await REWRITE();
  const hits = lcov("src/covered.ts", [1, 1, 1, 1, 0]);
  expect((await runCheck(root, hits)).status).toBe("pass");
  await writeFiles(root, { "quality/limits.json": limitsJson(85) });
  const check = await runCheck(root, hits);
  expect(check.status).toBe("fail");
  expect(check.violations).toHaveLength(1);
  expect(check.violations[0]).toMatchObject({ file: "src/covered.ts", line: 5 });
  expect(check.violations[0]?.message).toContain("85");
  expect(check.violations[0]?.message).toContain("80.0%");
});

test("AC-6.2 a lower limit lets a failing fixture pass", async () => {
  const root = await repo({ "src/covered.ts": "export const old = 0;\n" }, { "src/covered.ts": lines(5) }, 50);
  expect((await runCheck(root, lcov("src/covered.ts", [1, 1, 1, 0, 0]))).status).toBe("pass");
});

test("AC-6.3 the quality command reports the coverage check from the limits file", async () => {
  for (const [limit, status, code] of [[80, "pass", 0], [100, "fail", 1]] as const) {
    const root = await repo({ "scripts/architecture-allowlist.json": "[]", "src/covered.ts": "export const old = 0;\n" }, { "src/covered.ts": lines(5) }, limit);
    await writeFiles(root, { "lcov.info": lcov("src/covered.ts", [1, 1, 1, 1, 0]) });
    const result = await run(root, ["bun", path.join(REPO, "scripts/quality.ts"), "--base", "main", "--lcov", "lcov.info"]);
    const report = reportSchema.parse(JSON.parse(await readFile(path.join(root, "quality-report.json"), "utf8")));
    expect(report.checks.filter((check) => check.id === "coverage")).toHaveLength(1);
    expect(report.checks.map((check) => check.id).indexOf("coverage")).toBeGreaterThan(report.checks.map((check) => check.id).indexOf("architecture"));
    expect(report.checks.find((check) => check.id === "coverage")?.status).toBe(status);
    expect(limit === 80 ? result.code === 0 : result.code !== 0).toBe(true);
    expect(code === 0).toBe(result.code === 0);
  }
});
