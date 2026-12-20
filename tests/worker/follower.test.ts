import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { currentVersion, installedVersions, stageRelease, switchCurrent } from "../../src/release/install";
import { joinCoordinator, type WorkerClientOptions } from "../../src/worker/client";
import { ReleaseFollower } from "../../src/worker/follower";
import { WORKER_PROTOCOL_VERSION } from "../../src/worker/protocol";
import { fakeRelease } from "../support/fake-release";
import { until, WORKER_FACTS, workerWorld } from "../support/worker-world";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const HEARTBEAT_MS = 200;

/** A worker of release 1.0.0, installed with `installed`, whose coordinator runs `coordinator`. */
async function world(coordinator: string, installed: string[], facts: Partial<WorkerClientOptions["facts"]> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-follower-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const prefix = path.join(root, "prefix");
  for (const version of ["1.0.0", ...installed]) await stageRelease(await fakeRelease(root, version), prefix);
  await switchCurrent(prefix, "1.0.0");
  // The releases on GitHub: none until a test publishes one.
  const published = new Map<string, string>();
  const downloads: string[] = [];
  const github = spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    downloads.push(url);
    const file = published.get(url.split("/").at(-1)!);
    return file ? new Response(Bun.file(file)) : new Response(null, { status: 404 });
  }) as typeof fetch);
  cleanups.push(() => github.mockRestore());
  const publish = async (version: string) => {
    const { archive, checksums } = await fakeRelease(root, version);
    published.set(path.basename(archive), archive).set("checksums.txt", checksums);
  };
  const options = { version: coordinator, heartbeatMs: HEARTBEAT_MS };
  const w = await workerWorld(cleanups, options);
  const identity = await joinCoordinator(w.url, w.enroll());
  const switched = Promise.withResolvers<void>();
  const stop = new AbortController();
  cleanups.push(() => stop.abort());
  const worker = w.start(identity, { facts: { ...WORKER_FACTS, ...facts }, onVersion: (version) => follower.follow(version) });
  const follower: ReleaseFollower = new ReleaseFollower({ prefix, running: "1.0.0", client: worker.client, signal: stop.signal, onSwitched: switched.resolve, retryMs: [50] });
  return { ...w, options, prefix, identity, worker, publish, downloads, switched: switched.promise };
}

describe("a worker follows the coordinator's release", () => {
  for (const [direction, version] of [["newer", "1.1.0"], ["older", "0.9.0"]] as const) {
    test(`a ${direction} one is downloaded, verified and put in place`, async () => {
      const w = await world(version, []);
      await w.publish(version);
      await w.switched;
      expect(await currentVersion(w.prefix)).toBe(version);
      expect(await installedVersions(w.prefix)).toContain("1.0.0");
    });
  }

  test("it finishes its jobs first and takes no new ones meanwhile", async () => {
    const w = await world("1.1.0", []);
    await w.worker.connected();
    const lease = w.coordinator.grant(w.identity.workerId, "job-1")!;
    let stopped = false;
    w.worker.client.hold(lease.id, () => { stopped = true; });
    await w.publish("1.1.0");
    await until(() => w.presence(w.identity.workerId) === "draining");
    expect(w.coordinator.grant(w.identity.workerId, "job-2")).toBeNull();
    // A heartbeat later it still waits for the job.
    await Bun.sleep(2 * HEARTBEAT_MS);
    expect(await currentVersion(w.prefix)).toBe("1.0.0");
    w.worker.client.release(lease.id);
    await w.switched;
    expect(stopped).toBe(false);
    expect(await currentVersion(w.prefix)).toBe("1.1.0");
  });

  test("a coordinator that returns to the worker's own release ends the switch, and the worker takes jobs again", async () => {
    const w = await world("1.1.0", ["1.1.0"]);
    await w.worker.connected();
    const lease = w.coordinator.grant(w.identity.workerId, "job-1")!;
    w.worker.client.hold(lease.id, () => undefined);
    await until(() => w.presence(w.identity.workerId) === "draining");
    await w.coordinator.close();
    w.options.version = "1.0.0";
    const next = w.coordinate();
    // The new coordinator knows nothing of the job and ends it; that must not complete the switch.
    await until(() => next.accepts(w.identity.workerId));
    expect(await currentVersion(w.prefix)).toBe("1.0.0");
  });

  test("a release that cannot be installed keeps the worker at work, and is tried again", async () => {
    const w = await world("1.1.0", []);
    await until(() => w.downloads.length > 1);
    expect(w.coordinator.accepts(w.identity.workerId)).toBe(true);
    expect(await currentVersion(w.prefix)).toBe("1.0.0");
    await w.publish("1.1.0");
    await w.switched;
    expect(await currentVersion(w.prefix)).toBe("1.1.0");
    expect(w.downloads.filter((url) => url.endsWith("checksums.txt"))).toHaveLength(1);
  });

  test("a coordinator that speaks another protocol is followed, although it refuses the connection", async () => {
    const w = await world("1.1.0", ["1.1.0"], { protocol: WORKER_PROTOCOL_VERSION - 1 });
    await w.switched;
    expect(await currentVersion(w.prefix)).toBe("1.1.0");
    expect(w.downloads).toEqual([]);
  });
});
