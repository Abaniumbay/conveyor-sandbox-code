import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { chmod, cp, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";

import { CliError, EXIT, parseArgs } from "../../src/cli/args";
import { checkConfig } from "../../src/cli/commands/config";
import { homeLayout, loadConfig } from "../../src/config/load";
import { resolveRunAccess } from "../../src/config/run-access";
import { PLUGINS } from "../../src/cli/plugins";
import { doctorChecks, doctorReport } from "../../src/cli/commands/doctor";
import { statusFilesystems } from "../../src/cli/commands/operations";
import { RESTART_EXIT_CODE, stopAgentTransportsAfterService, SUPERVISED_RESTART_SHUTDOWN_TIMEOUT_MS } from "../../src/cli/commands/serve";
import { runCli } from "../../src/cli/main";
import { ConveyorService } from "../../src/app/service";
import { serveControlSocket } from "../../src/control/server";
import { Database } from "bun:sqlite";
import { ConveyorStore, databaseSchemaVersion, LATEST_SCHEMA_VERSION } from "../../src/db/store";
import { ConsoleSink, log } from "../../src/log/logger";
import { verifyPassword } from "../../src/web/auth";
import { referenceConfigDirectory } from "../config/reference-fixture";
import { shortTemporaryDirectory } from "../support/short-temporary-directory";

const LEGACY = path.resolve(import.meta.dir, "../fixtures/legacy-pipeline");
const EXAMPLES = path.resolve(import.meta.dir, "../../examples/config");
const PASSWORD = "correct horse battery";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function temporary(): Promise<string> {
  const directory = await shortTemporaryDirectory("conveyor-cli-", { socketPath: "home/run/control.sock" });
  directories.push(directory);
  return directory;
}

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(argv, { out: (text) => out.push(text), err: (text) => err.push(text), environment: {}, interactive: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** An initialised home with an administrator, its password read from a file. */
async function initialisedHome(): Promise<string> {
  const root = await temporary();
  const home = path.join(root, "home");
  await writeFile(path.join(root, "password"), `${PASSWORD}\n`);
  const result = await cli("init", "--home", home, "--admin-username", "admin", "--admin-password-file", path.join(root, "password"));
  // The packaged stages this home includes are not deprecated: no warning.
  expect(result.err.split("\n").filter(Boolean)).toEqual([]);
  expect(result.code).toBe(EXIT.ok);
  return home;
}

async function mode(file: string): Promise<number> {
  return (await stat(file)).mode & 0o777;
}

async function waitFor(check: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100 && !check(); attempt += 1) await Bun.sleep(10);
  if (!check()) throw new Error(message);
}

async function waitForControlSocket(home: string, serving?: Promise<{ code: number; out: string; err: string }>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const live = await fetch("http://x/v1/status", { unix: path.join(home, "run/control.sock") }).then((response) => response.ok, () => false);
    if (live) return;
    await Bun.sleep(10);
  }
  const result = serving ? await Promise.race([serving, Bun.sleep(1).then(() => null)]) : null;
  throw new Error(`control socket did not start${result ? `: ${JSON.stringify(result)}` : ""}`);
}

async function configureFreeDashboardPort(home: string): Promise<void> {
  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port: free } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(free));
    });
  });
  const config = path.join(home, "config/conveyor.yaml");
  await writeFile(config, (await readFile(config, "utf8")).replace("127.0.0.1:7788", `127.0.0.1:${port}`));
}

describe("parseArgs", () => {
  const specs = { home: { type: "string", description: "" }, json: { type: "boolean", description: "" } } as const;

  test("reads --name value, --name=value, flags and positionals", () => {
    expect(parseArgs(["a", "--home", "/h", "b", "--json"], specs)).toEqual({ positionals: ["a", "b"], options: { home: "/h", json: true } });
    expect(parseArgs(["--home=/x", "--", "--json"], specs)).toEqual({ positionals: ["--json"], options: { home: "/x" } });
  });

  test("unknown, repeated and value-less options are usage errors", () => {
    for (const argv of [["--nope"], ["--home", "/a", "--home", "/b"], ["--home"], ["--home", "--json"], ["--json=1"]]) {
      const error = (() => { try { parseArgs(argv, specs); } catch (caught) { return caught; } })();
      expect(error).toBeInstanceOf(CliError);
      expect((error as CliError).exitCode).toBe(EXIT.usage);
    }
  });
});

describe("conveyor", () => {
  test("--version and version report the version and build metadata", async () => {
    const plain = await cli("--version");
    expect(plain.code).toBe(0);
    expect(plain.out).toMatch(/^conveyor \d+\.\d+\.\d+ \(development build, bun /);
    const json = JSON.parse((await cli("version", "--json")).out) as { version: string; commit: string; compiled: boolean };
    expect(json.commit).toBe("development");
    expect(json.compiled).toBe(false);
  });

  test("help lists the commands; unknown commands and options exit 2", async () => {
    const help = await cli("--help");
    expect(help.code).toBe(0);
    for (const command of ["init", "doctor", "config check", "config migrate", "serve", "admin reset-password"]) expect(help.out).toContain(command);
    expect(help.out).not.toContain("check-config");
    expect((await cli("frobnicate")).code).toBe(EXIT.usage);
    expect((await cli("config", "check", "--nope")).code).toBe(EXIT.usage);
    const commandHelp = await cli("init", "--help");
    expect(commandHelp.out).toContain("--admin-password-file <file|->");
  });
});

describe("conveyor init", () => {
  test("creates the home layout, a valid starter configuration, the administrator and the session secret", async () => {
    const home = await initialisedHome();
    for (const directory of ["config", "state", "logs", "artifacts", "worktrees", "run"]) {
      expect((await stat(path.join(home, directory))).isDirectory()).toBe(true);
    }
    expect(await mode(home)).toBe(0o700);
    expect(await readFile(path.join(home, "config/.gitignore"), "utf8")).toBe("secrets.yaml\n");
    expect(await mode(path.join(home, "config/secrets.yaml"))).toBe(0o600);
    expect(await mode(path.join(home, "state/session-secret"))).toBe(0o600);
    expect((await readFile(path.join(home, "state/session-secret"), "utf8")).trim().length).toBeGreaterThanOrEqual(32);

    const store = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
    const accounts = store.dashboardAccounts();
    store.close();
    expect(accounts.map(({ username, role }) => ({ username, role }))).toEqual([{ username: "admin", role: "superuser" }]);
    expect(verifyPassword(PASSWORD, accounts[0]!.passwordHash)).toBe(true);

    const check = await cli("config", "check", "--home", home);
    expect(check.code).toBe(0);
    expect(check.out).toStartWith("Configuration is valid");
  });

  test("is safe to repeat: keeps existing files and accounts, and only adds secrets.yaml to an existing .gitignore", async () => {
    const home = await initialisedHome();
    const config = path.join(home, "config/conveyor.yaml");
    await writeFile(config, `${await readFile(config, "utf8")}# operator edit\n`);
    await writeFile(path.join(home, "config/.gitignore"), "*.bak");
    const secret = await readFile(path.join(home, "state/session-secret"), "utf8");

    const again = await cli("init", "--home", home, "--json");
    expect(again.code).toBe(0);
    const report = JSON.parse(again.out) as { created: string[]; administrator: { created: boolean; username: string } };
    expect(report.administrator).toEqual({ created: false, username: "admin" });
    expect(report.created).toEqual([path.join(home, "config/.gitignore")]);
    expect(await readFile(config, "utf8")).toEndWith("# operator edit\n");
    expect(await readFile(path.join(home, "config/.gitignore"), "utf8")).toBe("*.bak\nsecrets.yaml\n");
    expect(await readFile(path.join(home, "state/session-secret"), "utf8")).toBe(secret);
  });

  test("without a terminal it needs the administrator's username and password file; short passwords are refused", async () => {
    const root = await temporary();
    const missing = await cli("init", "--home", path.join(root, "a"));
    expect(missing.code).toBe(EXIT.usage);
    expect(missing.err).toContain("--admin-username and --admin-password-file");

    await writeFile(path.join(root, "short"), "short\n");
    const short = await cli("init", "--home", path.join(root, "b"), "--admin-username", "admin", "--admin-password-file", path.join(root, "short"));
    expect(short.code).toBe(EXIT.usage);
    expect(short.err).toContain("at least 12 characters");
    expect(short.err).not.toContain("short\n");

    const badName = await cli("init", "--home", path.join(root, "c"), "--admin-username", "no spaces", "--admin-password-file", path.join(root, "short"));
    expect(badName.code).toBe(EXIT.usage);
  });
});

describe("conveyor config", () => {
  test("show prints the effective configuration with !secret values redacted", async () => {
    const home = await initialisedHome();
    const databaseUrl = "postgres://conveyor:password@127.0.0.1:5432/test";
    await writeFile(path.join(home, "config/secrets.yaml"), `session: "${"x".repeat(40)}"\ndatabase_url: "${databaseUrl}"\n`);
    const config = path.join(home, "config/conveyor.yaml");
    await writeFile(config, (await readFile(config, "utf8"))
      .replace("web:\n", "web:\n  sessionSecret: !secret session\n")
      .replace("repositories: !include_dir_named repositories/", `repositories:
  sample:
    items: github
    code: github
    ci: { mode: disabled }
    address: owner/my-app
    folder: /tmp/my-app
    agentEgress:
      localServices:
        - name: postgres
          socket: /run/postgresql/.s.PGSQL.5432
          endpoint: 127.0.0.1:5432
          environment:
            DATABASE_URL: !secret database_url`));
    const shown = await cli("config", "show", "--home", home);
    expect(shown.code).toBe(0);
    expect(shown.out).not.toContain("x".repeat(40));
    expect(shown.out).not.toContain(databaseUrl);
    expect(shown.out).toContain("sessionSecret: <redacted>");
    const json = JSON.parse((await cli("config", "show", "--home", home, "--json")).out) as {
      web: { sessionSecret: string };
      repositories: { sample: { agentEgress: { localServices: Array<{ environment: { DATABASE_URL: string } }> } } };
    };
    expect(json.web.sessionSecret).toBe("<redacted>");
    expect(json.repositories.sample.agentEgress.localServices[0]!.environment.DATABASE_URL).toBe("<redacted>");
  });

  test("an invalid configuration exits 3 and names the file and key", async () => {
    const home = await initialisedHome();
    await writeFile(path.join(home, "config/repositories/broken.yaml"), "pipeline: nope\n");
    const result = await cli("config", "check", "--home", home);
    expect(result.code).toBe(EXIT.config);
    expect(result.err).toContain("- repositories/broken.yaml: ");
  });

  describe("run access lists", () => {
    const DEPRECATED = ["agent writableRoots is deprecated", "agentToolchainPaths.paths is deprecated", "agentEgress.httpsHosts is deprecated"];

    /** The packaged agents with `agent` added to Kaveh's own keys; `repository` and `root` are the lists written elsewhere. */
    async function withLists(lists: { repository: string; agent: string; root?: string }): Promise<string> {
      const home = await initialisedHome();
      const entrypoint = path.join(home, "config/conveyor.yaml");
      const text = await readFile(entrypoint, "utf8");
      const agents = (await readFile(path.join(EXAMPLES, "agents.yaml"), "utf8"))
        .replaceAll("./instructions/", `${EXAMPLES}/instructions/`)
        .replace("\nkaveh:\n", `\nkaveh:\n  ${lists.agent}\n`);
      await writeFile(path.join(home, "config/agents.yaml"), agents);
      await writeFile(entrypoint, text
        .replace("agents: !include builtin:agents.yaml", "agents: !include agents.yaml")
        .replace("settings:\n", `settings:\n${lists.root ?? ""}`));
      await writeFile(path.join(home, "config/repositories/app.yaml"), `items: github
code: github
ci: { mode: disabled }
address: owner/my-app
folder: /tmp/my-app
${lists.repository}`);
      return home;
    }

    test("AC-9.2: config check accepts the deprecated names and reports their warnings", async () => {
      const home = await withLists({
        agent: "writableRoots: [/opt/cache]",
        repository: "agentToolchainPaths: { paths: [/opt/sdk] }\nagentEgress: { httpsHosts: [registry.example.com] }\n",
      });
      const plain = await cli("config", "check", "--home", home);
      expect(plain.code).toBe(0);
      for (const warning of DEPRECATED) expect(plain.err).toContain(warning);
      const json = await cli("config", "check", "--json", "--home", home);
      expect(json.code).toBe(0);
      const report = JSON.parse(json.out) as { valid: boolean; warnings: string[] };
      expect(report.valid).toBe(true);
      for (const warning of DEPRECATED) expect(report.warnings.some((text) => text.includes(warning))).toBe(true);
    });

    test("AC-9.2: config check accepts the settings keys at the root, a repository and an agent, without warnings about them", async () => {
      const home = await withLists({
        agent: "",
        repository: "settings: { toolchainPaths: [/opt/sdk], httpsHosts: [registry.example.com] }\n",
        root: "  httpsHosts: [root.example.com]\n",
      });
      const result = await cli("config", "check", "--json", "--home", home);
      expect(result.code).toBe(0);
      const report = JSON.parse(result.out) as { valid: boolean; warnings: string[] };
      expect(report.valid).toBe(true);
      expect(report.warnings.filter((text) => DEPRECATED.some((warning) => text.includes(warning)))).toEqual([]);
    });
  });

  describe("config check access report", () => {
    /** The three lines printed for one run, or undefined when the output has no such block. */
    function block(out: string, repository: string, stage: string, agent: string): string | undefined {
      const lines = out.split("\n");
      const start = lines.findIndex((line, index) => line === `  Stage ${stage}, agent ${agent}:` && lines.slice(0, index).reverse().find((one) => one.startsWith("Repository ")) === `Repository ${repository}`);
      return start < 0 ? undefined : lines.slice(start, start + 5).join("\n");
    }

    function section(out: string, repository: string): string {
      return out.split(/\n(?=Repository )/).find((part) => part.startsWith(`Repository ${repository}\n`)) ?? "";
    }

    async function homeWith(options: { repository: string; agent?: string; agentSettings?: string; root?: string; agents?: (text: string) => string }): Promise<string> {
      const home = await initialisedHome();
      const entrypoint = path.join(home, "config/conveyor.yaml");
      const agents = (await readFile(path.join(EXAMPLES, "agents.yaml"), "utf8"))
        .replaceAll("./instructions/", `${EXAMPLES}/instructions/`)
        // The packaged caches expand against the real HOME; drop them so the lists printed are exactly the ones written here.
        .replace(/\n {4}writableRoots: \[~\/\.bun[^\]]*\]/, "")
        .replace("\nkaveh:\n", `\nkaveh:\n  ${options.agent ?? ""}\n`)
        .replace("\n  settings:\n    environment:", `\n  settings:\n${options.agentSettings ?? ""}    environment:`);
      await writeFile(path.join(home, "config/agents.yaml"), options.agents ? options.agents(agents) : agents);
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8"))
        .replace("agents: !include builtin:agents.yaml", "agents: !include agents.yaml")
        .replace("settings:\n", `settings:\n${options.root ?? ""}`));
      await writeRepository(home, "app", options.repository);
      return home;
    }

    async function writeRepository(home: string, id: string, extra: string): Promise<void> {
      await writeFile(path.join(home, `config/repositories/${id}.yaml`), `items: github
code: github
ci: { mode: disabled }
address: owner/${id}
folder: /tmp/${id}
${extra}`);
    }

    const LISTS = {
      root: "  writableRoots: [/opt/root-cache]\n  toolchainPaths: [/opt/root-sdk]\n  httpsHosts: [root.example.com]\n",
      repository: "agentToolchainPaths: { paths: [/opt/sdk] }\nagentEgress: { httpsHosts: [registry.example.com] }\nsettings: { writableRoots: [/opt/repo-cache, /opt/root-cache], toolchainPaths: [/opt/sdk2], httpsHosts: [root.example.com, extra.example.com] }\n",
      agent: "writableRoots: [/opt/agent-cache]",
      agentSettings: "    toolchainPaths: [/opt/agent-sdk]\n    httpsHosts: [agent.example.com]\n",
    };

    const srv = (name: string) => `${name}: { command: ${name} }`;
    /** The server names listed on the `mcp servers:` line of one run's block. */
    function servers(out: string, repository: string, stage: string, agent: string): string[] {
      const line = block(out, repository, stage, agent)?.split("\n").find((one) => one.startsWith("    mcp servers: "));
      if (line === undefined) return ["<no line>"];
      const names = line.slice("    mcp servers: ".length);
      return names === "none" ? [] : names.split(", ");
    }
    /** The packaged harnesses define serena after the repository level; drop it so only the levels written here define servers. */
    async function withoutHarnessServers(home: string): Promise<void> {
      const harnesses = (await readFile(path.join(EXAMPLES, "harnesses.yaml"), "utf8")).replace(/\n {4}mcpServers:[\s\S]*?gitExclude: \[\.serena\/\]/g, "");
      await writeFile(path.join(home, "config/harnesses.yaml"), harnesses);
      const entrypoint = path.join(home, "config/conveyor.yaml");
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("harnesses: !include builtin:harnesses.yaml", "harnesses: !include harnesses.yaml"));
    }
    async function twoStages(home: string, buildSettings: string): Promise<void> {
      const entrypoint = path.join(home, "config/conveyor.yaml");
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace(
        "stages: !include builtin:stages.yaml",
        `stages:
  - { id: build, concurrency: 1, ${buildSettings}actions: [{ id: write, task: agent.run, with: { agent: kaveh } }], exit-gate: [{ task: item.criteriaDefined }] }
  - { id: verify, concurrency: 1, actions: [{ id: write, task: agent.run, with: { agent: jamshid } }], exit-gate: [{ task: item.criteriaDefined }] }`,
      ));
    }

    test("AC-1.1 (mcp): lists the servers of each run from every level, names only", async () => {
      const home = await homeWith({ repository: `settings: { mcpServers: { ${srv("reposrv")} } }\n`, root: `  mcpServers: { ${srv("rootsrv")} }\n`, agentSettings: `    mcpServers: { ${srv("agentsrv")} }\n` });
      await twoStages(home, `settings: { mcpServers: { ${srv("stagesrv")} } }, `);
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      const build = servers(result.out, "app", "build", "kaveh");
      expect(build).toEqual(expect.arrayContaining(["rootsrv", "reposrv", "stagesrv", "agentsrv"]));
      expect(build).toEqual([...build].sort());
      const verify = servers(result.out, "app", "verify", "jamshid");
      expect(verify).toEqual(expect.arrayContaining(["rootsrv", "reposrv"]));
      expect(verify).not.toContain("stagesrv");
      expect(verify).not.toContain("agentsrv");
      expect(result.out).not.toContain("command: rootsrv");
      expect(block(result.out, "app", "build", "kaveh")!.split("\n").at(-1)).toStartWith("    mcp servers: ");
    });

    test("AC-1.2 (mcp): each repository lists its own servers", async () => {
      const home = await homeWith({ repository: `settings: { mcpServers: { ${srv("onlyapp")} } }\n` });
      await writeRepository(home, "lib", `settings: { mcpServers: { ${srv("onlylib")} } }\n`);
      const result = await cli("config", "check", "--home", home);
      expect(section(result.out, "app")).toContain("onlyapp");
      expect(section(result.out, "app")).not.toContain("onlylib");
      expect(section(result.out, "lib")).toContain("onlylib");
      expect(section(result.out, "lib")).not.toContain("onlyapp");
    });

    test("AC-1.3 (mcp): a removed server and one withheld from a read-only agent are not listed", async () => {
      const home = await homeWith({
        repository: "settings: { mcpServers: { serena: false } }\n",
        root: "  mcpServers: { serena: { command: serena }, lookup: { command: lookup, enabledTools: [x] } }\n",
      });
      await writeRepository(home, "other", "");
      await withoutHarnessServers(home);
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      for (const line of section(result.out, "app").split("\n").filter((one) => one.startsWith("    mcp servers:"))) expect(line).not.toContain("serena");
      expect(servers(result.out, "app", "implementation", "kaveh")).toContain("lookup");
      expect(servers(result.out, "app", "review", "shaghayegh")).not.toContain("lookup");
      expect(servers(result.out, "other", "implementation", "kaveh")).toContain("serena");
    });

    test("AC-1.4 (mcp): a legacy pipelines configuration prints the servers too", async () => {
      const directory = await temporary();
      const copy = path.join(directory, "legacy");
      await cp(LEGACY, copy, { recursive: true });
      const file = path.join(copy, "30-repositories.yaml");
      await writeFile(file, `${await readFile(file, "utf8")}    settings: { mcpServers: { ${srv("legacysrv")} } }\n`);
      expect(await checkConfig(copy)).toContain("Stage implementation, agent kaveh:");
      expect(await checkConfig(copy)).toMatch(/Stage implementation, agent kaveh:\n(    .*\n)*    mcp servers: .*legacysrv/);
    });

    test("AC-1.5 (mcp): the output is deterministic and --json keeps its shape", async () => {
      const home = await homeWith({ repository: `settings: { mcpServers: { ${srv("reposrv")} } }\n` });
      const first = await cli("config", "check", "--home", home);
      const second = await cli("config", "check", "--home", home);
      expect(second.out).toBe(first.out);
      const json = await cli("config", "check", "--json", "--home", home);
      expect(json.code).toBe(EXIT.ok);
      expect(JSON.parse(json.out)).toMatchObject({ valid: true });
    });

    test("AC-2.1 (mcp): an empty resolved set prints none in every block and exits 0", async () => {
      const home = await homeWith({ repository: "settings: { mcpServers: { serena: false } }\n" });
      await withoutHarnessServers(home);
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      expect(result.out).toContain("Configuration is valid");
      expect(result.err).toBe("");
      const blocks = result.out.split("\n").filter((line) => line.startsWith("  Stage ") && line.includes(", agent "));
      expect(blocks.length).toBeGreaterThan(0);
      expect(result.out.split("\n").filter((line) => line.startsWith("    mcp servers:"))).toEqual(blocks.map(() => "    mcp servers: none"));
    });

    test("AC-2.2 (mcp): an empty stage does not affect a stage that has servers", async () => {
      const home = await homeWith({ repository: "settings: { mcpServers: { serena: false } }\n" });
      await withoutHarnessServers(home);
      await twoStages(home, `settings: { mcpServers: { ${srv("stagesrv")} } }, `);
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      expect(servers(result.out, "app", "build", "kaveh")).toEqual(["stagesrv"]);
      expect(servers(result.out, "app", "verify", "jamshid")).toEqual([]);
      expect(block(result.out, "app", "verify", "jamshid")).toContain("    mcp servers: none");
    });

    test("AC-1.1: prints the writable roots of each run in resolver order, one block per agent", async () => {
      const home = await homeWith(LISTS);
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      expect(block(result.out, "app", "implementation", "kaveh")).toContain("    writable roots: /opt/root-cache, /opt/repo-cache, /opt/agent-cache");
      expect(block(result.out, "app", "implementation", "jamshid")).toContain("    writable roots: /opt/root-cache, /opt/repo-cache");
    });

    test("AC-1.2: each run is resolved at its own stage and equals resolveRunAccess", async () => {
      const home = await homeWith({ repository: "settings: { writableRoots: [/opt/repo-cache] }\n" });
      const entrypoint = path.join(home, "config/conveyor.yaml");
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace(
        "stages: !include builtin:stages.yaml",
        `stages:
  - { id: build, concurrency: 1, settings: { writableRoots: [/opt/build-cache] }, actions: [{ id: write, task: agent.run, with: { agent: kaveh } }], exit-gate: [{ task: item.criteriaDefined }] }
  - { id: verify, concurrency: 1, actions: [{ id: write, task: agent.run, with: { agent: jamshid } }], exit-gate: [{ task: item.criteriaDefined }] }`,
      ));
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      const config = await loadConfig(entrypoint, undefined, { home, plugins: PLUGINS });
      const runs = [["build", "kaveh"], ["verify", "jamshid"]] as const;
      for (const [stageId, agentId] of runs) {
        const roots = resolveRunAccess(config, { repositoryId: "app", stageId, agentId }).writableRoots;
        expect(block(result.out, "app", stageId, agentId)).toContain(`    writable roots: ${roots.join(", ")}`);
      }
      expect(block(result.out, "app", "build", "kaveh")).toContain("writable roots: /opt/repo-cache, /opt/build-cache");
      expect(block(result.out, "app", "verify", "jamshid")).not.toContain("/opt/build-cache");
    });

    test("AC-1.3: repositories print sorted by id and the output is byte-identical between runs", async () => {
      const home = await homeWith({ repository: "settings: { writableRoots: [/opt/app-cache] }\n" });
      await writeRepository(home, "zeta", "settings: { writableRoots: [/opt/zeta-cache] }\n");
      await writeRepository(home, "alpha", "settings: { writableRoots: [/opt/alpha-cache] }\n");
      const first = await cli("config", "check", "--home", home);
      const second = await cli("config", "check", "--home", home);
      expect(first.code).toBe(EXIT.ok);
      expect(second.out).toBe(first.out);
      expect(first.out.indexOf("Repository alpha")).toBeGreaterThan(-1);
      expect(first.out.indexOf("Repository alpha")).toBeLessThan(first.out.indexOf("Repository zeta"));
      expect(section(first.out, "alpha")).toContain("/opt/alpha-cache");
      expect(section(first.out, "alpha")).not.toContain("/opt/zeta-cache");
      expect(section(first.out, "zeta")).toContain("/opt/zeta-cache");
      expect(section(first.out, "zeta")).not.toContain("/opt/alpha-cache");
      const agents = first.out.split("\n").filter((line) => line.startsWith("  Stage implementation, agent "));
      expect(agents.slice(0, 2)).toEqual(["  Stage implementation, agent jamshid:", "  Stage implementation, agent kaveh:"]);
    });

    test("AC-1.4: a legacy pipelines configuration prints its runs too", async () => {
      const directory = await temporary();
      const copy = path.join(directory, "legacy");
      await cp(LEGACY, copy, { recursive: true });
      const file = path.join(copy, "30-repositories.yaml");
      await writeFile(file, `${await readFile(file, "utf8")}    settings: { writableRoots: [/opt/legacy-cache] }\n`);
      const report = await checkConfig(copy);
      expect(report).toContain("Stage implementation, agent kaveh:\n    writable roots: /opt/legacy-cache");
      expect(report).toContain("Repository service");
    });

    test("AC-2.1: prints toolchain paths from every level, including the deprecated repository name", async () => {
      const home = await homeWith(LISTS);
      const result = await cli("config", "check", "--home", home);
      expect(block(result.out, "app", "implementation", "kaveh")).toContain("    toolchain paths: /opt/root-sdk, /opt/sdk, /opt/sdk2, /opt/agent-sdk");
      const review = block(result.out, "app", "review", "shaghayegh");
      expect(review).toContain("    toolchain paths: /opt/root-sdk, /opt/sdk, /opt/sdk2");
      expect(review).not.toContain("/opt/agent-sdk");
    });

    test("AC-2.2: an empty toolchain list prints none in every block", async () => {
      const home = await homeWith({ repository: "" });
      const result = await cli("config", "check", "--home", home);
      const blocks = result.out.split("\n").filter((line) => line.startsWith("  Stage ") && line.includes(", agent "));
      expect(blocks.length).toBeGreaterThan(0);
      expect(result.out.split("\n").filter((line) => line.startsWith("    toolchain paths:"))).toEqual(blocks.map(() => "    toolchain paths: none"));
    });

    test("AC-3.1: prints the https hosts in level order, with no no-effect sentence when agentEgress is set", async () => {
      const home = await homeWith(LISTS);
      const result = await cli("config", "check", "--home", home);
      expect(block(result.out, "app", "implementation", "kaveh")).toContain("    https hosts: root.example.com, registry.example.com, extra.example.com, agent.example.com");
      expect(block(result.out, "app", "review", "shaghayegh")).toContain("    https hosts: root.example.com, registry.example.com, extra.example.com");
      expect(block(result.out, "app", "review", "shaghayegh")).not.toContain("agent.example.com");
      expect(result.out).not.toContain("no effect");
    });

    test("AC-3.2: no hosts anywhere prints none", async () => {
      const home = await homeWith({ repository: "agentEgress: { allowLoopbackMcp: true }\n" });
      const result = await cli("config", "check", "--home", home);
      const lines = result.out.split("\n").filter((line) => line.startsWith("    https hosts:"));
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.every((line) => line === "    https hosts: none")).toBe(true);
    });

    const READ_ONLY_ROOTS = (text: string) => text.replace("\nshaghayegh:\n", "\nshaghayegh:\n  writableRoots: [/opt/agent-cache]\n").replace(/(\nshaghayegh:[\s\S]*?)    mcpServers: \{ serena: false \}/, "$1    toolchainPaths: [/opt/ro-sdk]\n    httpsHosts: [ro.example.com]\n    mcpServers: { serena: false }");

    test("AC-4.1: a read-only agent prints no writable roots, a workspace-write one still does", async () => {
      const home = await homeWith({ repository: "settings: { writableRoots: [/opt/repo-cache] }\n", root: "  writableRoots: [/opt/root-cache]\n", agents: READ_ONLY_ROOTS });
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      for (const agent of ["shaghayegh", "shirin"]) {
        const one = block(result.out, "app", "review", agent)!;
        expect(one).toContain("    writable roots: none");
        for (const root of ["/opt/root-cache", "/opt/repo-cache", "/opt/agent-cache"]) expect(one).not.toContain(root);
      }
      expect(block(result.out, "app", "review", "shaghayegh")).toContain("toolchain paths: /opt/ro-sdk");
      expect(block(result.out, "app", "review", "shaghayegh")).toContain("https hosts: ro.example.com");
      expect(block(result.out, "app", "implementation", "kaveh")).toContain("writable roots: /opt/root-cache, /opt/repo-cache");
    });

    test("AC-4.2: a confined agent cannot run a stage, so the loader rejects it before any roots are printed", async () => {
      // Planned as a printed `none`; the loader refuses a confined agent in a stage and with writableRoots, so no block can exist.
      const home = await homeWith({
        repository: "",
        root: "  writableRoots: [/opt/root-cache]\n",
        agent: "writableRoots: [/opt/agent-cache]",
        agents: (text) => text.replace(/(\nkaveh:[\s\S]*?\n {2}access: )workspace-write/, "$1confined"),
      });
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain("kaveh is confined");
      expect(result.out).not.toContain("writable roots:");
    });

    test("AC-4.3: a workspace-write agent that lists no roots prints none, while another repository prints its roots", async () => {
      const home = await homeWith({ repository: "settings: { writableRoots: [/opt/repo-cache] }\n", agents: READ_ONLY_ROOTS });
      await writeRepository(home, "extra", "");
      const result = await cli("config", "check", "--home", home);
      expect(block(result.out, "extra", "implementation", "kaveh")).toContain("    writable roots: none");
      expect(block(result.out, "app", "implementation", "kaveh")).toContain("    writable roots: /opt/repo-cache");
    });

    test("AC-5.1: a repository without agentEgress states once that hosts have no effect, and still prints them", async () => {
      const home = await homeWith({ repository: "settings: { httpsHosts: [registry.example.com] }\n", root: "  httpsHosts: [root.example.com]\n" });
      const result = await cli("config", "check", "--home", home);
      const app = section(result.out, "app");
      expect(app.match(/no effect/g)?.length).toBe(1);
      expect(app).toContain("agentEgress");
      expect(block(result.out, "app", "implementation", "kaveh")).toContain("https hosts: root.example.com, registry.example.com");
    });

    test("AC-5.2: only the repository without agentEgress carries the no-effect statement", async () => {
      const home = await homeWith({ repository: "settings: { httpsHosts: [a.example.com] }\n" });
      await writeRepository(home, "plain", "settings: { httpsHosts: [a.example.com] }\n");
      await writeRepository(home, "egress", "agentEgress: { allowLoopbackMcp: true }\nsettings: { httpsHosts: [a.example.com] }\n");
      const result = await cli("config", "check", "--home", home);
      expect(section(result.out, "plain")).toContain("no effect");
      expect(section(result.out, "egress")).not.toContain("no effect");
      expect(section(result.out, "egress")).toContain("https hosts: a.example.com");
    });

    test("AC-5.3: the statement leaves the check valid in plain and JSON output", async () => {
      const home = await homeWith({ repository: "settings: { httpsHosts: [registry.example.com] }\n" });
      const plain = await cli("config", "check", "--home", home);
      expect(plain.code).toBe(EXIT.ok);
      expect(plain.out).toContain("Configuration is valid");
      const json = await cli("config", "check", "--json", "--home", home);
      expect(json.code).toBe(EXIT.ok);
      const report = JSON.parse(json.out) as Record<string, unknown>;
      expect(Object.keys(report).sort()).toEqual(["hash", "imageWarnings", "images", "mode", "plans", "sandboxSetupErrors", "scriptSteps", "valid", "warnings"]);
      expect(report.valid).toBe(true);
    });
  });

  describe("settings.mcpServers", () => {
    async function withPartialServer(): Promise<string> {
      const home = await initialisedHome();
      await writeFile(path.join(home, "config/repositories/app.yaml"), `items: github
code: github
ci: { mode: disabled }
address: owner/app
folder: /tmp/app
settings:
  mcpServers:
    helper: { enabledTools: [find_symbol] }
`);
      return home;
    }

    test("AC-8.1: config check exits non-zero naming the level and the server", async () => {
      const home = await withPartialServer();
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain("repositories/app.yaml: settings.mcpServers.helper");
      expect(result.err).toContain("no command");
      expect(result.out).not.toContain("Configuration is valid");
    });

    /** A home whose packaged read-only agents get `lookup` from the repository, with no readOnlyTools. */
    async function withLimitedServer(): Promise<string> {
      const home = await initialisedHome();
      await writeFile(path.join(home, "config/repositories/app.yaml"), `items: github
code: github
ci: { mode: disabled }
address: owner/app
folder: /tmp/app
settings:
  mcpServers:
    lookup: { command: lookup, enabledTools: [find_symbol] }
`);
      return home;
    }

    test("AC-5.3: config check warns that the server is withheld from a read-only agent and exits 0", async () => {
      const home = await withLimitedServer();
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      const line = result.out.split("\n").find((text) => text.startsWith("Warning:") && text.includes("withheld"))!;
      for (const word of ["lookup", "readOnlyTools", "withheld"]) expect(line).toContain(word);
      expect(line).toMatch(/agent \w+/);
      expect(result.out).toContain("Configuration is valid");
      const json = JSON.parse((await cli("config", "check", "--home", home, "--json")).out) as { warnings: string[] };
      expect(json.warnings.filter((warning) => warning.includes("withheld")).length).toBeGreaterThan(1);
      expect(json.warnings.find((warning) => warning.includes("withheld"))).toBe(line.replace(/^Warning: /, ""));
    });

    test("AC-6.4: config check fails when an agent sets readOnlyTools", async () => {
      const home = await initialisedHome();
      const config = path.join(home, "config/conveyor.yaml");
      const agents = parse(await readFile(path.join(EXAMPLES, "agents.yaml"), "utf8")) as Record<string, { settings?: Record<string, unknown> }>;
      agents.jamshid!.settings = { ...agents.jamshid!.settings, mcpServers: { serena: { command: "serena", readOnlyTools: ["find_symbol"] } } };
      await writeFile(path.join(home, "config/agents.yaml"), stringify({ jamshid: agents.jamshid }));
      await writeFile(config, (await readFile(config, "utf8")).replace("agents: !include builtin:agents.yaml", "agents: !include agents.yaml"));
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain("agents.yaml");
      expect(result.err).toContain("read-only lists are defined above agent level");
      expect(result.out).not.toContain("Configuration is valid");
    });

    test("AC-8.2: doctor's configuration check reports the same error", async () => {
      const home = await withPartialServer();
      const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false);
      const failed = checks.find((check) => check.name === "configuration" && check.status === "fail");
      expect(failed?.detail).toContain("repositories/app.yaml: settings.mcpServers.helper");
      expect(failed?.detail).toContain("no command");
    });
  });

  describe("a server's command in the sandbox", () => {
    const repositoryFile = (extra: string) => `items: github
code: github
ci: { mode: disabled }
address: owner/app
folder: /tmp/app
${extra}`;

    /** A home with an executable at <root>/<directory>/bin/engine, and the helpers to write servers around it. */
    async function setup(directory = "engine-mcp") {
      const home = await initialisedHome();
      const root = path.dirname(home);
      const binary = path.join(root, directory, "bin/engine");
      await mkdir(path.dirname(binary), { recursive: true });
      await writeFile(binary, "#!/bin/sh\n", { mode: 0o755 });
      const repository = (name: string, extra: string) => writeFile(path.join(home, `config/repositories/${name}.yaml`), repositoryFile(extra));
      const server = (fields: Record<string, unknown> = {}) => JSON.stringify({ enginemcp: { command: binary, readOnlyTools: ["lookup"], ...fields } });
      const check = async () => {
        const result = await cli("config", "check", "--home", home);
        return { ...result, text: `${result.out}\n${result.err}`, lines: `${result.out}\n${result.err}`.split("\n").filter((line) => line.includes("enginemcp") && !line.startsWith("    mcp servers:")) };
      };
      return { home, root, binary, repository, server, check };
    }

    test("AC-5.1: a command the sandbox does not show is a warning naming repository, stage and server", async () => {
      const w = await setup();
      await w.repository("app", `settings: { mcpServers: ${w.server()} }`);
      const result = await w.check();
      expect(result.code).toBe(EXIT.ok);
      expect(result.text).toContain("Configuration is valid");
      const line = result.lines.find((candidate) => candidate.includes("repository app") && candidate.includes("stage refinement"));
      expect(line).toContain(w.binary);
      expect(line).toContain("not readable in the sandbox");
      const json = await cli("config", "check", "--home", w.home, "--json");
      expect((JSON.parse(json.out) as { warnings: string[] }).warnings.some((warning) => warning.includes("repository app") && warning.includes("enginemcp"))).toBe(true);
    });

    test("AC-5.2: only the repository whose agentToolchainPaths lack the command is named", async () => {
      const w = await setup();
      const entrypoint = path.join(w.home, "config/conveyor.yaml");
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("settings:\n  runners: 1", `settings:\n  runners: 1\n  mcpServers: ${w.server()}`));
      await w.repository("app", `agentToolchainPaths: { paths: [${path.join(w.root, "engine-mcp")}] }`);
      await w.repository("lib", "");
      const result = await w.check();
      expect(result.code).toBe(EXIT.ok);
      expect(result.lines.some((line) => line.includes("repository lib"))).toBe(true);
      expect(result.lines.some((line) => line.includes("repository app"))).toBe(false);
    });

    test("AC-5.3: only the stage that resolves the server is named", async () => {
      const w = await setup();
      const entrypoint = path.join(w.home, "config/conveyor.yaml");
      await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace(
        "stages: !include builtin:stages.yaml",
        `stages:\n  - { id: build, concurrency: 1, settings: { mcpServers: ${w.server()} }, actions: [{ id: write, task: agent.run, with: { agent: kaveh } }], exit-gate: [{ task: item.criteriaDefined }] }\n  - { id: verify, concurrency: 1, actions: [{ id: check, task: agent.run, with: { agent: shirin } }], exit-gate: [{ task: item.criteriaDefined }] }`,
      ));
      await w.repository("app", "");
      const result = await w.check();
      expect(result.code).toBe(EXIT.ok);
      expect(result.lines.some((line) => line.includes("repository app") && line.includes("stage build"))).toBe(true);
      expect(result.lines.some((line) => line.includes("stage verify"))).toBe(false);
    });

    test("AC-5.4: readable commands, removed servers and uninstalled bare names are not reported", async () => {
      const cases: Array<[string, (w: Awaited<ReturnType<typeof setup>>) => Promise<void>]> = [
        ["a command under /usr", (w) => w.repository("app", `settings: { mcpServers: { enginemcp: { command: /usr/bin/env } } }`)],
        ["a command in agentToolchainPaths", (w) => w.repository("app", `agentToolchainPaths: { paths: [${path.join(w.root, "engine-mcp")}] }\nsettings: { mcpServers: ${w.server()} }`)],
        ["a server the repository removes", (w) => w.repository("app", `settings: { mcpServers: { enginemcp: false } }`)],
        ["a bare name that is not installed", (w) => w.repository("app", `settings: { mcpServers: { enginemcp: { command: conveyor-no-such-server } } }`)],
      ];
      for (const [label, write] of cases) {
        const w = await setup();
        const entrypoint = path.join(w.home, "config/conveyor.yaml");
        await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("settings:\n  runners: 1", `settings:\n  runners: 1\n  mcpServers: ${w.server()}`));
        await write(w);
        const result = await w.check();
        expect({ label, code: result.code }).toEqual({ label, code: EXIT.ok });
        expect({ label, lines: result.lines.filter((line) => line.includes("not readable")) }).toEqual({ label, lines: [] });
      }
    });

    test("AC-5.5: a sibling directory sharing a name prefix does not make the command readable", async () => {
      const w = await setup("engine-mcp-extra");
      await mkdir(path.join(w.root, "engine-mcp"), { recursive: true });
      await w.repository("app", `settings: { mcpServers: ${w.server({ toolchainPaths: [path.join(w.root, "engine-mcp")] })} }`);
      const result = await w.check();
      expect(result.lines.some((line) => line.includes("repository app") && line.includes("stage refinement") && line.includes("not readable"))).toBe(true);
    });

    test("AC-6.1: a command inside the server's own toolchainPaths is not reported, and is without them", async () => {
      const w = await setup();
      await w.repository("app", `settings: { mcpServers: ${w.server({ toolchainPaths: [path.join(w.root, "engine-mcp")] })} }`);
      const covered = await w.check();
      expect(covered.code).toBe(EXIT.ok);
      expect(covered.text).toContain("Configuration is valid");
      expect(covered.lines).toEqual([]);
      await w.repository("app", `settings: { mcpServers: ${w.server()} }`);
      expect((await w.check()).lines.length).toBeGreaterThan(0);
    });

    test("AC-6.2: nested commands and symlinked toolchain directories count as inside", async () => {
      const w = await setup();
      const nested = path.join(w.root, "engine-mcp/bin/deep/engine");
      await mkdir(path.dirname(nested), { recursive: true });
      await writeFile(nested, "#!/bin/sh\n", { mode: 0o755 });
      await w.repository("app", `settings: { mcpServers: { enginemcp: { command: ${nested}, readOnlyTools: ["lookup"], toolchainPaths: [${path.join(w.root, "engine-mcp")}] } } }`);
      expect((await w.check()).lines).toEqual([]);
      await symlink(path.join(w.root, "engine-mcp"), path.join(w.root, "engine-link"));
      await w.repository("app", `settings: { mcpServers: ${w.server({ toolchainPaths: [path.join(w.root, "engine-link")] })} }`);
      expect((await w.check()).lines).toEqual([]);
    });
  });

  describe("one agent.run per stage", () => {
    async function withTwoAgents(): Promise<string> {
      const home = await initialisedHome();
      const entrypoint = path.join(home, "config/conveyor.yaml");
      const text = await readFile(entrypoint, "utf8");
      await writeFile(entrypoint, text.replace(
        "stages: !include builtin:stages.yaml",
        "stages:\n  - { id: build, concurrency: 1, actions: [{ id: write, task: agent.run, with: { agent: a } }, { id: check, task: agent.run, with: { agent: b } }], exit-gate: [{ task: item.criteriaDefined }] }",
      ));
      return home;
    }

    test("the packaged default stages pass config check", async () => {
      const home = await initialisedHome();
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
    });

    test("config check exits non-zero and prints the violation", async () => {
      const home = await withTwoAgents();
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain('stage "build"');
      expect(result.err).toContain('"write", "check"');
      expect(result.err).toContain("more than one agent.run");
    });

    test("doctor reports the same violation", async () => {
      const home = await withTwoAgents();
      const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false);
      const failed = checks.find((check) => check.name === "configuration" && check.status === "fail");
      expect(failed?.detail).toContain('stage "build"');
      expect(failed?.detail).toContain("more than one agent.run");
    });
  });

  describe("pipelines deprecation", () => {
    async function withRepository(): Promise<string> {
      const home = await initialisedHome();
      await writeFile(path.join(home, "config/repositories/app.yaml"), `items: github
code: github
ci: { mode: disabled }
address: owner/app
folder: /tmp/app
pipeline: delivery
`);
      // The deprecated form: the packaged stages wrapped in a pipeline named delivery.
      const entrypoint = path.join(home, "config/conveyor.yaml");
      const text = await readFile(entrypoint, "utf8");
      expect(text).toContain("stages: !include builtin:stages.yaml");
      await writeFile(entrypoint, text.replace("stages: !include builtin:stages.yaml", "pipelines:\n  delivery:\n    stages: !include builtin:stages.yaml"));
      return home;
    }

    test("config check warns, names the files and the migration command, and still exits 0", async () => {
      const home = await withRepository();
      const result = await cli("config", "check", "--home", home);
      expect(result.code).toBe(EXIT.ok);
      expect(result.out).toContain("Configuration is valid");
      expect(result.out).toContain("conveyor config migrate --stages");
      expect(result.out).toContain(path.join(home, "config/conveyor.yaml"));
      // A repository file that sets pipeline: is named as using the deprecated form.
      expect(result.out).toContain(path.join(home, "config/repositories/app.yaml"));
    });

    test("doctor reports the same warning naming the file", async () => {
      const home = await withRepository();
      const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false);
      const warning = checks.find((check) => check.name === "configuration" && check.status === "warn");
      expect(warning?.detail).toContain("conveyor config migrate --stages");
      expect(warning?.detail).toContain(path.join(home, "config/repositories/app.yaml"));
    });

    test("serve writes the warning to the service log and still starts", async () => {
      const home = await withRepository();
      await configureFreeDashboardPort(home);
      const serving = cli("serve", "--home", home);
      try {
        // "started" is logged in the same tick that installs the signal handlers, so once it is
        // in the log the SIGTERM below reaches the shutdown handler.
        const logFile = path.join(home, "logs/conveyor.log");
        let text = "";
        for (let attempt = 0; attempt < 300 && !text.includes("started"); attempt += 1) {
          text = await readFile(logFile, "utf8").catch(() => "");
          if (!text.includes("started")) await Bun.sleep(100);
        }
        expect(text).toContain("conveyor config migrate --stages");
        expect(text).toContain("conveyor.yaml");
        expect(text).toContain("started");
      } finally {
        process.emit("SIGTERM");
        expect((await serving).code).toBe(EXIT.ok);
        log.configure({ sinks: [new ConsoleSink()] });
      }
    }, 40_000);
  });

  test("secret-source parse errors do not expose values through config check or serve", async () => {
    const marker = "known-secret-marker";
    const home = await initialisedHome();
    const config = path.join(home, "config/conveyor.yaml");
    await writeFile(config, (await readFile(config, "utf8")).replace("web:\n", "web:\n  sessionSecret: !secret session\n"));
    await writeFile(path.join(home, "config/secrets.yaml"), `{}\nsession: "${marker}"\n`);

    for (const command of [["config", "check"], ["serve"]] as const) {
      const result = await cli(...command, "--home", home);
      expect(result.code).toBe(EXIT.config);
      expect(result.err).toContain("cannot parse secrets.yaml: invalid YAML at line 2, column 1");
      expect(result.err).not.toContain(marker);
      expect(result.err).not.toContain("Unexpected");
    }

    const startupLog = await readFile(path.join(home, "logs/conveyor.log"), "utf8").catch(() => "");
    expect(startupLog).not.toContain(marker);
  });

  test("builtin lists and prints the packaged defaults", async () => {
    const list = await cli("config", "builtin");
    expect(list.out.split("\n")).toContain("builtin:agents.yaml");
    const agents = await cli("config", "builtin", "builtin:agents.yaml");
    expect(agents.out).toBe((await readFile(path.join(EXAMPLES, "agents.yaml"), "utf8")).trimEnd());
    expect((await cli("config", "builtin", "nope.yaml")).code).toBe(EXIT.usage);
  });
});

describe("conveyor config migrate", () => {
  async function migrate(from: string): Promise<{ code: number; out: string; target: string; home: string }> {
    const root = await temporary();
    const target = path.join(root, "migrated");
    const result = await cli("config", "migrate", "--from", from, "--to", target, "--home", path.join(root, "home"));
    return { ...result, target, home: path.join(root, "home") };
  }

  test("reproduces the production-shaped legacy directory with identical plans and configuration", async () => {
    const result = await migrate(LEGACY);
    expect(result.out).toContain("Compiled plans identical: yes");
    expect(result.out).toContain("Effective configuration identical: yes");
    expect(result.code).toBe(0);
    const entrypoint = await readFile(path.join(result.target, "conveyor.yaml"), "utf8");
    expect(entrypoint).toContain("providers: !include providers.yaml");
    expect(entrypoint).toContain("repositories: !include_dir_named repositories/");
    // The v0.1 default port is written out, so the dashboard does not move.
    expect(entrypoint).toContain("listen: 127.0.0.1:4300");
    expect(await readFile(path.join(result.target, ".gitignore"), "utf8")).toBe("secrets.yaml\n");
    const compare = await cli("config", "compare", LEGACY, path.join(result.target, "conveyor.yaml"), "--home", result.home);
    expect(compare.code).toBe(0);
  });

  test("copies instruction files into the new configuration", async () => {
    const { directory, base } = await referenceConfigDirectory();
    directories.push(base);
    const result = await migrate(directory);
    expect(result.code).toBe(0);
    expect(result.out).toContain("Copied instructions:");
    expect(await readFile(path.join(result.target, "instructions/kaveh.md"), "utf8")).toBe(await readFile(path.join(EXAMPLES, "instructions/kaveh.md"), "utf8"));
    const agents = parse(await readFile(path.join(result.target, "agents.yaml"), "utf8")) as Record<string, { instructions: string }>;
    expect(agents.kaveh!.instructions).toBe("./instructions/kaveh.md");
  });

  test("inlines a pinned import from a Git checkout", async () => {
    const root = await temporary();
    const reference = path.join(root, "reference");
    await mkdir(path.join(reference, "config/instructions"), { recursive: true });
    const { directory } = await referenceConfigDirectory();
    directories.push(path.dirname(directory));
    for (const file of ["providers.yaml", "harnesses.yaml", "agents.yaml", "stages.yaml"]) {
      await writeFile(path.join(reference, "config", file), await readFile(path.join(directory, file), "utf8"));
    }
    for (const file of ["darya.md", "kaveh.md", "omid.md", "reviewer.md"]) {
      await writeFile(path.join(reference, "config/instructions", file), await readFile(path.join(directory, "instructions", file), "utf8"));
    }
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", reference, ...args], { stdout: "ignore", stderr: "ignore" });
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "reference");
    const local = path.join(root, "local");
    await mkdir(local);
    const localDocument = parse(await readFile(path.join(directory, "local.yaml"), "utf8")) as Record<string, unknown>;
    await writeFile(path.join(local, "local.yaml"), stringify({ import: { repository: reference, ref: "main", path: "config" }, ...localDocument }));

    const result = await migrate(local);
    expect(result.out).toContain("Compiled plans identical: yes");
    expect(result.out).toContain("Effective configuration identical: yes");
    expect(result.out).toContain("The pinned import (main = ");
    expect(result.code).toBe(0);
  });

  test("keeps !secret references: no secret value is written into the migrated files, which stay identical", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(path.join(source, "repositories"), { recursive: true });
    const labels = '{ enrollment: conveyor, stageTemplate: "conveyor:{stage}", states: { done: conveyor:done }, metadata: { closable: conveyor:closable, orderTemplate: "conveyor:order:{number}" } }';
    await writeFile(path.join(source, "secrets.yaml"), `hook: hook-secret-value-1\nsession: "${"s".repeat(40)}"\nunused: never-referenced\n`);
    await writeFile(path.join(source, "conveyor.yaml"), [
      "web:", "  sessionSecret: !secret session",
      "providers:", "  items:", `    github: { type: github, webhookSecret: !secret hook, labels: ${labels} }`, "",
    ].join("\n"));
    const result = await migrate(path.join(source, "conveyor.yaml"));
    expect(result.out).toContain("Effective configuration identical: yes");
    expect(result.out).toContain("2 secret value(s) stay in secrets.yaml");
    expect(result.code).toBe(0);
    for (const file of ["conveyor.yaml", "providers.yaml", ".gitignore"]) {
      const text = await readFile(path.join(result.target, file), "utf8");
      expect(text).not.toContain("hook-secret-value-1");
      expect(text).not.toContain("s".repeat(40));
    }
    expect(await readFile(path.join(result.target, "providers.yaml"), "utf8")).toContain("webhookSecret: !secret hook");
    expect(await readFile(path.join(result.target, "conveyor.yaml"), "utf8")).toContain("sessionSecret: !secret session");
    const secrets = parse(await readFile(path.join(result.target, "secrets.yaml"), "utf8")) as Record<string, string>;
    expect(secrets).toEqual({ hook: "hook-secret-value-1", session: "s".repeat(40) });
    expect(await mode(path.join(result.target, "secrets.yaml"))).toBe(0o600);
  });

  test("restores each !secret by where it was: equal plain values stay plain, keys sharing a value keep their own", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(source, { recursive: true });
    // hook's value equals the enrollment label, written in plain text; session and backup share one value.
    await writeFile(path.join(source, "secrets.yaml"), `hook: conveyor\nsession: "${"s".repeat(40)}"\nbackup: "${"s".repeat(40)}"\n`);
    await writeFile(path.join(source, "conveyor.yaml"), [
      "web:", "  sessionSecret: !secret backup",
      "providers:", "  items:",
      '    github: { type: github, webhookSecret: !secret hook, labels: { enrollment: conveyor, stageTemplate: "conveyor:{stage}", states: { done: conveyor:done }, metadata: { closable: conveyor:closable, orderTemplate: "conveyor:order:{number}" } } }',
      "",
    ].join("\n"));
    const result = await migrate(path.join(source, "conveyor.yaml"));
    expect(result.out).toContain("Effective configuration identical: yes");
    const providers = await readFile(path.join(result.target, "providers.yaml"), "utf8");
    expect(providers).toContain("webhookSecret: !secret hook");
    const entrypoint = await readFile(path.join(result.target, "conveyor.yaml"), "utf8");
    // The shared labels block is written at the top level; its value stays plain.
    expect(entrypoint).toContain("enrollment: conveyor");
    expect(entrypoint).not.toContain("!secret hook");
    expect(entrypoint).toContain("sessionSecret: !secret backup");
    expect(parse(await readFile(path.join(result.target, "secrets.yaml"), "utf8"))).toEqual({ backup: "s".repeat(40), hook: "conveyor" });
  });

  test("keeps a numeric secret a number, so the migrated configuration still validates", async () => {
    const root = await temporary();
    const source = path.join(root, "source");
    await mkdir(source, { recursive: true });
    await writeFile(path.join(source, "secrets.yaml"), "runner_count: 3\n");
    await writeFile(path.join(source, "conveyor.yaml"), "settings:\n  runners: !secret runner_count\nproviders: !include builtin:providers.yaml\n");
    const result = await migrate(path.join(source, "conveyor.yaml"));
    expect(result.out).toContain("Effective configuration identical: yes");
    expect(result.code).toBe(0);
    expect(parse(await readFile(path.join(result.target, "secrets.yaml"), "utf8"))).toEqual({ runner_count: 3 });
  });

  test("refuses a non-empty target", async () => {
    const root = await temporary();
    await writeFile(path.join(root, "keep"), "");
    const result = await cli("config", "migrate", "--from", LEGACY, "--to", root, "--home", path.join(root, "home"));
    expect(result.code).toBe(EXIT.config);
    expect(result.err).toContain("must not exist or must be an empty directory");
  });
});

describe("conveyor admin reset-password", () => {
  test("changes the password and signs out existing sessions; an unknown user fails", async () => {
    const home = await initialisedHome();
    const file = path.join(path.dirname(home), "new-password");
    await writeFile(file, "a much newer password\n");
    const result = await cli("admin", "reset-password", "admin", "--home", home, "--password-file", file);
    expect(result.code).toBe(0);
    const store = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
    const account = store.dashboardAccountByUsername("admin")!;
    store.close();
    expect(verifyPassword("a much newer password", account.passwordHash)).toBe(true);
    expect(account.sessionVersion).toBe(2);
    expect((await cli("admin", "reset-password", "nobody", "--home", home, "--password-file", file)).code).toBe(EXIT.failure);
  });
});

describe("conveyor admin delete-account", () => {
  test("deletes a regular account while refusing superusers and unknown accounts", async () => {
    const home = await initialisedHome();
    const store = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
    const reader = store.createDashboardUser("reader", "hash");
    store.close();

    const result = await cli("admin", "delete-account", "reader", "--home", home);
    expect(result.code).toBe(EXIT.ok);
    const updated = await ConveyorStore.open(path.join(home, "state/conveyor.sqlite"));
    expect(updated.dashboardAccountById(reader.id)).toBeNull();
    updated.close();
    expect((await cli("admin", "delete-account", "admin", "--home", home)).err).toContain("superuser accounts cannot be deleted");
    expect((await cli("admin", "delete-account", "nobody", "--home", home)).err).toContain("no dashboard account is named nobody");
  });
});

describe("conveyor serve", () => {
  test("keeps TCP and Unix agent control transports open through service shutdown", async () => {
    const calls: string[] = [];
    await stopAgentTransportsAfterService(
      { close: async () => { calls.push("service"); } },
      { stop: async (force) => { calls.push(`web:${force}`); } },
      { stop: async () => { calls.push("mcp"); } },
    );
    expect(calls).toEqual(["service", "web:false", "mcp"]);
  });

  test("starts even when the release bookkeeping cannot be read, and logs why", async () => {
    const home = await initialisedHome();
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as net.AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    const config = path.join(home, "config/conveyor.yaml");
    await writeFile(config, (await readFile(config, "utf8")).replace("127.0.0.1:7788", `127.0.0.1:${port}`));
    await writeFile(path.join(home, "state/releases.json"), "{ not json");
    const serving = cli("serve", "--home", home);
    try {
      let live = false;
      for (let attempt = 0; attempt < 100 && !live; attempt += 1) {
        live = await fetch(`http://127.0.0.1:${port}/health/live`).then((response) => response.ok, () => false);
        if (!live) await Bun.sleep(100);
      }
      expect(live).toBe(true);
      expect(await readFile(path.join(home, "logs/conveyor.log"), "utf8")).toContain("Could not record the outcome of the last release switch");
    } finally {
      process.emit("SIGTERM");
      expect((await serving).code).toBe(EXIT.ok);
      log.configure({ sinks: [new ConsoleSink()] });
    }
  });

  test("uses the supervised restart status after the real stop path finishes cleanup", async () => {
    const home = await initialisedHome();
    await configureFreeDashboardPort(home);
    const invocation = process.env.INVOCATION_ID;
    process.env.INVOCATION_ID = "test-supervised-restart";
    const serving = cli("serve", "--home", home);
    try {
      await waitForControlSocket(home, serving);
      expect((await fetch("http://x/v1/restart", { unix: path.join(home, "run/control.sock"), method: "POST", body: "{}" })).status).toBe(200);
      expect((await serving).code).toBe(RESTART_EXIT_CODE);
    } finally {
      if (invocation === undefined) delete process.env.INVOCATION_ID;
      else process.env.INVOCATION_ID = invocation;
      log.configure({ sinks: [new ConsoleSink()] });
    }
  });

  test("forces a stalled supervised stop before 30 seconds without changing the switched release", async () => {
    const home = await initialisedHome();
    await configureFreeDashboardPort(home);
    const prefix = path.join(home, "releases");
    await mkdir(path.join(prefix, "versions/next"), { recursive: true });
    await symlink("versions/next", path.join(prefix, "current"));
    const switched = { pending: null, history: [{ id: "switch", kind: "upgrade", from: "previous", to: "next", fromSchema: 1, toSchema: null, backup: null, status: "switched", reason: null, requestedAt: "now", finishedAt: null }] };
    const invocation = process.env.INVOCATION_ID;
    const originalClose = ConveyorService.prototype.close;
    let running: ConveyorService | null = null;
    let stall = false;
    const close = spyOn(ConveyorService.prototype, "close").mockImplementation(function (this: ConveyorService) {
      running = this;
      return stall ? new Promise<void>(() => {}) : originalClose.call(this);
    });
    const exit = spyOn(process, "exit").mockImplementation(() => undefined as never);
    const nativeSetTimeout = globalThis.setTimeout as unknown as (callback: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]) => ReturnType<typeof setTimeout>;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, milliseconds?: number, ...args: unknown[]) => {
      if (milliseconds === SUPERVISED_RESTART_SHUTDOWN_TIMEOUT_MS) {
        queueMicrotask(() => callback(...args));
        return 0 as never;
      }
      return nativeSetTimeout(callback, milliseconds, ...args);
    }) as typeof setTimeout);
    process.env.INVOCATION_ID = "test-supervised-restart";
    const serving = cli("serve", "--home", home);
    try {
      await waitForControlSocket(home, serving);
      await writeFile(path.join(home, "state/releases.json"), `${JSON.stringify(switched)}\n`);
      stall = true;
      expect((await fetch("http://x/v1/restart", { unix: path.join(home, "run/control.sock"), method: "POST", body: "{}" })).status).toBe(200);
      await waitFor(() => exit.mock.calls.length === 1, "supervised shutdown did not force an exit");
      expect(timers.mock.calls.some(([, milliseconds]) => milliseconds === SUPERVISED_RESTART_SHUTDOWN_TIMEOUT_MS)).toBe(true);
      expect(SUPERVISED_RESTART_SHUTDOWN_TIMEOUT_MS).toBeLessThan(30_000);
      expect(exit).toHaveBeenCalledWith(EXIT.failure);
      expect(await readFile(path.join(home, "state/releases.json"), "utf8")).toBe(`${JSON.stringify(switched)}\n`);
      expect(await readlink(path.join(prefix, "current"))).toBe("versions/next");
      expect((await serving).code).toBe(EXIT.failure);
    } finally {
      stall = false;
      if (running) await originalClose.call(running);
      close.mockRestore();
      exit.mockRestore();
      timers.mockRestore();
      if (invocation === undefined) delete process.env.INVOCATION_ID;
      else process.env.INVOCATION_ID = invocation;
      log.configure({ sinks: [new ConsoleSink()] });
    }
  });

  test("forces a supervised restart exit when cleanup fails", async () => {
    const home = await initialisedHome();
    await configureFreeDashboardPort(home);
    const invocation = process.env.INVOCATION_ID;
    const originalClose = ConveyorService.prototype.close;
    let running: ConveyorService | null = null;
    const close = spyOn(ConveyorService.prototype, "close").mockImplementation(function (this: ConveyorService) {
      running = this;
      return Promise.reject(new Error("close failed"));
    });
    const exit = spyOn(process, "exit").mockImplementation(() => undefined as never);
    process.env.INVOCATION_ID = "test-supervised-restart";
    const serving = cli("serve", "--home", home);
    try {
      await waitForControlSocket(home, serving);
      expect((await fetch("http://x/v1/restart", { unix: path.join(home, "run/control.sock"), method: "POST", body: "{}" })).status).toBe(200);
      await waitFor(() => exit.mock.calls.length === 1, "failed cleanup did not force an exit");
      expect(exit).toHaveBeenCalledWith(EXIT.failure);
      expect((await serving).code).toBe(EXIT.failure);
    } finally {
      if (running) await originalClose.call(running).catch(() => {});
      close.mockRestore();
      exit.mockRestore();
      if (invocation === undefined) delete process.env.INVOCATION_ID;
      else process.env.INVOCATION_ID = invocation;
      log.configure({ sinks: [new ConsoleSink()] });
    }
  });

  test("refuses to start without a dashboard account and points at init", async () => {
    const root = await temporary();
    const home = path.join(root, "home");
    await mkdir(path.join(home, "config/repositories"), { recursive: true });
    await writeFile(path.join(home, "config/conveyor.yaml"), "providers: !include builtin:providers.yaml\nharnesses: !include builtin:harnesses.yaml\nweb: { listen: 127.0.0.1:0 }\n");
    const result = await cli("serve", "--home", home);
    expect(result.code).toBe(EXIT.failure);
    expect(result.err).toBe(`no dashboard account exists: run conveyor init --home ${home}`);
  });
});

describe("commands that open the database directly", () => {
  test("never migrate an existing database: doctor reads it read-only, admin refuses an older schema", async () => {
    const home = await initialisedHome();
    const database = path.join(home, "state/conveyor.sqlite");
    // Make it look like a database an older release left behind.
    const raw = new Database(database);
    raw.query("DELETE FROM schema_migrations WHERE version = ?").run(LATEST_SCHEMA_VERSION);
    raw.close();
    const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false);
    expect(checks.find((check) => check.name === "dashboard")).toMatchObject({ status: "ok", detail: "1 account(s)" });
    expect(databaseSchemaVersion(database)).toBe(LATEST_SCHEMA_VERSION - 1);

    const file = path.join(path.dirname(home), "new-password");
    await writeFile(file, "a much newer password\n");
    const reset = await cli("admin", "reset-password", "admin", "--home", home, "--password-file", file);
    expect(reset.code).toBe(EXIT.failure);
    expect(reset.err).toContain("this command does not migrate it");
    expect(databaseSchemaVersion(database)).toBe(LATEST_SCHEMA_VERSION - 1);
  });
});

describe("conveyor doctor", () => {
  const find = (checks: Awaited<ReturnType<typeof doctorChecks>>, name: string) => checks.find((check) => check.name === name);
  const runtime = (bwrapAvailable: boolean) => ({
    execute: async (argv: string[]) => ({ code: 0, output: argv.join(" ") }),
    findTool: (command: string) => command === "gh" || (command === "bwrap" && !bwrapAvailable) ? null : `/usr/bin/${command}`,
  });

  async function useClaudeOnlyAgents(home: string): Promise<void> {
    const config = path.join(home, "config/conveyor.yaml");
    const agents = parse(await readFile(path.join(EXAMPLES, "agents.yaml"), "utf8")) as Record<string, unknown>;
    await writeFile(path.join(home, "config/agents.yaml"), stringify({ jamshid: agents.jamshid }));
    await writeFile(config, (await readFile(config, "utf8")).replace("agents: !include builtin:agents.yaml", "agents: !include agents.yaml"));
  }

  test("a missing home fails with the init fix", async () => {
    const root = await temporary();
    const result = await cli("doctor", "--home", path.join(root, "absent"), "--json");
    expect(result.code).toBe(EXIT.failure);
    const report = JSON.parse(result.out) as { ok: boolean; checks: Array<{ name: string; status: string; fix?: string }> };
    expect(report.ok).toBe(false);
    expect(report.checks.find((check) => check.name === "home")).toMatchObject({ status: "fail", fix: `conveyor init --home ${path.join(root, "absent")}` });
  });

  test("keeps the general bubblewrap check outside configured Codex isolation", async () => {
    const claudeHome = await initialisedHome();
    await useClaudeOnlyAgents(claudeHome);
    const claudeChecks = await doctorChecks(claudeHome, path.join(claudeHome, "config/conveyor.yaml"), async () => false, undefined, undefined, runtime(true));

    expect(find(claudeChecks, "sandbox")).toEqual({ name: "sandbox", status: "ok", detail: "bwrap can create network and PID namespaces" });
    expect(claudeChecks.some((check) => check.name.startsWith("Codex "))).toBe(false);

    const codexHome = await initialisedHome();
    const codexChecks = await doctorChecks(codexHome, path.join(codexHome, "config/conveyor.yaml"), async () => false, undefined, undefined, runtime(false));

    expect(find(codexChecks, "sandbox")).toEqual({
      name: "sandbox",
      status: "fail",
      detail: "bwrap is not on PATH",
      fix: "install bubblewrap (for example: sudo apt install bubblewrap)",
    });
  });

  test("fails with an install fix when bash cannot be found", async () => {
    const home = await initialisedHome();
    const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false, undefined, undefined, {
      ...runtime(true),
      findTool: (command) => command === "gh" || command === "bash" ? null : `/usr/bin/${command}`,
    });

    expect(find(checks, "bash")).toEqual({
      name: "bash",
      status: "fail",
      detail: "bash is not on PATH",
      fix: expect.stringContaining("install bash"),
    });
  });

  test("names a Codex command that cannot be resolved for confined launch and says how to fix it", async () => {
    const home = await initialisedHome();
    const root = await temporary();
    const dangling = path.join(root, "codex");
    await symlink(path.join(root, "removed-release", "codex"), dangling);
    const checks = await doctorChecks(home, path.join(home, "config/conveyor.yaml"), async () => false, undefined, undefined, {
      ...runtime(true),
      findTool: (command) => command === "codex" ? dangling : command === "gh" ? null : "/usr/bin/true",
    });

    const failure = checks.find((check) => check.name.startsWith("harness") && check.status === "fail");
    expect(failure?.detail).toContain("codex");
    expect(failure?.detail).toContain(dangling);
    expect(failure?.fix).toContain("reinstall codex");
  });

  test("reports artifact and temporary filesystem pressure in its text-ready checks and JSON report", async () => {
    const home = await initialisedHome();
    const artifacts = path.join(home, "artifacts");
    const report = await doctorReport(home, path.join(home, "config/conveyor.yaml"), async () => false, undefined, async (location) => {
      if (location === artifacts) return { blocks: 100, bsize: 1, bavail: 14 };
      return { blocks: 100, bsize: 1, bavail: 15 };
    });

    expect(report.filesystems).toEqual([
      { name: "artifacts", location: artifacts, status: "warn", usedBytes: 86, totalBytes: 100, usedPercent: 86 },
      { name: "temporary", location: tmpdir(), status: "ok", usedBytes: 85, totalBytes: 100, usedPercent: 85 },
    ]);
    expect(report.checks.find((check) => check.name === "artifacts filesystem")).toMatchObject({
      status: "warn", detail: `${artifacts}: 86% full`,
    });
  });

  test("reports a repository that is not a checkout and a listen port taken by another process", async () => {
    const home = await initialisedHome();
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    const port = (blocker.address() as net.AddressInfo).port;
    try {
      const config = path.join(home, "config/conveyor.yaml");
      await writeFile(config, (await readFile(config, "utf8")).replace("127.0.0.1:7788", `127.0.0.1:${port}`));
      await writeFile(path.join(home, "config/repositories/app.yaml"), [
        "items: github", "code: github", "ci: { mode: disabled }", "address: o/app", `folder: ${path.join(home, "missing")}`,
        "agentEgress: { allowLoopbackMcp: true, httpsHosts: [registry.npmjs.org] }", "",
      ].join("\n"));
      const checks = await doctorChecks(home, config, async () => false);
      expect(find(checks, "configuration")?.status).toBe("ok");
      expect(find(checks, "dashboard")?.status).toBe("ok");
      expect(find(checks, "repository app")).toMatchObject({ status: "fail", detail: `${path.join(home, "missing")} is not a Git checkout` });
      expect(find(checks, "listen")).toMatchObject({ status: "fail", detail: `127.0.0.1:${port} is in use by another process` });
      const running = await doctorChecks(home, config, async () => true);
      expect(find(running, "listen")?.status).toBe("ok");
    } finally {
      blocker.close();
    }
  });
});

describe("conveyor status filesystem capacity", () => {
  test("reports a reachable service that is reconciling startup", async () => {
    const home = await initialisedHome();
    const socket = path.join(home, "run/control.sock");
    const control = await serveControlSocket(socket, async () => Response.json({
      version: { version: "1.0.0", commit: "development" },
      pid: process.pid,
      home,
      config: path.join(home, "config/conveyor.yaml"),
      logs: path.join(home, "logs"),
      database: path.join(home, "state/conveyor.sqlite"),
      artifacts: path.join(home, "artifacts"),
      temporary: path.join(home, "tmp"),
      dashboardUrl: "https://conveyor.example.com/",
      startedAt: "2026-01-01T00:00:00.000Z",
      supervised: false,
      configHash: "startup-test",
      ready: false,
      startup: { state: "starting", repository: "app", phase: "reconciling" },
      draining: null,
      runners: { limit: 1, busy: 0 },
      active: [], steering: 0, stopped: [], openQuestions: 0,
    }));
    try {
      const result = await cli("status", "--home", home);

      expect(result.code).toBe(EXIT.ok);
      expect(result.out).toContain("starting: reconciling app");
    } finally {
      await control.stop();
    }
  });

  test("uses the shared capacity report with stubbed artifact and temporary measurements", async () => {
    const report = await statusFilesystems({ artifacts: "/srv/conveyor/artifacts" }, async (location) => {
      if (location === "/srv/conveyor/artifacts") return { blocks: 100, bsize: 1, bavail: 14 };
      throw new Error("temporary filesystem unavailable");
    });

    expect(report).toEqual([
      { name: "artifacts", location: "/srv/conveyor/artifacts", status: "warn", usedBytes: 86, totalBytes: 100, usedPercent: 86 },
      { name: "temporary", location: tmpdir(), status: "unavailable", diagnostic: "temporary filesystem unavailable" },
    ]);
  });

  test("uses the running service's artifact and temporary locations when supplied", async () => {
    const locations: string[] = [];
    const report = await statusFilesystems({ artifacts: "/running/artifacts", temporary: "/running/tmp" }, async (location) => {
      locations.push(location);
      return { blocks: 100, bsize: 1, bavail: location === "/running/artifacts" ? 14 : 15 };
    });

    expect(locations).toEqual(["/running/artifacts", "/running/tmp"]);
    expect(report).toEqual([
      { name: "artifacts", location: "/running/artifacts", status: "warn", usedBytes: 86, totalBytes: 100, usedPercent: 86 },
      { name: "temporary", location: "/running/tmp", status: "ok", usedBytes: 85, totalBytes: 100, usedPercent: 85 },
    ]);
  });

  test("keeps local filesystem output when the service is unreachable", async () => {
    const home = await initialisedHome();
    const result = await cli("status", "--home", home, "--json");
    const report = JSON.parse(result.out) as { running: boolean; filesystems: Array<{ name: string; location: string; status: string }> };

    expect(result.code).toBe(EXIT.unavailable);
    expect(report.running).toBe(false);
    expect(report.filesystems).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "artifacts", location: path.join(home, "artifacts") }),
      expect.objectContaining({ name: "temporary", location: tmpdir() }),
    ]));
  });
});

/** A small real executable as the interpreter: the setup check reads the whole file, which is slow for the runtime binary. */
const INTERPRETER = Bun.which("sh") ?? process.execPath;
const describeSetup = Bun.which("bwrap") ? describe : describe.skip;
const testSetup = Bun.which("bwrap") ? test : test.skip;

/** A `script.run` step whose script `./<id>.ts` sits beside the configuration; `extra` adds `with` fields, `interpreter` replaces the installed one. */
const ACTION = (id: string, sandbox?: boolean, extra = "", interpreter = INTERPRETER) =>
  `{ id: ${id}, task: script.run, with: { script: ./${id}.ts, interpreter: [${interpreter}], recovery: replay-safe${sandbox === undefined ? "" : `, sandbox: ${sandbox}`}${extra} } }`;
const STAGES = (stages: string[]) => `stages:\n${stages.map((stage) => `  - ${stage}`).join("\n")}`;
const STAGE = (id: string, actions: string[]) =>
  `{ id: ${id}, concurrency: 1, actions: [${actions.join(", ")}], exit-gate: [{ task: item.criteriaDefined }] }`;

/** A home whose stages are `stages` and whose repositories carry `extra` YAML (and optionally a `folder`); the scripts the steps name exist and the interpreter is installed. */
async function nativeHome(stages: string[], repositories: Record<string, string | { folder?: string; extra?: string }>, scripts: string[] = ["deployScript", "verifyScript", "only", "quiet"]): Promise<string> {
  const root = await initialisedHome();
  const entrypoint = path.join(root, "config/conveyor.yaml");
  await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace("stages: !include builtin:stages.yaml", STAGES(stages)));
  for (const id of scripts) await writeFile(path.join(root, `config/${id}.ts`), "");
  for (const [id, entry] of Object.entries(repositories)) {
    const { folder = `/tmp/${id}`, extra = "" } = typeof entry === "string" ? { extra: entry } : entry;
    await writeFile(path.join(root, `config/repositories/${id}.yaml`), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/${id}\nfolder: ${folder}\n${extra}`);
  }
  return root;
}

describe("config check native script steps", () => {
  const override = (stage: string, body: string) => `overrides: { stages: { ${stage}: ${body} } }\n`;

  function section(out: string, repository: string): string {
    return out.split(/\n(?=Repository )/).find((part) => part.startsWith(`Repository ${repository}\n`)) ?? "";
  }

  const home = nativeHome;

  const DEPLOY = STAGE("deploy", [ACTION("deployScript")]);
  const VERIFY = STAGE("verify", [ACTION("verifyScript", false)]);

  async function report(root: string): Promise<{ text: string; json: { scriptSteps: unknown[]; [key: string]: unknown } }> {
    const text = await cli("config", "check", "--home", root);
    expect(text.code).toBe(EXIT.ok);
    const json = await cli("config", "check", "--json", "--home", root);
    return { text: text.out, json: JSON.parse(json.out) };
  }

  testSetup("AC-3.1 AC-4.1: default (sandboxed) steps are not listed; a repository with only default steps prints nothing and has an empty json list", async () => {
    const root = await home([DEPLOY, STAGE("verify", [ACTION("verifyScript")])], { app: "", web: "" });
    const { text, json } = await report(root);
    expect(text).not.toMatch(/host execution/);
    expect(text).not.toMatch(/implicit/);
    expect(json).toMatchObject({ valid: true, scriptSteps: [] });
    expect(JSON.stringify(json.scriptSteps)).not.toContain("implicit");
  });

  testSetup("AC-3.2 AC-4.2: only explicit sandbox: false steps are listed per repository, in stage order, in text and json", async () => {
    const root = await home([DEPLOY, VERIFY], { app: "", web: override("verify", "{ skip: true }") });
    const { text, json } = await report(root);
    expect(section(text, "app")).toContain("  Stage verify, step verifyScript: explicit host execution");
    expect(section(text, "app")).not.toContain("deployScript");
    expect(section(text, "web")).not.toContain("host execution");
    expect(json).toMatchObject({ valid: true });
    expect(Object.keys(json)).toEqual(expect.arrayContaining(["hash", "mode", "warnings", "plans"]));
    expect(json.scriptSteps).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", hostExecution: "explicit" }]);
    expect(section(text, "web")).not.toContain("verifyScript");
  });

  testSetup("AC-8.3: text is deterministic and lists the same steps as json", async () => {
    const root = await home([DEPLOY, VERIFY], { app: "", web: override("verify", "{ skip: true }") });
    const first = await report(root);
    expect((await report(root)).text).toBe(first.text);
    const fromText = [...first.text.matchAll(/^Repository (\S+)$|^ {2}Stage (\S+), step (\S+): (\w+) host execution$/gm)].reduce<{ repository: string; entries: string[] }>(
      (state, match) => (match[1] ? { ...state, repository: match[1] } : { ...state, entries: [...state.entries, `${state.repository}/${match[2]}/${match[3]}/${match[4]}`] }),
      { repository: "", entries: [] },
    ).entries;
    const fromJson = (first.json.scriptSteps as Array<{ repository: string; stage: string; step: string; hostExecution: string }>).map((s) => `${s.repository}/${s.stage}/${s.step}/${s.hostExecution}`);
    expect(fromText.sort()).toEqual(fromJson.sort());
  });

  testSetup("AC-3.2: the effective plan decides, per repository", async () => {
    const flip = override("deploy", `{ actions: { deployScript: { with: { script: ./deployScript.ts, interpreter: [${INTERPRETER}], recovery: replay-safe, sandbox: false } } } }`);
    // An override's relative script resolves against the repository's own file, so the step names it by absolute path.
    const drop = override("verify", `{ actions: { verifyScript: { with: { script: ${path.join(await temporary(), "verifyScript.ts")}, interpreter: [${INTERPRETER}], recovery: replay-safe } } } }`);
    await writeFile(drop.match(/script: (\S+),/)![1]!, "");
    const root = await home([DEPLOY, VERIFY], { app: flip, web: drop });
    const { text } = await report(root);
    expect(section(text, "app")).toContain("Stage deploy, step deployScript: explicit host execution");
    expect(section(text, "web")).not.toContain("host execution");
    expect(section(text, "app")).toContain("Stage verify, step verifyScript: explicit host execution");
  });

  testSetup("AC-7.1: a repository that skips a stage loses its steps; one without a skip keeps both", async () => {
    const root = await home([DEPLOY, VERIFY], { app: override("deploy", "{ skip: true }"), web: "" });
    const { text, json } = await report(root);
    expect(section(text, "app")).toContain("Stage verify, step verifyScript: explicit host execution");
    expect(section(text, "app")).not.toContain("deployScript");
    expect(section(text, "app")).not.toContain("Stage deploy");
    expect(section(text, "app")).toContain("skipped stages: deploy");
    expect(section(text, "web")).not.toContain("deployScript");
    expect(section(text, "web")).toContain("Stage verify, step verifyScript: explicit host execution");
    expect(json.scriptSteps).toEqual([
      { repository: "app", stage: "verify", step: "verifyScript", hostExecution: "explicit" },
      { repository: "web", stage: "verify", step: "verifyScript", hostExecution: "explicit" },
    ]);
  });

  test("AC-8.2: json omits a skipped script stage and shows a step overridden to explicit", async () => {
    const stages = [DEPLOY, STAGE("verify", [ACTION("verifyScript")])];
    const flip = `overrides: { stages: { deploy: { skip: true }, verify: { actions: { verifyScript: { with: { script: ./verifyScript.ts, interpreter: [${INTERPRETER}], recovery: replay-safe, sandbox: false } } } } } }\n`;
    const { json } = await report(await home(stages, { app: flip }));
    expect(json.scriptSteps).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", hostExecution: "explicit" }]);
  });

  test("AC-7.2: a skipped explicit step leaves no host execution text", async () => {
    const root = await home([VERIFY], { app: override("verify", "{ skip: true }") });
    const { text, json } = await report(root);
    expect(section(text, "app")).not.toContain("host execution");
    expect(section(text, "app")).toContain("skipped stages: verify");
    expect(json.scriptSteps).toEqual([]);
  });

  test("AC-6.2: legacy script stages and check scripts produce no line and no scriptSteps", async () => {
    const home = await temporary();
    const out = await cli("config", "check", "--config", LEGACY, "--home", home);
    expect(out.code).toBe(EXIT.ok);
    expect(out.out).not.toContain("host execution");
    const json = await cli("config", "check", "--json", "--config", LEGACY, "--home", home);
    expect(JSON.parse(json.out).scriptSteps).toEqual([]);
  });

  testSetup("AC-6.2 AC-8.2: other tasks produce no line, and the packaged defaults have no script steps", async () => {
    const other = `{ id: build, concurrency: 1, actions: [{ id: write, task: item.criteriaDefined }, ${ACTION("only", false)}, ${ACTION("quiet")}], exit-gate: [{ id: ok, task: script.succeeded, with: { run: only } }] }`;
    const root = await home([other], { app: "" });
    const { text, json } = await report(root);
    expect(text.match(/host execution/g)).toHaveLength(1);
    expect(text).toContain("Stage build, step only: explicit host execution");
    expect(text).not.toContain("step quiet");
    expect(json.scriptSteps).toEqual([{ repository: "app", stage: "build", step: "only", hostExecution: "explicit" }]);
    const defaults = await initialisedHome();
    const packaged = await cli("config", "check", "--json", "--home", defaults);
    expect(JSON.parse(packaged.out)).toMatchObject({ valid: true, scriptSteps: [] });
    expect((await cli("config", "check", "--home", defaults)).out).not.toContain("host execution");
  });
});

describe("config check for steps placed on a worker", () => {
  const WORKERS = "workers: { url: wss://workers.example.com/worker, machines: { pi: { repositories: [app], labels: [fast] } } }\n";
  async function report(step: string, options: { workers?: string; interpreter?: string } = {}) {
    const root = await nativeHome([STAGE("verify", [`{ id: check, task: script.run, with: { script: check.sh, interpreter: [${options.interpreter ?? "sh"}], recovery: replay-safe${step} } }`])], { app: { folder: await temporary() } });
    await writeFile(path.join(root, "config/check.sh"), "");
    const file = path.join(root, "config/conveyor.yaml");
    await writeFile(file, `${options.workers ?? WORKERS}${await readFile(file, "utf8")}`);
    const json = await cli("config", "check", "--json", "--home", root);
    return { code: json.code, errors: (JSON.parse(json.out) as { sandboxSetupErrors: { step: string; reason: string }[] }).sandboxSetupErrors };
  }
  const image = "image: { reference: example.com/app:1 }";

  test("an eligible step passes without a containerRuntime on this machine", async () => {
    expect(await report(`, settings: { placement: remote, ${image} }`)).toEqual({ code: EXIT.ok, errors: [] });
  });

  test("what only the image has is not looked for on this machine", async () => {
    expect(await report(`, settings: { placement: remote, ${image}, environment: { PATH: /only/in/the/image } }`, { interpreter: "no-such-interpreter-892" })).toEqual({ code: EXIT.ok, errors: [] });
  });

  test("each step that cannot run there is an error that names the step and the reason", async () => {
    for (const [step, options, reason] of [
      [", settings: { placement: remote }", {}, "it has no settings.image"],
      [`, sandbox: false, settings: { placement: remote, ${image} }`, {}, "sandbox: false runs it directly on this host"],
      [`, settings: { placement: remote, ${image}, toolchainPaths: [/opt/tool] }`, {}, "settings.toolchainPaths names paths of this host (/opt/tool)"],
      [`, settings: { placement: remote, ${image}, writableRoots: [/opt/data] }`, {}, "settings.writableRoots names paths of this host (/opt/data)"],
      [`, settings: { placement: remote, ${image} }`, { workers: "" }, "no worker can connect"],
      [`, settings: { placement: remote, ${image} }`, { workers: "workers: { url: wss://workers.example.com/worker, machines: { pi: { labels: [fast] } } }\n" }, "it would wait for ever: no worker under workers.machines accepts the repository app"],
      [`, settings: { placement: { where: remote, labels: [fast, big] }, ${image} }`, {}, "accepts the repository app and has the labels fast, big"],
    ] as const) {
      const { code, errors } = await report(step, options);
      expect(code).toBe(EXIT.config);
      expect(errors).toEqual([expect.objectContaining({ step: "check", reason: expect.stringContaining(reason) })]);
    }
  });

  test("an agent step that no worker can run is an error with the agent and the reason", async () => {
    const agentStep = async (settings: string, agents = "[kaveh]", machine = "{ repositories: [app], labels: [fast] }") => {
      const stage = `{ id: implementation, concurrency: 1, settings: { ${settings} }, actions: [{ id: implement, task: agent.run, with: { agents: ${agents} } }], exit-gate: [{ id: ok, task: change.mergeable }] }`;
      const root = await nativeHome([stage], { app: { folder: await temporary() } });
      const file = path.join(root, "config/conveyor.yaml");
      await writeFile(file, `workers: { url: wss://workers.example.com/worker, machines: { pi: ${machine} } }\n${await readFile(file, "utf8")}`);
      const json = await cli("config", "check", "--json", "--home", root);
      return { code: json.code, errors: (JSON.parse(json.out) as { sandboxSetupErrors: unknown[] }).sandboxSetupErrors };
    };
    const remote = `placement: remote, ${image}`;
    expect(await agentStep(remote)).toEqual({ code: EXIT.ok, errors: [] });
    // Where it may also run here, nothing is wrong.
    expect(await agentStep("placement: prefer-remote")).toEqual({ code: EXIT.ok, errors: [] });
    const error = (reason: string) => ({ code: EXIT.config, errors: [{ repository: "app", stage: "implementation", step: "implement", reason }] });
    expect(await agentStep("placement: remote")).toEqual(error("the agent kaveh cannot run on a worker: it has no settings.image, and a worker runs everything in containers"));
    expect(await agentStep(`${remote}, toolchainPaths: [/opt/sdk]`)).toEqual(error("the agent kaveh cannot run on a worker: settings.toolchainPaths names paths of this host (/opt/sdk)"));
    expect(await agentStep(`${remote}, mcpServers: { docs: { command: docs, toolchainPaths: [/opt/docs] } }`)).toEqual(error("the agent kaveh cannot run on a worker: the toolchainPaths of the MCP server docs name paths of this host (/opt/docs)"));
    expect(await agentStep(remote, "[kaveh]", "{ labels: [fast] }")).toEqual(error("it would wait for ever: no worker under workers.machines accepts the repository app"));
  });
});

describeSetup("config check sandboxed script setup", () => {
  const BAD = "no-such-interpreter-848";
  const MISSING = "cannot confine a command that is not installed";
  const PROTECTED = "would expose the protected service location";
  const bad = (id: string) => ACTION(id, undefined, "", BAD);
  const errorLines = (result: { out: string; err: string }) => `${result.out}\n${result.err}`.split("\n").filter((line) => line.startsWith("Error: repository "));
  const both = async (root: string) => ({ text: await cli("config", "check", "--home", root), json: await cli("config", "check", "--json", "--home", root) });
  const jsonErrors = (result: { out: string }) => (JSON.parse(result.out) as { sandboxSetupErrors: unknown[] }).sandboxSetupErrors;

  /** A script inside the home's logs directory, a protected service location. */
  async function logsScript(root: string): Promise<string> {
    const logs = homeLayout(root).logs;
    await mkdir(logs, { recursive: true });
    const script = path.join(logs, "protected.ts");
    await writeFile(script, "");
    return script;
  }
  const withScript = (id: string, script: string, extra = "") => `{ id: ${id}, task: script.run, with: { script: ${script}, interpreter: [${INTERPRETER}], recovery: replay-safe${extra} } }`;
  const replaceStep = (stage: string, id: string, body: string) => `overrides: { stages: { ${stage}: { actions: { ${id}: { with: ${body} } } } } }\n`;
  async function edit(root: string, file: string, change: (text: string) => string): Promise<void> {
    await writeFile(file, change(await readFile(file, "utf8")));
  }
  const entrypointOf = (root: string) => path.join(root, "config/conveyor.yaml");
  const failing = (repository: string, stage: string, step: string, reason: string) => `Error: repository ${repository}, stage ${stage}, step ${step}: ${reason}`;

  const badVerify = STAGE("verify", [bad("verifyScript")]);

  test("AC-1.1 AC-2.1 AC-4.1: an uninstalled interpreter is one error line with the check's message and exits 3 in text and json", async () => {
    const root = await nativeHome([badVerify], { app: { folder: await temporary() } });
    const { text, json } = await both(root);
    const lines = errorLines(text);
    expect(lines).toHaveLength(1);
    for (const part of ["repository app", "stage verify", "step verifyScript", BAD, MISSING]) expect(lines[0]).toContain(part);
    expect(text.out).not.toContain("Configuration is valid");
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(JSON.parse(json.out).valid).toBe(false);
  });

  test("AC-1.2 AC-3.2: each failing step gets its own line and entry, in plan order, with the reason of its cause", async () => {
    const root = await nativeHome([STAGE("deploy", [withScript("deployScript", "PLACEHOLDER")]), STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary() }, web: { folder: await temporary() } });
    const script = await logsScript(root);
    await edit(root, entrypointOf(root), (text) => text.replace("PLACEHOLDER", script));
    const webFile = path.join(root, "config/repositories/web.yaml");
    const ownDeploy = (extra = "") => replaceStep("deploy", "deployScript", `{ script: ${path.join(root, "config/deployScript.ts")}, interpreter: [${INTERPRETER}], recovery: replay-safe${extra} }`);
    await edit(root, webFile, (text) => text + ownDeploy());
    const good = await both(root);
    expect(errorLines(good.text)).toHaveLength(1);
    expect(errorLines(good.text)[0]).toContain(PROTECTED);
    const logs = homeLayout(root).logs;
    const protectedReason = `script file "${script}" would expose the protected service location ${logs}`;
    expect(errorLines(good.text)).toEqual([failing("app", "deploy", "deployScript", protectedReason)]);
    expect(good.text.out + good.text.err).not.toMatch(/web|verifyScript/);
    // web replaces the deploy script by one that declares a file that does not exist
    await edit(root, webFile, (text) => text.replace(ownDeploy(), ownDeploy(", readableFiles: [./missing.txt]")));
    const { text, json } = await both(root);
    const lines = errorLines(text);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("repository app, stage deploy, step deployScript");
    expect(lines[0]).toContain(PROTECTED);
    expect(lines[1]).toContain("repository web, stage deploy, step deployScript");
    expect(lines[1]).toMatch(/does not exist/);
    expect(lines.join("\n")).not.toContain("verifyScript");
    const report = JSON.parse(json.out);
    expect(report.sandboxSetupErrors).toEqual([
      { repository: "app", stage: "deploy", step: "deployScript", reason: protectedReason },
      { repository: "web", stage: "deploy", step: "deployScript", reason: `script declared file does not exist: ${path.join(root, "config/repositories/missing.txt")}` },
    ]);
    expect(report.sandboxSetupErrors.map((error: object) => Object.keys(error).sort())).toEqual([["reason", "repository", "stage", "step"], ["reason", "repository", "stage", "step"]]);
    expect(lines[0]).toBe(failing("app", "deploy", "deployScript", report.sandboxSetupErrors[0].reason));
  });

  test("AC-3.1: json keeps its keys and scriptSteps lists host steps only", async () => {
    const root = await nativeHome([badVerify, STAGE("deploy", [ACTION("deployScript", false)])], { app: { folder: await temporary() } });
    const report = JSON.parse((await cli("config", "check", "--json", "--home", root)).out);
    expect(report.valid).toBe(false);
    expect(Object.keys(report)).toEqual(expect.arrayContaining(["hash", "mode", "warnings", "plans", "scriptSteps", "sandboxSetupErrors"]));
    expect(report.sandboxSetupErrors).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", reason: expect.stringContaining(BAD) }]);
    expect(Object.keys(report.sandboxSetupErrors[0]).sort()).toEqual(["reason", "repository", "stage", "step"]);
    expect(report.scriptSteps).toEqual([{ repository: "app", stage: "deploy", step: "deployScript", hostExecution: "explicit" }]);
  });

  test("AC-5.1: a sandbox: false step in a protected location is not reported; the same sandboxed step is, beside the host-step line", async () => {
    const root = await nativeHome([STAGE("verify", [withScript("verifyScript", "PLACEHOLDER", ", sandbox: false")])], { app: { folder: await temporary() } });
    const script = await logsScript(root);
    await edit(root, entrypointOf(root), (text) => text.replace("PLACEHOLDER", script));
    const alone = await both(root);
    expect(alone.text.code).toBe(EXIT.ok);
    expect(alone.json.code).toBe(EXIT.ok);
    expect(errorLines(alone.text)).toEqual([]);
    expect(JSON.parse(alone.json.out)).toMatchObject({ valid: true, sandboxSetupErrors: [], scriptSteps: [{ repository: "app", stage: "verify", step: "verifyScript", hostExecution: "explicit" }] });
    await writeFile(path.join(root, "config/repositories/web.yaml"), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/web\nfolder: ${await temporary()}\n${replaceStep("verify", "verifyScript", `{ script: ${script}, interpreter: [${INTERPRETER}], recovery: replay-safe }`)}`);
    const control = await both(root);
    expect(control.text.code).toBe(EXIT.config);
    expect(control.json.code).toBe(EXIT.config);
    const lines = errorLines(control.text);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("repository web, stage verify, step verifyScript");
    expect(lines[0]).toContain(PROTECTED);
    expect(lines[0]).toBe(failing("web", "verify", "verifyScript", (jsonErrors(control.json)[0] as { reason: string }).reason));
    expect(jsonErrors(control.json)).toEqual([{ repository: "web", stage: "verify", step: "verifyScript", reason: expect.stringContaining(PROTECTED) }]);
    // The host-step line of app stays in the existing format beside the error.
    expect(control.text.out).toContain("Repository app\n  Stage verify, step verifyScript: explicit host execution");
    expect(`${control.text.out}\n${control.text.err}`).not.toContain("owner/app");
  });

  test("AC-6.1: a step in a stage the repository skips is not checked", async () => {
    const deploy = STAGE("deploy", [bad("deployScript")]);
    const skip = "overrides: { stages: { deploy: { skip: true } } }\n";
    const root = await nativeHome([deploy, STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary(), extra: skip }, web: { folder: await temporary() } });
    const { text, json } = await both(root);
    const lines = errorLines(text);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("repository web, stage deploy, step deployScript");
    expect(lines[0]).toContain(BAD);
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(jsonErrors(json)).toEqual([{ repository: "web", stage: "deploy", step: "deployScript", reason: expect.stringContaining(BAD) }]);
    const only = await both(await nativeHome([deploy, STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary(), extra: skip } }));
    expect(only.text.code).toBe(EXIT.ok);
    expect(only.json.code).toBe(EXIT.ok);
    expect(errorLines(only.text)).toEqual([]);
    expect(jsonErrors(only.json)).toEqual([]);
  });

  test("AC-7.1: a config-relative readable file inside the repository folder passes; a missing one is the only error", async () => {
    const folder = await temporary();
    await writeFile(path.join(folder, "notes.txt"), "notes");
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript")])], { app: { folder } });
    // Relative entries resolve against the document that declares the step: this one lands on <folder>/notes.txt.
    const relative = (file: string) => path.relative(path.join(root, "config"), path.join(folder, file));
    const readable = (file: string) => `, readableFiles: [${relative(file)}]`;
    await edit(root, entrypointOf(root), (text) => text.replace(ACTION("verifyScript"), ACTION("verifyScript", undefined, readable("notes.txt"))));
    const ok = await both(root);
    expect(ok.text.code).toBe(EXIT.ok);
    expect(ok.json.code).toBe(EXIT.ok);
    expect(errorLines(ok.text)).toEqual([]);
    expect(jsonErrors(ok.json)).toEqual([]);
    await edit(root, entrypointOf(root), (text) => text.replace(STAGES([STAGE("verify", [ACTION("verifyScript", undefined, readable("notes.txt"))])]), STAGES([STAGE("verify", [ACTION("verifyScript", undefined, readable("notes.txt")), ACTION("deployScript", undefined, readable("missing.txt"))])])));
    const control = await both(root);
    expect(control.text.code).toBe(EXIT.config);
    expect(control.json.code).toBe(EXIT.config);
    const lines = errorLines(control.text);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("repository app, stage verify, step deployScript");
    expect(lines[0]).toMatch(/does not exist/);
    expect(jsonErrors(control.json)).toEqual([{ repository: "app", stage: "verify", step: "deployScript", reason: expect.stringMatching(/does not exist/) }]);
  });

  test("AC-8.1: valid steps report no error and exit 0 in both modes", async () => {
    const root = await nativeHome([STAGE("deploy", [ACTION("deployScript")]), STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary() }, web: { folder: await temporary() } });
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.ok);
    expect(text.out).toContain("Configuration is valid");
    expect(errorLines(text)).toEqual([]);
    expect(json.code).toBe(EXIT.ok);
    expect(JSON.parse(json.out)).toMatchObject({ valid: true, sandboxSetupErrors: [], scriptSteps: [] });
  });

  test("AC-8.2: a repository folder that does not exist yet, legacy stages and the packaged defaults are not errors", async () => {
    const absent = path.join(await temporary(), "absent");
    const defaultsRoot = await initialisedHome();
    await writeFile(path.join(defaultsRoot, "config/repositories/app.yaml"), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: ${await temporary()}\n`);
    const legacyHome = await temporary();
    const legacyArguments = ["--config", LEGACY, "--home", legacyHome];
    const results = [
      await both(await nativeHome([STAGE("verify", [ACTION("verifyScript")])], { app: { folder: absent } })),
      { text: await cli("config", "check", ...legacyArguments), json: await cli("config", "check", "--json", ...legacyArguments) },
      await both(defaultsRoot),
    ];
    for (const { text, json } of results) {
      expect(text.code).toBe(EXIT.ok);
      expect(json.code).toBe(EXIT.ok);
      expect(errorLines(text)).toEqual([]);
      expect(jsonErrors(json)).toEqual([]);
    }
    // The enrolled repository really uses the packaged stages: they hold the two placeholder script steps.
    expect(JSON.parse(results[2]!.json.out).plans.flatMap((plan: { stages: Array<{ id: string; actions: Array<{ task: string }> }> }) => plan.stages.flatMap((stage) => stage.actions.map((action) => action.task)))).toContain("script.run");
  });

  test("the packaged placeholders stay exempt when the database moves; a custom script under the builtin directory is checked", async () => {
    const root = await initialisedHome();
    await writeFile(path.join(root, "config/repositories/app.yaml"), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: ${await temporary()}\n`);
    const database = path.join(await temporary(), "elsewhere/db.sqlite");
    await edit(root, entrypointOf(root), (text) => text.replace("settings:\n", `settings:\n  database: ${database}\n`));
    const moved = await both(root);
    expect(moved.text.code).toBe(EXIT.ok);
    expect(moved.json.code).toBe(EXIT.ok);
    expect(jsonErrors(moved.json)).toEqual([]);
    const custom = await nativeHome([STAGE("verify", [])], { app: { folder: await temporary() } });
    const missing = path.join(homeLayout(custom).database, "../builtin/custom.ts");
    await edit(custom, entrypointOf(custom), (text) => text.replace(STAGES([STAGE("verify", [])]), STAGES([STAGE("verify", [withScript("verifyScript", missing)])])));
    const result = await both(custom);
    expect(result.text.code).toBe(EXIT.config);
    expect(result.json.code).toBe(EXIT.config);
    expect(errorLines(result.text)).toHaveLength(1);
    expect(errorLines(result.text)[0]).toContain("repository app, stage verify, step verifyScript");
  });

  test("a home-relative writable root is checked as launch parses it", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, ", settings: { writableRoots: [~/.config] }")])], { app: { folder: await temporary() } });
    // `~/.config` is a credentials directory of the service user.
    const serviceHome = await temporary();
    await mkdir(path.join(serviceHome, ".config"), { recursive: true });
    // A subprocess whose service user's home is the temporary directory: nothing outside the fixture is written.
    const run = async (...extra: string[]) => {
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "../../src/cli.ts"), "config", "check", ...extra, "--home", root], { env: { ...process.env, HOME: serviceHome }, stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, out: out.trimEnd(), err: err.trimEnd() };
    };
    const text = await run();
    const json = await run("--json");
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(errorLines(text)).toHaveLength(1);
    // The root was expanded against the service user's home before the check judged it.
    expect(errorLines(text)[0]).toContain(path.join(serviceHome, ".config"));
    expect(jsonErrors(json)).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", reason: expect.stringContaining(path.join(serviceHome, ".config")) }]);
  });

  test("a local action at a packaged placeholder path is checked; the packaged actions are not", async () => {
    const root = await initialisedHome();
    await writeFile(path.join(root, "config/repositories/app.yaml"), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: ${await temporary()}\n`);
    const packaged = (await cli("config", "check", "--json", "--home", root)).out;
    const placeholder = (JSON.parse(packaged).plans[0].stages as Array<{ id: string; actions: Array<{ id: string; with: { script: string } }> }>)
      .find((stage) => stage.id === "verify")!.actions.find((action) => action.id === "verifyScript")!.with.script;
    // The exact path of the packaged placeholder, as a locally defined action of another id in the same home.
    await edit(root, entrypointOf(root), (text) => text.replace("stages: !include builtin:stages.yaml", STAGES([STAGE("verify", [withScript("custom", placeholder)])])));
    const result = await both(root);
    expect(result.text.code).toBe(EXIT.config);
    expect(result.json.code).toBe(EXIT.config);
    expect(errorLines(result.text)).toHaveLength(1);
    expect(errorLines(result.text)[0]).toContain("repository app, stage verify, step custom");
  });

  test("a configured secret in the setup diagnosis is redacted in text and json while the diagnosis stays", async () => {
    const marker = "secret-search-path-848";
    const root = await nativeHome([badVerify], { app: { folder: await temporary() } });
    await writeFile(path.join(root, "config/secrets.yaml"), `search_path: "/opt/${marker}"\n`);
    await edit(root, entrypointOf(root), (text) => text.replace("settings:\n", "settings:\n  environment:\n    PATH: !secret search_path\n"));
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(`${text.out}\n${text.err}`).not.toContain(marker);
    expect(json.out).not.toContain(marker);
    expect(errorLines(text)[0]).toContain(MISSING);
    expect(errorLines(text)[0]).toContain("<redacted>");
    expect(jsonErrors(json)).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", reason: expect.stringContaining(MISSING) }]);
  });

  test("a secret the loader expands from ~/ is redacted in its expanded form in text and json", async () => {
    const marker = "secret-home-path-848";
    const root = await nativeHome([badVerify], { app: { folder: await temporary() } });
    await writeFile(path.join(root, "config/secrets.yaml"), `search_path: "~/${marker}"\n`);
    await edit(root, entrypointOf(root), (text) => text.replace("settings:\n", "settings:\n  environment:\n    PATH: !secret search_path\n"));
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    expect(`${text.out}\n${text.err}`).not.toContain(marker);
    expect(json.out).not.toContain(marker);
    expect(errorLines(text)[0]).toContain(MISSING);
    expect(jsonErrors(json)).toEqual([{ repository: "app", stage: "verify", step: "verifyScript", reason: expect.stringContaining(MISSING) }]);
  });

  test("a reason with line breaks stays on one text line and unchanged in json", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, "", '"no\\nsuch"')])], { app: { folder: await temporary() } });
    const { text, json } = await both(root);
    expect(errorLines(text)).toHaveLength(1);
    expect(errorLines(text)[0]).toContain("no\\nsuch");
    expect(`${text.out}\n${text.err}`.split("\n").filter((line) => line.includes("such"))).toHaveLength(1);
    expect((jsonErrors(json)[0] as { reason: string }).reason).toContain("no\nsuch");
  });
});

describe("config check rejects a string sandbox", () => {
  test("AC-2.1: check names the step and the setting and exits with the configuration code", async () => {
    const root = await initialisedHome();
    const entrypoint = path.join(root, "config/conveyor.yaml");
    await writeFile(entrypoint, (await readFile(entrypoint, "utf8")).replace(
      "stages: !include builtin:stages.yaml",
      'stages:\n  - { id: deploy, concurrency: 1, actions: [{ id: deployScript, task: script.run, with: { script: ./d.ts, recovery: replay-safe, sandbox: "false" } }], exit-gate: [{ task: item.criteriaDefined }] }',
    ));
    await writeFile(path.join(root, "config/repositories/app.yaml"), "items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: /tmp/app\n");
    const result = await cli("config", "check", "--home", root);
    expect(result.code).toBe(EXIT.config);
    expect(result.err).toMatch(/invalid with for script\.run[\s\S]*sandbox/);
  });
});

describeSetup("conveyor doctor sandboxed script setup", () => {
  const BAD = "no-such-interpreter-849";
  const runtime = {
    execute: async (argv: string[]) => ({ code: 0, output: argv.join(" ") }),
    findTool: (command: string) => command === "gh" ? null : `/usr/bin/${command}`,
  };
  const checksOf = (root: string) => doctorChecks(root, path.join(root, "config/conveyor.yaml"), async () => false, undefined, undefined, runtime);
  const setupChecks = (checks: Awaited<ReturnType<typeof doctorChecks>>) => checks.filter((check) => check.name.startsWith("script setup"));
  const failures = (checks: Awaited<ReturnType<typeof doctorChecks>>) => setupChecks(checks).filter((check) => check.status === "fail");
  const withScript = (id: string, script: string, extra = "") => `{ id: ${id}, task: script.run, with: { script: ${script}, interpreter: [${INTERPRETER}], recovery: replay-safe${extra} } }`;
  const badVerify = STAGE("verify", [ACTION("verifyScript", undefined, "", BAD)]);
  async function logsScript(root: string): Promise<string> {
    const logs = homeLayout(root).logs;
    await mkdir(logs, { recursive: true });
    const script = path.join(logs, "protected.ts");
    await writeFile(script, "");
    return script;
  }
  async function edit(file: string, change: (text: string) => string): Promise<void> {
    await writeFile(file, change(await readFile(file, "utf8")));
  }

  test("AC-1.1 AC-2.1 AC-3.3: an uninstalled interpreter is one failing check with the setup message and the three remedies", async () => {
    const root = await nativeHome([badVerify], { app: { folder: await temporary() } });
    const failing = failures(await checksOf(root));
    expect(failing).toHaveLength(1);
    for (const part of ["app", "verify", "verifyScript"]) expect(failing[0]!.name).toContain(part);
    expect(failing[0]!.detail).toContain(BAD);
    expect(failing[0]!.detail).toContain("cannot confine a command that is not installed");
    expect(failing[0]!.fix).toMatch(/move the file into the configuration folder/i);
    expect(failing[0]!.fix).toMatch(/grant a different path/i);
    expect(failing[0]!.fix).toContain("`sandbox: false`");
    const report = await doctorReport(root, path.join(root, "config/conveyor.yaml"), async () => false, undefined, undefined, runtime);
    expect(report.checks.filter((check) => check.status === "fail" && check.name.startsWith("script setup"))).toHaveLength(1);
  });

  test("AC-1.2 AC-1.3 AC-2.2: each failing step has its own check; the detail equals config check's reason", async () => {
    const root = await nativeHome([STAGE("deploy", [withScript("deployScript", "PLACEHOLDER")]), STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary() }, web: { folder: await temporary() } });
    const script = await logsScript(root);
    await edit(path.join(root, "config/conveyor.yaml"), (text) => text.replace("PLACEHOLDER", script));
    await edit(path.join(root, "config/repositories/web.yaml"), (text) => `${text}overrides: { stages: { deploy: { actions: { deployScript: { with: { script: ${path.join(root, "config/deployScript.ts")}, interpreter: [${INTERPRETER}], recovery: replay-safe, readableFiles: [./missing.txt] } } } } } }\n`);
    const checks = await checksOf(root);
    const failing = failures(checks);
    const reasons = (JSON.parse((await cli("config", "check", "--json", "--home", root)).out) as { sandboxSetupErrors: Array<{ reason: string }> }).sandboxSetupErrors.map((error) => error.reason);
    expect(failing).toHaveLength(2);
    expect(failing.map((check) => check.detail)).toEqual(reasons);
    expect(failing[0]!.name).toContain("app/deploy/deployScript");
    expect(failing[0]!.detail).toContain("would expose the protected service location");
    expect(failing[1]!.name).toContain("web/deploy/deployScript");
    expect(failing[1]!.detail).toContain("script declared file does not exist");
    expect(failing[1]!.fix).toBe(failing[0]!.fix);
    expect(failing[0]!.fix).toContain("sandbox: false");
    expect(setupChecks(checks).some((check) => check.status === "ok")).toBe(false);
  });

  test("AC-1.4 AC-3.2: host steps, skipped stages and packaged defaults add no script setup check", async () => {
    const host = await nativeHome([STAGE("verify", [withScript("verifyScript", "PLACEHOLDER", ", sandbox: false")])], { app: { folder: await temporary() } });
    await edit(path.join(host, "config/conveyor.yaml"), (text) => text.replace("PLACEHOLDER", "/nonexistent/x.ts"));
    expect(setupChecks(await checksOf(host))).toEqual([]);
    const skipped = await nativeHome([STAGE("deploy", [ACTION("deployScript", undefined, "", BAD)])], { app: { folder: await temporary(), extra: "overrides: { stages: { deploy: { skip: true } } }\n" } });
    expect(setupChecks(await checksOf(skipped))).toEqual([]);
    const defaults = await initialisedHome();
    expect(failures(await checksOf(defaults))).toEqual([]);
    await writeFile(path.join(defaults, "config/repositories/app.yaml"), `items: github\ncode: github\nci: { mode: disabled }\naddress: owner/app\nfolder: ${await temporary()}\n`);
    expect(setupChecks(await checksOf(defaults))).toEqual([]);
  });

  test("AC-1.5: a configured secret stays redacted in the detail, which equals config check's reason", async () => {
    const secret = "secret-interpreter-849";
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, "", "!secret badcmd")])], { app: { folder: await temporary() } });
    await writeFile(path.join(root, "config/secrets.yaml"), `badcmd: ${secret}\n`);
    const failing = failures(await checksOf(root));
    const reasons = (JSON.parse((await cli("config", "check", "--json", "--home", root)).out) as { sandboxSetupErrors: Array<{ reason: string }> }).sandboxSetupErrors.map((error) => error.reason);
    expect(failing).toHaveLength(1);
    expect(failing[0]!.detail).not.toContain(secret);
    expect(failing[0]!.detail).toBe(reasons[0]!);
  });

  test("AC-1.5: a repository folder that does not exist does not fail doctor", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript")])], { app: { folder: path.join(await temporary(), "absent") } });
    const checks = await checksOf(root);
    expect(failures(checks)).toEqual([]);
    expect(setupChecks(checks)).toHaveLength(1);
  });

  test("AC-1.6: a configuration that fails to load adds no script setup check", async () => {
    const root = await initialisedHome();
    await writeFile(path.join(root, "config/conveyor.yaml"), "stages: [\n");
    const checks = await checksOf(root);
    expect(checks.find((check) => check.name === "configuration")?.status).toBe("fail");
    expect(setupChecks(checks)).toEqual([]);
  });

  test("AC-3.1 AC-3.3: every step set up gives exactly one ok check, no fix, and no failing report check", async () => {
    const root = await nativeHome([STAGE("deploy", [ACTION("deployScript")]), STAGE("verify", [ACTION("verifyScript")])], { app: { folder: await temporary() }, web: { folder: await temporary() } });
    const checks = await checksOf(root);
    expect(failures(checks)).toEqual([]);
    const ok = setupChecks(checks).filter((check) => check.status === "ok");
    expect(ok).toHaveLength(1);
    expect(ok[0]!.fix).toBeUndefined();
    const report = await doctorReport(root, path.join(root, "config/conveyor.yaml"), async () => false, undefined, undefined, runtime);
    expect(report.checks.filter((check) => check.status === "fail" && check.name.startsWith("script setup"))).toHaveLength(0);
  });

  test("AC-3.2: no ok check when a step fails beside a valid one", async () => {
    const root = await nativeHome([badVerify, STAGE("deploy", [ACTION("deployScript")])], { app: { folder: await temporary() } });
    const checks = await checksOf(root);
    expect(failures(checks)).toHaveLength(1);
    expect(setupChecks(checks).some((check) => check.status === "ok")).toBe(false);
  });
});

describe("config check container image needs a runtime", () => {
  const IMAGE = "image: { reference: example.com/app:1 }";
  const RUNTIME = "containerRuntime: { engine: docker }";
  type Place = "root" | "repository" | "stage" | "step";
  const PLACES: Place[] = ["root", "repository", "stage", "step"];

  /** A home whose image is set at the given levels; `runtime` adds the root containerRuntime. */
  async function imageHome(places: Place[], runtime?: string): Promise<string> {
    const stageSettings = places.includes("stage") ? `, settings: { ${IMAGE} }` : "";
    const stepSettings = places.includes("step") ? `, settings: { ${IMAGE} }` : "";
    const stage = `{ id: verify, concurrency: 1${stageSettings}, actions: [{ id: verifyScript, task: script.run, with: { script: ./verifyScript.ts, interpreter: [${INTERPRETER}], recovery: replay-safe${stepSettings} } }], exit-gate: [{ task: item.criteriaDefined }] }`;
    const root = await nativeHome([stage], { app: { folder: await temporary(), extra: places.includes("repository") ? `settings: { ${IMAGE} }\n` : "" } });
    const entry = path.join(root, "config/conveyor.yaml");
    const lines = [places.includes("root") ? IMAGE : "", runtime ?? ""].filter(Boolean);
    if (lines.length > 0) await writeFile(entry, (await readFile(entry, "utf8")).replace("settings:\n", `settings:\n${lines.map((line) => `  ${line}\n`).join("")}`));
    return root;
  }
  const both = async (root: string) => ({ text: await cli("config", "check", "--home", root), json: await cli("config", "check", "--json", "--home", root) });

  test("AC-8.1 AC-8.3: an image at any level without a root containerRuntime exits 3 naming both settings", async () => {
    for (const places of [...PLACES.map((place) => [place]), PLACES]) {
      const { text, json } = await both(await imageHome(places));
      expect(text.code).toBe(EXIT.config);
      expect(json.code).toBe(EXIT.config);
      expect(text.err).toContain("settings.image");
      expect(text.err).toContain("settings.containerRuntime");
      expect(text.out).not.toContain("Configuration is valid");
      expect(text.err).not.toContain("    at ");
      expect(JSON.parse(json.out).valid).toBe(false);
    }
  }, 120_000);

  test("AC-8.2 AC-8.3: with the root containerRuntime an image at any level passes; with neither it passes too", async () => {
    for (const places of [...PLACES.map((place) => [place]), PLACES]) {
      const { text, json } = await both(await imageHome(places, RUNTIME));
      expect(text.code).toBe(EXIT.ok);
      expect(text.out).toContain("Configuration is valid");
      expect(json.code).toBe(EXIT.ok);
      expect(JSON.parse(json.out)).toMatchObject({ valid: true, sandboxSetupErrors: [] });
    }
    const podman = await both(await imageHome(["step"], "containerRuntime: { engine: podman, ociRuntime: runsc }"));
    expect(podman.text.code).toBe(EXIT.ok);
    const neither = await both(await imageHome([]));
    expect(neither.text.code).toBe(EXIT.ok);
    expect(JSON.parse(neither.json.out).valid).toBe(true);
  }, 120_000);

  test("AC-7.1: an engine that is neither docker nor podman exits 3 without a valid report", async () => {
    const root = await imageHome([], "containerRuntime: { engine: lxc }");
    const result = await cli("config", "check", "--home", root);
    expect(result.code).toBe(EXIT.config);
    expect(result.err).toContain("settings.containerRuntime.engine");
    expect(result.out).not.toContain("Configuration is valid");
  }, 120_000);
});

describe("doctor container runtime and images", () => {
  const REF = "example.com/app:1";
  const HOST = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
  const OTHER = HOST === "linux/amd64" ? "linux/arm64" : "linux/amd64";
  const originalPath = process.env.PATH;
  afterEach(() => {
    process.env.PATH = originalPath;
  });

  type Level = "root" | "repository" | "stage" | "step";
  /** `usable` is a setup a run accepts: Docker on an identity-mapped daemon, Podman rootless. */
  type Setup = "usable" | "rootless" | "userns" | "rootful" | "decoy" | "broken";

  /** A home with the given image YAML per level (`{ reference: ... }`) and the root containerRuntime (or none). */
  async function home(images: Partial<Record<Level, string>>, engine?: string, repositoryExtra = ""): Promise<string> {
    const at = (level: Level) => (images[level] ? `, settings: { image: ${images[level]} }` : "");
    const stage = `{ id: verify, concurrency: 1${at("stage")}, actions: [{ id: verifyScript, task: script.run, with: { script: ./verifyScript.ts, interpreter: [${INTERPRETER}], recovery: replay-safe${at("step")} } }], exit-gate: [{ task: item.criteriaDefined }] }`;
    const root = await nativeHome([stage], { app: { folder: await temporary(), extra: `${images.repository ? `settings: { image: ${images.repository} }\n` : ""}${repositoryExtra}` } });
    const lines = [images.root ? `image: ${images.root}` : "", engine ? `containerRuntime: { engine: ${engine} }` : ""].filter(Boolean);
    const entry = path.join(root, "config/conveyor.yaml");
    if (lines.length > 0) await writeFile(entry, (await readFile(entry, "utf8")).replace("settings:\n", `settings:\n${lines.map((line) => `  ${line}\n`).join("")}`));
    return root;
  }

  /** Fake engines on a PATH that holds only them and sh/grep/head; `state` lines are "reference platform". */
  async function fakes(options: { engines?: Record<string, Setup>; present?: string[]; failPullFor?: string } = {}) {
    const dir = await temporary();
    const bin = path.join(dir, "bin");
    await mkdir(bin);
    await writeFile(path.join(dir, "state"), (options.present ?? []).map((line) => `${line}\n`).join(""));
    for (const [engine, mode] of Object.entries(options.engines ?? {})) {
      const info = engine === "docker"
        ? mode === "rootless" || mode === "userns" ? `["name=seccomp,profile=builtin","name=${mode}"]` : mode === "decoy" ? '["name=seccomp,profile=/etc/docker/name=rootless.json"]' : '["name=seccomp,profile=builtin"]'
        : mode === "usable" ? "true" : "false";
      const script = `#!/bin/sh
echo "${engine} $*" >> "${dir}/calls.log"
case "$1" in
  info)
    ${mode === "broken" ? 'echo "Cannot connect to the Docker daemon" >&2; exit 1' : `[ "$2 $3" = "--format ${engine === "docker" ? "{{json .SecurityOptions}}" : "{{.Host.Security.Rootless}}"}" ] && { echo '${info}'; exit 0; }; echo "unsupported info format" >&2; exit 1`} ;;
  image)
    line=$(grep "^$5 " "${dir}/state" | head -n 1)
    [ -z "$line" ] && { echo "no such image" >&2; exit 1; }
    echo "\${line#* }"; exit 0 ;;
  pull)
    { [ "$4" = "${options.failPullFor ?? "-"}" ] || [ "${options.failPullFor ?? "-"}" = "*" ]; } && { echo "no matching manifest for $3" >&2; exit 1; }
    echo "$4 $3" >> "${dir}/state"; exit 0 ;;
esac
exit 2
`;
      await writeFile(path.join(bin, engine), script);
      await chmod(path.join(bin, engine), 0o755);
    }
    for (const tool of ["sh", "grep", "head"]) await symlink(Bun.which(tool, { PATH: originalPath ?? "" })!, path.join(bin, tool));
    process.env.PATH = bin;
    const log = async () => ((await Bun.file(path.join(dir, "calls.log")).exists()) ? (await readFile(path.join(dir, "calls.log"), "utf8")).split("\n").filter(Boolean) : []);
    return { log };
  }

  const container = async (root: string, prefix: string) =>
    (await doctorChecks(root, path.join(root, "config/conveyor.yaml"), async () => false)).filter((check) => check.name.startsWith(prefix));
  const REFERENCE = `{ reference: ${REF} }`;

  test("AC-1.1: an engine a run accepts is an ok runtime check", async () => {
    for (const engine of ["docker", "podman"]) {
      const root = await home({}, engine);
      await fakes({ engines: { [engine]: "usable" } });
      const checks = await container(root, "container");
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ name: "container runtime", status: "ok" });
      expect(checks[0]!.fix).toBeUndefined();
      expect(checks[0]!.detail).toContain(engine);
    }
  }, 120_000);

  test("AC-1.2: only the configured engine is asked", async () => {
    const root = await home({}, "podman");
    const { log } = await fakes({ engines: { podman: "usable", docker: "rootful" } });
    expect((await container(root, "container runtime"))[0]!.status).toBe("ok");
    const calls = await log();
    expect(calls.some((line) => line.startsWith("podman info"))).toBe(true);
    expect(calls.some((line) => line.startsWith("docker"))).toBe(false);
  }, 120_000);

  test("AC-2.1: a missing engine fails with an install fix, even when the other engine is installed", async () => {
    for (const engine of ["docker", "podman"]) {
      const other = engine === "docker" ? "podman" : "docker";
      for (const engines of [{}, { [other]: "usable" as Setup }]) {
        const root = await home({}, engine);
        await fakes({ engines });
        const checks = await container(root, "container runtime");
        expect(checks).toHaveLength(1);
        expect(checks[0]).toMatchObject({ status: "fail" });
        expect(checks[0]!.detail).toContain(engine);
        expect(checks[0]!.detail).toContain("not installed");
        expect(checks[0]!.fix).toContain("install");
        expect(checks[0]!.fix).toContain(engine);
      }
    }
  }, 120_000);

  test("AC-3.1: a rootful Podman fails with a rootless fix that does not say to install", async () => {
    const root = await home({}, "podman");
    await fakes({ engines: { podman: "rootful" } });
    const checks = await container(root, "container runtime");
    expect(checks.map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "fail"]]);
    expect(checks[0]!.detail).toContain("not running rootless");
    expect(checks[0]!.fix).toContain("rootless");
    expect(checks[0]!.fix).not.toContain("install");
  }, 120_000);

  test("a Docker that a run refuses, rootless or with user-namespace remapping, fails with a fix that names what works", async () => {
    for (const mode of ["rootless", "userns"] as const) {
      const root = await home({}, "docker");
      await fakes({ engines: { docker: mode } });
      const checks = await container(root, "container runtime");
      expect(checks.map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "fail"]]);
      expect(checks[0]!.detail).toContain("rootless or with user-namespace remapping");
      expect(checks[0]!.fix).toContain("rootless Podman");
      expect(checks[0]!.fix).not.toContain("install");
    }
  }, 120_000);

  test("a Docker whose option value contains the rootless marker is not taken for a rootless one", async () => {
    const root = await home({}, "docker");
    await fakes({ engines: { docker: "decoy" } });
    expect((await container(root, "container runtime")).map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "ok"]]);
  }, 120_000);

  test("an engine whose info hangs past the deadline with open output pipes fails within it", async () => {
    const root = await home({}, "docker");
    await fakes({});
    const bin = process.env.PATH!;
    await symlink(Bun.which("sleep", { PATH: originalPath ?? "" })!, path.join(bin, "sleep"));
    await writeFile(path.join(bin, "docker"), "#!/bin/sh\nsleep 5 &\nsleep 5\n");
    await chmod(path.join(bin, "docker"), 0o755);
    const started = Date.now();
    const checks = (await doctorChecks(root, path.join(root, "config/conveyor.yaml"), async () => false, undefined, undefined, { containerProbeTimeoutMs: 500 })).filter((check) => check.name.startsWith("container"));
    expect(Date.now() - started).toBeLessThan(4_500);
    expect(checks.map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "fail"]]);
    expect(checks[0]!.detail).toContain("did not answer");
    expect(checks[0]!.fix).toBeTruthy();
  }, 120_000);

  test("AC-3.2: an engine whose info fails is never ok", async () => {
    for (const engine of ["docker", "podman"]) {
      const root = await home({}, engine);
      await fakes({ engines: { [engine]: "broken" } });
      const checks = await container(root, "container runtime");
      expect(checks.map((entry) => [entry.name, entry.status])).toEqual([["container runtime", "fail"]]);
      const [check] = checks;
      expect(check!.fix).toBeTruthy();
      expect(check!.detail).toContain("Cannot connect to the Docker daemon");
    }
  }, 120_000);

  test("AC-4.1: a reference present for the host is an ok image check", async () => {
    for (const engine of ["docker", "podman"]) {
      const root = await home({ root: REFERENCE }, engine);
      const { log } = await fakes({ engines: { [engine]: "usable" }, present: [`${REF} ${HOST}`] });
      const checks = await container(root, "container image");
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ name: `container image ${REF}`, status: "ok" });
      expect(checks[0]!.fix).toBeUndefined();
      const calls = await log();
      expect(calls).toContain(`${engine} image inspect --format {{.Os}}/{{.Architecture}} ${REF}`);
      expect(calls.filter((line) => line.includes(" pull "))).toEqual([]);
    }
  }, 120_000);

  test("AC-4.2: an absent reference is pulled for the host like a run does", async () => {
    for (const engine of ["docker", "podman"]) {
      const root = await home({ root: REFERENCE }, engine);
      const { log } = await fakes({ engines: { [engine]: "usable" } });
      const [check] = await container(root, "container image");
      expect(check).toMatchObject({ name: `container image ${REF}`, status: "ok" });
      expect(await log()).toContain(`${engine} pull --platform ${HOST} ${REF}`);
    }
  }, 120_000);

  test("AC-4.3: each distinct reference gets one check, whichever level sets it", async () => {
    const at = (name: string) => `{ reference: example.com/${name}:1 }`;
    const root = await home({ root: at("root"), repository: at("repo"), stage: at("stage"), step: at("step") }, "docker");
    await fakes({ engines: { docker: "usable" } });
    const checks = await container(root, "container image");
    expect(checks.map((check) => check.name).sort()).toEqual(["root", "repo", "stage", "step"].map((name) => `container image example.com/${name}:1`).sort());
    expect(checks.every((check) => check.status === "ok")).toBe(true);
    const again = await home({ root: REFERENCE, step: REFERENCE }, "docker");
    await fakes({ engines: { docker: "usable" } });
    expect((await container(again, "container image")).map((check) => check.name)).toEqual([`container image ${REF}`]);
  }, 120_000);

  test("AC-5.1: an unresolvable reference fails naming the reference and the host platform", async () => {
    for (const engine of ["docker", "podman"]) {
      const root = await home({ root: "{ reference: example.com/missing:1 }" }, engine);
      await fakes({ engines: { [engine]: "usable" }, failPullFor: "*" });
      const checks = await container(root, "container image");
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ name: "container image example.com/missing:1", status: "fail" });
      expect(checks[0]!.detail).toBe(`${engine} could not pull image example.com/missing:1 for platform ${HOST}: no matching manifest for ${HOST}`);
    }
  }, 120_000);

  test("an image without a root containerRuntime fails naming the reference, the host platform and the missing setting", async () => {
    const root = await home({ root: REFERENCE, step: `{ reference: ${REF}, platform: ${OTHER} }` });
    const { log } = await fakes({ engines: { docker: "usable" } });
    const checks = await container(root, "container image");
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ name: `container image ${REF}`, status: "fail" });
    for (const text of [OTHER, HOST, REF, "settings.containerRuntime"]) expect(checks[0]!.detail).toContain(text);
    expect(checks[0]!.fix).toContain("settings.containerRuntime");
    expect(await log()).toEqual([]);
    const only = await home({ root: REFERENCE });
    const second = await fakes({ engines: { docker: "usable" } });
    expect((await container(only, "container image")).map((check) => [check.name, check.status])).toEqual([[`container image ${REF}`, "fail"]]);
    expect(await second.log()).toEqual([]);
  }, 120_000);

  test("a configured engine missing from PATH fails the image check with the host platform and an install fix", async () => {
    const root = await home({ root: REFERENCE }, "docker");
    await fakes({});
    const [check] = await container(root, "container image");
    expect(check!.status).toBe("fail");
    for (const text of [REF, HOST, "not installed"]) expect(check!.detail).toContain(text);
    expect(check!.fix).toContain("install docker");
  }, 120_000);

  test("AC-5.2: an image present only for another platform fails", async () => {
    const root = await home({ root: REFERENCE }, "docker");
    await fakes({ engines: { docker: "usable" }, present: [`${REF} ${OTHER}`], failPullFor: "*" });
    const [check] = await container(root, "container image");
    expect(check!.status).toBe("fail");
    expect(check!.detail).toContain(REF);
    expect(check!.detail).toContain(HOST);
  }, 120_000);

  test("AC-5.3: one failing reference does not fail the others", async () => {
    const root = await home({ root: "{ reference: example.com/ok:1 }", step: "{ reference: example.com/bad:1 }" }, "docker");
    await fakes({ engines: { docker: "usable" }, present: [`example.com/ok:1 ${HOST}`], failPullFor: "example.com/bad:1" });
    const checks = await container(root, "container image");
    expect(checks.map((check) => [check.name, check.status]).sort()).toEqual([
      ["container image example.com/bad:1", "fail"],
      ["container image example.com/ok:1", "ok"],
    ]);
    const before = await home({ root: "{ reference: example.com/bad:1 }", step: "{ reference: example.com/ok:1 }" }, "docker");
    await fakes({ engines: { docker: "usable" }, present: [`example.com/ok:1 ${HOST}`], failPullFor: "example.com/bad:1" });
    expect((await container(before, "container image")).map((check) => [check.name, check.status])).toEqual([
      ["container image example.com/bad:1", "fail"],
      ["container image example.com/ok:1", "ok"],
    ]);
  }, 120_000);

  test("AC-6.1: an image of another platform fails naming both platforms without contacting the engine", async () => {
    for (const level of ["root", "step"] as const) {
      const root = await home({ [level]: `{ reference: ${REF}, platform: ${OTHER} }` }, "docker");
      const { log } = await fakes({ engines: { docker: "usable" } });
      const [check] = await container(root, "container image");
      expect(check!.status).toBe("fail");
      expect(check!.detail).toContain(`image ${REF} requires platform ${OTHER} but this host is ${HOST}`);
      expect((await log()).filter((line) => line.includes(REF))).toEqual([]);
    }
    const missing = await home({ root: `{ reference: ${REF}, platform: ${OTHER} }` }, "docker");
    await fakes({});
    const [absent] = await container(missing, "container image");
    expect(absent!.status).toBe("fail");
    expect(absent!.detail).toContain(`requires platform ${OTHER} but this host is ${HOST}`);
    expect(absent!.fix).not.toContain("install");
    const same = await home({ root: `{ reference: ${REF}, platform: ${HOST} }` }, "docker");
    await fakes({ engines: { docker: "usable" } });
    expect((await container(same, "container image"))[0]!.status).toBe("ok");
  }, 120_000);

  test("a step repeating a root reference with another platform is still checked", async () => {
    const root = await home({ root: `{ reference: ${REF} }`, step: `{ reference: ${REF}, platform: ${OTHER} }` }, "docker");
    await fakes({ engines: { docker: "usable" }, present: [`${REF} ${HOST}`] });
    const checks = await container(root, "container image");
    expect(checks).toHaveLength(1);
    expect(checks[0]!.status).toBe("fail");
    for (const text of [OTHER, HOST, REF]) expect(checks[0]!.detail).toContain(text);
  }, 120_000);

  test("a failing host pull does not hide the platform mismatch of a repeated reference", async () => {
    const root = await home({ root: `{ reference: ${REF} }`, step: `{ reference: ${REF}, platform: ${OTHER} }` }, "docker");
    await fakes({ engines: { docker: "usable" }, failPullFor: "*" });
    const checks = await container(root, "container image");
    expect(checks).toHaveLength(1);
    expect(checks[0]!.status).toBe("fail");
    for (const text of [OTHER, HOST, REF, "no matching manifest", "requires platform"]) expect(checks[0]!.detail).toContain(text);
  }, 120_000);

  test("a step image replaced by a repository override is still checked", async () => {
    const effective = `with: { script: ./verifyScript.ts, interpreter: [${INTERPRETER}], recovery: replay-safe, settings: { image: { reference: example.com/effective:1 } } }`;
    const root = await home({ step: "{ reference: example.com/hidden:1 }" }, "docker", `overrides: { stages: { verify: { actions: { verifyScript: { ${effective} } } } } }\n`);
    await fakes({ engines: { docker: "usable" } });
    expect((await container(root, "container image")).map((check) => check.name).sort()).toEqual(["container image example.com/effective:1", "container image example.com/hidden:1"]);
  }, 120_000);

  test("an override that belongs to no script action configures no image check", async () => {
    const root = await home({}, undefined, "overrides: { stages: { verify: { actions: { unrelated: { with: { settings: { image: { reference: example.com/unused:1 } } } } } } } }\n");
    await fakes({});
    expect(await container(root, "container")).toEqual([]);
  }, 120_000);

  test("a configured secret never appears in the container checks", async () => {
    const secret = "secret-registry.example.com/private:1";
    const root = await home({ root: "{ reference: !secret image_ref }" }, "docker");
    await writeFile(path.join(root, "config/secrets.yaml"), `image_ref: "${secret}"\n`);
    await fakes({ engines: { docker: "usable" }, failPullFor: "*" });
    const checks = await container(root, "container image");
    expect(checks).toHaveLength(1);
    expect(checks[0]!.status).toBe("fail");
    expect(JSON.stringify(checks)).not.toContain(secret);
  }, 120_000);

  test("a secret equal to a status or a fixed word leaves statuses and fixed names intact", async () => {
    const root = await home({ root: "{ reference: !secret image_ref }" }, "docker");
    await writeFile(path.join(root, "config/secrets.yaml"), `image_ref: "fail"\n`);
    await fakes({ engines: { docker: "usable" }, failPullFor: "*" });
    const checks = await container(root, "container");
    expect(checks.map((check) => check.status)).toEqual(["ok", "fail"]);
    expect(checks[0]!.name).toBe("container runtime");
    expect(checks[1]!.name).toBe("container image <redacted>");
    expect(JSON.stringify(checks[1])).not.toContain("could not pull image fail");
  }, 120_000);

  test("an engine diagnostic with control characters cannot rewrite the text report, and stays intact in JSON", async () => {
    const root = await home({ root: REFERENCE }, "docker");
    await fakes({ engines: { docker: "usable" } });
    const bin = process.env.PATH!;
    await writeFile(path.join(bin, "docker"), `#!/bin/sh
case "$1" in
  info) echo '["name=seccomp,profile=builtin"]'; exit 0 ;;
  image) exit 1 ;;
  pull) printf 'bad\\nok  forged: line\\033[2K' >&2; exit 1 ;;
esac
`);
    await chmod(path.join(bin, "docker"), 0o755);
    const text = (await cli("doctor", "--home", root)).out;
    expect(text).not.toContain("\u001b");
    expect(text).not.toContain("\nok  forged");
    expect(text).toContain("bad\\nok  forged: line\\x1b[2K");
    const json = JSON.parse((await cli("doctor", "--json", "--home", root)).out) as { checks: Array<{ name: string; detail: string }> };
    expect(json.checks.find((check) => check.name === `container image ${REF}`)!.detail).toContain("bad\nok  forged: line\u001b[2K");
  }, 120_000);

  test("an engine that cannot start is a runtime failure and does not hide the image checks", async () => {
    const root = await home({ root: REFERENCE }, "docker");
    await fakes({});
    const bin = process.env.PATH!;
    await writeFile(path.join(bin, "docker"), "#!/nonexistent/interpreter\n");
    await chmod(path.join(bin, "docker"), 0o755);
    const checks = await container(root, "container");
    expect(checks.map((check) => check.name)).toEqual(["container runtime", `container image ${REF}`]);
    expect(checks[0]).toMatchObject({ status: "fail" });
    expect(checks[0]!.fix).toBeTruthy();
  }, 120_000);

  test("a pull error that mentions a missing tool does not tell to install a working engine", async () => {
    const root = await home({ root: REFERENCE }, "docker");
    await fakes({});
    const bin = process.env.PATH!;
    await writeFile(path.join(bin, "docker"), `#!/bin/sh
case "$1" in
  info) echo '["name=seccomp,profile=builtin"]'; exit 0 ;;
  image) exit 1 ;;
  pull) echo "credential helper is not installed" >&2; exit 1 ;;
esac
exit 2
`);
    await chmod(path.join(bin, "docker"), 0o755);
    const [check] = await container(root, "container image");
    expect(check!.status).toBe("fail");
    expect(check!.detail).toContain("credential helper is not installed");
    expect(check!.fix).not.toContain("install docker");
  }, 120_000);

  test("AC-7.1: neither containerRuntime nor image adds no container check and never asks an engine", async () => {
    const root = await home({});
    const { log } = await fakes({ engines: { docker: "usable", podman: "usable" } });
    expect(await container(root, "container")).toEqual([]);
    expect(await log()).toEqual([]);
  }, 120_000);

  test("AC-7.2: a containerRuntime without an image yields the runtime check only", async () => {
    const root = await home({}, "docker");
    await fakes({ engines: { docker: "usable" } });
    expect((await container(root, "container")).map((check) => check.name)).toEqual(["container runtime"]);
  }, 120_000);

  test("AC-7.3: the operator guide describes the container checks", async () => {
    const guide = await readFile(path.join(import.meta.dir, "../../docs/operations.md"), "utf8");
    const paragraph = guide.split("\n").find((line) => line.includes("`container runtime`")) ?? "";
    expect(paragraph).toMatch(/`settings\.containerRuntime`[^;]*`container runtime`[^;]*Docker[^;]*Podman[^;]*rootless/);
    expect(paragraph).toMatch(/every distinct image reference[^;]*`settings\.image`[^;]*`container image <reference>`[^;]*host platform/);
    expect(paragraph).toMatch(/without[^;]*`settings\.containerRuntime`[^;]*fail/);
    expect(paragraph).toMatch(/neither[^;]*`settings\.containerRuntime`[^;]*`settings\.image`[^;]*(not run|no container)/);
  });
});

describeSetup("config check step images", () => {
  const SHA = "a".repeat(64);
  const img = (reference: string) => `, settings: { image: { reference: "${reference}" } }`;
  const both = async (root: string) => {
    // An image needs the root containerRuntime (#852); these cases are about the image lists, so they set one.
    const file = path.join(root, "config/conveyor.yaml");
    const current = await readFile(file, "utf8");
    if (!current.includes("containerRuntime:")) await writeFile(file, current.replace("settings:\n  runners: 1", "settings:\n  runners: 1\n  containerRuntime: { engine: docker }"));
    return { text: await cli("config", "check", "--home", root), json: await cli("config", "check", "--json", "--home", root) };
  };
  const reportOf = (result: { out: string }) => JSON.parse(result.out) as { valid: boolean; images: Array<Record<string, string>>; imageWarnings: string[]; warnings: string[] };
  const imageLines = (out: string) => out.split("\n").filter((line) => line.startsWith("  Stage ") && line.includes(": image "));
  const warningLines = (out: string) => out.split("\n").filter((line) => line.startsWith("Warning: repository "));
  const addRoot = async (root: string, text: string) => {
    const file = path.join(root, "config/conveyor.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace("settings:\n  runners: 1", `settings:\n  runners: 1\n  image: { reference: ${text} }`));
  };
  const section = (out: string, repository: string) => out.split(/\n(?=Repository )/).find((part) => part.startsWith(`Repository ${repository}\n`)) ?? "";
  const stageWith = (id: string, actions: string[], settings: string) => STAGE(id, actions).replace(`{ id: ${id}, concurrency: 1,`, `{ id: ${id}, concurrency: 1, settings: { image: { reference: ${settings} } },`);

  test("AC-1.1 AC-6.1: a pinned step image is listed under its repository and raises no warning", async () => {
    const pinned = `node:22@sha256:${SHA}`;
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, img(pinned)), ACTION("quiet", undefined, img(`node@sha256:${SHA}`))])], { app: {} });
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.ok);
    expect(imageLines(text.out)).toEqual([`  Stage verify, step verifyScript: image ${pinned}`, `  Stage verify, step quiet: image node@sha256:${SHA}`]);
    expect(text.out.split("Repository app")[1]).toContain(`step verifyScript: image ${pinned}`);
    expect(warningLines(text.out)).toEqual([]);
    expect(json.code).toBe(EXIT.ok);
    expect(reportOf(json).images.map((entry) => entry.image)).toEqual([pinned, `node@sha256:${SHA}`]);
    expect(reportOf(json).imageWarnings).toEqual([]);
  });

  test("AC-1.2 AC-2.1: the most specific image wins per repository, in plan order, with exactly four keys", async () => {
    const root = await nativeHome(
      [stageWith("build", [ACTION("stepWithImage", undefined, img("step:1")), ACTION("otherStep")], "stage:1"), STAGE("deploy", [ACTION("deployScript")])],
      { app: {}, web: "settings: { image: { reference: repo:1 } }\n" },
      ["stepWithImage", "otherStep", "deployScript"],
    );
    await addRoot(root, "root:1");
    const { text, json } = await both(root);
    const expected = (repository: string, deploy: string) => [
      { repository, stage: "build", step: "stepWithImage", image: "step:1" },
      { repository, stage: "build", step: "otherStep", image: "stage:1" },
      { repository, stage: "deploy", step: "deployScript", image: deploy },
    ];
    expect(text.code).toBe(EXIT.ok);
    expect(imageLines(text.out)).toHaveLength(6);
    expect(reportOf(json).images).toEqual([...expected("app", "root:1"), ...expected("web", "repo:1")]);
    for (const entry of reportOf(json).images) expect(Object.keys(entry).sort()).toEqual(["image", "repository", "stage", "step"]);
  });

  test("AC-1.3: a stage skipped for one repository lists its steps only for the others", async () => {
    const root = await nativeHome([STAGE("deploy", [ACTION("deployScript")]), STAGE("verify", [ACTION("verifyScript")])], {
      app: "overrides: { stages: { deploy: { skip: true } } }\n",
      web: {},
    });
    await addRoot(root, "root:1");
    const { json } = await both(root);
    expect(reportOf(json).images.map((entry) => `${entry.repository}/${entry.stage}/${entry.step}`)).toEqual(["app/verify/verifyScript", "web/deploy/deployScript", "web/verify/verifyScript"]);
    const { text } = await both(root);
    expect(text.code).toBe(EXIT.ok);
    expect(section(text.out, "app")).toContain("Stage verify, step verifyScript: image root:1");
    expect(section(text.out, "app")).not.toContain("Stage deploy, step deployScript: image");
    expect(section(text.out, "web")).toContain("Stage deploy, step deployScript: image root:1");
    expect(section(text.out, "web")).toContain("Stage verify, step verifyScript: image root:1");
  });

  test("AC-1.3: a legacy pipelines configuration lists no image even with a root image", async () => {
    const copy = path.join(await temporary(), "legacy");
    await cp(LEGACY, copy, { recursive: true });
    const file = path.join(copy, "00-core.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace("settings:\n", "settings:\n  image: { reference: root:1 }\n"));
    const home = await temporary();
    const text = await cli("config", "check", "--config", copy, "--home", home);
    const json = await cli("config", "check", "--json", "--config", copy, "--home", home);
    expect(text.code).toBe(EXIT.ok);
    expect(text.out).not.toContain(": image ");
    expect(json.code).toBe(EXIT.ok);
    const report = reportOf(json);
    expect(report.images).toEqual([]);
    expect(report.imageWarnings).toEqual([]);
  });

  test("AC-2.2 AC-3.1: without any image the lists are empty and the existing keys keep their shape", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript"), ACTION("deployScript")])], { app: {} });
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.ok);
    expect(text.out).not.toContain(": image ");
    expect(json.code).toBe(EXIT.ok);
    const report = reportOf(json);
    expect(report.images).toEqual([]);
    expect(report.imageWarnings).toEqual([]);
    expect(Object.keys(report).sort()).toEqual(["hash", "imageWarnings", "images", "mode", "plans", "sandboxSetupErrors", "scriptSteps", "valid", "warnings"]);
  });

  test("AC-3.1: only the step that has an image is listed in a mixed fixture", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript"), ACTION("deployScript", undefined, img("only:1"))])], { app: {} });
    expect(reportOf((await both(root)).json).images).toEqual([{ repository: "app", stage: "verify", step: "deployScript", image: "only:1" }]);
  });

  test("AC-3.2: a sandbox: false step and a non-script task are never listed", async () => {
    const root = await nativeHome([STAGE("build", [ACTION("only", false), ACTION("quiet"), "{ id: write, task: item.criteriaDefined }"])], { app: {} });
    await addRoot(root, "root:1");
    const { text, json } = await both(root);
    expect(imageLines(text.out)).toEqual(["  Stage build, step quiet: image root:1"]);
    expect(reportOf(json).images).toEqual([{ repository: "app", stage: "build", step: "quiet", image: "root:1" }]);
    expect(reportOf(json).imageWarnings.join("\n")).not.toContain("only");
    expect((JSON.parse(json.out) as { scriptSteps: Array<{ step: string }> }).scriptSteps.map((step) => step.step)).toEqual(["only"]);
  });

  test("AC-4.1 AC-5.1: a tag-only image warns in text and json and the configuration stays valid with exit 0", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, img("node:22"))])], { app: {} });
    const { text, json } = await both(root);
    const message = "repository app, stage verify, step verifyScript: image node:22 has no digest, so the tag can change; pin it with @sha256:<digest>";
    expect(text.code).toBe(EXIT.ok);
    expect(text.out.startsWith("Configuration is valid")).toBe(true);
    expect(warningLines(text.out)).toEqual([`Warning: ${message}`]);
    expect(json.code).toBe(EXIT.ok);
    const report = reportOf(json);
    expect(report.valid).toBe(true);
    expect(report.imageWarnings).toEqual([message]);
    expect(report.warnings).toEqual([]);
    expect(report.images).toHaveLength(1);
  });

  test("AC-4.2: every digest-less form warns once per repository and step; a registry port is not a digest", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript"), ACTION("deployScript", undefined, img("registry.example.com:5000/team/app")), ACTION("quiet", undefined, img("app:1.0"))])], { app: {}, web: {} });
    await addRoot(root, "node");
    const warnings = reportOf((await both(root)).json).imageWarnings;
    expect(warnings).toHaveLength(6);
    expect(warnings.filter((warning) => warning.startsWith("repository app") && warning.includes("step verifyScript: image node "))).toHaveLength(1);
    expect(warnings.filter((warning) => warning.startsWith("repository web") && warning.includes("step verifyScript: image node "))).toHaveLength(1);
    expect(warnings.filter((warning) => warning.includes("image registry.example.com:5000/team/app "))).toHaveLength(2);
  });

  test("AC-4.3 AC-6.2: an inherited mutable image warns for its step only, not for the pinned one", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript"), ACTION("deployScript", undefined, img(`node:22@sha256:${SHA}`))])], { app: {} });
    await addRoot(root, "\"node:22\"");
    const { text, json } = await both(root);
    expect(warningLines(text.out)).toHaveLength(1);
    expect(warningLines(text.out)[0]).toContain("step verifyScript: image node:22 ");
    expect(reportOf(json).images).toHaveLength(2);
    expect(reportOf(json).imageWarnings).toHaveLength(1);
    expect(reportOf(json).imageWarnings.join("")).not.toContain("deployScript");
  });

  test("AC-5.2: a mutable-tag warning does not hide a sandbox setup error: exit 3 and the image lists stay", async () => {
    const root = await nativeHome([STAGE("verify", [ACTION("verifyScript", undefined, img("node:22")), ACTION("quiet", undefined, "", "no-such-interpreter-848")])], { app: { folder: await temporary() } });
    const { text, json } = await both(root);
    expect(text.code).toBe(EXIT.config);
    expect(json.code).toBe(EXIT.config);
    const report = reportOf(json) as ReturnType<typeof reportOf> & { sandboxSetupErrors: Array<{ step: string }> };
    expect(report.valid).toBe(false);
    expect(report.sandboxSetupErrors.map((error) => error.step)).toEqual(["quiet"]);
    expect(report.images.map((entry) => entry.step)).toEqual(["verifyScript"]);
    expect(report.imageWarnings).toHaveLength(1);
  });
});
