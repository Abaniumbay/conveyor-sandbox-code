// The repositories on a worker: one cache of commits per repository, and a folder of its own for each job. A job's
// repository borrows the cache's objects but cannot change it, and goes when the job ends.

import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, rm, stat, utimes } from "node:fs/promises";
import path from "node:path";

import { restoreDirectoryAccess } from "../core/directory-access";
import { CodeTransferError, createJobRepository, packResult, transferGit, TRANSFER_ID, type OriginRefs, type ReturnedCode, type SentCode } from "../workspace/transfer";

/** How many commits a worker names when it says what it has; the newest are the likely bases of the next job. */
const MAX_HAVE = 100;

/** A ref of origin and where it now stands. */
export interface OriginRef { ref: string; commit: string }

interface Job { repository: string; code: SentCode; directory: string }

/** Removes a folder a job could write, whatever access it left; nothing when there is none. */
export async function removeTree(directory: string): Promise<void> {
  await restoreDirectoryAccess(directory).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
  await rm(directory, { recursive: true, force: true });
}

/** The bytes of every file below a folder. */
export async function sizeOf(directory: string): Promise<number> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  const sizes = await Promise.all(entries.filter((entry) => entry.isFile()).map((entry) => lstat(path.join(entry.parentPath, entry.name)).then((info) => info.size, () => 0)));
  return sizes.reduce((sum, size) => sum + size, 0);
}

export class WorkerRepositories {
  readonly #caches: string;
  readonly #jobs: string;
  readonly #active = new Map<string, Job>();
  readonly #tails = new Map<string, Promise<unknown>>();

  private constructor(root: string) {
    this.#caches = path.join(root, "repositories");
    this.#jobs = path.join(root, "jobs");
  }

  /** Opens the folder; jobs of an earlier process are gone with it, the caches stay. */
  static async open(root: string): Promise<WorkerRepositories> {
    const repositories = new WorkerRepositories(root);
    await removeTree(repositories.#jobs);
    for (const directory of [repositories.#caches, repositories.#jobs]) await mkdir(directory, { recursive: true, mode: 0o700 });
    return repositories;
  }

  /** The newest commits the cache of a repository holds. */
  async have(repository: string): Promise<string[]> {
    const cache = this.#cache(repository);
    if (!(await stat(cache).catch(() => null))) return [];
    const git = await transferGit(cache);
    return (await git(["for-each-ref", "--sort=-creatordate", `--count=${MAX_HAVE}`, "--format=%(objectname)", "refs/conveyor/kept"])).split("\n").filter(Boolean);
  }

  haveFor(id: string): Promise<string[]> {
    return this.have(this.#job(id).repository);
  }

  /** Makes a job's folder from the cache and the bundle that completes it; returns the folder. */
  async start(id: string, repository: string, code: SentCode, bundle: string | null): Promise<string> {
    if (!TRANSFER_ID.test(id) || this.#active.has(id)) throw new CodeTransferError(`job ${id} cannot start here`);
    const job: Job = { repository, code, directory: path.join(this.#jobs, id) };
    this.#active.set(id, job);
    const workspace = path.join(job.directory, "workspace");
    try {
      await this.#exclusive(repository, async () => {
        const cache = this.#cache(repository);
        await mkdir(cache, { recursive: true });
        const git = await transferGit(cache);
        await git(["init", "--quiet", "--bare", "--template="]);
        if (bundle) await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", bundle, `+refs/conveyor/transfer/${id}/*:refs/conveyor/transfer/${id}/*`]);
        // Kept for the next job; the snapshot is only this job's.
        for (const commit of [code.head, code.base.commit, code.published]) if (commit) await git(["update-ref", `refs/conveyor/kept/${commit}`, commit]);
        await utimes(cache, new Date(), new Date());
      });
      await mkdir(job.directory);
      await createJobRepository({ workspace, gitDir: this.#cache(repository), code });
      return workspace;
    } catch (error) {
      await this.finish(id);
      throw error;
    }
  }

  /** The working folder of a job whose code arrived. */
  workspace(id: string): string {
    return path.join(this.#job(id).directory, "workspace");
  }

  #job(id: string): Job {
    const job = this.#active.get(id);
    if (!job) throw new CodeTransferError(`the code of job ${id} is not here`);
    return job;
  }

  /** Adds commits of origin for a job that already runs, whose repository borrows them; returns the refs it does not have yet. */
  async addOrigin(id: string, origin: OriginRefs, bundle: string | null): Promise<OriginRef[]> {
    const job = this.#job(id);
    await this.#exclusive(job.repository, async () => {
      const git = await transferGit(this.#cache(job.repository));
      if (bundle) await git(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", bundle, `+refs/conveyor/transfer/${id}/*:refs/conveyor/transfer/${id}/*`]);
      for (const commit of [origin.base.commit, origin.published]) if (commit) await git(["update-ref", `refs/conveyor/kept/${commit}`, commit]);
    });
    const branches: [string, string | null][] = [[origin.base.branch, origin.base.commit], [job.code.branch, origin.published]];
    return branches.flatMap(([branch, commit]) => (commit ? [{ ref: `refs/remotes/origin/${branch}`, commit }] : []));
  }

  /** The commits a job's repository borrows; they must stay readable where the job runs. */
  objects(id: string): string {
    return path.join(this.#cache(this.#job(id).repository), "objects");
  }

  /** Packs the commits a job made, without those of `have`, and with `files` also what it left uncommitted. */
  async pack(id: string, { have, files, scratch }: { have: readonly string[]; files: boolean; scratch: string }): Promise<{ code: ReturnedCode; bundle: string | null }> {
    const job = this.#job(id);
    return this.#exclusive(job.repository, () => packResult({
      id, workspace: path.join(job.directory, "workspace"), gitDir: this.#cache(job.repository), branch: job.code.branch,
      have: [job.code.head, job.code.base.commit, ...have], files, scratch,
    }));
  }

  /** Removes a job's folder. */
  async finish(id: string): Promise<void> {
    const job = this.#active.get(id);
    if (!job) return;
    await removeTree(job.directory);
    await this.#exclusive(job.repository, async () => {
      const git = await transferGit(this.#cache(job.repository));
      for (const name of (await git(["for-each-ref", "--format=%(refname)", `refs/conveyor/transfer/${id}`])).split("\n").filter(Boolean)) await git(["update-ref", "-d", name]);
    });
    this.#active.delete(id);
  }

  /** Forgets every repository but these, for example one that was offboarded; one that a job uses stays until later. */
  async keepOnly(repositories: readonly string[]): Promise<void> {
    const kept = new Set(repositories.map((repository) => path.basename(this.#cache(repository))));
    for (const name of await readdir(this.#caches)) {
      if (kept.has(name)) continue;
      await this.#serial(name, async () => {
        if (!this.#inUse(path.join(this.#caches, name))) await removeTree(path.join(this.#caches, name));
      });
    }
  }

  /** Removes the caches no job used for `maxAgeMs`, then the longest unused ones until the rest fit in `maxBytes`. */
  async prune(limits: { maxBytes: number; maxAgeMs: number }): Promise<void> {
    const caches = await Promise.all((await readdir(this.#caches)).map(async (name) => {
      const directory = path.join(this.#caches, name);
      return { name, directory, usedAt: (await stat(directory)).mtimeMs, bytes: await sizeOf(directory) };
    }));
    let total = caches.reduce((sum, cache) => sum + cache.bytes, 0);
    for (const cache of caches.sort((left, right) => left.usedAt - right.usedAt)) {
      if (Date.now() - cache.usedAt <= limits.maxAgeMs && total <= limits.maxBytes) continue;
      await this.#serial(cache.name, async () => {
        if (this.#inUse(cache.directory)) return;
        await removeTree(cache.directory);
        total -= cache.bytes;
      });
    }
  }

  #inUse(cache: string): boolean {
    return [...this.#active.values()].some((job) => this.#cache(job.repository) === cache);
  }

  /** A repository's id is a name from elsewhere, so only its hash becomes a path. */
  #cache(repository: string): string {
    return path.join(this.#caches, createHash("sha256").update(repository).digest("hex").slice(0, 32));
  }

  #exclusive<T>(repository: string, operation: () => Promise<T>): Promise<T> {
    return this.#serial(path.basename(this.#cache(repository)), operation);
  }

  /** One operation at a time per cache, so a cache is never removed while a job is taken from it. */
  #serial<T>(cache: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.#tails.get(cache) ?? Promise.resolve()).then(operation, operation);
    this.#tails.set(cache, result.catch(() => {}));
    return result;
  }
}

