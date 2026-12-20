/**
 * Undoes migration 49 (event class, source and cause). A test that simulates a database from before it,
 * by deleting newer migration records while keeping the events table, runs this first so the
 * migration can apply again.
 */
export const UNDO_EVENT_CLASSES =
  "DROP INDEX events_causation; DROP INDEX events_class_occurred_at; ALTER TABLE events DROP COLUMN class; ALTER TABLE events DROP COLUMN source; ALTER TABLE events DROP COLUMN causation_seq;";

/** Undoes migration 52 (head-bound manual gate receipts). */
export const UNDO_HEAD_APPROVALS = "DROP TABLE worker_leases; DROP TABLE worker_enrollments; DROP TABLE workers; DROP TABLE manual_gate_head_approvals;";
