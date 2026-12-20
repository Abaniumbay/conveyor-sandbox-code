import { constants, existsSync, realpathSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";

/**
 * Returns one canonical spelling for a filesystem path.
 *
 * Existing paths are resolved with realpath. For a path a process will create,
 * its deepest existing parent is resolved first, preserving the new suffix.
 */
export function resolveFilesystemPath(value: string): string {
  const suffix: string[] = [];
  let candidate = path.resolve(value);
  while (!existsSync(candidate)) {
    const parent = path.dirname(candidate);
    if (parent === candidate) return candidate;
    suffix.unshift(path.basename(candidate));
    candidate = parent;
  }
  return path.join(realpathSync(candidate), ...suffix);
}

/** Resolves absolute environment values while leaving non-path values unchanged. */
export function resolvePathEnvironment<T extends Record<string, string | undefined>>(environment: T): T {
  const resolved = { ...environment } as T;
  for (const [name, value] of Object.entries(resolved)) {
    if (value && path.isAbsolute(value) && !value.includes(path.delimiter)) {
      resolved[name as keyof T] = resolveFilesystemPath(value) as T[keyof T];
    }
  }
  return resolved;
}

/** Reads a regular file without following a final symlink; anything else yields undefined. */
export async function readRegularFile(file: string): Promise<Buffer | undefined> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!(await handle.stat()).isFile()) return undefined;
    return await handle.readFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") return undefined;
    throw error;
  } finally {
    await handle?.close();
  }
}

/** Whether a path and every folder on the way to it below `root` are real folders: whoever can write there could have put a link in place of any. */
export async function isPlainPath(root: string, relative: string): Promise<boolean> {
  let folder = root;
  for (const part of path.normalize(relative).split(path.sep)) {
    folder = path.join(folder, part);
    if (!(await lstat(folder).catch(() => null))?.isDirectory()) return false;
  }
  return true;
}
