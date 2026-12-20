// A worker's identity: an Ed25519 key pair it generates itself. The coordinator stores only the public key, so nothing
// in its database can act as the worker. A worker proves its key by signing a fresh challenge together with the
// coordinator's address and the purpose, so an answer is worth nothing on another connection, coordinator or message.

import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";

export interface WorkerKey {
  /** Raw public key, base64url. */
  publicKey: string;
  /** PKCS#8 PEM; never leaves the worker. */
  privateKey: string;
}

export function newWorkerKey(): WorkerKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { publicKey: publicKey.export({ format: "jwk" }).x!, privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };
}

export const newNonce = (): string => randomBytes(32).toString("base64url");

/** What is being proven: `join` covers the token's hash, `hello` the worker's id. */
export type ProofPurpose = { join: { token: string } } | { hello: { workerId: string } };

function statement(coordinator: string, nonce: string, purpose: ProofPurpose): Buffer {
  const subject = "join" in purpose ? ["join", hashEnrollmentToken(purpose.join.token)] : ["hello", purpose.hello.workerId];
  return Buffer.from(JSON.stringify(["conveyor-worker", new URL(coordinator).host, nonce, ...subject]));
}

export function signProof(privateKey: string, coordinator: string, nonce: string, purpose: ProofPurpose): string {
  return sign(null, statement(coordinator, nonce, purpose), createPrivateKey(privateKey)).toString("base64url");
}

/** Whether `signature` proves `publicKey` for this challenge; a malformed key or signature proves nothing. */
export function verifyProof(publicKey: string, signature: string, coordinator: string, nonce: string, purpose: ProofPurpose): boolean {
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
    return verify(null, statement(coordinator, nonce, purpose), key, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

/** A new single-use enrollment token; the caller shows it once and stores only its hash. */
export const newEnrollmentToken = (): string => `cvwk_${randomBytes(32).toString("base64url")}`;

export const hashEnrollmentToken = (token: string): string => createHash("sha256").update(token).digest("hex");
