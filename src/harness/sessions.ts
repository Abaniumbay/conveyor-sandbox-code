// The session records a harness resumes from. The service's copy is the authoritative one; a run whose harness cannot see
// it gets a copy of the one session it resumes, and what the run wrote is taken back when it ends.

import type { Dirent } from "node:fs";
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { isPlainPath, readRegularFile } from "../core/paths";

/** A session above this starts anew. It travels to a worker with the run's other private files, which have twice this together. */
export const MAX_SESSION_BYTES = 32 * 1024 * 1024;

/** Whether a record, by its place below the records' folder, belongs to the session a run resumes. */
export type SessionFilter = (relative: string) => boolean;

/** The regular files below a directory; links are left out. */
export async function sessionFiles(root: string, prefix = ""): Promise<string[]> {
  const entries: Dirent[] = await readdir(path.join(root, prefix), { withFileTypes: true }).catch(() => []);
  const found = await Promise.all(entries.map(async (entry) => {
    const relative = path.join(prefix, entry.name);
    return entry.isDirectory() ? sessionFiles(root, relative) : entry.isFile() ? [relative] : [];
  }));
  return found.flat();
}

/** Copies the records of one session, and of no other, into a run's private directory. */
export async function lendSession(service: string, run: string, belongs: SessionFilter): Promise<void> {
  await mkdir(run, { recursive: true, mode: 0o700 });
  for (const relative of await sessionFiles(service)) if (belongs(relative)) await copy(service, run, relative, "w");
}

/**
 * Takes the records back that a run wrote below `folder` of its private home. The agent could write there: a link in the
 * home is not followed, and a record of another session is never replaced.
 */
export async function returnSessions(home: string, folder: string, service: string, belongs: SessionFilter): Promise<void> {
  const run = path.join(home, folder);
  if (!(await isPlainPath(home, folder))) return;
  for (const relative of await sessionFiles(run)) {
    await copy(run, service, relative, belongs(relative) ? "w" : "wx").catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
  }
}

async function copy(from: string, to: string, relative: string, flag: "w" | "wx"): Promise<void> {
  const content = await readRegularFile(path.join(from, relative));
  if (!content) return;
  const target = path.join(to, relative);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await writeFile(target, content, { mode: 0o600, flag });
}

/** Why a run cannot go on from a session, or null when it can: `isMain` names the record that holds its conversation. */
export async function sessionProblem(service: string, belongs: SessionFilter, isMain: SessionFilter = belongs): Promise<string | null> {
  const records = (await sessionFiles(service)).filter(belongs);
  if (!records.some(isMain)) return "its record is missing";
  let bytes = 0;
  for (const record of records) bytes += (await lstat(path.join(service, record))).size;
  if (bytes > MAX_SESSION_BYTES) return `its record is larger than ${MAX_SESSION_BYTES} bytes`;
  for (const record of records.filter(isMain)) if (!isJsonLines(await readRegularFile(path.join(service, record)))) return "its record is damaged";
  return null;
}

function isJsonLines(content: Buffer | undefined): boolean {
  const lines = (content?.toString("utf8") ?? "").split("\n").filter((line) => line.trim() !== "");
  try {
    for (const line of lines) JSON.parse(line);
    return lines.length > 0;
  } catch {
    return false;
  }
}
