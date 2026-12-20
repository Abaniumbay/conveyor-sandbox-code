import { describe, expect, test } from "bun:test";

import { WaitDispatcher } from "../../src/app/wait-dispatcher";
import type { StoredEvent } from "../../src/events/catalogue";
import type { StageCursor } from "../../src/db/journal";

const SHA = "0123456789abcdef0123456789abcdef01234567";

function event(type: StoredEvent["type"], payload: unknown, scope: { repositoryId?: string; issueId?: string } = {}): StoredEvent {
  return {
    seq: 1, type, class: "ingest", source: "github", causationSeq: null, occurredAt: "2026-10-17T00:00:00Z", repositoryId: scope.repositoryId ?? "app", issueId: scope.issueId ?? null,
    actor: { kind: "webhook", id: "d1" }, correlationId: null, payload: payload as StoredEvent["payload"],
  };
}

function dispatcher(subscriptions: Record<string, Array<{ issueId: string; stageEpoch: number }>>, cursors: Record<string, Partial<StageCursor>> = {}) {
  const woken: string[] = [];
  const instance = new WaitDispatcher({
    journal: {
      subscribers: (topic) => (subscriptions[topic] ?? []).map((row) => ({ ...row, executionId: "e", kind: "ci" as const })),
      getCursor: (issueId) => (cursors[issueId] ?? { state: "pending", stageEpoch: 3 }) as StageCursor,
    },
    addressOf: (repositoryId) => (repositoryId === "app" ? "Owner/App" : null),
    numberOf: (issueId) => (issueId === "blocker" ? 7 : null),
    wake: (issueId) => { woken.push(issueId); },
  });
  return { instance, woken };
}

describe("WaitDispatcher topics", () => {
  const { instance } = dispatcher({});
  test("a finished CI run concerns its commit", () => {
    expect(instance.topicsFor(event("ci.runUpdated", { repository: "owner/app", sha: SHA, changes: [5], completed: true }))).toEqual([`ci:owner/app:${SHA}`]);
  });
  test("CI progress concerns nothing", () => {
    expect(instance.topicsFor(event("ci.runUpdated", { repository: "owner/app", sha: SHA, changes: [5], completed: false }))).toEqual([]);
  });
  test("a new head on a pull request concerns the pull request", () => {
    expect(instance.topicsFor(event("code.changeUpdated", { repository: "owner/app", number: 5, action: "synchronize", headSha: SHA }))).toEqual(["change:owner/app:5"]);
  });
  test("a closed pull request concerns the pull request", () => {
    expect(instance.topicsFor(event("code.changeUpdated", { repository: "owner/app", number: 5, action: "closed", headSha: SHA }))).toEqual(["change:owner/app:5"]);
  });
  test("a label on a pull request concerns nothing", () => {
    expect(instance.topicsFor(event("code.changeUpdated", { repository: "owner/app", number: 5, action: "labeled", headSha: SHA }))).toEqual([]);
  });
  test("an item whose state changed concerns the issue", () => {
    expect(instance.topicsFor(event("item.updated", { number: 7, changed: ["state"] }, { issueId: "blocker" }))).toEqual(["issue:owner/app:7"]);
  });
  test("an item whose title changed concerns nothing", () => {
    expect(instance.topicsFor(event("item.updated", { number: 7, changed: ["title"] }, { issueId: "blocker" }))).toEqual([]);
  });
  test("an item reaching done concerns the issue", () => {
    expect(instance.topicsFor(event("item.stageChanged", { fromStage: "review", fromState: "active", toStage: "review", toState: "done" }, { issueId: "blocker" }))).toEqual(["issue:owner/app:7"]);
  });
  test("a worker that connects or ends a job concerns every wait for a worker, one that is lost or drains concerns none", () => {
    const presence = (value: string) => instance.topicsFor(event("worker.presenceChanged", { workerId: "w", presence: value }));
    expect(presence("connected")).toEqual(["workers"]);
    expect(presence("lost")).toEqual([]);
    expect(presence("draining")).toEqual([]);
    const drained = (value: boolean) => instance.topicsFor(event("worker.drainChanged", { workerId: "w", drained: value }));
    expect(drained(false)).toEqual(["workers"]);
    expect(drained(true)).toEqual([]);
    expect(instance.topicsFor(event("worker.leaseEnded", { workerId: "w", leaseId: "l", jobId: "j", outcome: "released" }))).toEqual(["workers"]);
    expect(instance.topicsFor(event("worker.leaseGranted", { workerId: "w", leaseId: "l", jobId: "j" }))).toEqual([]);
  });
  test("a raw issue delivery does not wake dependency waits before the projection has it", () => {
    expect(instance.topicsFor(event("itemSource.itemChanged", { repository: "owner/app", number: 7, action: "closed", pullRequest: false }))).toEqual([]);
  });
});

describe("WaitDispatcher wakes", () => {
  const completed = event("ci.runUpdated", { repository: "owner/app", sha: SHA, changes: [5], completed: true });

  test("a parked item of the current epoch", () => {
    const { instance, woken } = dispatcher({ [`ci:owner/app:${SHA}`]: [{ issueId: "item", stageEpoch: 3 }] });
    instance.handle(completed);
    instance.flush();
    expect(woken).toEqual(["item"]);
  });

  test("not a row of an earlier visit of the stage", () => {
    const { instance, woken } = dispatcher({ [`ci:owner/app:${SHA}`]: [{ issueId: "item", stageEpoch: 2 }] });
    instance.handle(completed);
    instance.flush();
    expect(woken).toEqual([]);
  });

  test("not an item that is running rather than parked", () => {
    const { instance, woken } = dispatcher({ [`ci:owner/app:${SHA}`]: [{ issueId: "item", stageEpoch: 3 }] }, { item: { state: "running", stageEpoch: 3 } });
    instance.handle(completed);
    instance.flush();
    expect(woken).toEqual([]);
  });

  test("each item once in a burst of events", async () => {
    const { instance, woken } = dispatcher({ [`ci:owner/app:${SHA}`]: [{ issueId: "item", stageEpoch: 3 }], "change:owner/app:5": [{ issueId: "item", stageEpoch: 3 }] });
    instance.handle(completed);
    instance.handle(event("code.changeUpdated", { repository: "owner/app", number: 5, action: "synchronize", headSha: SHA }));
    instance.handle(completed);
    await Promise.resolve();
    expect(woken).toEqual(["item"]);
  });
});

describe("WaitDispatcher wakes on a blocker's stage change", () => {
  const moved = (issueId: string) => event("item.stageChanged", { fromStage: "merge", fromState: "active", toStage: "verify", toState: "active" }, { issueId });

  test("AC-8.3 only the subscriber of the blocker's topic is woken", () => {
    const { instance, woken } = dispatcher({
      "issue:owner/app:7": [{ issueId: "dependent", stageEpoch: 3 }],
      "issue:owner/app:8": [{ issueId: "other", stageEpoch: 3 }],
    });
    instance.handle(moved("blocker"));
    instance.handle(moved("unrelated"));
    instance.flush();
    expect(woken).toEqual(["dependent"]);
  });
});
