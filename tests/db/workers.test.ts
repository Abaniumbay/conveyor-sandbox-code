import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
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

test("a worker's latest steps come newest first by start, limited, with their outcome, and only its own (AC-10.2)", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-workers-"));
  directories.push(directory);
  const store = await ConveyorStore.open(path.join(directory, "db.sqlite"));
  const workers = store.workers();
  workers.createEnrollment("pi", "hash", new Date(Date.now() + 60_000).toISOString());
  workers.createEnrollment("ox", "hash2", new Date(Date.now() + 60_000).toISOString());
  const pi = workers.join("hash", "key")!.id;
  const ox = workers.join("hash2", "key2")!.id;
  const origin = (n: number) => ({ repositoryId: "app", itemId: `app:${n}`, stageId: "verify", stepId: "check" });
  const released = workers.grantLease(pi, "job-1", origin(1))!;
  workers.endLease(pi, released.id, "released");
  const lost = workers.grantLease(pi, "job-2", origin(2))!;
  workers.endLease(pi, lost.id, "lost");
  workers.grantLease(pi, "job-3", origin(3));
  workers.grantLease(pi, "job-4", origin(4));
  workers.forgetItem("app:4");
  workers.grantLease(ox, "job-5", origin(5));
  const database = new Database(path.join(directory, "db.sqlite"));
  for (const [n, lease] of [[1, released.id], [2, lost.id]] as const) database.query("UPDATE worker_leases SET granted_at = ? WHERE id = ?").run(`2026-01-01T00:0${n}:00.000Z`, lease);
  database.query("UPDATE worker_leases SET granted_at = '2026-01-01T00:03:00.000Z' WHERE job_id = 'job-3'").run();
  database.query("UPDATE worker_leases SET granted_at = '2026-01-01T00:04:00.000Z' WHERE job_id IN ('job-4', 'job-5')").run();
  database.close();

  const steps = workers.recentSteps(pi, 20);
  expect(steps.map((step) => [step.origin?.itemId ?? null, step.outcome])).toEqual([[null, "running"], ["app:3", "running"], ["app:2", "lost"], ["app:1", "released"]]);
  expect(steps[3]).toMatchObject({ origin: origin(1), startedAt: "2026-01-01T00:01:00.000Z", finishedAt: expect.any(String) });
  expect(steps[0]!.finishedAt).toBeNull();
  expect(workers.recentSteps(pi, 3)).toEqual(steps.slice(0, 3));
});
