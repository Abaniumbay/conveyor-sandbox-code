import { describe, expect, test } from "bun:test";

import { selectWorkers, type Candidate, type MachineSettings, type WorkerNeeds } from "../../src/worker/selection";

const GIB = 1024 ** 3;
const machine = (settings: Partial<MachineSettings> = {}): MachineSettings => ({ repositories: ["app"], publicRepositories: false, labels: [], ...settings });
const candidate = (id: string, settings: Partial<Omit<Candidate, "facts">> & { facts?: Partial<Candidate["facts"]> } = {}): Candidate => ({
  id, machine: machine(), jobs: 0, draining: false, knowsRepository: false, lacks: () => undefined, ...settings,
  facts: { protocol: 1, version: "1.0.0", architecture: "arm64", slots: 2, engine: { name: "podman", version: "5.0.0" }, harnesses: {}, memory: 4 * GIB, cpus: 4, ...settings.facts },
});
const needs = (settings: Partial<WorkerNeeds> = {}): WorkerNeeds => ({ repository: { id: "app", visibility: "private" }, labels: [], ...settings });
const chosen = (candidates: Candidate[], job = needs()) => {
  const result = selectWorkers(candidates, job);
  return "reason" in result ? result.reason : result.workers.map(({ id }) => id);
};

describe("what a worker accepts", () => {
  test("a worker the configuration does not name accepts nothing", () => {
    expect(chosen([candidate("a", { machine: undefined })])).toBe("no connected worker accepts the repository app");
  });
  test("a worker accepts only the repositories it lists", () => {
    expect(chosen([candidate("a", { machine: machine({ repositories: [] }) })])).toBe("no connected worker accepts the repository app");
    expect(chosen([candidate("a", { machine: machine({ repositories: ["other"] }) }), candidate("b")])).toEqual(["b"]);
  });
  test("a public repository needs the explicit setting beside its name", () => {
    const job = needs({ repository: { id: "app", visibility: "public" } });
    expect(chosen([candidate("a")], job)).toContain("no worker for the public repository app");
    expect(chosen([candidate("a", { machine: machine({ publicRepositories: true }) })], job)).toEqual(["a"]);
    expect(chosen([candidate("a", { machine: machine({ publicRepositories: true, repositories: [] }) })], job)).toBe("no connected worker accepts the repository app");
  });
  test("a repository whose visibility is not known counts as public", () => {
    const job = needs({ repository: { id: "app", visibility: "unknown" } });
    expect(chosen([candidate("a")], job)).toContain("visibility is not known yet");
    expect(chosen([candidate("a", { machine: machine({ publicRepositories: true }) })], job)).toEqual(["a"]);
  });
});

describe("what a job needs", () => {
  test("no worker at all", () => expect(chosen([])).toBe("no worker is connected"));
  test("the harness an agent run starts", () => {
    const job = needs({ harness: "codex" });
    expect(chosen([candidate("a", { facts: { harnesses: { "claude-code": "2.1.0" } } })], job)).toBe("no worker has the harness codex");
    expect(chosen([candidate("a"), candidate("b", { facts: { harnesses: { codex: "0.50.0" } } })], job)).toEqual(["b"]);
  });
  test("the commands of its MCP servers, on the worker or in the image", () => {
    const job = needs({ commands: { image: "app:1", names: ["docs", "other"] } });
    const without = (image: string) => candidate("a", { lacks: (asked) => (asked === image ? new Set(["docs"]) : undefined) });
    expect(chosen([without("app:1")], job)).toBe("no worker has the command docs, and neither has the image app:1");
    expect(chosen([without("app:1"), candidate("b")], job)).toEqual(["b"]);
    // Another image may have it, and a run without the command does not need it.
    expect(chosen([without("app:2")], job)).toEqual(["a"]);
    expect(chosen([without("app:1")], needs({ commands: { image: "app:1", names: ["other"] } }))).toEqual(["a"]);
  });
  test("Podman", () => expect(chosen([candidate("a", { facts: { engine: null } })])).toBe("no worker has Podman"));
  test("the architecture of the image", () => {
    expect(chosen([candidate("a")], needs({ architecture: "x64" }))).toBe("no worker for linux/amd64");
    expect(chosen([candidate("a"), candidate("b", { facts: { architecture: "x64" } })], needs({ architecture: "x64" }))).toEqual(["b"]);
  });
  test("every label, and the reason names those no worker has", () => {
    const workers = [candidate("a", { machine: machine({ labels: ["fast"] }) }), candidate("b", { machine: machine({ labels: ["fast", "gpu"] }) })];
    expect(chosen(workers, needs({ labels: ["fast", "gpu"] }))).toEqual(["b"]);
    expect(chosen(workers, needs({ labels: ["fast", "big"] }))).toBe("no worker with the label big");
    expect(chosen([workers[0]!, candidate("c", { machine: machine({ labels: ["gpu"] }) })], needs({ labels: ["fast", "gpu"] }))).toBe("no worker with the labels fast, gpu");
  });
  test("the memory of the machine", () => {
    expect(chosen([candidate("a")], needs({ memory: 4 * GIB }))).toEqual(["a"]);
    expect(chosen([candidate("a")], needs({ memory: 4 * GIB + 1 }))).toBe("no worker gives a job 4096 MiB of memory");
  });
  test("the memory the operator allows a job", () => {
    expect(chosen([candidate("a", { machine: machine({ memory: GIB }) })], needs({ memory: 2 * GIB }))).toBe("no worker gives a job 2048 MiB of memory");
  });
  test("a worker that does not report its memory is not chosen for a job that asks for some", () => {
    const { memory: _memory, ...facts } = candidate("a").facts;
    expect(chosen([{ ...candidate("a"), facts }], needs({ memory: 1 }))).toContain("of memory");
    expect(chosen([{ ...candidate("a"), facts }])).toEqual(["a"]);
  });
  test("the CPUs of the machine and those the operator allows", () => {
    expect(chosen([candidate("a")], needs({ cpus: 5 }))).toBe("no worker gives a job 5 CPUs");
    expect(chosen([candidate("a", { machine: machine({ cpus: 1 }) })], needs({ cpus: 2 }))).toBe("no worker gives a job 2 CPUs");
  });
});

describe("which of them", () => {
  test("only one with a free slot, by the smaller of its own and the configured number", () => {
    expect(chosen([candidate("a", { jobs: 2 }), candidate("b", { jobs: 1 })])).toEqual(["b"]);
    expect(chosen([candidate("a", { jobs: 1, machine: machine({ slots: 1 }) })])).toBe("every worker that fits is busy");
    expect(chosen([candidate("a", { jobs: 2, machine: machine({ slots: 8 }) })])).toBe("every worker that fits is busy");
  });
  test("not one that drains, also when it has the code", () => {
    expect(chosen([candidate("a", { draining: true, knowsRepository: true }), candidate("b")])).toEqual(["b"]);
    expect(chosen([candidate("a", { draining: true })])).toBe("every worker that fits is draining");
  });
  test("one that has the repository's code comes first, then the one with the most room", () => {
    expect(chosen([candidate("a", { jobs: 1 }), candidate("b"), candidate("c", { jobs: 1, knowsRepository: true })])).toEqual(["c", "b", "a"]);
  });
});
