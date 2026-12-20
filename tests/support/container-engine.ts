import { hostPlatform } from "../../src/isolation/image-preparation";

/** The small shell image the real-runtime checks start; load any busybox image and tag it so for the engine. */
export const TEST_IMAGE = "conveyor-test-busybox:local";
export const REAL_ENGINES = ["podman", "docker"] as const;

/** Why this engine cannot run the real checks here, or null when it can. */
export function unusableReason(engine: (typeof REAL_ENGINES)[number]): string | null {
  if (process.getuid?.() === 0) return "the service runs as root";
  if (Bun.which(engine) === null) return `${engine} is not installed`;
  const probe = (args: string[]) => Bun.spawnSync([engine, ...args], { stdout: "pipe", stderr: "ignore" });
  const info = probe(["info", "--format", engine === "docker" ? "{{json .SecurityOptions}}" : "{{.Host.Security.Rootless}}"]);
  if (info.exitCode !== 0) return `${engine} is not usable by this user (info failed)`;
  const text = info.stdout.toString();
  if (engine === "docker" && /name=(rootless|userns)/.test(text)) return "docker runs rootless or with user-namespace remapping, which a step refuses";
  if (engine === "podman" && text.trim() !== "true") return "podman is not rootless here";
  const image = probe(["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", TEST_IMAGE]);
  if (image.exitCode !== 0) return `no local image ${TEST_IMAGE} (tag a small shell image with it)`;
  if (image.stdout.toString().trim() !== hostPlatform()) return `the local image ${TEST_IMAGE} is not for ${hostPlatform()}`;
  return null;
}
