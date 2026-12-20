import { describe, expect, test } from "bun:test";

import { packageCacheMount, packageCacheVolumeName } from "../../src/isolation/package-cache";

describe("packageCacheVolumeName", () => {
  test("AC-3.2: every repository id gets a valid, distinct, stable name that ignores the target", () => {
    const long = "r".repeat(100);
    const ids = ["my repo", "my-repo", "my_repo", "My-Repo", "my.repo", "a/b", "a-b", "ünï", "-lead", ".dot", "仓库", "仓库2", long, `${long.slice(0, 99)}s`];
    const names = ids.map(packageCacheVolumeName);
    for (const name of names) {
      expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
      expect(name.length).toBeLessThanOrEqual(128);
    }
    expect(new Set(names).size).toBe(ids.length);
    expect(ids.map(packageCacheVolumeName)).toEqual(names);
    expect(packageCacheMount("repo", "/a").volume).toBe(packageCacheMount("repo", "/b").volume);
  });
});
