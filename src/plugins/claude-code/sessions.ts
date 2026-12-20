// Where Claude Code keeps its session records: `projects/<folder>/<session>.jsonl`, and beside it a folder of the
// session's name with the records of its subagents.

import path from "node:path";

import { sessionProblem, type SessionFilter } from "../../harness/sessions";

/** The records of one session: its file and folder are named after it. */
export const claudeSession = (sessionId: string | undefined): SessionFilter => (relative) =>
  sessionId !== undefined && relative.split(path.sep).some((part) => part === sessionId || part === `${sessionId}.jsonl`);

/** The service's Claude Code directory: the runner's `configDir`, the inherited variable, or `~/.claude`. */
export function claudeConfigDirectory(variables: Record<string, string> | undefined, parent: NodeJS.ProcessEnv = process.env): string | undefined {
  return variables?.CLAUDE_CONFIG_DIR ?? parent.CLAUDE_CONFIG_DIR ?? (parent.HOME ? path.join(parent.HOME, ".claude") : undefined);
}

export async function claudeSessionProblem({ sessionId, env }: { sessionId: string; env?: Record<string, string> | undefined }): Promise<string | null> {
  const directory = claudeConfigDirectory(env);
  // Without one the run itself fails and says so.
  return directory === undefined ? null : sessionProblem(path.join(directory, "projects"), claudeSession(sessionId), (relative) => path.basename(relative) === `${sessionId}.jsonl`);
}
