import { describe, expect, test } from "bun:test";

import { load, rejection } from "./run-access-fixture";

const runtime = (value: unknown) => ({ containerRuntime: value });

describe("settings.containerRuntime", () => {
  test("AC-7.1: an engine that is neither docker nor podman is rejected naming the field", async () => {
    for (const engine of ["lxc", "Docker", "containerd", "", 1]) {
      expect(await rejection({ root: runtime({ engine }) })).toContain("settings.containerRuntime.engine");
    }
  });

  test("AC-7.2: the documented shapes load verbatim; unknown keys, a missing engine and a bad ociRuntime are rejected", async () => {
    for (const value of [{ engine: "docker" }, { engine: "podman" }, { engine: "docker", ociRuntime: "runsc" }] as const) {
      expect((await load({ root: runtime(value) })).settings.containerRuntime).toEqual(value);
    }
    expect(await rejection({ root: runtime({ engine: "docker", extra: true }) })).toContain("settings.containerRuntime");
    expect(await rejection({ root: runtime({ engine: "docker", extra: true }) })).toContain("extra");
    expect(await rejection({ root: runtime({ ociRuntime: "runsc" }) })).toContain("settings.containerRuntime.engine");
    expect(await rejection({ root: runtime({ engine: "docker", ociRuntime: 5 }) })).toContain("settings.containerRuntime.ociRuntime");
  });

  test("AC-7.3: only the root takes it; a config with neither image nor runtime loads", async () => {
    const step = { task: "script.run", with: { script: "/opt/deploy.ts", recovery: "replay-safe", settings: runtime({ engine: "docker" }) } };
    for (const levels of [
      { repositories: { repo: { settings: runtime({ engine: "docker" }) } } },
      { stages: { implementation: runtime({ engine: "docker" }) } },
      { actions: [step] },
    ]) {
      expect(await rejection(levels, { compile: true })).toContain("containerRuntime");
    }
    expect((await load({}, { compile: true })).settings.containerRuntime).toBeUndefined();
  });
});
