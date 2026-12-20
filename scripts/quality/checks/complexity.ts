// The `complexity` check: a function the change adds or touches may not exceed the limits on
// cyclomatic complexity, lines of code (lizard NLOC) and parameters, unless it was already over that
// limit on the base branch and the change does not make that value worse. Measured with the lizard
// version pinned in quality/requirements.txt; a missing or different lizard fails the check.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import type { QualityCheck, QualityContext, ReportCheck, Violation } from "../contract";

export const REQUIREMENTS_FILE = "quality/requirements.txt";
const REQUIREMENTS_PATH = path.resolve(import.meta.dir, "../../..", REQUIREMENTS_FILE);
const TYPESCRIPT = /\.(?:ts|tsx|mts|cts)$/;
const TITLE = "Function complexity";

interface Measured { name: string; start: number; end: number; ccn: number; lines: number; parameters: number }

const METRICS: { label: string; limit: (context: QualityContext) => number; value: (measured: Measured) => number }[] = [
  { label: "cyclomatic complexity", limit: (context) => context.limits.cyclomaticComplexity, value: (measured) => measured.ccn },
  { label: "lines of code", limit: (context) => context.limits.functionLines, value: (measured) => measured.lines },
  { label: "parameter count", limit: (context) => context.limits.parameters, value: (measured) => measured.parameters },
];

function fail(summary: string): ReportCheck {
  return { id: "complexity", title: TITLE, status: "fail", summary, violations: [] };
}

function git(root: string, args: string[]): string | undefined {
  const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return result.exitCode === 0 ? result.stdout.toString() : undefined;
}

function csvFields(line: string): string[] {
  const fields: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { fields.push(field); field = ""; }
    else field += char;
  }
  fields.push(field);
  return fields;
}

/** lizard's per-function measurements for the files under `directory`, keyed by path relative to it. */
function measure(directory: string, sources: string[]): Map<string, Measured[]> | string {
  const result = Bun.spawnSync(["lizard", "--csv", "-l", "typescript", ...sources], { cwd: directory, stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) return `lizard failed: ${result.stderr.toString().trim() || `exit code ${result.exitCode}`}`;
  const byFile = new Map<string, Measured[]>();
  for (const line of result.stdout.toString().split("\n")) {
    if (line.trim() === "") continue;
    const [nloc, ccn, , parameters, , , file, name, , start, end] = csvFields(line);
    if (file === undefined || name === undefined) continue;
    const key = file.replace(/^\.\//, "");
    const list = byFile.get(key) ?? [];
    list.push({ name, start: Number(start), end: Number(end), ccn: Number(ccn), lines: Number(nloc), parameters: Number(parameters) });
    byFile.set(key, list);
  }
  return byFile;
}

async function installProblem(): Promise<string | undefined> {
  const required = /^lizard==(\S+)$/m.exec(await readFile(REQUIREMENTS_PATH, "utf8"))?.[1];
  if (required === undefined) return `${REQUIREMENTS_FILE} does not pin lizard (expected a line lizard==<version>).`;
  const install = `Install it with: pip install -r ${REQUIREMENTS_FILE}`;
  let found: string;
  try {
    const result = Bun.spawnSync(["lizard", "--version"], { stdout: "pipe", stderr: "pipe" });
    found = result.exitCode === 0 ? result.stdout.toString().trim() : "";
  } catch {
    return `lizard ${required} is required but is not installed. ${install}`;
  }
  return found === required ? undefined : `lizard ${required} is required but ${found === "" ? "lizard did not report a version" : `version ${found} is installed`}. ${install}`;
}

const check: QualityCheck = async (context) => {
  const problem = await installProblem();
  if (problem !== undefined) return fail(problem);

  const files = [...new Set(context.changedLines.map((line) => line.file))].filter((file) => TYPESCRIPT.test(file));
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-complexity-"));
  try {
    const present: string[] = [];
    const onBase = new Set<string>();
    for (const file of files) {
      const current = git(context.root, ["show", `HEAD:${file}`]);
      if (current === undefined) continue;
      present.push(file);
      await mkdir(path.dirname(path.join(directory, "current", file)), { recursive: true });
      await writeFile(path.join(directory, "current", file), current);
      const base = git(context.root, ["show", `${context.base}:${file}`]);
      if (base === undefined) continue;
      onBase.add(file);
      await mkdir(path.dirname(path.join(directory, "base", file)), { recursive: true });
      await writeFile(path.join(directory, "base", file), base);
    }
    if (present.length === 0) {
      return { id: "complexity", title: TITLE, status: "pass", summary: "No changed TypeScript function to measure.", violations: [] };
    }
    const measured = measure(directory, ["current", ...(onBase.size > 0 ? ["base"] : [])]);
    if (typeof measured === "string") return fail(measured);

    const violations: Violation[] = [];
    for (const file of present) {
      // lizard names anonymous callbacks "(anonymous)" and methods without their class, so a name can repeat.
      // Functions are paired by name and by occurrence order within it, and only when the file has as many
      // of that name on both sides; otherwise the pairing is a guess and the function gets no base value.
      const byName = (list: Measured[]): Map<string, Measured[]> => {
        const groups = new Map<string, Measured[]>();
        for (const item of list) groups.set(item.name, [...(groups.get(item.name) ?? []), item]);
        return groups;
      };
      const currentFunctions = measured.get(`current/${file}`) ?? [];
      const currentByName = byName(currentFunctions);
      const baseByName = byName(measured.get(`base/${file}`) ?? []);
      const baseOf = (fn: Measured): Measured | undefined => {
        const now = currentByName.get(fn.name) ?? [];
        const before = baseByName.get(fn.name) ?? [];
        return now.length === before.length ? before[now.indexOf(fn)] : undefined;
      };
      const changed = context.changedLines.filter((line) => line.file === file).map((line) => line.line);
      for (const fn of currentFunctions) {
        if (!changed.some((line) => line >= fn.start && line <= fn.end)) continue;
        const base = baseOf(fn);
        for (const metric of METRICS) {
          const value = metric.value(fn);
          const limit = metric.limit(context);
          const before = base === undefined ? undefined : metric.value(base);
          if (value <= limit || (before !== undefined && value <= before)) continue;
          const suffix = before === undefined ? "" : ` (${before} on the base branch)`;
          violations.push({ file, line: fn.start, message: `${fn.name}(): ${metric.label} ${value}, limit ${limit}${suffix}` });
        }
      }
    }
    return {
      id: "complexity",
      title: TITLE,
      status: violations.length === 0 ? "pass" : "fail",
      summary: violations.length === 0
        ? "No changed function exceeds or worsens a complexity limit."
        : `${violations.length} complexity limit violation${violations.length === 1 ? "" : "s"} in changed functions.`,
      violations,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

export default check;
