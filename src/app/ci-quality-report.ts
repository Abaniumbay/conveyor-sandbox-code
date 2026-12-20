import { z } from "zod";
import { InfrastructureError } from "../tasks/contract";
import type { CiChange, CiProvider, CiRun, CiTestReportLocator } from "./ci-provider";

/**
 * Finite bounds of a version 1 quality report. They apply to quality reports only, never to JUnit.
 * Text lengths count UTF-16 code units of the decoded string; the byte limit counts decoded UTF-8 bytes.
 * The violation limit applies to each check separately.
 */
export const QUALITY_REPORT_MAX_BYTES = 1_048_576;
export const QUALITY_REPORT_MAX_CHECKS = 50;
export const QUALITY_REPORT_MAX_VIOLATIONS = 200;
export const QUALITY_REPORT_MAX_ID = 64;
export const QUALITY_REPORT_MAX_TITLE = 200;
export const QUALITY_REPORT_MAX_SUMMARY = 1_000;
export const QUALITY_REPORT_MAX_MESSAGE = 1_000;
export const QUALITY_REPORT_MAX_FILE = 512;

/** A repository-relative path without `.`/`..` segments, empty segments, backslashes or NUL. */
export const safeRepositoryPath = z.string().refine(
  (value) => value.length > 0 && !value.startsWith("/") && !value.includes("\\") && !value.includes("\0") && value.split("/").every((part) => part.length > 0 && part !== "." && part !== ".."),
  "must be a safe repository-relative path",
);

const reportFile = safeRepositoryPath
  .refine((value) => value.trim().length > 0 && !/^[A-Za-z]:/.test(value), "must be a safe repository-relative path")
  .pipe(z.string().max(QUALITY_REPORT_MAX_FILE, `must be at most ${QUALITY_REPORT_MAX_FILE} characters`));

const violationSchema = z.object({
  file: reportFile,
  line: z.number().int().positive().optional(),
  message: z.string().max(QUALITY_REPORT_MAX_MESSAGE, `must be at most ${QUALITY_REPORT_MAX_MESSAGE} characters`),
}).strict();

const checkSchema = z.object({
  id: z.string().max(QUALITY_REPORT_MAX_ID, `must be at most ${QUALITY_REPORT_MAX_ID} characters`).regex(/^[a-z0-9-]+$/, "must match [a-z0-9-]+"),
  title: z.string().max(QUALITY_REPORT_MAX_TITLE, `must be at most ${QUALITY_REPORT_MAX_TITLE} characters`),
  status: z.enum(["pass", "fail"]),
  summary: z.string().max(QUALITY_REPORT_MAX_SUMMARY, `must be at most ${QUALITY_REPORT_MAX_SUMMARY} characters`),
  violations: z.array(violationSchema),
}).strict();

const CHECK_ID = /^[a-z0-9-]+$/;

/** The id only when it is a valid one; otherwise the position, so an invalid id is never echoed. */
function checkName(id: unknown, index: number): string {
  return typeof id === "string" && id.length <= QUALITY_REPORT_MAX_ID && CHECK_ID.test(id) ? `"${id}"` : `at index ${index}`;
}

export const qualityReportSchema = z.object({
  version: z.literal(1),
  checks: z.array(checkSchema)
    .min(1, "must contain at least one check")
    .max(QUALITY_REPORT_MAX_CHECKS, `must contain at most ${QUALITY_REPORT_MAX_CHECKS} checks`)
    .superRefine((checks, context) => {
      const seen = new Set<string>();
      for (const [index, check] of checks.entries()) {
        if (seen.has(check.id)) context.addIssue({ code: "custom", message: `duplicate check id ${checkName(check.id, index)}` });
        seen.add(check.id);
      }
    }),
}).strict();

export type QualityReport = z.output<typeof qualityReportSchema>;

export type QualityReportParse = { ok: true; report: QualityReport } | { ok: false; reason: string };

function pathText(path: ReadonlyArray<PropertyKey>): string {
  return path.reduce<string>((text, part) => typeof part === "number" ? `${text}[${part}]` : text === "" ? String(part) : `${text}.${String(part)}`, "") || "report";
}

/** Count limits are checked before any child is validated, so an oversized array costs one issue. */
function countLimitReason(value: object): string | undefined {
  const checks = (value as { checks?: unknown }).checks;
  if (!Array.isArray(checks)) return undefined;
  if (checks.length > QUALITY_REPORT_MAX_CHECKS) return `checks: must contain at most ${QUALITY_REPORT_MAX_CHECKS} checks`;
  for (const [index, check] of checks.entries()) {
    const violations = check !== null && typeof check === "object" ? (check as { violations?: unknown }).violations : undefined;
    if (Array.isArray(violations) && violations.length > QUALITY_REPORT_MAX_VIOLATIONS) {
      return `checks[${index}].violations: check ${checkName((check as { id?: unknown }).id, index)} has more than ${QUALITY_REPORT_MAX_VIOLATIONS} violations`;
    }
  }
  return undefined;
}

/** Validates decoded report text. The reason names the failing field and rule, never report content. */
export function parseQualityReport(text: string): QualityReportParse {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { ok: false, reason: "the report is not valid JSON" }; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false, reason: "the report is not a JSON object" };
  const oversized = countLimitReason(value);
  if (oversized) return { ok: false, reason: `the report does not match version 1 (${oversized})` };
  const result = qualityReportSchema.safeParse(value);
  if (result.success) return { ok: true, report: result.data };
  const reasons = result.error.issues.slice(0, 5).map((issue) => {
    if (issue.code === "unrecognized_keys") return `${pathText(issue.path)}: unrecognized key ${issue.keys.map((key) => /^[A-Za-z0-9_-]{1,32}$/.test(key) ? `"${key}"` : "(name omitted)").join(", ")}`;
    return `${pathText(issue.path)}: ${issue.message}`;
  });
  return { ok: false, reason: `the report does not match version 1 (${reasons.join("; ")})` };
}

export type QualityEvidence =
  | { kind: "none" }
  | { kind: "valid"; runId: string; artifactId: string; path: string; report: QualityReport }
  | { kind: "multiple"; count: number; paths: string[] }
  | { kind: "unusable"; reason: string };

/**
 * Locates, selects and decodes the quality report of one CI head. Provider outages throw
 * InfrastructureError; every domain outcome is a returned kind.
 */
export async function readQualityEvidence(
  provider: Pick<CiProvider, "reports">,
  change: CiChange,
  commit: string,
  runs: readonly CiRun[],
  locator: CiTestReportLocator,
): Promise<QualityEvidence> {
  if (!provider.reports) throw new InfrastructureError("CI provider cannot retrieve configured quality reports");
  let reports;
  try {
    reports = await provider.reports(change, commit, runs, locator, { maxBytes: QUALITY_REPORT_MAX_BYTES });
  } catch (error) {
    throw new InfrastructureError("Could not retrieve configured quality reports", { cause: error });
  }
  if (reports.length === 0) return { kind: "none" };
  if (reports.length > 1) return { kind: "multiple", count: reports.length, paths: reports.map((report) => report.path) };
  const [report] = reports;
  const where = `artifact "${locator.artifact}" path "${report!.path}"`;
  if (report!.error !== undefined) return { kind: "unusable", reason: `Quality report in ${where} is unusable: ${report!.error}` };
  if (new TextEncoder().encode(report!.content).length > QUALITY_REPORT_MAX_BYTES) {
    return { kind: "unusable", reason: `Quality report in ${where} is unusable: larger than the ${QUALITY_REPORT_MAX_BYTES} byte limit` };
  }
  const parsed = parseQualityReport(report!.content);
  if (!parsed.ok) return { kind: "unusable", reason: `Quality report in ${where} is unusable: ${parsed.reason}` };
  return { kind: "valid", runId: report!.runId, artifactId: report!.artifactId, path: report!.path, report: parsed.report };
}
