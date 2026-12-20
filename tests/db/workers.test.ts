import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ConveyorStore } from "../../src/db/store";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

test("a job is recorded with its step, so an item's jobs name their worker, also a revoked one", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-workers-"));
  directories.push(directory);
  const store = await ConveyorStore.open(path.join(directory, "db.sqlite"));
  const workers = store.workers();
  workers.createEnrollment("pi", "hash", new Date(Date.now() + 60_000).toISOString());
  const { id } = workers.join("hash", "key")!;
  const origin = { repositoryId: "app", itemId: "app:7", stageId: "verify", stepId: "check" };
  expect(workers.hasRun(id, "app")).toBe(false);

  const first = workers.grantLease(id, "job-1", origin)!;
  expect(workers.activeLeases(id)).toEqual([{ ...first, origin }]);
  workers.endLease(id, first.id, "lost");
  const second = workers.grantLease(id, "job-2", { ...origin, stepId: "again" })!;
  workers.grantLease(id, "job-3", { ...origin, itemId: "app:8" });
  workers.grantLease(id, "job-4");
  workers.revoke(id);

  const jobs = workers.itemJobs("app:7", 20);
  expect(jobs.map(({ startedAt: _started, finishedAt, ...job }) => ({ ...job, ended: finishedAt !== null })).sort((left, right) => left.stepId.localeCompare(right.stepId))).toEqual([
    { id: second.id, worker: "pi", stageId: "verify", stepId: "again", lost: false, ended: false },
    { id: first.id, worker: "pi", stageId: "verify", stepId: "check", lost: true, ended: true },
  ]);
  expect(workers.itemJobs("app:7", 1)).toHaveLength(1);
  expect(workers.hasRun(id, "app")).toBe(true);
  expect(workers.hasRun(id, "other")).toBe(false);
  store.close();
});

test("a worker's steps are its own, the newest first, as many as asked, with how each lease ended", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-workers-"));
  directories.push(directory);
  const store = await ConveyorStore.open(path.join(directory, "db.sqlite"));
  const workers = store.workers();
  const future = new Date(Date.now() + 60_000).toISOString();
  workers.createEnrollment("pi", "hash-pi", future);
  workers.createEnrollment("zed", "hash-zed", future);
  const pi = workers.join("hash-pi", "key-pi")!.id;
  const zed = workers.join("hash-zed", "key-zed")!.id;
  const at = (stepId: string) => ({ repositoryId: "app", itemId: "app:7", stageId: "verify", stepId });
  const a = workers.grantLease(pi, "job-a", at("a"))!;
  await Bun.sleep(3);
  const b = workers.grantLease(pi, "job-b", at("b"))!;
  await Bun.sleep(3);
  workers.grantLease(pi, "job-c", at("c"));
  await Bun.sleep(3);
  workers.grantLease(zed, "job-z", at("z"));
  workers.endLease(pi, a.id, "released");
  workers.endLease(pi, b.id, "lost");

  const steps = workers.workerSteps(pi, 20);
  expect(steps.map(({ stepId, lease }) => [stepId, lease])).toEqual([["c", "running"], ["b", "lost"], ["a", "released"]]);
  expect(steps[0]).toMatchObject({ repositoryId: "app", itemId: "app:7", stageId: "verify", endedAt: null });
  expect(workers.workerSteps(pi, 2).map(({ stepId }) => stepId)).toEqual(["c", "b"]);
  store.close();
});
