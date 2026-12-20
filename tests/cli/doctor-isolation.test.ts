import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { doctorChecks, mcpServerChecks, configuredAgentSandboxChecks, type DoctorCommand } from "../../src/cli/commands/doctor";
import type { RunnerConfig } from "../../src/config/schema";
import type { ResolvedMcpServer } from "../../src/config/mcp-servers";
import { load } from "../config/mcp-servers-fixture";
import { load as loadAccess } from "../config/run-access-fixture";

interface IsolationConfig {
  agents: Record<string, { runner: string }>;
  runners: Record<string, RunnerConfig>;
  repositories: Record<string, { agentEgress?: object | undefined }>;
}

const config = (agentEgress: boolean, runner: RunnerConfig = { type: "codex", command: "codex" }): IsolationConfig => ({
  agents: {
    agent: { runner: "agents" },
  },
  runners: {
    agents: runner,
  },
  repositories: {
    app: {
      agentEgress: agentEgress ? { allowLoopbackMcp: true, httpsHosts: [] } : undefined,
    },
  },
});

const succeeds: DoctorCommand = async () => ({ code: 0, output: "" });

describe("configured agent sandbox doctor checks", () => {
  test("the operator guide describes the configured agent sandbox diagnostics", async () => {
    const guide = await readFile(path.join(import.meta.dir, "../../docs/operations.md"), "utf8");

    expect(guide).toMatch(/`agentEgress` report network and PID namespace support \(`Agent sandbox namespaces`\)/);
    expect(guide).toMatch(/the filesystem mounts required by Conveyor's bubblewrap egress wrapper \(`Agent sandbox mounts`\)/);
    expect(guide).toMatch(/Without `agentEgress`, an agent needs no network namespace of its own/);
    expect(guide).not.toContain("user namespace required by Codex's own sandbox");
  });

  test("reports egress namespace and filesystem-mount isolation as available", async () => {
    const commands: string[][] = [];
    const checks = await configuredAgentSandboxChecks(config(true), async (argv) => {
      commands.push(argv);
      return { code: 0, output: "" };
    });

    expect(checks).toEqual([
      { name: "Agent sandbox namespaces", status: "ok", detail: "bwrap can create network and PID namespaces" },
      { name: "Agent sandbox mounts", status: "ok", detail: "bwrap can create the required filesystem mounts" },
    ]);
    expect(commands).toEqual([
      ["bwrap", "--unshare-net", "--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/", "--", "true"],
      ["bwrap", "--unshare-net", "--unshare-pid", "--die-with-parent", "--dev-bind", "/", "/", "--proc", "/proc", "--tmpfs", "/tmp", "--", "true"],
    ]);
  });

  test("names and explains a denied egress namespace capability", async () => {
    const checks = await configuredAgentSandboxChecks(config(true), async (argv) =>
      argv.includes("--unshare-net") ? { code: 1, output: "Creating network namespace failed: Operation not permitted" } : { code: 0, output: "" },
    );

    expect(checks[0]).toEqual({
      name: "Agent sandbox namespaces",
      status: "fail",
      detail: "bwrap cannot create the network and PID namespaces required for agent egress isolation: Creating network namespace failed: Operation not permitted",
      fix: "allow unprivileged user namespaces and network/PID namespace creation for bwrap (for example: sysctl kernel.apparmor_restrict_unprivileged_userns=0, or an AppArmor profile for bwrap)",
    });
  });

  test("names and explains a denied egress filesystem mount capability", async () => {
    const checks = await configuredAgentSandboxChecks(config(true), async (argv) =>
      argv.includes("--tmpfs") ? { code: 1, output: "Creating new namespace failed: Operation not permitted" } : { code: 0, output: "" },
    );

    expect(checks[1]).toEqual({
      name: "Agent sandbox mounts",
      status: "fail",
      detail: "bwrap cannot create the filesystem mounts required for agent egress isolation: Creating new namespace failed: Operation not permitted",
      fix: "allow bwrap to create the bind, proc, and tmpfs mounts in its mount namespace (for example: grant bwrap mount permissions in the host's AppArmor profile)",
    });
  });

  test("reports no sandbox namespace check for repositories without agentEgress", async () => {
    const checks = await configuredAgentSandboxChecks(config(false), async () => ({ code: 1, output: "No permissions to create a new namespace" }));

    expect(checks).toEqual([]);
  });

  test("checks the sandbox for a Claude Code agent, which runs in the same sandbox", async () => {
    const checks = await configuredAgentSandboxChecks(config(true, { type: "claude-code", command: "claude" }), succeeds);

    expect(checks.map((check) => check.name)).toEqual(["Agent sandbox namespaces", "Agent sandbox mounts"]);
  });

  test("reports no sandbox check when no agent runs on a harness", async () => {
    const checks = await configuredAgentSandboxChecks(config(true, { type: "json-process" }), async () => ({ code: 1, output: "No permissions to create a new namespace" }));

    expect(checks).toEqual([]);
  });
});

describe("MCP server doctor checks", () => {
  test("each agent sandbox context reaches the probe: read-only, environment, toolchain directories and egress policy", async () => {
    const tools = await mkdtemp(path.join(tmpdir(), "conveyor-doctor-tools-"));
    try {
      const loaded = await loadAccess({
        repositories: { r: { extra: { agentToolchainPaths: { paths: [tools] }, agentEgress: { httpsHosts: ["example.com"] } } } },
        root: { mcpServers: { serena: { command: "serena", readOnlyTools: ["find_symbol"] } } },
        agents: { darya: { settings: { environment: { A: "b" } }, extra: { workspaceAccess: "read-only" } } },
      });
      let seen: Record<string, unknown> | undefined;
      await mcpServerChecks(loaded, async (_servers, options) => { seen = options as never; return []; });
      expect(seen).toMatchObject({ readOnly: true, env: { A: "b" }, writableRoots: [], toolchainPaths: [await realpath(tools)], egress: { httpsHosts: ["example.com"] } });
    } finally {
      await rm(tools, { recursive: true, force: true });
    }
  });
});

describe("MCP server doctor probes per repository", () => {
  const serena = { command: "serena" };
  /** Every probe call: the repository (by its folder) and the servers it received. */
  function recorder(failures: (repository: string, servers: Record<string, unknown>) => Array<{ server: string; detail: string }> = () => []) {
    const calls: Array<{ repository: string; servers: Record<string, ResolvedMcpServer> }> = [];
    const probe = (async (servers: Record<string, unknown>) => {
      const repository = calls.length;
      calls.push({ repository: String(repository), servers: servers as never });
      return failures(String(repository), servers);
    }) as never;
    return { calls, probe };
  }

  test("AC-3.1: a server resolved by several agents and stages of a repository is probed once", async () => {
    const config = await load({ root: { serena }, agents: { one: {}, two: {} }, runs: { implementation: "one", review: "two" } });
    const { calls, probe } = recorder();
    const checks = await mcpServerChecks(config, probe);
    expect(calls.map((call) => Object.keys(call.servers))).toEqual([["serena"]]);
    expect(checks).toEqual([expect.objectContaining({ name: "mcp repo/serena", status: "ok" })]);
  });

  test("AC-3.2: the same server in two repositories is probed once for each", async () => {
    const config = await load({ root: { serena }, repositories: { alpha: {}, beta: {} } });
    const { calls, probe } = recorder();
    const checks = await mcpServerChecks(config, probe);
    expect(calls).toHaveLength(2);
    expect(checks.map((check) => check.name)).toEqual(["mcp alpha/serena", "mcp beta/serena"]);
  });

  test("AC-3.3: a server of an agent no stage runs is not probed", async () => {
    const config = await load({ root: { serena }, agents: { worker: {}, idle: { servers: { idlesrv: { command: "idlesrv" } } } } });
    const { calls, probe } = recorder();
    await mcpServerChecks(config, probe);
    expect(calls.map((call) => Object.keys(call.servers))).toEqual([["serena"]]);
  });

  test("AC-3.4: a repository with no servers is not probed and has no check", async () => {
    const config = await load({});
    const { calls, probe } = recorder();
    expect(await mcpServerChecks(config, probe)).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("AC-4.1: the same server name with different settings is probed with each repository's definition", async () => {
    const config = await load({ repositories: {
      alpha: { servers: { serena: { command: "serena", args: ["--a"], env: { K: "one" } } } },
      beta: { servers: { serena: { command: "serena", args: ["--b"], env: { K: "two" } } } },
    } });
    const { calls, probe } = recorder();
    await mcpServerChecks(config, probe);
    expect(calls.map((call) => call.servers)).toEqual([
      { serena: { command: "serena", args: ["--a"], env: { K: "one" } } },
      { serena: { command: "serena", args: ["--b"], env: { K: "two" } } },
    ]);
  });

  test("AC-4.2: a repository's field-level override of a root definition is what is probed", async () => {
    const config = await load({
      root: { serena: { command: "serena", args: ["--root"], env: { A: "root" } } },
      repositories: { alpha: { servers: { serena: { args: ["--alpha"] } } }, beta: {} },
    });
    const { calls, probe } = recorder();
    await mcpServerChecks(config, probe);
    expect(calls.map((call) => call.servers.serena)).toEqual([
      { command: "serena", args: ["--alpha"], env: { A: "root" } },
      { command: "serena", args: ["--root"], env: { A: "root" } },
    ]);
  });

  test("AC-4.3: a server defined only at stage level is probed with its definition", async () => {
    const config = await load({ stages: { review: { stagesrv: { command: "stagesrv" } } } });
    const { calls, probe } = recorder();
    await mcpServerChecks(config, probe);
    expect(calls.map((call) => call.servers)).toEqual([{ stagesrv: { command: "stagesrv", args: [], env: {} } }]);
  });

  test("AC-5.1: a repository that removed a server with false does not probe it, another one does", async () => {
    const config = await load({ root: { serena, other: { command: "other" } }, repositories: { alpha: { servers: { serena: false } }, beta: {} } });
    const { calls, probe } = recorder();
    const checks = await mcpServerChecks(config, probe);
    expect(Object.keys(calls[0]!.servers)).toEqual(["other"]);
    expect(Object.keys(calls[1]!.servers).sort()).toEqual(["other", "serena"]);
    expect(checks.map((check) => check.name).sort()).toEqual(["mcp alpha/other", "mcp beta/other", "mcp beta/serena"]);
  });

  test("AC-5.2: a repository that removed its only server is not probed", async () => {
    const config = await load({ root: { serena }, repositories: { repo: { servers: { serena: false } } } });
    const { calls, probe } = recorder();
    expect(await mcpServerChecks(config, probe)).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("AC-5.3: a server removed by an agent-level false is not probed", async () => {
    const config = await load({ root: { serena, other: { command: "other" } }, agents: { darya: { servers: { other: false } } } });
    const { calls, probe } = recorder();
    const checks = await mcpServerChecks(config, probe);
    expect(calls.map((call) => Object.keys(call.servers))).toEqual([["serena"]]);
    expect(checks.map((check) => check.name)).toEqual(["mcp repo/serena"]);
  });

  test("AC-6.1: a failing probe names the repository and the server, and does not fail the other repository", async () => {
    const config = await load({ root: { serena }, repositories: { alpha: {}, beta: {} } });
    const { probe } = recorder((repository) => (repository === "1" ? [{ server: "serena", detail: "exited with status 1 before answering initialize: boom" }] : []));
    const checks = await mcpServerChecks(config, probe);
    const alpha = checks.find((check) => check.name.includes("alpha"))!;
    const beta = checks.find((check) => check.name.includes("beta"))!;
    expect(alpha.status).toBe("ok");
    expect(`${alpha.name} ${alpha.detail}`).not.toContain("beta");
    expect(beta.status).toBe("fail");
    for (const text of ["beta", "serena", "boom"]) expect(`${beta.name} ${beta.detail}`).toContain(text);
    expect(beta.fix).toBeTruthy();
  });

  test("AC-6.3: each failing server of a repository is named separately", async () => {
    const config = await load({ root: { serena, other: { command: "other" } } });
    const { probe } = recorder(() => [{ server: "serena", detail: "x" }, { server: "other", detail: "y" }]);
    const checks = await mcpServerChecks(config, probe);
    expect(checks.map((check) => check.status)).toEqual(["fail", "fail"]);
    for (const server of ["serena", "other"]) {
      const named = checks.filter((check) => check.name.includes(server));
      expect(named).toHaveLength(1);
      expect(`${named[0]!.name} ${named[0]!.detail}`).toContain("repo");
    }
  });
});

describe("doctor probes of a loaded configuration's run access lists", () => {
  test("AC-9.3: the deprecated names and the settings keys give the probe the same roots, toolchain directories and hosts", async () => {
    const tools = await mkdtemp(path.join(tmpdir(), "conveyor-doctor-tools-"));
    const cache = await mkdtemp(path.join(tmpdir(), "conveyor-doctor-cache-"));
    try {
      const serena = { mcpServers: { serena: { command: "serena" } } };
      const deprecated = await loadAccess({
        repositories: { repo: { extra: { agentToolchainPaths: { paths: [tools] }, agentEgress: { httpsHosts: ["example.com"] } } } },
        agents: { darya: { extra: { writableRoots: [cache] }, settings: serena } },
      });
      const current = await loadAccess({
        repositories: { repo: { settings: { toolchainPaths: [tools], httpsHosts: ["example.com"] }, extra: { agentEgress: {} } } },
        agents: { darya: { settings: { ...serena, writableRoots: [cache] } } },
      });
      const seen: Array<Record<string, unknown>> = [];
      for (const config of [deprecated, current]) {
        await mcpServerChecks(config, async (_servers, options) => { seen.push(options as never); return []; });
      }
      expect(seen[0]).toMatchObject({ writableRoots: [await realpath(cache)], toolchainPaths: [await realpath(tools)], egress: { httpsHosts: ["example.com"] } });
      expect(seen[1]).toMatchObject({ writableRoots: seen[0]!.writableRoots, toolchainPaths: seen[0]!.toolchainPaths, egress: { httpsHosts: ["example.com"] } });
    } finally {
      await rm(tools, { recursive: true, force: true });
      await rm(cache, { recursive: true, force: true });
    }
  });

  test("a native stage's own lists reach the probe: writable root, toolchain directory and host", async () => {
    const tools = await mkdtemp(path.join(tmpdir(), "conveyor-doctor-tools-"));
    const cache = await mkdtemp(path.join(tmpdir(), "conveyor-doctor-cache-"));
    try {
      const config = await loadAccess({
        repositories: { repo: { extra: { agentEgress: {} } } },
        stages: { review: { writableRoots: [cache], toolchainPaths: [tools], httpsHosts: ["stage.example.com"] } },
        agents: { darya: { settings: { mcpServers: { serena: { command: "serena" } } } } },
      });
      let seen: Record<string, unknown> | undefined;
      await mcpServerChecks(config, async (_servers, options) => { seen = options as never; return []; });
      expect(seen).toMatchObject({ writableRoots: [await realpath(cache)], toolchainPaths: [await realpath(tools)], egress: { httpsHosts: ["stage.example.com"] } });
    } finally {
      await rm(tools, { recursive: true, force: true });
      await rm(cache, { recursive: true, force: true });
    }
  });
});

describe("MCP server doctor checks of a loaded configuration", () => {
  test("AC-2.4: a server from the root is probed for an agent that defines none, with its resolved definition", async () => {
    const config = await load({ root: { serena: { command: "serena" } }, agents: { darya: {} } });
    let probed: Record<string, unknown> | undefined;
    const failing = await mcpServerChecks(config, async (servers) => { probed = servers; return [{ server: "serena", detail: "boom" }]; });
    expect(probed).toEqual({ serena: { command: "serena", args: [], env: {} } });
    expect(failing.find((check) => check.name === "mcp repo/serena")).toMatchObject({ status: "fail" });
    const passing = await mcpServerChecks(config, async () => []);
    expect(passing.find((check) => check.name === "mcp repo/serena")).toMatchObject({ status: "ok" });
  });

  test("AC-6.3: a server an agent-level false removed is not probed and has no check", async () => {
    const config = await load({ root: { serena: { command: "serena" }, other: { command: "other" } }, agents: { darya: { servers: { other: false } } } });
    let probed: string[] = [];
    const checks = await mcpServerChecks(config, async (servers) => { probed = Object.keys(servers); return []; });
    expect(probed).toEqual(["serena"]);
    expect(checks.map((check) => check.name)).toEqual(["mcp repo/serena"]);
  });

  test("AC-4.4: a read-only agent is probed only with the servers it would start, limited to readOnlyTools", async () => {
    const config = await load({
      root: { serena: { command: "serena", readOnlyTools: ["find_symbol"] }, writes: { command: "w", enabledTools: ["edit"] } },
      agents: { darya: { access: "read-only" } },
    });
    let probed: Record<string, unknown> | undefined;
    const checks = await mcpServerChecks(config, async (servers) => { probed = servers; return []; });
    expect(probed).toEqual({ serena: { command: "serena", args: [], env: {}, enabledTools: ["find_symbol"] } });
    expect(checks.map((check) => check.name)).toEqual(["mcp repo/serena"]);
  });
});

describe("doctor reports MCP probe failures", () => {
  test("AC-6.2: a failing probe fails the doctor report, naming the repository and the server", async () => {
    const config = await loadAccess({ root: { mcpServers: { serena: { command: "serena" } } } });
    const runtime = { execute: async () => ({ code: 0, output: "" }), findTool: () => undefined, probeMcp: async () => [{ server: "serena", detail: "boom" }] } as never;
    const home = await mkdtemp(path.join(tmpdir(), "conveyor-doctor-home-"));
    try {
      const checks = await doctorChecks(home, (config as unknown as { location: string }).location, async () => true, undefined, undefined, runtime);
      const named = checks.filter((check) => `${check.name} ${check.detail}`.includes("serena"));
      expect(named).toHaveLength(1);
      expect(named[0]!.status).toBe("fail");
      expect(`${named[0]!.name} ${named[0]!.detail}`).toContain("repo");
    } finally { await rm(home, { recursive: true, force: true }); }
  });
});

describe("doctor reports run access paths missing on the host", () => {
  const runtime = { execute: async () => ({ code: 0, output: "" }), findTool: () => undefined } as never;
  const checksOf = async (levels: Parameters<typeof loadAccess>[0]) => {
    const config = await loadAccess(levels);
    // The home is a protected service location, so it must not contain the directories under test.
    const home = await mkdtemp(path.join(tmpdir(), "conveyor-doctor-home-"));
    try {
      return await doctorChecks(home, (config as unknown as { location: string }).location, async () => true, undefined, undefined, runtime);
    } finally { await rm(home, { recursive: true, force: true }); }
  };
  const mentioning = (checks: Awaited<ReturnType<typeof checksOf>>, text: string) => checks.filter((c) => `${c.name} ${c.detail}`.includes(text));
  const fresh = async () => realpath(await mkdtemp(path.join(tmpdir(), "conveyor-doctor-paths-")));

  test("AC-1.1: a missing toolchain path names the path and the repository", async () => {
    const dir = await fresh();
    try {
      const missing = path.join(dir, "missing-sdk");
      const found = mentioning(await checksOf({ repositories: { repo: { settings: { toolchainPaths: [missing] } } } }), missing);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ status: "warn" });
      expect(found[0]!.detail).toContain("repo");
      expect(found[0]!.fix).toBeTruthy();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-1.2: the deprecated agentToolchainPaths is reported too", async () => {
    const dir = await fresh();
    try {
      const missing = path.join(dir, "missing-legacy");
      const found = mentioning(await checksOf({ repositories: { repo: { extra: { agentToolchainPaths: { paths: [missing] } } } } }), missing);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ status: "warn" });
      expect(found[0]!.detail).toContain("repo");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-1.3: root and stage paths are attributed to the repositories they apply to", async () => {
    const dir = await fresh();
    try {
      const root = path.join(dir, "missing-root-tools");
      const stage = path.join(dir, "missing-stage-tools");
      const checks = await checksOf({
        root: { toolchainPaths: [root] },
        repositories: { alpha: {}, beta: {} },
        stagesOf: { beta: { review: { toolchainPaths: [stage] } } },
      });
      const rootFound = mentioning(checks, root);
      expect(rootFound).toHaveLength(2);
      expect(rootFound.filter((c) => c.detail.includes("repository alpha"))).toHaveLength(1);
      expect(rootFound.filter((c) => c.detail.includes("repository beta"))).toHaveLength(1);
      const stageFound = mentioning(checks, stage);
      expect(stageFound).toHaveLength(1);
      expect(stageFound[0]!.detail).toContain("repository beta");
      expect(stageFound[0]!.detail).not.toContain("alpha");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-1.4: a repository whose only agent is read-only still reports a missing toolchain path", async () => {
    const dir = await fresh();
    try {
      const missing = path.join(dir, "missing-sdk");
      const found = mentioning(await checksOf({
        repositories: { repo: { settings: { toolchainPaths: [missing] } } },
        agents: { reader: { extra: { workspaceAccess: "read-only" } } },
      }), missing);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ status: "warn" });
      expect(found[0]!.detail).toContain("repo");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-2.1: a missing writable root names the path and the agent and is not created", async () => {
    const dir = await fresh();
    try {
      const missing = path.join(dir, "missing-cache");
      const found = mentioning(await checksOf({ agents: { worker: { settings: { writableRoots: [missing] } } } }), missing);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ status: "warn" });
      expect(found[0]!.detail).toContain("worker");
      expect(found[0]!.fix).toBeTruthy();
      expect(existsSync(missing)).toBe(false);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-2.2: the deprecated agent writableRoots is reported too", async () => {
    const dir = await fresh();
    try {
      const missing = path.join(dir, "missing-legacy-cache");
      const found = mentioning(await checksOf({ agents: { worker: { extra: { writableRoots: [missing] } } } }), missing);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ status: "warn" });
      expect(found[0]!.detail).toContain("worker");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-2.3: roots of every level are reported once per agent", async () => {
    const dir = await fresh();
    try {
      const [a, b, c, d] = ["missing-a", "missing-b", "missing-c", "missing-d"].map((name) => path.join(dir, name));
      const checks = await checksOf({
        root: { writableRoots: [a] },
        repositories: { alpha: { settings: { writableRoots: [b] } }, beta: { settings: { writableRoots: [a] } } },
        stages: { review: { writableRoots: [c] } },
        harnesses: { claude: { writableRoots: [d] } },
        agents: { worker: {} },
      });
      for (const path of [a, b, c, d]) {
        const found = mentioning(checks, path!);
        expect(found).toHaveLength(1);
        expect(found[0]!.detail).toContain("worker");
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-2.4: a dangling symlink root is reported", async () => {
    const dir = await fresh();
    try {
      const link = path.join(dir, "cache-link");
      await symlink(path.join(dir, "removed-target"), link);
      const found = mentioning(await checksOf({ agents: { worker: { settings: { writableRoots: [link] } } } }), link);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ status: "warn" });
      expect(found[0]!.detail).toContain("worker");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-3.1: existing paths produce no check", async () => {
    const dir = await fresh();
    try {
      const [toolsRoot, toolsRepo, cacheRoot, cacheAgent] = ["tools-root", "tools-repo", "cache-root", "cache-agent"].map((name) => path.join(dir, name));
      for (const one of [toolsRoot, toolsRepo, cacheRoot, cacheAgent]) await mkdir(one!);
      const withLists = await checksOf({
        root: { toolchainPaths: [toolsRoot], writableRoots: [cacheRoot] },
        repositories: { repo: { settings: { toolchainPaths: [toolsRepo] } } },
        agents: { worker: { settings: { writableRoots: [cacheAgent] } } },
      });
      const without = await checksOf({});
      for (const one of [toolsRoot, toolsRepo, cacheRoot, cacheAgent]) expect(mentioning(withLists, one!)).toEqual([]);
      expect(withLists.map((c) => c.name)).toEqual(without.map((c) => c.name));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-3.2: symlinks to existing directories are not reported", async () => {
    const dir = await fresh();
    try {
      await mkdir(path.join(dir, "real-tools"));
      await mkdir(path.join(dir, "real-cache"));
      await symlink(path.join(dir, "real-tools"), path.join(dir, "tools-link"));
      await symlink(path.join(dir, "real-cache"), path.join(dir, "cache-link"));
      const checks = await checksOf({
        repositories: { repo: { settings: { toolchainPaths: [path.join(dir, "tools-link")] } } },
        agents: { worker: { settings: { writableRoots: [path.join(dir, "cache-link")] } } },
      });
      for (const name of ["tools-link", "cache-link", "real-tools", "real-cache"]) expect(mentioning(checks, name)).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-4.1: a missing root only a read-only agent receives is not reported", async () => {
    const dir = await fresh();
    try {
      const missing = path.join(dir, "missing-cache");
      const checks = await checksOf({ root: { writableRoots: [missing] }, agents: { reader: { extra: { workspaceAccess: "read-only" } } } });
      expect(mentioning(checks, missing)).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-4.2: a shared missing root names only the write-capable agent", async () => {
    const dir = await fresh();
    try {
      const missing = path.join(dir, "missing-cache");
      const found = mentioning(await checksOf({
        root: { writableRoots: [missing] },
        agents: { reader: { extra: { workspaceAccess: "read-only" } }, worker: {} },
      }), missing);
      expect(found).toHaveLength(1);
      expect(found[0]!.detail).toContain("worker");
      expect(found[0]!.detail).not.toContain("reader");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("AC-2.5: a missing root of an agent is reported when no repository is configured", async () => {
    const dir = await fresh();
    try {
      const missing = path.join(dir, "missing-cache");
      const found = mentioning(await checksOf({ root: { writableRoots: [missing] }, repositories: {}, agents: { worker: {} } }), missing);
      expect(found).toHaveLength(1);
      expect(found[0]!.detail).toContain("worker");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
