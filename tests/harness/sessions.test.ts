import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { lendSession, MAX_SESSION_BYTES, returnSessions, sessionProblem } from "../../src/harness/sessions";
import { claudeSession, claudeSessionProblem } from "../../src/plugins/claude-code/sessions";
import { codexSessionProblem } from "../../src/plugins/codex/home";
import { piSessionProblem } from "../../src/plugins/pi/agent-directory";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** The service's session records and a run's own, each with the files given by their place. */
async function world(service: Record<string, string>, run: Record<string, string> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-sessions-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folders = { service: path.join(root, "service"), run: path.join(root, "run") };
  for (const [directory, files] of [[folders.service, service], [folders.run, run]] as const) for (const [name, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
    await writeFile(path.join(directory, name), text);
  }
  const read = (side: "service" | "run", name: string) => readFile(path.join(folders[side], name), "utf8").catch(() => null);
  return { root, ...folders, read };
}

describe("the sessions of a run that cannot see the service's own", () => {
  test("it gets the records of the session it resumes, and of no other", async () => {
    const w = await world({ "-workspace/s1.jsonl": "one", "-workspace/s1/subagents/agent-a.jsonl": "sub", "-workspace/s10.jsonl": "ten", "-other/s2.jsonl": "two" });
    await lendSession(w.service, w.run, claudeSession("s1"));
    expect(await w.read("run", "-workspace/s1.jsonl")).toBe("one");
    expect(await w.read("run", "-workspace/s1/subagents/agent-a.jsonl")).toBe("sub");
    expect(await w.read("run", "-workspace/s10.jsonl")).toBeNull();
    expect(await w.read("run", "-other/s2.jsonl")).toBeNull();
  });

  test("a new session gets none", async () => {
    const w = await world({ "-workspace/s1.jsonl": "one" });
    await lendSession(w.service, w.run, claudeSession(undefined));
    expect(existsSync(w.run)).toBe(true);
    expect(await w.read("run", "-workspace/s1.jsonl")).toBeNull();
  });

  test("its own session is taken back, a new one is added, and another one stays as it is", async () => {
    const w = await world({ "-workspace/s1.jsonl": "one", "-workspace/s2.jsonl": "two" }, { "-workspace/s1.jsonl": "one more", "-workspace/s2.jsonl": "forged", "-workspace/s3.jsonl": "three" });
    await returnSessions(w.root, "run", w.service, claudeSession("s1"));
    expect(await w.read("service", "-workspace/s1.jsonl")).toBe("one more");
    expect(await w.read("service", "-workspace/s2.jsonl")).toBe("two");
    expect(await w.read("service", "-workspace/s3.jsonl")).toBe("three");
  });

  test("a link in the run's folder brings nothing back", async () => {
    const w = await world({}, { "-workspace/s1.jsonl": "one" });
    await writeFile(path.join(w.root, "secret"), "secret");
    await symlink(path.join(w.root, "secret"), path.join(w.run, "-workspace/s2.jsonl"));
    await returnSessions(w.root, "run", w.service, claudeSession("s1"));
    expect(await w.read("service", "-workspace/s1.jsonl")).toBe("one");
    expect(await w.read("service", "-workspace/s2.jsonl")).toBeNull();
  });

  test("a link in place of the folder itself brings nothing back", async () => {
    const w = await world({}, { "-workspace/s1.jsonl": "one" });
    await rename(w.run, path.join(w.root, "elsewhere"));
    await symlink(path.join(w.root, "elsewhere"), w.run);
    await returnSessions(w.root, "run", w.service, claudeSession("s1"));
    expect(await w.read("service", "-workspace/s1.jsonl")).toBeNull();
  });
});

describe("whether a run can go on from a session", () => {
  const problem = (service: string, sessionId = "s1") => sessionProblem(service, claudeSession(sessionId));

  test("a complete record can be resumed, whatever its folder", async () => {
    const w = await world({ "-workspace/s1.jsonl": '{"type":"user"}\n{"type":"result"}\n', "-workspace/s2.jsonl": "not json" });
    expect(await problem(w.service)).toBeNull();
  });

  test("a missing, empty, damaged or too large one cannot, and the reason says so", async () => {
    const w = await world({ "-workspace/empty.jsonl": "", "-workspace/cut.jsonl": '{"type":"user"}\n{"type":"res', "-workspace/large.jsonl": "{}\n" });
    await truncate(path.join(w.service, "-workspace/large.jsonl"), MAX_SESSION_BYTES + 1);
    expect(await problem(w.service)).toBe("its record is missing");
    expect(await problem(path.join(w.root, "nowhere"))).toBe("its record is missing");
    expect(await problem(w.service, "empty")).toBe("its record is damaged");
    expect(await problem(w.service, "cut")).toBe("its record is damaged");
    expect(await problem(w.service, "large")).toBe(`its record is larger than ${MAX_SESSION_BYTES} bytes`);
  });

  test("each harness finds its own records in the service's directory", async () => {
    const w = await world({
      "projects/-workspace/s1.jsonl": "{}\n", "projects/-workspace/s2/subagents/agent-a.jsonl": "{}\n",
      "sessions/2026/12/rollout-2026-12-20-s1.jsonl": "{}\n", "conveyor-sessions/2026_s1.jsonl": "{}\n",
    });
    const harnesses = [[claudeSessionProblem, "CLAUDE_CONFIG_DIR"], [codexSessionProblem, "CODEX_HOME"], [piSessionProblem, "PI_CODING_AGENT_DIR"]] as const;
    for (const [find, variable] of harnesses) {
      expect(await find({ sessionId: "s1", env: { [variable]: w.service } })).toBeNull();
      // Claude Code's second session has only a subagent's record: its own conversation is gone.
      expect(await find({ sessionId: "s2", env: { [variable]: w.service } })).toBe("its record is missing");
    }
  });
});
