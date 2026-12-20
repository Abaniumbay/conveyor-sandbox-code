import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { checkConfig } from "../../src/cli/commands/config";
import { load, rejection } from "./run-access-fixture";

const cache = (value: unknown) => ({ repositories: { repo: { settings: { packageCache: value } } } });

describe("repositories.<id>.settings.packageCache", () => {
  test("AC-5.1: a target that is not an absolute path is rejected naming the field, by load and by config check", async () => {
    for (const target of ["cache", "./cache", "../cache", "~/cache", "", "   ", "npm/cache", "C:\\cache"]) {
      const message = await rejection(cache({ target }));
      expect(message).toContain("repositories.repo.settings.packageCache.target");
      expect(message).toContain("absolute");
      const loaded = await load({}).catch(() => undefined);
      expect(loaded).toBeDefined();
      const directory = (loaded as { location: string }).location;
      const text = await readFile(path.join(directory, "config.yml"), "utf8");
      const config = JSON.parse(text);
      config.repositories.repo.settings = { packageCache: { target } };
      await writeFile(path.join(directory, "config.yml"), JSON.stringify(config));
      const report = await checkConfig(directory).catch((error: Error) => error);
      expect(report).toBeInstanceOf(Error);
      expect((report as Error).message).toContain("repositories.repo.settings.packageCache.target");
    }
  });

  test("AC-5.2: an absolute target is kept verbatim and config check reports valid without image or runtime", async () => {
    for (const target of ["/cache/npm", "/root/.npm", `/${"a".repeat(199)}`]) {
      const config = await load(cache({ target }));
      expect(config.repositories.repo!.settings.packageCache).toEqual({ target });
      expect(await checkConfig(config.location)).toStartWith("Configuration is valid");
    }
  });

  test("AC-5.3: unknown keys, a missing target and non-object values are rejected", async () => {
    for (const value of [{ target: "/c", size: "1g" }, { target: "/c", readOnly: true }, {}, { target: 5 }, "/c", true, null]) {
      expect(await rejection(cache(value))).toContain("repositories.repo.settings.packageCache");
    }
    expect(await rejection(cache({ target: "/c", size: "1g" }))).toContain("size");
    expect(await rejection(cache({}))).toContain("target");
  });

  test("AC-5.4: the root, a native stage and a script.run step reject it", async () => {
    const step = { task: "script.run", with: { script: "/opt/deploy.ts", recovery: "replay-safe", settings: { packageCache: { target: "/cache" } } } };
    for (const levels of [{ root: { packageCache: { target: "/cache" } } }, { stages: { implementation: { packageCache: { target: "/cache" } } } }, { actions: [step] }]) {
      expect(await rejection(levels, { compile: true })).toContain("packageCache");
    }
  });

  test("AC-4.2: without packageCache the setting is undefined and the other settings are unchanged", async () => {
    const config = await load({ repositories: { repo: { settings: { environment: { A: "1" } } } } });
    expect(config.repositories.repo!.settings.packageCache).toBeUndefined();
    expect(config.repositories.repo!.settings.environment).toEqual({ A: "1" });
  });
});
