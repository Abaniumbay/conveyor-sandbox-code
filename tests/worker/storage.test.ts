import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { packageCacheVolumeName } from "../../src/isolation/package-cache";
import { storageLimits, WorkerStorage } from "../../src/worker/storage";
import { fakePodman } from "../support/fake-podman";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const CACHE = packageCacheVolumeName("app");
const NEVER = { maxBytes: Number.MAX_SAFE_INTEGER, maxAgeMs: Number.MAX_SAFE_INTEGER };

/** An engine with two images of 100 bytes, a third one that is not Conveyor's, and the package cache of `app`. */
async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-storage-"));
  const before = process.env.PATH;
  cleanups.push(() => { process.env.PATH = before; return rm(root, { recursive: true, force: true }); });
  const podman = await fakePodman(path.join(root, "podman"));
  const volume = path.join(root, "volume");
  await mkdir(volume);
  await writeFile(path.join(volume, "package"), "x".repeat(50));
  const images = ["old", "new", "foreign"].map((name) => ({ name, Id: `id-${name}`, Size: 100 }));
  const contents = { image: images, volume: [{ name: CACHE, Mountpoint: volume }] };
  await podman.keeps(contents);
  return { root, podman, contents, storage: await WorkerStorage.open(root) };
}

/** A job that came and went; the next one is later on the clock. */
async function job(storage: WorkerStorage, image: string, volume?: string) {
  await storage.use("job", { image, volume });
  storage.done("job");
  await Bun.sleep(2);
}

describe("what jobs leave in a worker's container engine", () => {
  test("the longest unused goes first, only until the rest fits, and what no job used is never touched", async () => {
    const { storage, podman } = await world();
    await job(storage, "old");
    await job(storage, "new", CACHE);
    await storage.sweep(NEVER);
    expect(await podman.kept()).toEqual(["old", "new", "foreign", CACHE]);
    await storage.sweep({ ...NEVER, maxBytes: 200 });
    expect(await podman.kept()).toEqual(["new", "foreign", CACHE]);
    await storage.sweep({ ...NEVER, maxBytes: 0 });
    expect(await podman.kept()).toEqual(["foreign"]);
  });

  test("what no job used for too long goes, also when there is room, and a restarted worker still knows it", async () => {
    const { root, storage, podman } = await world();
    await job(storage, "old", CACHE);
    const restarted = await WorkerStorage.open(root);
    await restarted.sweep({ ...NEVER, maxAgeMs: 0 });
    expect(await podman.kept()).toEqual(["new", "foreign"]);
  });

  test("what a running job uses stays, however old or large it is", async () => {
    const { storage, podman } = await world();
    await storage.use("running", { image: "old", volume: CACHE });
    await Bun.sleep(2);
    await storage.sweep({ maxBytes: 0, maxAgeMs: 0 });
    await storage.keepOnly([]);
    expect(await podman.kept()).toEqual(["old", "new", "foreign", CACHE]);
    storage.done("running");
    await storage.sweep({ maxBytes: 0, maxAgeMs: 0 });
    expect(await podman.kept()).toEqual(["new", "foreign"]);
  });

  test("only the package cache of a repository this worker no longer has goes with it", async () => {
    const { storage, podman } = await world();
    await job(storage, "old", CACHE);
    await storage.keepOnly(["app"]);
    expect(await podman.kept()).toContain(CACHE);
    await storage.keepOnly(["another"]);
    expect(await podman.kept()).toEqual(["old", "new", "foreign"]);
  });

  test("an image something else still uses, or an engine that does not answer, is tried again at the next sweep", async () => {
    const { storage, podman, contents } = await world();
    await job(storage, "old");
    await podman.keeps({ ...contents, image: contents.image.map((image) => ({ ...image, busy: true })) });
    await storage.sweep({ maxBytes: 0, maxAgeMs: 0 });
    await podman.keeps({ ...contents, broken: true });
    await storage.sweep({ maxBytes: 0, maxAgeMs: 0 });
    await podman.keeps(contents);
    await storage.sweep({ maxBytes: 0, maxAgeMs: 0 });
    expect(await podman.kept()).toEqual(["new", "foreign", CACHE]);
  });

  test("an unreadable record starts anew", async () => {
    const { root } = await world();
    await writeFile(path.join(root, "storage.json"), "{");
    await (await WorkerStorage.open(root)).sweep({ maxBytes: 0, maxAgeMs: 0 });
  });

  test("a disk keeps room for everything else", async () => {
    const { repositories, engine } = await storageLimits(tmpdir());
    expect(repositories.maxBytes).toBeLessThanOrEqual(10 * 1024 ** 3);
    expect(engine.maxBytes).toBeLessThanOrEqual(30 * 1024 ** 3);
    expect(Math.min(repositories.maxBytes, engine.maxBytes)).toBeGreaterThan(0);
  });
});
