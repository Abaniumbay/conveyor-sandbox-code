import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import check from "../../scripts/quality/checks/suppressions";
import { changedLines, checkSchema, loadLimits, type ChangedLine } from "../../scripts/quality/contract";

const REPO = path.resolve(import.meta.dir, "../..");
const SCRIPT = path.join(REPO, "scripts/quality.ts");
const directories: string[] = [];

// Markers are assembled at run time so that no committed line carries one.
const LINT = { eslint: ["es", "lint-disable"].join(""), noqa: ["#", " noqa"].join(""), pragma: ["#pragma", " warning", " disable"].join(""), dart: ["//", " ignore:"].join("") };
const TYPE = { ignore: ["@ts-", "ignore"].join(""), expect: ["@ts-", "expect-error"].join(""), python: ["#", " type:", " ignore"].join("") };
const COVER = { python: ["#", " pragma:", " no", " cover"].join(""), istanbul: ["istanbul", " ignore"].join(""), c8: ["c8", " ignore"].join("") };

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

async function commit(root: string, files: Record<string, string>, remove: string[] = []): Promise<void> {
  await writeFiles(root, files);
  await Promise.all(remove.map((file) => rm(path.join(root, file))));
  await git(root, "add", "-A");
  await git(root, "commit", "--quiet", "--message", "commit");
}

/** A temporary repository: `base` committed on main, then `change` (and `remove`) committed on a feature branch. */
async function scenario(base: Record<string, string>, change: Record<string, string>, remove: string[] = []): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-suppressions-"));
  directories.push(root);
  await git(root, "init", "--initial-branch=main", "--quiet");
  await commit(root, { "quality/limits.json": await readFile(path.join(REPO, "quality/limits.json"), "utf8"), "lcov.info": "", ...base });
  await git(root, "checkout", "--quiet", "-b", "feature");
  await commit(root, change, remove);
  return root;
}

async function evaluate(root: string, lines?: ChangedLine[]) {
  const entry = await check({
    root,
    base: "main",
    limits: await loadLimits(root),
    lcov: "lcov.info",
    baselineLcov: undefined,
    changedLines: lines ?? changedLines(root, "main"),
  });
  expect(checkSchema.parse(entry)).toEqual(entry);
  expect(entry.id).toBe("suppressions");
  return entry;
}

const where = (entry: Awaited<ReturnType<typeof evaluate>>) => entry.violations.map(({ file, line }) => ({ file, line }));

async function readText(file: string): Promise<string> {
  return readFile(path.join(REPO, file), "utf8");
}

function replaceOnce(text: string, search: string, replacement: string): string {
  expect(text.split(search).length - 1).toBe(1);
  return text.replace(search, replacement);
}

const bunfig = "[test]\n# Raises Bun's 5-second per-test default to a hang guard (see the preload).\npreload = [\"./tests/support/test-timeout.ts\"]\n";

async function commandReport(root: string) {
  const result = await run(root, ["bun", SCRIPT, "--base", "main", "--lcov", "lcov.info"]);
  const report = JSON.parse(await readFile(path.join(root, "quality-report.json"), "utf8")) as { checks: { id: string; status: string; violations: { file: string; line?: number }[] }[] };
  return { ...result, report };
}

test("AC-1.1 fails each added lint marker at its file and line", async () => {
  const root = await scenario(
    { "src/a.ts": "export const a = 1;\n", "tools/a.py": "a = 1\n", "lib/a.cs": "class A {}\n", "lib/a.dart": "void a() {}\n" },
    {
      "src/a.ts": `export const a = 1;\n// ${LINT.eslint} no-console\n`,
      "tools/a.py": `a = 1\nb = 2  ${LINT.noqa}\n`,
      "lib/a.cs": `class A {}\n${LINT.pragma} CS0168\n`,
      "lib/a.dart": `void a() {}\n${LINT.dart} unused\n`,
    },
  );
  const entry = await evaluate(root);
  expect(entry.status).toBe("fail");
  expect(entry.summary.length).toBeGreaterThan(0);
  expect(entry.violations).toHaveLength(4);
  for (const [file, marker] of [["src/a.ts", LINT.eslint], ["tools/a.py", LINT.noqa], ["lib/a.cs", LINT.pragma], ["lib/a.dart", LINT.dart]] as const) {
    const found = entry.violations.find((violation) => violation.file === file);
    expect(found?.line).toBe(2);
    expect(found?.message).toContain(marker);
  }
}, 60_000);

test("AC-1.2 reports new-file line numbers and every offending line", async () => {
  const five = "1\n2\n3\n4\n5\n";
  const root = await scenario(
    { "src/a.ts": five },
    { "src/a.ts": `x\ny\n1\n// ${LINT.eslint}\n2\n3\n4\n5\n`, "src/b.ts": `// ${LINT.eslint}\n` },
  );
  const entry = await evaluate(root);
  expect(entry.status).toBe("fail");
  expect(where(entry)).toEqual([{ file: "src/a.ts", line: 4 }, { file: "src/b.ts", line: 1 }]);
  expect(entry.violations.every((violation) => violation.message.includes(LINT.eslint))).toBe(true);
}, 60_000);

test("AC-1.3 the quality command reports the failure and keeps the architecture entry", async () => {
  const root = await scenario(
    { "src/core/a.ts": "export const a = 1;\n", "scripts/architecture-allowlist.json": "[]" },
    { "src/core/a.ts": `export const a = 1;\n// ${LINT.eslint}\n` },
  );
  const result = await commandReport(root);
  expect(result.code).not.toBe(0);
  const entries = result.report.checks.filter((entry) => entry.id === "suppressions");
  expect(entries).toHaveLength(1);
  expect(entries[0]?.status).toBe("fail");
  expect(entries[0]?.violations).toMatchObject([{ file: "src/core/a.ts", line: 2 }]);
  expect(result.report.checks.some((entry) => entry.id === "architecture")).toBe(true);
}, 60_000);

test("AC-2.1 fails each added type marker", async () => {
  const root = await scenario(
    { "src/a.ts": "1\n2\n3\n", "tools/a.py": "a = 1\n" },
    { "src/a.ts": `1\n// ${TYPE.ignore}\n2\n// ${TYPE.expect}\n3\n`, "tools/a.py": `a = 1\nb = 2  ${TYPE.python}\n` },
  );
  const entry = await evaluate(root);
  expect(entry.status).toBe("fail");
  expect(where(entry)).toEqual([{ file: "src/a.ts", line: 2 }, { file: "src/a.ts", line: 4 }, { file: "tools/a.py", line: 2 }]);
  expect(entry.violations.map((violation) => violation.message)).toEqual([
    expect.stringContaining(TYPE.ignore),
    expect.stringContaining(TYPE.expect),
    expect.stringContaining(TYPE.python),
  ]);
}, 60_000);

test("AC-3.1 fails each added coverage marker", async () => {
  const root = await scenario(
    { "src/a.ts": "1\n", "tools/a.py": "a = 1\n" },
    { "src/a.ts": `1\n/* ${COVER.istanbul} next */\n// ${COVER.c8} next\n`, "tools/a.py": `a = 1\nif a:  ${COVER.python}\n  pass\n` },
  );
  const entry = await evaluate(root);
  expect(entry.status).toBe("fail");
  expect(where(entry)).toEqual([{ file: "src/a.ts", line: 2 }, { file: "src/a.ts", line: 3 }, { file: "tools/a.py", line: 2 }]);
  expect(entry.violations.map((violation) => violation.message)).toEqual([
    expect.stringContaining(COVER.istanbul),
    expect.stringContaining(COVER.c8),
    expect.stringContaining(COVER.python),
  ]);
}, 60_000);

const untouched = `// ${LINT.eslint}\n// ${TYPE.ignore}\n// ${COVER.c8}\n`;

test("AC-4.1 markers on untouched lines pass", async () => {
  const root = await scenario({ "src/a.ts": untouched, "docs/a.md": "a\n" }, { "src/a.ts": `${untouched}plain\n`, "docs/a.md": "b\n" });
  const entry = await evaluate(root);
  expect(entry.status).toBe("pass");
  expect(entry.violations).toEqual([]);
  expect(entry.summary.length).toBeGreaterThan(0);
}, 60_000);

test("AC-4.2 reports only added markers, including a touched line that keeps its marker", async () => {
  const root = await scenario(
    { "src/a.ts": `// ${LINT.eslint}\nplain\n// ${LINT.eslint} old\n` },
    { "src/a.ts": `// ${LINT.eslint}\nplain\n// ${LINT.eslint} new\nx\nx\n// ${TYPE.ignore}\n` },
  );
  const entry = await evaluate(root);
  expect(entry.status).toBe("fail");
  expect(entry.violations.map((violation) => violation.line)).toEqual([3, 6]);
}, 60_000);

test("AC-4.3 removing a marker line is not a violation", async () => {
  const root = await scenario({ "src/a.ts": `a\n// ${LINT.eslint}\nb\n` }, { "src/a.ts": "a\nb\n" });
  const entry = await evaluate(root);
  expect(entry.status).toBe("pass");
  expect(entry.violations).toEqual([]);
}, 60_000);

test("AC-5.1 an added coverage ignore key fails at its line", async () => {
  const root = await scenario({ "bunfig.toml": bunfig }, { "bunfig.toml": `${bunfig}coveragePathIgnorePatterns = ["src/db/**"]\n` });
  const entry = await evaluate(root);
  expect(entry.status).toBe("fail");
  expect(entry.violations).toHaveLength(1);
  expect(entry.violations[0]).toMatchObject({ file: "bunfig.toml", line: 4 });
  expect(entry.violations[0]?.message).toContain("coveragePathIgnorePatterns");
}, 60_000);

test("AC-5.2 coverageSkipTestFiles is a coverage ignore setting", async () => {
  const root = await scenario({ "bunfig.toml": bunfig }, { "bunfig.toml": `${bunfig}coverageSkipTestFiles = true\n` });
  const entry = await evaluate(root);
  expect(entry.status).toBe("fail");
  expect(entry.violations[0]).toMatchObject({ file: "bunfig.toml", line: 4 });
  expect(entry.violations[0]?.message).toContain("coverageSkipTestFiles");
}, 60_000);

test("AC-5.3 a pattern appended to an array and a new bunfig both fail", async () => {
  const appended = await evaluate(await scenario(
    { "bunfig.toml": '[test]\ncoveragePathIgnorePatterns = ["a/**"]\n' },
    { "bunfig.toml": '[test]\ncoveragePathIgnorePatterns = ["a/**", "b/**"]\n' },
  ));
  expect(appended.status).toBe("fail");
  expect(appended.violations[0]).toMatchObject({ file: "bunfig.toml", line: 2 });
  const multiline = await evaluate(await scenario(
    { "bunfig.toml": '[test]\ncoveragePathIgnorePatterns = [\n  "a/**",\n]\n' },
    { "bunfig.toml": '[test]\ncoveragePathIgnorePatterns = [\n  "a/**",\n  "b/**",\n]\n' },
  ));
  expect(where(multiline)).toEqual([{ file: "bunfig.toml", line: 4 }]);
  const created = await evaluate(await scenario({ "src/a.ts": "a\n" }, { "bunfig.toml": '[test]\ncoveragePathIgnorePatterns = ["a/**"]\n' }));
  expect(created.status).toBe("fail");
  expect(created.violations[0]).toMatchObject({ file: "bunfig.toml", line: 2 });
}, 60_000);

test("AC-5.3 an inline test table with an ignore setting fails at its line", async () => {
  const inline = await evaluate(await scenario(
    { "bunfig.toml": 'logLevel = "warn"\n' },
    { "bunfig.toml": 'logLevel = "warn"\ntest = { coveragePathIgnorePatterns = ["src/db/**"] }\n' },
  ));
  expect(inline.status).toBe("fail");
  expect(inline.violations[0]).toMatchObject({ file: "bunfig.toml", line: 2 });
  expect(inline.violations[0]?.message).toContain("coveragePathIgnorePatterns");
}, 60_000);

test("AC-5.4 unrelated bunfig edits, removed patterns and untouched ignores pass", async () => {
  const edited = await evaluate(await scenario({ "bunfig.toml": bunfig }, { "bunfig.toml": bunfig.replace("test-timeout", "other-timeout") }));
  const removed = await evaluate(await scenario(
    { "bunfig.toml": '[test]\ncoveragePathIgnorePatterns = ["a/**", "b/**"]\n' },
    { "bunfig.toml": '[test]\ncoveragePathIgnorePatterns = ["a/**"]\n' },
  ));
  const base = '[test]\ncoveragePathIgnorePatterns = ["a/**"]\npreload = ["x"]\n';
  const untouchedIgnore = await evaluate(await scenario({ "bunfig.toml": base }, { "bunfig.toml": base.replace('"x"', '"y"') }));
  for (const entry of [edited, removed, untouchedIgnore]) {
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  }
}, 60_000);

async function coverageScenario(edit: (text: string) => string) {
  const text = await readText("scripts/check-changed-coverage.ts");
  return evaluate(await scenario({ "scripts/check-changed-coverage.ts": text }, { "scripts/check-changed-coverage.ts": edit(text) }));
}

const extensionLine = '  if (!SOURCE_EXTENSIONS.has(path.extname(normalized))) return false;\n';
const testDirectoryLine = '  if (normalized.startsWith("test/") || normalized.startsWith("tests/") || normalized.includes("/__tests__/")) return false;\n';

test("AC-6.1 a production filter that excludes a previously counted file fails", async () => {
  const entry = await coverageScenario((text) => replaceOnce(text, extensionLine, `${extensionLine}  if (normalized.startsWith("src/db/")) return false;\n`));
  expect(entry.status).toBe("fail");
  expect(entry.violations).toHaveLength(1);
  expect(entry.violations[0]?.file).toBe("scripts/check-changed-coverage.ts");
  expect(entry.violations[0]?.message).toContain("excludes files it counted before");
}, 60_000);

test("AC-6.2 narrowing through SOURCE_EXTENSIONS is detected by behaviour", async () => {
  const entry = await coverageScenario((text) => replaceOnce(text, '".ts", ".tsx"]', '".ts"]'));
  expect(entry.status).toBe("fail");
  expect(entry.violations[0]?.file).toBe("scripts/check-changed-coverage.ts");
}, 60_000);

test("AC-6.3 widening, equivalent refactors and unrelated edits pass", async () => {
  const widened = await coverageScenario((text) => replaceOnce(text, ' || normalized.startsWith("scripts/")', ""));
  const swapped = await coverageScenario((text) => replaceOnce(text, extensionLine + testDirectoryLine, testDirectoryLine + extensionLine));
  const unrelated = await coverageScenario((text) => replaceOnce(text, "const THRESHOLD = 80;", "const THRESHOLD = 75; // lowered"));
  for (const entry of [widened, swapped, unrelated]) {
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  }
}, 60_000);

test("AC-6.4 a missing coverage script on either side does not crash the check", async () => {
  const neither = await evaluate(await scenario({ "src/a.ts": "a\n" }, { "src/a.ts": "b\n" }));
  const added = await evaluate(await scenario({ "src/a.ts": "a\n" }, { "scripts/check-changed-coverage.ts": await readText("scripts/check-changed-coverage.ts") }));
  expect(neither.status).toBe("pass");
  expect(added.status).toBe("pass");
}, 60_000);

const typed = (...names: string[]) => Object.fromEntries(names.map((name) => [name, "export const x = 1;\n"]));
const sources = typed("src/a.ts", "src/core/a.ts", "src/other/a.ts", "tests/a.ts", "scripts/a.ts", "docs/a.ts", "a/x.ts", "b/x.ts", "tests/legacy/a.ts");

async function tsconfigScenario(base: string, head: string, files: Record<string, string> = sources) {
  return evaluate(await scenario({ ...files, "tsconfig.json": base }, { "tsconfig.json": head }));
}

test("AC-7.1 a narrowed include fails and names tsconfig.json", async () => {
  const text = await readText("tsconfig.json");
  for (const head of [replaceOnce(text, '"tests/**/*.ts", ', ""), replaceOnce(text, '"src/**/*.ts"', '"src/core/**/*.ts"')]) {
    const entry = await tsconfigScenario(text, head);
    expect(entry.status).toBe("fail");
    expect(entry.violations[0]?.file).toBe("tsconfig.json");
    expect(entry.violations[0]?.line).toBe(head.split("\n").findIndex((line) => line.includes('"include"')) + 1);
    expect(entry.violations[0]?.message).toContain("covers fewer files");
  }
}, 60_000);

test("AC-7.2 an added exclude fails at the added line", async () => {
  const text = await readText("tsconfig.json");
  const added = await tsconfigScenario(text, text.replace(/\n}\s*$/, ',\n  "exclude": ["tests/legacy/**"]\n}\n'));
  expect(added.status).toBe("fail");
  expect(added.violations[0]).toMatchObject({ file: "tsconfig.json", line: text.trimEnd().split("\n").length });
  const extended = await tsconfigScenario('{ "include": ["a", "b"], "exclude": [\n  "a/**"\n] }', '{ "include": ["a", "b"], "exclude": [\n  "a/**",\n  "b/**"\n] }');
  expect(extended.status).toBe("fail");
  expect(extended.violations[0]).toMatchObject({ file: "tsconfig.json", line: 3 });
}, 60_000);

test("AC-7.3 changes that do not reduce what is type-checked pass", async () => {
  const text = await readText("tsconfig.json");
  const results = [
    await tsconfigScenario(text, replaceOnce(text, '"scripts/**/*.ts"', '"scripts/**/*.ts", "docs/**/*.ts"')),
    await tsconfigScenario('{ "include": ["a"], "exclude": ["a/**"] }', '{ "include": ["a"] }'),
    await tsconfigScenario('{ "include": ["a", "b"] }', '{ "include": ["b", "a"] }'),
    await tsconfigScenario(text, replaceOnce(text, '"target": "ES2023"', '"target": "ES2022"')),
    // Equivalent and broader rewrites select the same files.
    await tsconfigScenario('{ "include": ["src/**/*.ts"] }', '{ "include": ["src"] }'),
    await tsconfigScenario('{ "include": ["src/core/**/*.ts"] }', '{}'),
  ];
  for (const entry of results) {
    expect(entry.status).toBe("pass");
    expect(entry.violations).toEqual([]);
  }
}, 60_000);

test("AC-7.4 comments and trailing commas are read; an absent tsconfig passes", async () => {
  const base = '{\n  // comment\n  "include": ["a/**/*.ts", "b/**/*.ts",], /* more */\n}\n';
  const head = '{\n  // comment\n  "include": ["a/**/*.ts",],\n}\n';
  const narrowed = await tsconfigScenario(base, head);
  expect(narrowed.status).toBe("fail");
  expect(narrowed.violations[0]).toMatchObject({ file: "tsconfig.json", line: 3 });
  const absent = await evaluate(await scenario({ "src/a.ts": "a\n" }, { "src/a.ts": "b\n" }));
  expect(absent.status).toBe("pass");
}, 60_000);

test("AC-7.5 the effective file selection decides, whatever replaces the include", async () => {
  const files = await tsconfigScenario('{ "include": ["src/**/*.ts", "tests/**/*.ts"] }', '{ "files": ["src/a.ts"] }');
  const implicit = await tsconfigScenario("{}", '{ "include": ["src/core/**/*.ts"] }');
  for (const entry of [files, implicit]) {
    expect(entry.status).toBe("fail");
    expect(entry.violations[0]).toMatchObject({ file: "tsconfig.json" });
  }
}, 60_000);

test("AC-5.5 bunfig settings are read from the [test] table, with quoted keys and trailing comments", async () => {
  const quoted = await evaluate(await scenario({ "bunfig.toml": bunfig }, { "bunfig.toml": `${bunfig}"coveragePathIgnorePatterns" = ["src/db/**"]\n` }));
  expect(quoted.violations[0]).toMatchObject({ file: "bunfig.toml", line: 4 });
  const elsewhere = await evaluate(await scenario({ "bunfig.toml": `${bunfig}[install]\n` }, { "bunfig.toml": `${bunfig}[install]\ncoveragePathIgnorePatterns = ["x"]\n` }));
  expect(elsewhere.violations).toEqual([]);
  const commented = '[test]\ncoverageSkipTestFiles = false\ncoveragePathIgnorePatterns = ["a/**"]\n';
  const edited = await evaluate(await scenario({ "bunfig.toml": commented }, { "bunfig.toml": '[test]\ncoverageSkipTestFiles = false # keep "tests/**" in coverage\ncoveragePathIgnorePatterns = ["a/**"] # "b/**" is not added\n' }));
  expect(edited.status).toBe("pass");
  expect(edited.violations).toEqual([]);
}, 60_000);

const filterPath = "scripts/check-changed-coverage.ts";

test("AC-6.5 a filter that moves its dependency to a sibling helper is evaluated in its own revision", async () => {
  const text = await readText(filterPath);
  const declaration = text.match(/const SOURCE_EXTENSIONS = [^\n]*\n/)?.[0] ?? "";
  expect(declaration).not.toBe("");
  const helper = `export ${declaration}`;
  const moved = text.replace(declaration, 'import { SOURCE_EXTENSIONS } from "./extensions.ts";\n');
  const kept = await evaluate(await scenario({ [filterPath]: text, "src/a.ts": "a\n" }, { [filterPath]: moved, "scripts/extensions.ts": helper }));
  expect(kept.status).toBe("pass");
  const helperBase = await evaluate(await scenario({ [filterPath]: moved, "scripts/extensions.ts": helper }, { [filterPath]: text }));
  expect(helperBase.status).toBe("pass");
  const broken = await evaluate(await scenario({ [filterPath]: text }, { [filterPath]: moved }));
  expect(broken.status).toBe("fail");
  expect(broken.violations[0]?.message).toContain("cannot be evaluated");
}, 60_000);

test("AC-6.6 a tracked path that git would quote is probed under its real name", async () => {
  const text = await readText(filterPath);
  const witness = "src/élément.ts";
  const entry = await evaluate(await scenario(
    { [filterPath]: text, [witness]: "a\n" },
    { [filterPath]: replaceOnce(text, extensionLine, `${extensionLine}  if (normalized === "${witness}") return false;\n`) },
  ));
  expect(entry.status).toBe("fail");
  expect(entry.violations[0]?.message).toContain(witness);
}, 60_000);

test("AC-8.1 a clean change passes, also through the command", async () => {
  const text = await readText("tsconfig.json");
  const root = await scenario(
    { "src/core/a.ts": "export const a = 1;\n", "docs/a.md": "a\n", "bunfig.toml": bunfig, "tsconfig.json": text, "scripts/architecture-allowlist.json": "[]" },
    {
      "src/core/a.ts": "export const a = 1;\n// we ignore nothing\nconst disabled = true;\nexport const d = disabled;\n",
      "docs/a.md": "disabled = true\n",
      "bunfig.toml": bunfig.replace("test-timeout", "other"),
      "tsconfig.json": replaceOnce(text, '"target": "ES2023"', '"target": "ES2022"'),
    },
  );
  const entry = await evaluate(root);
  expect(entry.status).toBe("pass");
  expect(entry.violations).toEqual([]);
  expect(entry.summary.length).toBeGreaterThan(0);
  await writeFile(path.join(root, "lcov.info"), "SF:src/core/a.ts\nDA:1,1\nDA:2,1\nDA:3,1\nDA:4,1\nend_of_record\n");
  const result = await commandReport(root);
  expect(result.code).toBe(0);
  expect(result.report.checks.find((item) => item.id === "suppressions")?.status).toBe("pass");
}, 60_000);

test("AC-8.2 the check module and its test file hold no literal marker", async () => {
  const root = await scenario({ "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
  const lines: ChangedLine[] = [];
  for (const file of ["scripts/quality/checks/suppressions.ts", "tests/scripts/quality-suppressions.test.ts"]) {
    (await readText(file)).split("\n").forEach((text, index) => lines.push({ file, line: index + 1, text }));
  }
  const entry = await evaluate(root, lines);
  expect(entry.violations).toEqual([]);
  expect(entry.status).toBe("pass");
}, 60_000);

test("AC-8.3 a change on the base branch after the feature branched is not attributed to the feature", async () => {
  const text = await readText("tsconfig.json");
  const root = await scenario({ "tsconfig.json": text, "bunfig.toml": bunfig, "src/a.ts": "a\n" }, { "src/a.ts": "b\n" });
  await git(root, "checkout", "--quiet", "main");
  await commit(root, { "tsconfig.json": replaceOnce(text, '"src/**/*.ts"', '"src/core/**/*.ts"'), "bunfig.toml": `${bunfig}coveragePathIgnorePatterns = ["x/**"]\n` });
  await git(root, "checkout", "--quiet", "feature");
  const entry = await evaluate(root);
  expect(entry.status).toBe("pass");
  expect(entry.violations).toEqual([]);
}, 60_000);

test("AC-8.3 compares with the merge base, not the tip of the base branch", async () => {
  const config = { "tsconfig.json": '{ "include": ["a", "b"], "exclude": ["a/**"] }', "bunfig.toml": `${bunfig}coveragePathIgnorePatterns = ["x/**"]\n` };
  const root = await scenario({ ...config, ...sources }, { "src/a.ts": "b\n" });
  await git(root, "checkout", "--quiet", "main");
  await commit(root, { "tsconfig.json": '{ "include": ["a", "b"] }', "bunfig.toml": bunfig });
  await git(root, "checkout", "--quiet", "feature");
  const entry = await evaluate(root);
  expect(entry.status).toBe("pass");
  expect(entry.violations).toEqual([]);
}, 60_000);
