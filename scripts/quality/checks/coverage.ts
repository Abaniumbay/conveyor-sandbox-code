// The `coverage` check: changed-line and total production-line coverage, judged by
// scripts/check-changed-coverage.ts against the limits file and main's LCOV report.

import { checkChangedCoverage } from "../../check-changed-coverage";
import type { QualityCheck, Violation } from "../contract";

const FALLBACK_FILE = "coverage/lcov.info";

const check: QualityCheck = async ({ root, base, limits, lcov, baselineLcov }) => {
  const limit = limits.changedLineCoverage;
  const result = await checkChangedCoverage({ cwd: root, base, lcov, threshold: limit, ...(baselineLcov === undefined ? {} : { baselineLcov }) });
  const violations: Violation[] = [];
  if (!result.changedLinePassed) {
    for (const line of result.uncovered) {
      violations.push({
        file: line.file,
        line: line.line,
        message: `Uncovered changed line: ${result.covered}/${result.total} changed executable lines covered (${result.percentage.toFixed(1)}%), limit ${limit}%.`,
      });
    }
  }
  if (result.baseline && !result.baseline.passed) {
    const first = result.currentUncovered[0];
    violations.push({
      file: first?.file ?? FALLBACK_FILE,
      ...(first ? { line: first.line } : {}),
      message: `Total line coverage ${result.baseline.current.percentage.toFixed(1)}% is ${result.baseline.drop.toFixed(1)} percentage points below main's ${result.baseline.baseline.percentage.toFixed(1)}% (maximum drop 0.1).`,
    });
  }
  const verdict = `Changed-line coverage ${result.covered}/${result.total} (${result.percentage.toFixed(1)}%), limit ${limit}%.`;
  const total = result.baseline
    ? `Total ${result.baseline.current.percentage.toFixed(1)}% against main's ${result.baseline.baseline.percentage.toFixed(1)}%.`
    : "No main baseline was available; only changed lines were checked.";
  return {
    id: "coverage",
    title: "Changed-line and total coverage",
    status: result.passed ? "pass" : "fail",
    summary: `${verdict} ${total}`,
    violations,
  };
};

export default check;
