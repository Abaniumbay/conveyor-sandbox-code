import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { Incoming, say } from "../../src/worker/messages";
import type { MultiplexedStream } from "../../src/worker/multiplexer";
import { isReturned, receivePrivateFiles, sendPrivateFiles, type PrivatePath } from "../../src/worker/private-files";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** Two machines with a home and a result folder each, and what one says to the other. */
async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-private-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const rootsOf = async (side: string) => {
    const roots = { home: path.join(root, side, "home"), result: path.join(root, side, "result") };
    for (const directory of Object.values(roots)) await mkdir(directory, { recursive: true });
    return roots;
  };
  const [from, to] = [await rootsOf("from"), await rootsOf("to")];
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(undefined, { highWaterMark: 1_000 }, { highWaterMark: 1_000 });
  const writer = writable.getWriter();
  const stream = { readable, write: (bytes: Uint8Array) => writer.write(bytes), end: () => writer.close() } as unknown as MultiplexedStream;
  const travel = async (paths: PrivatePath[], expected?: (file: PrivatePath) => boolean) => {
    const sent = sendPrivateFiles(stream, from, paths);
    const skipped = await receivePrivateFiles(new Incoming(stream), to, expected);
    await sent;
    return skipped;
  };
  return { root, from, to, stream, travel };
}

const ALL: PrivatePath[] = [{ root: "home", path: "." }, { root: "result", path: "." }];
const REPLY = isReturned([{ root: "home", path: ".claude/projects" }, { root: "result", path: "." }]);

describe("a run's private files between two machines", () => {
  test("files arrive at their own places, with what makes a program one, and replace those that are there", async () => {
    const { from, to, travel } = await world();
    await mkdir(path.join(from.home, "a/b"), { recursive: true });
    await writeFile(path.join(from.home, "a/b/deep"), "deep");
    await writeFile(path.join(from.home, "empty"), "");
    await writeFile(path.join(from.home, "program"), "#!/bin/sh\n");
    await chmod(path.join(from.home, "program"), 0o755);
    await writeFile(path.join(from.result, "result.json"), "{}");
    await writeFile(path.join(to.home, "empty"), "older");
    expect(await travel(ALL)).toBe(0);
    expect(await readFile(path.join(to.home, "a/b/deep"), "utf8")).toBe("deep");
    expect(await readFile(path.join(to.home, "empty"), "utf8")).toBe("");
    expect(await readFile(path.join(to.result, "result.json"), "utf8")).toBe("{}");
    expect((await stat(path.join(to.home, "program"))).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(to.home, "a/b/deep"))).mode & 0o777).toBe(0o600);
  });

  test("a link is never followed, to a file or a folder", async () => {
    const { root, from, to, travel } = await world();
    await mkdir(path.join(root, "outside"));
    await writeFile(path.join(root, "outside/secret"), "secret");
    await symlink(path.join(root, "outside/secret"), path.join(from.home, "file"));
    await symlink(path.join(root, "outside"), path.join(from.home, "folder"));
    expect(await travel([...ALL, { root: "home", path: "file" }, { root: "home", path: "folder" }])).toBe(0);
    expect([existsSync(path.join(to.home, "file")), existsSync(path.join(to.home, "folder"))]).toEqual([false, false]);
  });

  test("a link in place of a folder above what is asked for is not followed either", async () => {
    const { root, from, to, travel } = await world();
    await mkdir(path.join(root, "outside/a/projects"), { recursive: true });
    await writeFile(path.join(root, "outside/a/projects/secret.jsonl"), "secret");
    await symlink(path.join(root, "outside/a"), path.join(from.home, ".claude"));
    await symlink(path.join(root, "outside"), path.join(from.home, ".codex"));
    expect(await travel([{ root: "home", path: ".claude/projects" }, { root: "home", path: ".codex/a/projects" }, { root: "home", path: ".codex/a/projects/secret.jsonl" }])).toBe(0);
    expect([existsSync(path.join(to.home, ".claude")), existsSync(path.join(to.home, ".codex"))]).toEqual([false, false]);
  });

  test("what does not fit stays behind and is counted; what comes first goes first", async () => {
    const { from, to, travel } = await world();
    await writeFile(path.join(from.home, "big"), "");
    await truncate(path.join(from.home, "big"), 64 * 1024 * 1024);
    await writeFile(path.join(from.home, "session"), "session");
    expect(await travel([{ root: "home", path: "session" }, ...ALL])).toBe(1);
    expect(await readFile(path.join(to.home, "session"), "utf8")).toBe("session");
    expect(existsSync(path.join(to.home, "big"))).toBe(false);
  });
});

describe("what a worker returns", () => {
  test("only what was asked for and the visible files of the home", () => {
    const allowed = (root: "home" | "result", file: string) => REPLY({ root, path: file });
    expect(allowed("home", ".claude/projects/s1.jsonl")).toBe(true);
    expect(allowed("home", "report.txt")).toBe(true);
    expect(allowed("result", "anything.json")).toBe(true);
    expect(allowed("home", ".claude/.credentials.json")).toBe(false);
    expect(allowed("home", ".claude/projects-other/s1.jsonl")).toBe(false);
    expect(allowed("home", ".codex/auth.json")).toBe(false);
  });

  test("a file nobody asked for, or one outside its folder, ends the exchange and is not written", async () => {
    for (const [file, message] of [[".codex/auth.json", "a private file nobody asked for: .codex/auth.json"], ["../outside", "unexpected message"], ["/etc/outside", "unexpected message"]] as const) {
      const { root, to, stream } = await world();
      await say(stream, { root: "home", path: file, bytes: 2, executable: false });
      await stream.write(new TextEncoder().encode("{}"));
      await say(stream, { end: true, skipped: 0 });
      await expect(receivePrivateFiles(new Incoming(stream), to, REPLY)).rejects.toThrow(message);
      expect(existsSync(path.join(to.home, file))).toBe(false);
      expect(existsSync(path.join(root, "to/outside"))).toBe(false);
    }
  });

  test("more than the limit ends the exchange", async () => {
    const { to, stream } = await world();
    await say(stream, { root: "home", path: "a", bytes: 1, executable: false });
    await stream.write(new TextEncoder().encode("x"));
    await say(stream, { root: "home", path: "b", bytes: 64 * 1024 * 1024, executable: false });
    await expect(receivePrivateFiles(new Incoming(stream), to)).rejects.toThrow("more private files than allowed");
  });
});
