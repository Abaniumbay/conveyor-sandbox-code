import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { resolveMcpServers } from "../../src/config/mcp-servers";
import { resolveFilesystemPath } from "../../src/core/paths";

import { load, rejection, type Levels, type Servers } from "./mcp-servers-fixture";

const at = { repositoryId: "repo", stageId: "implementation", agentId: "worker" };

describe("settings.mcpServers is accepted at every level", () => {
  const full = { command: "a-cmd", args: ["x"], env: { K: "v" }, startupTimeoutSec: 30, enabledTools: ["t1"], readOnlyTools: ["t1"], gitExclude: [".a/"] };

  test("AC-1.1: full definitions, partial definitions and false load as written at each level, and no level reaches the harness settings", async () => {
    const config = await load({
      root: { a: full },
      repositories: { repo: { servers: { a: { enabledTools: ["t2"] }, b: false } } },
      stages: { implementation: { a: { args: ["y"] } } },
      harnesses: { claude: { a: { startupTimeoutSec: 5 } } },
      agents: { worker: { servers: { c: { command: "c-cmd" } } } },
    });
    expect(config.settings.mcpServers).toEqual({ a: full });
    expect(config.repositories.repo!.settings.mcpServers).toEqual({ a: { enabledTools: ["t2"] }, b: false });
    const stage = config.pipelines.repo!.stages.find((candidate) => candidate.id === "implementation")!;
    expect("settings" in stage && stage.settings.mcpServers).toEqual({ a: { args: ["y"] } });
    expect((config.runners.claude as { mcpServers?: unknown }).mcpServers).toEqual({ a: { startupTimeoutSec: 5 } });
    expect(config.agents.worker!.mcpServers).toEqual({ c: { command: "c-cmd" } });
    expect(config.agents.worker!.harnessSettings).toEqual({});
  });

  const bad: Array<[string, unknown, string]> = [
    ["conveyor", { command: "x" }, "reserved"],
    ["bad name", { command: "x" }, "plain server name"],
    ["s", { command: "" }, "command"],
    ["s", { command: "x", enabledTools: [] }, "enabledTools"],
    ["s", { command: "x", readOnlyTools: [] }, "readOnlyTools"],
    ["s", { command: "x", readOnlyTools: [""] }, "readOnlyTools"],
    ["s", { command: "x", readOnlyTools: "find_symbol" }, "readOnlyTools"],
    ["s", { command: "x", readOnlyTools: [1] }, "readOnlyTools"],
    ["s", { command: "x", bogus: 1 }, "bogus"],
    ["s", true, "Invalid input"],
    ["s", { command: "x", env: { "bad-name": "v" } }, "bad-name"],
  ];
  const place: Array<[string, (servers: Servers) => Levels, string]> = [
    ["root", (servers) => ({ root: servers }), "settings.mcpServers"],
    ["repository", (servers) => ({ repositories: { sample: { servers } } }), "repositories.sample.settings.mcpServers"],
    ["stage", (servers) => ({ stages: { implementation: servers } }), "settings.mcpServers"],
    ["harness", (servers) => ({ harnesses: { claude: servers } }), "runners.claude.settings.mcpServers"],
    ["agent", (servers) => ({ agents: { worker: { servers } } }), "agents.worker.settings.mcpServers"],
  ];
  for (const [level, levels, where] of place) {
    for (const [name, value, reason] of bad) {
      test(`AC-1.2: ${level} level rejects ${name} ${JSON.stringify(value)}`, async () => {
        const message = await rejection(levels({ ok: { command: "fine" }, [name]: value }));
        expect(message).toContain(`${where}.${name}`);
        expect(message).toContain(reason);
      });
    }
  }

  test("AC-1.3: env values are home-expanded and path-resolved at every level", async () => {
    const env = { SERENA_HOME: "~/.serena" };
    const config = await load({ root: { a: { command: "a", env } }, repositories: { repo: { servers: { b: { command: "b", env } } } } });
    const expected = resolveFilesystemPath(path.join(homedir(), ".serena"));
    expect((config.settings.mcpServers!.a as { env: Record<string, string> }).env.SERENA_HOME).toBe(expected);
    expect((config.repositories.repo!.settings.mcpServers!.b as { env: Record<string, string> }).env.SERENA_HOME).toBe(expected);
  });
});

describe("the one resolver", () => {
  test("AC-2.1: a root server resolves for every repository, stage and agent", async () => {
    const config = await load({
      root: { helper: { command: "helper", args: ["--root"], env: { A: "1" } } },
      repositories: { one: { stages: ["implementation"] }, two: { stages: ["review"] } },
      agents: { worker: {}, other: { harness: "codex" } },
    });
    for (const [repositoryId, stageId] of [["one", "implementation"], ["two", "review"], ["one", undefined]] as const) {
      for (const agentId of ["worker", "other"]) {
        expect(resolveMcpServers(config, { repositoryId, stageId, agentId })).toEqual({ helper: { command: "helper", args: ["--root"], env: { A: "1" } } });
      }
    }
  });

  test("AC-3.1: a repository server resolves only for that repository", async () => {
    const config = await load({
      root: { shared: { command: "shared" } },
      repositories: { one: { servers: { "only-one": { command: "x" } } }, two: {} },
    });
    expect(resolveMcpServers(config, { repositoryId: "one", stageId: "review", agentId: "worker" })["only-one"]).toMatchObject({ command: "x" });
    for (const repositoryId of ["two", undefined]) {
      expect(resolveMcpServers(config, { repositoryId, stageId: "review", agentId: "worker" })).toEqual({ shared: { command: "shared", args: [], env: {} } });
    }
  });

  test("AC-4.1: a stage server resolves only for that stage", async () => {
    const config = await load({ stages: { review: { lint: { command: "lint" } } } });
    expect(Object.keys(resolveMcpServers(config, { ...at, stageId: "review" }))).toEqual(["lint"]);
    expect(resolveMcpServers(config, at)).toEqual({});
    expect(resolveMcpServers(config, { ...at, stageId: undefined })).toEqual({});
  });

  test("AC-5.1: a partial changes only the fields it sets, level by level", async () => {
    const root = { serena: { command: "serena", args: ["a"], startupTimeoutSec: 60, enabledTools: ["t1", "t2"] } };
    const repository = { serena: { enabledTools: ["t3"] } };
    const stage = { serena: { args: ["b", "c"] } };
    const harness = { serena: { startupTimeoutSec: 5 } };
    const agent = { serena: { enabledTools: ["t4"] } };
    const resolve = async (levels: Levels) => resolveMcpServers(await load(levels), at).serena;
    expect(await resolve({ root, repositories: { repo: { servers: repository } } })).toEqual({ command: "serena", args: ["a"], env: {}, startupTimeoutSec: 60, enabledTools: ["t3"] });
    expect(await resolve({ root, repositories: { repo: { servers: repository } }, stages: { implementation: stage } })).toEqual({ command: "serena", args: ["b", "c"], env: {}, startupTimeoutSec: 60, enabledTools: ["t3"] });
    expect(await resolve({ root, repositories: { repo: { servers: repository } }, stages: { implementation: stage }, harnesses: { claude: harness } })).toEqual({ command: "serena", args: ["b", "c"], env: {}, startupTimeoutSec: 5, enabledTools: ["t3"] });
    expect(await resolve({ root, repositories: { repo: { servers: repository } }, stages: { implementation: stage }, harnesses: { claude: harness }, agents: { worker: { servers: agent } } }))
      .toEqual({ command: "serena", args: ["b", "c"], env: {}, startupTimeoutSec: 5, enabledTools: ["t4"] });
  });

  test("AC-5.3: partials at every level over a server a level above defines load", async () => {
    const config = await load({
      root: { helper: { command: "helper" } },
      repositories: { repo: { servers: { helper: { enabledTools: ["a"] } } } },
      stages: { implementation: { helper: { args: ["b"] } } },
      harnesses: { claude: { helper: { enabledTools: ["c"] } } },
      agents: { worker: { servers: { helper: { args: ["d"] } } } },
    });
    expect(resolveMcpServers(config, at).helper).toMatchObject({ command: "helper", args: ["d"], enabledTools: ["c"] });
  });

  test("AC-6.1: false removes a server below its level only", async () => {
    const root = { a: { command: "a" }, b: { command: "b" }, c: { command: "c" } };
    const config = await load({
      root,
      repositories: { one: { servers: { a: false } }, two: {} },
      stages: { review: { b: false } },
      harnesses: { claude: { c: false, nobody: false } },
      agents: { worker: {}, other: { harness: "codex" } },
    });
    const names = (repositoryId: string, stageId: string, agentId: string) => Object.keys(resolveMcpServers(config, { repositoryId, stageId, agentId })).sort();
    expect(names("one", "review", "worker")).toEqual([]);
    expect(names("two", "review", "worker")).toEqual(["a"]);
    expect(names("one", "implementation", "other")).toEqual(["b", "c"]);
    expect(names("two", "implementation", "other")).toEqual(["a", "b", "c"]);
  });

  test("AC-7.1: the last level in the order root, repository, stage, harness, agent wins whatever the written order", async () => {
    const defined = (command: string) => ({ x: { command } });
    const levels: Levels = {
      agents: { worker: { servers: defined("a") } },
      harnesses: { claude: defined("h") },
      stages: { implementation: defined("s") },
      repositories: { repo: { servers: defined("p") } },
      root: defined("r"),
    };
    const command = async (levels: Levels) => resolveMcpServers(await load(levels), at).x?.command;
    expect(await command(levels)).toBe("a");
    delete levels.agents;
    expect(await command(levels)).toBe("h");
    delete levels.harnesses;
    expect(await command(levels)).toBe("s");
    delete levels.stages;
    expect(await command(levels)).toBe("p");
    delete levels.repositories;
    expect(await command(levels)).toBe("r");
  });

  test("AC-7.2: an agent definition applies after a repository's false and keeps nothing of the root's", async () => {
    const config = await load({
      root: { x: { command: "root-x", args: ["r"] } },
      repositories: { repo: { servers: { x: false } } },
      agents: { worker: { servers: { x: { command: "agent-x" } } }, other: {} },
    });
    expect(resolveMcpServers(config, at).x).toEqual({ command: "agent-x", args: [], env: {} });
    expect(resolveMcpServers(config, { ...at, agentId: "other" }).x).toBeUndefined();
    const variant = await load({
      root: { x: { command: "root-x", args: ["r"] } },
      stages: { implementation: { x: false } },
      harnesses: { claude: { x: { command: "harness-x" } } },
    });
    expect(resolveMcpServers(variant, at).x).toEqual({ command: "harness-x", args: [], env: {} });
  });

  test("AC-9.1/9.3: the deprecated agents.<id>.mcpServers is the agent level, after a repository's false", async () => {
    const serena = { command: "serena", args: ["--project-from-cwd"], env: { SERENA_HOME: "~/.serena" }, startupTimeoutSec: 60, enabledTools: ["find_symbol"], gitExclude: [".serena/"] };
    const expected = { serena: { ...serena, env: { SERENA_HOME: resolveFilesystemPath(path.join(homedir(), ".serena")) } } };
    const deprecated = await load({ agents: { worker: { legacy: { serena } } } });
    const current = await load({ agents: { worker: { servers: { serena } } } });
    expect(resolveMcpServers(deprecated, at)).toEqual(expected);
    expect(resolveMcpServers(current, at)).toEqual(expected);
    const afterFalse = await load({ repositories: { repo: { servers: { serena: false } } }, agents: { worker: { legacy: { serena } } } });
    expect(resolveMcpServers(afterFalse, at)).toEqual(expected);
    expect(resolveMcpServers(await load({}), at)).toEqual({});
  });
});

describe("a server without a command is a configuration error", () => {
  const partial = { helper: { enabledTools: ["find_symbol"] } };
  const levels: Array<[string, Levels, string]> = [
    ["root", { root: partial }, "settings.mcpServers.helper"],
    ["repository", { repositories: { sample: { servers: partial } } }, "repositories.sample.settings.mcpServers.helper"],
    ["stage", { stages: { review: partial } }, "pipelines.repo.stages.1.settings.mcpServers.helper"],
    ["harness", { harnesses: { claude: partial } }, "runners.claude.settings.mcpServers.helper"],
    ["agent", { agents: { worker: { servers: partial } } }, "agents.worker.settings.mcpServers.helper"],
  ];
  for (const [level, config, where] of levels) {
    test(`AC-8.1: the ${level} level is named`, async () => {
      const message = await rejection({ repositories: { sample: {}, ...(level === "stage" ? { repo: {} } : {}) }, ...config });
      expect(message).toContain(where);
      expect(message).toContain("no command");
    });
  }

  test("AC-8.3: a partial that only meets a false is an error, and a later full definition fixes it", async () => {
    const levels: Levels = {
      root: { helper: { command: "helper" } },
      repositories: { repo: { servers: { helper: false } } },
      stages: { implementation: { helper: { enabledTools: ["x"] } } },
    };
    const message = await rejection(levels);
    expect(message).toContain("pipelines.repo.stages.0.settings.mcpServers.helper");
    expect(message).toContain("no command");
    const config = await load({ ...levels, agents: { worker: { servers: { helper: { command: "agent-helper" } } } } });
    expect(resolveMcpServers(config, at).helper).toMatchObject({ command: "agent-helper" });
  });

  test("AC-8.5: only the stages an agent runs in are checked: a partial over a stage's command loads when the agent runs only there", async () => {
    const levels: Levels = {
      repositories: { repo: { stages: ["implementation"] } },
      stages: { implementation: { helper: { command: "helper" } } },
      agents: { worker: { servers: { helper: { enabledTools: ["find_symbol"] } } } },
    };
    const config = await load(levels);
    expect(resolveMcpServers(config, at).helper).toMatchObject({ command: "helper", enabledTools: ["find_symbol"] });
  });

  test("AC-8.5: the same partial is rejected, naming the agent level, when the agent also runs in a stage that does not define the command", async () => {
    const message = await rejection({
      repositories: { repo: { stages: ["implementation", "review"] } },
      stages: { implementation: { helper: { command: "helper" } } },
      agents: { worker: { servers: { helper: { enabledTools: ["find_symbol"] } } } },
    });
    expect(message).toContain("agents.worker.settings.mcpServers.helper");
    expect(message).toContain("no command");
  });

  test("AC-8.4: only the repository that leaves a server without a command is named", async () => {
    const message = await rejection({
      root: { defined: { command: "defined" } },
      repositories: { good: { servers: { defined: { enabledTools: ["x"] } } }, bad: { servers: { nobody: { args: ["x"] } } } },
    });
    expect(message).toContain("repositories.bad.settings.mcpServers.nobody");
    expect(message).not.toContain("repositories.good");
    expect(message.match(/nobody/g)).toHaveLength(2);
  });
});

describe("the deprecated agents.<id>.mcpServers", () => {
  test("AC-9.2: warns naming the agent and the replacement; the current name does not", async () => {
    const serena = { command: "serena" };
    expect((await load({ agents: { worker: { legacy: { serena } } } })).warnings)
      .toContain("agent mcpServers is deprecated, used by worker: move it to the agent's settings.mcpServers (same names and values)");
    expect((await load({ agents: { worker: { servers: { serena } } } })).warnings!.filter((warning) => warning.startsWith("agent "))).toEqual([]);
  });

  test("AC-10.1: both names together are rejected", async () => {
    const message = await rejection({ agents: { worker: { legacy: { a: { command: "x" } }, servers: { b: { command: "y" } } } } });
    expect(message).toContain("agents.worker.mcpServers");
    expect(message).toContain('is the deprecated name of settings.mcpServers: set only "settings.mcpServers"');
  });
});

describe("readOnlyTools for read-only agents", () => {
  const readOnly = { worker: { access: "read-only" as const } };
  const serena = { command: "serena", enabledTools: ["find_symbol", "replace_symbol_body"], readOnlyTools: ["find_symbol"] };
  const matching = (warnings: string[] | undefined) => (warnings ?? []).filter((warning) => warning.includes("readOnlyTools") || warning.includes("withheld"));

  test("AC-1.1: readOnlyTools alone or beside a full definition loads as written at root, repository, stage and harness levels", async () => {
    const config = await load({
      root: { a: { command: "a-cmd", enabledTools: ["t1", "t2"], readOnlyTools: ["t1"] } },
      repositories: { repo: { servers: { a: { readOnlyTools: ["t3"] } } } },
      stages: { implementation: { a: { readOnlyTools: ["t4"] } } },
      harnesses: { claude: { a: { readOnlyTools: ["t5"] } } },
    });
    expect(config.settings.mcpServers).toEqual({ a: { command: "a-cmd", enabledTools: ["t1", "t2"], readOnlyTools: ["t1"] } });
    expect(config.repositories.repo!.settings.mcpServers).toEqual({ a: { readOnlyTools: ["t3"] } });
    const stage = config.pipelines.repo!.stages.find((candidate) => candidate.id === "implementation")!;
    expect("settings" in stage && stage.settings.mcpServers).toEqual({ a: { readOnlyTools: ["t4"] } });
    expect((config.runners.claude as { mcpServers?: unknown }).mcpServers).toEqual({ a: { readOnlyTools: ["t5"] } });
  });

  test("AC-2.1: a read-only agent's server is limited to readOnlyTools and carries no readOnlyTools key", async () => {
    const config = await load({ root: { serena }, agents: readOnly });
    expect(resolveMcpServers(config, at)).toEqual({ serena: { command: "serena", args: [], env: {}, enabledTools: ["find_symbol"] } });
  });

  test("AC-2.2: readOnlyTools alone still limits a read-only agent's server", async () => {
    const config = await load({ root: { lookup: { command: "lookup", readOnlyTools: ["search", "read"] } }, agents: readOnly });
    expect(resolveMcpServers(config, at)).toEqual({ lookup: { command: "lookup", args: [], env: {}, enabledTools: ["search", "read"] } });
  });

  test("AC-2.3: readOnlyTools merges by level and a lower enabledTools never replaces it", async () => {
    const levels: Levels = { root: { s: { command: "s", readOnlyTools: ["r1"] } }, agents: readOnly };
    const tools = async (more: Levels) => resolveMcpServers(await load({ ...levels, ...more }), at).s;
    expect((await tools({}))!.enabledTools).toEqual(["r1"]);
    const repository = { repositories: { repo: { servers: { s: { readOnlyTools: ["r2"] } } } } };
    expect((await tools(repository))!.enabledTools).toEqual(["r2"]);
    const stage = { ...repository, stages: { implementation: { s: { enabledTools: ["w1"] } } } };
    expect((await tools(stage))!.enabledTools).toEqual(["r2"]);
    const harness = await tools({ ...stage, harnesses: { claude: { s: { args: ["h"] } } } });
    expect(harness).toMatchObject({ enabledTools: ["r2"], args: ["h"] });
  });

  test("AC-3.1: a workspace-write agent gets enabledTools and ignores readOnlyTools", async () => {
    const config = await load({ root: { serena } });
    expect(resolveMcpServers(config, at)).toEqual({ serena: { command: "serena", args: [], env: {}, enabledTools: ["find_symbol", "replace_symbol_body"] } });
  });

  test("AC-3.2: a workspace-write agent whose server has only readOnlyTools gets no tool limit", async () => {
    const config = await load({ root: { lookup: { command: "lookup", readOnlyTools: ["search"] } } });
    expect(resolveMcpServers(config, at)).toEqual({ lookup: { command: "lookup", args: [], env: {} } });
  });

  test("AC-4.1: a read-only agent's server without readOnlyTools is dropped, with or without enabledTools", async () => {
    const root = { limited: { command: "l", enabledTools: ["find_symbol"] }, open: { command: "o" }, ro: { command: "r", readOnlyTools: ["find_symbol"] } };
    expect(Object.keys(resolveMcpServers(await load({ root, agents: readOnly }), at))).toEqual(["ro"]);
    expect(Object.keys(resolveMcpServers(await load({ root }), at))).toEqual(["limited", "open", "ro"]);
  });

  test("AC-4.2: the withholding follows the agent's access, not the server", async () => {
    const config = await load({
      root: { serena: { command: "serena", enabledTools: ["find_symbol"] } },
      agents: { reader: { access: "read-only" }, writer: { access: "workspace-write" } },
    });
    expect(resolveMcpServers(config, { ...at, agentId: "reader" })).toEqual({});
    expect(resolveMcpServers(config, { ...at, agentId: "writer" })).toEqual({ serena: { command: "serena", args: [], env: {}, enabledTools: ["find_symbol"] } });
  });

  test("AC-5.1: a withheld server is one warning naming the agent and the server, though the agent runs in two stages", async () => {
    const config = await load({ root: { serena: { command: "serena", enabledTools: ["find_symbol"] } }, agents: readOnly });
    const found = matching(config.warnings);
    expect(found).toHaveLength(1);
    for (const word of ["worker", "serena", "readOnlyTools", "withheld"]) expect(found[0]).toContain(word);
  });

  test("AC-5.2: nothing withheld, nothing warned", async () => {
    const bare = { serena: { command: "serena", enabledTools: ["find_symbol"] } };
    expect(matching((await load({ root: { serena }, agents: readOnly })).warnings)).toEqual([]);
    expect(matching((await load({ root: bare })).warnings)).toEqual([]);
    expect(matching((await load({ root: bare, agents: { worker: { access: "read-only", servers: { serena: false } } } })).warnings)).toEqual([]);
    expect(matching((await load({ root: bare, repositories: { repo: { servers: { serena: false } } }, agents: readOnly })).warnings)).toEqual([]);
  });

  test("AC-6.1: readOnlyTools at agent level is rejected, for any access, also as a partial", async () => {
    for (const access of ["read-only", "workspace-write"] as const) {
      const message = await rejection({ agents: { worker: { access, servers: { s: { command: "x", readOnlyTools: ["find_symbol"] } } } } });
      expect(message).toContain("agents.worker.settings.mcpServers.s");
      expect(message).toContain("read-only lists are defined above agent level");
    }
    const partial = await rejection({ root: { s: { command: "x" } }, agents: { worker: { servers: { s: { readOnlyTools: ["t"] } } } } });
    expect(partial).toContain("agents.worker.settings.mcpServers.s");
    expect(partial).toContain("read-only lists are defined above agent level");
  });

  test("AC-6.2: the deprecated agents.<id>.mcpServers is rejected the same way", async () => {
    const message = await rejection({ agents: { worker: { legacy: { s: { command: "x", readOnlyTools: ["find_symbol"] } } } } });
    expect(message).toContain("agents.worker.mcpServers.s");
    expect(message).toContain("read-only lists are defined above agent level");
  });

  test("AC-6.3: readOnlyTools above agent level and an agent enabledTools partial still load", async () => {
    const config = await load({ harnesses: { claude: { s: { command: "s", readOnlyTools: ["r"] } } }, agents: { worker: { servers: { s: { enabledTools: ["w"] } } } } });
    expect(resolveMcpServers(config, at).s).toMatchObject({ enabledTools: ["w"] });
  });
});

describe("a server's toolchainPaths", () => {
  const engine = { command: "/opt/engine-mcp/bin/engine", toolchainPaths: ["/opt/engine-mcp"] };
  const levelsFor: Array<[string, (servers: Servers) => Levels, string]> = [
    ["root", (servers) => ({ root: servers }), "settings.mcpServers"],
    ["repository", (servers) => ({ repositories: { repo: { servers } } }), "repositories.repo.settings.mcpServers"],
    ["stage", (servers) => ({ stages: { implementation: servers } }), "settings.mcpServers"],
    ["harness", (servers) => ({ harnesses: { claude: servers } }), "runners.claude.settings.mcpServers"],
    ["agent", (servers) => ({ agents: { worker: { servers } } }), "agents.worker.settings.mcpServers"],
  ];
  const temporary: string[] = [];
  afterEach(async () => {
    await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
  });

  for (const [level, levels] of levelsFor) {
    test(`AC-1.1: ${level} level accepts toolchainPaths and the resolved server carries it`, async () => {
      const config = await load(levels({ engine }));
      expect(resolveMcpServers(config, at).engine).toEqual({ command: engine.command, args: [], env: {}, toolchainPaths: ["/opt/engine-mcp"] });
    });
  }

  test("AC-1.2: toolchainPaths merges field by field, the later level replacing the list, and is absent when unset", async () => {
    const kept = await load({ repositories: { repo: { servers: { helper: { command: "helper", toolchainPaths: ["/opt/a"] } } } }, agents: { worker: { servers: { helper: { enabledTools: ["t"] } } } } });
    expect(resolveMcpServers(kept, at).helper).toEqual({ command: "helper", args: [], env: {}, enabledTools: ["t"], toolchainPaths: ["/opt/a"] });
    const replaced = await load({ repositories: { repo: { servers: { helper: { command: "helper", toolchainPaths: ["/opt/a"] } } } }, agents: { worker: { servers: { helper: { toolchainPaths: ["/opt/b"] } } } } });
    expect(resolveMcpServers(replaced, at).helper!.toolchainPaths).toEqual(["/opt/b"]);
    const none = await load({ root: { helper: { command: "helper" } } });
    expect("toolchainPaths" in resolveMcpServers(none, at).helper!).toBe(false);
  });

  test("AC-1.3: entries must be a list of absolute, non-empty paths", async () => {
    const relative = await rejection({ root: { engine: { command: "x", toolchainPaths: ["opt/engine"] } } });
    expect(relative).toContain("absolute");
    expect(relative).toContain("settings.mcpServers.engine.toolchainPaths");
    for (const value of ["/opt/engine", [""]]) {
      expect(await rejection({ root: { engine: { command: "x", toolchainPaths: value } } })).toContain("settings.mcpServers.engine.toolchainPaths");
    }
  });

  test("AC-4.1: a protected location is rejected naming the server, the path and the key", async () => {
    const message = await rejection({ root: { engine: { ...engine, toolchainPaths: ["/tmp/workspaces"] } } });
    for (const part of ["engine", "/tmp/workspaces", "protected service location", "settings.mcpServers.engine.toolchainPaths"]) expect(message).toContain(part);
  });

  for (const [level, levels, where] of levelsFor.slice(1)) {
    for (const entry of ["/tmp/workspaces", "/tmp/workspaces/x", "/tmp", "/", "/tmp/repo", path.join(homedir(), ".ssh")]) {
      test(`AC-4.2: ${level} level rejects ${entry}`, async () => {
        const message = await rejection(levels({ engine: { command: "x", toolchainPaths: [entry] } }));
        expect(message).toContain("engine");
        expect(message).toContain(`"${entry}"`);
        expect(message).toContain(`${where}.engine.toolchainPaths`);
      });
    }
  }

  test("AC-4.3: a symlink into a protected location is rejected with both paths; a plain directory loads", async () => {
    // Under the home: the fixture protects /tmp, its workspaces directory being inside it.
    await mkdir(path.join(homedir(), ".cache"), { recursive: true });
    const directory = await mkdtemp(path.join(homedir(), ".cache", "conveyor-toolchain-link-"));
    temporary.push(directory);
    await mkdir("/tmp/workspaces", { recursive: true });
    await symlink("/tmp/workspaces", path.join(directory, "sdk-link"));
    const plain = path.join(directory, "plain");
    await mkdir(plain);
    const message = await rejection({ root: { engine: { command: "x", toolchainPaths: [path.join(directory, "sdk-link")] } } });
    for (const part of ["engine", path.join(directory, "sdk-link"), "resolves to", resolveFilesystemPath("/tmp/workspaces")]) expect(message).toContain(part);
    const config = await load({ root: { engine: { command: "x", toolchainPaths: [plain] } } });
    expect(resolveMcpServers(config, at).engine!.toolchainPaths).toEqual([plain]);
  });
});
