// `change.qualityPassed`: an opt-in gate check that reads the head-bound CI quality report and
// fails with implementation feedback when the report is missing, ambiguous, unusable or has failed
// checks. It is read-only: the repository defines the rules; the report's statuses decide.

import { classifyRuns } from "../app/ci-gate";
import type { CiChange, CiProvider } from "../app/ci-provider";
import { readQualityEvidence, type QualityReport } from "../app/ci-quality-report";
import type { CodeHost } from "../codehost/types";
import { changeTopic, ciTopic } from "../events/topics";
import type { JournalStore } from "../db/ports";
import type { ChangeContext } from "./context";
import { defineGroup, fail, InfrastructureError, pass, pending, type TaskArgs, type TaskDefinition } from "./contract";
import type { TaskDeps } from "./deps";

/** What the check uses: the repository's CI configuration, provider and gate marks, and the code host's authoritative head read. */
export type ChangeQualityDeps = Pick<TaskDeps, "config" | "repository" | "issueId" | "clock"> & {
  store: Pick<JournalStore, "executions">;
  codeHost?: Pick<CodeHost, "listChangedPaths"> | null;
  ci?: Pick<NonNullable<TaskDeps["ci"]>, "provider">;
};

const NO_CHANGE = "No change request exists yet";
const NOT_CONFIGURED = "Skipped: no quality report is configured for this repository";
/** Violations shown for each failed check. */
const MAX_VIOLATIONS_SHOWN = 20;
/**
 * Upper bound, in UTF-8 bytes, of a failure message. The message is copied into the next attempt's
 * feedback and context, which share a 64 KiB budget, so it stays well inside it.
 */
const MAX_MESSAGE_BYTES = 32_000;
/** Share of that budget the failed checks' identities and summaries may use; violations get the rest. */
const HEAD_SHARE = 0.75;
/** Bytes kept free per failed check for its `... and N more violations omitted` line and newline. */
const OMITTED_RESERVE = 48;
/** Matched paths listed in an ambiguity diagnostic, and the longest shown path. */
const MAX_PATHS_SHOWN = 5;
const MAX_PATH_SHOWN = 200;
const MAX_REASON = 600;
/** The same registration window `ci.passed` applies, so a head whose checks have not registered yet is not settled. */
const SETTLE_MS = 30_000;

type FailedCheck = QualityReport["checks"][number];

const byteLength = (text: string) => Buffer.byteLength(text);

/** Cuts text to at most `bytes` UTF-8 bytes without splitting a character; marks the cut. */
function cut(text: string, bytes: number): string {
  if (byteLength(text) <= bytes) return text;
  const marker = "…";
  const room = Math.max(0, bytes - byteLength(marker));
  const kept = Buffer.from(text).subarray(0, room).toString("utf8").replace(/\uFFFD+$/, "");
  return room === 0 ? "" : `${kept}${marker}`;
}

function waitFor(address: string, change: ChangeContext, head: string | null, after?: number) {
  const topics = [...(head === null ? [] : [ciTopic(address, head)]), ...(change.ref.number !== null ? [changeTopic(address, change.ref.number)] : [])];
  return { waitFor: { topics, kind: "ci" as const }, ...(after === undefined ? {} : { after }) };
}

function violationLine(violation: FailedCheck["violations"][number]): string {
  return `${violation.file}${violation.line === undefined ? "" : `:${violation.line}`} ${violation.message}`;
}

/** Shares `budget` among the sizes: a size below the fair share keeps all of it, the rest split what is left. */
function allowances(sizes: number[], budget: number): number[] {
  const result = sizes.map(() => 0);
  let left = budget;
  const order = sizes.map((size, index) => index).sort((a, b) => sizes[a]! - sizes[b]!);
  order.forEach((index, position) => {
    const share = Math.floor(left / (order.length - position));
    result[index] = Math.min(sizes[index]!, share);
    left -= result[index]!;
  });
  return result;
}

/**
 * Every failed check keeps its id and title; long summaries are cut to a fair share of the budget and
 * violations are shed, in report order, to stay within the bound. Up to 20 violations show per check.
 */
function failedChecksMessage(failed: FailedCheck[]): string {
  const header = `The quality report for the current head has ${failed.length} failed ${failed.length === 1 ? "check" : "checks"}:`;
  const room = MAX_MESSAGE_BYTES - byteLength(header) - failed.length * (1 + OMITTED_RESERVE);
  const full = failed.map((check) => byteLength(`- ${check.id} (${check.title}): ${check.summary}`) + 1);
  const shares = allowances(full, Math.floor(room * HEAD_SHARE));
  const heads = failed.map((check, index) => {
    const line = `- ${check.id} (${check.title}): ${check.summary}`;
    return shares[index]! >= full[index]! - 1 ? line : cut(line, shares[index]! - 1);
  });
  let budget = room - heads.reduce((sum, head) => sum + byteLength(head), 0);
  const blocks = failed.map((check, index) => {
    const lines: string[] = [];
    for (const violation of check.violations.slice(0, MAX_VIOLATIONS_SHOWN)) {
      const line = `    ${violationLine(violation)}`;
      if (byteLength(line) + 1 > budget) break;
      budget -= byteLength(line) + 1;
      lines.push(line);
    }
    const omitted = check.violations.length - lines.length;
    if (omitted > 0) lines.push(`    ... and ${omitted} more ${omitted === 1 ? "violation" : "violations"} omitted`);
    return [heads[index]!, ...lines].join("\n");
  });
  return [header, ...blocks].join("\n");
}

/** The reader's reason without anything the report supplied: quoted ids and key names are dropped, the rule stays. */
function ruleOf(reason: string): string {
  return cut(
    reason
      .replace(/unrecognized key .*?(?=[;)]|$)/g, "unrecognized key (name omitted)")
      .replace(/duplicate check id ".*?"/g, "duplicate check id")
      .replace(/check ".*?" has more than/g, "a check has more than"),
    MAX_REASON,
  );
}

function unusableMessage(reason: string): string {
  const match = /^Quality report in artifact "(.*?)" path "(.*)" is unusable: (.*)$/s.exec(reason);
  return match ? `Quality report in artifact "${cut(match[1]!, MAX_PATH_SHOWN)}" path "${cut(match[2]!, MAX_PATH_SHOWN)}" is unusable: ${ruleOf(match[3]!)}` : cut(reason, MAX_REASON);
}

const qualityPassed: TaskDefinition<unknown, unknown, ChangeQualityDeps> = {
  name: "change.qualityPassed",
  kind: "check",
  description: "Gate check of the packaged `quality` stage, for repositories with a `ci.quality` locator and CI enabled (required or advisory). Waits until the current head's CI has registered and settled (unrelated advisory checks need not be green), then reads the head-bound quality report: a missing, ambiguous or unusable report fails, as does a report with a failed check; the failure lists each failed check by id, title and summary with up to 20 violations as `file:line message` (`file message` without a line), within a bounded message. Passes when the locator is absent or CI is disabled. A passing gate records the `qualityPassed` checkpoint for the head, which `change.merge` requires to match the live head. The outcome otherwise travels the ordinary gate result path.",
  observesExternal: true,
  // CI is read inside the check, after the opt-out: an implicit `ci.load` would call the provider even where nothing is configured.
  reads: ["change"],
  writes: [],
  invalidates: [],
  // The head the quality gate passed for: `change.merge` refuses any other head, so a head that replaced it (advisory CI included) must pass quality again.
  checkpoint: { name: "qualityPassed", scope: "gate" },
  defaultWait: { timeoutMs: 3 * 3_600_000, pollMs: 60_000 },
  async run({ context, deps }: TaskArgs<unknown, unknown, ChangeQualityDeps>) {
    const settings = deps.config.repositories[deps.repository.id]?.ci;
    const locator = settings?.quality;
    if (!locator || settings.mode === "disabled" || context.repository?.ciMode === "disabled") return pass({ message: NOT_CONFIGURED });
    const change = context.change;
    if (!change) return fail(NO_CHANGE);
    const address = deps.repository.address;
    const head = change.headSha;
    const host = deps.codeHost;
    if (!host) throw new Error(`no code host configured for ${deps.issueId}`);
    const provider = deps.ci?.provider();
    if (!provider) throw new InfrastructureError(`No CI provider is available to read the quality report of ${deps.repository.id}`);
    const target: CiChange = { repository: address, changeId: String(change.ref.number ?? change.ref.id), url: change.url };

    const observedAt = (deps.clock ?? (() => new Date()))();
    const marks = deps.store.executions();
    const firstSeenAt = marks.markCi(deps.issueId, head, "first-seen", "", observedAt.toISOString()).at;
    const ignored = new Set(settings.ignoreChecks ?? []);
    const rerunIds = new Set(marks.ciMarks(deps.issueId, head, "rerun-id"));
    const listed = (await provider.list(target, head)).filter((run) => !ignored.has(run.name));
    const runs: Awaited<ReturnType<CiProvider["list"]>> = listed.map((run) => (run.state === "cancelled" && rerunIds.has(run.id) ? { ...run, state: "running" as const } : run));
    const awaitingStart = marks.ciMarks(deps.issueId, head, "started").filter((name) => !runs.some((run) => run.name === name && run.state !== "skipped"));
    const { running } = classifyRuns(runs, () => false);
    const waitingOn = [...awaitingStart.map((name) => `${name} to start`), ...running.map((run) => run.name)];
    const elapsedMs = observedAt.getTime() - Date.parse(firstSeenAt);
    if (waitingOn.length > 0 || elapsedMs < SETTLE_MS) {
      return pending(`Waiting for CI at ${head} before reading the quality report: ${waitingOn.join(", ") || "checks to register"}.`, waitFor(address, change, head, waitingOn.length === 0 ? Math.ceil(SETTLE_MS - elapsedMs) : undefined));
    }

    // The authoritative head read (never the read cache): a head that moved is waited for, whatever was found.
    const currentHead = async (): Promise<boolean> => {
      let result;
      try {
        result = await host.listChangedPaths({ address, id: change.ref.id, expectedHeadSha: head });
      } catch (error) {
        if (error instanceof InfrastructureError) throw error;
        throw new InfrastructureError(`The current head of the change could not be read: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      if (result.available) return true;
      if (result.reason === "head-moved") return false;
      throw new InfrastructureError(`The current head of the change could not be verified (${result.reason})`);
    };
    const moved = () => pending(`Change head moved from ${head}; waiting for CI for the replacement head`, waitFor(address, change, null));
    if (!(await currentHead())) return moved();
    const evidence = await readQualityEvidence(provider, target, head, runs, locator);
    if (!(await currentHead())) return moved();
    switch (evidence.kind) {
      case "none":
        return fail(`No quality report matched artifact "${locator.artifact}" and path "${locator.path}" for CI head ${head}`);
      case "multiple": {
        const shown = evidence.paths.slice(0, MAX_PATHS_SHOWN).map((path) => cut(path, MAX_PATH_SHOWN)).join(", ");
        const omitted = evidence.count - Math.min(evidence.paths.length, MAX_PATHS_SHOWN);
        return fail(`The quality report is ambiguous: ${evidence.count} files matched artifact "${locator.artifact}" and path "${locator.path}": ${shown}${omitted > 0 ? ` and ${omitted} more omitted` : ""}. Make exactly one file match.`);
      }
      case "unusable":
        return fail(unusableMessage(evidence.reason));
      case "valid": {
        const failed = evidence.report.checks.filter((check) => check.status === "fail");
        return failed.length === 0 ? pass({ checks: evidence.report.checks.length, headSha: head }) : fail(failedChecksMessage(failed));
      }
    }
  },
};

export const qualityGroup = defineGroup<ChangeQualityDeps>("change", [qualityPassed]);
