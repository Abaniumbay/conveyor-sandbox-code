// The contract between the quality command (scripts/quality.ts) and its checks.
//
// Each check is one module in scripts/quality/checks/<id>.ts that default-exports a `QualityCheck`.
// The command imports every `.ts` module in that folder in sorted file-name order, so adding a check
// never edits a shared list. A check receives a `QualityContext` (the repository root, the base ref,
// the parsed limits, the current LCOV path, the optional baseline LCOV path and the lines added in
// `<base>...HEAD`) and returns exactly one `ReportCheck`. Its `id` is the module's file name.
// Report format (version 1) is `reportSchema`; it is strict at every level and `file` is always
// repository-relative. The command exits non-zero when any returned check has status `fail`.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

export const LIMITS_FILE = "quality/limits.json";

export const limitsSchema = z.object({
  version: z.literal(1),
  cyclomaticComplexity: z.number().positive(),
  functionLines: z.number().positive(),
  parameters: z.number().positive(),
  /** Minimum percentage of changed lines that tests cover. */
  changedLineCoverage: z.number().positive().max(100),
}).strict();

export type QualityLimits = z.infer<typeof limitsSchema>;

function isRepositoryRelative(file: string): boolean {
  if (file.length === 0 || file.startsWith("/") || file.startsWith("\\") || /^[A-Za-z]:/.test(file)) return false;
  return !file.split(/[\\/]/).includes("..");
}

export const violationSchema = z.object({
  file: z.string().refine(isRepositoryRelative, "file must be repository-relative"),
  line: z.number().int().positive().optional(),
  message: z.string().min(1),
}).strict();

export const checkSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: z.enum(["pass", "fail"]),
  summary: z.string().min(1),
  violations: z.array(violationSchema),
}).strict();

export const reportSchema = z.object({
  version: z.literal(1),
  checks: z.array(checkSchema),
}).strict();

export type Violation = z.infer<typeof violationSchema>;
export type ReportCheck = z.infer<typeof checkSchema>;
export type QualityReport = z.infer<typeof reportSchema>;

/** A line added in `<base>...HEAD`: a repository-relative file, its 1-based line number and its text. */
export interface ChangedLine {
  file: string;
  line: number;
  text: string;
}

export interface QualityContext {
  root: string;
  base: string;
  limits: QualityLimits;
  lcov: string;
  baselineLcov: string | undefined;
  changedLines: ChangedLine[];
}

export type QualityCheck = (context: QualityContext) => Promise<ReportCheck> | ReportCheck;

/** Reads and strictly parses the versioned limits file; throws an error naming the file. */
export async function loadLimits(root: string): Promise<QualityLimits> {
  const file = path.join(root, LIMITS_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    throw new Error(`${LIMITS_FILE}: cannot read limits: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = limitsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${LIMITS_FILE}: invalid limits: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"} ${issue.message}`).join("; ")}`);
  }
  return parsed.data;
}

function runGit(cwd: string, args: string[]): string {
  const process = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (process.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${process.stderr.toString().trim()}`);
  return process.stdout.toString();
}

/** The lines added in `<base>...HEAD`, in diff order. */
export function changedLines(root: string, base: string): ChangedLine[] {
  const diff = runGit(root, [
    "-c", "core.quotePath=false", "diff", "--no-ext-diff", "--no-textconv", "--no-color",
    "--src-prefix=a/", "--dst-prefix=b/", "--unified=0", "--find-renames", "--diff-filter=ACMRT",
    `${base}...HEAD`, "--",
  ]);
  const lines: ChangedLine[] = [];
  let file: string | undefined;
  let nextLine: number | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      file = undefined;
      nextLine = undefined;
      continue;
    }
    if (nextLine === undefined && line.startsWith("+++ ")) {
      const target = line.slice(4).split("\t", 1)[0] ?? "";
      // Git C-quotes special characters even with core.quotePath disabled.
      const decoded: string = target.startsWith('"')
        ? JSON.parse(target.replace(/\\(\\|a|v|[0-7]{3})/g, (escape, code: string) => {
          if (code === "\\") return escape;
          const value = code === "a" ? 7 : code === "v" ? 11 : Number.parseInt(code, 8);
          return "\\u" + value.toString(16).padStart(4, "0");
        }))
        : target;
      file = decoded.startsWith("b/") ? decoded.slice(2) : undefined;
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      nextLine = Number(hunk[1]);
      continue;
    }
    if (file !== undefined && nextLine !== undefined && line.startsWith("+")) {
      lines.push({ file, line: nextLine, text: line.slice(1) });
      nextLine += 1;
    }
  }
  return lines;
}
