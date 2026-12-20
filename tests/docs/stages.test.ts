import { describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse } from "yaml";

import { loadConfig } from "../../src/config/load";
import { PLUGINS } from "../../src/plugins";
import { createTaskRegistry } from "../../src/tasks/catalogue";

const root = path.join(import.meta.dir, "../..");
const read = (file: string) => readFile(path.join(root, file), "utf8");

describe("stages documentation", () => {
  test("configuration, operations and README describe the stage list, overrides.stages and skip", async () => {
    for (const file of ["docs/configuration.md", "docs/operations.md", "README.md"]) {
      const text = await read(file);
      expect(text).toContain("stages");
      expect(text).toContain("overrides.stages.");
      expect(text).toContain("skip: true");
    }
  });

  test("configuration has the migration section with its five steps and pipelines are described nowhere else", async () => {
    const config = await read("docs/configuration.md");
    const start = config.indexOf("## Migrating from pipelines");
    expect(start).toBeGreaterThan(-1);
    const next = config.indexOf("\n## ", start + 1);
    const section = config.slice(start, next === -1 ? undefined : next);
    expect(section).toContain("config check");
    expect(section).toContain("config migrate --stages");
    expect(section).toContain("--drain");
    expect(section.match(/^\d+\. /gm)?.length).toBeGreaterThanOrEqual(5);
    const outside = config.slice(0, start) + (next === -1 ? "" : config.slice(next));
    for (const text of [outside, await read("README.md"), await read("docs/dashboard.md"), (await read("docs/operations.md")).replace(/A configuration that still\s+uses `pipelines:` follows \[Migrating from pipelines\]\(configuration\.md#migrating-from-pipelines\)\./, "")]) {
      expect(text).not.toMatch(/pipelines?:/);
    }
  });
});

describe("protected-path approval documentation", () => {
  const TASK = "change.protectedPathsApproved";

  test("no packaged file uses the opt-in task", async () => {
    const directory = path.join(root, "examples/config");
    const files: string[] = [];
    const walk = async (current: string) => {
      for (const entry of await readdir(current, { withFileTypes: true })) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) await walk(full); else files.push(full);
      }
    };
    await walk(directory);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) expect(await readFile(file, "utf8")).not.toContain("protectedPathsApproved");
    const stages = parse(await read("examples/config/stages.yaml")) as Array<{ actions?: Array<{ task: string }>; "exit-gate"?: Array<{ task: string }> }>;
    const tasks = stages.flatMap((stage) => [...(stage.actions ?? []), ...(stage["exit-gate"] ?? [])].map((entry) => entry.task));
    expect(tasks.length).toBeGreaterThan(0);
    expect(tasks).not.toContain(TASK);
  });

  test("configuration shows a review-stage opt-in example that compiles, and says where the paths come from", async () => {
    const text = await read("docs/configuration.md");
    const blocks = [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map((match) => match[1]!).filter((block) => block.includes(TASK));
    expect(blocks).toHaveLength(1);
    const stages = parse(blocks[0]!) as Array<{ id: string; "exit-gate": Array<Record<string, unknown>> }>;
    const review = stages.find((stage) => stage.id === "review")!;
    const entry = review["exit-gate"].find((candidate) => candidate.task === TASK)!;
    expect(typeof entry.id).toBe("string");
    expect(Array.isArray((entry.with as { paths?: unknown }).paths)).toBe(true);
    expect(Object.keys(entry).sort()).toEqual(["id", "task", "with"]);

    const directory = await mkdtemp(path.join(tmpdir(), "conveyor-docs-"));
    try {
      await writeFile(path.join(directory, "config.yml"), `
settings: { database: ${directory}/db.sqlite, logs: ${directory}/logs, workspaces: ${directory}/workspaces, artifacts: ${directory}/artifacts }
labels:
  stageTemplate: "conveyor:{stage}"
  states: { done: conveyor:done }
  metadata: { closable: conveyor:closable, orderTemplate: "conveyor:order:{number}" }
sources: { github: { type: github } }
pipelines:
  default:
    stages:
      ${JSON.stringify(stages)}
repositories:
  sample: { source: github, address: owner/sample, folder: ${directory}, pipeline: default }
`);
      const config = await loadConfig(directory, createTaskRegistry(), { plugins: PLUGINS });
      const compiled = config.plans[0]!.stages.find((stage) => stage.id === "review")!.exitGate.find((task) => task.task === TASK)!;
      expect(compiled.with).toEqual(entry.with as Record<string, unknown>);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    const section = text.slice(text.indexOf("### Protected-path approval"));
    const body = section.slice(0, section.indexOf("\n### ", 4));
    expect(body).toContain("`with.paths`");
    expect(body).toContain("overrides.stages.review.exit-gate.<id>.with.paths");
    expect(body).toContain("replaces the configured patterns");
    expect(body).toContain("exit gate of the **review** stage");
  });

  test("configuration and SPEC describe the packaged quality stage, its place and the producer rule", async () => {
    for (const file of ["docs/configuration.md", "SPEC.md"]) {
      const text = await read(file);
      expect(text).toContain("`quality` stage");
      expect(text).toContain("between implementation and review");
      expect(text).toContain("`change.qualityPassed`");
      expect(text).toContain("onFail: { return: implementation }");
      expect(text).toContain("ci.passed");
      expect(text).toContain("publishes its report when its analyzers find violations".replace("publishes", file === "SPEC.md" ? "publishes" : "publish"));
      expect(text).toContain("report-producing job");
      expect(text).toContain("checkpoints.qualityPassed");
    }
    expect(await read("docs/tasks.md")).not.toContain("Opt-in gate check for repositories with a `ci.quality`");
    expect(await read("docs/configuration.md")).not.toContain("the opt-in gate check that evaluates this report");
  });
});
