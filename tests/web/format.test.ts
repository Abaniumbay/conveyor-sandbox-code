import { describe, expect, test } from "bun:test";

import { formatDuration, formatUsage, reasonSummary, workerCapacity } from "../../src/web/format";
import type { WorkerViewModel } from "../../src/web/types";

describe("formatDuration", () => {
  test("uses readable seconds, minutes, and hours", () => {
    expect(formatDuration(1_000)).toBe("1 second");
    expect(formatDuration(59_600)).toBe("1 minute");
    expect(formatDuration(90_000)).toBe("1 minute 30 seconds");
    expect(formatDuration(5_070_000)).toBe("1 hour 24 minutes 30 seconds");
  });
});

describe("formatUsage", () => {
  const usage = { runs: 444, amount: 0, unavailableRuns: 444, inputTokens: 601_222_369, outputTokens: 2_009_500, cachedTokens: 575_658_240 };

  test("shows token usage when the price is unavailable (subscription harnesses)", () => {
    expect(formatUsage(usage)).toBe("601M in (576M cached) · 2.0M out · 444 runs");
  });

  test("adds the dollar amount when it is known and keeps small numbers exact", () => {
    expect(formatUsage({ runs: 1, amount: 0.0123, unavailableRuns: 0, inputTokens: 950, outputTokens: 12_345, cachedTokens: 0 }))
      .toBe("$0.0123 · 950 in · 12K out · 1 run");
  });

  test("is empty without runs", () => {
    expect(formatUsage({ ...usage, runs: 0 })).toBeNull();
  });
});

describe("reasonSummary", () => {
  test("keeps a short one-paragraph reason as it is", () => {
    expect(reasonSummary("The agent needs the API key rotated")).toBe("The agent needs the API key rotated");
  });

  test("keeps only the first paragraph of a reason that quotes logs after it", () => {
    const reason = "The same required CI failure repeated. Another automatic retry will not fix it.\n\nFirst failure: https://example.com/pull/1 at abc1234.\n\n```\n(fail) a test\n```";
    expect(reasonSummary(reason)).toBe("The same required CI failure repeated. Another automatic retry will not fix it.");
  });

  test("cuts a long first paragraph at the limit with an ellipsis", () => {
    const summary = reasonSummary("word ".repeat(200), 100);
    expect(summary.length).toBe(100);
    expect(summary.endsWith("…")).toBe(true);
  });
});

describe("workerCapacity", () => {
  const worker = (presence: WorkerViewModel["presence"], slots: number | null, jobs: number, drained = false): WorkerViewModel => ({
    id: `${presence}-${slots}-${jobs}`, name: "w", presence, since: "2026-10-20T00:00:00Z", architecture: "arm64", slots, accepts: true, drained,
    jobs: Array.from({ length: jobs }, (_, index) => ({ id: `j${index}`, repository: "repo", issueNumber: 1, stageId: "verify", stepId: "check", since: "2026-10-20T00:00:00Z" })),
  });

  test("AC-1.1 counts connected and draining workers as connected and every worker in the total", () => {
    const result = workerCapacity([worker("connected", 1, 0), worker("connected", 1, 0), worker("draining", 1, 0), worker("lost", 1, 0)]);
    expect(result.workers).toBe(4);
    expect(result.connected).toBe(3);
  });

  test("AC-1.2 follows presence, not the drained flag", () => {
    const result = workerCapacity([worker("connected", 1, 0, true), worker("draining", 1, 0, true)]);
    expect(result.workers).toBe(2);
    expect(result.connected).toBe(2);
  });

  test("AC-2.1 sums running jobs and slots of connected and draining workers", () => {
    const result = workerCapacity([worker("connected", 2, 2), worker("draining", 3, 1)]);
    expect(result.slotsInUse).toBe(3);
    expect(result.slots).toBe(5);
  });

  test("AC-2.2 a worker without known slots adds 0 to the slot total", () => {
    const result = workerCapacity([worker("connected", 2, 1), worker("connected", null, 0)]);
    expect(result.connected).toBe(2);
    expect(result.slots).toBe(2);
    expect(result.slotsInUse).toBe(1);
  });

  test("AC-3.1 a lost worker is in the total but adds nothing else", () => {
    expect(workerCapacity([worker("connected", 2, 1), worker("lost", 4, 2)])).toEqual({ workers: 2, connected: 1, slotsInUse: 1, slots: 2 });
  });

  test("AC-3.2 when every worker is lost the counts are zero", () => {
    expect(workerCapacity([worker("lost", 2, 1), worker("lost", 3, 1)])).toEqual({ workers: 2, connected: 0, slotsInUse: 0, slots: 0 });
  });
});
