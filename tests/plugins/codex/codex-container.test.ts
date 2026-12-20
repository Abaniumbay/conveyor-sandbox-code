import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { ContainerSetupError, type AgentContainer } from "../../../src/isolation/agent-container";
import { resolveFilesystemPath } from "../../../src/core/paths";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { runCodex } from "../../../src/plugins/codex/codex";
import { chatgptRecord, writeLogin } from "../../support/codex-login";
import { fakeEngines, IMAGE, mountsOf, valueOf } from "../../support/fake-container-engine";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";

setDefaultTimeout(30_000);
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("a Codex run with an image starts in a container", () => {
  test("AC-1.4: one engine run from the image whose command is Codex, no Bubblewrap, and the result is read as for a Bubblewrap run", async () => {
    const fake = await fakeEngines(cleanups);
    const base = await shortTemporaryDirectory("cv-cdx-", { visibleInSandbox: true, socketPath: "artifacts/run/net/relay.sock" });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const [workspace, artifacts, tools, codexHome] = ["ws", "artifacts/run", "tools", "codex-home"].map((name) => path.join(base, name)) as [string, string, string, string];
    await Promise.all([workspace, artifacts, tools, codexHome].map((directory) => mkdir(directory, { recursive: true })));
    const codex = path.join(tools, "codex");
    await writeFile(codex, `#!/bin/sh\ntouch "${base}/ran-on-host"\n`);
    await chmod(codex, 0o755);
    // The container writes the result where `-o` says; the fake engine stands in for it.
    await fake.behave(`out=""; previous=""
for argument in "$@"; do [ "$previous" = "-o" ] && out="$argument"; previous="$argument"; done
echo '{"version":1,"outcome":"success","status":"done","summary":"codex in a container","reason":null,"metrics":{},"artifacts":[]}' > "$out"
echo '{"type":"thread.started","thread_id":"t1"}'`);
    const container: AgentContainer = { engine: "podman", image: { reference: IMAGE, pull: "missing" }, graceMs: 200, readyTimeoutMs: 1_000, stateLocations: [resolveFilesystemPath(path.join(base, "artifacts"))] };
    const envelope = await runCodex({
      command: codex, workspace, artifactsDirectory: artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: true,
      mcp: { command: codex, args: ["mcp"] }, env: { ...defaultRunVariables(), CODEX_HOME: codexHome },
      egress: { httpsHosts: [] }, container,
    });
    expect(envelope.stageResult.summary).toBe("codex in a container");
    expect(envelope.sessionId).toBe("t1");
    const runs = await fake.runs();
    expect(runs).toHaveLength(1);
    const argv = runs[0]!;
    expect(argv[argv.indexOf("--env-file") + 2]).toBe(IMAGE);
    expect(argv[argv.indexOf("--env-file") + 3]).toBe(resolveFilesystemPath(codex));
    expect(valueOf(argv, "--workdir")).toBe("/workspace");
    expect(mountsOf(argv)).toContainEqual({ source: resolveFilesystemPath(workspace), target: "/workspace", readOnly: false });
    // The schema and the result directory are the only parts of the artifacts the container is given besides its own home and scratch.
    expect(mountsOf(argv).some((mount) => mount.target === resolveFilesystemPath(path.join(artifacts, "container-output")) && !mount.readOnly)).toBe(true);
    expect(await fake.bwrap()).toBe("");
  });

  /** A Codex run in a container whose engine answers a valid result; `login` is the service's login record, `variables` the run's own. */
  async function credentialRun(options: { login?: unknown; variables?: Record<string, string>; servers?: Parameters<typeof runCodex>[0]["mcpServers"]; egress?: boolean }) {
    const fake = await fakeEngines(cleanups);
    const base = await shortTemporaryDirectory("cv-cdc-", { visibleInSandbox: true, socketPath: "artifacts/run/net/relay.sock" });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const [workspace, artifacts, tools, codexHome] = ["ws", "artifacts/run", "tools", "codex-home"].map((name) => path.join(base, name)) as [string, string, string, string];
    await Promise.all([workspace, artifacts, tools, codexHome].map((directory) => mkdir(directory, { recursive: true })));
    const codex = path.join(tools, "codex");
    await writeFile(codex, "#!/bin/sh\n");
    await chmod(codex, 0o755);
    if (options.login) await writeLogin(codexHome, options.login);
    await fake.behave(`out=""; previous=""
for argument in "$@"; do [ "$previous" = "-o" ] && out="$argument"; previous="$argument"; done
echo '{"version":1,"outcome":"success","status":"done","summary":"ok","reason":null,"metrics":{},"artifacts":[]}' > "$out"
echo '{"type":"thread.started","thread_id":"t1"}'; grep -rlE "REAL-ACCESS|REAL-REFRESH-1|REAL-API-KEY" "${base}/artifacts" > "${fake.dir}/seen-leaks"; true`);
    const container: AgentContainer = { engine: "podman", image: { reference: IMAGE, pull: "missing" }, graceMs: 200, readyTimeoutMs: 1_000, stateLocations: [resolveFilesystemPath(path.join(base, "artifacts"))] };
    const outcome = await runCodex({
      command: codex, workspace, artifactsDirectory: artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: true,
      mcp: { command: codex, args: ["mcp"] }, env: { ...defaultRunVariables(), CODEX_HOME: codexHome, ...options.variables },
      ...(options.egress === false ? {} : { egress: { httpsHosts: [] } }), ...(options.servers ? { mcpServers: options.servers } : {}), container,
    }).then((envelope) => ({ envelope, error: undefined as Error | undefined }), (error: Error) => ({ envelope: undefined, error }));
    return { fake, base, workspace, codex, ...outcome };
  }

  test("AC-5.1: a login that is routed reaches the container only as a placeholder, with or without agentEgress", async () => {
    for (const egress of [true, false]) {
      const w = await credentialRun({ login: chatgptRecord("REAL-ACCESS"), egress });
      expect(w.error).toBeUndefined();
      const everything = JSON.stringify([await w.fake.runs(), await w.fake.holders(), await w.fake.env()]);
      expect(everything).not.toContain("REAL-ACCESS");
      expect(everything).not.toContain("REAL-REFRESH-1");
      // Nothing the container could see (the run's home and the rest of its artifacts) holds the login.
      expect((await readFile(path.join(w.fake.dir, "seen-leaks"), "utf8")).trim()).toBe("");
    }
    const key = await credentialRun({ variables: { OPENAI_API_KEY: "REAL-API-KEY" }, egress: false });
    expect(key.error).toBeUndefined();
    expect(JSON.stringify(await key.fake.env())).not.toContain("REAL-API-KEY");
    expect((await readFile(path.join(key.fake.dir, "seen-leaks"), "utf8")).trim()).toBe("");
  });

  test("AC-5.1: a login that cannot be routed fails the setup as an infrastructure error and nothing starts", async () => {
    const unsupported = await credentialRun({ login: { auth_mode: "device", tokens: "REAL-ACCESS" } });
    expect(unsupported.error).toBeInstanceOf(ContainerSetupError);
    expect(unsupported.error!.message).toContain("cannot be routed through the credential relay");
    expect(await unsupported.fake.runs()).toHaveLength(0);
    expect((await unsupported.fake.calls()).some((call) => / run /.test(call))).toBe(false);
    const files = Bun.spawnSync(["grep", "-rl", "REAL-ACCESS", path.join(unsupported.base, "artifacts")], { stdout: "pipe" }).stdout.toString();
    expect(files.trim()).toBe("");
  });

  test("AC-4.2: a configured server's environment reaches the container through the private home, never the engine's arguments", async () => {
    const w = await credentialRun({ servers: { docs: { command: "/bin/sh", args: ["--stdio"], env: { DOCS_TOKEN: "docs-secret" } } } });
    expect(w.error).toBeUndefined();
    const argv = (await w.fake.runs())[0]!;
    expect(JSON.stringify(argv)).not.toContain("docs-secret");
    expect(argv.some((argument) => argument.includes("mcp_servers.docs.command"))).toBe(true);
    expect(argv.some((argument) => argument.includes("mcp_servers.docs.env"))).toBe(false);
  });

  test("AC-3.1: Codex's own working directory argument is /workspace", async () => {
    const w = await credentialRun({});
    const argv = (await w.fake.runs())[0]!;
    const command = argv.slice(argv.indexOf(IMAGE) + 1);
    expect(command[command.indexOf("-C") + 1]).toBe("/workspace");
    expect(JSON.stringify(command)).not.toContain(resolveFilesystemPath(w.workspace));
  });
});
