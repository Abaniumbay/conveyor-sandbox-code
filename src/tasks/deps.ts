// The dependencies the engine hands to non-check tasks of native stages. The IssueExecutor and the
// MCP dispatcher build one value per item; each task group declares the narrow part of it that its
// tasks use (`ItemTaskDeps`, `ChangeTaskDeps`, …), and src/tasks/catalogue.ts makes the compiler
// prove this value satisfies every group.

import type { CodeHost } from "../codehost/types";
import type { ConveyorConfig } from "../config/load";
import type { ConversationStore, EvidenceStore, ItemStore, JournalStore, RunLogStore } from "../db/ports";

/**
 * The storage tasks may use: items, the journal, gate evidence, run logs and conversations. Accounts,
 * the event log, the provider cache, webhook deliveries and the database handle are not theirs.
 */
export type TaskStore = ItemStore & JournalStore & EvidenceStore & RunLogStore & ConversationStore;
import type { ItemTracker } from "../source/types";
import type { GitOps } from "../workspace/git";
import type { WorkspaceLifecycleManager } from "../workspace/lifecycle";
import type { RuntimeDeliveryState, ScopedMcpFactory } from "../app/runtime";
import type { ExecutionBackend } from "../execution/types";
import type { Harness } from "../harness/types";
import type { CiProvider } from "../app/ci-provider";
import type { AgentActor } from "./agent-support";

export interface TaskDeps {
  store: TaskStore;
  config: ConveyorConfig;
  /** The item source ports the item group uses. */
  items: ItemTracker;
  repository: { id: string; address: string; folder: string; baseBranch: string };
  issueId: string;
  sourceGuidance: string;
  /** The git operations the workspace group uses. */
  git: GitOps;
  /** Creates and removes worktrees. */
  workspaces: WorkspaceLifecycleManager;
  /** The repository's code host (the change group); null when none is configured. */
  codeHost?: CodeHost | null;
  /** The CI provider (the ci group); resolved lazily so repositories with CI disabled never need one. */
  ci?: {
    provider: () => CiProvider;
    /** Advisory mode: starts the durable watch for a head (absent when no watch store is wired). */
    watchAdvisory?: (input: { itemId: string; headSha: string; stage: string; changeId: string; changeUrl: string }) => void | Promise<void>;
  };
  /** Posts a conversation message for a stage (the CI start announcement). */
  notify?: (message: string, stageId: string) => void | Promise<void>;
  /** The wall clock; tests inject a fake. */
  clock?: () => Date;
  /** Interrupts a running script (the script group passes it to the process). */
  signal?: AbortSignal;
  /** Where script steps and agent runs start their processes; absent: on this host. */
  execution?: ExecutionBackend;
  /** Leases the run-scoped MCP endpoint an agent talks to (the agent group). */
  mcp?: ScopedMcpFactory;
  /** Agent harnesses by runner type (the agent group). */
  harnesses?: Record<string, Harness>;
  /** The delivery state handed to a run's MCP context. */
  delivery?: () => Promise<RuntimeDeliveryState>;
  /** Drops the cached reads of the item's change request, if it has one (after a push GitHub did not announce). */
  forgetChange?: () => void;
  /** Set for agent tool calls: the run the call belongs to and who is calling. */
  run?: { id: string; actor: AgentActor | null };
  /**
   * Narrow system-level operations made available only to an active steering run.  Item-scoped
   * agents never receive this facade; the dispatcher also rejects these tools for item grants.
   */
  operator?: {
    /** True only for a cadence-triggered Operator run. */
    scheduled?: boolean;
    /** Set only for a stop-summary Operator run: the one item and stop it was started for. */
    stopSummary?: { itemId: string; stopId: string };
    board: () => unknown;
    findItem: (reference: string) => unknown;
    itemHistory: (input: {
      itemId: string;
      beforeRunId?: string;
      eventRunId?: string;
      beforeEventSequence?: number;
      runLimit: number;
      eventLimit: number;
    }) => unknown | Promise<unknown>;
    retry: (itemId: string, note: string) => Promise<{ status: "started" | "queued"; stageId: string }>;
    scheduledRetry?: (itemId: string, note: string, evidence: string) => Promise<{ status: "started" | "queued"; stageId: string }>;
    answerQuestion?: (questionId: string, answer: string, evidence: string) => Promise<void>;
    scheduledOutcome?: (itemId: string, reason: string) => void;
    moveBacklog: (input: { itemId: string; position: "up" | "down" | "before" | "end"; beforeItemId?: string }) => unknown;
  };
}
