import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { defaultRunVariables } from "../../src/isolation/run-environment";
import { runClaudeCode } from "../../src/plugins/claude-code/claude-code";
import { runCodex } from "../../src/plugins/codex/codex";
import { bwrapUnavailableReason } from "../support/bwrap";
import { CLAUDE_RESULT, fakeEngines } from "../support/fake-container-engine";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const unavailable = bwrapUnavailableReason();
if (unavailable) console.warn(`SKIPPED agent Bubblewrap launch tests: \`bwrap\` is unavailable (${unavailable})`);
const describeSandbox = unavailable ? describe.skip : describe;
setDefaultTimeout(30_000);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Fake container engines on PATH that log every call, next to the real Bubblewrap. */
async function world() {
  const bubblewrap = Bun.which("bwrap");
  const fake = await fakeEngines(cleanups, { bubblewrap: false });
  if (bubblewrap) await symlink(bubblewrap, path.join(fake.bin, "bwrap"));
  const base = await shortTemporaryDirectory("cv-bwr-", { visibleInSandbox: true, socketPath: "artifacts/run/net/relay.sock" });
  cleanups.push(() => rm(base, { recursive: true, force: true }));
  const [workspace, artifacts, tools, home] = ["ws", "artifacts/run", "tools", "home"].map((name) => path.join(base, name)) as [string, string, string, string];
  await Promise.all([workspace, artifacts, tools, home].map((directory) => mkdir(directory, { recursive: true })));
  return { fake, workspace, artifacts, tools, home };
}

describeSandbox("an agent run without an effective image keeps the Bubblewrap launch", () => {
  test("AC-2.1: Claude Code and Codex run in real Bubblewrap and the container engines are never called", async () => {
    const w = await world();
    // Run without `container`: what the agent task passes for a run with no effective image, whatever settings.containerRuntime says.
    const claude = path.join(w.tools, "claude");
    await writeFile(claude, `#!/bin/sh\necho '${CLAUDE_RESULT}'\n`);
    await chmod(claude, 0o755);
    const envelope = await runClaudeCode({
      command: claude, workspace: w.workspace, artifactsDirectory: w.artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: false,
      mcp: { command: claude, args: ["__mcp"] }, env: { ...defaultRunVariables(), CLAUDE_CONFIG_DIR: w.home },
    });
    expect(envelope.stageResult.summary).toBe("in a container");

    const codex = path.join(w.tools, "codex");
    await writeFile(codex, `#!/bin/sh
out=""; previous=""
for argument in "$@"; do [ "$previous" = "-o" ] && out="$argument"; previous="$argument"; done
echo '{"version":1,"outcome":"success","status":"done","summary":"codex in bubblewrap","reason":null,"metrics":{},"artifacts":[]}' > "$out"
echo '{"type":"thread.started","thread_id":"t1"}'
`);
    await chmod(codex, 0o755);
    const codexEnvelope = await runCodex({
      command: codex, workspace: w.workspace, artifactsDirectory: w.artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: true,
      mcp: { command: codex, args: ["mcp"] }, env: { ...defaultRunVariables(), CODEX_HOME: w.home },
    });
    expect(codexEnvelope.stageResult.summary).toBe("codex in bubblewrap");
    // No engine call of any kind: no inspect, pull or run.
    expect(await w.fake.calls()).toEqual([]);
  });
});
