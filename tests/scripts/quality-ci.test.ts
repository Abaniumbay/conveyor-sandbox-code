import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";

const REPO = path.resolve(import.meta.dir, "../..");

interface Step { name?: string; run?: string; uses?: string; if?: string; "continue-on-error"?: unknown; with?: Record<string, string> }
interface Workflow { jobs: Record<string, { name?: string; steps: Step[]; "continue-on-error"?: unknown }> }

async function workflow(): Promise<Workflow> {
  return parse(await readFile(path.join(REPO, ".github/workflows/check.yml"), "utf8")) as Workflow;
}

test("AC-7.1 the Check job runs the quality command after the tests with the LCOV arguments", async () => {
  const flow = await workflow();
  expect(flow.jobs.check?.name).toBe("Tests and typecheck");
  const steps = flow.jobs.check!.steps;
  const names = steps.map((step) => step.name);
  const quality = steps.findIndex((step) => step.run?.includes("bun run quality"));
  expect(names).toContain("Run tests with coverage and JUnit report");
  expect(names).toContain("Download latest main LCOV");
  expect(quality).toBeGreaterThan(names.indexOf("Run tests with coverage and JUnit report"));
  expect(quality).toBeGreaterThan(names.indexOf("Download latest main LCOV"));
  const run = steps[quality]!.run!;
  expect(run).toContain("coverage/lcov.info");
  expect(run).toMatch(/if \[\[ -e coverage\/main\/lcov\.info \]\][\s\S]*--baseline-lcov coverage\/main\/lcov\.info/);
  expect(names).toContain("Check changed production-line coverage");
  expect(names).toContain("Store main LCOV");
  expect(Object.keys(flow.jobs)).toEqual(["check", "package", "screenshots"]);
  const workflows = await readdir(path.join(REPO, ".github/workflows"));
  expect(workflows.filter((file) => /\.ya?ml$/.test(file)).sort()).toEqual([
    "check.yml", "release-start.yml", "release-tag.yml", "release.yml",
  ]);
});

test("AC-7.2 a failing quality check fails the job", async () => {
  const flow = await workflow();
  const step = flow.jobs.check!.steps.find((candidate) => candidate.run?.includes("bun run quality"))!;
  expect(step["continue-on-error"] ?? false).toBe(false);
  expect(flow.jobs.check!["continue-on-error"] ?? false).toBe(false);
  expect(step.if).toBeUndefined();
  expect(step.run).not.toMatch(/\|\|\s*true|set \+e/);
});

test("AC-8.1 the report is uploaded as an artifact even after failures", async () => {
  const steps = (await workflow()).jobs.check!.steps;
  const upload = steps.find((step) => step.uses?.startsWith("actions/upload-artifact") && step.with?.path === "quality-report.json");
  expect(upload?.uses).toBe("actions/upload-artifact@v7");
  expect(upload?.with?.name).toBe("quality-report");
  expect(upload?.if).toBe("always()");
});

test("AC-9.1 AGENTS.md lists the quality command to run before pushing", async () => {
  const text = await readFile(path.join(REPO, "AGENTS.md"), "utf8");
  const section = text.slice(text.indexOf("## 2. Commands"), text.indexOf("## 3."));
  expect(section.split("\n").some((line) => line.startsWith("|") && line.includes("`bun run quality`") && line.includes("before pushing"))).toBe(true);
  expect(section).toContain("`bun run check` must pass before you push");
});
