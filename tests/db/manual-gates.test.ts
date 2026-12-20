import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";
import { ManualGateApprovals } from "../../src/db/manual-gates";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function setup() {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-manual-gates-"));
  directories.push(directory);
  const store = await ConveyorStore.open(path.join(directory, "conveyor.sqlite"));
  store.recordConfigSnapshot("hash", {});
  store.upsertRepository({ id: "repo", configName: "repo", source: "github", address: "owner/repo", folder: directory, configHash: "hash" });
  store.upsertIssue({
    id: "issue", repositoryId: "repo", sourceNumber: 1, sourceUrl: "https://example.test/1", title: "Feature", body: "",
    sourceState: "open", labels: [], sourceUpdatedAt: "2026-01-01T00:00:00.000Z",
  });
  return { store, approvals: new ManualGateApprovals(store.sqlite()) };
}

test("persists stage board requirements and keeps their approvals distinct from configured gates", async () => {
  const { store, approvals } = await setup();
  approvals.setBoardApprovalRequirement({ issueId: "issue", stageId: "review", required: true, changedAt: "2026-01-01T00:00:00.000Z" });

  expect(approvals.hasBoardApprovalRequirement("issue", "review")).toBe(true);
  approvals.setBoardApprovalRequirement({ issueId: "issue", stageId: "review", required: true, changedAt: "2026-01-01T00:00:30.000Z" });
  expect(approvals.listBoardApprovalRequirements("issue")).toEqual([
    { issueId: "issue", stageId: "review", changedAt: "2026-01-01T00:00:00.000Z" },
  ]);
  expect(approvals.approveBoard({
    issueId: "issue", stageId: "review", stageEpoch: 4, attempt: 1,
    accountId: "account-1", accountName: "operator", approvedAt: "2026-01-01T00:01:00.000Z",
  })).toBe(true);
  expect(approvals.approveBoard({
    issueId: "issue", stageId: "review", stageEpoch: 4, attempt: 1,
    accountId: "account-2", accountName: "another", approvedAt: "2026-01-01T00:02:00.000Z",
  })).toBe(false);
  expect(approvals.getBoardApproval("issue", "review", 4, 1)).toMatchObject({ accountId: "account-1", accountName: "operator" });
  expect(approvals.getBoardApproval("issue", "review", 4, 2)).toBeNull();
  expect(approvals.getBoardApproval("issue", "review", 5, 1)).toBeNull();

  approvals.setBoardApprovalRequirement({ issueId: "issue", stageId: "review", required: false, changedAt: "2026-01-01T00:03:00.000Z" });
  expect(approvals.hasBoardApprovalRequirement("issue", "review")).toBe(false);
  // The receipt remains auditable and a configured manual-gate receipt remains separate.
  expect(approvals.getBoardApproval("issue", "review", 4, 1)).toMatchObject({ approvedAt: "2026-01-01T00:01:00.000Z" });
  store.close();
});

test("keys head receipts by head, keeps them append-only and records one event per new receipt", async () => {
  const { store, approvals } = await setup();
  const base = { issueId: "issue", stageId: "review", gateId: "protectedPaths", stageEpoch: 3, attempt: 1 };
  const first = { ...base, headSha: "aaaaaaa", accountId: "account-1", accountName: "operator", approvedAt: "2026-01-01T00:01:00.000Z" };
  const events = () => store.events().read({ type: "gate.approved" }).length;

  expect(approvals.approveHead(first)).toBe(true);
  expect(approvals.approveHead({ ...first, accountId: "account-2", accountName: "another", approvedAt: "2026-01-01T00:02:00.000Z" })).toBe(false);
  expect(approvals.getHeadApproval("issue", "review", "protectedPaths", 3, 1, "aaaaaaa")).toMatchObject({ accountId: "account-1", accountName: "operator", headSha: "aaaaaaa" });
  expect(events()).toBe(1);

  expect(approvals.approveHead({ ...first, headSha: "bbbbbbb", accountId: "account-2", accountName: "another" })).toBe(true);
  expect(approvals.getHeadApproval("issue", "review", "protectedPaths", 3, 1, "bbbbbbb")).toMatchObject({ accountId: "account-2" });
  expect(approvals.getHeadApproval("issue", "review", "protectedPaths", 3, 1, "aaaaaaa")).toMatchObject({ accountId: "account-1" });
  expect(approvals.getHeadApproval("issue", "review", "protectedPaths", 3, 1, "ccccccc")).toBeNull();
  expect(approvals.getHeadApproval("issue", "review", "protectedPaths", 3, 2, "aaaaaaa")).toBeNull();
  // A head receipt is never a plain gate receipt.
  expect(approvals.getApproval("issue", "review", "protectedPaths", 3, 1)).toBeNull();
  expect(events()).toBe(2);
  store.close();
});
