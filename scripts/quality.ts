#!/usr/bin/env bun
// The quality command: runs every check in scripts/quality/checks/ and writes quality-report.json at
// the repository root. It passes LCOV paths from earlier test runs to checks. Exits non-zero
// when a check fails. The check contract is documented in scripts/quality/contract.ts.
//
//   bun run quality [--base <git-ref>] [--lcov <file>] [--baseline-lcov <file>]

import { readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { parseChangedCoverageArguments } from "./check-changed-coverage";
import { changedLines, checkSchema, loadLimits, reportSchema, type QualityCheck, type QualityReport } from "./quality/contract";

export const REPORT_FILE = "quality-report.json";
const CHECKS_DIRECTORY = path.join(import.meta.dir, "quality/checks");

/** Runs every check module in sorted order and returns the report. */
export async function runQuality(options: { root: string; base: string; lcov: string; baselineLcov?: string | undefined }): Promise<QualityReport> {
  const limits = await loadLimits(options.root);
  const context = {
    root: options.root,
    base: options.base,
    limits,
    lcov: path.resolve(options.root, options.lcov),
    baselineLcov: options.baselineLcov === undefined ? undefined : path.resolve(options.root, options.baselineLcov),
    changedLines: changedLines(options.root, options.base),
  };
  const modules = (await readdir(CHECKS_DIRECTORY)).filter((name) => name.endsWith(".ts") && !name.endsWith(".d.ts")).sort();
  const checks = [];
  for (const name of modules) {
    const check = (await import(pathToFileURL(path.join(CHECKS_DIRECTORY, name)).href) as { default?: QualityCheck }).default;
    if (typeof check !== "function") throw new Error(`scripts/quality/checks/${name} must default-export a check`);
    checks.push(checkSchema.parse(await check(context)));
  }
  return reportSchema.parse({ version: 1, checks });
}

async function main(): Promise<void> {
  const { base, lcov, baselineLcov } = parseChangedCoverageArguments(Bun.argv.slice(2));
  const root = process.cwd();
  const report = await runQuality({ root, base, lcov, baselineLcov });
  await writeFile(path.join(root, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`);
  for (const check of report.checks) console.log(`${check.status === "pass" ? "PASS" : "FAIL"} ${check.id}: ${check.summary}`);
  if (report.checks.some((check) => check.status === "fail")) process.exitCode = 1;
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
