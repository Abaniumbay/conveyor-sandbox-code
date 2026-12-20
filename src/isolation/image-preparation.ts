import type { ImageSettings } from "../config/image-settings";

export type ContainerEngine = "docker" | "podman";
export type HostPlatform = "linux/amd64" | "linux/arm64";

/** The platform this machine runs images for: `linux/amd64` on x64, `linux/arm64` on arm64. */
export function hostPlatform(): HostPlatform {
  if (process.arch === "x64") return "linux/amd64";
  if (process.arch === "arm64") return "linux/arm64";
  throw new Error(`unsupported host architecture ${process.arch}: container images need x64 or arm64`);
}

export interface PrepareImageOptions extends Omit<ImageSettings, "pull"> {
  engine: ContainerEngine;
  pull?: ImageSettings["pull"];
}

async function run(executable: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([executable, ...args], { env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

/**
 * Makes the image present locally for the host platform. Every failure is a thrown setup failure; nothing
 * falls back to Bubblewrap or the host.
 */
export async function prepareImage(options: PrepareImageOptions): Promise<void> {
  const host = hostPlatform();
  if (options.platform !== undefined && options.platform !== host) {
    throw new Error(`image ${options.reference} requires platform ${options.platform} but this host is ${host}`);
  }
  const executable = Bun.which(options.engine, { PATH: process.env.PATH ?? "" });
  if (executable === null) {
    throw new Error(`container engine ${options.engine} is not installed: install ${options.engine} and make it available on PATH`);
  }
  if ((options.pull ?? "missing") === "missing") {
    // Both engines report the local image's platform the same way; an image of another platform counts as absent.
    const present = await run(executable, ["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", options.reference]);
    if (present.code === 0 && present.stdout.trim() === host) return;
  }
  const pulled = await run(executable, ["pull", "--platform", host, options.reference]);
  if (pulled.code !== 0) {
    const detail = pulled.stderr.trim();
    throw new Error(`${options.engine} could not pull image ${options.reference} for platform ${host}${detail ? `: ${detail}` : ""}`);
  }
}
