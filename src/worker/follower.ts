// A worker runs the coordinator's release. When the two differ, it installs the coordinator's, up or down, finishes its
// jobs, switches and ends, so that its service manager starts it again as the other release.

import { log } from "../log/logger";
import { downloadRelease, releaseTag, requireInstalled, stageRelease, switchCurrent } from "../release/install";
import type { WorkerClient } from "./client";

/** The pauses between attempts that failed, the last one repeated. */
const RETRY_MS = [60_000, 5 * 60_000, 30 * 60_000];

export interface FollowerOptions {
  /** Where this worker is installed. */
  prefix: string;
  /** The release this process runs. */
  running: string;
  client: Pick<WorkerClient, "drain" | "idle">;
  signal: AbortSignal;
  /** The other release is in place: this process can end. */
  onSwitched(): void;
  retryMs?: readonly number[];
}

/** Makes a release available in the prefix, after checking what was downloaded; one that is already there is used as it is. */
async function install(prefix: string, version: string): Promise<void> {
  const tag = releaseTag(version);
  if (await requireInstalled(prefix, version).then(() => true, () => false)) return;
  const files = await downloadRelease(tag);
  try {
    const staged = await stageRelease(files, prefix);
    if (staged.version !== version) throw new Error(`the release ${tag} reports the version ${staged.version}`);
  } finally {
    await files.cleanup();
  }
}

export class ReleaseFollower {
  readonly #options: FollowerOptions;
  #target: string;
  #work: Promise<void> | null = null;
  #changed = Promise.withResolvers<void>();

  constructor(options: FollowerOptions) {
    this.#options = options;
    this.#target = options.running;
  }

  /** The release the coordinator runs now. */
  follow(version: string): void {
    if (version === this.#target) return;
    this.#target = version;
    this.#changed.resolve();
    this.#changed = Promise.withResolvers<void>();
    this.#work ??= this.#run().finally(() => { this.#work = null; });
  }

  async #run(): Promise<void> {
    const { prefix, running, client, signal, onSwitched } = this.#options;
    const pauses = this.#options.retryMs ?? RETRY_MS;
    for (let failures = 0; this.#target !== running && !signal.aborted;) {
      const version = this.#target;
      const changed = this.#changed.promise;
      try {
        await install(prefix, version);
        // Only now: a release that cannot be installed must not keep this worker from its jobs.
        client.drain();
        await client.idle(signal);
        if (this.#target !== version) continue;
        await switchCurrent(prefix, version);
        log.info("Switched to the coordinator's release; ending to start it", { from: running, to: version });
        return onSwitched();
      } catch (error) {
        if (signal.aborted) return;
        client.drain(false);
        log.warn("Could not switch to the coordinator's release; trying again later", { from: running, to: version }, error);
        const pause = pauses[Math.min(failures, pauses.length - 1)]!;
        failures += 1;
        const timer = Promise.withResolvers<void>();
        const timeout = setTimeout(timer.resolve, pause);
        signal.addEventListener("abort", () => timer.resolve(), { once: true });
        await Promise.race([timer.promise, changed]);
        clearTimeout(timeout);
      }
    }
    client.drain(false);
  }
}
