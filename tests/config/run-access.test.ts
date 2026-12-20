import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import path from "node:path";

import { resolveRunAccess, resolveStepAccess } from "../../src/config/run-access";
import { load, rejection, type Levels } from "./run-access-fixture";

const KEYS = ["writableRoots", "toolchainPaths", "httpsHosts"] as const;
type Key = (typeof KEYS)[number];
const LEVELS = ["root", "repository", "stage", "harness", "agent"] as const;
type Level = (typeof LEVELS)[number];
const RUN = { repositoryId: "repo", stageId: "implementation", agentId: "worker" };

function entry(key: Key, tag: string): string {
  return key === "httpsHosts" ? `${tag}.example.com` : key === "writableRoots" ? `/opt/cache-${tag}` : `/opt/sdk-${tag}`;
}

/** Levels where `lists` is written at one level only. */
function at(level: Level, lists: Record<string, unknown>): Levels {
  switch (level) {
    case "root": return { root: lists };
    case "repository": return { repositories: { repo: { settings: lists } } };
    case "stage": return { stages: { implementation: lists } };
    case "harness": return { harnesses: { claude: lists } };
    case "agent": return { agents: { worker: { settings: lists } } };
  }
}

function merge(...parts: Levels[]): Levels {
  const result: Levels = {};
  for (const part of parts) {
    result.root = { ...result.root, ...part.root };
    result.stages = { ...result.stages, ...part.stages };
    result.harnesses = { ...result.harnesses, ...part.harnesses };
    result.repositories = { ...result.repositories, ...part.repositories };
    result.agents = { ...result.agents, ...part.agents };
  }
  return result;
}

const everywhere = (tag: (level: Level) => string): Levels =>
  merge(...LEVELS.map((level) => at(level, Object.fromEntries(KEYS.map((key) => [key, [entry(key, tag(level))]])))));

describe("settings.writableRoots, toolchainPaths and httpsHosts", () => {
  test("AC-1.1: each key loads at each level and reaches its runs", async () => {
    for (const key of KEYS) {
      for (const level of LEVELS) {
        const config = await load(at(level, { [key]: [entry(key, level)] }));
        const resolved = resolveRunAccess(config, RUN);
        for (const other of KEYS) expect([key, level, other, resolved[other]]).toEqual([key, level, other, other === key ? [entry(key, level)] : []]);
      }
    }
  });

  test("AC-1.2: a value that is not a list of strings is rejected, naming the path", async () => {
    const paths: Record<Level, (key: Key) => string> = {
      root: (key) => `settings.${key}`,
      repository: (key) => `repositories.repo.settings.${key}`,
      stage: (key) => `settings.${key}`,
      harness: (key) => `runners.claude.settings.${key}`,
      agent: (key) => `agents.worker.settings.${key}`,
    };
    for (const key of KEYS) {
      for (const level of LEVELS) {
        for (const value of ["x", [1]]) {
          expect([key, level, await rejection(at(level, { [key]: value })).then((message) => message.includes(paths[level](key)))]).toEqual([key, level, true]);
        }
      }
    }
  });


  test("AC-1.3: the checks of the deprecated names apply at the new places", async () => {
    expect(await rejection({ root: { writableRoots: ["cache/dir"] } })).toContain("absolute path or start with ~/");
    expect(await rejection({ root: { writableRoots: ["cache/dir"] } })).toContain("settings.writableRoots");
    const relative = await rejection({ repositories: { repo: { settings: { toolchainPaths: ["sdk/bin"] } } } });
    expect(relative).toContain("absolute");
    expect(relative).toContain("repositories.repo.settings.toolchainPaths");
    const hosts = (value: string) => rejection({ agents: { worker: { settings: { httpsHosts: [value] } } } });
    expect(await hosts("https://example.com")).toContain("agents.worker.settings.httpsHosts");
    expect(await hosts("https://example.com")).toContain("schemes are not allowed");
    expect(await hosts("10.0.0.1")).toContain("IP literals are not allowed");
    expect(await hosts("localhost")).toContain("fully qualified");
  });

  test("AC-1.3: a toolchain path over a protected service location is rejected at the root", async () => {
    const message = await rejection({ root: { toolchainPaths: ["{dir}/state/workspaces"] } });
    expect(message).toContain("protected service location");
    expect(message).toContain("settings.toolchainPaths");
  });

  test("AC-1.4: writableRoots keep home expansion at the new levels", async () => {
    const config = await load({ root: { writableRoots: ["~/.cache/conveyor-root"] }, agents: { worker: { settings: { writableRoots: ["~/.cache/conveyor-agent"] } } } });
    expect(resolveRunAccess(config, RUN).writableRoots).toEqual([path.join(homedir(), ".cache/conveyor-root"), path.join(homedir(), ".cache/conveyor-agent")]);
  });

  describe("AC-2: the resolver is the union of the levels", () => {
    test("AC-2.1: in the order root, repository, stage, harness, agent", async () => {
      const config = await load(everywhere((level) => level));
      const resolved = resolveRunAccess(config, RUN);
      expect(Object.keys(resolved).sort()).toEqual([...KEYS].sort());
      for (const key of KEYS) expect(resolved[key]).toEqual(LEVELS.map((level) => entry(key, level)));
    });

    test("AC-2.2: a harness entry's entries reach only the agents on that harness", async () => {
      const config = await load({
        harnesses: { claude: { httpsHosts: ["claude.example.com"] }, codex: { httpsHosts: ["codex.example.com"] } },
        agents: { worker: { harness: "claude" }, other: { harness: "codex" } },
      });
      expect(resolveRunAccess(config, { ...RUN, agentId: "worker" }).httpsHosts).toEqual(["claude.example.com"]);
      expect(resolveRunAccess(config, { ...RUN, agentId: "other" }).httpsHosts).toEqual(["codex.example.com"]);
    });

    test("AC-2.3: a run without repository or stage keeps the other levels, and an empty level removes nothing", async () => {
      const lists = (tag: string) => ({ httpsHosts: [`${tag}.example.com`] });
      const config = await load({
        root: lists("root"),
        repositories: { repo: { settings: lists("repo"), stages: ["implementation", "review", "quiet"] } },
        stages: { implementation: lists("stage") },
        harnesses: { claude: { httpsHosts: [] } },
        agents: { worker: { settings: lists("agent") } },
      });
      const hosts = (at: { repositoryId?: string; stageId?: string }) => resolveRunAccess(config, { ...at, agentId: "worker" }).httpsHosts;
      expect(hosts({})).toEqual(["root.example.com", "agent.example.com"]);
      expect(hosts({ repositoryId: "repo" })).toEqual(["root.example.com", "repo.example.com", "agent.example.com"]);
      expect(hosts({ repositoryId: "repo", stageId: "quiet" })).toEqual(["root.example.com", "repo.example.com", "agent.example.com"]);
      expect(hosts({ repositoryId: "repo", stageId: "implementation" })).toEqual(["root.example.com", "repo.example.com", "stage.example.com", "agent.example.com"]);
    });

    test("AC-2.4: a configuration that lists none of the keys resolves to empty lists", async () => {
      expect(resolveRunAccess(await load({}), RUN)).toEqual({ writableRoots: [], toolchainPaths: [], httpsHosts: [] });
    });
  });

  describe("AC-3: an entry appears once", () => {
    test("AC-3.1: across levels and within one, at its first position", async () => {
      const config = await load({
        root: { httpsHosts: ["registry.example.com"], writableRoots: ["/opt/cache"], toolchainPaths: ["/opt/sdk"] },
        repositories: { repo: { settings: { httpsHosts: ["registry.example.com"], toolchainPaths: ["/opt/sdk"] } } },
        stages: { implementation: { httpsHosts: ["registry.example.com"] } },
        agents: { worker: { settings: { httpsHosts: ["registry.example.com", "only-agent.example.com"], writableRoots: ["/opt/cache", "/opt/cache"] } } },
      });
      expect(resolveRunAccess(config, RUN)).toEqual({ writableRoots: ["/opt/cache"], toolchainPaths: ["/opt/sdk"], httpsHosts: ["registry.example.com", "only-agent.example.com"] });
    });

    test("AC-3.2: after path normalisation", async () => {
      const config = await load({ root: { writableRoots: ["~/.cache/shared"] }, agents: { worker: { settings: { writableRoots: [path.join(homedir(), ".cache/shared")] } } } });
      expect(resolveRunAccess(config, RUN).writableRoots).toEqual([path.join(homedir(), ".cache/shared")]);
    });
  });

  test("AC-4.1: a repository's entries are absent from other repositories and from a run without one", async () => {
    const config = await load({
      root: { writableRoots: ["/opt/shared"], toolchainPaths: ["/opt/shared-sdk"], httpsHosts: ["shared.example.com"] },
      repositories: { one: { settings: { writableRoots: ["/opt/one"], toolchainPaths: ["/opt/one-sdk"], httpsHosts: ["one.example.com"] } }, two: {} },
    });
    const run = (repositoryId?: string) => resolveRunAccess(config, { repositoryId, stageId: "implementation", agentId: "worker" });
    expect(run("one")).toEqual({ writableRoots: ["/opt/shared", "/opt/one"], toolchainPaths: ["/opt/shared-sdk", "/opt/one-sdk"], httpsHosts: ["shared.example.com", "one.example.com"] });
    for (const other of [run("two"), run(undefined)]) {
      expect(other).toEqual({ writableRoots: ["/opt/shared"], toolchainPaths: ["/opt/shared-sdk"], httpsHosts: ["shared.example.com"] });
    }
  });

  test("AC-5.1: a stage's entries are absent from other stages and from a run without one", async () => {
    const config = await load({
      root: { writableRoots: ["/opt/shared"], toolchainPaths: ["/opt/shared-sdk"], httpsHosts: ["shared.example.com"] },
      stages: { review: { writableRoots: ["/opt/review"], toolchainPaths: ["/opt/review-sdk"], httpsHosts: ["review.example.com"] } },
    });
    const run = (stageId?: string) => resolveRunAccess(config, { repositoryId: "repo", stageId, agentId: "worker" });
    expect(run("review")).toEqual({ writableRoots: ["/opt/shared", "/opt/review"], toolchainPaths: ["/opt/shared-sdk", "/opt/review-sdk"], httpsHosts: ["shared.example.com", "review.example.com"] });
    for (const other of [run("implementation"), run(undefined)]) {
      expect(other).toEqual({ writableRoots: ["/opt/shared"], toolchainPaths: ["/opt/shared-sdk"], httpsHosts: ["shared.example.com"] });
    }
  });

  test("AC-5.2: a stage's entries do not reach a same-named stage of another repository", async () => {
    const config = await load({
      repositories: { one: {}, two: {} },
      stagesOf: { one: { review: { httpsHosts: ["review.example.com"] } } },
    });
    const hosts = (repositoryId: string) => resolveRunAccess(config, { repositoryId, stageId: "review", agentId: "worker" }).httpsHosts;
    expect(hosts("one")).toEqual(["review.example.com"]);
    expect(hosts("two")).toEqual([]);
  });

  describe("deprecated names", () => {
    test("AC-6.1: agents.<id>.writableRoots is that agent's settings.writableRoots", async () => {
      const config = await load({
        root: { writableRoots: ["/opt/root"] },
        agents: { worker: { extra: { writableRoots: ["~/.cache/legacy", "/opt/cache"] } }, other: {} },
      });
      expect(resolveRunAccess(config, RUN).writableRoots).toEqual(["/opt/root", path.join(homedir(), ".cache/legacy"), "/opt/cache"]);
      expect(resolveRunAccess(config, { ...RUN, agentId: "other" }).writableRoots).toEqual(["/opt/root"]);
    });

    test("AC-6.2: loading warns naming the key and the agent; the current spelling does not", async () => {
      const old = await load({ agents: { worker: { extra: { writableRoots: ["/opt/cache"] } } } });
      const warnings = old.warnings.filter((warning) => warning.includes("writableRoots"));
      expect(warnings).toHaveLength(1);
      for (const word of ["deprecated", "worker", "settings.writableRoots"]) expect(warnings[0]).toContain(word);
      const current = await load({ agents: { worker: { settings: { writableRoots: ["/opt/cache"] } } } });
      expect(current.warnings.filter((warning) => warning.includes("writableRoots"))).toEqual([]);
    });

    test("AC-7.1: agentToolchainPaths.paths is that repository's settings.toolchainPaths", async () => {
      const config = await load({
        root: { toolchainPaths: ["/opt/root-sdk"] },
        repositories: { one: { extra: { agentToolchainPaths: { paths: ["/opt/sdk", "/opt/tools"] } } }, two: {} },
      });
      expect(resolveRunAccess(config, { ...RUN, repositoryId: "one" }).toolchainPaths).toEqual(["/opt/root-sdk", "/opt/sdk", "/opt/tools"]);
      expect(resolveRunAccess(config, { ...RUN, repositoryId: "two" }).toolchainPaths).toEqual(["/opt/root-sdk"]);
    });

    test("AC-7.2: loading warns naming the key and the repository; the old validation still applies", async () => {
      const old = await load({ repositories: { sample: { extra: { agentToolchainPaths: { paths: ["/opt/sdk"] } } } } });
      const warnings = old.warnings.filter((warning) => warning.includes("agentToolchainPaths.paths"));
      expect(warnings).toHaveLength(1);
      for (const word of ["deprecated", "sample", "settings.toolchainPaths"]) expect(warnings[0]).toContain(word);
      const current = await load({ repositories: { sample: { settings: { toolchainPaths: ["/opt/sdk"] } } } });
      expect(current.warnings.filter((warning) => warning.includes("agentToolchainPaths"))).toEqual([]);
      expect(await rejection({ repositories: { sample: { extra: { agentToolchainPaths: { paths: ["sdk/bin"] } } } } })).toMatch(/absolute/);
    });

    test("AC-8.1: agentEgress.httpsHosts is that repository's settings.httpsHosts", async () => {
      const config = await load({
        root: { httpsHosts: ["root.example.com"] },
        repositories: { one: { extra: { agentEgress: { httpsHosts: ["registry.example.com", "api.example.org"] } } }, two: {} },
      });
      expect(resolveRunAccess(config, { ...RUN, repositoryId: "one" }).httpsHosts).toEqual(["root.example.com", "registry.example.com", "api.example.org"]);
      expect(resolveRunAccess(config, { ...RUN, repositoryId: "two" }).httpsHosts).toEqual(["root.example.com"]);
    });

    test("AC-8.2: loading warns naming the key and repository; other agentEgress keys stay quiet; the list is still validated", async () => {
      const old = await load({ repositories: { sample: { extra: { agentEgress: { httpsHosts: ["registry.example.com"] } } } } });
      const warnings = old.warnings.filter((warning) => warning.includes("agentEgress.httpsHosts"));
      expect(warnings).toHaveLength(1);
      for (const word of ["deprecated", "sample", "settings.httpsHosts"]) expect(warnings[0]).toContain(word);
      const rest = await load({ repositories: { sample: { extra: { agentEgress: { allowLoopbackMcp: false, localServices: [] } } } } });
      expect(rest.warnings.filter((warning) => warning.includes("agentEgress"))).toEqual([]);
      expect(rest.repositories.sample!.agentEgress?.allowLoopbackMcp).toBe(false);
      expect(await rejection({ repositories: { sample: { extra: { agentEgress: { httpsHosts: ["https://x"] } } } } })).toContain("httpsHosts");
    });

    test("AC-9.1: a configuration with only the deprecated names resolves to the declared lists", async () => {
      const config = await load({
        repositories: { repo: { extra: { agentToolchainPaths: { paths: ["/opt/sdk", "/opt/tools"] }, agentEgress: { httpsHosts: ["registry.example.com", "api.example.org"] } } }, second: {} },
        agents: { worker: { extra: { writableRoots: ["~/.cache/a", "/opt/b"] } } },
      });
      expect(config.warnings.filter((warning) => /writableRoots|agentToolchainPaths\.paths|agentEgress\.httpsHosts/.test(warning))).toHaveLength(3);
      expect(resolveRunAccess(config, RUN)).toEqual({
        writableRoots: [path.join(homedir(), ".cache/a"), "/opt/b"],
        toolchainPaths: ["/opt/sdk", "/opt/tools"],
        httpsHosts: ["registry.example.com", "api.example.org"],
      });
      expect(resolveRunAccess(config, { ...RUN, repositoryId: "second", agentId: "worker" }).toolchainPaths).toEqual([]);
      expect(resolveRunAccess(config, { ...RUN, repositoryId: "second", agentId: "worker" }).httpsHosts).toEqual([]);
    });
  });
});


describe("AC-5: settings.httpsHosts entries are validated like agentEgress.httpsHosts", () => {
  const PATHS: Record<Level, string> = {
    root: "settings.httpsHosts",
    repository: "repositories.repo.settings.httpsHosts",
    stage: "stage \"implementation\"",
    harness: "runners.claude.settings.httpsHosts",
    agent: "agents.worker.settings.httpsHosts",
  };
  const RULES: Array<[string, string]> = [
    ["https://x.example.com", "schemes are not allowed"],
    ["*.example.com", "wildcards are not allowed"],
    ["10.0.0.1", "IP literals are not allowed"],
    ["x.example.com:8080", "ports are not allowed"],
    ["X.example.com", "must be lowercase"],
    ["localhost", "must be a fully qualified DNS name"],
  ];

  for (const level of LEVELS) {
    test(`AC-5.1: ${level} level rejects each bad entry naming entry and level`, async () => {
      for (const [bad, rule] of RULES) {
        const message = await rejection(at(level, { httpsHosts: [bad] }));
        expect(message).toContain(bad);
        expect(message).toContain(rule);
        expect(message).toContain(PATHS[level]);
      }
      const duplicate = await rejection(at(level, { httpsHosts: ["a.example.com", "a.example.com"] }));
      expect(duplicate).toContain("duplicate of httpsHosts[0]");
      expect(duplicate).toContain(PATHS[level]);
    });
  }

  test("AC-5.2: a bad entry after a valid one names its index; the deprecated key rejects the same entry", async () => {
    const message = await rejection({ root: { httpsHosts: ["ok.example.com", "https://bad.example.com"] } });
    expect(message).toContain("https://bad.example.com");
    expect(message).toContain("settings.httpsHosts");
    expect(message).toContain("1");
    const old = await rejection({ repositories: { repo: { extra: { agentEgress: { httpsHosts: ["https://bad.example.com"] } } } } });
    expect(old).toContain("schemes are not allowed");
    const valid = (tag: string) => ({ httpsHosts: [`${tag}.example.com`] });
    await load(merge(...LEVELS.map((level) => at(level, valid(level)))));
  });
});

describe("a native script step's access", () => {
  const step = (settings: Record<string, unknown>) => [{ task: "script.run", with: { script: "/opt/deploy.ts", recovery: "replay-safe", settings } }];
  const levels = (stepSettings: Record<string, unknown>, extra: Levels = {}): Levels => ({
    root: { writableRoots: ["/opt/a", "/opt/shared"], toolchainPaths: ["/opt/sdk-a", "/opt/sdk-shared"], httpsHosts: ["root.example.com", "shared.example.com"] },
    repositories: {
      repo: {
        settings: { writableRoots: ["/opt/b", "/opt/shared"], toolchainPaths: ["/opt/sdk-shared"], httpsHosts: ["repo.example.com", "shared.example.com"] },
        extra: { agentToolchainPaths: { paths: ["/opt/sdk-b"] }, agentEgress: { httpsHosts: ["legacy.example.com"] } },
      },
    },
    stages: { implementation: { writableRoots: ["/opt/c"], toolchainPaths: ["/opt/sdk-c"], httpsHosts: ["stage.example.com"] } },
    actions: step(stepSettings),
    ...extra,
  });
  const resolve = async (stepSettings: Record<string, unknown>) => {
    const config = await load(levels(stepSettings), { compile: true });
    const stage = config.pipelines.repo!.stages.find((candidate) => candidate.id === "implementation")! as unknown as { actions: Array<{ with: { settings: Record<string, string[]> } }> };
    return resolveStepAccess(config, { repositoryId: "repo", stageId: "implementation" }, stage.actions[0]!.with.settings);
  };

  test("AC-5.1: writable roots are the union of root, repository, stage and step in that order, once each", async () => {
    const access = await resolve({ writableRoots: ["/opt/d", "/opt/a"] });
    expect(access.writableRoots).toEqual(["/opt/a", "/opt/shared", "/opt/b", "/opt/c", "/opt/d"]);
  });

  test("AC-6.1: toolchain paths are the ordered union, the deprecated repository name included; a relative step entry is rejected", async () => {
    const access = await resolve({ toolchainPaths: ["/opt/sdk-d", "/opt/sdk-a"] });
    expect(access.toolchainPaths).toEqual(["/opt/sdk-a", "/opt/sdk-shared", "/opt/sdk-b", "/opt/sdk-c", "/opt/sdk-d"]);
    const message = await rejection(levels({ toolchainPaths: ["relative/sdk"] }), { compile: true });
    expect(message).toContain("must be an absolute path");
  });

  test("AC-7.1: https hosts are the ordered union, the deprecated repository name included; a wildcard step host is rejected like other levels", async () => {
    const access = await resolve({ httpsHosts: ["step.example.com", "root.example.com"] });
    expect(access.httpsHosts).toEqual(["root.example.com", "shared.example.com", "legacy.example.com", "repo.example.com", "stage.example.com", "step.example.com"]);
    const message = await rejection(levels({ httpsHosts: ["*.example.com"] }), { compile: true });
    expect(message).toContain('httpsHosts[0] "*.example.com": wildcards are not allowed');
  });
});
