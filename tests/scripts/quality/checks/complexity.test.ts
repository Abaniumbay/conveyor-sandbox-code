import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";

import complexity from "../../../../scripts/quality/checks/complexity";
import { changedLines, checkSchema, loadLimits, type ReportCheck } from "../../../../scripts/quality/contract";

const REPO = path.resolve(import.meta.dir, "../../../..");
const SCRIPT = path.join(REPO, "scripts/quality.ts");
const REQUIREMENTS = "quality/requirements.txt";
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function run(cwd: string, command: string[], env?: Record<string, string>) {
  const process = Bun.spawn(command, { cwd, stdout: "pipe", stderr: "pipe", ...(env === undefined ? {} : { env }) });
  const [stdout, stderr, code] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
  return { code, stdout, stderr };
}

async function git(cwd: string, ...args: string[]): Promise<void> {
  const result = await run(cwd, ["git", "-c", "user.name=Tests", "-c", "user.email=tests@example.com", ...args]);
  if (result.code !== 0) throw new Error(result.stderr);
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), contents);
  }
}

async function tempDirectory(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-complexity-test-"));
  directories.push(root);
  return root;
}

/** A temporary repository with a base commit on main and a change committed on a feature branch. */
async function fixture(base: Record<string, string>, change: Record<string, string>): Promise<string> {
  const root = await tempDirectory();
  await git(root, "init", "--initial-branch=main", "--quiet");
  await writeFiles(root, {
    "scripts/architecture-allowlist.json": "[]",
    "lcov.info": "",
    "quality/limits.json": await readFile(path.join(REPO, "quality/limits.json"), "utf8"),
    [REQUIREMENTS]: await readFile(path.join(REPO, REQUIREMENTS), "utf8"),
    "src/core/a.ts": "export const a = 1;\n",
    ...base,
  });
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "--message", "base");
  await git(root, "checkout", "--quiet", "-b", "feature");
  await writeFiles(root, change);
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "--message", "change");
  return root;
}

async function check(base: Record<string, string>, change: Record<string, string>): Promise<ReportCheck> {
  const root = await fixture(base, change);
  const result = await complexity({
    root, base: "main", limits: await loadLimits(REPO), lcov: path.join(root, "lcov.info"), baselineLcov: undefined, changedLines: changedLines(root, "main"),
  });
  return checkSchema.parse(result);
}

const ifs = (count: number, offset = 0) => Array.from({ length: count }, (_, index) => `  if (x > ${index + offset}) { y += ${index + offset}; }`).join("\n");
/** A function whose cyclomatic complexity is `ifCount + 1`. */
const branching = (name: string, ifCount: number) => `export function ${name}(x: number) {\n  let y = 0;\n${ifs(ifCount)}\n  return y;\n}\n`;
const statements = (count: number) => Array.from({ length: count }, () => "  x += 1;").join("\n");
/** A function of exactly `lines` lines of code (lizard NLOC). */
const sized = (name: string, lines: number) => `export function ${name}(x: number) {\n${statements(lines - 2)}\n}\n`;
const wide = (name: string, count: number, tail = "") => `export function ${name}(${"abcdefghij".slice(0, count).split("").map((p) => `${p}: number`).join(", ")}) {\n  return a;${tail}\n}\n`;
const A = "export const a = 1;\n";

test("AC-1.1 a function added with complexity 16 fails with its name, value and limit", async () => {
  const result = await check({}, { "src/core/a.ts": `${A}${branching("tangled", 15)}` });
  expect(result.id).toBe("complexity");
  expect(result.title).toMatch(/\S/);
  expect(result.summary).toMatch(/\S/);
  expect(result.status).toBe("fail");
  expect(result.violations).toEqual([{ file: "src/core/a.ts", line: 2, message: "tangled(): cyclomatic complexity 16, limit 15" }]);
});

test("AC-1.2 complexity exactly at the limit passes", async () => {
  const result = await check({}, { "src/core/a.ts": `${A}${branching("tangled", 14)}` });
  expect(result.status).toBe("pass");
  expect(result.violations).toEqual([]);
  expect(result.summary).toMatch(/\S/);
});

test("AC-1.3 a function in a new file is judged without a base value", async () => {
  const result = await check({}, { "src/plugins/x/new.ts": `export function ok() {\n  return 1;\n}\n\n${branching("tangled", 16)}` });
  expect(result.status).toBe("fail");
  expect(result.violations).toEqual([{ file: "src/plugins/x/new.ts", line: 5, message: "tangled(): cyclomatic complexity 17, limit 15" }]);
});

test("AC-1.4 every over-limit changed function is reported at its own line", async () => {
  const first = branching("first", 15);
  const result = await check({}, { "src/core/a.ts": `${A}${first}${branching("second", 17)}` });
  const secondLine = 2 + first.split("\n").length - 1;
  expect(result.status).toBe("fail");
  expect(result.violations).toEqual([
    { file: "src/core/a.ts", line: 2, message: "first(): cyclomatic complexity 16, limit 15" },
    { file: "src/core/a.ts", line: secondLine, message: "second(): cyclomatic complexity 18, limit 15" },
  ]);
});

const reportSchema = z.object({ checks: z.array(checkSchema) });
async function quality(root: string, env?: Record<string, string>) {
  const result = await run(root, [process.execPath, SCRIPT, "--base", "main", "--lcov", "lcov.info"], env);
  const report = await readFile(path.join(root, "quality-report.json"), "utf8").then((text) => reportSchema.parse(JSON.parse(text)), () => null);
  return { ...result, report };
}

test("AC-1.5 the quality command reports one complexity entry and fails when it fails", async () => {
  const failing = await quality(await fixture({}, { "src/core/a.ts": `${A}${branching("tangled", 15)}` }));
  expect(failing.code).not.toBe(0);
  expect(failing.report?.checks.filter((entry) => entry.id === "complexity").map((entry) => entry.status)).toEqual(["fail"]);
  expect(failing.report?.checks.some((entry) => entry.id === "architecture")).toBe(true);
  // The coverage gate (#870) also runs in the quality command, so the passing change ships an lcov covering its line.
  const covered = "SF:src/core/a.ts\nDA:1,1\nDA:2,1\nend_of_record\n";
  const passing = await quality(await fixture({}, { "src/core/a.ts": `${A}export const b = 2;\n`, "lcov.info": covered }));
  expect(passing.code).toBe(0);
  expect(passing.report?.checks.find((entry) => entry.id === "complexity")?.status).toBe("pass");
});

test("AC-2.1 a function of 81 lines of code fails with the length and the limit", async () => {
  const result = await check({}, { "src/core/a.ts": `${A}${sized("long", 81)}` });
  expect(result.status).toBe("fail");
  expect(result.violations).toHaveLength(1);
  expect(result.violations[0]).toMatchObject({ file: "src/core/a.ts", line: 2 });
  expect(result.violations[0]!.message).toMatch(/^long\(\): .*lines.* 81, limit 80$/i);
});

test("AC-2.2 exactly 80 lines of code passes", async () => {
  const result = await check({}, { "src/core/a.ts": `${A}${sized("long", 80)}` });
  expect(result.status).toBe("pass");
  expect(result.violations).toEqual([]);
});

test("AC-2.3 blank lines and comments are not lines of code", async () => {
  const body = Array.from({ length: 30 }, () => "  x += 1;\n\n  // note\n  x += 2;").join("\n");
  const result = await check({}, { "src/core/a.ts": `${A}export function spread(x: number) {\n${body}\n}\n` });
  expect(result.status).toBe("pass");
  expect(result.violations).toEqual([]);
});

test("AC-3.1 a function with 7 parameters fails with the count and the limit", async () => {
  const result = await check({}, { "src/core/a.ts": `${A}${wide("many", 7)}` });
  expect(result.status).toBe("fail");
  expect(result.violations).toHaveLength(1);
  expect(result.violations[0]).toMatchObject({ file: "src/core/a.ts", line: 2 });
  expect(result.violations[0]!.message).toMatch(/^many\(\): .*parameter.* 7, limit 6$/i);
});

test("AC-3.2 6 parameters pass", async () => {
  const result = await check({}, { "src/core/a.ts": `${A}${wide("many", 6)}` });
  expect(result.status).toBe("pass");
  expect(result.violations).toEqual([]);
});

test("AC-3.3 editing only the signature line counts as changing the function", async () => {
  const result = await check({ "src/core/a.ts": `${A}${wide("many", 6)}` }, { "src/core/a.ts": `${A}${wide("many", 7)}` });
  expect(result.status).toBe("fail");
  expect(result.violations).toHaveLength(1);
  expect(result.violations[0]).toMatchObject({ file: "src/core/a.ts", line: 2 });
  expect(result.violations[0]!.message).toMatch(/^many\(\): .*parameter.* 7, limit 6 \(6 on the base branch\)$/i);
});

test("AC-4.1 a function that went over the limit shows its base value", async () => {
  const result = await check({ "src/core/h.ts": branching("handle", 11) }, { "src/core/h.ts": branching("handle", 16) });
  expect(result.status).toBe("fail");
  expect(result.violations).toEqual([{ file: "src/core/h.ts", line: 1, message: "handle(): cyclomatic complexity 17, limit 15 (12 on the base branch)" }]);
});

test("AC-4.2 a function already over the limit that gets worse by one fails", async () => {
  const result = await check({ "src/core/h.ts": branching("handle", 15) }, { "src/core/h.ts": branching("handle", 16) });
  expect(result.violations.map((violation) => violation.message)).toEqual(["handle(): cyclomatic complexity 17, limit 15 (16 on the base branch)"]);
});

test("AC-4.3 worsening lines and parameters is reported with base values", async () => {
  const base = `${wide("wide", 7)}${sized("long", 81)}`;
  const result = await check({ "src/core/h.ts": base }, { "src/core/h.ts": `${wide("wide", 8)}${sized("long", 83)}` });
  expect(result.status).toBe("fail");
  expect(result.violations).toHaveLength(2);
  expect(result.violations[0]).toMatchObject({ line: 1 });
  expect(result.violations[0]!.message).toMatch(/^wide\(\): .* 8, limit 6 \(7 on the base branch\)$/);
  expect(result.violations[1]!.message).toMatch(/^long\(\): .* 83, limit 80 \(81 on the base branch\)$/);
});

test("AC-4.4 being over one limit on base excuses only that metric", async () => {
  const mixed = (lines: number) => `${branching("mixed", 16).replace("  return y;\n}\n", `${statements(lines - 20)}\n  return y;\n}\n`)}`;
  const result = await check({ "src/core/h.ts": mixed(70) }, { "src/core/h.ts": mixed(85) });
  expect(result.status).toBe("fail");
  expect(result.violations).toHaveLength(1);
  expect(result.violations[0]!.message).toMatch(/^mixed\(\): lines of code 85, limit 80 \(70 on the base branch\)$/);
});

test("AC-4.5 the base function is matched by name, not by line", async () => {
  const shifted = await check({ "src/core/h.ts": branching("handle", 11) }, { "src/core/h.ts": `${"export const filler = 1;\n".repeat(10)}${branching("handle", 16)}` });
  expect(shifted.violations).toEqual([{ file: "src/core/h.ts", line: 11, message: "handle(): cyclomatic complexity 17, limit 15 (12 on the base branch)" }]);
  const renamed = await check({ "src/core/h.ts": branching("handle", 11) }, { "src/core/h.ts": branching("process", 16) });
  expect(renamed.violations.map((violation) => violation.message)).toEqual(["process(): cyclomatic complexity 17, limit 15"]);
});

test("AC-4.6 same-named functions are paired by occurrence, and not at all when their counts differ", async () => {
  const callback = (lines: number, statement = "x += 1;") => `run(() => {\n${statements(lines - 2).replace("x += 1;", statement)}\n});\n`;
  const small = callback(3);
  const edited = await check({ "src/t.ts": `${small}${callback(85)}` }, { "src/t.ts": `${small}${callback(85, "x += 7;")}` });
  expect(edited.status).toBe("pass");
  expect(edited.violations).toEqual([]);
  const added = await check({ "src/t.ts": small }, { "src/t.ts": `${small}${callback(85)}` });
  expect(added.violations.map((violation) => violation.message)).toEqual(["(anonymous)(): lines of code 85, limit 80"]);
});

test("AC-5.1 a changed function over the limit with an unchanged value passes", async () => {
  const withLiteral = (literal: string) => branching("handle", 16).replace("let y = 0;", `let y = 0; const tag = '${literal}';`);
  const result = await check({ "src/core/h.ts": withLiteral("v1") }, { "src/core/h.ts": withLiteral("v2") });
  expect(result.status).toBe("pass");
  expect(result.violations).toEqual([]);
  expect(result.summary).toMatch(/\S/);
});

test("AC-5.2 a function that improves but stays over the limit passes", async () => {
  const result = await check({ "src/core/h.ts": branching("handle", 16) }, { "src/core/h.ts": branching("handle", 15).replace("let y = 0;", "let y = 1;") });
  expect(result.status).toBe("pass");
  expect(result.violations).toEqual([]);
});

test("AC-5.3 not getting worse is honoured for lines and parameters", async () => {
  const source = (statement: string, parameter: string) => `${wide("wide", 8).replace("b: number", `${parameter}: number`)}${sized("long", 85).replace("x += 1;", statement)}`;
  const result = await check({ "src/core/h.ts": source("x += 1;", "b") }, { "src/core/h.ts": source("x += 7;", "renamed") });
  expect(result.status).toBe("pass");
  expect(result.violations).toEqual([]);
});

test("AC-6.1 an untouched over-limit function in a changed file is not reported", async () => {
  const small = (value: number) => `export function small(x: number) {\n  return x + ${value};\n}\n`;
  const result = await check({ "src/core/m.ts": `${branching("legacy", 19)}${small(1)}` }, { "src/core/m.ts": `${branching("legacy", 19)}${small(2)}` });
  expect(result.status).toBe("pass");
  expect(result.violations).toEqual([]);
});

test("AC-6.2 untouched files and top-level changes outside functions are not reported", async () => {
  const legacy = `${wide("legacy", 8)}${branching("heavy", 19)}${sized("long", 90)}`;
  const result = await check(
    { "src/core/legacy.ts": legacy, "src/core/m.ts": legacy },
    { "src/core/legacy.ts": `${legacy}export const note = 1;\n`, "docs/readme.md": "# docs\n" },
  );
  expect(result.status).toBe("pass");
  expect(result.violations).toEqual([]);
});

test("AC-6.3 only TypeScript files are measured", async () => {
  const python = `def tool(x):\n${Array.from({ length: 20 }, (_, i) => `    if x > ${i}:\n        x += 1`).join("\n")}\n    return x\n`;
  const result = await check({}, { "scripts/tool.py": python });
  expect(result.status).toBe("pass");
  expect(result.violations).toEqual([]);
});

interface Step { name?: string; run?: string; if?: string; "continue-on-error"?: unknown }

test("AC-7.1 the Check job installs the pinned lizard before the tests and the quality step", async () => {
  const flow = parse(await readFile(path.join(REPO, ".github/workflows/check.yml"), "utf8")) as { jobs: Record<string, { steps: Step[] }> };
  expect(Object.keys(flow.jobs)).toEqual(["check", "package", "screenshots"]);
  const steps = flow.jobs.check!.steps;
  const install = steps.findIndex((step) => /pip install\b.*-r\s+\S+/.test(step.run ?? ""));
  expect(install).toBeGreaterThanOrEqual(0);
  const step = steps[install]!;
  expect(step["continue-on-error"]).toBeUndefined();
  expect(step.if).toBeUndefined();
  expect(install).toBeLessThan(steps.findIndex((candidate) => candidate.name === "Run tests with coverage and JUnit report"));
  expect(install).toBeLessThan(steps.findIndex((candidate) => candidate.run?.includes("bun run quality")));
  const file = /-r\s+(\S+)/.exec(step.run!)![1]!;
  expect(file).toBe(REQUIREMENTS);
  const tracked = await run(REPO, ["git", "ls-files", "--error-unmatch", file]);
  expect(tracked.code).toBe(0);
  const text = await readFile(path.join(REPO, file), "utf8");
  expect(text.match(/^lizard==\d+(\.\d+)+$/gm)).toHaveLength(1);
});

/** Runs the command with a PATH holding only git, plus the given executables. */
async function withoutLizard(change: Record<string, string>, executables: Record<string, string> = {}) {
  const root = await fixture({}, change);
  const bin = await tempDirectory();
  await symlink(Bun.which("git")!, path.join(bin, "git"));
  for (const [name, text] of Object.entries(executables)) {
    await writeFile(path.join(bin, name), text);
    await chmod(path.join(bin, name), 0o755);
  }
  return quality(root, { PATH: bin, HOME: root });
}

async function expectMissing(result: Awaited<ReturnType<typeof quality>>) {
  const version = /^lizard==(\S+)$/m.exec(await readFile(path.join(REPO, REQUIREMENTS), "utf8"))![1]!;
  const entries = result.report?.checks.filter((entry) => entry.id === "complexity") ?? [];
  expect(result.code).not.toBe(0);
  expect(entries).toHaveLength(1);
  expect(entries[0]!.status).toBe("fail");
  expect(entries[0]!.summary).toContain(version);
  expect(entries[0]!.summary).toContain("pip install");
  expect(entries[0]!.summary).toContain(REQUIREMENTS);
  expect(result.stdout).not.toContain("PASS complexity");
  return { version, summary: entries[0]!.summary };
}

test("AC-8.1 and AC-7.2 a missing lizard fails the check and names the pinned version and the install command", async () => {
  const result = await withoutLizard({ "src/core/a.ts": `${A}export function fine() {\n  return 1;\n}\n` });
  const { version, summary } = await expectMissing(result);
  expect(summary).toContain(`lizard ${version}`);
  expect(result.report?.checks.some((entry) => entry.id === "architecture")).toBe(true);
});

test("AC-8.2 a missing lizard fails even when nothing is measurable", async () => {
  await expectMissing(await withoutLizard({ "docs/readme.md": "# docs\n" }));
});

test("AC-8.3 a lizard of another version counts as not available", async () => {
  const stub = "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 1.0.0; fi\nexit 0\n";
  await expectMissing(await withoutLizard({ "src/core/a.ts": `${A}${branching("tangled", 29)}` }, { lizard: stub }));
});
