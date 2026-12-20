import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

describe("docs/configuration.md", () => {
  test("documents the shell field, its default, its Claude Code effect and the Codex error", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    expect(text).toContain("`shell` (default `true`)");
    expect(text).toContain("a Claude Code agent is launched without `Bash` in both `--tools` and `--allowedTools`");
    expect(text).toContain("Codex reaches files only through its shell, so `shell: false` on a Codex agent fails `config check`");
  });
});

describe("docs/configuration.md MCP servers", () => {
  test("AC-11.1: documents settings.mcpServers, the merge order, last level wins and agent after a repository's false", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    expect(text).toContain("`settings.mcpServers`");
    expect(text).toMatch(/root, repository, stage, harness,? (and )?agent/);
    expect(text).toContain("The last level naming a server wins");
    expect(text).toMatch(/agent[^.]*after[^.]*repository[^.]*`false`/);
    expect(text).toMatch(/changes just those fields/);
    expect(text).toMatch(/sets a server to `false` removes it/);
    expect(text).toContain("`agents.<id>.mcpServers` is the deprecated name of `agents.<id>.settings.mcpServers`");
    expect(text).toContain("setting both on one agent is an error");
    expect(text).toContain("The same levels take `settings.mcpServers` (root, repository, stage, harness entry and agent");
  });
});

describe("docs/configuration.md sandboxed script setup check", () => {
  test("AC-3.3: the config check paragraph documents sandboxSetupErrors, the folder stand-in and exit 3", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const start = text.indexOf("conveyor config check` lists each effective native");
    const end = text.indexOf("**Upgrading.**", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const paragraph = text.slice(start, end);
    expect(paragraph).toContain("`sandboxSetupErrors`");
    const setup = paragraph.slice(paragraph.indexOf("also checks, without launching it"));
    expect(setup).toMatch(/reports each step that cannot by repository, stage and step with the reason/);
    expect(setup).toMatch(/redacted from the reason/);
    expect(paragraph).toMatch(/repository folder stands in for the working folder/);
    expect(paragraph).toMatch(/working-folder checks are skipped/);
    expect(paragraph).toMatch(/exit\s+code 3/);
  });
});

describe("docs/configuration.md upgrading note", () => {
  test("AC-4.1: the Upgrading paragraph names protected locations, the remedies and the reporting commands", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const start = text.indexOf("**Upgrading.**");
    expect(start).toBeGreaterThan(-1);
    const paragraph = text.slice(start, text.indexOf("\n\n", start));
    expect(paragraph).toMatch(/protected\s+service locations?/);
    expect(paragraph).toContain("~/.config");
    expect(paragraph).toContain("~/.local/share");
    expect(paragraph).toContain("sandbox: false");
    expect(paragraph).toMatch(/moved|move/);
    expect(paragraph).toMatch(/granted|grant/);
    expect(paragraph).toContain("Scripts and declared paths");
    expect(paragraph).toMatch(/`conveyor config check`\s+and `conveyor doctor`\s+report/);
    expect(paragraph).toContain("conveyor config migrate --preserve-script-host --to <dir>");
  });
});

describe("docs/configuration.md container runtime", () => {
  test("AC-8.4: documents settings.containerRuntime and the missing-runtime error", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    for (const part of ["`settings.containerRuntime`", "docker", "podman", "ociRuntime"]) expect(text).toContain(part);
    expect(text).toContain("`config check` reports an error when a level sets `settings.image` and the root sets no `settings.containerRuntime`");
  });
});

describe("docs/configuration.md step images", () => {
  test("AC-7.1: the config check paragraph documents images, imageWarnings and digests", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const start = text.indexOf("conveyor config check` lists each effective native");
    const paragraph = text.slice(start, text.indexOf("**Upgrading.**", start));
    expect(paragraph).toContain("`images`");
    for (const key of ["repository", "stage", "step", "image"]) expect(paragraph).toContain(`\`${key}\``);
    expect(paragraph).toContain("`imageWarnings`");
    expect(paragraph).toMatch(/does not change validity or the exit code/);
    expect(paragraph).toMatch(/Steps without an image and `sandbox: false` steps\s+are not listed/);
    expect(paragraph).toContain("@sha256:");
  });
});

describe("docs/configuration.md container grants", () => {
  test("AC-6.4: the one Container launch section describes the granted mounts", async () => {
    const text = await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8");
    const sections = text.split("### Container launch").slice(1).map((part) => part.slice(0, part.indexOf("\n```")));
    expect(sections).toHaveLength(1);
    for (const section of sections) {
      const flat = section.replace(/\s+/g, " ");
      expect(flat).toMatch(/each `writableRoots` entry read-write, each `toolchainPaths` entry read-only, and each `readableFiles` entry read-only as that exact file \(its folder is not mounted\)/);
      expect(flat).toContain("at the same path inside the container");
      expect(flat).toContain("Nothing else of the host is mounted");
      expect(flat).toMatch(/protected service location or the configuration folder.*fails setup with the same message as an infrastructure error/);
      expect(flat).toMatch(/`HOME` and `TMPDIR` are fresh for every run/);
      expect(flat).not.toContain("Mounts of `writableRoots`, `toolchainPaths` and `readableFiles`");
      expect(flat).toMatch(/Caches are not part of this launch/);
    }
  });
});

describe("docs/configuration.md package cache", () => {
  test("AC-5.5: docs/configuration.md documents the setting", async () => {
    const text = (await readFile(path.join(import.meta.dir, "../../docs/configuration.md"), "utf8")).replace(/\s+/g, " ");
    const section = text.slice(text.indexOf("### Package cache"), text.indexOf("### Access lists"));
    for (const phrase of ["settings.packageCache", "target", "absolute", "named volume", "each repository gets its own and none is shared", "Without `settings.packageCache` nothing is mounted", "Bubblewrap and `sandbox: false` host steps ignore the setting", "through `settings.environment`", "npm_config_cache", "NUGET_PACKAGES", "PUB_CACHE", "PIP_CACHE_DIR"]) {
      expect(section).toContain(phrase);
    }
  });
});
