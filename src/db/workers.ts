// The workers of this installation: their enrollment, identity (the public key only), presence and the leases that say
// which worker runs which job.

import { randomUUID } from "node:crypto";
import type { Database } from "bun:sqlite";

import { workerFactsSchema, type WorkerFacts } from "../worker/protocol";
import { eventLog } from "./event-log";

export type WorkerPresence = "connected" | "draining" | "lost";

export interface WorkerRecord {
  id: string;
  name: string;
  publicKey: string;
  joinedAt: string;
  revokedAt: string | null;
  presence: WorkerPresence;
  presenceAt: string;
  /** Since when an operator lets it take no new jobs; null when it may. */
  drainedAt: string | null;
  /** What it said at its last handshake; null before the first. */
  facts: WorkerFacts | null;
}

/** The step a job runs. */
export interface JobOrigin {
  repositoryId: string;
  itemId: string;
  stageId: string;
  stepId: string;
}

/** A job of an item, also one that ended, with the name of the worker that had it. */
export interface ItemJob {
  id: string;
  worker: string;
  stageId: string;
  stepId: string;
  startedAt: string;
  finishedAt: string | null;
  /** The worker was lost with the job. */
  lost: boolean;
}

/** A step a worker ran, also one that ended. The origin is null where the item was forgotten. */
export interface WorkerStep {
  origin: JobOrigin | null;
  startedAt: string;
  finishedAt: string | null;
  outcome: "released" | "lost" | "running";
}

export interface WorkerLease {
  id: string;
  workerId: string;
  jobId: string;
  grantedAt: string;
  origin: JobOrigin | null;
}

interface WorkerRow {
  id: string; name: string; public_key: string; joined_at: string; revoked_at: string | null;
  presence: WorkerPresence; presence_at: string; drained_at: string | null; facts_json: string | null;
}
interface LeaseRow {
  id: string; worker_id: string; job_id: string; granted_at: string;
  repository_id: string | null; item_id: string | null; stage_id: string | null; step_id: string | null;
}

const workerOf = (row: WorkerRow): WorkerRecord => ({
  id: row.id, name: row.name, publicKey: row.public_key, joinedAt: row.joined_at, revokedAt: row.revoked_at,
  presence: row.presence, presenceAt: row.presence_at, drainedAt: row.drained_at, facts: row.facts_json ? workerFactsSchema.parse(JSON.parse(row.facts_json)) : null,
});
const leaseOf = (row: LeaseRow): WorkerLease => ({
  id: row.id, workerId: row.worker_id, jobId: row.job_id, grantedAt: row.granted_at,
  origin: row.repository_id === null || row.item_id === null || row.stage_id === null || row.step_id === null
    ? null
    : { repositoryId: row.repository_id, itemId: row.item_id, stageId: row.stage_id, stepId: row.step_id },
});
const now = () => new Date().toISOString();

export class Workers {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  /** Records a single-use token for a worker of this name; false when a worker already has the name. */
  createEnrollment(name: string, tokenHash: string, expiresAt: string): boolean {
    return this.#db.transaction(() => {
      if (this.#db.query("SELECT 1 FROM workers WHERE name = ? AND revoked_at IS NULL").get(name)) return false;
      // A newer token for the name replaces the one that was not used.
      this.#db.query("DELETE FROM worker_enrollments WHERE name = ? AND used_at IS NULL").run(name);
      this.#db.query("INSERT INTO worker_enrollments (token_hash, name, created_at, expires_at) VALUES (?, ?, ?, ?)").run(tokenHash, name, now(), expiresAt);
      eventLog(this.#db).append("worker.enrollmentCreated", { name, expiresAt });
      return true;
    })();
  }

  /** Uses a token once to register a worker's key; null when the token is unknown, used or expired, or the key is known. */
  join(tokenHash: string, publicKey: string): WorkerRecord | null {
    return this.#db.transaction(() => {
      const at = now();
      const enrollment = this.#db.query("SELECT name FROM worker_enrollments WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?").get(tokenHash, at) as { name: string } | null;
      if (!enrollment || this.#db.query("SELECT 1 FROM workers WHERE public_key = ?").get(publicKey)) return null;
      const id = randomUUID();
      this.#db.query("UPDATE worker_enrollments SET used_at = ? WHERE token_hash = ?").run(at, tokenHash);
      this.#db.query("INSERT INTO workers (id, name, public_key, joined_at, presence, presence_at) VALUES (?, ?, ?, ?, 'lost', ?)").run(id, enrollment.name, publicKey, at, at);
      eventLog(this.#db).append("worker.joined", { workerId: id, name: enrollment.name });
      return this.get(id);
    })();
  }

  get(id: string): WorkerRecord | null {
    const row = this.#db.query("SELECT * FROM workers WHERE id = ?").get(id) as WorkerRow | null;
    return row && workerOf(row);
  }

  /** Every worker that was not revoked, by name. */
  list(): WorkerRecord[] {
    return (this.#db.query("SELECT * FROM workers WHERE revoked_at IS NULL ORDER BY name").all() as WorkerRow[]).map(workerOf);
  }

  /** Revokes a worker for good; false when it does not exist or was already revoked. Its leases end when they run out. */
  revoke(id: string): boolean {
    return this.#db.transaction(() => {
      if (this.#db.query("UPDATE workers SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(now(), id).changes === 0) return false;
      eventLog(this.#db).append("worker.revoked", { workerId: id });
      return true;
    })();
  }

  /** Lets a worker finish its jobs and take no new ones, or take them again; false when nothing changed. */
  setDrained(id: string, drained: boolean): boolean {
    return this.#db.transaction(() => {
      const changed = drained
        ? this.#db.query("UPDATE workers SET drained_at = ? WHERE id = ? AND revoked_at IS NULL AND drained_at IS NULL").run(now(), id)
        : this.#db.query("UPDATE workers SET drained_at = NULL WHERE id = ? AND revoked_at IS NULL AND drained_at IS NOT NULL").run(id);
      if (changed.changes === 0) return false;
      eventLog(this.#db).append("worker.drainChanged", { workerId: id, drained });
      return true;
    })();
  }

  setPresence(id: string, presence: WorkerPresence, facts?: WorkerFacts): void {
    this.#db.transaction(() => {
      if (facts) this.#db.query("UPDATE workers SET facts_json = ? WHERE id = ?").run(JSON.stringify(facts), id);
      const changed = this.#db.query("UPDATE workers SET presence = ?, presence_at = ? WHERE id = ? AND presence <> ?").run(presence, now(), id, presence);
      if (changed.changes > 0) eventLog(this.#db).append("worker.presenceChanged", { workerId: id, presence });
    })();
  }

  /** Gives a worker a job; null when another lease on the job is still active. */
  grantLease(workerId: string, jobId: string, origin: JobOrigin | null = null): WorkerLease | null {
    return this.#db.transaction(() => {
      if (this.#db.query("SELECT 1 FROM worker_leases WHERE job_id = ? AND ended_at IS NULL").get(jobId)) return null;
      const lease: WorkerLease = { id: randomUUID(), workerId, jobId, grantedAt: now(), origin };
      this.#db.query("INSERT INTO worker_leases (id, worker_id, job_id, granted_at, repository_id, item_id, stage_id, step_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(lease.id, workerId, jobId, lease.grantedAt, origin?.repositoryId ?? null, origin?.itemId ?? null, origin?.stageId ?? null, origin?.stepId ?? null);
      eventLog(this.#db).append("worker.leaseGranted", { workerId, leaseId: lease.id, jobId });
      return lease;
    })();
  }

  /** Whether the worker ever had a job of the repository. */
  hasRun(workerId: string, repositoryId: string): boolean {
    return this.#db.query("SELECT 1 FROM worker_leases WHERE repository_id = ? AND worker_id = ? LIMIT 1").get(repositoryId, workerId) !== null;
  }

  /** The item's latest jobs on workers, the newest first. */
  itemJobs(itemId: string, limit: number): ItemJob[] {
    const rows = this.#db.query(`
      SELECT lease.id, worker.name AS worker, lease.stage_id AS stageId, lease.step_id AS stepId, lease.granted_at AS startedAt, lease.ended_at AS finishedAt, lease.outcome
      FROM worker_leases lease JOIN workers worker ON worker.id = lease.worker_id
      WHERE lease.item_id = ? ORDER BY lease.granted_at DESC, lease.id LIMIT ?`).all(itemId, limit) as (Omit<ItemJob, "lost"> & { outcome: string | null })[];
    return rows.map(({ outcome, ...job }) => ({ ...job, lost: outcome === "lost" }));
  }

  /** The latest steps a worker ran, the newest start first. */
  recentSteps(workerId: string, limit: number): WorkerStep[] {
    const rows = this.#db.query(`
      SELECT repository_id AS repositoryId, item_id AS itemId, stage_id AS stageId, step_id AS stepId, granted_at AS startedAt, ended_at AS finishedAt, outcome
      FROM worker_leases WHERE worker_id = ? ORDER BY granted_at DESC, id LIMIT ?`).all(workerId, limit) as
      (JobOrigin & { startedAt: string; finishedAt: string | null; outcome: string | null })[];
    return rows.map(({ repositoryId, itemId, stageId, stepId, startedAt, finishedAt, outcome }) => ({
      origin: repositoryId === null || itemId === null || stageId === null || stepId === null ? null : { repositoryId, itemId, stageId, stepId },
      startedAt, finishedAt, outcome: finishedAt === null ? "running" : outcome === "lost" ? "lost" : "released",
    }));
  }

  /** Drops what the item's jobs were. The leases stay: a worker may still hold one. */
  forgetItem(itemId: string): void {
    this.#db.query("UPDATE worker_leases SET repository_id = NULL, item_id = NULL, stage_id = NULL, step_id = NULL WHERE item_id = ?").run(itemId);
  }

  activeLeases(workerId?: string): WorkerLease[] {
    const rows = workerId === undefined
      ? this.#db.query("SELECT * FROM worker_leases WHERE ended_at IS NULL ORDER BY granted_at, id").all()
      : this.#db.query("SELECT * FROM worker_leases WHERE worker_id = ? AND ended_at IS NULL ORDER BY granted_at, id").all(workerId);
    return (rows as LeaseRow[]).map(leaseOf);
  }

  /** Ends a worker's active lease; false when it has none with this id. */
  endLease(workerId: string, leaseId: string, outcome: "released" | "lost"): boolean {
    return this.#db.transaction(() => {
      const row = this.#db.query("SELECT * FROM worker_leases WHERE id = ? AND worker_id = ? AND ended_at IS NULL").get(leaseId, workerId) as LeaseRow | null;
      if (!row) return false;
      this.#db.query("UPDATE worker_leases SET ended_at = ?, outcome = ? WHERE id = ?").run(now(), outcome, leaseId);
      eventLog(this.#db).append("worker.leaseEnded", { workerId, leaseId, jobId: row.job_id, outcome });
      return true;
    })();
  }
}
