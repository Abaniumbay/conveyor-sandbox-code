// A run's private files between the two machines: the harness's home and what it writes its result to. Only regular
// files travel, never a link, and each one lands at its own place below a folder the receiving side chose.

import type { Dirent } from "node:fs";
import { chmod, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { isPlainPath } from "../core/paths";
import { inside, MAX_FILE_BYTES } from "./job-protocol";
import { ExchangeError, say, sendFile, type Incoming } from "./messages";
import type { MultiplexedStream } from "./multiplexer";

const MAX_FILES = 10_000;

export type PrivateRoot = "home" | "result";
/** Where each kind of file lies on this machine; a run without a result folder has none. */
export type PrivateRoots = { home: string; result?: string | undefined };
export interface PrivatePath { root: PrivateRoot; path: string }

const fileSchema = z.object({ root: z.enum(["home", "result"]), path: inside, bytes: z.number().int().nonnegative().max(MAX_FILE_BYTES), executable: z.boolean() }).strict();
const entrySchema = z.union([fileSchema, z.object({ end: z.literal(true), skipped: z.number().int().nonnegative() }).strict()]);

/** The regular files at or below a path, by their place below the root; folders that cannot be read are left out. */
async function* regularFiles(root: string, relative: string): AsyncGenerator<string> {
  const info = await lstat(path.join(root, relative)).catch(() => null);
  if (info?.isFile()) yield relative;
  if (!info?.isDirectory()) return;
  const entries: Dirent[] = await readdir(path.join(root, relative), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) yield* regularFiles(root, path.join(relative, entry.name));
}

/** Sends the files at or below `paths`, in this order, as far as they fit; says how many did not. Nothing may change them meanwhile. */
export async function sendPrivateFiles(stream: MultiplexedStream, roots: PrivateRoots, paths: readonly PrivatePath[]): Promise<void> {
  const seen = new Set<string>();
  let left = MAX_FILE_BYTES;
  let skipped = 0;
  for (const { root, path: start } of paths) {
    const directory = roots[root];
    if (directory === undefined || !(await isPlainPath(directory, path.dirname(start)))) continue;
    for await (const relative of regularFiles(directory, start)) {
      const file = path.join(directory, relative);
      if (seen.has(file)) continue;
      seen.add(file);
      const { size, mode } = await lstat(file);
      if (size > left || seen.size - skipped > MAX_FILES || (mode & 0o400) === 0) {
        skipped += 1;
        continue;
      }
      left -= size;
      await say(stream, { root, path: relative, bytes: size, executable: (mode & 0o111) !== 0 });
      await sendFile(stream, file);
    }
  }
  await say(stream, { end: true, skipped });
}

/** Whether a file is one a worker returns for this request: at or below one of the paths, or a visible file of the home. */
export const isReturned = (paths: readonly PrivatePath[]) => (file: PrivatePath): boolean =>
  (file.root === "home" && !file.path.startsWith(".")) || paths.some(({ root, path: start }) => root === file.root && (start === "." || file.path === start || file.path.startsWith(`${start}/`)));

/** Takes the files of the other side into `roots`, replacing those that are there, and fails on one that was not `expected`; returns how many did not fit. Nothing else may write there meanwhile. */
export async function receivePrivateFiles(incoming: Incoming, roots: PrivateRoots, expected: (file: PrivatePath) => boolean = () => true): Promise<number> {
  let left = MAX_FILE_BYTES;
  for (let files = 0; ; files += 1) {
    const entry = await incoming.line(entrySchema);
    if ("end" in entry) return entry.skipped;
    left -= entry.bytes;
    const directory = roots[entry.root];
    if (left < 0 || files >= MAX_FILES || directory === undefined) throw new ExchangeError("the other side sent more private files than allowed");
    if (!expected(entry)) throw new ExchangeError(`the other side sent a private file nobody asked for: ${entry.path}`);
    const file = path.join(directory, entry.path);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await rm(file, { force: true });
    if ((await incoming.file(entry.bytes, file)) === null) await Bun.write(file, "", { mode: 0o600 });
    if (entry.executable) await chmod(file, 0o700);
  }
}

/** Puts received files in their place, replacing those that are there. Both roots lie on the same filesystem. */
export async function placePrivateFiles(received: PrivateRoots, roots: PrivateRoots): Promise<void> {
  for (const root of ["home", "result"] as const) {
    const [from, to] = [received[root], roots[root]];
    if (from === undefined || to === undefined) continue;
    for await (const relative of regularFiles(from, ".")) {
      await mkdir(path.dirname(path.join(to, relative)), { recursive: true, mode: 0o700 });
      await rename(path.join(from, relative), path.join(to, relative));
    }
  }
}
