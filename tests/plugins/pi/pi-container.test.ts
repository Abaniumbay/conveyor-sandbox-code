import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { resolveFilesystemPath } from "../../../src/core/paths";
import { ContainerSetupError, type AgentContainer } from "../../../src/isolation/agent-container";
import { defaultRunVariables } from "../../../src/isolation/run-environment";
import { runPi } from "../../../src/plugins/pi/pi";
import { fakeEngines, IMAGE, mountsOf, valueOf } from "../../support/fake-container-engine";
import { assistant, installFakePi, piEvents, VALID_RESULT } from "../../support/fake-pi";
import { shortTemporaryDirectory } from "../../support/short-temporary-directory";

const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("a pi run with an image starts in a container", () => {
  test("AC-1.4: one engine run from the image whose command is pi, no Bubblewrap, and the result is parsed as for a Bubblewrap run", async () => {
    const fake = await fakeEngines(cleanups);
    const base = await shortTemporaryDirectory("cv-pi-", { visibleInSandbox: true, socketPath: "artifacts/run/net/relay.sock" });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const [workspace, artifacts, service] = ["ws", "artifacts/run", "service-pi"].map((name) => path.join(base, name)) as [string, string, string];
    await Promise.all([workspace, artifacts, service].map((directory) => mkdir(directory, { recursive: true })));
    const pi = await installFakePi(path.join(base, "pi"), `await Bun.write(${JSON.stringify(`${base}/ran-on-host`)}, "x");\n`);
    await writeFile(path.join(fake.dir, "events.jsonl"), piEvents("sess-1", [assistant(JSON.stringify(VALID_RESULT))]));
    await fake.behave(`cat "${fake.dir}/events.jsonl"`);
    const container: AgentContainer = { engine: "docker", image: { reference: IMAGE, pull: "missing" }, graceMs: 200, readyTimeoutMs: 1_000, stateLocations: [resolveFilesystemPath(path.join(base, "artifacts"))] };
    const envelope = await runPi({
      command: pi.command, workspace, artifactsDirectory: artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: false,
      mcp: { command: pi.command, args: ["mcp"] }, runner: { type: "pi", command: pi.command, credentialVariables: [] } as never,
      env: { ...defaultRunVariables(), PI_CODING_AGENT_DIR: service },
      egress: { httpsHosts: [], controlPlaneHosts: ["model.example.com"] }, container,
    });
    expect(envelope.stageResult.summary).toBe("Done");
    expect(envelope.sessionId).toBe("sess-1");
    const runs = await fake.runs();
    expect(runs).toHaveLength(1);
    const argv = runs[0]!;
    const image = argv.indexOf(IMAGE);
    // The resolved interpreter and the executable start the harness, in that order, and both are read-only mounts.
    const command = argv.slice(image + 1);
    const executable = command.findIndex((argument) => argument.endsWith("/cli.js"));
    expect(executable).toBeGreaterThan(0);
    expect(path.isAbsolute(command[0]!)).toBe(true);
    for (const program of [command[0]!, command[executable]!]) {
      expect(mountsOf(argv).some((mount) => mount.target === resolveFilesystemPath(program) && mount.readOnly)).toBe(true);
    }
    expect(valueOf(argv, "--workdir")).toBe("/workspace");
    expect(mountsOf(argv)).toContainEqual({ source: resolveFilesystemPath(workspace), target: "/workspace", readOnly: false });
    expect(await fake.bwrap()).toBe("");
  });

  async function piWorld(options: { credentialVariables?: string[]; login?: string; command?: string } = {}) {
    const fake = await fakeEngines(cleanups);
    const base = await shortTemporaryDirectory("cv-pic-", { visibleInSandbox: true, socketPath: "artifacts/run/net/relay.sock" });
    cleanups.push(() => rm(base, { recursive: true, force: true }));
    const [workspace, artifacts, service] = ["ws", "artifacts/run", "service-pi"].map((name) => path.join(base, name)) as [string, string, string];
    await Promise.all([workspace, artifacts, service].map((directory) => mkdir(directory, { recursive: true })));
    if (options.login) await writeFile(path.join(service, "auth.json"), options.login);
    const pi = await installFakePi(path.join(base, "pi"), `await Bun.write(${JSON.stringify(`${base}/ran-on-host`)}, "x");\n`);
    await fake.behave(`cat "${fake.dir}/events.jsonl"`);
    await writeFile(path.join(fake.dir, "events.jsonl"), piEvents("sess-1", [assistant(JSON.stringify(VALID_RESULT))]));
    const container: AgentContainer = { engine: "docker", image: { reference: IMAGE, pull: "missing" }, graceMs: 200, readyTimeoutMs: 1_000, stateLocations: [resolveFilesystemPath(path.join(base, "artifacts"))] };
    const command = options.command ?? pi.command;
    const error = await runPi({
      command, workspace, artifactsDirectory: artifacts, prompt: "go", sandbox: "workspace-write", automaticApprovals: false,
      mcp: { command, args: ["mcp"] }, runner: { type: "pi", command, credentialVariables: options.credentialVariables ?? [] } as never,
      env: { ...defaultRunVariables(), PI_CODING_AGENT_DIR: service },
      egress: { httpsHosts: [], controlPlaneHosts: ["model.example.com"] }, container,
    }).then(() => undefined, (failure: Error) => failure);
    return { fake, base, error };
  }

  test("AC-5.1: a real provider credential never reaches the container; pi has no relay, so the setup fails", async () => {
    process.env.PI_FIXTURE_KEY = "REAL-PI-KEY";
    cleanups.push(() => { delete process.env.PI_FIXTURE_KEY; });
    const variable = await piWorld({ credentialVariables: ["PI_FIXTURE_KEY"] });
    expect(variable.error).toBeInstanceOf(ContainerSetupError);
    expect(variable.error!.message).toContain("PI_FIXTURE_KEY");
    expect(await variable.fake.runs()).toHaveLength(0);
    const login = await piWorld({ login: '{"provider":{"key":"REAL-PI-LOGIN"}}' });
    expect(login.error).toBeInstanceOf(ContainerSetupError);
    expect(login.error!.message).toContain("auth.json holds a credential");
    expect(await login.fake.runs()).toHaveLength(0);
    for (const w of [variable, login]) {
      expect(JSON.stringify([await w.fake.calls(), await w.fake.holders()])).not.toContain("REAL-PI");
      expect(await w.fake.bwrap()).toBe("");
    }
  });

  test("AC-6.6: a pi that is not installed fails the setup as an infrastructure error; nothing starts", async () => {
    const w = await piWorld({ command: "/nonexistent/pi" });
    expect(w.error).toBeInstanceOf(ContainerSetupError);
    expect((await w.fake.calls()).some((call) => / run /.test(call))).toBe(false);
    expect(await w.fake.bwrap()).toBe("");
  });
});
