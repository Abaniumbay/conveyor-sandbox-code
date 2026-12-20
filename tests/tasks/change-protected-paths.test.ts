import { describe, expect, test } from "bun:test";

import type { ChangedPathsResult, CodeHost } from "../../src/codehost/types";
import { createTaskRegistry } from "../../src/tasks/catalogue";
import type { ChangeContext, TaskContext } from "../../src/tasks/context";
import { InfrastructureError, runTask, type TaskResult } from "../../src/tasks/contract";

const registry = createTaskRegistry();
const PATTERNS = [".github/workflows/**", "quality/**", "bunfig.toml"];
const change = (headSha = "h1"): ChangeContext => ({
  ref: { provider: "github", id: "github:o/r#pr-5", number: 5 }, url: "https://x/pull/5", state: "open", draft: false,
  headSha, baseBranch: "main", mergeable: "yes", mergeCommitSha: null, criteria: [], projectedCriterionIds: [], projectionError: null,
  findings: [], reviewThreads: { importedHeadSha: headSha, threads: [] },
});

function host(result: () => ChangedPathsResult | Promise<ChangedPathsResult>) {
  const calls: unknown[] = [];
  const codeHost: Pick<CodeHost, "listChangedPaths"> = {
    async listChangedPaths(input) { calls.push(input); return result(); },
  };
  return { calls, codeHost };
}

const run = (codeHost: Pick<CodeHost, "listChangedPaths"> | null, context: Partial<TaskContext> = { change: change() }, paths = PATTERNS) =>
  runTask(registry.require("change.protectedPathsApproved"), {
    context, config: { paths }, deps: { codeHost, repository: { id: "repo", address: "o/r", folder: "/f", baseBranch: "main" }, issueId: "i1" },
    instance: { id: "protectedPaths", stage: "review", idempotencyKey: "k", resumed: false },
  } as never);
const inventory = (paths: string[]) => host(() => ({ available: true, paths }));

describe("change.protectedPathsApproved", () => {
  test("passes when the complete inventory matches no pattern, asking the host for the current head", async () => {
    const fake = inventory(["src/a.ts", ".github/workflows-notes.md", "quality-other/x"]);
    expect(await run(fake.codeHost)).toEqual({ status: "pass" });
    expect(fake.calls).toEqual([{ address: "o/r", id: "github:o/r#pr-5", expectedHeadSha: "h1" }]);
    expect(await run(inventory([]).codeHost)).toEqual({ status: "pass" });
  });

  test("matches globs over repository-relative paths", async () => {
    const status = async (path: string) => (await run(inventory([path]).codeHost)).status;
    expect(await status("bunfig.toml")).toBe("pending");
    expect(await status(".github/workflows/deep/ci.yml")).toBe("pending");
    expect(await status("quality/a/b/c.ts")).toBe("pending");
    expect(await status("sub/bunfig.toml")).toBe("pass");
  });

  test("waits for the head and names every matching path once, and no other", async () => {
    const result = await run(inventory(["src/a.ts", ".github/workflows/ci.yml", "quality/rules.yml", "bunfig.toml", "README.md", "quality/rules.yml"]).codeHost) as Extract<TaskResult, { status: "pending" }>;
    expect(result.status).toBe("pending");
    expect(result.approval).toEqual({ headSha: "h1" });
    for (const path of [".github/workflows/ci.yml", "quality/rules.yml", "bunfig.toml"]) expect(result.message).toContain(path);
    expect(result.message).not.toContain("src/a.ts");
    expect(result.message).not.toContain("README.md");
    expect(result.message.split("quality/rules.yml")).toHaveLength(2);
  });

  test("an unavailable or failing inventory is an infrastructure problem, never a pass", async () => {
    for (const reason of ["head-moved", "incomplete", "failed"] as const) {
      const rejected = run(host(() => ({ available: false, reason })).codeHost);
      await expect(rejected).rejects.toBeInstanceOf(InfrastructureError);
      await expect(run(host(() => ({ available: false, reason })).codeHost)).rejects.toThrow(reason);
    }
    await expect(run(host(() => { throw new Error("socket closed"); }).codeHost)).rejects.toBeInstanceOf(InfrastructureError);
  });

  test("a missing change fails like the other change checks", async () => {
    const fake = inventory(["quality/x"]);
    expect(await run(fake.codeHost, {})).toEqual({ status: "fail", message: "No change request exists yet" });
    expect(fake.calls).toEqual([]);
  });

  test("is a read-only check", () => {
    const definition = registry.require("change.protectedPathsApproved");
    expect([definition.kind, definition.writes, definition.invalidates, definition.reads]).toEqual(["check", [], [], ["change"]]);
  });
});
