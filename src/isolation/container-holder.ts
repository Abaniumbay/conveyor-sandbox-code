// The holder of a containerized run's network: a small container with no network of its own whose bridge turns
// the run's host Unix sockets into loopback ports in its network namespace. A run's container joins that
// namespace (`--network container:<holder>`), so its only routes are those ports.
//
// The holder runs the run's own image, which is already local, with Conveyor's executable mounted read-only: the
// run's container, and the image the repository chose, gain no Conveyor tooling, but the holder needs an
// executable that runs in that image (a glibc image for the packaged Bun).

import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath } from "../core/paths";
import { BRIDGE_READY } from "./bridge";
import { NETWORK_HOLDER_PREFIX, removeContainer, renderContainerArgv, type ContainerMount } from "./container-launch";
import type { ContainerEngine } from "./image-preparation";
import { confinedBridgeCommand } from "./sandbox";

/** Where the holder sees Conveyor's executable. */
const HOLDER_EXECUTABLE = "/conveyor-bridge";

export interface HolderOptions {
  /** The run's private network directory: the holder's environment file lies in it and it is mounted read-only. */
  directory: string;
  /** The loopback ports the holder listens on and the host sockets they reach. */
  forwards: readonly { port: number; socket: string }[];
  /** Forwarded sockets outside `directory`: each is mounted read-only at its own path in the holder. */
  extraSockets?: readonly string[];
  /** Ends the wait for the holder when the run is interrupted. */
  signal?: AbortSignal | undefined;
  engine: {
    engine: ContainerEngine;
    ociRuntime?: string | undefined;
    /** Marks the holder as its starter's own. */
    owner?: string | undefined;
    /** The engine client's executable and the environment it runs with. */
    executable: string;
    env: Record<string, string>;
    /** The already prepared image and platform the holder starts from. */
    image: string;
    platform: string;
    user: { uid: number; gid: number };
    /** Bounds each engine call that removes the holder. */
    timeoutMs: number;
    /** Bounds the wait for the holder to start and listen. */
    readyTimeoutMs: number;
  };
}

export interface Holder {
  /** The container the run's container joins. */
  name: string;
  /** Removes the holder; safe to call more than once. */
  close(): Promise<void>;
}

/** Reads the holder's output until it says it is ready; rejects when it exits or stays silent for `timeoutMs`. */
async function awaitReady(child: Bun.Subprocess<"pipe", "pipe", "pipe">, timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  const failure = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`did not start listening within ${timeoutMs}ms`)), timeoutMs); });
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    if (!signal) return;
    onAbort = () => reject(new Error("was interrupted before it was ready"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  const ready = (async () => {
    const decoder = new TextDecoder();
    let seen = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        const reason = (await failure).trim();
        throw new Error(`exited before it was ready (exit ${await child.exited})${reason ? `: ${reason.split("\n").slice(-5).join(" ")}` : ""}`);
      }
      seen += decoder.decode(chunk.value, { stream: true });
      if (seen.includes(BRIDGE_READY)) return;
    }
  })();
  try {
    await Promise.race([ready, timeout, aborted]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

/**
 * Starts the holder and waits until it listens. Throws when it cannot be started; nothing is then left running.
 */
export async function startHolder(options: HolderOptions): Promise<Holder> {
  const { engine } = options;
  const name = `${NETWORK_HOLDER_PREFIX}${randomBytes(6).toString("hex")}`;
  let holder: Bun.Subprocess<"pipe", "pipe", "pipe"> | undefined;
  let closed: Promise<void> | undefined;
  const closeHolder = async () => {
    try {
      holder?.stdin.end();
      if (holder) await removeContainer(engine.engine, engine.executable, name, engine.env, engine.timeoutMs);
    } finally {
      holder?.kill();
    }
  };
  try {
    const spec = JSON.stringify({ forwards: options.forwards, command: [] });
    const directory = resolveFilesystemPath(path.resolve(options.directory));
    const environmentFile = path.join(directory, "holder-environment");
    await writeFile(environmentFile, "", { mode: 0o600 });
    const sockets: ContainerMount[] = (options.extraSockets ?? []).map((socket) => ({ source: resolveFilesystemPath(socket), target: path.resolve(socket), readOnly: true }));
    const argv = [engine.executable, ...renderContainerArgv({
      engine: engine.engine,
      ociRuntime: engine.ociRuntime,
      owner: engine.owner,
      name,
      image: engine.image,
      platform: engine.platform,
      workdir: "/",
      mounts: [
        { source: directory, target: directory, readOnly: true },
        ...sockets,
        { source: resolveFilesystemPath(process.execPath), target: HOLDER_EXECUTABLE, readOnly: true },
      ],
      network: { mode: "none" },
      environment: {},
      environmentFile,
      user: engine.user,
      command: confinedBridgeCommand(spec, HOLDER_EXECUTABLE),
    })];
    holder = Bun.spawn(argv, { env: engine.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    try {
      await awaitReady(holder, engine.readyTimeoutMs, options.signal);
    } catch (error) {
      throw new Error(`the run network of the container could not be set up: the holder container ${name} ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    return { name, close: () => (closed ??= closeHolder()) };
  } catch (error) {
    await (closed ??= closeHolder()).catch(() => undefined);
    throw error;
  }
}
