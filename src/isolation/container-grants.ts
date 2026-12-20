// The host paths a containerized script step is granted (#854): `writableRoots` read-write, `toolchainPaths`
// and `readableFiles` read-only, each at its own path inside the container. They pass the guards of the
// Bubblewrap launch (`scriptGrantGuards`), so a grant it refuses is refused here with the same message.

import { existsSync } from "node:fs";
import path from "node:path";

import { resolveFilesystemPath } from "../core/paths";
import { CONTAINER_WORKSPACE, type ContainerMount } from "./container-launch";
import { checkToolchainPath } from "./sandbox";
import { scriptGrantGuards } from "./script-filesystem";

export interface ContainerGrants {
  /** The working folder, canonical. */
  folder: string;
  writableRoots: readonly string[];
  toolchainPaths: readonly string[];
  /** Absolute declared files. */
  readableFiles: readonly string[];
  protectedLocations: readonly string[];
  configurationFolders: readonly string[];
}

/** The bind mounts of the declared grants. Throws the Bubblewrap launch's setup failure for a grant it would refuse. */
export function containerGrantMounts(grants: ContainerGrants): ContainerMount[] {
  const { folder } = grants;
  const { directory, file } = scriptGrantGuards(grants);
  const mounts = new Map<string, ContainerMount>();
  const add = (source: string, target: string, readOnly: boolean) => {
    if (!mounts.has(target)) mounts.set(target, { source, target, readOnly });
  };

  const files = grants.readableFiles.map((declared) => file("declared file", declared));
  // The working folder is already mounted; a root that does not exist is skipped, as it is for Bubblewrap.
  const writable = grants.writableRoots
    .filter((declared) => existsSync(declared))
    .map((declared) => (resolveFilesystemPath(declared) === folder ? undefined : directory("writable root", declared, true)))
    .filter((real): real is string => real !== undefined);
  // The run's own material: the working folder and the writable roots (home and scratch lie under protected state).
  const toolchain = grants.toolchainPaths.map((declared) => {
    directory("toolchain path", declared);
    return checkToolchainPath(declared, [folder, ...writable]);
  });

  for (const real of writable) add(real, real, false);
  for (const real of toolchain) add(real, real, true);
  for (const real of files) {
    // Inside the working folder a file is read-only at its /workspace path, where the script sees it.
    add(real, real.startsWith(`${folder}/`) ? path.posix.join(CONTAINER_WORKSPACE, real.slice(folder.length + 1)) : real, true);
  }
  return [...mounts.values()];
}
