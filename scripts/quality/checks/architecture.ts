// The `architecture` check: boundary violations (scripts/architecture-boundaries.ts) that are not
// listed in scripts/architecture-allowlist.json.

import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { findViolations, RULES, violationKey } from "../../architecture-boundaries";
import type { QualityCheck } from "../contract";

const allowlistSchema = z.array(z.string());

const check: QualityCheck = async ({ root }) => {
  const allowed = new Set(allowlistSchema.parse(JSON.parse(await readFile(path.join(root, "scripts/architecture-allowlist.json"), "utf8"))));
  const violations = (await findViolations(root)).filter((violation) => !allowed.has(violationKey(violation)));
  return {
    id: "architecture",
    title: "Architecture boundaries",
    status: violations.length === 0 ? "pass" : "fail",
    summary: violations.length === 0
      ? "No architecture boundary violation outside the allowlist."
      : `${violations.length} architecture boundary violation${violations.length === 1 ? "" : "s"} not in the allowlist.`,
    violations: violations.map((violation) => ({
      file: violation.file,
      message: `${violation.file} imports ${violation.target}: ${violation.rule} (${RULES[violation.rule]})`,
    })),
  };
};

export default check;
