import { afterEach } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { loadConfig } from "../../src/config/load";
import { PLUGINS } from "../../src/plugins";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

export type Servers = Record<string, unknown>;
export interface Levels {
  root?: Servers;
  repositories?: Record<string, { servers?: Servers; stages?: string[] }>;
  stages?: Record<string, Servers>;
  /** The agent a stage runs, by stage id (default: the first agent). */
  runs?: Record<string, string>;
  harnesses?: Record<string, Servers>;
  agents?: Record<string, { servers?: Servers; legacy?: Servers; harness?: string; access?: "read-only" | "workspace-write" }>;
}

/** The text of a configuration whose levels carry the given `mcpServers` (JSON is YAML). */
function configuration(levels: Levels): string {
  const stageIds = ["implementation", "review"];
  const repositories = levels.repositories ?? { repo: {} };
  return JSON.stringify({
    settings: { database: "/tmp/conveyor.sqlite", logs: "/tmp/logs", workspaces: "/tmp/workspaces", artifacts: "/tmp/artifacts", ...(levels.root ? { mcpServers: levels.root } : {}) },
    labels: { stageTemplate: "conveyor:{stage}", states: { done: "conveyor:done" }, metadata: { closable: "conveyor:closable", orderTemplate: "conveyor:order:{number}" } },
    sources: { github: { type: "github" } },
    runners: {
      claude: { type: "claude-code", ...(levels.harnesses?.claude ? { settings: { mcpServers: levels.harnesses.claude } } : {}) },
      codex: { type: "codex", ...(levels.harnesses?.codex ? { settings: { mcpServers: levels.harnesses.codex } } : {}) },
    },
    agents: Object.fromEntries(Object.entries(levels.agents ?? { worker: {} }).map(([id, agent]) => [id, {
      runner: agent.harness ?? "claude",
      instructions: "/tmp/worker.md",
      workspaceAccess: agent.access ?? "workspace-write",
      network: true,
      ...(agent.servers ? { settings: { mcpServers: agent.servers } } : {}),
      ...(agent.legacy ? { mcpServers: agent.legacy } : {}),
    }])),
    repositories: Object.fromEntries(Object.entries(repositories).map(([id, repository]) => [id, {
      source: "github", address: `owner/${id}`, folder: `/tmp/${id}`, pipeline: id,
      ...(repository.servers ? { settings: { mcpServers: repository.servers } } : {}),
    }])),
    pipelines: Object.fromEntries(Object.entries(repositories).map(([id, repository]) => [id, {
      stages: (repository.stages ?? stageIds).map((stage) => ({
        id: stage, concurrency: 1,
        ...(levels.stages?.[stage] ? { settings: { mcpServers: levels.stages[stage] } } : {}),
        actions: [{ task: "agent.run", with: { agent: levels.runs?.[stage] ?? Object.keys(levels.agents ?? { worker: {} })[0] } }],
        "exit-gate": [{ task: "change.mergeable" }],
      })),
    }])),
  });
}

export async function load(levels: Levels) {
  const directory = await mkdtemp(path.join(tmpdir(), "conveyor-mcp-servers-"));
  directories.push(directory);
  await writeFile(path.join(directory, "config.yml"), configuration(levels));
  return loadConfig(directory, null, { plugins: PLUGINS });
}

export async function rejection(levels: Levels): Promise<string> {
  try {
    await load(levels);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the configuration loaded");
}

