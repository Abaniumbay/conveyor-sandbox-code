import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { QUALITY_REPORT_MAX_BYTES, readQualityEvidence } from "../../../../src/app/ci-quality-report";
import { InfrastructureError } from "../../../../src/tasks/contract";
import { GitHubAdapter, GitHubTransportError, type GitHubTransport, type GitHubTransportRequest } from "../../../../src/plugins/github/shared/adapter";
import { GitHubActionsCiProvider } from "../../../../src/plugins/github/ci/actions";
import { ciProviderContract } from "../../../app/ci-provider.contract";

class FakeTransport implements GitHubTransport {
  readonly requests: GitHubTransportRequest[] = [];
  workflows = new Set<string>();
  runs: unknown[] = [];
  jobs: Record<number, unknown> = {};
  annotations: Record<number, unknown[]> = {};
  workflowRuns: unknown[] = [];
  artifacts: Record<number, unknown[]> = {};
  archives: Record<number, Uint8Array> = {};
  async request<T>(request: GitHubTransportRequest): Promise<T> {
    this.requests.push(request);
    if (request.path.includes("/actions/runs?") && request.path.includes("head_sha=")) return { workflow_runs: this.workflowRuns } as T;
    if (request.path.includes("/actions/runs/") && request.path.includes("/artifacts")) {
      const id = Number(request.path.split("/").at(-2));
      return { artifacts: this.artifacts[id] ?? [] } as T;
    }
    if (request.path.includes("/actions/artifacts/") && request.path.endsWith("/zip")) {
      const id = Number(request.path.split("/").at(-2));
      return this.archives[id]! as T;
    }
    if (request.path.includes("/pulls/")) return { head: { sha: "commit-1" } } as T;
    if (request.path.includes("/check-runs/") && request.path.includes("/annotations")) {
      const id = Number(request.path.split("/").at(-2));
      return [this.annotations[id] ?? []] as T;
    }
    if (request.path.includes("/check-runs")) return [{ check_runs: this.runs }] as T;
    if (request.path.includes("/actions/jobs/") && !request.path.endsWith("/logs") && !request.path.endsWith("/rerun")) {
      const id = Number(request.path.split("/").at(-1));
      return this.jobs[id] as T;
    }
    if (request.path.includes("/actions/jobs/") && request.path.endsWith("/logs")) return "build log" as T;
    if (request.path.includes("/actions/jobs/") && request.path.endsWith("/rerun")) return {} as T;
    if (request.path.includes("/contents/.github/workflows/")) {
      const found = [...this.workflows].some((workflow) => request.path.includes(encodeURIComponent(workflow)));
      if (!found) throw new GitHubTransportError("404 Not Found", 1, "404 Not Found");
      return {} as T;
    }
    if (request.path.includes("/labels")) return {} as T;
    throw new Error(`unexpected transport path: ${request.path}`);
  }
}

function storedZip(path: string, content: string): Uint8Array {
  const name = new TextEncoder().encode(path);
  const data = new TextEncoder().encode(content);
  const bytes: number[] = [];
  const u16 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff);
  const u32 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff);
  u32(0x04034b50); u16(20); u16(0); u16(0); u16(0); u16(0); u32(0); u32(data.length); u32(data.length); u16(name.length); u16(0);
  for (const part of [name, data]) for (const byte of part) bytes.push(byte);
  const centralStart = bytes.length;
  u32(0x02014b50); u16(20); u16(20); u16(0); u16(0); u16(0); u16(0); u32(0); u32(data.length); u32(data.length); u16(name.length); u16(0); u16(0); u16(0); u16(0); u32(0); u32(0);
  bytes.push(...name);
  const centralSize = bytes.length - centralStart;
  u32(0x06054b50); u16(0); u16(0); u16(1); u16(1); u32(centralSize); u32(centralStart); u16(0);
  return new Uint8Array(bytes);
}

const triggerSet = [
  { label: "run-web-e2e", workflow: "web-e2e.yml", check: "Web", replaces: [] },
  { label: "run-android-e2e", workflow: "android-e2e.yml", check: "Android", replaces: [] },
  { label: "run-full-suite", workflow: "full-suite.yml", check: "Full", replaces: ["run-web-e2e", "run-android-e2e"] },
];
function provider(transport: FakeTransport) { return new GitHubActionsCiProvider(new GitHubAdapter(transport, "conveyor"), triggerSet); }
const change = { repository: "owner/repo", changeId: "7", url: "https://github.com/owner/repo/pull/7" };
function check(id: number, name: string, status: string, conclusion: string | null, app = "github-actions") {
  return { id, name, status, conclusion, details_url: `https://ci/${id}`, app: { slug: app }, started_at: null, completed_at: null };
}

ciProviderContract("GitHub Actions", async () => {
  const transport = new FakeTransport(); transport.runs = [check(12, "Cancelled", "completed", "cancelled")];
  const instance = new GitHubActionsCiProvider(new GitHubAdapter(transport, "conveyor"));
  return {
    provider: instance,
    change,
    commit: "commit-1",
    didRerun: () => transport.requests.some((request) => request.path.endsWith("/rerun")),
  };
});

describe("GitHub Actions CiProvider contract", () => {
  test("maps checks neutrally and picks an actual run over a newer skipped run", async () => {
    const transport = new FakeTransport();
    transport.runs = [
      check(5, "Build", "completed", "success"),
      check(9, "Build", "completed", "skipped"),
      check(8, "External", "completed", "failure", "third-party"),
      check(10, "Queued", "queued", null),
    ];
    const runs = await provider(transport).list(change, "commit-1");
    expect(runs.find((run) => run.name === "Build")).toMatchObject({ id: "5", state: "passed", canRerun: false, hasLog: true });
    expect(runs.find((run) => run.name === "External")).toMatchObject({ id: "8", state: "failed", canRerun: false, hasLog: false });
    expect(runs.find((run) => run.name === "Queued")?.state).toBe("queued");
  });
  test("latest comparable attempt wins and unrelated skipped attempts use latest ID", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(3, "Build", "completed", "failure"), check(4, "Build", "completed", "success"), check(2, "Skipped", "completed", "skipped"), check(7, "Skipped", "completed", "skipped")];
    const runs = await provider(transport).list(change, "commit-1");
    expect(runs.find((run) => run.name === "Build")).toMatchObject({ id: "4", state: "passed" });
    expect(runs.find((run) => run.name === "Skipped")?.id).toBe("7");
  });
  test("identifies a failed GitHub Actions job with no runner or executed steps as never started", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(12, "Tests", "completed", "failure")];
    transport.jobs[12] = { runner_name: null, steps: [] };
    transport.annotations[12] = [{ message: "Account billing stopped this job." }];

    const [result] = await provider(transport).list(change, "commit-1");

    expect(result).toMatchObject({
      name: "Tests",
      state: "failed",
      neverStarted: { annotation: "Account billing stopped this job." },
    });
    expect(transport.requests.map((request) => request.path)).toContain("repos/owner/repo/actions/jobs/12");
    expect(transport.requests.map((request) => request.path)).toContain("repos/owner/repo/check-runs/12/annotations?per_page=100");
  });

  test("identifies a refused job with an empty runner name and runner id 0 as never started", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(12, "Tests", "completed", "failure")];
    transport.jobs[12] = { status: "completed", conclusion: "failure", runner_id: 0, runner_name: "", steps: [] };
    transport.annotations[12] = [{ message: "The job was not started because recent account payments have failed or your spending limit needs to be increased." }];

    const [result] = await provider(transport).list(change, "commit-1");

    expect(result).toMatchObject({
      state: "failed",
      neverStarted: { annotation: "The job was not started because recent account payments have failed or your spending limit needs to be increased." },
    });
  });

  test("identifies a failed job with an absent runner name and no steps as never started", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(12, "Tests", "completed", "failure")];
    transport.jobs[12] = { steps: [] };

    const [result] = await provider(transport).list(change, "commit-1");

    expect(result?.neverStarted).toBeDefined();
  });

  test("does not classify a failed job with a runner name and no started steps as never started", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(12, "Tests", "completed", "failure")];
    transport.jobs[12] = { runner_name: "GitHub Actions 3", steps: [] };

    const [result] = await provider(transport).list(change, "commit-1");

    expect(result?.neverStarted).toBeUndefined();
  });

  test("does not classify an empty-runner-name job with a completed or in-progress step as never started", async () => {
    for (const status of ["completed", "in_progress"]) {
      const transport = new FakeTransport();
      transport.runs = [check(12, "Tests", "completed", "failure")];
      transport.jobs[12] = { runner_name: "", steps: [{ status }] };

      const [result] = await provider(transport).list(change, "commit-1");

      expect(result?.neverStarted).toBeUndefined();
    }
  });

  test("does not classify a failed job with an executed step as never started", async () => {
    const transport = new FakeTransport();
    transport.runs = [check(12, "Tests", "completed", "failure")];
    transport.jobs[12] = { runner_name: null, steps: [{ status: "completed" }] };

    const [result] = await provider(transport).list(change, "commit-1");

    expect(result?.neverStarted).toBeUndefined();
    expect(transport.requests.some((request) => request.path.includes("/annotations"))).toBe(false);
  });
  test("reruns and reads logs only when the mapped run advertises those capabilities", async () => {
    const transport = new FakeTransport(); transport.runs = [check(12, "Cancelled", "completed", "cancelled")];
    const instance = provider(transport);
    const [run] = await instance.list(change, "commit-1");
    expect(run).toMatchObject({ canRerun: true, hasLog: true, state: "cancelled" });
    await instance.rerun(change, run!.id);
    await expect(instance.log(change, run!.id)).resolves.toBe("build log");
    expect(transport.requests.some((request) => request.path.endsWith("/rerun"))).toBe(true);
    expect(transport.requests.some((request) => request.path.endsWith("/logs"))).toBe(true);
  });
  test("reads only matching reports from the current check's completed workflow run at the requested head", async () => {
    const transport = new FakeTransport();
    transport.jobs[101] = { run_id: 1 };
    transport.workflowRuns = [
      { id: 1, head_sha: "commit-1", status: "completed" },
      { id: 2, head_sha: "other-commit", status: "completed" },
      { id: 3, head_sha: "commit-1", status: "in_progress" },
      { id: 4, head_sha: "commit-1", status: "completed" },
    ];
    transport.artifacts[1] = [
      { id: 11, name: "junit", expired: false },
      { id: 12, name: "other", expired: false },
    ];
    transport.archives[11] = storedZip("reports/results.xml", "<testsuite><testcase name=\"passes\"/></testsuite>");
    transport.artifacts[4] = [{ id: 41, name: "junit", expired: false }];

    await expect(provider(transport).reports(change, "commit-1", [{ id: "101", name: "Check", state: "passed", url: null, canRerun: false, hasLog: true }], { artifact: "junit", path: "reports/*.xml" })).resolves.toEqual([
      { runId: "1", artifactId: "11", path: "reports/results.xml", content: "<testsuite><testcase name=\"passes\"/></testsuite>" },
    ]);
    expect(transport.requests.map((request) => request.path)).toContain("repos/owner/repo/actions/runs?head_sha=commit-1&per_page=100");
    expect(transport.requests.some((request) => request.path.includes("/runs/2/artifacts") || request.path.includes("/runs/3/artifacts") || request.path.includes("/runs/4/artifacts"))).toBe(false);
    expect(transport.requests.some((request) => request.path.includes("/artifacts/12/zip"))).toBe(false);
  });
  test("starts only present workflows, honors replacement, and does not restart running jobs", async () => {
    const transport = new FakeTransport();
    transport.workflows = new Set(["web-e2e.yml", "android-e2e.yml", "full-suite.yml"]);
    transport.runs = [check(1, "Web", "in_progress", null)];
    const instance = provider(transport);
    expect(await instance.start(change, "commit-1", 60_000, 0)).toEqual(["Full"]);
    expect(transport.requests.filter((request) => request.method === "POST" && request.path.endsWith("/labels"))).toHaveLength(1);
    expect(transport.requests.find((request) => request.method === "POST" && request.path.endsWith("/labels"))?.body).toEqual({ labels: ["run-full-suite"] });
  });
  test("starts both platform workflows when the replacing workflow is absent", async () => {
    const transport = new FakeTransport();
    transport.workflows = new Set(["web-e2e.yml", "android-e2e.yml"]);
    const instance = provider(transport);
    expect(await instance.start(change, "commit-1", 60_000, 0)).toEqual(["Web", "Android"]);
    const labels = transport.requests.filter((request) => request.method === "POST" && request.path.endsWith("/labels"));
    expect(labels.map((request) => (request.body as { labels: string[] }).labels[0])).toEqual(["run-web-e2e", "run-android-e2e"]);
  });
  test("retriggering a skipped configured run is bounded by the retry window", async () => {
    const transport = new FakeTransport(); transport.workflows.add("web-e2e.yml");
    transport.runs = [check(2, "Web", "completed", "skipped")];
    const instance = provider(transport);
    expect(await instance.start(change, "commit-1", 10_000, 0)).toEqual(["Web"]);
    expect(await instance.start(change, "commit-1", 10_000, 1_000)).toEqual(["Web"]);
    expect(transport.requests.filter((request) => request.method === "POST" && request.path.endsWith("/labels"))).toHaveLength(1);
  });
});

describe("GitHub Actions CI definitions", () => {
  const b64 = (text: string) => ({ encoding: "base64", content: Buffer.from(text).toString("base64") });
  class WorkflowTransport implements GitHubTransport {
    readonly requests: GitHubTransportRequest[] = [];
    files: Record<string, string> | Error = {};
    async request<T>(request: GitHubTransportRequest): Promise<T> {
      this.requests.push(request);
      const match = /\/contents\/\.github\/workflows(?:\/([^?]+))?\?ref=(.+)$/.exec(request.path);
      if (!match) throw new Error(`unexpected transport path: ${request.path}`);
      if (this.files instanceof Error) throw this.files;
      if (!match[1]) return Object.keys(this.files).map((name) => ({ name, type: "file" })) as T;
      const text = this.files[decodeURIComponent(match[1])];
      if (text === undefined) throw new GitHubTransportError("404 Not Found", 1, "404 Not Found");
      return b64(text) as T;
    }
  }
  const make = (transport: WorkflowTransport, triggers = triggerSet) => new GitHubActionsCiProvider(new GitHubAdapter(transport, "conveyor"), triggers);

  test("a workflow triggered by pull_request, push or pull_request_target (string, list or map) is applicable", async () => {
    for (const on of ["on: pull_request", "on: [push, workflow_dispatch]", "on:\n  pull_request_target:\n    branches: [main]", "on:\n  push:\n    branches: [main]"]) {
      const transport = new WorkflowTransport();
      transport.files = { "ci.yml": `name: CI\n${on}\njobs: {}\n` };
      const result = await make(transport, []).definitions(change, "sha1");
      expect(result).toMatchObject({ defined: true, provable: true });
      expect(result.summary).toContain("ci.yml");
      expect(transport.requests[0]?.path).toBe("repos/owner/repo/contents/.github/workflows?ref=sha1");
    }
  });
  test("workflows that never run for a change are not a definition", async () => {
    const transport = new WorkflowTransport();
    transport.files = { "nightly.yml": "on:\n  schedule:\n    - cron: '0 0 * * *'\njobs: {}\n", "notes.txt": "x", "bad.yml": ": : :\n\t-" };
    const result = await make(transport, []).definitions(change, "sha1");
    expect(result).toMatchObject({ defined: false, provable: true });
  });
  test("a configured trigger whose workflow is present counts as a definition", async () => {
    const transport = new WorkflowTransport();
    transport.files = { "web-e2e.yml": "on: workflow_dispatch\njobs: {}\n" };
    const result = await make(transport).definitions(change, "sha1");
    expect(result).toMatchObject({ defined: true, provable: true });
    expect(result.summary).toContain("run-web-e2e");
  });
  test("a missing workflows directory is provably undefined; other errors are not provable", async () => {
    const missing = new WorkflowTransport();
    missing.files = new GitHubTransportError("404 Not Found", 1, "404 Not Found");
    expect(await make(missing, []).definitions(change, "sha1")).toMatchObject({ defined: false, provable: true });
    const broken = new WorkflowTransport();
    broken.files = new Error("HTTP 502");
    expect(await make(broken, []).definitions(change, "sha1")).toMatchObject({ defined: false, provable: false });
  });
  test("a provable answer is cached per commit; an unprovable one is retried", async () => {
    const transport = new WorkflowTransport();
    transport.files = { "ci.yml": "on: push\njobs: {}\n" };
    const instance = make(transport, []);
    await instance.definitions(change, "sha1");
    const first = transport.requests.length;
    await instance.definitions(change, "sha1");
    expect(transport.requests).toHaveLength(first);
    await instance.definitions(change, "sha2");
    expect(transport.requests.length).toBeGreaterThan(first);
  });
});

function deflatedZip(path: string, content: Uint8Array): Uint8Array {
  const name = new TextEncoder().encode(path);
  const data = deflateRawSync(content);
  const bytes: number[] = [];
  const u16 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff);
  const u32 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff);
  u32(0x04034b50); u16(20); u16(0); u16(8); u16(0); u16(0); u32(0); u32(data.length); u32(content.length); u16(name.length); u16(0);
  for (const part of [name, data]) for (const byte of part) bytes.push(byte);
  const centralStart = bytes.length;
  u32(0x02014b50); u16(20); u16(20); u16(0); u16(8); u16(0); u16(0); u32(0); u32(data.length); u32(content.length); u16(name.length); u16(0); u16(0); u16(0); u16(0); u32(0); u32(0);
  bytes.push(...name);
  const centralSize = bytes.length - centralStart;
  u32(0x06054b50); u16(0); u16(0); u16(1); u16(1); u32(centralSize); u32(centralStart); u16(0);
  return new Uint8Array(bytes);
}

const quality = { artifact: "quality-report", path: "quality-report.json" };
const validReport = JSON.stringify({ version: 1, checks: [{ id: "lint", title: "Lint", status: "fail", summary: "1 problem", violations: [{ file: "src/a.ts", message: "bad" }] }, { id: "a-1", title: "T", status: "pass", summary: "ok", violations: [] }] });
const hasLog = (id: string) => ({ id, name: "Check", state: "passed" as const, url: null, canRerun: false, hasLog: true });
const encoder = new TextEncoder();

function completed(transport: FakeTransport, runId = 1) {
  transport.jobs[101] = { run_id: runId };
  transport.workflowRuns = [{ id: runId, head_sha: "commit-1", status: "completed" }];
}

describe("GitHub Actions quality report evidence", () => {
  test("returns only the locator-matching entry, stored or deflated, and never downloads other artifacts", async () => {
    for (const zip of [storedZip, (path: string, content: string) => deflatedZip(path, encoder.encode(content))]) {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }, { id: 12, name: "other", expired: false }];
      transport.archives[11] = zip("quality-report.json", validReport);
      expect(await provider(transport).reports(change, "commit-1", [hasLog("101")], quality)).toEqual([
        { runId: "1", artifactId: "11", path: "quality-report.json", content: validReport },
      ]);
      expect(transport.requests.some((request) => request.path.includes("/artifacts/12/zip"))).toBe(false);
    }
    const transport = new FakeTransport();
    completed(transport);
    transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
    transport.archives[11] = storedZip("other.json", validReport);
    expect(await provider(transport).reports(change, "commit-1", [hasLog("101")], quality)).toEqual([]);
  });

  test("excludes artifacts of an older head, of unfinished runs, expired artifacts and unreferenced runs", async () => {
    const stale = new FakeTransport();
    stale.jobs[101] = { run_id: 2 };
    stale.workflowRuns = [{ id: 2, head_sha: "old-commit", status: "completed" }, { id: 1, head_sha: "commit-1", status: "completed" }];
    stale.artifacts[2] = [{ id: 21, name: "quality-report", expired: false }];
    stale.archives[21] = storedZip("quality-report.json", validReport);
    expect(await provider(stale).reports(change, "commit-1", [hasLog("101")], quality)).toEqual([]);
    expect(stale.requests.some((request) => request.path.includes("/runs/2/artifacts") || request.path.includes("/artifacts/21/zip"))).toBe(false);

    const running = new FakeTransport();
    running.jobs[101] = { run_id: 3 };
    running.jobs[102] = { run_id: 5 };
    running.workflowRuns = [{ id: 3, head_sha: "commit-1", status: "in_progress" }, { id: 5, head_sha: "commit-1", status: "queued" }];
    for (const [run, artifact] of [[3, 31], [5, 51]] as const) {
      running.artifacts[run] = [{ id: artifact, name: "quality-report", expired: false }];
      running.archives[artifact] = storedZip("quality-report.json", validReport);
    }
    expect(await provider(running).reports(change, "commit-1", [hasLog("101"), hasLog("102")], quality)).toEqual([]);
    expect(running.requests.some((request) => request.path.includes("/artifacts"))).toBe(false);

    const expired = new FakeTransport();
    completed(expired);
    expired.workflowRuns = [{ id: 1, head_sha: "commit-1", status: "completed" }, { id: 4, head_sha: "commit-1", status: "completed" }];
    expired.artifacts[1] = [{ id: 11, name: "quality-report", expired: true }];
    expired.archives[11] = storedZip("quality-report.json", validReport);
    expired.artifacts[4] = [{ id: 41, name: "quality-report", expired: false }];
    expired.archives[41] = storedZip("quality-report.json", validReport);
    expect(await provider(expired).reports(change, "commit-1", [hasLog("101")], quality)).toEqual([]);
    expect(expired.requests.some((request) => request.path.includes("/artifacts/11/zip") || request.path.includes("/runs/4/artifacts") || request.path.includes("/artifacts/41/zip"))).toBe(false);
  });

  test("distinguishes none, one valid, multiple and unusable reports", async () => {
    const read = (setup: (transport: FakeTransport) => void) => {
      const transport = new FakeTransport();
      completed(transport);
      setup(transport);
      return readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], quality);
    };
    expect((await read(() => {})).kind).toBe("none");
    const valid = await read((t) => { t.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }]; t.archives[11] = storedZip("quality-report.json", validReport); });
    expect(valid.kind).toBe("valid");
    if (valid.kind === "valid") expect(valid.report.checks.map((entry) => entry.id)).toEqual(["lint", "a-1"]);
    const twoArtifacts = await read((t) => {
      t.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }, { id: 12, name: "quality-report", expired: false }];
      t.archives[11] = storedZip("quality-report.json", validReport);
      t.archives[12] = storedZip("quality-report.json", validReport);
    });
    expect(twoArtifacts).toEqual({ kind: "multiple", count: 2, paths: ["quality-report.json", "quality-report.json"] });
    const globbed = await (async () => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
      transport.archives[11] = storedZip("quality-report.json", validReport);
      return readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], { artifact: "quality-report", path: "*.json" });
    })();
    expect(globbed.kind).toBe("valid");
    const invalid = await read((t) => { t.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }]; t.archives[11] = storedZip("quality-report.json", "not json"); });
    expect(invalid).toMatchObject({ kind: "unusable", reason: expect.stringContaining("quality-report.json") });
    const notZip = await read((t) => { t.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }]; t.archives[11] = new Uint8Array([1, 2, 3]); });
    expect(notZip).toMatchObject({ kind: "unusable", reason: expect.stringContaining("not a readable ZIP archive") });
  });

  test("an unusable reason never echoes the document", async () => {
    const marker = "SECRET-MARKER-123";
    const documents: Array<[string, string]> = [
      [JSON.stringify({ version: 1, checks: [], extra: marker }), 'unrecognized key "extra"'],
      [JSON.stringify({ version: 1, checks: [{ id: "lint", title: marker, status: "x", summary: "", violations: [] }] }), "checks[0].status"],
      [JSON.stringify({ version: marker, checks: [] }), "version"],
      [`${marker} not json`, "the report is not valid JSON"],
    ];
    for (const [document, rule] of documents) {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
      transport.archives[11] = storedZip("quality-report.json", document);
      const evidence = await readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], quality);
      expect(evidence.kind).toBe("unusable");
      if (evidence.kind === "unusable") {
        expect(evidence.reason).not.toContain("SECRET");
        expect(evidence.reason).toContain("quality-report.json");
        expect(evidence.reason).toContain(rule);
      }
    }
  });

  test("a provider outage throws InfrastructureError instead of none or unusable", async () => {
    const download = new FakeTransport();
    completed(download);
    download.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
    const failing = new GitHubActionsCiProvider(new GitHubAdapter({ request: async (request) => {
      if (request.path.endsWith("/zip")) throw new GitHubTransportError("500 boom", 1, "500 boom");
      return download.request(request);
    } }, "conveyor"), triggerSet);
    await expect(readQualityEvidence(failing, change, "commit-1", [hasLog("101")], quality)).rejects.toBeInstanceOf(InfrastructureError);
    const listing = new FakeTransport();
    listing.jobs[101] = { run_id: 1 };
    const failingList = new GitHubActionsCiProvider(new GitHubAdapter({ request: async (request) => {
      if (request.path.includes("head_sha=")) throw new Error("outage");
      return listing.request(request);
    } }, "conveyor"), triggerSet);
    await expect(readQualityEvidence(failingList, change, "commit-1", [hasLog("101")], quality)).rejects.toBeInstanceOf(InfrastructureError);
  });

  test("the byte limit is measured on decoded bytes and bounds inflation", async () => {
    const read = (archive: Uint8Array, locator = quality) => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: locator.artifact, expired: false }];
      transport.archives[11] = archive;
      return { transport, evidence: readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], locator) };
    };
    const atLimit = validReport + " ".repeat(QUALITY_REPORT_MAX_BYTES - encoder.encode(validReport).length);
    expect(encoder.encode(atLimit).length).toBe(QUALITY_REPORT_MAX_BYTES);
    expect((await read(storedZip("quality-report.json", atLimit)).evidence).kind).toBe("valid");
    expect((await read(deflatedZip("quality-report.json", encoder.encode(atLimit))).evidence).kind).toBe("valid");
    const over = `{"version":1,"x":"SECRET-MARKER${"a".repeat(QUALITY_REPORT_MAX_BYTES)}"}`;
    const stored = await read(storedZip("quality-report.json", over)).evidence;
    expect(stored.kind).toBe("unusable");
    const storedReason = stored.kind === "unusable" ? stored.reason : "";
    expect(storedReason).toContain(`artifact entry quality-report.json is larger than the ${QUALITY_REPORT_MAX_BYTES} byte limit`);
    expect(storedReason).not.toContain("SECRET");
    const oneOver = validReport + " ".repeat(QUALITY_REPORT_MAX_BYTES + 1 - encoder.encode(validReport).length);
    expect((await read(storedZip("quality-report.json", oneOver)).evidence)).toMatchObject({ kind: "unusable", reason: expect.stringContaining(`artifact entry quality-report.json is larger than the ${QUALITY_REPORT_MAX_BYTES} byte limit`) });
    // multi-byte: fewer characters than the limit, more bytes
    const multibyte = "é".repeat(QUALITY_REPORT_MAX_BYTES / 2 + 1);
    expect(multibyte.length).toBeLessThan(QUALITY_REPORT_MAX_BYTES);
    expect((await read(storedZip("quality-report.json", multibyte)).evidence)).toMatchObject({ kind: "unusable", reason: expect.stringContaining("byte limit") });
    const multibyteValid = validReport.replace('"bad"', `"${"é".repeat(QUALITY_REPORT_MAX_BYTES / 2)}"`);
    expect(multibyteValid.length).toBeLessThan(QUALITY_REPORT_MAX_BYTES);
    expect(encoder.encode(multibyteValid).length).toBeGreaterThan(QUALITY_REPORT_MAX_BYTES);
    expect((await read(storedZip("quality-report.json", multibyteValid)).evidence)).toMatchObject({ kind: "unusable", reason: expect.stringContaining("byte limit") });
    // zip bomb: tiny compressed, huge inflated
    const bomb = deflatedZip("quality-report.json", new Uint8Array(QUALITY_REPORT_MAX_BYTES * 100).fill(97));
    const started = performance.now();
    expect(await read(bomb).evidence).toMatchObject({ kind: "unusable", reason: expect.stringContaining(String(QUALITY_REPORT_MAX_BYTES)) });
    expect(performance.now() - started).toBeLessThan(2_000);
    // JUnit is not tightened by the quality limit
    const junit = { artifact: "junit", path: "reports/*.xml" };
    const xml = `<testsuite><!--${"x".repeat(QUALITY_REPORT_MAX_BYTES + 1_024)}--><testcase name="passes"/></testsuite>`;
    for (const archive of [storedZip("reports/results.xml", xml), deflatedZip("reports/results.xml", encoder.encode(xml))]) {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "junit", expired: false }];
      transport.archives[11] = archive;
      expect(await provider(transport).reports(change, "commit-1", [hasLog("101")], junit)).toEqual([{ runId: "1", artifactId: "11", path: "reports/results.xml", content: xml }]);
    }
  });

  test("the inflate cap, not only the declared size, stops a stream with an in-range declared length", async () => {
    const content = new Uint8Array(QUALITY_REPORT_MAX_BYTES * 100).fill(97);
    const limit = `artifact entry quality-report.json is larger than the ${QUALITY_REPORT_MAX_BYTES} byte limit`;
    const lying = buildZip([{ path: "quality-report.json", data: deflateRawSync(content), method: 8, declared: 1_000 }]);
    const honest = buildZip([{ path: "quality-report.json", data: deflateRawSync(content), method: 8, declared: content.length }]);
    const run = (archive: Uint8Array, artifact: string, path: string, maxBytes?: number) => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: artifact, expired: false }];
      transport.archives[11] = archive;
      return provider(transport).reports(change, "commit-1", [hasLog("101")], { artifact, path }, maxBytes === undefined ? {} : { maxBytes });
    };
    expect(await run(lying, "quality-report", "quality-report.json", QUALITY_REPORT_MAX_BYTES)).toEqual([{ runId: "1", artifactId: "11", path: "quality-report.json", content: "", error: limit }]);
    expect(await run(honest, "quality-report", "quality-report.json", QUALITY_REPORT_MAX_BYTES)).toEqual([{ runId: "1", artifactId: "11", path: "quality-report.json", content: "", error: limit }]);
    for (const archive of [lying, honest]) {
      const unlimited = await run(archive, "junit", "quality-report.json");
      expect(unlimited).toHaveLength(1);
      expect(unlimited[0]!.content.length).toBe(content.length);
      expect(unlimited[0]!.error).toBeUndefined();
    }
  });

  test("a corrupt-tailed stream is stopped by the inflate cap in a quality read, and fails unlimited", async () => {
    const compressed = deflateRawSync(new Uint8Array(QUALITY_REPORT_MAX_BYTES * 100).fill(97));
    const corrupt = compressed.slice();
    corrupt.fill(0xff, Math.floor(corrupt.length / 2));
    const archive = buildZip([{ path: "quality-report.json", data: corrupt, method: 8, declared: 1_000 }]);
    const run = (artifact: string, options: { maxBytes?: number }) => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: artifact, expired: false }];
      transport.archives[11] = archive;
      return provider(transport).reports(change, "commit-1", [hasLog("101")], { artifact, path: "quality-report.json" }, options);
    };
    const limited = await run("quality-report", { maxBytes: QUALITY_REPORT_MAX_BYTES });
    expect(limited[0]!.error).toBe(`artifact entry quality-report.json is larger than the ${QUALITY_REPORT_MAX_BYTES} byte limit`);
    const unlimited = await run("junit", {}).then((reports) => reports, (error: unknown) => error);
    expect(Array.isArray(unlimited) ? unlimited[0]!.error ?? "" : String(unlimited)).not.toContain("byte limit");
    expect(Array.isArray(unlimited) && unlimited[0]!.content === "" ? unlimited[0]!.error : "failed").toBeDefined();
  });

  test("ambiguous quality matches are never inflated", async () => {
    const compressed = deflateRawSync(new Uint8Array(1_000).fill(97));
    const corrupt = compressed.slice(0, compressed.length - 2); // any inflate attempt would fail
    const entries = ["a", "b", "c"].map((name) => ({ path: `${name}.json`, data: corrupt, method: 8 as const, declared: 1_000 }));
    const transport = new FakeTransport();
    completed(transport);
    transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }, { id: 12, name: "quality-report", expired: false }];
    transport.archives[11] = buildZip(entries);
    transport.archives[12] = buildZip([{ path: "d.json", data: encoder.encode(validReport) }]);
    const reports = await provider(transport).reports(change, "commit-1", [hasLog("101")], { artifact: "quality-report", path: "*.json" }, { maxBytes: QUALITY_REPORT_MAX_BYTES });
    expect(reports.map((report) => report.path)).toEqual(["a.json", "b.json", "c.json", "d.json"]);
    for (const report of reports) {
      expect(report.content).toBe("");
      expect(report.error).toContain("ambiguous");
      expect(report.error).not.toContain("not readable");
    }
    expect(await readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], { artifact: "quality-report", path: "*.json" })).toMatchObject({ kind: "multiple", count: 4 });
  });

  test("a quality archive keeps every match when one entry is unreadable, and names the failing entry", async () => {
    const archive = buildZip([
      { path: "a.json", data: encoder.encode(validReport) },
      { path: "b.json", data: encoder.encode("{}"), badLocal: true },
    ]);
    const read = (path: string) => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
      transport.archives[11] = archive;
      return readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], { artifact: "quality-report", path });
    };
    expect(await read("*.json")).toEqual({ kind: "multiple", count: 2, paths: ["a.json", "b.json"] });
    expect(await read("b.json")).toMatchObject({ kind: "unusable", reason: expect.stringContaining('path "b.json"') });
    expect(await read("b.json")).toMatchObject({ reason: expect.stringContaining("artifact entry b.json is not readable") });
  });

  test("a directory that does not match its declared entries is unusable, a genuinely empty ZIP is none", async () => {
    const read = (archive: Uint8Array) => {
      const transport = new FakeTransport();
      completed(transport);
      transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
      transport.archives[11] = archive;
      return readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], quality);
    };
    const zip = storedZip("quality-report.json", validReport);
    const eocd = zip.length - 22;
    const emptyDirectory = zip.slice();
    new DataView(emptyDirectory.buffer).setUint32(eocd + 12, 0, true); // zero-length directory that still declares one entry
    expect(await read(emptyDirectory)).toMatchObject({ kind: "unusable", reason: expect.stringContaining("does not match its declared entries") });
    const outOfRange = zip.slice();
    new DataView(outOfRange.buffer).setUint32(eocd + 12, 100_000, true);
    expect(await read(outOfRange)).toMatchObject({ kind: "unusable", reason: expect.stringContaining("out of range") });
    expect(await read(buildZip([]))).toEqual({ kind: "none" });
  });

  test("malformed UTF-8 in a quality payload is unusable while JUnit decoding keeps its replacement behaviour", async () => {
    const prefix = encoder.encode('{"version":1,"checks":[{"id":"lint","title":"');
    const suffix = encoder.encode('","status":"pass","summary":"ok","violations":[]}]}');
    const transport = new FakeTransport();
    completed(transport);
    transport.artifacts[1] = [{ id: 11, name: "quality-report", expired: false }];
    transport.archives[11] = buildZip([{ path: "quality-report.json", data: new Uint8Array([...prefix, 0xff, ...suffix]) }]);
    expect(await readQualityEvidence(provider(transport), change, "commit-1", [hasLog("101")], quality)).toMatchObject({ kind: "unusable", reason: expect.stringContaining("artifact entry quality-report.json is not valid UTF-8") });
    const junit = await provider(transport).reports(change, "commit-1", [hasLog("101")], quality);
    expect(junit[0]!.content).toContain("\uFFFD");
    expect(junit[0]!.error).toBeUndefined();
  });
});

interface ZipSpec { path: string; data: Uint8Array; method?: 0 | 8; declared?: number; badLocal?: boolean }

/** A ZIP of the given entries; `declared` lies about the uncompressed size and `badLocal` corrupts the local header. */
function buildZip(entries: ZipSpec[]): Uint8Array {
  const bytes: number[] = [];
  const u16 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff);
  const u32 = (value: number) => bytes.push(value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff);
  const locals: number[] = [];
  for (const entry of entries) {
    const name = encoder.encode(entry.path);
    locals.push(bytes.length);
    u32(entry.badLocal ? 0 : 0x04034b50); u16(20); u16(0); u16(entry.method ?? 0); u16(0); u16(0); u32(0); u32(entry.data.length); u32(entry.declared ?? entry.data.length); u16(name.length); u16(0);
    for (const part of [name, entry.data]) for (const byte of part) bytes.push(byte);
  }
  const centralStart = bytes.length;
  entries.forEach((entry, index) => {
    const name = encoder.encode(entry.path);
    u32(0x02014b50); u16(20); u16(20); u16(0); u16(entry.method ?? 0); u16(0); u16(0); u32(0); u32(entry.data.length); u32(entry.declared ?? entry.data.length); u16(name.length); u16(0); u16(0); u16(0); u16(0); u32(0); u32(locals[index]!);
    bytes.push(...name);
  });
  const centralSize = bytes.length - centralStart;
  u32(0x06054b50); u16(0); u16(0); u16(entries.length); u16(entries.length); u32(centralSize); u32(centralStart); u16(0);
  return new Uint8Array(bytes);
}
