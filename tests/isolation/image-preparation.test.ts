import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { hostPlatform, prepareImage } from "../../src/isolation/image-preparation";

const REF = "example.com/app:1";
const HOST = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
const OTHER = HOST === "linux/amd64" ? "linux/arm64" : "linux/amd64";
const ENGINES = ["docker", "podman"] as const;

const directories: string[] = [];
const originalPath = process.env.PATH;
afterEach(async () => {
  process.env.PATH = originalPath;
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

/** A stateful fake engine: it logs each argv, keeps "reference platform" lines of present images and can fail pulls. */
const SCRIPT = (dir: string, engine: string) => `#!/bin/sh
echo "${engine} $*" >> "${dir}/calls.log"
case "$1" in
  image)
    # image inspect --format <fmt> <reference>
    ref="$5"
    line=$(grep "^$ref " "${dir}/state" | head -n 1)
    [ -z "$line" ] && { echo "no such image" >&2; exit 1; }
    echo "\${line#* }"
    exit 0 ;;
  pull)
    [ -f "${dir}/fail-pull" ] && { echo "no matching manifest for $3" >&2; exit 1; }
    echo "$4 $3" >> "${dir}/state"
    exit 0 ;;
esac
exit 2
`;

async function fixture(options: { present?: string[]; engines?: readonly string[]; failPull?: boolean } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "conveyor-image-"));
  directories.push(dir);
  const bin = path.join(dir, "bin");
  await mkdir(bin);
  await writeFile(path.join(dir, "state"), (options.present ?? []).map((platform) => `${REF} ${platform}\n`).join(""));
  if (options.failPull) await writeFile(path.join(dir, "fail-pull"), "");
  for (const engine of options.engines ?? ENGINES) {
    await writeFile(path.join(bin, engine), SCRIPT(dir, engine));
    await chmod(path.join(bin, engine), 0o755);
  }
  // Only the fakes and the few tools they use are on PATH, so a real docker or podman never answers.
  for (const tool of ["sh", "grep", "head"]) await symlink(Bun.which(tool, { PATH: originalPath ?? "" })!, path.join(bin, tool));
  process.env.PATH = bin;
  const log = async () => ((await Bun.file(path.join(dir, "calls.log")).exists()) ? (await readFile(path.join(dir, "calls.log"), "utf8")).split("\n").filter(Boolean) : []);
  const pulls = async () => (await log()).filter((line) => / pull /.test(line));
  const state = async () => (await readFile(path.join(dir, "state"), "utf8")).split("\n").filter(Boolean);
  return { log, pulls, state };
}

describe("hostPlatform", () => {
  test("AC-2.3: agrees with process.arch and the pull carries it", async () => {
    expect(hostPlatform()).toBe(HOST);
    for (const engine of ENGINES) {
      const fake = await fixture();
      await prepareImage({ engine, reference: REF, pull: "missing", platform: hostPlatform() });
      expect(await fake.pulls()).toEqual([`${engine} pull --platform ${HOST} ${REF}`]);
    }
  });
});

describe("prepareImage pull policy", () => {
  test("AC-1.1: an image present for the host is not pulled by default", async () => {
    for (const engine of ENGINES) {
      const fake = await fixture({ present: [HOST] });
      await prepareImage({ engine, reference: REF });
      expect((await fake.log()).length).toBeGreaterThan(0);
      expect(await fake.pulls()).toEqual([]);
    }
  });

  test("AC-1.2: pull missing with the host platform required does not pull a present image", async () => {
    for (const engine of ENGINES) {
      const fake = await fixture({ present: [HOST] });
      await prepareImage({ engine, reference: REF, pull: "missing", platform: HOST });
      expect(await fake.pulls()).toEqual([]);
    }
  });

  test("AC-2.1: an absent image is pulled once for the host platform, with pull missing and by default", async () => {
    for (const engine of ENGINES) {
      for (const pull of ["missing", undefined] as const) {
        const fake = await fixture();
        await prepareImage({ engine, reference: REF, ...(pull ? { pull } : {}) });
        expect(await fake.pulls()).toEqual([`${engine} pull --platform ${HOST} ${REF}`]);
        expect(await fake.state()).toEqual([`${REF} ${HOST}`]);
      }
    }
  });

  test("AC-2.2: an image present only for the other platform is pulled for the host", async () => {
    for (const engine of ENGINES) {
      const fake = await fixture({ present: [OTHER] });
      await prepareImage({ engine, reference: REF, pull: "missing" });
      expect(await fake.pulls()).toEqual([`${engine} pull --platform ${HOST} ${REF}`]);
    }
  });

  test("AC-3.1: pull always pulls a present image once", async () => {
    for (const engine of ENGINES) {
      const fake = await fixture({ present: [HOST] });
      await prepareImage({ engine, reference: REF, pull: "always" });
      expect(await fake.pulls()).toEqual([`${engine} pull --platform ${HOST} ${REF}`]);
    }
  });

  test("AC-3.2: pull always pulls an absent image once", async () => {
    for (const engine of ENGINES) {
      const fake = await fixture();
      await prepareImage({ engine, reference: REF, pull: "always" });
      expect(await fake.pulls()).toEqual([`${engine} pull --platform ${HOST} ${REF}`]);
    }
  });
});

describe("prepareImage setup failures", () => {
  test("AC-4.1: a required platform that is not the host fails before any runtime call", async () => {
    const fake = await fixture();
    for (const engine of ENGINES) {
      for (const pull of ["missing", "always", undefined] as const) {
        const error = await prepareImage({ engine, reference: REF, ...(pull ? { pull } : {}), platform: OTHER }).catch((caught: Error) => caught);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(OTHER);
        expect((error as Error).message).toContain(HOST);
      }
    }
    expect(await fake.log()).toEqual([]);
  });

  test("AC-4.2: the platform mismatch is reported before a missing executable", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "conveyor-empty-"));
    directories.push(dir);
    process.env.PATH = dir;
    const error = await prepareImage({ engine: "docker", reference: REF, platform: OTHER }).catch((caught: Error) => caught);
    expect((error as Error).message).toContain(OTHER);
    expect((error as Error).message).not.toContain("not installed");
  });

  test("AC-5.1: a runtime that is not installed names the engine and how to install it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "conveyor-empty-"));
    directories.push(dir);
    process.env.PATH = dir;
    for (const engine of ENGINES) {
      for (const pull of ["missing", "always"] as const) {
        const error = await prepareImage({ engine, reference: REF, pull }).catch((caught: Error) => caught);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(engine);
        expect((error as Error).message).toContain("install");
      }
    }
  });

  test("AC-5.2: only the configured engine is looked up", async () => {
    await fixture({ present: [HOST], engines: ["docker"] });
    await prepareImage({ engine: "docker", reference: REF });
    const error = await prepareImage({ engine: "podman", reference: REF }).catch((caught: Error) => caught);
    expect((error as Error).message).toContain("podman");
  });

  test("AC-6.1: a failing pull names the image reference and the host platform", async () => {
    for (const engine of ENGINES) {
      for (const present of [[], [HOST]]) {
        const fake = await fixture({ present, failPull: true });
        const error = await prepareImage({ engine, reference: REF, pull: present.length ? "always" : "missing" }).catch((caught: Error) => caught);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(REF);
        expect((error as Error).message).toContain(HOST);
        expect((await fake.pulls())[0]).toContain(`--platform ${HOST}`);
      }
    }
  });

  test("AC-6.2: a failing pull is attempted once and leaves the state unchanged", async () => {
    const fake = await fixture({ failPull: true });
    await expect(prepareImage({ engine: "docker", reference: REF, pull: "missing" })).rejects.toThrow();
    expect(await fake.pulls()).toHaveLength(1);
    expect(await fake.state()).toEqual([]);
  });
});
