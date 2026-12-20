// How code travels over a worker's connection: one stream out before a job, one back after it. Each side first says in
// one line what follows, then sends the bundle.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { z } from "zod";

import { acceptResult, COMMIT_ID, CodeTransferError, packOrigin, packWorkspace, TRANSFER_ID, type SentCode } from "../workspace/transfer";
import { answer, Incoming, say, sendFile } from "./messages";
import type { MultiplexedStream } from "./multiplexer";
import type { OriginRef, WorkerRepositories } from "./repositories";

export const SEND_CODE = "code.send";
export const RETURN_CODE = "code.return";
export const SEND_ORIGIN = "code.origin";

const commit = z.string().regex(COMMIT_ID);
const bytes = z.number().int().nonnegative();
const jobId = z.string().regex(TRANSFER_ID);
const offerSchema = z.object({ job: jobId, repository: z.string().min(1).max(500) }).strict();
const haveSchema = z.object({ have: z.array(commit).max(1_000) }).strict();
const origin = { base: z.object({ branch: z.string(), commit }).strict(), published: commit.nullable() };
const originSchema = z.object({ origin: z.object(origin).strict(), bytes }).strict();
const returnSchema = z.object({ job: jobId, head: commit, files: z.boolean() }).strict();
const codeSchema = z.object({
  code: z.object({ branch: z.string(), head: commit, ...origin, snapshot: commit.nullable(), excludes: z.string() }).strict(),
  bytes,
}).strict();
const readySchema = z.object({ ready: z.literal(true) }).strict();
const returnedSchema = z.object({ code: z.object({ head: commit, snapshot: commit.nullable() }).strict(), bytes }).strict();

/** What the coordinator remembers of a job's code until it comes back. */
export interface CodeReceipt {
  job: string;
  workspace: string;
  branch: string;
  head: string;
  tree: string;
}

async function withScratch<T>(operation: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = await mkdtemp(path.join(tmpdir(), "conveyor-transfer-"));
  try {
    return await operation(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const sizeOf = (file: string | null) => (file ? Bun.file(file).size : 0);

/** Coordinator: sends a worktree's branch and uncommitted files for a job, without what the worker already has. */
export function sendCode(stream: MultiplexedStream, input: { job: string; repository: string; workspace: string; branch: string; baseBranch: string }): Promise<CodeReceipt & { sentBytes: number }> {
  return withScratch(async (scratch) => {
    const { job, workspace, branch, baseBranch } = input;
    try {
      const incoming = new Incoming(stream);
      await say(stream, { job, repository: input.repository });
      const { have } = await incoming.line(haveSchema);
      const { code, tree, bundle } = await packWorkspace({ id: job, workspace, branch, baseBranch, have, scratch });
      await say(stream, { code, bytes: sizeOf(bundle) });
      await sendFile(stream, bundle);
      await stream.end();
      await incoming.line(readySchema);
      return { job, workspace, branch, head: code.head, tree, sentBytes: sizeOf(bundle) };
    } catch (error) {
      stream.reset();
      throw error;
    }
  });
}

/** Coordinator: tells a running job what the worktree now knows of origin, after a fetch or a push. */
export function sendOrigin(stream: MultiplexedStream, input: { job: string; workspace: string; branch: string; baseBranch: string }): Promise<void> {
  return withScratch(async (scratch) => {
    try {
      const incoming = new Incoming(stream);
      await say(stream, { job: input.job });
      const { have } = await incoming.line(haveSchema);
      const { origin, bundle } = await packOrigin({ ...input, id: input.job, have, scratch });
      await say(stream, { origin, bytes: sizeOf(bundle) });
      await sendFile(stream, bundle);
      await stream.end();
      await incoming.line(readySchema);
    } catch (error) {
      stream.reset();
      throw error;
    }
  });
}

/**
 * Coordinator: takes a job's result back, and updates the worktree only when all of it is acceptable. Without `files`
 * only the commits come, which a job may be asked for while it runs. Returns the receipt for the next time.
 */
export function receiveCode(stream: MultiplexedStream, sent: CodeReceipt, options: { maxBytes: number; files?: boolean; rewrites?: boolean }): Promise<CodeReceipt> {
  return withScratch(async (scratch) => {
    try {
      const incoming = new Incoming(stream);
      await say(stream, { job: sent.job, head: sent.head, files: options.files ?? true });
      await stream.end();
      const { code, bytes: size } = await incoming.line(returnedSchema);
      if (size > options.maxBytes) throw new CodeTransferError(`the returned bundle has ${size} bytes; the limit is ${options.maxBytes}`);
      const bundle = await incoming.file(size, path.join(scratch, "bundle"));
      const now = await acceptResult({ id: sent.job, workspace: sent.workspace, branch: sent.branch, sent, returned: code, rewrites: options.rewrites ?? false, bundle, scratch });
      return { ...sent, ...now };
    } catch (error) {
      stream.reset();
      throw error;
    }
  });
}

/** Called with the job a stream is about, before anything is done for it; throws when the worker does not have it. */
type Claim = (job: string) => void;
/** Sets the refs of origin in a running job's repository. */
type SetOrigin = (job: string, refs: OriginRef[]) => Promise<void>;

async function takeJob(stream: MultiplexedStream, incoming: Incoming, repositories: WorkerRepositories, scratch: string, claim: Claim): Promise<void> {
  const offer = await incoming.line(offerSchema);
  claim(offer.job);
  await say(stream, { have: await repositories.have(offer.repository) });
  const { code, bytes: size }: { code: SentCode; bytes: number } = await incoming.line(codeSchema);
  await repositories.start(offer.job, offer.repository, code, await incoming.file(size, path.join(scratch, "bundle")));
  await say(stream, { ready: true });
}

async function returnJob(stream: MultiplexedStream, incoming: Incoming, repositories: WorkerRepositories, scratch: string, claim: Claim): Promise<void> {
  const { job, head, files } = await incoming.line(returnSchema);
  claim(job);
  const { code, bundle } = await repositories.pack(job, { have: [head], files, scratch });
  await say(stream, { code, bytes: sizeOf(bundle) });
  await sendFile(stream, bundle);
}

const takeOrigin = (setOrigin: SetOrigin) => async (stream: MultiplexedStream, incoming: Incoming, repositories: WorkerRepositories, scratch: string, claim: Claim): Promise<void> => {
  const { job } = await incoming.line(z.object({ job: jobId }).strict());
  claim(job);
  await say(stream, { have: await repositories.haveFor(job) });
  const { origin, bytes: size } = await incoming.line(originSchema);
  await setOrigin(job, await repositories.addOrigin(job, origin, await incoming.file(size, path.join(scratch, "bundle"))));
  await say(stream, { ready: true });
};

/** Worker: answers a code stream; false when the stream is for something else. */
export async function serveCode(stream: MultiplexedStream, repositories: WorkerRepositories, claim: Claim = () => {}, setOrigin: SetOrigin = () => Promise.reject(new Error("the job does not run here"))): Promise<boolean> {
  const serve = { [SEND_CODE]: takeJob, [RETURN_CODE]: returnJob, [SEND_ORIGIN]: takeOrigin(setOrigin) }[stream.label];
  if (!serve) return false;
  await withScratch((scratch) => answer(stream, (incoming) => serve(stream, incoming, repositories, scratch, claim)));
  return true;
}
