// Codex keeps its login and sessions in its home (`CODEX_HOME`). Each run gets a private copy of
// what it needs, and what the run produced is synchronised back when it ends.

import { chmod, copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { readRegularFile } from "../../core/paths";
import { lendSession, returnSessions, sessionProblem, type SessionFilter } from "../../harness/sessions";
import { prepareAgentEnvironment, type Environment } from "../../isolation/environment";

/** The variable Codex finds its home in: Conveyor sets it to the run's private copy. */
export const CODEX_CONTROL_PLANE: readonly string[] = ["CODEX_HOME"];

/**
 * The environment every Codex agent process is spawned with: the run's variables, with HOME pointing
 * at the run's sanitized home under `artifactsDirectory` and CODEX_HOME at a private copy of the
 * service's Codex home inside it.
 */
export async function prepareCodexEnvironment(options: {
  artifactsDirectory: string;
  workspace: string;
  /** The run's variables; a `CODEX_HOME` among them names the service's Codex home (the runner's configDir). */
  variables?: Record<string, string> | undefined;
  parent?: Environment;
  /** A persisted session the run resumes; its record is copied into the private Codex home. */
  resumeSessionId?: string | undefined;
  /** The login is relayed from the host, so the run's home gets no copy of it (the launch writes a placeholder record). */
  routed?: boolean | undefined;
}): Promise<Record<string, string>> {
  const { resumeSessionId, routed, ...rest } = options;
  const serviceHome = serviceCodexHome(options.variables, options.parent ?? process.env);
  const env = await prepareAgentEnvironment(rest);
  // The service's Codex home holds every run's credentials and sessions. The harness gets a
  // private one inside this run's home instead; commands never receive its location (the shell
  // policy excludes CODEX_HOME) and it is deleted with the home when the run ends.
  const privateHome = path.join(env.HOME!, ".codex");
  await mkdir(privateHome, { recursive: true, mode: 0o700 });
  if (!routed) await copyIfPresent(path.join(serviceHome, "auth.json"), path.join(privateHome, "auth.json"));
  if (resumeSessionId) await lendSession(path.join(serviceHome, "sessions"), path.join(privateHome, "sessions"), codexSession(resumeSessionId));
  return { ...env, CODEX_HOME: privateHome };
}

/**
 * Returns what a run produced in its private Codex home to the service's: persisted session
 * records (so later runs can resume them) and a refreshed authentication record.
 */
export async function syncCodexHome(options: {
  privateHome: string;
  serviceHome: string;
  /** False for a routed run: its private record is a placeholder and never replaces the host's login. */
  promoteAuth?: boolean;
  /** The session the run resumed: the only one whose stored record it replaces. */
  resumeSessionId?: string | undefined;
}): Promise<void> {
  // The private home is writable by the agent, so nothing in it is trusted: only regular files are
  // read (never followed through a symlink) and only a well-formed authentication record is promoted.
  await returnSessions(path.dirname(options.privateHome), path.join(path.basename(options.privateHome), "sessions"), path.join(options.serviceHome, "sessions"), codexSession(options.resumeSessionId));
  if (options.promoteAuth === false) return;
  const updated = await readRegularFile(path.join(options.privateHome, "auth.json"));
  if (!updated || !isAuthenticationRecord(updated)) return;
  const service = path.join(options.serviceHome, "auth.json");
  const current = await readRegularFile(service);
  if (!current || !updated.equals(current)) {
    await mkdir(options.serviceHome, { recursive: true, mode: 0o700 });
    await writeFile(service, updated, { mode: 0o600 });
  }
}

/** The records of one session: Codex names each file after it. */
const codexSession = (sessionId: string | undefined): SessionFilter => (relative) => sessionId !== undefined && path.basename(relative).includes(sessionId);

export async function codexSessionProblem({ sessionId, env }: { sessionId: string; env?: Record<string, string> | undefined }): Promise<string | null> {
  return sessionProblem(path.join(serviceCodexHome(env), "sessions"), codexSession(sessionId));
}

/** The service's own Codex home: an explicit override, the inherited variable, or `~/.codex`. */
export function serviceCodexHome(overrides?: Record<string, string>, parent: Environment = process.env): string {
  const configured = overrides?.CODEX_HOME ?? parent.CODEX_HOME;
  if (configured) return configured;
  if (!parent.HOME) throw new Error("cannot locate ~/.codex: neither CODEX_HOME nor HOME is set");
  return path.join(parent.HOME, ".codex");
}

function isAuthenticationRecord(content: Buffer): boolean {
  try {
    const value = JSON.parse(content.toString("utf8")) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

async function copyIfPresent(source: string, target: string): Promise<void> {
  try {
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(source, target);
    await chmod(target, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
