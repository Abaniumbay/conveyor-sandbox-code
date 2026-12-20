import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { receiveCode, RETURN_CODE, SEND_CODE, SEND_ORIGIN, sendCode, sendOrigin, serveCode, type CodeReceipt } from "../../src/worker/code-exchange";
import { Multiplexer, type FrameTransport, type MultiplexedStream } from "../../src/worker/multiplexer";
import { WorkerRepositories } from "../../src/worker/repositories";
import { cliGit } from "../../src/workspace/git";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const BRANCH = "conveyor/1-r1-change";
const MEGABYTE = 1024 * 1024;

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/** Every file of a folder with its content, mode and link target, without Git's own. */
async function files(directory: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(directory, { recursive: true, withFileTypes: true })) {
    const file = path.join(entry.parentPath, entry.name);
    const name = path.relative(directory, file);
    if (name === ".git" || name.startsWith(".git/") || entry.isDirectory()) continue;
    found[name] = entry.isSymbolicLink() ? `-> ${await readlink(file)}` : `${((await lstat(file)).mode & 0o111) === 0 ? "" : "x "}${await readFile(file, "utf8")}`;
  }
  return found;
}

/** A coordinator's worktree with an origin, and a worker, joined by a real multiplexer. */
async function world() {
  const root = await mkdtemp(path.join(tmpdir(), "conveyor-code-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const [origin, main, workspace] = ["origin.git", "main", "work"].map((name) => path.join(root, name)) as [string, string, string];
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  git(root, "clone", "-q", origin, main);
  git(main, "checkout", "-q", "-B", "main");
  await writeFile(path.join(main, "kept.txt"), "kept\n");
  await writeFile(path.join(main, "gone.txt"), "gone\n");
  await writeFile(path.join(main, ".gitignore"), "dist/\n");
  await writeFile(path.join(main, "big.txt"), Array.from({ length: 60_000 }, () => Math.random().toString(36)).join("\n"));
  git(main, "add", "-A");
  git(main, "commit", "-qm", "initial");
  git(main, "push", "-q", "origin", "main");
  git(main, "worktree", "add", "-q", "-b", BRANCH, workspace);

  const repositories = await WorkerRepositories.open(path.join(root, "worker"));
  /** A stream to the worker, which `serve` answers; `seen` collects everything either side sent. */
  const seen: string[] = [];
  const stream = (label: string, serve: (stream: MultiplexedStream) => unknown): MultiplexedStream => {
    const ends: { coordinator?: Multiplexer; worker?: Multiplexer } = {};
    const to = (side: "coordinator" | "worker"): FrameTransport => ({
      send: (frame) => { seen.push(Buffer.from(frame as Uint8Array).toString("latin1")); queueMicrotask(() => ends[side]!.receive(frame as Uint8Array)); },
      buffered: () => 0,
    });
    ends.worker = new Multiplexer({ side: "worker", transport: to("coordinator"), onStream: (opened) => void serve(opened) });
    ends.coordinator = new Multiplexer({ side: "coordinator", transport: to("worker"), onStream: (opened) => opened.reset() });
    return ends.coordinator.open(label);
  };
  const worker = (opened: MultiplexedStream) => serveCode(opened, repositories);
  const send = (job: string, at = workspace, branch = BRANCH) => sendCode(stream(SEND_CODE, worker), { job, repository: "app", workspace: at, branch, baseBranch: "main" });
  const receive = (receipt: CodeReceipt, options: { maxBytes?: number; files?: boolean; rewrites?: boolean; serve?: (stream: MultiplexedStream) => unknown } = {}) =>
    receiveCode(stream(RETURN_CODE, options.serve ?? worker), receipt, { ...options, maxBytes: options.maxBytes ?? 100 * MEGABYTE });
  const jobFolder = (job: string) => path.join(root, "worker/jobs", job, "workspace");
  /** Tells a running job what the worktree knows of origin; the job's own git sets the refs, as in its container. */
  const origins = (job: string) => sendOrigin(stream(SEND_ORIGIN, (opened) => serveCode(opened, repositories, undefined, async (id, refs) => {
    for (const { ref, commit } of refs) git(jobFolder(id), "update-ref", ref, commit);
  })), { job, workspace, branch: BRANCH, baseBranch: "main" });
  /** Everything of the worktree a refusal must leave alone. */
  const state = async () => ({ files: await files(workspace), head: git(workspace, "rev-parse", "HEAD"), branch: git(workspace, "symbolic-ref", "HEAD"), status: git(workspace, "status", "--porcelain"), refs: git(workspace, "for-each-ref") });
  return { root, origin, main, workspace, repositories, send, receive, origins, jobFolder, state, seen };
}

type World = Awaited<ReturnType<typeof world>>;

/** Answers a return request with a bundle made by hand from the job's folder, as a compromised worker could. */
function forged(w: World, job: string, make: (folder: string, bundle: string) => { head: string; snapshot?: string; bytes?: number }) {
  return async (stream: MultiplexedStream) => {
    const bundle = path.join(w.root, `${job}.bundle`);
    const { head, snapshot = null, bytes } = make(w.jobFolder(job), bundle);
    const content = new Uint8Array(await Bun.file(bundle).arrayBuffer());
    await stream.write(new TextEncoder().encode(`${JSON.stringify({ code: { head, snapshot }, bytes: bytes ?? content.byteLength })}\n`));
    await stream.write(content);
    await stream.end();
  };
}

const commitIn = async (folder: string, name: string, content: string) => {
  await writeFile(path.join(folder, name), content);
  git(folder, "add", "-A");
  git(folder, "commit", "-qm", name);
  return git(folder, "rev-parse", "HEAD");
};

describe("code for a job on a worker", () => {
  test("a commit made on a worker is pushed by the coordinator with the same id", async () => {
    const w = await world();
    const receipt = await w.send("job-1");
    const folder = w.jobFolder("job-1");
    expect(git(folder, "log", "--format=%H", "-1", "origin/main")).toBe(git(w.workspace, "rev-parse", "origin/main"));
    expect(git(folder, "status", "--porcelain")).toBe("");
    const commit = await commitIn(folder, "new.txt", "made on the worker\n");
    await w.receive(receipt);
    expect(git(w.workspace, "rev-parse", "HEAD")).toBe(commit);
    expect(git(w.workspace, "symbolic-ref", "--short", "HEAD")).toBe(BRANCH);
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
    expect(await readFile(path.join(w.workspace, "new.txt"), "utf8")).toBe("made on the worker\n");
    await cliGit.push(w.workspace, BRANCH, { forceWithLease: false });
    expect(git(w.origin, "rev-parse", BRANCH)).toBe(commit);
  });

  test("a second job does not send the history the worker already has", async () => {
    const w = await world();
    const first = await w.send("job-1");
    await commitIn(w.jobFolder("job-1"), "new.txt", "small\n");
    await w.receive(first);
    await w.repositories.finish("job-1");
    expect(first.sentBytes).toBeGreaterThan(200_000);
    await writeFile(path.join(w.workspace, "more.txt"), "more\n");
    const second = await w.send("job-2");
    expect(second.sentBytes).toBeLessThan(10_000);
    expect(await files(w.jobFolder("job-2"))).toEqual(await files(w.workspace));
    await w.repositories.finish("job-2");
    // Nothing new at all needs no bundle.
    await rm(path.join(w.workspace, "more.txt"));
    const again = await w.send("job-3");
    await w.repositories.finish("job-3");
    expect((await w.send("job-4")).sentBytes).toBe(0);
    expect(again.head).toBe(git(w.workspace, "rev-parse", "HEAD"));
  });

  test("uncommitted and untracked files go and return, with deletions, executable bits and links", async () => {
    const w = await world();
    const at = (name: string) => path.join(w.workspace, name);
    await writeFile(at("kept.txt"), "changed here\n");
    await rm(at("gone.txt"));
    await mkdir(at("new folder"));
    await writeFile(at("new folder/run.sh"), "#!/bin/sh\n");
    await chmod(at("new folder/run.sh"), 0o755);
    await symlink("kept.txt", at("link"));
    await writeFile(at("temporary.txt"), "removed on the worker\n");
    await mkdir(at("dist"));
    await writeFile(at("dist/output"), "built here\n");
    const before = await files(w.workspace);
    const status = git(w.workspace, "status", "--porcelain");
    const head = git(w.workspace, "rev-parse", "HEAD");

    const receipt = await w.send("job-1");
    const folder = w.jobFolder("job-1");
    const { "dist/output": ignored, ...travelling } = before;
    expect(ignored).toBe("built here\n");
    expect(await files(folder)).toEqual(travelling);
    expect(git(folder, "status", "--porcelain")).toBe(status);

    await writeFile(path.join(folder, "kept.txt"), "changed there\n");
    await rm(path.join(folder, "temporary.txt"));
    await chmod(path.join(folder, "new folder/run.sh"), 0o644);
    await chmod(path.join(folder, "big.txt"), 0o755);
    await rm(path.join(folder, "link"));
    await symlink("big.txt", path.join(folder, "link"));
    await writeFile(path.join(folder, "added.txt"), "added there\n");
    await mkdir(path.join(folder, "dist"));
    await writeFile(path.join(folder, "dist/output"), "built there\n");
    const after = await files(folder);
    await w.receive(receipt);

    expect(await files(w.workspace)).toEqual({ ...after, "dist/output": "built here\n" });
    expect(git(w.workspace, "status", "--porcelain")).toBe(git(folder, "status", "--porcelain"));
    // The snapshot is in no branch and no other ref.
    expect(git(w.workspace, "rev-parse", "HEAD")).toBe(head);
    expect(git(w.workspace, "for-each-ref", "refs/conveyor")).toBe("");
  });

  test("a job that commits the uncommitted work leaves a clean worktree", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "draft.txt"), "draft\n");
    const receipt = await w.send("job-1");
    const commit = await commitIn(w.jobFolder("job-1"), "draft.txt", "finished\n");
    await w.receive(receipt);
    expect(git(w.workspace, "rev-parse", "HEAD")).toBe(commit);
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
  });
});

describe("a job whose code travels while it runs", () => {
  test("its commits come back for a push, and what it leaves uncommitted only at the end", async () => {
    const w = await world();
    await writeFile(path.join(w.workspace, "draft.txt"), "draft\n");
    let receipt: CodeReceipt = await w.send("job-1");
    const folder = w.jobFolder("job-1");
    const first = await commitIn(folder, "first.txt", "first\n");
    await writeFile(path.join(folder, "open.txt"), "not finished\n");
    receipt = await w.receive(receipt, { files: false });
    expect(git(w.workspace, "rev-parse", "HEAD")).toBe(first);
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
    await cliGit.push(w.workspace, BRANCH, { forceWithLease: false });
    // The same commit again: nothing new is no reason to refuse.
    receipt = await w.receive(receipt, { files: false });
    const second = await commitIn(folder, "second.txt", "second\n");
    await writeFile(path.join(folder, "open.txt"), "still not finished\n");
    await w.receive(receipt);
    expect(git(w.workspace, "rev-parse", "HEAD")).toBe(second);
    expect(git(w.workspace, "status", "--porcelain")).toBe("M open.txt");
    expect(await files(w.workspace)).toEqual(await files(folder));
  });

  test("it sees what was pushed and fetched meanwhile, and may come back rebased", async () => {
    const w = await world();
    let receipt: CodeReceipt = await w.send("job-1");
    const folder = w.jobFolder("job-1");
    const own = await commitIn(folder, "own.txt", "own\n");
    receipt = await w.receive(receipt, { files: false, rewrites: true });
    await cliGit.push(w.workspace, BRANCH, { forceWithLease: false });
    const base = await commitIn(w.main, "base.txt", "someone else's\n");
    git(w.main, "push", "-q", "origin", "main");
    await cliGit.fetch(w.workspace, "origin", "main");
    await w.origins("job-1");
    expect(git(folder, "rev-parse", `origin/${BRANCH}`)).toBe(own);
    expect(git(folder, "rev-parse", "origin/main")).toBe(base);
    git(folder, "rebase", "-q", "origin/main");
    const rebased = git(folder, "rev-parse", "HEAD");
    await w.receive(receipt, { rewrites: true });
    expect(git(w.workspace, "rev-parse", "HEAD")).toBe(rebased);
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
    expect(await files(w.workspace)).toEqual(await files(folder));
  });

  test("a branch that was published before starts with its state on origin, also when it goes back to it", async () => {
    const w = await world();
    const published = await commitIn(w.workspace, "published.txt", "published\n");
    await cliGit.push(w.workspace, BRANCH, { forceWithLease: false });
    await commitIn(w.workspace, "wrong.txt", "wrong\n");
    const receipt = await w.send("job-1");
    const folder = w.jobFolder("job-1");
    expect(git(folder, "rev-parse", `origin/${BRANCH}`)).toBe(published);
    git(folder, "reset", "-q", "--hard", `origin/${BRANCH}`);
    await w.receive(receipt, { rewrites: true });
    expect(git(w.workspace, "rev-parse", "HEAD")).toBe(published);
    expect(git(w.workspace, "status", "--porcelain")).toBe("");
  });
});

describe("a returned bundle is refused and the worktree stays as it was", () => {
  async function prepared() {
    const w = await world();
    await commitIn(w.workspace, "first.txt", "first\n");
    await writeFile(path.join(w.workspace, "draft.txt"), "draft\n");
    const receipt = await w.send("job-1");
    const ref = (name: string) => `refs/conveyor/transfer/job-1/${name}`;
    return { ...w, receipt, ref, before: await w.state() };
  }

  test("when it rewrites history", async () => {
    const w = await prepared();
    const folder = w.jobFolder("job-1");
    git(folder, "reset", "-q", "--hard", "HEAD~1");
    await commitIn(folder, "other.txt", "other\n");
    await expect(w.receive(w.receipt)).rejects.toThrow("does not continue from the commit that was sent");
    expect(await w.state()).toEqual(w.before);
  });

  test("when it touches another ref", async () => {
    const w = await prepared();
    const commit = await commitIn(w.jobFolder("job-1"), "new.txt", "new\n");
    for (const other of ["refs/heads/main", w.ref("other")]) {
      await expect(w.receive(w.receipt, { serve: forged(w, "job-1", (folder, bundle) => {
        for (const name of [w.ref("head"), other]) git(folder, "update-ref", name, commit);
        git(folder, "bundle", "create", "-q", bundle, w.ref("head"), other, "--not", w.receipt.head);
        return { head: commit };
      }) })).rejects.toThrow("other refs");
      expect(await w.state()).toEqual(w.before);
    }
  });

  test("when it is larger than the limit, as announced or as sent", async () => {
    const w = await prepared();
    await commitIn(w.jobFolder("job-1"), "new.txt", Array.from({ length: 5_000 }, () => Math.random().toString(36)).join("\n"));
    await expect(w.receive(w.receipt, { maxBytes: 10_000 })).rejects.toThrow("the limit is 10000");
    expect(await w.state()).toEqual(w.before);
    // Announcing less than is sent truncates the bundle, which then is not usable.
    const serve = forged(w, "job-1", (folder, bundle) => {
      const head = git(folder, "rev-parse", "HEAD");
      git(folder, "update-ref", w.ref("head"), head);
      git(folder, "bundle", "create", "-q", bundle, w.ref("head"), "--not", w.receipt.head);
      return { head, bytes: 9_000 };
    });
    await expect(w.receive(w.receipt, { maxBytes: 10_000, serve })).rejects.toThrow("not usable");
    expect(await w.state()).toEqual(w.before);
  });

  test("when the uncommitted work belongs to another commit", async () => {
    const w = await prepared();
    const serve = forged(w, "job-1", (folder, bundle) => {
      const stray = git(folder, "commit-tree", "HEAD^{tree}", "-p", "HEAD~1", "-m", "stray");
      git(folder, "update-ref", w.ref("snapshot"), stray);
      git(folder, "bundle", "create", "-q", bundle, w.ref("snapshot"), "--not", w.receipt.head);
      return { head: w.receipt.head, snapshot: stray };
    });
    await expect(w.receive(w.receipt, { serve })).rejects.toThrow("does not belong to the returned branch");
    expect(await w.state()).toEqual(w.before);
  });

  test("when the worktree changed in the meantime", async () => {
    const w = await prepared();
    await commitIn(w.jobFolder("job-1"), "new.txt", "new\n");
    await writeFile(path.join(w.workspace, "draft.txt"), "edited while the job ran\n");
    const before = await w.state();
    await expect(w.receive(w.receipt)).rejects.toThrow("the worktree changed");
    expect(await w.state()).toEqual(before);
  });

  test("when the job put another repository in place of its own", async () => {
    const w = await prepared();
    const folder = w.jobFolder("job-1");
    await rm(path.join(folder, ".git"), { recursive: true });
    await writeFile(path.join(folder, ".git"), `gitdir: ${path.join(w.main, ".git")}\n`);
    await expect(w.receive(w.receipt)).rejects.toThrow("the job replaced its repository");
    expect(await w.state()).toEqual(w.before);
  });
});

describe("nothing that came back is executed", () => {
  test("hooks and filters of the returned tree never run on the coordinator", async () => {
    const w = await world();
    const proof = path.join(w.root, "executed");
    const script = `#!/bin/sh\necho "$0" >> ${proof}\ncat\n`;
    // The repository's own configuration points into its tree, as hook managers do.
    git(w.workspace, "config", "core.hooksPath", "tools");
    git(w.workspace, "config", "filter.format.clean", "./tools/filter");
    git(w.workspace, "config", "filter.format.smudge", "./tools/filter");
    git(w.workspace, "config", "filter.format.required", "true");
    const receipt = await w.send("job-1");
    const folder = w.jobFolder("job-1");
    await mkdir(path.join(folder, "tools"));
    for (const name of ["filter", "post-checkout", "post-index-change", "reference-transaction", "post-merge"]) {
      await writeFile(path.join(folder, "tools", name), script);
      await chmod(path.join(folder, "tools", name), 0o755);
    }
    await writeFile(path.join(folder, ".gitattributes"), "*.txt filter=format\n");
    await commitIn(folder, "new.txt", "new\n");
    await writeFile(path.join(folder, "kept.txt"), "uncommitted\n");
    await w.receive(receipt);
    expect(await readFile(path.join(w.workspace, "kept.txt"), "utf8")).toBe("uncommitted\n");
    expect(await stat(proof).catch(() => null)).toBeNull();
  });

  test("configuration a job wrote to its own repository never runs on the worker", async () => {
    const w = await world();
    const proof = path.join(w.root, "executed");
    const receipt = await w.send("job-1");
    const folder = w.jobFolder("job-1");
    await commitIn(folder, "new.txt", "new\n");
    await writeFile(path.join(folder, ".gitattributes"), "*.txt filter=evil\n");
    await writeFile(path.join(folder, "draft.txt"), "draft\n");
    for (const key of ["filter.evil.clean", "core.fsmonitor", "core.alternateRefsCommand", "uploadpack.packObjectsHook"]) git(folder, "config", key, `touch ${proof}; cat`);
    await w.receive(receipt);
    expect(await readFile(path.join(w.workspace, "draft.txt"), "utf8")).toBe("draft\n");
    expect(await stat(proof).catch(() => null)).toBeNull();
  });

  test("no code-host credential or address travels or reaches the worker", async () => {
    const w = await world();
    git(w.main, "remote", "set-url", "origin", "https://user:secret-token@example.com/owner/my-app");
    git(w.main, "config", "http.extraHeader", "Authorization: secret-header");
    await w.send("job-1");
    const kept = Bun.spawnSync(["grep", "-rlE", "secret-token|secret-header|example.com/owner", path.join(w.root, "worker")]);
    expect(kept.stdout.toString()).toBe("");
    expect(w.seen.join("")).not.toMatch(/secret-token|secret-header|example\.com\/owner/);
    expect(git(w.jobFolder("job-1"), "remote")).toBe("");
  });
});

describe("what a worker keeps", () => {
  const caches = (w: World) => readdir(path.join(w.root, "worker/repositories"));
  const jobs = (w: World) => readdir(path.join(w.root, "worker/jobs"));

  test("a job's folder goes when the job ends, and with the process that ran it", async () => {
    const w = await world();
    await w.send("job-1");
    await mkdir(path.join(w.jobFolder("job-1"), "locked/inner"), { recursive: true });
    await chmod(path.join(w.jobFolder("job-1"), "locked"), 0o500);
    await w.repositories.finish("job-1");
    expect(await jobs(w)).toEqual([]);
    await w.send("job-2");
    await WorkerRepositories.open(path.join(w.root, "worker"));
    expect(await jobs(w)).toEqual([]);
    expect(await caches(w)).toHaveLength(1);
  });

  test("a job that cannot start leaves no folder", async () => {
    const w = await world();
    const code = { branch: BRANCH, head: "1".repeat(40), base: { branch: "main", commit: "1".repeat(40) }, published: null, snapshot: null, excludes: "" };
    await expect(w.repositories.start("job-1", "app", code, null)).rejects.toThrow();
    expect(await jobs(w)).toEqual([]);
  });

  test("caches are removed by age, by size with the longest unused first, and never under a job", async () => {
    const w = await world();
    const start = async (job: string, repository: string) => {
      const head = git(w.workspace, "rev-parse", "HEAD");
      const bundle = path.join(w.root, `${job}.bundle`);
      git(w.workspace, "update-ref", `refs/conveyor/transfer/${job}/head`, head);
      git(w.workspace, "bundle", "create", "-q", bundle, `refs/conveyor/transfer/${job}/head`);
      await w.repositories.start(job, repository, { branch: BRANCH, head, base: { branch: "main", commit: head }, published: null, snapshot: null, excludes: "" }, bundle);
    };
    const known = async (repository: string) => (await w.repositories.have(repository)).length > 0;
    await start("job-1", "old");
    const [old] = await caches(w);
    await start("job-2", "new");
    await utimes(path.join(w.root, "worker/repositories", old!), new Date(0), new Date(0));
    const unlimited = { maxBytes: Number.MAX_SAFE_INTEGER, maxAgeMs: 60_000 };
    await w.repositories.prune(unlimited);
    expect([await known("old"), await known("new")]).toEqual([true, true]);
    await w.repositories.finish("job-1");
    await w.repositories.finish("job-2");
    const bytes = 1.5 * Bun.file(path.join(w.root, "job-1.bundle")).size;
    await w.repositories.prune({ maxBytes: bytes, maxAgeMs: Number.MAX_SAFE_INTEGER });
    expect([await known("old"), await known("new")]).toEqual([false, true]);
    await w.repositories.prune({ maxBytes: bytes, maxAgeMs: -1 });
    expect(await caches(w)).toEqual([]);
  });

  test("an offboarded repository's cache is removed once no job uses it", async () => {
    const w = await world();
    await w.send("job-1");
    await w.repositories.keepOnly(["app"]);
    expect(await caches(w)).toHaveLength(1);
    await w.repositories.keepOnly([]);
    expect(await caches(w)).toHaveLength(1);
    await w.repositories.finish("job-1");
    await w.repositories.keepOnly(["app"]);
    expect(await caches(w)).toHaveLength(1);
    await w.repositories.keepOnly(["another"]);
    expect(await caches(w)).toEqual([]);
  });
});
