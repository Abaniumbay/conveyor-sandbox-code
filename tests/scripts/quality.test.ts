import { afterEach, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";

import { changedLines, loadLimits, reportSchema } from "../../scripts/quality/contract";

const REPO = path.resolve(import.meta.dir, "../..");
const SCRIPT = path.join(REPO, "scripts/quality.ts");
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

async function tempDirectory(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-quality-"));
  directories.push(root);
  return root;
}

async function limitsText(): Promise<string> {
  return readFile(path.join(REPO, "quality/limits.json"), "utf8");
}

const COVERED_LCOV = ["src/core/a.ts", "src/core/scheduler.ts", "src/plugins/github/adapter.ts", "src/core/db-user.ts", "src/plugins/a/x.ts", "src/plugins/b/y.ts", "src/core/quoted\tfile.ts"]
  .map((file) => `SF:${file}\nDA:1,1\nDA:2,1\nend_of_record\n`).join("");

async function fixture(files: Record<string, string> = {}, allowlist: string[] = [], limits?: string): Promise<string> {
  const root = await tempDirectory();
  await git(root, "init", "--initial-branch=main", "--quiet");
  await writeFiles(root, {
    "src/core/a.ts": "import { b } from \"./b\";\nexport const a = b;\n",
    "src/core/b.ts": "export const b = 1;\n",
    "scripts/architecture-allowlist.json": JSON.stringify(allowlist),
    "lcov.info": COVERED_LCOV,
    ...(limits === undefined ? { "quality/limits.json": await limitsText() } : limits === "" ? {} : { "quality/limits.json": limits }),
  });
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "--message", "base");
  await git(root, "checkout", "--quiet", "-b", "feature");
  await writeFiles(root, { "src/core/a.ts": "import { b } from \"./b\";\nexport const a = b + 1;\n", ...files });
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "--message", "change");
  return root;
}

const strictReport = z.object({
  version: z.literal(1),
  checks: z.array(z.object({
    id: z.string(),
    title: z.string(),
    status: z.enum(["pass", "fail"]),
    summary: z.string(),
    violations: z.array(z.object({ file: z.string(), line: z.number().int().positive().optional(), message: z.string() }).strict()),
  }).strict()),
}).strict();

async function quality(root: string, ...args: string[]) {
  const result = await run(root, ["bun", SCRIPT, "--base", "main", "--lcov", "lcov.info", ...args]);
  const report = await readFile(path.join(root, "quality-report.json"), "utf8").then((text) => strictReport.parse(JSON.parse(text)), () => null);
  return { ...result, report };
}

const SCHEDULER = {
  "src/core/scheduler.ts": "import \"../plugins/github/adapter\";\n",
  "src/plugins/github/adapter.ts": "export const adapter = 1;\n",
};
const SCHEDULER_KEY = "implementation-import src/core/scheduler.ts -> src/plugins/github/adapter.ts";
const TWO = {
  "src/core/db-user.ts": "import { Database } from \"bun:sqlite\";\nexport const d = Database;\n",
  "src/plugins/a/x.ts": "import \"../b/y\";\n",
  "src/plugins/b/y.ts": "export const y = 1;\n",
};
const SQLITE_KEY = "sqlite-access src/core/db-user.ts -> bun:sqlite";

test("AC-1.1 the limits file holds the required starting values", async () => {
  const raw = JSON.parse(await limitsText());
  expect(typeof raw.version).toBe("number");
  expect(await loadLimits(REPO)).toEqual({ version: raw.version, cyclomaticComplexity: 15, functionLines: 80, parameters: 6, changedLineCoverage: 80 });
});

test("AC-1.2 malformed, extended or missing limits fail the command", async () => {
  const valid = JSON.parse(await limitsText());
  for (const limits of [JSON.stringify({ ...valid, parameters: "six" }), JSON.stringify({ ...valid, extra: 1 }), ""]) {
    const result = await quality(await fixture({}, [], limits));
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("quality/limits.json");
    expect(result.stdout).not.toContain("PASS");
  }
});

test("AC-2.1 writes a strictly valid report at the repository root", async () => {
  const result = await quality(await fixture());
  expect(result.report?.version).toBe(1);
  const architecture = result.report?.checks.filter((check) => check.id === "architecture") ?? [];
  expect(architecture).toHaveLength(1);
  expect(architecture[0]?.title).toMatch(/\S/);
  expect(architecture[0]?.summary).toMatch(/\S/);
});

test("AC-2.2 the report schema is strict at every level", () => {
  const violation = { file: "src/x.ts", line: 3, message: "m" };
  const check = { id: "c", title: "t", status: "pass", summary: "s", violations: [violation] };
  const report = { version: 1, checks: [check] };
  expect(reportSchema.safeParse(report).success).toBe(true);
  expect(reportSchema.safeParse({ version: 1, checks: [{ ...check, violations: [{ file: "src/x.ts", message: "m" }] }] }).success).toBe(true);
  const { summary: _summary, ...noSummary } = check;
  const { message: _message, ...noMessage } = violation;
  const variants: unknown[] = [
    { ...report, version: 2 },
    { ...report, extra: 1 },
    { version: 1, checks: [{ ...check, extra: 1 }] },
    { version: 1, checks: [{ ...check, violations: [{ ...violation, extra: 1 }] }] },
    { version: 1, checks: [{ ...check, status: "warn" }] },
    { version: 1, checks: [noSummary] },
    { version: 1, checks: [{ ...check, violations: [noMessage] }] },
    { version: 1, checks: [{ ...check, violations: [{ ...violation, file: "/abs/path.ts" }] }] },
    { version: 1, checks: [{ ...check, violations: [{ ...violation, file: "../x.ts" }] }] },
    { version: 1, checks: [{ ...check, violations: [{ ...violation, line: 1.5 }] }] },
  ];
  for (const variant of variants) expect(reportSchema.safeParse(variant).success).toBe(false);
});

test("AC-2.3 defaults to origin/main and coverage/lcov.info and accepts a baseline", async () => {
  const parent = await tempDirectory();
  const origin = path.join(parent, "origin.git");
  const clone = path.join(parent, "clone");
  await git(parent, "init", "--bare", "--initial-branch=main", "--quiet", origin);
  const seed = path.join(parent, "seed");
  await git(parent, "init", "--initial-branch=main", "--quiet", seed);
  await writeFiles(seed, { "src/core/a.ts": "export const a = 1;\n", "scripts/architecture-allowlist.json": "[]", "quality/limits.json": await limitsText() });
  await git(seed, "add", ".");
  await git(seed, "commit", "--quiet", "--message", "base");
  await git(seed, "push", "--quiet", origin, "main");
  await git(parent, "clone", "--quiet", origin, clone);
  await git(clone, "checkout", "--quiet", "-b", "feature");
  await writeFiles(clone, { "src/core/a.ts": "export const a = 2;\n", "coverage/lcov.info": "SF:src/core/a.ts\nDA:1,1\nend_of_record\n" });
  await git(clone, "add", "src");
  await git(clone, "commit", "--quiet", "--message", "change");
  for (const args of [[], ["--baseline-lcov", "coverage/main/lcov.info"]]) {
    if (args.length > 0) await writeFiles(clone, { "coverage/main/lcov.info": "SF:src/core/a.ts\nDA:1,1\nend_of_record\n" });
    await rm(path.join(clone, "quality-report.json"), { force: true });
    const result = await run(clone, ["bun", SCRIPT, ...args]);
    expect(result.code).toBe(0);
    strictReport.parse(JSON.parse(await readFile(path.join(clone, "quality-report.json"), "utf8")));
  }
});

test("AC-2.4 changed lines are the three-dot added lines", async () => {
  const root = await tempDirectory();
  await git(root, "init", "--initial-branch=main", "--quiet");
  await writeFiles(root, { "src/a.ts": "one\n" });
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "--message", "base");
  await git(root, "checkout", "--quiet", "-b", "feature");
  await writeFiles(root, { "src/a.ts": "one\ntwo\nthree\n", "src/b.ts": "only\n" });
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "--message", "change");
  await git(root, "checkout", "--quiet", "main");
  await writeFiles(root, { "src/later.ts": "later\n" });
  await git(root, "add", ".");
  await git(root, "commit", "--quiet", "--message", "later");
  await git(root, "checkout", "--quiet", "feature");
  expect(changedLines(root, "main")).toEqual([
    { file: "src/a.ts", line: 2, text: "two" },
    { file: "src/a.ts", line: 3, text: "three" },
    { file: "src/b.ts", line: 1, text: "only" },
  ]);
});

test("AC-2.5 the command is a package script and the report is git-ignored", async () => {
  const manifest = JSON.parse(await readFile(path.join(REPO, "package.json"), "utf8"));
  expect(manifest.scripts.quality).toContain("scripts/quality");
  expect((await run(REPO, ["git", "check-ignore", "quality-report.json"])).code).toBe(0);
});

test("changed lines preserve text starting with plus signs and Git-quoted filenames", async () => {
  const file = "src/core/quoted\tfile.ts";
  const root = await fixture({ [file]: "++counter\n+++counter\n" });
  expect(changedLines(root, "main").filter((line) => line.file !== "src/core/a.ts")).toEqual([
    { file, line: 1, text: "++counter" },
    { file, line: 2, text: "+++counter" },
  ]);
});

test("AC-3.1 architecture passes with no violations", async () => {
  const result = await quality(await fixture());
  expect(result.report?.checks.find((check) => check.id === "architecture")).toMatchObject({ status: "pass", violations: [] });
});

test("AC-3.2 an allowlisted violation passes", async () => {
  const result = await quality(await fixture(SCHEDULER, [SCHEDULER_KEY]));
  expect(result.code).toBe(0);
  expect(result.report?.checks.find((check) => check.id === "architecture")).toMatchObject({ status: "pass", violations: [] });
});

test("AC-4.1 an unallowlisted violation names the importer, target and rule", async () => {
  const result = await quality(await fixture(SCHEDULER));
  const architecture = result.report?.checks.find((check) => check.id === "architecture");
  expect(architecture?.status).toBe("fail");
  expect(architecture?.summary).toContain("violation");
  expect(architecture?.violations).toHaveLength(1);
  expect(architecture?.violations[0]?.file).toBe("src/core/scheduler.ts");
  expect(architecture?.violations[0]?.message).toContain("src/plugins/github/adapter.ts");
  expect(architecture?.violations[0]?.message).toContain("implementation-import");
});

test("AC-4.2 every rule kind is reported", async () => {
  const result = await quality(await fixture(TWO));
  const violations = result.report?.checks.find((check) => check.id === "architecture")?.violations ?? [];
  expect(violations).toHaveLength(2);
  const sqlite = violations.find((violation) => violation.file === "src/core/db-user.ts");
  expect(sqlite?.message).toContain("bun:sqlite");
  expect(sqlite?.message).toContain("sqlite-access");
  const plugin = violations.find((violation) => violation.file === "src/plugins/a/x.ts");
  expect(plugin?.message).toContain("src/plugins/b/y.ts");
  expect(plugin?.message).toContain("plugin-import");
});

test("AC-4.3 a partial allowlist reports only the rest", async () => {
  const result = await quality(await fixture(TWO, [SQLITE_KEY]));
  const architecture = result.report?.checks.find((check) => check.id === "architecture");
  expect(architecture?.status).toBe("fail");
  expect(architecture?.violations).toHaveLength(1);
  expect(architecture?.violations[0]?.message).toContain("plugin-import");
});

test("AC-5.1 writes the failed report before exiting non-zero", async () => {
  const result = await quality(await fixture(SCHEDULER));
  expect(result.code).not.toBe(0);
  expect(result.report?.checks.some((check) => check.status === "fail")).toBe(true);
});

test("AC-6.1 exits zero when all checks pass", async () => {
  const result = await quality(await fixture());
  expect(result.code).toBe(0);
  expect(result.report?.checks.every((check) => check.status === "pass")).toBe(true);
});
