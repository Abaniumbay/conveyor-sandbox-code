// The package cache of a repository's containerized steps (#856): one named volume per repository, mounted
// writable at the repository's configured target. The name comes from the repository id alone.

import { createHash } from "node:crypto";

import type { ContainerVolume } from "./container-launch";
import { runEngine } from "./container-launch";

/** A volume name valid for Docker and Podman, distinct for every repository id (the id is hashed, never sanitised). */
export function packageCacheVolumeName(repositoryId: string): string {
  return `conveyor-cache-${createHash("sha256").update(repositoryId).digest("hex")}`;
}

/** The named-volume mount of a repository's package cache. */
export function packageCacheMount(repositoryId: string, target: string): ContainerVolume {
  return { volume: packageCacheVolumeName(repositoryId), target };
}

/**
 * A fresh Docker volume is owned by root, so the service user could not write to it. Before the first use
 * (and harmlessly after) a short container hands the cache folder to the service user; the script never runs as root.
 * Rootless Podman gives a fresh volume to the container's user itself.
 */
export async function prepareCacheVolume(
  run: { executable: string; engine: "docker" | "podman"; env: Record<string, string>; timeoutMs: number },
  volume: ContainerVolume,
  image: { reference: string; platform: string },
  user: { uid: number; gid: number },
): Promise<void> {
  if (run.engine !== "docker") return;
  const result = await runEngine(run.executable, [
    "run", "--rm", "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "CHOWN", "--security-opt", "no-new-privileges",
    "--platform", image.platform, "--pull", "never", "--network", "none", "--entrypoint", "",
    "--volume", `${volume.volume}:${volume.target}`, image.reference, "chown", `${user.uid}:${user.gid}`, volume.target,
  ], run.env, run.timeoutMs);
  if (result.code !== 0) {
    throw new Error(`the package cache volume ${volume.volume} could not be prepared for the service user${result.timedOut ? ` within ${run.timeoutMs}ms` : ""}: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
}
