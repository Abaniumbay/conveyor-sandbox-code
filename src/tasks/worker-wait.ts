import { WORKERS_TOPIC } from "../events/topics";
import type { NoWorkerError } from "../execution/types";
import { pending, type TaskResult } from "./contract";

/** Looks again this often for a worker, beside the events that say when to. */
const WORKER_POLL_MS = 60_000;

/** Nothing was started: the item gives its place up and looks again when a worker connects or finishes a job. */
export const waitForWorker = (error: NoWorkerError): TaskResult =>
  pending(`Waiting for a worker: ${error.message}`, { unlimited: true, after: WORKER_POLL_MS, waitFor: { topics: [WORKERS_TOPIC], kind: "default" } });
