import { describe, expect, test } from "bun:test";

import { newNonce, newWorkerKey, signProof, verifyProof } from "../../src/worker/identity";
import { coordinatorMessageSchema, MAX_CONTROL_BYTES, parseControl, WorkerProtocolError, workerMessageSchema } from "../../src/worker/protocol";

const COORDINATOR = "wss://workers.example.com/worker";

describe("a worker's proof of its key", () => {
  const key = newWorkerKey();
  const nonce = newNonce();
  const hello = { hello: { workerId: "w1" } };
  const signature = signProof(key.privateKey, COORDINATOR, nonce, hello);

  test("holds for its own challenge, coordinator and worker", () => {
    expect(verifyProof(key.publicKey, signature, COORDINATOR, nonce, hello)).toBe(true);
  });

  test("is worth nothing with another challenge, coordinator, worker, purpose or key", () => {
    expect(verifyProof(key.publicKey, signature, COORDINATOR, newNonce(), hello)).toBe(false);
    expect(verifyProof(key.publicKey, signature, "wss://other.example.com/worker", nonce, hello)).toBe(false);
    expect(verifyProof(key.publicKey, signature, COORDINATOR, nonce, { hello: { workerId: "w2" } })).toBe(false);
    expect(verifyProof(key.publicKey, signature, COORDINATOR, nonce, { join: { token: "w1" } })).toBe(false);
    expect(verifyProof(newWorkerKey().publicKey, signature, COORDINATOR, nonce, hello)).toBe(false);
  });

  test("a malformed key or signature is refused without an error", () => {
    expect(verifyProof("not-a-key", signature, COORDINATOR, nonce, hello)).toBe(false);
    expect(verifyProof(key.publicKey, "", COORDINATOR, nonce, hello)).toBe(false);
  });
});

describe("control messages", () => {
  test("an unknown type, an extra field, bad JSON and an oversized message are protocol errors", () => {
    for (const frame of ['{"type":"shell"}', '{"type":"released","leaseId":"l","extra":1}', "{", JSON.stringify({ type: "released", leaseId: "x".repeat(MAX_CONTROL_BYTES) })]) {
      expect(() => parseControl(workerMessageSchema, frame)).toThrow(WorkerProtocolError);
    }
  });

  test("an error never repeats what was received", () => {
    const error = (() => { try { parseControl(workerMessageSchema, '{"type":"join","token":"cvwk_secret","publicKey":"NOT VALID"}'); } catch (caught) { return String(caught); } return ""; })();
    expect(error).toContain("publicKey");
    expect(error).not.toContain("secret");
  });

  test("a valid message is read", () => {
    expect(parseControl(coordinatorMessageSchema, '{"type":"stop","leaseId":"l1"}')).toEqual({ type: "stop", leaseId: "l1" });
  });
});
