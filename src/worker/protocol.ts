// What a worker and the coordinator say to each other over their one connection. Control messages are JSON text
// frames; job input, output and code travel as binary frames of multiplexed streams (`multiplexer.ts`). Both sides
// validate everything they receive: the other end is another machine.

import { z } from "zod";

/**
 * Raised whenever an older peer could misread a message; the handshake refuses a different one. The messages up to that
 * refusal (`challenge`, `refused` and the `facts.protocol` of `hello`) never change: with them a worker of any version
 * learns which release to install.
 */
export const WORKER_PROTOCOL_VERSION = 4;

/** The only path the worker endpoint serves. */
export const WORKER_PATH = "/worker";

/** Either side gives a connection up after this many silent heartbeats. */
export const MISSED_HEARTBEATS = 3;

/** The address to dial. Anything but this machine itself must be encrypted: jobs carry code and prompts. */
export function coordinatorUrl(value: string): string {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "wss:" && !(url.protocol === "ws:" && local)) throw new Error("the coordinator's address must start with wss://");
  return url.href;
}

/** A control message longer than this is a protocol violation. */
export const MAX_CONTROL_BYTES = 64 * 1024;

const id = z.string().min(1).max(100);
const text = (max: number) => z.string().min(1).max(max);
/** An Ed25519 public key or signature, base64url. */
const encoded = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/);

/** The name an operator gives a worker when enrolling it. */
export const WORKER_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** What a worker says about itself in each handshake. */
export const workerFactsSchema = z.object({
  protocol: z.number().int().positive(),
  version: text(100),
  architecture: z.enum(["arm64", "x64"]),
  /** How many jobs it takes at once. */
  slots: z.number().int().min(1).max(64),
  /** What one job can have at most: bytes of memory and CPUs; absent when the machine cannot limit a container to it. */
  memory: z.number().int().positive().optional(),
  cpus: z.number().positive().optional(),
  /** The container engine and its version; null when none works. */
  engine: z.object({ name: text(40), version: text(100) }).strict().nullable(),
  /** The installed harnesses and their versions, by harness type. */
  harnesses: z.record(text(40), text(100)),
}).strict();
export type WorkerFacts = z.output<typeof workerFactsSchema>;

/** What one line of a worker's log may take. */
export const MAX_LOG_MESSAGE = 500;
export const MAX_LOG_DETAILS = 4_000;

export const workerMessageSchema = z.discriminatedUnion("type", [
  /** Uses an enrollment token, once, to register the worker's own key. */
  z.object({ type: z.literal("join"), token: text(200), publicKey: encoded, signature: encoded }).strict(),
  /** Proves the registered key; `leases` are the jobs still running here. */
  z.object({ type: z.literal("hello"), workerId: id, signature: encoded, facts: workerFactsSchema, draining: z.boolean(), leases: z.array(id).max(64) }).strict(),
  z.object({ type: z.literal("heartbeat"), sequence: z.number().int().nonnegative(), draining: z.boolean() }).strict(),
  /** The job of this lease ended, or was stopped, and nothing of it runs here any more. */
  z.object({ type: z.literal("released"), leaseId: id }).strict(),
  /** A warning or an error of the worker itself, for the coordinator's log; `at` is when it happened. */
  z.object({ type: z.literal("log"), level: z.enum(["warn", "error"]), at: z.iso.datetime(), message: text(MAX_LOG_MESSAGE), details: z.string().max(MAX_LOG_DETAILS) }).strict(),
]);
export type WorkerMessage = z.output<typeof workerMessageSchema>;

export const REFUSALS = ["token", "identity", "revoked", "protocol"] as const;

export const coordinatorMessageSchema = z.discriminatedUnion("type", [
  /** The first message of every connection: what the worker has to sign. */
  z.object({ type: z.literal("challenge"), nonce: encoded }).strict(),
  z.object({ type: z.literal("joined"), workerId: id }).strict(),
  /**
   * The handshake succeeded. Of the leases the worker reported, `keep` go on; it stops every other job. It keeps the
   * code and caches of `repositories` only, and follows the coordinator's `version`.
   */
  z.object({
    type: z.literal("welcome"), version: text(100), heartbeatMs: z.number().int().positive(), leaseMs: z.number().int().positive(),
    keep: z.array(id).max(64), repositories: z.array(text(200)).max(200),
  }).strict(),
  /** The connection closes after this; `reason` says what to do about it, `version` is the coordinator's. */
  z.object({ type: z.literal("refused"), code: z.enum(REFUSALS), reason: text(1_000), version: text(100) }).strict(),
  /**
   * Answers a heartbeat: every lease the worker holds is renewed from the moment it sent that heartbeat. `jobs` are the
   * leases it has, also those whose job has not reached it yet.
   */
  z.object({ type: z.literal("renewed"), sequence: z.number().int().nonnegative(), jobs: z.number().int().nonnegative() }).strict(),
  /** Stop this job: its lease is no longer the worker's. */
  z.object({ type: z.literal("stop"), leaseId: id }).strict(),
]);
export type CoordinatorMessage = z.output<typeof coordinatorMessageSchema>;

/** The other side broke the protocol; the connection is closed. */
export class WorkerProtocolError extends Error {}

/** Reads one control message, or throws a `WorkerProtocolError` that never repeats what was received. */
export function parseControl<S extends z.ZodType>(schema: S, frame: string): z.output<S> {
  if (Buffer.byteLength(frame) > MAX_CONTROL_BYTES) throw new WorkerProtocolError("a control message is too long");
  let value: unknown;
  try {
    value = JSON.parse(frame);
  } catch {
    throw new WorkerProtocolError("a control message is not JSON");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new WorkerProtocolError(`a control message is not valid: ${parsed.error.issues[0]?.path.join(".") || "type"}`);
  return parsed.data;
}
