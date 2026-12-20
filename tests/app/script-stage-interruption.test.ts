import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";

import { bwrapUnavailableReason } from "../support/bwrap";
import { deliveryWorld, type DeliveryWorld } from "../support/delivery-world";

let world: DeliveryWorld | null = null;
afterEach(async () => { await world?.close(); world = null; });

async function waitForFile(filename: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (existsSync(filename)) return;
    await Bun.sleep(10);
  }
  throw new Error(`Timed out waiting for ${filename}`);
}

async function waitForInterruption(w: DeliveryWorld): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (w.store.getStageState("issue")?.status === "interrupted") return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for the deploy stage to be interrupted");
}

test("records an interrupted deploy before a SIGTERM-responsive descendant can hold stdout open", async () => {
  world = await deliveryWorld({
    interruptGrace: "50ms",
    publicLifecycle: true,
    deployScript: [
      'import { writeFile } from "node:fs/promises";',
      'const child = Bun.spawn(["sh", "-c", "sleep 2"]);',
      'await writeFile("script-ready", String(child.pid));',
      'await new Promise<never>(() => {});',
    ].join("\n"),
  });
  const w = world;
  w.store.setIssueProjection("issue", { stage: "deploy", state: "active", warning: null });
  w.store.setStageState({ issueId: "issue", stageId: "deploy", status: "ready", feedbackCycle: 0, configHash: w.config.hash });

  await w.service.postIssueMessage("issue", "Start deploy", "operator");
  await waitForFile(path.join(w.root, "repos", "conveyor", "script-ready"));

  const startedAt = Date.now();
  await w.service.pauseIssue("issue", "operator");
  await waitForInterruption(w);

  expect(Date.now() - startedAt).toBeLessThan(500);
  expect(w.store.getStageState("issue")).toMatchObject({ stageId: "deploy", status: "interrupted" });
});

const describeSandbox = bwrapUnavailableReason() ? describe.skip : describe;
describeSandbox("a sandboxed deploy script", () => {
  test("AC-17.1: pausing the item ends the process tree of a script that runs in Bubblewrap by default", async () => {
    const token = `tree-${crypto.randomUUID()}`;
    world = await deliveryWorld({
      interruptGrace: "50ms",
      publicLifecycle: true,
      // The steps keep the default: no `sandbox` key confines the script.
      sandboxedScripts: true,
      deployScript: [
        'import { readlinkSync, writeFileSync } from "node:fs";',
        'const spawn = (command: string) => Bun.spawn(["sh", "-c", command], { stdio: ["ignore", "ignore", "ignore"] });',
        `spawn("sleep 300; : ${token}-a");`,
        `spawn("trap '' TERM; sleep 300; : ${token}-b");`,
        'writeFileSync("script-ready", readlinkSync("/proc/self/ns/pid"));',
        'await new Promise<never>(() => {});',
      ].join("\n"),
    });
    const w = world;
    w.store.setIssueProjection("issue", { stage: "deploy", state: "active", warning: null });
    w.store.setStageState({ issueId: "issue", stageId: "deploy", status: "ready", feedbackCycle: 0, configHash: w.config.hash });

    await w.service.postIssueMessage("issue", "Start deploy", "operator");
    const ready = path.join(w.root, "repos", "conveyor", "script-ready");
    await waitForFile(ready);
    expect(readFileSync(ready, "utf8").trim()).not.toBe(readlinkSync("/proc/self/ns/pid"));

    const startedAt = Date.now();
    await w.service.pauseIssue("issue", "operator");
    await waitForInterruption(w);
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(w.store.getStageState("issue")).toMatchObject({ stageId: "deploy", status: "interrupted" });
    for (let attempt = 0; attempt < 100 && hostProcessesWith(token).length > 0; attempt += 1) await Bun.sleep(25);
    expect(hostProcessesWith(token)).toEqual([]);
  });
});

function hostProcessesWith(token: string): string[] {
  return readdirSync("/proc").filter((entry) => /^\d+$/.test(entry) && Number(entry) !== process.pid).filter((entry) => {
    try {
      return readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(token);
    } catch {
      return false;
    }
  });
}
