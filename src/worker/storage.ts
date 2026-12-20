// What jobs leave in this worker's container engine: their images and the package caches of their repositories. Only
// what a job used is ever removed; the machine's other images and volumes are not Conveyor's.

import { readFile, rename, statfs, writeFile } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";

import { runEngine } from "../isolation/container-launch";
import { packageCacheVolumeName } from "../isolation/package-cache";
import { log } from "../log/logger";
import { sizeOf } from "./repositories";

const ENGINE_MS = 60_000;

const usedSchema = z.array(z.object({ kind: z.enum(["image", "volume"]), name: z.string(), usedAt: z.number() }).strict());
type Used = z.output<typeof usedSchema>[number];

export interface StorageLimits { maxBytes: number; maxAgeMs: number }

/** What a worker may keep of each kind: a fixed amount, or less on a small disk. */
export async function storageLimits(folder: string): Promise<{ repositories: StorageLimits; engine: StorageLimits }> {
  const { blocks, bsize } = await statfs(folder);
  const disk = blocks * bsize;
  const maxAgeMs = 30 * 24 * 60 * 60_000;
  return {
    repositories: { maxBytes: Math.min(10 * 1024 ** 3, disk / 10), maxAgeMs },
    engine: { maxBytes: Math.min(30 * 1024 ** 3, disk / 3), maxAgeMs },
  };
}

export class WorkerStorage {
  readonly #file: string;
  readonly #environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  readonly #active = new Map<string, Set<string>>();
  #used: Used[];
  #tail: Promise<unknown> = Promise.resolve();

  private constructor(file: string, used: Used[]) {
    this.#file = file;
    this.#used = used;
  }

  /** Opens the record of what earlier jobs used; an unreadable one is started anew. */
  static async open(folder: string): Promise<WorkerStorage> {
    const file = path.join(folder, "storage.json");
    const stored = await readFile(file, "utf8").catch(() => "[]");
    let used: Used[] = [];
    try {
      used = usedSchema.parse(JSON.parse(stored));
    } catch (error) {
      log.warn("The record of used images and caches could not be read", { file }, error);
    }
    return new WorkerStorage(file, used);
  }

  /** A job uses them until `done`. Called before the image is prepared and again after, when a pull may have replaced it. */
  use(job: string, { image, volume }: { image: string; volume?: string | undefined }): Promise<void> {
    return this.#serial(async () => {
      const id = await this.#ask(["image", "inspect", "--format", "{{.Id}}", image]);
      const entries: Omit<Used, "usedAt">[] = [...(id ? [{ kind: "image" as const, name: id }] : []), ...(volume ? [{ kind: "volume" as const, name: volume }] : [])];
      const active = this.#active.get(job) ?? new Set<string>();
      this.#active.set(job, active);
      for (const entry of entries) {
        active.add(entry.name);
        this.#used = [...this.#used.filter(({ name }) => name !== entry.name), { ...entry, usedAt: Date.now() }];
      }
      await this.#save();
    });
  }

  done(job: string): void {
    this.#active.delete(job);
  }

  /** Removes the package caches of every repository but these. */
  keepOnly(repositories: readonly string[]): Promise<void> {
    const kept = new Set(repositories.map(packageCacheVolumeName));
    return this.#serial(() => this.#remove(this.#used.filter(({ kind, name }) => kind === "volume" && !kept.has(name))));
  }

  /** Removes what no job used for `maxAgeMs`, then the longest unused until the rest fits in `maxBytes`. */
  sweep(limits: StorageLimits): Promise<void> {
    return this.#serial(async () => {
      const entries = await Promise.all(this.#used.map(async (entry) => ({ ...entry, bytes: await this.#size(entry) })));
      let total = entries.reduce((sum, { bytes }) => sum + bytes, 0);
      const going = [];
      for (const entry of entries.sort((left, right) => left.usedAt - right.usedAt)) {
        if (this.#inUse(entry.name) || (Date.now() - entry.usedAt <= limits.maxAgeMs && total <= limits.maxBytes)) continue;
        going.push(entry);
        total -= entry.bytes;
      }
      await this.#remove(going);
    });
  }

  async #remove(entries: readonly Used[]): Promise<void> {
    for (const { kind, name } of entries) {
      if (this.#inUse(name)) continue;
      // Without force: what another container or tag still uses stays, and is tried again at the next sweep.
      await this.#ask([kind, "rm", name]);
      // Only a clear no counts as gone: an engine that does not work must not make this worker forget what it keeps.
      if ((await this.#engine([kind, "exists", name])).code !== 1) continue;
      this.#used = this.#used.filter((entry) => entry.name !== name);
      log.info(kind === "image" ? "Removed an unused image" : "Removed an unused package cache", { name });
    }
    await this.#save();
  }

  /** Its bytes; 0 when the engine does not say. */
  async #size({ kind, name }: Used): Promise<number> {
    if (kind === "image") return Number(await this.#ask(["image", "inspect", "--format", "{{.Size}}", name])) || 0;
    const folder = await this.#ask(["volume", "inspect", "--format", "{{.Mountpoint}}", name]);
    return folder ? sizeOf(folder).catch(() => 0) : 0;
  }

  #inUse(name: string): boolean {
    return [...this.#active.values()].some((names) => names.has(name));
  }

  /** What the engine answers; null when it refuses. */
  async #ask(args: string[]): Promise<string | null> {
    const { code, stdout } = await this.#engine(args);
    return code === 0 ? stdout.trim() : null;
  }

  #engine(args: string[]) {
    return runEngine("podman", args, this.#environment, ENGINE_MS);
  }

  async #save(): Promise<void> {
    const temporary = `${this.#file}.new`;
    await writeFile(temporary, JSON.stringify(this.#used), { mode: 0o600 });
    await rename(temporary, this.#file);
  }

  /** One at a time, so nothing is removed while a job is about to use it. */
  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(operation, operation);
    this.#tail = result.catch(() => undefined);
    return result;
  }
}
