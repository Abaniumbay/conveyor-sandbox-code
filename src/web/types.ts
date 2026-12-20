export type IssueTone = "active" | "success" | "warning" | "danger" | "muted";

export interface IssueRelationViewModel {
  id: string;
  repository: string;
  number: number;
  title: string;
  url: string | null;
  satisfied: boolean;
  /** A parent's child only: its station on the line (Backlog, each stage, Done). */
  station?: { index: number; count: number; name: string };
  /** A child or a dependency that is not finished: its andon signal, and its state in words ("Blocked"). */
  signal?: "run" | "wait" | "stop";
  state?: string;
}

export interface IssueWaitingViewModel {
  /** Waiting is a future gate poll; queued is runnable work held by capacity. */
  kind: "waiting" | "queued";
  reason: string;
  since: string;
  nextCheckAt: string | null;
  deadline: string | null;
}

/** A server-ready issue card with lightweight hierarchy references. */
export interface IssueTodosViewModel {
  finished: number;
  total: number;
  skipped: number;
  /** The item in progress, or else the next pending one; null when every item is terminal. */
  current: string | null;
  items: ReadonlyArray<{ id: string; text: string; status: "pending" | "in_progress" | "done" | "skipped"; note?: string }>;
}

export interface IssueCriterionViewModel {
  id: string;
  text: string;
  approved: boolean;
  manual: boolean;
  tests: readonly IssueCriterionTestViewModel[];
}

/** The recorded test plan shown beside an item's criteria. */
export interface IssueTestPlanViewModel {
  cases: ReadonlyArray<{ id: string; criterionId: string; kind: string; proves: string }>;
  constraints: { mustNotTouch: readonly string[]; reuse: readonly string[]; redLines: readonly string[] };
}

/** A test linked to an item acceptance criterion by recorded delivery evidence. */
export interface IssueCriterionTestViewModel {
  name: string;
  file: string;
  line: number | null;
  description: string | null;
  sourceUrl: string | null;
}

/** A configured entry or exit gate, Follow-ups acknowledgement, or board approval shown for this item. */
export interface ManualGateViewModel {
  stageId: string;
  gateId: string | null;
  kind: "board" | "entry" | "configured" | "follow-up";
  /** Human-authored post-delivery work, present for a waiting Follow-ups acknowledgement. */
  notes?: readonly string[];
  /** The change head a protected-path gate waits on; the approval form submits it back. */
  headSha?: string;
  required: boolean;
  waiting: boolean;
  approvedBy: string | null;
  approvedAt: string | null;
}

export type { IndicatorViewModel } from "../app/indicators";
import type { IndicatorViewModel } from "../app/indicators";

/** The current board position shown in an item's detail header. */
export interface IssueStageBadgeViewModel {
  name: string;
  icon: string | null;
}

export interface IssueCardViewModel {
  id: string;
  repository: string;
  /** The repository is paused even if an in-flight run is still completing. */
  repositoryPaused: boolean;
  /** One-based palette slot assigned by repository configuration order. */
  repositoryColor: number;
  number: number;
  title: string;
  url: string | null;
  state: string;
  labels: readonly string[];
  /** The GitHub issue type, when the owner defines types and one is set. */
  issueType: string | null;
  /** The repository-configured organization issue-field values that are set, in configuration order. */
  issueFields: ReadonlyArray<{ name: string; value: string }>;
  acceptanceCriteria: readonly IssueCriterionViewModel[];
  /** The recorded test plan; null or absent when none exists. */
  testPlan?: IssueTestPlanViewModel | null;
  /** Current and future native exit gates; absent on older API payloads. */
  manualGates?: readonly ManualGateViewModel[];
  /** Request token copied into superuser forms rendered from this card. */
  csrfToken?: string;
  /** The item's todo list, kept by Conveyor; null until one is written. */
  todos: IssueTodosViewModel | null;
  /** The stage the item is in. */
  stage?: string | null;
  /** The user-facing stage label, which can differ from the stored stage in Backlog and Done. */
  stageBadge?: IssueStageBadgeViewModel;
  /** Agents configured for this item's own pipeline stage, for board search metadata. */
  searchActors?: readonly StageActorViewModel[];
  /** Stored status indicators (CI first); rendered by one shared component on the card and in the details. */
  indicators: readonly IndicatorViewModel[];
  activity: string | null;
  reason: string | null;
  cost: string | null;
  duration: string | null;
  stateChangedAt: string | null;
  waiting: IssueWaitingViewModel | null;
  blocked: boolean;
  inconsistent: boolean;
  closable: boolean;
  noSplit: boolean;
  tone: IssueTone;
  parent: IssueRelationViewModel | null;
  /** A child only: how many of its parent's children are done. */
  parentProgress?: { done: number; total: number } | null;
  children: readonly IssueRelationViewModel[];
  dependencies: readonly IssueRelationViewModel[];
  working: boolean;
  /** True for stopped states and any item surfaced in Needs you. */
  needsAttention: boolean;
  retryable: boolean;
  /** Destination stage for a configured cross-stage retry. */
  retryTargetStage?: string | null;
  /** The item is paused: its enrollment label was removed and its stage is kept. */
  paused: boolean;
  /** A running or queued item can be paused by removing its enrollment label. */
  pausable: boolean;
  /** A paused item can restore its enrollment label. */
  resumable: boolean;
  /** A stopped parent can clear its stop and keep waiting for independently running children. */
  resumableRollup: boolean;
  /** A stopped roll-up parent explains that its children continue independently. */
  stoppedRollup: boolean;
  /** The Operator's summary of the item's current stop; null when none was recorded for this stop. */
  stopSummary?: string | null;
  /** The first line of the recorded stop reason, cut to the summary limit; shown when there is no summary. */
  stopHeadline?: string | null;
}

export interface ActiveRunViewModel {
  id: string;
  issueId: string;
  repository: string;
  repositoryColor: number;
  issueNumber: number;
  issueTitle: string;
  stageId: string;
  kind: string;
  startedAt: string;
}

export interface IssueRunEventViewModel {
  sequence: number;
  type: string;
  payload: unknown;
  createdAt: string;
}

export interface IssueRunViewModel {
  id: string;
  stageId: string;
  attempt: number;
  kind: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  result: unknown | null;
  events: readonly IssueRunEventViewModel[];
  nextEventBefore: number | null;
}

export interface IssueActivityViewModel {
  issueId: string;
  runs: readonly IssueRunViewModel[];
  nextRunBefore: string | null;
}

export interface IssueRunEventsViewModel {
  issueId: string;
  runId: string;
  events: readonly IssueRunEventViewModel[];
  nextEventBefore: number | null;
}

export interface FilesystemStatusViewModel {
  available: boolean;
  usedBytes?: number;
  totalBytes?: number;
  availableBytes?: number;
  /** This location has the same capacity as the configured artifacts directory. */
  sharesFilesystemWithArtifacts?: boolean;
}

export interface SystemStatusViewModel {
  memory: { usedBytes: number; totalBytes: number; processBytes: number };
  disk: FilesystemStatusViewModel;
  storage: {
    artifacts: FilesystemStatusViewModel;
    temporaryDirectory: FilesystemStatusViewModel;
    workspaceScratch: FilesystemStatusViewModel;
  };
  uptimeSeconds: number;
}

export interface IssueConversationMessageViewModel {
  id: number;
  stageId: string | null;
  actorType: string;
  actorId: string;
  actorName: string;
  actorAvatar?: string | null;
  actorTitle: string | null;
  message: string;
  createdAt: string;
}

export interface IssueConversationViewModel {
  issueId: string;
  messages: readonly IssueConversationMessageViewModel[];
}

export interface IssueJourneyTransitionViewModel {
  id: string;
  fromStage: string | null;
  toStage: string | null;
  kind: string;
  status: string;
  resultStatus: string | null;
  reason: string | null;
  requiredFixes: readonly string[];
  actor: string;
  createdAt: string;
  completedAt: string | null;
}

export interface SkippedReviewViewModel {
  author: string | null;
  url: string;
  skippedAt: string;
  active: boolean;
}

/** A stored review finding as the issue inspector lists it; `type` is the fixed taxonomy value. */
export interface FindingViewModel {
  id: string;
  type: string;
  state: string;
  author: string;
  location: string | null;
  url: string;
  summary: string;
  /** Who dismissed the finding and why; absent unless it is dismissed. */
  dismissal?: { actor: string; reason: string };
}

export interface IssueJourneyViewModel {
  issueId: string;
  now: {
    stage: string | null;
    state: string;
    reason: string | null;
    since: string | null;
  };
  transitions: readonly IssueJourneyTransitionViewModel[];
  /** The item's latest steps that ran on workers, the newest first. */
  workerJobs: readonly { id: string; worker: string; stageId: string; stepId: string; startedAt: string; finishedAt: string | null; lost: boolean }[];
  skippedReviews: readonly SkippedReviewViewModel[];
  findings: readonly FindingViewModel[];
}

export interface StageActorViewModel {
  type: "agent" | "script";
  name: string;
  title: string | null;
}

export interface StageColumnViewModel {
  id: string;
  name: string;
  /** The stage's configured description, shown in its information dialog. */
  description?: string | null;
  /** The stage's configured emoji, shown beside its name. */
  icon?: string | null;
  actors: readonly StageActorViewModel[];
  cost: string | null;
  totalIssues: number;
  page: number;
  totalPages: number;
  issues: readonly IssueCardViewModel[];
}

export interface DashboardPageSelection {
  view: DashboardView;
  /** Configured repository selected by the repository detail page, if any. */
  repositoryId?: string | null;
  column: string | null;
  page: number;
  doneLimit: number;
  runId: string | null;
  issueId: string | null;
  /** Dashboard repository filters, also understood by the server for no-JS forms. */
  repositoryIds?: readonly string[];
  q?: string;
  state?: string | null;
  /** Graph stage filter. */
  graphStage?: string | null;
  /** Recent page event categories; an empty list means its non-roll-up default. */
  recentTypes?: readonly RecentActivityType[];
  recentCursor?: { occurredAt: string; id: string | null } | null;
}

export type DashboardView = "board" | "graph" | "recent" | "attention" | "agent" | "team" | "reports" | "repositories" | "repository" | "about" | "accounts" | "profile" | "notifications";

/** An item in the relationship graph. Context nodes are non-current items reached from a current item. */
export interface GraphNodeViewModel {
  id: string;
  /** The stage id behind `stage`, for filtering by stage. */
  stageId?: string | null;
  repository: string;
  repositoryColor: number;
  number: number;
  title: string;
  state: string;
  stage: string | null;
  context: boolean;
  signal: "run" | "wait" | "stop" | null;
}

export interface GraphRelationshipViewModel {
  /** Parent-to-child links point from parent to child; dependency links point from prerequisite to waiting item. */
  kind: "parent-child" | "dependency";
  from: string;
  to: string;
  /** Dependency state; family links have no completion state. */
  status: "satisfied" | "outstanding" | "stopped" | null;
}

export interface GraphViewModel {
  nodes: readonly GraphNodeViewModel[];
  relationships: readonly GraphRelationshipViewModel[];
}

export interface GraphFiltersViewModel {
  repositories: readonly string[];
  stage: string | null;
  stages: readonly { id: string; name: string }[];
}

export type RecentActivityType = "done" | "stopped" | "sent-back" | "moved-forward" | "new" | "resumed" | "rollup";

export interface RecentActivityEventViewModel {
  id: string;
  occurredAt: string;
  type: RecentActivityType;
  repository: string;
  repositoryColor: number;
  issueNumber: number;
  issueTitle: string;
  issueUrl: string;
  fromStage: string | null;
  toStage: string | null;
  reason: string | null;
}

export interface RecentActivityViewModel {
  types: readonly RecentActivityType[];
  repositoryIds: readonly string[];
  events: readonly RecentActivityEventViewModel[];
  nextCursor: { occurredAt: string; id: string | null } | null;
  rangeStartedAt: string | null;
}

export interface RepositoryDashboardItem {
  number: number;
  title: string;
  stage: string | null;
  state: "Running" | "Queued" | "Waiting" | "Needs you" | "Blocked";
}

export interface RepositorySkippedReviewItemViewModel {
  number: number;
  title: string;
  count: number;
}

export interface RepositoryDashboardSummary {
  id: string;
  address: string;
  addressUrl: string | null;
  color: number;
  health: "healthy" | "starting" | "degraded";
  startup?: "waiting" | "onboarding" | "reconciling" | null;
  error: string | null;
  errorSummary: string | null;
  lastReconciledAt: string | null;
  pause?: { actor: string; pausedAt: string; reason: string | null } | null;
  backlog: number;
  stages: readonly { id: string; name: string; count: number }[];
  done: number;
  items: readonly RepositoryDashboardItem[];
  deliveries: readonly { number: number; title: string; deliveredAt: string }[];
  skippedReviewItems: readonly RepositorySkippedReviewItemViewModel[];
  capacity: { busy: number; slots: number };
  setup: {
    pipeline: string;
    baseBranch: string;
    itemProvider: string;
    itemSync: "webhook" | "polling";
    /** For webhook sync: whether deliveries arrive, so waits rely on them; null while polling. */
    webhooks: "healthy" | "unhealthy" | null;
    /** GitHub requests made for this repository in the last hour, as "source count" pairs, busiest first. */
    githubCalls: { total: number; bySource: ReadonlyArray<{ source: string; count: number }> };
    ciProvider: string | null;
    ciMode: "required" | "advisory" | "disabled";
    systemLabels: readonly string[];
  };
  trust: {
    visibility: "public" | "private" | "unknown";
    checkedAt: string | null;
    warning: string | null;
    permissionThreshold: string;
    extraTrustedLogins: readonly string[];
    ignoredInputCategories: readonly string[];
  };
  report30d: { delivered: number; inputTokens: number; outputTokens: number; agentMs: number };
}

export interface RestrictedRepositoryDashboardSummary {
  id: string;
  folder: string;
  agentEgressHosts: readonly string[];
}

export interface DashboardAccountViewModel {
  id: string;
  username: string;
  role: "superuser" | "user";
  avatar: string;
}

export interface NotificationPreferencesViewModel {
  questions: boolean;
  stopped: boolean;
  done: boolean;
}

export interface SteeringEventViewModel {
  sequence: number;
  type: string;
  text: string;
  createdAt: string;
}

export interface SteeringRunViewModel {
  id: string;
  status: string;
  startedAt: string;
  finishedAt: string | null;
  events: readonly SteeringEventViewModel[];
}

export interface SteeringViewModel {
  enabled: boolean;
  agent: string | null;
  selected: SteeringRunViewModel | null;
  recent: readonly { id: string; status: string; startedAt: string }[];
}

export interface QuestionViewModel {
  id: string;
  issueId: string;
  repository: string;
  /** One-based palette slot assigned by repository configuration order. */
  repositoryColor: number;
  issueNumber: number;
  issueTitle: string;
  prompt: string;
  reason: string;
  options: readonly { id: string; label: string; description?: string }[];
  allowFreeText: boolean;
  answerError?: string | null;
}

export interface DashboardViewModel {
  title: string;
  project: string;
  totalUsage: string;
  harnessUsage: readonly HarnessQuotaViewModel[];
  /** The machines that joined as workers; absent without a worker endpoint. */
  workers?: readonly WorkerViewModel[];
  /** How many workers are connected and how many slots are in use; present with `workers`. */
  workerCapacity?: WorkerCapacityViewModel;
  /** Admission is paused while this service drains; null when it admits new work. */
  draining: {
    reason: string;
    upgrade: { version: string; releaseUrl: string } | null;
  } | null;
  updatedAt: string;
  revision: string;
  view: DashboardView;
  repositoryId: string | null;
  boardFilters?: { repositories: readonly string[]; q: string; state: string | null };
  graphFilters?: GraphFiltersViewModel;
  recent?: RecentActivityViewModel;
  /** Reconciled workflow items and their one-hop relationship context. */
  graph: GraphViewModel;
  counts: { board: number; attention: number };
  activeWork: {
    runnerCount: number;
    runnerCapacity: number;
    runs: readonly ActiveRunViewModel[];
  };
  stages: readonly StageColumnViewModel[];
  backlog: readonly IssueCardViewModel[];
  done: StageColumnViewModel;
  attention: StageColumnViewModel;
  questions: readonly QuestionViewModel[];
  needsYou: readonly IssueCardViewModel[];
  systemWarnings: readonly string[];
  /** Durable, provider-free repository summaries used by Board and repository views. */
  repositories: readonly RepositoryDashboardSummary[];
  /** Rendered only for a superuser on repository details. */
  restrictedRepositories: readonly RestrictedRepositoryDashboardSummary[];
  steering: SteeringViewModel;
  selectedIssue: IssueCardViewModel | null;
  /** Read-only agent profiles, loaded only for the team view. */
  team?: readonly AgentProfileViewModel[];
  report?: ReportViewModel;
  /** Dashboard accounts, loaded only for the superuser Accounts view. */
  accounts?: readonly DashboardAccountViewModel[];
  /** Browser-push categories, loaded only for the Notifications view. */
  notifications?: NotificationPreferencesViewModel;
  csrfToken: string;
  account?: DashboardAccountViewModel;
  /** The running server's build, for About. */
  build?: { version: string; commit: string; builtAt: string | null; runtime: string };
  /** Whether the shown view's own data is still loading or could not be loaded, in the browser. */
  viewStatus?: "loading" | "failed";
}

/** Workers with presence connected or draining count as connected; so do their slots and running jobs. */
export interface WorkerCapacityViewModel {
  connectedWorkers: number;
  totalWorkers: number;
  slots: number;
  slotsInUse: number;
}

export interface WorkerViewModel {
  id: string;
  name: string;
  presence: "connected" | "draining" | "lost";
  /** When its presence last changed. */
  since: string;
  architecture: string | null;
  jobs: readonly WorkerJobViewModel[];
  slots: number | null;
  /** The configuration lets it run the steps of at least one repository. */
  accepts: boolean;
  /** An operator lets it take no new jobs. */
  drained: boolean;
}

/** A step that runs on a worker now. */
export interface WorkerJobViewModel {
  id: string;
  repository: string;
  issueNumber: number | null;
  stageId: string;
  stepId: string;
  since: string;
}

export interface HarnessQuotaViewModel {
  id: string;
  name: string;
  windows: import("../usage/quota").QuotaWindows;
}

export interface AgentSummaryViewModel {
  id: string;
  name: string;
  title: string;
}

export interface AgentUsageViewModel {
  /** Null for a role outside any pipeline, such as dashboard steering. */
  pipeline: string | null;
  stage: string | null;
  role: string;
}

export interface AgentProfileViewModel extends AgentSummaryViewModel {
  harness: string;
  model: string | null;
  effort: string | null;
  access: string;
  usage: readonly AgentUsageViewModel[];
  /** Granted MCP tool tasks grouped by task group, sorted. */
  tasks: ReadonlyArray<{ group: string; tasks: readonly string[] }>;
  /** Instruction text, or null when the file could not be read. */
  instructions: string | null;
}

export type ReportPeriod = "7d" | "30d" | "90d" | "12m" | "all";

/** Delivery totals and per-item averages over a set of items and runs. Durations in milliseconds. */
export interface ReportTotals {
  /** Items that finished their last stage in the period. */
  delivered: number;
  /** Items currently enrolled and not done. */
  inProgress: number;
  /** Runs started in the period, and how many of them did not succeed. */
  runs: number;
  failedRuns: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** Wall time of the runs started in the period. */
  agentMs: number;
  /** Averages over the delivered items, each counted over its whole life; null without delivered items. */
  avgTokensPerItem: number | null;
  avgRunsPerItem: number | null;
  avgLeadMs: number | null;
  avgAgentMs: number | null;
  avgChecksWaitMs: number | null;
  avgWaitingForYouMs: number | null;
  avgQueuedMs: number | null;
  avgReturnsPerItem: number | null;
  avgStopsPerItem: number | null;
  /** Share of delivered items that never went back to an earlier stage. */
  firstPassRate: number | null;
}

export interface ReportRepositoryRow extends ReportTotals {
  id: string;
}

export interface ReportMonthRow {
  /** YYYY-MM (UTC). */
  month: string;
  delivered: number;
  runs: number;
  tokens: number;
  agentMs: number;
  avgTokensPerItem: number | null;
  avgLeadMs: number | null;
}

export interface ReportWeekRow {
  /** UTC ISO week as `YYYY-Www`, of the delivery time. */
  week: string;
  delivered: number;
  /** Share of the week's delivered items with no return. */
  firstPassRate: number;
  avgReturnsPerItem: number;
}

export interface ReportStageRow {
  id: string;
  name: string;
  runs: number;
  failedRuns: number;
  tokens: number;
  agentMs: number;
  avgRunMs: number | null;
}

export interface ReportItemRow {
  repository: string;
  number: number;
  title: string;
  state: string;
  finishedAt: string | null;
  leadMs: number | null;
  agentMs: number;
  checksWaitMs: number;
  waitingForYouMs: number;
  runs: number;
  tokens: number;
  returns: number;
  stops: number;
}

/** A repository id, an author as stored, or a UTC ISO week (`YYYY-Www`), with its finding count. */
export interface ReportFindingCountRow { key: string; count: number }

/** `rounds` are the review rounds that raised this type; `share` is `rounds` over all rounds in scope (null when none). */
export interface ReportFindingTypeRow { type: string; findings: number; rounds: number; share: number | null }

/** Durable review findings in scope of the report's repository and period. */
export interface ReportFindings { total: number; reviewRounds: number; byType: readonly ReportFindingTypeRow[]; byRepository: readonly ReportFindingCountRow[]; byAuthor: readonly ReportFindingCountRow[]; byWeek: readonly ReportFindingCountRow[] }

export interface ReportViewModel {
  period: ReportPeriod;
  /** Start of the period (ISO), null for all time. */
  since: string | null;
  /** The drilled-into repository, or null for every repository. */
  repository: string | null;
  repositories: readonly string[];
  totals: ReportTotals;
  byRepository: readonly ReportRepositoryRow[];
  byMonth: readonly ReportMonthRow[];
  /** Delivered items per UTC ISO week of delivery, newest week first. */
  byWeek: readonly ReportWeekRow[];
  byStage: readonly ReportStageRow[];
  /** The items of the drilled-into repository with activity in the period (empty for every repository). */
  items: readonly ReportItemRow[];
  findings: ReportFindings;
  /** Done items imported without a recorded delivery; left out of every figure. */
  importedWithoutHistory: number;
  generatedAt: string;
}
