import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { load, rejection, type Levels } from "./run-access-fixture";

const scratch: string[] = [];
afterAll(async () => {
  await Promise.all(scratch.map((directory) => rm(directory, { recursive: true, force: true })));
});

/** A level of the configuration, with the key path its errors name and the way to write a list there. */
const LEVELS: ReadonlyArray<{ name: string; key: string; at: (paths: string[]) => Levels }> = [
  { name: "root", key: "settings.toolchainPaths", at: (paths) => ({ root: { toolchainPaths: paths } }) },
  { name: "repository settings", key: "repositories.repo.settings.toolchainPaths", at: (paths) => ({ repositories: { repo: { settings: { toolchainPaths: paths } } } }) },
  { name: "repository agentToolchainPaths", key: "repositories.repo.agentToolchainPaths", at: (paths) => ({ repositories: { repo: { extra: { agentToolchainPaths: { paths } } } } }) },
  { name: "stage", key: "stages.0.settings.toolchainPaths", at: (paths) => ({ stages: { implementation: { toolchainPaths: paths } } }) },
  { name: "harness", key: "runners.claude.settings.toolchainPaths", at: (paths) => ({ harnesses: { claude: { toolchainPaths: paths } } }) },
  { name: "agent", key: "agents.worker.settings.toolchainPaths", at: (paths) => ({ agents: { worker: { settings: { toolchainPaths: paths } } } }) },
];

async function temporary(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-toolchain-levels-"));
  scratch.push(directory);
  return directory;
}

describe("toolchainPaths entries at every level", () => {
  test("AC-5.1: an entry in a protected service location is rejected, naming the entry and the level", async () => {
    for (const level of LEVELS) {
      const message = await rejection(level.at(["{dir}/state/workspaces"]));
      for (const part of ["/state/workspaces", "protected service location", level.key]) expect([level.name, message]).toEqual([level.name, expect.stringContaining(part)]);
    }
  });

  test("AC-5.2: a link into a protected service location is rejected at the root and a stage, naming the link", async () => {
    const directory = await temporary();
    const link = path.join(directory, "sdk-link");
    const home = path.join(directory, "home");
    await mkdir(home);
    await symlink(home, link);
    const before = process.env.CONVEYOR_HOME;
    process.env.CONVEYOR_HOME = home;
    try {
      for (const level of [LEVELS[0]!, LEVELS[3]!]) {
        const message = await rejection(level.at([link]));
        for (const part of [link, "resolves to", "protected service location", level.key]) expect([level.name, message]).toEqual([level.name, expect.stringContaining(part)]);
      }
    } finally {
      if (before === undefined) delete process.env.CONVEYOR_HOME;
      else process.env.CONVEYOR_HOME = before;
    }
  });

  test("AC-6.1: a relative entry is rejected, saying it must be absolute and naming the level", async () => {
    for (const level of LEVELS) {
      const message = await rejection(level.at(["sdk/bin"]));
      for (const part of ["must be an absolute path", level.key]) expect([level.name, message]).toEqual([level.name, expect.stringContaining(part)]);
    }
  });

  test("AC-6.2: ./sdk, ../sdk and ~/sdk are treated as relative and rejected", async () => {
    for (const entry of ["./sdk", "../sdk", "~/sdk"]) expect(await rejection({ root: { toolchainPaths: [entry] } })).toContain("must be an absolute path");
  });

  test("AC-7.1: an entry that is a file is rejected, naming the entry and the level", async () => {
    const file = path.join(await temporary(), "sdk-file");
    await writeFile(file, "x");
    for (const level of LEVELS) {
      const message = await rejection(level.at([file]));
      for (const part of [file, "is not a directory", level.key]) expect([level.name, message]).toEqual([level.name, expect.stringContaining(part)]);
    }
  });

  test("AC-7.2: a link to a file is rejected naming the link, while a directory and a missing path load", async () => {
    const directory = await temporary();
    const file = path.join(directory, "file");
    const link = path.join(directory, "file-link");
    const real = path.join(directory, "real");
    await writeFile(file, "x");
    await symlink(file, link);
    await mkdir(real);
    const message = await rejection({ root: { toolchainPaths: [link] } });
    expect(message).toContain(link);
    expect(message).toContain("is not a directory");
    expect((await load({ root: { toolchainPaths: [real] } })).settings.toolchainPaths).toEqual([real]);
    const absent = path.join(directory, "absent");
    expect((await load({ root: { toolchainPaths: [absent] } })).settings.toolchainPaths).toEqual([absent]);
  });
});
