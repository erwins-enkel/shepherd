import { bindPlanForms, PlanDecisionStore, type PlanReviewSnapshot } from "./plan-decision-store";
import type { HandoffRecord } from "./provider-handoff";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import {
  effectiveRepoConfig,
  peekRepoConfigFile,
  readRepoConfigFile,
  REPO_RULE_DEFAULTS,
} from "./repo-config-file";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { redactKnownSecretValues } from "./redact";
import type { GithubCacheKind, GithubCacheRow } from "./github-read-cache";
import type { ResolvedHouseStack } from "./house-stack";
import type {
  BlockJudgeLogRow,
  Session,
  UsagePause,
  GoalState,
  SessionArchiveReason,
  SessionStatus,
  ExperimentRole,
  ReviewVerdict,
  ReviewDecision,
  CriticFinding,
  PlanGate,
  PlanEdit,
  PlanRevision,
  SpawnNotice,
  SpawnNoticeKind,
  PlanSummaryCode,
  ReviewSummaryCode,
  Recap,
  RecapSkip,
  RecapFailure,
  DiffFile,
  EgressBlock,
  Signal,
  SignalKind,
  BuildStep,
  BuildStepStatus,
  BuildQueue,
  BuildStepInput,
  EpicDraft,
  EpicDraftChild,
  EpicDraftContent,
  ReviewerSpawnRow,
  ReviewerSpawnOutcome,
  PlanDrift,
  CiConclusion,
  DeliveryFact,
  BandReading,
  MaintainRun,
  MaintainOutcome,
  AgentProvider,
  PrReview,
  PostMergeStep,
  PostMergeSteps,
  HeldReason,
  HeldTask,
  DispatchRecord,
  QuestionAnswerOutcome,
  QuestionAnswerRecord,
  DispatchOutcome,
  StandardCreateInput,
  SessionUsageRow,
  SessionUsageSnapshot,
  SessionUsageBucket,
  WindowedBucketSum,
  SessionLaunchMetadata,
  PromptBudgetDelivery,
  PromptBudgetRecord,
  EffortSwitchError,
} from "./types";
import type { VisualBlock } from "./visual-blocks";
import type { SteeringReport } from "./steering-core";
import type { StuckReport, StuckSignalRow } from "./stuck-report-core";
import { addsBlockingStep, type ManualStep } from "./manual-steps";
import type { SessionArtifact } from "./session-artifacts";
import type { PromptBlockMeasure } from "./prompt-budget";
import type {
  PromptExperimentArm,
  PromptExperimentId,
  PromptExperimentPath,
} from "./prompt-experiments";
import type { TaskAmendment } from "./task-amendments";
import { LASTING_MAX_ITEMS, type LastingConstraint } from "./lasting-constraints";
import type {
  CapRow,
  CapStore,
  CreditSnapshot,
  CreditStore,
  ModelWeekSnapshot,
  ModelWeekStore,
  WindowKey,
} from "./usage-limits";
import { DAILY_STATS_SINCE_KEY, rollupDailyStats } from "./daily-stats";
import { buildWrapped, type Wrapped } from "./wrapped";
import { dominantModel, type ResumeSignal, type SessionUsage } from "./usage";
import {
  type SandboxProfile,
  type RepoSandboxSetting,
  isRepoSandboxSetting,
  isSandboxProfile,
} from "./sandbox";
import { normalizeRepoDefaultModelSetting } from "./default-model";
import { isGhOptInPermission, type GhGrant } from "./agent-gh-env";
import type { SharedRepoGrant } from "./shared-repo-grant";
import { normalizeRepoAgentProviderSetting, type RepoAgentProviderSetting } from "./agent-provider";
import { normalizeRepoDefaultEffortSetting } from "./default-effort";
import { isEgressIncludeStandard, type EgressIncludeStandard } from "./egress-settings";
import { decodeStoredRepoPaths, type AccessTokenRow } from "./access-tokens";
import type { RemoteInstanceRow } from "./remote-instances/service";
import type { HeavyJob, HeavyJobState } from "./heavy-slot-core";
import type { RemoteDispatchOutcome, RemoteDispatchRow } from "./remote-instances/dispatch";
import {
  epicRunEnding,
  type EpicClock,
  type EpicQueueEntry,
  type EpicLanding,
  type EpicRun,
  type EpicRunEnd,
  type EpicSettings,
} from "./epic-core";
import type { EpicLandingState, EpicOutcome } from "./completed-epic";
import type { LandingManualStep } from "./epic-landing";
import { epicParentFromBranch } from "./epic-branch";
import { BOOTSTRAP_OFF, type BootstrapSessionPhase, type RepoBootstrap } from "./bootstrap";
import type { GitState, PrFeedbackItem, WorkflowJob } from "./forge/types";
import type { ResearchIssueReceipt } from "./forge/github";
import { REVIEW_FEEDBACK_PRESET_BOTS, type ReviewFeedbackMode } from "./review-feedback-core";
import {
  isPostgresMode,
  POSTGRES_SETTING,
  upgradeStockImage,
  type PostgresMode,
} from "./postgres-core";
import type {
  Schedule,
  ScheduleInput,
  ScheduleInterval,
  ScheduleLaunch,
  ScheduleOutcome,
  ScheduleRun,
} from "./schedules-core";

/** #3838: a SET clause stamping `acknowledgedAt` (its one `?`) on a succeeded row only. */
const ACK_IF_SUCCEEDED = `acknowledgedAt = CASE WHEN outcome IN ('landed', 'incremental')
  THEN COALESCE(acknowledgedAt, ?) ELSE acknowledgedAt END`;

/** One `epic_completed` row as {@link SessionStore.listEpicCompleted} reads it. */
export interface EpicCompletedRow {
  repoPath: string;
  parentIssueNumber: number;
  parentTitle: string;
  completedAt: number;
  childrenJson: string;
  landingPrNumber: number | null;
  landingPrUrl: string | null;
  landingState: EpicLandingState;
  landingAttempts: number;
  landingRebaseCount: number;
  landingRebaseDriverMisses: number;
  landingRebasePauseReason: "cap" | "conflict" | "driver" | null;
  migrationPaths: string[];
  migrationsAckedAt: number | null;
  /** #4587: the protected files that hold the landing PR's auto-land ([] = its changed files
   *  could not be listed); null = not held. */
  protectedPaths: string[] | null;
  landingRepairCount: number;
  landingRepairHead: string | null;
  landingRepairSessionId: string | null;
  landingRerunHead: string | null;
  landingRerunCount: number;
  landingRerunUnavailable: boolean;
  landingConflictReworkCount: number;
  landingConflictSince: number | null;
  landingConflictEscalatedAt: number | null;
  /** #3838: how the epic ended; null while its landing is still open. */
  outcome: EpicOutcome | null;
  /** #3838: when it succeeded; null unless `outcome` is a success. */
  succeededAt: number | null;
  /** #3838: when the operator confirmed the success; null until then. */
  acknowledgedAt: number | null;
}

/** One cached Up Next readiness score (#2535). `hash` is `readinessHash(model, item)`. */
export interface ReadinessRow {
  hash: string;
  p: number;
  model: string;
  scoredAt: number;
}

const READINESS_LOOKUP_CHUNK = 500;

/** Deep copy of `v` with every string passed through {@link redactKnownSecretValues} (#4122) —
 *  for agent-authored JSON (recap open items / blocks, plan edits) before it is persisted. */
function redactStringsDeep<T>(v: T): T {
  if (typeof v === "string") return redactKnownSecretValues(v) as T;
  if (Array.isArray(v)) return v.map((x: unknown) => redactStringsDeep(x)) as T;
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v))
      Object.defineProperty(out, k, {
        value: redactStringsDeep(x),
        enumerable: true,
        writable: true,
      });
    return out as T;
  }
  return v;
}

/** Tolerantly parse a persisted JSON column, falling back to `fallback` on any error. */
function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (typeof raw !== "string" || raw === "") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Tolerantly parse a persisted JSON array-of-strings column (never throws). */
function safeJsonArray(raw: string | null | undefined): string[] {
  const v = safeJsonParse<unknown>(raw, []);
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
}

/** Tolerantly parse a persisted JSON array-of-issue-numbers column (#2070; never throws). */
function parseStrandedChildren(raw: string | null | undefined): number[] {
  const v = safeJsonParse<unknown>(raw, []);
  return Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n)) : [];
}

const EPIC_RUN_COLUMNS =
  "repoPath, parentIssueNumber, mode, status, agentProvider, model, effort, ignoreUsageCeiling, landing, machine";

/** The stored `landing` column read back as an {@link EpicLanding}: anything but `incremental`
 *  (including a legacy row's default) is `integration`. */
function epicLandingFromColumn(v: unknown): EpicLanding {
  return v === "incremental" ? "incremental" : "integration";
}

/** An `epic_run` row as SQLite returns it: the ceiling override is a 0/1 integer. */
type EpicRunRow = Omit<EpicRun, "ignoreUsageCeiling" | "landing"> & {
  ignoreUsageCeiling: number;
  landing: string;
};

function epicRunFromRow(row: EpicRunRow): EpicRun {
  return {
    ...withEpicLanding(row),
    ignoreUsageCeiling: row.ignoreUsageCeiling === 1,
  };
}

/** Normalize an epic row read from `epic_run`/`epic_settings`/`epic_queue`: its `landing` column as
 *  an {@link EpicLanding}, and `machine` present only when one is named (absent = automatic). */
function withEpicLanding<T extends { landing?: unknown; machine?: string | null }>(
  row: T,
): T & { landing: EpicLanding } {
  const { machine, ...rest } = row;
  return {
    ...(rest as T),
    landing: epicLandingFromColumn(row.landing),
    ...(machine ? { machine } : {}),
  };
}

/** An `epic_run` row's values in column order (`updatedAt` = now). Model and effort are stored only
 *  with a provider. */
function epicRunColumns(r: EpicRun): (string | number | null)[] {
  return [
    r.repoPath,
    r.parentIssueNumber,
    r.mode,
    r.status,
    r.agentProvider ?? null,
    r.agentProvider ? (r.model ?? null) : null,
    r.agentProvider ? (r.effort ?? null) : null,
    epicRunCeilingColumn(r),
    epicLandingFromColumn(r.landing),
    r.machine ?? null,
    Date.now(),
  ];
}

/** The persisted override: only a running run may lift the ceiling, so every other write clears it. */
function epicRunCeilingColumn(r: EpicRun): 0 | 1 {
  return r.status === "running" && r.ignoreUsageCeiling ? 1 : 0;
}

const PERSISTED_GIT_KINDS = new Set<unknown>(["github", "gitea", "local"]);
const PERSISTED_PR_STATES = new Set<unknown>(["none", "open", "merged", "closed"]);
const PERSISTED_CHECK_STATES = new Set<unknown>(["none", "pending", "success", "failure"]);
const PERSISTED_MERGE_STATES = new Set<unknown>([
  "behind",
  "blocked",
  "clean",
  "dirty",
  "draft",
  "has_hooks",
  "unknown",
  "unstable",
]);
const PERSISTED_REVIEW_STATES = new Set<unknown>(["approved", "changes_requested", "commented"]);
const PERSISTED_MERGE_METHODS = new Set<unknown>(["merge", "squash", "rebase"]);

type FlatOptionalGitField = Exclude<
  keyof GitState,
  | "kind"
  | "state"
  | "checks"
  | "deployConfigured"
  | "number"
  | "latestReview"
  | "reviewerStates"
  | "reviewBlock"
  | "mergeGate"
>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/** Runs kept per (repo, job) in `ci_job_durations`, and how many of the newest feed the median. */
const CI_JOB_DURATIONS_KEPT = 20;
const CI_JOB_DURATIONS_MEDIAN_OF = 10;

function isOptionalFiniteNumber(value: unknown): boolean {
  return value === undefined || isFiniteNumber(value);
}

function isWorkflowJobArray(value: unknown): value is WorkflowJob[] {
  return (
    Array.isArray(value) &&
    value.every(
      (job) =>
        isRecord(job) &&
        typeof job.name === "string" &&
        PERSISTED_CHECK_STATES.has(job.state) &&
        (job.url === undefined || typeof job.url === "string") &&
        isOptionalFiniteNumber(job.startedAt) &&
        isOptionalFiniteNumber(job.completedAt) &&
        isOptionalFiniteNumber(job.typicalMs),
    )
  );
}

/** A persisted {@link GitState.claudeShip} (#4145): the Steward flag plus optional check states. */
function isClaudeShipSignal(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.stewardWatching === "boolean" &&
    (value.codeReview === undefined || PERSISTED_CHECK_STATES.has(value.codeReview)) &&
    (value.approvals === undefined || PERSISTED_CHECK_STATES.has(value.approvals))
  );
}

function isWebUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const FLAT_OPTIONAL_GIT_FIELDS = {
  url: isWebUrl,
  title: (value: unknown) => typeof value === "string",
  createdAt: isFiniteNumber,
  mergeable: (value: unknown) => value === null || typeof value === "boolean",
  runningChecks: isStringArray,
  jobs: isWorkflowJobArray,
  headSha: (value: unknown) => typeof value === "string",
  updatedAt: (value: unknown) => typeof value === "string",
  requestedReviewers: isStringArray,
  isDraft: (value: unknown) => typeof value === "boolean",
  isFork: (value: unknown) => typeof value === "boolean",
  authorLogin: (value: unknown) => typeof value === "string",
  mergeStateStatus: (value: unknown) => PERSISTED_MERGE_STATES.has(value),
  baseRefName: (value: unknown) => typeof value === "string",
  criticBlock: (value: unknown) => typeof value === "boolean",
  noCi: (value: unknown) => typeof value === "boolean",
  inMergeQueue: (value: unknown) => typeof value === "boolean",
  handoff: (value: unknown) => value === "reviewer" || value === "merger",
  handoffWho: (value: unknown) => typeof value === "string",
  handoffInferred: (value: unknown) => typeof value === "boolean",
  issueUrl: isWebUrl,
  mergeMethod: (value: unknown) => PERSISTED_MERGE_METHODS.has(value),
  claudeShip: isClaudeShipSignal,
} satisfies Record<FlatOptionalGitField, (value: unknown) => boolean>;

function parsePersistedLatestReview(value: unknown): GitState["latestReview"] | null {
  if (
    !isRecord(value) ||
    !PERSISTED_REVIEW_STATES.has(value.state) ||
    typeof value.author !== "string" ||
    !isFiniteNumber(value.submittedAt)
  )
    return null;
  return {
    state: value.state as NonNullable<GitState["latestReview"]>["state"],
    author: value.author,
    submittedAt: value.submittedAt,
  };
}

function parsePersistedReviewerStates(value: unknown): GitState["reviewerStates"] | null {
  if (!isRecord(value)) return null;
  const reviewers: Array<[string, NonNullable<GitState["reviewerStates"]>[string]]> = [];
  for (const [reviewer, review] of Object.entries(value)) {
    if (
      !isRecord(review) ||
      !PERSISTED_REVIEW_STATES.has(review.state) ||
      (review.latestAt !== null && !isFiniteNumber(review.latestAt))
    )
      return null;
    reviewers.push([
      reviewer,
      {
        state: review.state as NonNullable<GitState["reviewerStates"]>[string]["state"],
        latestAt: review.latestAt,
      },
    ]);
  }
  return Object.fromEntries(reviewers);
}

function parsePersistedReviewBlock(value: unknown): GitState["reviewBlock"] | null {
  if (
    !isRecord(value) ||
    typeof value.reviewer !== "string" ||
    value.state !== "changes_requested" ||
    (value.latestAt !== null && !isFiniteNumber(value.latestAt))
  )
    return null;
  return { reviewer: value.reviewer, state: "changes_requested", latestAt: value.latestAt };
}

function parsePersistedGitCore(state: Record<string, unknown>): GitState | null {
  if (!PERSISTED_GIT_KINDS.has(state.kind)) return null;
  if (!PERSISTED_PR_STATES.has(state.state)) return null;
  if (!PERSISTED_CHECK_STATES.has(state.checks)) return null;
  if (typeof state.deployConfigured !== "boolean") return null;
  if (state.state === "none") {
    if (state.number !== undefined) return null;
  } else if (!Number.isInteger(state.number) || (state.number as number) <= 0) {
    return null;
  }
  const result: GitState = {
    kind: state.kind as GitState["kind"],
    state: state.state as GitState["state"],
    checks: state.checks as GitState["checks"],
    deployConfigured: state.deployConfigured,
  };
  if (state.number !== undefined) result.number = state.number as number;
  return result;
}

function applyPersistedFlatGitFields(state: Record<string, unknown>, result: GitState): boolean {
  for (const field of Object.keys(FLAT_OPTIONAL_GIT_FIELDS) as FlatOptionalGitField[]) {
    const fieldValue = state[field];
    if (fieldValue === undefined) continue;
    if (!FLAT_OPTIONAL_GIT_FIELDS[field](fieldValue)) return false;
    Object.assign(result, { [field]: fieldValue });
  }
  return true;
}

/** The stamped merge responsibility (#2299). Persisted rather than re-derived on demand: the
 *  cache is rehydrated straight from these rows at boot and the poller only writes a recomputed
 *  state back when something ELSE about the PR changed, so a dropped responsibility would stay
 *  missing on a stable open PR — leaving every merge confirmation unable to name anyone. */
function parsePersistedMergeGate(value: unknown): GitState["mergeGate"] | null {
  if (!isRecord(value)) return null;
  const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
  const handoff = value.handoff === "reviewer" || value.handoff === "merger" ? value.handoff : null;
  const handoffWho = str(value.handoffWho);
  const reviewBlockBy = str(value.reviewBlockBy);
  // A handoff without its login (or vice versa) is not a shape this ever writes — reject the row
  // rather than hydrate a responsibility that names nobody.
  if (!!handoff !== !!handoffWho) return null;
  if (!handoff && !reviewBlockBy) return null;
  return {
    ...(handoff && handoffWho ? { handoff, handoffWho } : {}),
    ...(reviewBlockBy ? { reviewBlockBy } : {}),
  };
}

const NESTED_OPTIONAL_GIT_FIELDS = [
  ["latestReview", parsePersistedLatestReview],
  ["reviewerStates", parsePersistedReviewerStates],
  ["reviewBlock", parsePersistedReviewBlock],
  ["mergeGate", parsePersistedMergeGate],
] as const satisfies ReadonlyArray<readonly [keyof GitState, (value: unknown) => unknown]>;

function parsePersistedGitState(raw: string): GitState | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const state = value;
  const result = parsePersistedGitCore(state);
  if (!result || !applyPersistedFlatGitFields(state, result)) return null;

  // The nested fields, each: absent stays absent, present-but-invalid rejects the whole row.
  // A table rather than four identical blocks, mirroring applyPersistedFlatGitFields above.
  for (const [field, parse] of NESTED_OPTIONAL_GIT_FIELDS) {
    const raw = state[field];
    if (raw === undefined) continue;
    const parsed = parse(raw);
    if (!parsed) return null;
    Object.assign(result, { [field]: parsed });
  }

  return result;
}

/** Tolerantly parse the persisted `findingsMeta` JSON back to CriticFindings (#2165, never throws).
 *
 *  `findings` is the fallback, not a second source of truth: a row written before this column
 *  existed carries `'[]'` here and a non-empty `findings`, so it hydrates with each stored finding
 *  synthesized as `important`/`bug` — the same default the verdict parser applies to a bare string.
 *  That IS the migration for existing rows: no backfill pass, and a legacy verdict re-raises and
 *  re-renders exactly as it did before. Entries are re-validated rather than trusted, so a
 *  hand-edited column can never inject an unknown severity into the loop. */
function parseFindingsMeta(raw: unknown, findings: string[]): CriticFinding[] {
  const value = safeJsonParse<unknown>(typeof raw === "string" ? raw : null, []);
  const rows = Array.isArray(value) ? value : [];
  const out = rows.map(coerceFindingRow).filter((f): f is CriticFinding => f !== null);
  if (out.length > 0 || findings.length === 0) return out;
  return findings.map((text) => ({ text, severity: "important" as const, pass: "bug" as const }));
}

/** Validate one persisted `findingsMeta` row, or null to drop it. Mirrors the verdict parser's
 *  defaults exactly (unknown ⇒ important/bug), so a row can never come back out of the DB softer
 *  than it went in. */
function coerceFindingRow(row: unknown): CriticFinding | null {
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const o = row as { text?: unknown; severity?: unknown; pass?: unknown };
  if (typeof o.text !== "string" || !o.text) return null;
  return {
    text: o.text,
    severity: o.severity === "nit" ? "nit" : "important",
    pass: o.pass === "security" || o.pass === "compliance" || o.pass === "scope" ? o.pass : "bug",
  };
}

/** Tolerantly parse the persisted findings JSON back to a string[] (never throws). */
function parseFindings(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((f): f is string => typeof f === "string") : [];
  } catch {
    return [];
  }
}

/** Parse a persisted recap `skipReason` JSON column into a RecapSkip. null/absent/garbage → null (a
 *  legacy failed row keeps rendering its baked headline/body). Trusts the shape loosely: a stored
 *  `{code, params}` written by putRecap round-trips; anything else collapses to null. */
function parseSkipReason(raw: string | null | undefined): RecapSkip | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && typeof parsed.code === "string") {
      return { code: parsed.code, params: parsed.params ?? {} } as RecapSkip;
    }
    return null;
  } catch {
    return null;
  }
}

function parseFailureReason(raw: string | null | undefined): RecapFailure | null {
  const parsed = safeJsonParse<Partial<RecapFailure> | null>(raw, null);
  if (!parsed) return null;
  const codes = new Set([
    "auth-unavailable",
    "source-unavailable",
    "launch-failed",
    "timed-out",
    "no-result",
    "invalid-result",
  ]);
  if (!codes.has(parsed.code ?? "")) return null;
  if (parsed.provider !== "claude" && parsed.provider !== "codex") return null;
  return {
    code: parsed.code as RecapFailure["code"],
    provider: parsed.provider,
    model: typeof parsed.model === "string" ? parsed.model : null,
    ...(typeof parsed.detail === "string" && parsed.detail ? { detail: parsed.detail } : {}),
  };
}

function parseArchiveReason(raw: string | null | undefined): SessionArchiveReason | null {
  return raw === "operator" ||
    raw === "merged" ||
    raw === "drain" ||
    raw === "relaunch" ||
    raw === "stale" ||
    raw === "noop"
    ? raw
    : null;
}

/** Statuses in which a session is NOT working — the ones {@link SessionStore.update} stamps
 *  `settledAt` for (#1156). `blocked` is deliberately absent: a blocked agent is alive and waiting
 *  on the operator, so it has not settled. `archived` is absent because `archive()` writes the
 *  status directly and never routes through `update()`. */
function isSettledStatus(status: SessionStatus): boolean {
  return status === "idle" || status === "done";
}

/** The status a new row starts in. A clean terminal is a bare shell with no agent turn: nothing
 *  ever reconciles it, so it starts (and stays) idle, which is what lists it under the Ready lens.
 *  A helper so the flat {@link SessionStore.buildSessionRow} gains no branch. */
function initialStatus(input: Pick<Session, "terminal">): SessionStatus {
  return input.terminal ? "idle" : "running";
}

function parseRecapBlocks(raw: string | null | undefined): VisualBlock[] {
  const parsed = safeJsonParse<unknown>(raw, []);
  return Array.isArray(parsed) ? (parsed as VisualBlock[]) : [];
}

function serializeRecapSkip(recap: Recap): string | null {
  return recap.failure || !recap.skip ? null : JSON.stringify(recap.skip);
}

function serializeRecapFailure(recap: Recap): string | null {
  return recap.skip || !recap.failure ? null : JSON.stringify(recap.failure);
}

const PLAN_SUMMARY_CODES: ReadonlySet<string> = new Set<PlanSummaryCode>([
  "no-verdict",
  "membrane-launch",
]);

/** Coerce a persisted plan-gate summary code: only a known sentinel survives; anything else (legacy
 *  rows, whose prose lived in `summary`) → null, so the UI falls back to rendering `summary`. */
function coerceSummaryCode(v: string | null): PlanSummaryCode | null {
  return v !== null && PLAN_SUMMARY_CODES.has(v) ? (v as PlanSummaryCode) : null;
}

const REVIEW_SUMMARY_CODES: ReadonlySet<string> = new Set<ReviewSummaryCode>([
  "no-verdict-blocked",
  "no-verdict-timeout",
  "no-verdict-exited",
  "no-verdict-unparseable",
  "membrane-launch",
]);

/** Coerce a persisted critic summary code: only a known sentinel survives; anything else (legacy
 *  rows, whose prose lived in `summary`) → null, so the UI falls back to rendering `summary`. */
function coerceReviewSummaryCode(v: string | null): ReviewSummaryCode | null {
  return v !== null && REVIEW_SUMMARY_CODES.has(v) ? (v as ReviewSummaryCode) : null;
}

/** Coerce a persisted plan-drift level (#2155): only the three known levels survive; anything else
 *  (legacy row, a value written before the union changed) → null = "not measured". */
function coercePlanDrift(v: string | null): PlanDrift | null {
  return v === "none" || v === "minor" || v === "major" ? v : null;
}

/** Coerce a persisted tri-state flag: null/undefined stays null (inherit), else a real boolean. */
function nullableBool(v: unknown): boolean | null {
  return v === null || v === undefined ? null : !!v;
}

/** Coalesce a nullable/absent TEXT value to "" (for NOT-NULL string columns). */
function strOrEmpty(v: string | null | undefined): string {
  return v ?? "";
}

/** Normalize an absent TEXT value to null (nullable columns) — a helper (not inline `??`) so
 *  the flat, field-count-driven builders below stay under their complexity caps. */
function strOrNull(v: string | null | undefined): string | null {
  return v ?? null;
}

/** INTEGER counterpart of {@link strOrNull} — same reason: keep the flat builders branch-free. */
function numOrNull(v: number | null | undefined): number | null {
  return v ?? null;
}

/** Designation prefix for task sessions, e.g. "TASK-07". Single source for the prefix + its SUBSTR offset. */
const DESIG_PREFIX = "TASK-";

/** Staleness bound for a clean-terminal create's reservation lease: reclaim only when the
 *  owner's heartbeat (renewTerminalClaim, every TTL/6) has been silent this long — i.e. the
 *  owning process crashed or wedged. A still-running create is never reclaimable. */
export const TERMINAL_CLAIM_TTL_MS = 30_000;

/** An autonomous-tier dry run (#4598): its probe session and, once reported, the stored report. */
export interface AutonomyProbeRow {
  sessionId: string;
  repoPath: string;
  startedAt: number;
  reportJson: string | null;
  reportedAt: number | null;
}

/** A stop-gate pass (#4584): the HEAD and tree state the check passed on, and the command run. */
export interface CheckPass {
  head: string;
  clean: boolean;
  command: string;
}

export interface RepoConfig {
  /** Repo-only persistent instance ID for global background jobs; never stored in SQLite. */
  leitrechner?: string | null;
  criticEnabled: boolean;
  /** Standalone repo-level PR critic: review every open CI-green PR in the repo, not just session PRs (default OFF). */
  criticAllPrs: boolean;
  /** Append a named Fowler code-smell lens to the session critic's prompt (#1824, research #1812
   *  finding C). Non-blocking: smell matches go to a body section, never `findings`. Experimental
   *  trial, default OFF — extra tokens/round, so it ships opt-in pending measurement. */
  criticSmellLensEnabled: boolean;
  /** #4147 Claude Ship: skip the session critic on a head where a Claude Code Review check run
   *  is present; every critic-verdict gate then waits on that check instead (default OFF).
   *  Optional: absent reads as off. */
  claudeReviewSkipsCritic?: boolean;
  /** Auto-feed critic findings back to the task agent until clean or the round cap. */
  autoAddressEnabled: boolean;
  /** Pre-PR autopilot loop: drive procedural gates, surface real questions, lead to a PR. */
  autopilotEnabled: boolean;
  /** Pre-execution plan gate: grill + adversarial plan review before autonomous execution (default OFF). */
  planGateEnabled: boolean;
  /** Per-repo master switch for the self-draining work queue (default OFF). */
  autoDrainEnabled: boolean;
  /** Full-auto: when on, the merge train lands ready PRs instead of handing off. */
  autoMergeEnabled: boolean;
  /** Per-repo opt-in for the agent-authored build queue (default OFF). */
  buildQueueEnabled: boolean;
  /** Open PRs as GitHub drafts; holds them out of merge/retire until sign-off (default OFF). */
  draftMode: boolean;
  /** Who must sign off a draft PR before it enters the merge path (default "human"). */
  signoffAuthority: "human" | "critic" | "either";
  /** Concurrency cap on auto-spawned agents for this repo (default 1). */
  maxAuto: number;
  /** Issue label that opts an issue in for auto-spawning (default "shepherd:auto"). */
  autoLabel: string;
  /** Additional labels treated like shepherd:priority; the auto label is still required. */
  priorityLabels: string[];
  /** Pause auto-spawns when usage % is at or above this threshold (default 80). */
  usageCeilingPct: number;
  /** OS-level sandbox membrane for spawned task agents. "inherit" (the default for a new repo,
   *  #2100) defers to the global default — see defaultSandboxProfile(). */
  sandboxProfile: RepoSandboxSetting;
  /** Per-repo coding CLI (#3441): "inherit" (default) follows the global defaultAgentProvider; a
   *  provider pins this repo's new spawns (an explicit task pick or a running epic's CLI still
   *  wins). Optional so full-config literals stay valid; reads always fill it. */
  agentProvider?: RepoAgentProviderSetting;
  /** Per-repo default-model override; "inherit" (default) defers to the global default setting. */
  defaultModel: string;
  /** Per-repo default-effort override; "inherit" (default) defers to the global default setting. */
  defaultEffort: string;
  /** Per-repo default EXECUTION effort for plan-gated sessions (#3434): "inherit" (default) defers
   *  to the global setting; "default" = no switch; a tier = switch to it at Go. */
  defaultExecutionEffort: string;
  /** Per-repo extra allowlisted hosts appended to the autonomous egress allowlist. */
  egressExtraHosts: string[];
  /** Whether the global standard allowed hosts join this repo's egress allowlist: "inherit"
   *  (default) follows the global `egressStandardDefault`. */
  egressIncludeStandard: EgressIncludeStandard;
  /** Repo mode: 'forge' (GitHub-backed, default) or 'lightweight' (local-only, no GitHub). */
  repoMode: "forge" | "lightweight";
  /** On a session PR merge, open a GitHub tracking issue listing the manual operator steps
   *  (#1061). Default OFF — outbound write gated behind explicit per-repo opt-in (house rule). */
  manualStepsIssueEnabled: boolean;
  /** Pre-warm epic landing CI by opening the landing PR as an early draft during the drain
   *  (#1664). Default OFF — explicit opt-in. */
  preWarmEpicLandingCi: boolean;
  /** Release an orphaned claim that has blocked the running epic's next child for 30 min
   *  (#4025). Default OFF — a person may hold the label by hand. */
  epicClaimAutoRelease: boolean;
  /** While Claude Ship's PR Steward watches a PR (`claude-pr-steward-watching`), send it no
   *  rebase, CI-fix or base-moved steer so only one agent pushes (#4146). Default OFF. */
  claudeShipStewardDefer: boolean;
  /** Let the merge train and epic auto-land merge into the default branch in a GitHub repo that
   *  has no PR-triggered workflow (#3104, #3221). Default OFF — without CI those autonomous merges hold. */
  mergeWithoutCi: boolean;
  /** Stack epic children onto their chain predecessor's PR branch instead of waiting for it to
   *  merge (#2069, epic #2063). GitHub-only (the stacked-PR API is a GitHub preview). Default
   *  OFF — an autonomous retire cannot merge a stacked PR until #2070 lands, so enabling this
   *  before then stalls the epic. */
  epicStacksEnabled: boolean;
  /** #4103: while an epic runs or is paused, standalone `autoLabel` issues may also take free
   *  auto slots (epic children first; `maxAuto` stays shared). Needs `autoDrainEnabled`. Default
   *  OFF — the leading epic then suspends label-drain for the whole repo. */
  labelDrainAlongsideEpics: boolean;
  /** Per-repo Shared Browser: a headful Chromium on the Shepherd host with a persistent per-repo
   *  profile the operator logs in to and this repo's agents drive via brokered CDP. Default OFF —
   *  agents attached to this repo can read every login in its profile. */
  sharedBrowserEnabled: boolean;
  /** Hosts an autonomous Browser Attach may reach (#2883). Normalized hostnames; default []. */
  browserAllowedHosts: string[];
  /** Let this repo's Claude task sessions load the operator's claude.ai account connectors (Docs,
   *  Gmail, Drive, Notion …). Default OFF — every spawn pins `ENABLE_CLAUDEAI_MCP_SERVERS=false`
   *  unless the repo opts in (see spawnSettingsOverlay). */
  claudeAiConnectorsEnabled: boolean;
  /** Hidden from the Backlog repos panel (list-only declutter; never affects sessions/drain).
   *  Default OFF. */
  hidden: boolean;
  /** Pinned to the top of the Backlog repos panel (list-only ordering; never affects
   *  sessions/drain). Default OFF. */
  pinned: boolean;
  /** Local, non-replicated script Shepherd can run to start a repo preview without steering an agent. */
  previewStartScript?: string | null;
  /** The command captured when the local preview script was generated; used to recreate stale scripts. */
  previewStartCommand?: string | null;
  /** Stop gate (#4583): the check an unattended session must pass before it may stop. Null → the
   *  worktree's `scripts/check.sh` when present, else no gate. Machine-local, never replicated. */
  checkCommand?: string | null;
  /** #4587: hold train merges / landing-PR auto-land of PRs touching protected paths until the
   *  operator signs off. Default ON (the store always materializes it; absent only in hand-built
   *  configs). Machine-local, never replicated (a PR can't drop its own guard). */
  protectedPathsEnabled?: boolean;
  /** #4587: the protected-path globs; null/absent = the default list (src/protected-paths.ts). */
  protectedPaths?: string[] | null;
  /** What clicking a live Preview chip does by default for this repo. */
  previewOpenMode: "ask" | "inline" | "tab";
  /** Preferred remote for New Task on this Shepherd. */
  defaultTaskInstanceId?: string | null;
  /** #3780: operator plugin ids this repo's non-drain Claude spawns keep; every other installed
   *  plugin is switched off per spawn. `null`/absent (default) → plugins untouched. */
  pluginAllowlist?: string[] | null;
  /** #3780: personal (~/.claude/skills) skill names this repo's non-drain Claude spawns keep;
   *  every other personal skill is switched off. `null`/absent (default) → skills untouched. */
  skillAllowlist?: string[] | null;
  /** #4126: how PR review feedback reaches the task agent. Optional so full-config literals stay
   *  valid; reads always fill it (default "autopilot"). Omitted on a write → unchanged. */
  reviewFeedbackMode?: ReviewFeedbackMode;
  /** #4126: review-bot logins whose feedback counts without a write check. Reads always fill it
   *  (default: the preset). Omitted on a write → unchanged. */
  reviewFeedbackBots?: string[];
  /** #4139: reply on and resolve inline threads the agent declares addressed (default false).
   *  Reads always fill it. Omitted on a write → unchanged. */
  reviewFeedbackResolve?: boolean;
  /** #4232: on-demand Postgres for this repo's sessions — machine-local, never a committed rule
   *  (default "off"). Reads always fill it. Omitted on a write → unchanged. */
  postgresMode?: PostgresMode;
  /** Session roles of this repo get superuser-like test privileges (BYPASSRLS, SET
   *  session_replication_role, INHERIT on their app roles), for test harnesses written for a CI
   *  superuser — machine-local like postgresMode (default false). Reads always fill it.
   *  Omitted on a write → unchanged. */
  postgresBypassRls?: boolean;
  /** Other GitHub repos (`owner/name`) this repo's sandboxed sessions may read in GitHub App mode
   *  (src/shared-repos.ts) — machine-local, never a committed rule: a repo must not grant itself
   *  access. Reads always fill it. Omitted on a write → unchanged. */
  sharedRepos?: string[];
}

export type PostgresLeaseState = "active" | "dropping";

/** A session's clone DB on the shared Postgres server (#4232). `db` doubles as the login role;
 *  `role` is the repo role whose template it was cloned from. */
export interface PostgresLease {
  sessionId: string;
  repoPath: string;
  db: string;
  role: string;
  state: PostgresLeaseState;
  createdAt: number;
  /** 1 once a provision's `roleScript` succeeded for this lease (#4270): until then an existing
   *  session role is a squat. Leases from before the column count as verified. */
  roleVerified: number;
}

/** A repo's own coding CLI, default model, effort and execution effort (#3447), as stored —
 *  "inherit" follows the global default. `repoPath` is the repo_config key (realpath). */
export interface RepoRunDefaults {
  repoPath: string;
  agentProvider: RepoAgentProviderSetting;
  defaultModel: string;
  defaultEffort: string;
  defaultExecutionEffort: string;
}

export interface LocalPr {
  number: number;
  repoPath: string;
  branch: string;
  base: string;
  state: "open" | "merged";
  createdAt: number;
  mergedAt: number | null;
}

export interface PushSubInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  locale?: string;
  /** Notifications this server relays for its connected machines' sessions (#3058). Absent for a
   *  client that sent neither field: such a device gets none of them. */
  relay?: PushRelayPrefs;
}

/** Which relayed notifications a device wants: none when `relayRemote` is off, otherwise those
 *  of every connected machine except the ones it is registered with itself (`coveredInstances`). */
export interface PushRelayPrefs {
  coveredInstances: string[];
  relayRemote: boolean;
}
export interface StoredPushSub {
  endpoint: string;
  p256dh: string;
  auth: string;
  ua: string;
  locale: string;
  createdAt: number;
  /** Last time the device (re-)registered; iOS does so on every launch. */
  registeredAt: number;
  cats: PushPrefs;
  relayRemote: boolean;
  coveredInstances: string[];
}

/** Which notification categories a device wants (per-subscription, all-on by default). */
export interface PushPrefs {
  agent: boolean;
  reviews: boolean;
  ci: boolean;
}

type NewSession = Omit<
  Session,
  | "id"
  | "desig"
  | "status"
  | "lastState"
  | "createdAt"
  | "updatedAt"
  | "settledAt"
  | "claudeAiConnectors"
  | "ingressStamp"
  | "shelved"
  | "artifactEnabled"
  | "archivedAt"
  | "archiveReason"
  | "model"
  | "effort"
  | "claudeSessionId"
  | "providerSessionId"
  | "agentProvider"
  | "readyToMerge"
  | "mergingSince"
  | "mergingTrainId"
  | "mergeTrainPrs"
  | "mergingPrNumber"
  | "autopilotEnabled"
  | "autopilotStepCount"
  | "autopilotPaused"
  | "autopilotComplete"
  | "autopilotQuestion"
  | "completionRepromptCount"
  | "planGateEnabled"
  | "planPhase"
  | "autoMergeEnabled"
  | "autoMergeRebaseCount"
  | "autoMergeRebaseHead"
  | "autoMergeRebaseSteeredAt"
  | "auto"
  | "issueNumber"
  | "sandboxApplied"
  | "sandboxDegraded"
  | "egressApplied"
  | "egressDegraded"
  | "research"
  | "epicAuthoring"
  | "landingRepair"
  | "plain"
  | "haltReason"
  | "haltedAt"
  | "manualSteps"
  | "manualStepsAckedAt"
  | "ghGrants"
  | "sharedRepoGrants"
  | "experimentId"
  | "experimentRole"
  | "spawnTerminalId"
  | "spawnAccountDir"
  | "launchMetadata"
> & {
  id?: string;
  researchStartedAt?: number;
  researchStartHead?: string | null;
  model?: string | null;
  effort?: string | null;
  claudeSessionId?: string;
  providerSessionId?: string;
  agentProvider?: Session["agentProvider"];
  auto?: boolean;
  issueNumber?: number | null;
  planGateEnabled?: boolean | null;
  autopilotEnabled?: boolean | null;
  planPhase?: Session["planPhase"];
  sandboxApplied?: SandboxProfile | null;
  sandboxDegraded?: boolean;
  egressApplied?: boolean;
  egressDegraded?: boolean;
  research?: boolean;
  epicAuthoring?: boolean;
  landingRepair?: boolean;
  plain?: boolean;
  /** Bootstrap spawn (#3109): the resolved House Stack its directive pins. Persisted as
   *  `bootstrapStackJson`; `Session.bootstrap` is derived from its presence. */
  bootstrapStack?: ResolvedHouseStack;
  /** The bootstrap phase this session runs (#3110): 1 = P1+P2, 3 = P3 gap sweep. Persisted as
   *  `bootstrapPhase`; a P3 session has no stack, so `Session.bootstrap` also derives from it. */
  bootstrapPhase?: BootstrapSessionPhase;
  mergeTrainPrs?: number[];
  launchMetadata?: SessionLaunchMetadata | null;
  scheduleRun?: StandardCreateInput["scheduleRun"];
};

/**
 * The INSERT column list. **Bound to the hand-counted `VALUES (?,?,…)` placeholder list in
 * `create()`** — adding a name here without adding a placeholder AND a parameter there breaks every
 * session create. Read paths use {@link READ_COLS} instead, so a column that is only ever written
 * after the fact never has to touch this list.
 */
const COLS = `id, desig, name, prompt, repoPath, baseBranch, branch, worktreePath,
  isolated, herdrSession, herdrAgentId, claudeSessionId, agentProvider, model, effort, readyToMerge, status, lastState,
  autopilotEnabled, autopilotStepCount, autopilotPaused, autopilotComplete, autopilotQuestion, completionRepromptCount,
  planGateEnabled, planPhase,
  autoMergeEnabled, autoMergeRebaseCount, autoMergeRebaseHead, autoMergeRebaseSteeredAt,
  auto, issueNumber, epicParent, sandboxApplied, sandboxDegraded, egressApplied, egressDegraded,
  research, epicAuthoring, landingRepair, terminal, terminalTabId, terminalPaneId,
  createdAt, updatedAt, archivedAt, mergingSince, mergingTrainId, mergeTrainPrs, mergingPrNumber,
  haltReason, haltedAt, manualStepsJson, manualStepsAckedAt, experimentId, experimentRole,
  spawnTerminalId, spawnAccountDir, providerSessionId, launchMetadataJson, archiveReason, codexLaunchId,
  plain, operatorAssistant, baseCommit, assistantRepo, incrementalEpicParent,
  homeIssueRepoPath, homeIssueNumber, misroutedTarget, executionEffort, activeEffort, codexSpeed, codexSpeedLaunchJson`;

/** Predicate on a `sessions` row: post-merge manual steps are still owed for it. */
const OWES_STEPS_SQL = `EXISTS (SELECT 1 FROM post_merge_steps
  WHERE post_merge_steps.sessionId = sessions.id AND post_merge_steps.clearedAt IS NULL)`;

/**
 * The SELECT column list: everything {@link COLS} inserts, plus the OBSERVED runtime identity
 * (#1823) and the cold-resume reading (#2042). Neither group is ever part of an INSERT — both are
 * written by the poller from a transcript (what the agent ran; what resuming it would cost), so a
 * fresh row starts NULL ("not observed yet" / "never parked") on its own. Keeping them out of
 * `COLS` also keeps that constant aligned with `create()`'s placeholder list.
 */
const READ_COLS = `${COLS}, runtimeModel, runtimeEffort, codexSpeedObservedJson, codexStandardBlocked, contextTokens, coldResumeAt, resumeCostUnits, settledAt,
  claudeAiConnectors, ingressStamp, shelved, artifactEnabled, usagePauseJson, ghGrantsJson, sharedRepoGrantsJson, artifactsJson, scheduleId, goalCondition, goalState,
  (SELECT name FROM schedules WHERE schedules.id = sessions.scheduleId) AS scheduleName,
  (bootstrapStackJson IS NOT NULL OR bootstrapPhase IS NOT NULL) AS bootstrap,
  EXISTS(SELECT 1 FROM autonomy_probes p WHERE p.sessionId = sessions.id) AS probe`;

function codexSpeedLaunchJson(launch: Session["codexSpeedLaunch"]): string | null {
  return launch ? JSON.stringify(launch) : null;
}

function hydrateCodexSpeed(
  row: Pick<
    SessionRow,
    | "agentProvider"
    | "operatorAssistant"
    | "codexSpeed"
    | "codexSpeedLaunchJson"
    | "codexSpeedObservedJson"
    | "codexStandardBlocked"
  >,
): Partial<Session> {
  if (row.agentProvider !== "codex" || row.operatorAssistant) return {};
  return {
    codexSpeed: row.codexSpeed ?? "codex",
    codexSpeedLaunch: safeJsonParse<Session["codexSpeedLaunch"]>(row.codexSpeedLaunchJson, null),
    codexSpeedObserved: safeJsonParse<Session["codexSpeedObserved"]>(
      row.codexSpeedObservedJson,
      null,
    ),
    codexStandardBlocked: !!row.codexStandardBlocked,
  };
}

/** A stored goal state (#2596); anything unknown reads as no goal. */
function goalStateOf(v: string | null): GoalState | null {
  return v === "held" || v === "active" ? v : null;
}

/** A bootstrap spawn: P1+P2 carries its resolved stack, P3 (#3110) only its phase. */
function isBootstrapInput(input: Pick<NewSession, "bootstrapStack" | "bootstrapPhase">): boolean {
  return Boolean(input.bootstrapStack || input.bootstrapPhase);
}

// ── SQLite row shapes ──────────────────────────────────────────────────────────

/** SQLite row shape for the schedules table (#3469). */
type ScheduleRow = {
  id: string;
  repoPath: string;
  name: string;
  prompt: string;
  days: number;
  timesJson: string;
  intervalJson: string | null;
  usageLimitJson: string | null;
  tokenBudget: number | null;
  enabled: number;
  launchJson: string;
  baselineAt: number;
  createdAt: number;
  updatedAt: number;
};

/** SQLite row shape for the sessions table (INTEGER booleans, JSON strings). */
type SessionRow = {
  id: string;
  scheduleId: string | null;
  scheduleName: string | null;
  desig: string;
  name: string;
  prompt: string;
  repoPath: string;
  baseBranch: string;
  baseCommit: string | null;
  branch: string | null;
  worktreePath: string;
  isolated: number;
  herdrSession: string;
  herdrAgentId: string;
  claudeSessionId: string | null;
  providerSessionId: string | null;
  agentProvider: string | null;
  model: string | null;
  effort: string | null;
  executionEffort: string | null;
  activeEffort: string | null;
  runtimeModel: string | null;
  runtimeEffort: string | null;
  codexSpeed: NonNullable<Session["codexSpeed"]> | null;
  codexSpeedLaunchJson: string | null;
  codexSpeedObservedJson: string | null;
  codexStandardBlocked: number;
  contextTokens: number | null;
  coldResumeAt: number | null;
  goalCondition: string | null;
  goalState: string | null;
  resumeCostUnits: number | null;
  readyToMerge: number;
  status: string;
  lastState: string;
  autopilotEnabled: number | null;
  autopilotStepCount: number | null;
  autopilotPaused: number;
  autopilotComplete: number;
  autopilotQuestion: string | null;
  completionRepromptCount: number | null;
  planGateEnabled: number | null;
  planPhase: string | null;
  autoMergeEnabled: number | null;
  autoMergeRebaseCount: number | null;
  autoMergeRebaseHead: string | null;
  autoMergeRebaseSteeredAt: number | null;
  auto: number;
  issueNumber: number | null;
  epicParent: number | null;
  incrementalEpicParent: number | null;
  homeIssueRepoPath: string | null;
  homeIssueNumber: number | null;
  misroutedTarget: string | null;
  sandboxApplied: string | null;
  sandboxDegraded: number;
  egressApplied: number;
  egressDegraded: number;
  research: number;
  epicAuthoring: number;
  landingRepair: number;
  plain: number;
  bootstrap: number;
  probe: number;
  terminal: number;
  terminalTabId: string | null;
  terminalPaneId: string | null;
  operatorAssistant: number;
  assistantRepo: string | null;
  createdAt: number;
  updatedAt: number;
  settledAt: number | null;
  archivedAt: number | null;
  archiveReason: string | null;
  mergingSince: number | null;
  mergingTrainId: string | null;
  mergeTrainPrs: string | null;
  mergingPrNumber: number | null;
  haltReason: string | null;
  haltedAt: number | null;
  manualStepsJson: string | null;
  manualStepsAckedAt: number | null;
  experimentId: string | null;
  experimentRole: string | null;
  spawnTerminalId: string | null;
  spawnAccountDir: string | null;
  claudeAiConnectors: number | null;
  ingressStamp: string | null;
  shelved: number;
  artifactEnabled: number;
  usagePauseJson: string | null;
  ghGrantsJson: string | null;
  sharedRepoGrantsJson: string | null;
  artifactsJson: string | null;
  launchMetadataJson: string | null;
  codexLaunchId: string | null;
};

/** SQLite row shape for the reviews table. */
type ReviewVerdictRow = {
  sessionId: string;
  headSha: string;
  patchId: string | null;
  decision: string;
  summary: string;
  summaryCode: string | null;
  body: string;
  findings: string;
  findingsMeta: string;
  addressRound: number | null;
  addressCap: number | null;
  streakReviews: number | null;
  reviewedPatchIds: string;
  errorRound: number | null;
  finalRoundPending: number;
  finalRoundTimeoutMs: number | null;
  seenNoteIds: string;
  url: string | null;
  spawnAborted: number | null;
  dismissed: number | null;
  planDrift: string | null;
  planDriftNote: string | null;
  autoRetryAt: number | null;
  updatedAt: number;
};

/** `undefined` → `null` for a SQLite bind. Optional fields on a row-shaped object cannot be bound
 *  as-is (the driver rejects `undefined`), and inlining `?? null` per field pushes the big
 *  hand-written binders past their complexity bar. */
function orNull<T>(v: T | null | undefined): T | null {
  return v ?? null;
}

const EFFORT_SWITCH_ERRORS: readonly EffortSwitchError[] = [
  "busy",
  "unconfirmed",
  "restore_skipped",
  "restore_unconfirmed",
];

function coerceEffortSwitchError(v: string | null): EffortSwitchError | null {
  return EFFORT_SWITCH_ERRORS.find((c) => c === v) ?? null;
}

/** SQLite row shape for the plan_gates table. */
type PlanGateRow = {
  reviewIdentity: string | null;
  sessionId: string;
  planHash: string | null;
  decision: string;
  summary: string | null;
  summaryCode: string | null;
  body: string | null;
  findings: string;
  round: number | null;
  cap: number | null;
  approved: number;
  plan: string | null;
  updatedAt: number;
  blocks: string;
  answeredQuestionKeys: string | null;
  reviewerProvider: string | null;
  reviewerModel: string | null;
  reviewerEffort: string | null;
  finalRoundPending: number | null;
  dismissed: number | null;
  livePlanHash: string | null;
  approvedAt: number | null;
  effortSwitchError: string | null;
  operatorReleaseRevision: number | null;
  operatorReleaseFrom: number | null;
  operatorReleaseAt: number | null;
};

function hydrateOperatorRelease(r: PlanGateRow): PlanGate["operatorRelease"] {
  const { operatorReleaseRevision: revision, operatorReleaseFrom: fromRevision } = r;
  const at = r.operatorReleaseAt;
  return revision !== null && fromRevision !== null && at !== null
    ? { revision, fromRevision, at }
    : null;
}

function operatorReleaseColumns(release: PlanGate["operatorRelease"]): (number | null)[] {
  return release ? [release.revision, release.fromRevision, release.at] : [null, null, null];
}

/** SQLite row shape for the recaps table. */
type RecapRow = {
  sessionId: string;
  state: string;
  headSha: string | null;
  base: string | null;
  verdict: string | null;
  headline: string | null;
  body: string | null;
  skipReason: string | null; // JSON of RecapSkip ({code, params}) for a coded failed skip; null otherwise
  failureReason: string | null;
  diffState: string | null;
  openItems: string;
  changedFiles: string;
  blocks: string;
  spawnSessionId: string | null;
  cwd: string | null;
  model: string | null;
  spawnedAt: number;
  generatedAt: number | null;
  updatedAt: number;
  pendingDiff?: string;
};

/** SQLite row shape for the pr_reviews table. */
type PrReviewRow = {
  repoPath: string;
  prNumber: number;
  headSha: string;
  patchId: string | null;
  decision: string | null;
  reviewedPatchIds: string;
  updatedAt: number;
};

// ── review_feedback (#4126) ───────────────────────────────────────────────────

/** Settings key: when the review-feedback table first existed. Feedback older than this is primed. */
const REVIEW_FEEDBACK_ACTIVATED_KEY = "reviewFeedbackActivatedAt";

export type ReviewFeedbackStatus = "pending" | "sent" | "dismissed" | "primed";

/** One stored feedback item plus its delivery state. */
export interface ReviewFeedbackRow extends PrFeedbackItem {
  status: ReviewFeedbackStatus;
  sentAt: number | null;
  sentBy: "auto" | "operator" | null;
}

type ReviewFeedbackDbRow = {
  itemId: string;
  kind: string;
  author: string;
  isBot: number;
  reviewState: string | null;
  path: string | null;
  line: number | null;
  parentReviewId: string | null;
  body: string;
  createdAt: number;
  status: string;
  sentAt: number | null;
  sentBy: string | null;
  threadId: string | null;
};

const REVIEW_FEEDBACK_COLS = `itemId, kind, author, isBot, reviewState, path, line,
  parentReviewId, body, createdAt, status, sentAt, sentBy, threadId`;

/** A stored item plus the resolve bookkeeping (#4139): the head it was steered at, and when its
 *  thread was resolved. Internal: never part of the pending list. */
export interface ReviewFeedbackState extends ReviewFeedbackRow {
  sentHeadSha: string | null;
  resolvedAt: number | null;
}

/** Optional item fields are present only when stored, matching the forge's shape. */
function reviewFeedbackFromRow(r: ReviewFeedbackDbRow): ReviewFeedbackRow {
  const row: ReviewFeedbackRow = {
    id: r.itemId,
    kind: r.kind as PrFeedbackItem["kind"],
    author: r.author,
    isBot: !!r.isBot,
    body: r.body,
    createdAt: r.createdAt,
    status: r.status as ReviewFeedbackStatus,
    sentAt: r.sentAt,
    sentBy: r.sentBy as ReviewFeedbackRow["sentBy"],
  };
  if (r.reviewState) row.reviewState = r.reviewState as PrFeedbackItem["reviewState"];
  if (r.path !== null) row.path = r.path;
  if (r.kind === "rc") row.line = r.line;
  if (r.parentReviewId) row.parentReviewId = r.parentReviewId;
  if (r.threadId) row.threadId = r.threadId;
  return row;
}

// ── repo_config row type + helpers ────────────────────────────────────────────

type RepoCfgRow = {
  criticEnabled: number;
  criticAllPrs: number;
  criticSmellLensEnabled: number;
  claudeReviewSkipsCritic: number;
  autoAddressEnabled: number;
  autopilotEnabled: number;
  planGateEnabled: number;
  autoDrainEnabled: number;
  autoMergeEnabled: number;
  buildQueueEnabled: number;
  draftMode: number;
  signoffAuthority: string;
  maxAuto: number;
  autoLabel: string;
  priorityLabels: string;
  usageCeilingPct: number;
  sandboxProfile: string;
  agentProvider: string;
  defaultModel: string;
  defaultEffort: string;
  defaultExecutionEffort: string;
  egressExtraHosts: string | null;
  egressIncludeStandard: string | null;
  repoMode: string;
  manualStepsIssueEnabled: number;
  preWarmEpicLandingCi: number;
  epicClaimAutoRelease: number;
  claudeShipStewardDefer: number;
  mergeWithoutCi: number;
  epicStacksEnabled: number;
  labelDrainAlongsideEpics: number;
  sharedBrowserEnabled: number;
  browserAllowedHosts: string | null;
  claudeAiConnectorsEnabled: number;
  hidden: number;
  pinned: number;
  previewStartScript: string | null;
  previewStartCommand: string | null;
  checkCommand: string | null;
  protectedPathsEnabled: number | null;
  protectedPaths: string | null;
  previewOpenMode: string;
  defaultTaskInstanceId: string | null;
  pluginAllowlist: string | null;
  skillAllowlist: string | null;
  reviewFeedbackMode: string;
  reviewFeedbackBots: string | null;
  reviewFeedbackResolve: number;
  postgresMode: string | null;
  postgresBypassRls: number;
  sharedRepos: string | null;
};

/** Tolerantly parse the persisted mergeTrainPrs JSON back to number[] | null (never throws). */
function parseMergeTrainPrsJson(raw: string | null | undefined): number[] | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    if (parsed.some((el) => typeof el !== "number")) return null;
    return parsed as number[];
  } catch {
    return null;
  }
}

function parseLaunchMetadataJson(raw: string | null | undefined): SessionLaunchMetadata | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const m = parsed as Partial<SessionLaunchMetadata>;
    if (!["user", "generated", "scheduled"].includes(m.sourceKind as string)) return null;
    if (typeof m.prompt !== "string") return null;
    if (!Array.isArray(m.attachments)) return null;
    return m as SessionLaunchMetadata;
  } catch {
    return null;
  }
}

function launchMetadataJson(value: SessionLaunchMetadata | null | undefined): string | null {
  return value ? JSON.stringify(value) : null;
}

/** One gh grant audit row (#4119). `permission` is an opt-in permission, or `repo:<owner/name>` for
 *  a shared repo. `action`: grant | grant-always (joined the project's list) | revoke | archive |
 *  github-revoke | github-revoke-failed. */
export interface GhGrantLogRow {
  id: number;
  sessionId: string;
  permission: string;
  action: string;
  actor: string;
  detail: string | null;
  at: number;
}

/** Tolerantly parse the persisted gh grants (#4119); unknown permissions are dropped. */
function parseGhGrantsJson(raw: string | null | undefined): GhGrant[] {
  const parsed = safeJsonParse<unknown>(raw ?? null, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (g): g is GhGrant =>
      !!g &&
      typeof g === "object" &&
      isGhOptInPermission(g.permission) &&
      typeof g.grantedAt === "number" &&
      typeof g.grantedBy === "string",
  );
}

/** Tolerantly parse the repos shared with a session. */
function parseSharedRepoGrantsJson(raw: string | null | undefined): SharedRepoGrant[] {
  const parsed = safeJsonParse<unknown>(raw ?? null, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (g): g is SharedRepoGrant =>
      !!g &&
      typeof g === "object" &&
      typeof g.repo === "string" &&
      typeof g.grantedAt === "number" &&
      typeof g.grantedBy === "string",
  );
}

/** Tolerantly parse the persisted artifacts JSON back to SessionArtifact[] (never throws). #3875. */
function parseArtifactsJson(raw: string | null | undefined): SessionArtifact[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (a): a is SessionArtifact =>
        !!a &&
        typeof a === "object" &&
        typeof a.url === "string" &&
        typeof a.title === "string" &&
        typeof a.versions === "number" &&
        typeof a.firstSeenAt === "number" &&
        typeof a.updatedAt === "number" &&
        (typeof a.toolUseId === "string" || a.toolUseId === null) &&
        (a.toolUseIds === undefined ||
          (Array.isArray(a.toolUseIds) &&
            a.toolUseIds.every((t: unknown) => typeof t === "string"))) &&
        (a.hiddenAt === undefined || Number.isFinite(a.hiddenAt)),
    );
  } catch {
    return [];
  }
}

/** Tolerantly parse the persisted manualSteps JSON back to ManualStep[] (never throws). #1059. */
function parseManualStepsJson(raw: string | null | undefined): ManualStep[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s): s is ManualStep =>
        !!s &&
        typeof s === "object" &&
        typeof s.id === "string" &&
        typeof s.text === "string" &&
        typeof s.postMerge === "boolean",
    );
  } catch {
    return [];
  }
}

/** Tolerantly parse the persisted post-merge step JSON back to PostMergeStep[] (never throws). #1061. */
function parsePostMergeStepsJson(raw: string | null | undefined): PostMergeStep[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (s): s is PostMergeStep =>
        !!s &&
        typeof s === "object" &&
        typeof s.id === "string" &&
        typeof s.text === "string" &&
        typeof s.postMerge === "boolean" &&
        (s.doneAt === null || typeof s.doneAt === "number"),
    );
  } catch {
    return [];
  }
}

/** Raw `task_amendments` row (issue #2225). SQLite hands back `retractedAt` as `number | null`. */
type TaskAmendmentRow = {
  id: string;
  sessionId: string;
  text: string;
  createdAt: number;
  retractedAt: number | null;
};

const hydrateTaskAmendment = (r: TaskAmendmentRow): TaskAmendment => ({
  id: r.id,
  sessionId: r.sessionId,
  text: r.text,
  createdAt: r.createdAt,
  retractedAt: r.retractedAt ?? null,
});

/** Raw `plan_revisions` row (#3514). `edits` is the stored JSON. */
type PlanRevisionRow = Omit<PlanRevision, "edits" | "author"> & { author: string; edits: string };

const hydratePlanRevision = (r: PlanRevisionRow): PlanRevision => ({
  sessionId: r.sessionId,
  revision: r.revision,
  author: r.author === "operator" ? "operator" : "agent",
  planHash: r.planHash,
  plan: r.plan,
  edits: JSON.parse(r.edits) as PlanEdit[],
  createdAt: r.createdAt,
});

/** Raw `session_prompt_budget` row joined with its session (issue #1999). */
type PromptBudgetRow = {
  sessionId: string;
  delivery: PromptBudgetDelivery;
  totalChars: number;
  totalBytes: number;
  totalTokens: number;
  blocks: string;
  createdAt: number;
  desig: string;
  repoPath: string;
  agentProvider: AgentProvider;
  auto: number;
};

/** The one projection both prompt-budget reads share, so the get and the list can't diverge.
 *  INNER JOIN — see the table's DDL comment for why an orphan row is deliberately invisible. */
const PROMPT_BUDGET_SELECT = `SELECT b.sessionId, b.delivery, b.totalChars, b.totalBytes,
    b.totalTokens, b.blocks, b.createdAt, s.desig, s.repoPath, s.agentProvider, s.auto
  FROM session_prompt_budget b JOIN sessions s ON s.id = b.sessionId`;

type PostMergeStepsRow = {
  sessionId: string;
  desig: string;
  repoPath: string;
  prNumber: number | null;
  prTitle: string;
  stepsJson: string;
  trackingIssueUrl: string | null;
  trackingIssueNumber: number | null;
  createdAt: number;
  updatedAt: number;
  clearedAt: number | null;
};

function hydratePostMergeSteps(r: PostMergeStepsRow): PostMergeSteps {
  return {
    sessionId: r.sessionId,
    desig: r.desig,
    repoPath: r.repoPath,
    prNumber: r.prNumber ?? null,
    prTitle: r.prTitle,
    steps: parsePostMergeStepsJson(r.stepsJson),
    trackingIssueUrl: r.trackingIssueUrl ?? null,
    trackingIssueNumber: r.trackingIssueNumber ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
    clearedAt: r.clearedAt ?? null,
  };
}

/** Tolerantly parse a persisted string-array JSON column (never throws). */
function parseStringListJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

/** An allowlist column (#3780): SQL NULL — or anything unparseable — reads as `null` ("untouched"),
 *  never as `[]`, which would switch every plugin/skill off. */
function parseNullableStringListJson(raw: string | null | undefined): string[] | null {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string") ? parsed : null;
  } catch {
    return null;
  }
}

function nullableStringListJson(list: string[] | null | undefined): string | null {
  return list ? JSON.stringify(list) : null;
}

const REVIEW_FEEDBACK_MODES: readonly ReviewFeedbackMode[] = [
  "off",
  "manual",
  "autopilot",
  "always",
];

function normalizeReviewFeedbackMode(raw: string | null | undefined): ReviewFeedbackMode {
  return REVIEW_FEEDBACK_MODES.find((m) => m === raw) ?? "autopilot";
}

/** NULL when the list is the preset, so a later preset change still reaches the repo. */
function reviewFeedbackBotsJson(bots: string[] | undefined): string | null {
  if (!bots) return null;
  const preset =
    bots.length === REVIEW_FEEDBACK_PRESET_BOTS.length &&
    bots.every((b, i) => b === REVIEW_FEEDBACK_PRESET_BOTS[i]);
  return preset ? null : JSON.stringify(bots);
}

function normalizePreviewOpenMode(raw: string | null | undefined): RepoConfig["previewOpenMode"] {
  return raw === "inline" || raw === "tab" || raw === "ask" ? raw : "ask";
}

/** Fresh defaults shared by DB fallback and missing fields in a valid repo file. */
export function repoConfigDefaults(): RepoConfig {
  return repoConfigFromRow(null);
}

/**
 * Map a nullable repo_config row to a fully-defaulted RepoConfig.
 * absent → critic on, auto-address off (the spendier loop is explicit opt-in).
 * drain fields default OFF / cap-1 / default-label / ceiling-80. Early-return for the absent
 * row keeps the present-row mapping branch-free (low complexity).
 */
function repoConfigFromRow(r: RepoCfgRow | null): RepoConfig {
  if (!r) {
    return {
      ...REPO_RULE_DEFAULTS,
      maxAuto: 1,
      priorityLabels: [],
      usageCeilingPct: 80,
      sandboxProfile: "inherit",
      agentProvider: "inherit",
      defaultExecutionEffort: "inherit",
      egressExtraHosts: [],
      egressIncludeStandard: "inherit",
      repoMode: "forge",
      epicClaimAutoRelease: false,
      mergeWithoutCi: false,
      sharedBrowserEnabled: false,
      browserAllowedHosts: [],
      claudeAiConnectorsEnabled: false,
      hidden: false,
      pinned: false,
      previewStartScript: null,
      previewStartCommand: null,
      checkCommand: null,
      protectedPathsEnabled: true,
      protectedPaths: null,
      previewOpenMode: "ask",
      defaultTaskInstanceId: null,
      pluginAllowlist: null,
      skillAllowlist: null,
      reviewFeedbackMode: "autopilot",
      reviewFeedbackBots: [...REVIEW_FEEDBACK_PRESET_BOTS],
      reviewFeedbackResolve: false,
      postgresMode: "off",
      postgresBypassRls: false,
      sharedRepos: [],
    };
  }
  return {
    leitrechner: null,
    criticEnabled: !!r.criticEnabled,
    criticAllPrs: !!r.criticAllPrs,
    criticSmellLensEnabled: !!r.criticSmellLensEnabled,
    claudeReviewSkipsCritic: !!r.claudeReviewSkipsCritic,
    autoAddressEnabled: !!r.autoAddressEnabled,
    autopilotEnabled: !!r.autopilotEnabled,
    planGateEnabled: !!r.planGateEnabled,
    autoDrainEnabled: !!r.autoDrainEnabled,
    autoMergeEnabled: !!r.autoMergeEnabled,
    buildQueueEnabled: !!r.buildQueueEnabled,
    draftMode: !!r.draftMode,
    signoffAuthority: r.signoffAuthority as RepoConfig["signoffAuthority"],
    maxAuto: r.maxAuto,
    autoLabel: r.autoLabel,
    priorityLabels: parseStringListJson(r.priorityLabels),
    usageCeilingPct: r.usageCeilingPct,
    // #4586: an unparseable value follows the global default, like an absent row (#2100).
    sandboxProfile: isRepoSandboxSetting(r.sandboxProfile) ? r.sandboxProfile : "inherit",
    agentProvider: normalizeRepoAgentProviderSetting(r.agentProvider) ?? "inherit",
    defaultModel: normalizeRepoDefaultModelSetting(r.defaultModel) ?? "inherit",
    defaultEffort: normalizeRepoDefaultEffortSetting(r.defaultEffort) ?? "inherit",
    defaultExecutionEffort:
      normalizeRepoDefaultEffortSetting(r.defaultExecutionEffort) ?? "inherit",
    egressExtraHosts: parseStringListJson(r.egressExtraHosts),
    egressIncludeStandard: isEgressIncludeStandard(r.egressIncludeStandard)
      ? r.egressIncludeStandard
      : "inherit",
    repoMode: r.repoMode === "lightweight" ? "lightweight" : "forge",
    manualStepsIssueEnabled: !!r.manualStepsIssueEnabled,
    preWarmEpicLandingCi: !!r.preWarmEpicLandingCi,
    epicClaimAutoRelease: !!r.epicClaimAutoRelease,
    claudeShipStewardDefer: !!r.claudeShipStewardDefer,
    mergeWithoutCi: !!r.mergeWithoutCi,
    epicStacksEnabled: !!r.epicStacksEnabled,
    labelDrainAlongsideEpics: !!r.labelDrainAlongsideEpics,
    sharedBrowserEnabled: !!r.sharedBrowserEnabled,
    browserAllowedHosts: parseStringListJson(r.browserAllowedHosts),
    claudeAiConnectorsEnabled: !!r.claudeAiConnectorsEnabled,
    hidden: !!r.hidden,
    pinned: !!r.pinned,
    previewStartScript: r.previewStartScript ?? null,
    previewStartCommand: r.previewStartCommand ?? null,
    checkCommand: r.checkCommand ?? null,
    protectedPathsEnabled: r.protectedPathsEnabled !== 0,
    protectedPaths: parseNullableStringListJson(r.protectedPaths),
    previewOpenMode: normalizePreviewOpenMode(r.previewOpenMode),
    defaultTaskInstanceId: r.defaultTaskInstanceId,
    pluginAllowlist: parseNullableStringListJson(r.pluginAllowlist),
    skillAllowlist: parseNullableStringListJson(r.skillAllowlist),
    reviewFeedbackMode: normalizeReviewFeedbackMode(r.reviewFeedbackMode),
    reviewFeedbackBots: parseNullableStringListJson(r.reviewFeedbackBots) ?? [
      ...REVIEW_FEEDBACK_PRESET_BOTS,
    ],
    reviewFeedbackResolve: !!r.reviewFeedbackResolve,
    postgresMode: isPostgresMode(r.postgresMode) ? r.postgresMode : "off",
    postgresBypassRls: !!r.postgresBypassRls,
    sharedRepos: parseStringListJson(r.sharedRepos),
  };
}

function repoConfigParams(repoPath: string, cfg: RepoConfig): SQLQueryBindings[] {
  return [
    repoPath,
    Number(Boolean(cfg.criticEnabled)),
    Number(Boolean(cfg.criticAllPrs)),
    Number(Boolean(cfg.criticSmellLensEnabled)),
    Number(Boolean(cfg.claudeReviewSkipsCritic)),
    Number(Boolean(cfg.autoAddressEnabled)),
    Number(Boolean(cfg.autopilotEnabled)),
    Number(Boolean(cfg.planGateEnabled)),
    Number(Boolean(cfg.autoDrainEnabled)),
    Number(Boolean(cfg.autoMergeEnabled)),
    Number(Boolean(cfg.buildQueueEnabled)),
    Number(Boolean(cfg.draftMode)),
    cfg.signoffAuthority,
    cfg.maxAuto,
    cfg.autoLabel,
    JSON.stringify(cfg.priorityLabels ?? []),
    cfg.usageCeilingPct,
    cfg.sandboxProfile,
    cfg.agentProvider ?? "inherit",
    cfg.defaultModel,
    cfg.defaultEffort,
    cfg.defaultExecutionEffort ?? "inherit",
    JSON.stringify(cfg.egressExtraHosts ?? []),
    cfg.egressIncludeStandard ?? "inherit",
    cfg.repoMode,
    Number(Boolean(cfg.manualStepsIssueEnabled)),
    Number(Boolean(cfg.preWarmEpicLandingCi)),
    Number(Boolean(cfg.epicClaimAutoRelease)),
    Number(Boolean(cfg.claudeShipStewardDefer)),
    Number(Boolean(cfg.mergeWithoutCi)),
    Number(Boolean(cfg.epicStacksEnabled)),
    Number(Boolean(cfg.labelDrainAlongsideEpics)),
    Number(Boolean(cfg.sharedBrowserEnabled)),
    JSON.stringify(cfg.browserAllowedHosts ?? []),
    Number(Boolean(cfg.claudeAiConnectorsEnabled)),
    Number(Boolean(cfg.hidden)),
    Number(Boolean(cfg.pinned)),
    cfg.previewStartScript ?? null,
    cfg.previewStartCommand ?? null,
    cfg.checkCommand ?? null,
    Number(cfg.protectedPathsEnabled !== false),
    nullableStringListJson(cfg.protectedPaths),
    cfg.previewOpenMode,
    cfg.defaultTaskInstanceId ?? null,
    nullableStringListJson(cfg.pluginAllowlist),
    nullableStringListJson(cfg.skillAllowlist),
    cfg.reviewFeedbackMode ?? "autopilot",
    reviewFeedbackBotsJson(cfg.reviewFeedbackBots),
    Number(Boolean(cfg.reviewFeedbackResolve)),
    cfg.postgresMode ?? "off",
    Number(Boolean(cfg.postgresBypassRls)),
    JSON.stringify(cfg.sharedRepos ?? []),
    Date.now(),
  ];
}

type LocalPrRow = {
  number: number;
  repoPath: string;
  branch: string;
  base: string;
  state: string;
  createdAt: number;
  mergedAt: number | null;
};

function localPrFromRow(r: LocalPrRow): LocalPr {
  return {
    number: r.number,
    repoPath: r.repoPath,
    branch: r.branch,
    base: r.base,
    state: r.state === "merged" ? "merged" : "open",
    createdAt: r.createdAt,
    mergedAt: r.mergedAt ?? null,
  };
}

/** Minimum length for a non-exact step-id prefix to be resolvable. 8 = the conventional
 *  short-UUID form (the first UUID segment, e.g. `1444d473`) shown in logs/progress summaries.
 *  Below this we refuse to resolve: a shorter unique prefix could silently bind to the WRONG
 *  step after a re-PUT regenerates ids, so we return not-found with guidance rather than guess. */
export const STEP_ID_PREFIX_MIN = 8;

/** Outcome of resolving a posted step id against a session's actual step ids. */
export type StepIdResolution =
  | { ok: true; id: string }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "ambiguous"; matches: string[] };

/**
 * Pure resolver: map a posted `idOrPrefix` onto one of `ids` (a session's step ids).
 *
 * Exact match is checked FIRST and wins unconditionally, so an id that also happens to be a
 * prefix of another id resolves to itself. This exact-first ordering is LOAD-BEARING: step ids
 * are no longer all fixed-length UUIDs — an agent may own a short stable id (e.g. "s1") via a
 * verbatim `id` on PUT (see `replaceBuildQueue`). A short id is below `STEP_ID_PREFIX_MIN`, so it
 * never prefix-resolves; it resolves only by this exact match. (Server-generated ids remain
 * 36-char UUIDs, for which equal-length ⇒ prefix ⇒ identical, so exact-first is also defensive
 * there.) It is unit-tested with both a synthetic UUID-prefix collision and a short exact id.
 *
 * Failing an exact match, an unambiguous prefix of ≥ STEP_ID_PREFIX_MIN chars resolves to the
 * single id it prefixes; >1 match is `ambiguous`; 0 matches (or a too-short non-exact id) is
 * `not-found`.
 */
export function resolveStepId(ids: string[], idOrPrefix: string): StepIdResolution {
  if (ids.includes(idOrPrefix)) return { ok: true, id: idOrPrefix };
  if (idOrPrefix.length < STEP_ID_PREFIX_MIN) return { ok: false, reason: "not-found" };
  const matches = ids.filter((id) => id.startsWith(idOrPrefix));
  if (matches.length === 1) return { ok: true, id: matches[0]! };
  if (matches.length > 1) return { ok: false, reason: "ambiguous", matches };
  return { ok: false, reason: "not-found" };
}

/** Keyed submissions of POST /api/sessions (#2761, src/dispatch.ts): reserved BEFORE any hold or
 *  spawn so a retried or concurrent request with the same Idempotency-Key never runs twice, and so
 *  the outcome survives a restart. Kept, not pruned — one row per keyed submission. */
const DISPATCHES_DDL = `CREATE TABLE IF NOT EXISTS dispatches (
  id TEXT PRIMARY KEY, state TEXT NOT NULL, payloadHash TEXT, repoPath TEXT,
  sessionId TEXT, heldId TEXT, reason TEXT, code TEXT, httpStatus INTEGER,
  createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL)`;

/** Keyed answers to one native question (#4352, src/question-answer.ts): reserved BEFORE any key is
 *  typed, so a retried or concurrent request with the same key never types twice and its receipt
 *  survives a restart. No question or answer text. Kept, not pruned — one row per keyed answer. */
const QUESTION_ANSWERS_DDL = `CREATE TABLE IF NOT EXISTS question_answers (
  key TEXT PRIMARY KEY, sessionId TEXT NOT NULL, repoPath TEXT NOT NULL, payloadHash TEXT NOT NULL,
  decisionRef TEXT NOT NULL, revision TEXT NOT NULL, state TEXT NOT NULL, code TEXT,
  keysSent INTEGER, keysTotal INTEGER, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL)`;

/** Tasks this Shepherd sent to a connected machine (#2763, src/remote-instances/dispatch.ts): stored
 *  BEFORE they are sent, so a retry goes out again under the same `id` to the same `instanceId`.
 *  `clientKey` is the submitter's Idempotency-Key; `id` is what the machine receives as its own.
 *  `uploads` (#2766): the machine's paths for the task's attachments, once uploaded. `project`
 *  (#2775): the forge slug a waiting task is matched on when its machine comes back. */
const REMOTE_DISPATCHES_DDL = `CREATE TABLE IF NOT EXISTS remote_dispatches (
  id TEXT PRIMARY KEY, clientKey TEXT NOT NULL UNIQUE, instanceId TEXT NOT NULL,
  payloadHash TEXT NOT NULL, wireBody TEXT NOT NULL, state TEXT NOT NULL,
  sessionId TEXT, heldId TEXT, reason TEXT, code TEXT, httpStatus INTEGER,
  createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, uploads TEXT, project TEXT)`;

/** Host-wide heavy-check slot jobs (#3181, src/heavy-slot.ts). Persisted so the queue order, the
 *  holders and their process binding survive a restart; finished rows stay a while as the history
 *  wait estimates are taken from (`etaKey`, `startedAt`→`releasedAt`). */
const HEAVY_SLOT_JOBS_DDL = `CREATE TABLE IF NOT EXISTS heavy_slot_jobs (
  id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, command TEXT NOT NULL, cwd TEXT,
  etaKey TEXT NOT NULL, state TEXT NOT NULL, enqueuedAt INTEGER NOT NULL,
  offerExpiresAt INTEGER, startedAt INTEGER, finishedAt INTEGER, releasedAt INTEGER,
  exitCode INTEGER, pgid INTEGER, dropReason TEXT,
  head TEXT, treeHash TEXT)`;

const HEAVY_SLOT_JOB_COLUMNS = `id, sessionId, command, cwd, etaKey, state, enqueuedAt,
  offerExpiresAt, startedAt, finishedAt, releasedAt, exitCode, pgid, dropReason, head, treeHash`;

const REMOTE_DISPATCH_COLUMNS = `id, clientKey, instanceId, payloadHash, wireBody, state, sessionId,
  heldId, reason, code, httpStatus, createdAt, updatedAt, uploads, project`;

/** Steering reports kept: a year of weekly runs (#4175). */
const STEERING_REPORTS_KEPT = 52;

interface SteeringReportRow {
  id: string;
  createdAt: number;
  windowStart: number;
  windowEnd: number;
  trigger: SteeringReport["trigger"];
  status: SteeringReport["status"];
  error: string | null;
  model: string | null;
  report: string | null;
}

/** Stuck reports kept: a year of weekly runs (#4600). */
const STUCK_REPORTS_KEPT = 52;

type StuckReportRow = Omit<StuckReport, "body"> & { report: string | null };

function hydrateStuckReport(row: StuckReportRow): StuckReport {
  let body: StuckReport["body"] = null;
  try {
    body = row.report ? (JSON.parse(row.report) as StuckReport["body"]) : null;
  } catch {
    // best-effort: a corrupt body still yields the scalar columns
  }
  return {
    id: row.id,
    createdAt: row.createdAt,
    windowStart: row.windowStart,
    windowEnd: row.windowEnd,
    trigger: row.trigger,
    status: row.status,
    error: row.error,
    steerError: row.steerError,
    model: row.model,
    body,
  };
}

function hydrateSteeringReport(row: SteeringReportRow): SteeringReport {
  let body: Partial<Pick<SteeringReport, "sample" | "sessions" | "labels" | "tables">> = {};
  try {
    body = row.report ? (JSON.parse(row.report) as typeof body) : {};
  } catch {
    // best-effort: a corrupt body still yields the scalar columns
  }
  return {
    id: row.id,
    createdAt: row.createdAt,
    windowStart: row.windowStart,
    windowEnd: row.windowEnd,
    trigger: row.trigger,
    status: row.status,
    error: row.error,
    model: row.model,
    sample: body.sample ?? null,
    sessions: body.sessions ?? [],
    labels: body.labels ?? null,
    tables: body.tables ?? null,
  };
}

/**
 * Fresh-install DDL for `reviewer_spawns`. Exported so the fresh-schema path can be tested in
 * isolation — running this ALONE (without migrateReviewerSpawnColumns) must already yield every
 * column. A forgotten inline column would otherwise be silently repaired by the migration on the
 * same constructor pass, leaving the fresh path broken but the end-state test green (issue #1816).
 * `providerSessionId` is the Codex-native rollout id, persisted once resolution is proven.
 */
export const REVIEWER_SPAWNS_DDL = `CREATE TABLE IF NOT EXISTS reviewer_spawns (
  reviewerSessionId TEXT PRIMARY KEY,
  taskSessionId     TEXT NOT NULL,
  kind              TEXT NOT NULL,
  worktreePath      TEXT NOT NULL,
  reviewerProvider  TEXT,
  model             TEXT,
  reviewerEffort    TEXT,
  spawnedAt         INTEGER NOT NULL,
  completedAt       INTEGER,
  inputTokens       INTEGER,
  outputTokens      INTEGER,
  cacheReadTokens   INTEGER,
  cacheWriteTokens  INTEGER,
  cacheWrite1hTokens INTEGER,
  totalTokens       INTEGER,
  providerSessionId TEXT,
  outcome           TEXT,
  planDrift         TEXT,
  reviewedPlanHash  TEXT,
  planSnapshot      TEXT,
  planQuestionApplied INTEGER NOT NULL DEFAULT 0)`;

export interface PlanWindow {
  id: number;
  startedAt: number;
  /** Exclusive end, or null while the planner is still active. */
  endedAt: number | null;
}

export class SessionStore implements CapStore, CreditStore, ModelWeekStore {
  private db: Database;

  private addMissingColumns(table: string, columns: Record<string, string>): void {
    const existing = this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
    for (const [name, definition] of Object.entries(columns)) {
      if (!existing.some((c) => c.name === name)) {
        this.db.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
      }
    }
  }

  readonly planDecisions: PlanDecisionStore;

  listPlanFormClarifications(sessionId: string, windowId: number, cutoff: number) {
    return this.planDecisions.clarifications(sessionId, windowId, cutoff);
  }

  constructor(path: string) {
    this.db = new Database(path);
    // Enforce FK constraints (enforces session_usage_bucket → session_usage cascade).
    // Must be set immediately after open, BEFORE any DDL — it is a no-op inside a transaction.
    this.db.run("PRAGMA foreign_keys = ON");
    // Wait (don't throw) on a held lock. The external hourly backup (#1080) holds a SHARED read
    // lock for the duration of its `VACUUM INTO`; without a busy_timeout a concurrent write commit
    // here would get SQLITE_BUSY immediately and throw on the event loop. Snapshotting a small DB
    // is sub-second, so the worst-case wait is a brief, bounded stall — not a crash. Keep equal to
    // BUSY_TIMEOUT_MS in scripts/backup.ts.
    this.db.run("PRAGMA busy_timeout = 5000");
    // Everything below is ONE transaction. A fresh open fires 133 write statements: 44
    // CREATE TABLE IF NOT EXISTS (41 here, REVIEWER_SPAWNS_DDL, DISPATCHES_DDL,
    // REMOTE_DISPATCHES_DDL, and terminal_claims inside
    // migrateSessionColumns), 10 index creations (9 here plus that method's partial unique
    // index), 73 ALTER TABLE column adds behind PRAGMA table_info probes, and 3 seed INSERTs.
    // Each one left to autocommit pays SQLite's full rollback-journal fsync cycle — 310ms per open
    // on a fast NVMe, seconds on CI's disk, which is what times out the disk-backed migration
    // tests in test/store.test.ts. Batched: ~9ms. It also makes migration atomic — a crash mid-boot
    // now leaves the last consistent schema instead of a half-migrated DB.
    // Two constraints keep this correct: `PRAGMA foreign_keys` is a no-op inside a transaction,
    // so it MUST stay above the BEGIN (it does); and nothing in here may VACUUM or set
    // journal_mode, neither of which can run in a transaction. Nested `this.db.transaction(...)`
    // calls (migrateBuildQueueStepsPk) are fine — bun:sqlite runs those as SAVEPOINTs.
    this.db.run("BEGIN");
    this.db.run(`CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY, desig TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
      repoPath TEXT NOT NULL, baseBranch TEXT NOT NULL, branch TEXT,
      worktreePath TEXT NOT NULL, isolated INTEGER NOT NULL,
      herdrSession TEXT NOT NULL, herdrAgentId TEXT NOT NULL,
      claudeSessionId TEXT NOT NULL DEFAULT '',
      providerSessionId TEXT NOT NULL DEFAULT '',
      agentProvider TEXT NOT NULL DEFAULT 'claude',
      model TEXT, effort TEXT, status TEXT NOT NULL, lastState TEXT NOT NULL,
      auto INTEGER NOT NULL DEFAULT 0, issueNumber INTEGER,
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, archivedAt INTEGER)`);
    // Autonomous-tier dry runs (#4598): one row per probe session (before any
    // session read: READ_COLS derives `probe` from it). Machine-local, never replicated.
    this.db.run(`CREATE TABLE IF NOT EXISTS autonomy_probes (
      sessionId TEXT PRIMARY KEY, repoPath TEXT NOT NULL, startedAt INTEGER NOT NULL,
      reportJson TEXT, reportedAt INTEGER)`);
    this.db.run(
      `CREATE INDEX IF NOT EXISTS autonomy_probes_repo ON autonomy_probes(repoPath, startedAt)`,
    );
    this.migrateSessionColumns();
    this.normalizeCleanTerminalStatus();
    this.db.run(`CREATE TABLE IF NOT EXISTS session_git_cache (
      sessionId TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      gitJson TEXT NOT NULL,
      updatedAt INTEGER NOT NULL)`);
    // #4584: the session's latest stop-gate pass — the revision the check passed on, read by the
    // autopilot completion gate. Goes with the sessions row.
    this.db.run(`CREATE TABLE IF NOT EXISTS stop_gate_passes (
      sessionId TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      head TEXT NOT NULL, clean INTEGER NOT NULL, command TEXT NOT NULL,
      passedAt INTEGER NOT NULL)`);
    // #4119: append-only audit of opt-in gh permission grants (grant / revoke / archive / the
    // GitHub-side token revoke outcome). No FK: the audit outlives a forgotten session row.
    this.db.run(`CREATE TABLE IF NOT EXISTS gh_grant_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sessionId TEXT NOT NULL, permission TEXT NOT NULL, action TEXT NOT NULL,
      actor TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL)`);
    this.db.run(`CREATE INDEX IF NOT EXISTS gh_grant_log_session ON gh_grant_log(sessionId, id)`);
    // #4122: append-only audit of per-repo agent secrets handed to a task spawn — one row per
    // injected NAME per spawn, never a value. No FK: the audit outlives a forgotten session row.
    this.db.run(`CREATE TABLE IF NOT EXISTS agent_secret_log (
      sessionId TEXT NOT NULL, repoPath TEXT NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL)`);
    this.db.run(
      `CREATE INDEX IF NOT EXISTS agent_secret_log_repo ON agent_secret_log(repoPath, name)`,
    );
    // Observed durations of finished green CI jobs, per repo and job name — the "usual" run time
    // the session status panel compares a running job against. Fed from the PR polls Shepherd
    // already makes (no extra forge calls); bounded per job by recordCiJobDurations.
    this.db.run(`CREATE TABLE IF NOT EXISTS ci_job_durations (
      repoPath TEXT NOT NULL, name TEXT NOT NULL, startedAt INTEGER NOT NULL,
      durationMs INTEGER NOT NULL, PRIMARY KEY (repoPath, name, startedAt))`);
    this.db.run(`CREATE TABLE IF NOT EXISTS github_read_cache (
      slug TEXT NOT NULL, kind TEXT NOT NULL, entryKey TEXT NOT NULL,
      version INTEGER NOT NULL, contentKey TEXT, fetchedAt INTEGER NOT NULL, dataJson TEXT NOT NULL,
      PRIMARY KEY (slug, kind, entryKey))`);
    // Repos the operator opened in the UI (#2837) — one input of the warm set. Its own table, not a
    // repo_config column: creating a repo_config row would flip automationRowExists.
    this.db.run(`CREATE TABLE IF NOT EXISTS repo_opened (
      repoPath TEXT PRIMARY KEY, openedAt INTEGER NOT NULL)`);
    this.db.run(`CREATE TABLE IF NOT EXISTS task_seq (
      id INTEGER PRIMARY KEY CHECK (id = 1), next INTEGER NOT NULL)`);
    // Seed once from the high-water mark of existing desigs (TASK-NN) + 1, or 1 on a fresh DB.
    // SUBSTR offset strips the fixed DESIG_PREFIX; SQLite SUBSTR is 1-based so offset = prefix.length + 1.
    // INSERT OR IGNORE keeps this idempotent.
    // NB: this guarantees no *future* reuse but does not de-duplicate desig collisions a pre-fix
    // DB may already hold (the old COUNT(*) scheme reused numbers after a prune). We deliberately
    // don't renumber historical rows: a desig is stamped into that task's already-created branch
    // name + PR title, so rewriting it would desync the label from its real-world artifacts.
    this.db.run(`INSERT OR IGNORE INTO task_seq (id, next)
      VALUES (1, (SELECT COALESCE(MAX(CAST(SUBSTR(desig, ${DESIG_PREFIX.length + 1}) AS INTEGER)), 0) + 1 FROM sessions))`);
    this.db.run(`CREATE TABLE IF NOT EXISTS usage_caps (
      window TEXT PRIMARY KEY, cap REAL NOT NULL, resetAt INTEGER NOT NULL,
      pct INTEGER NOT NULL, scrapedAt INTEGER NOT NULL)`);
    this.db.run(`CREATE TABLE IF NOT EXISTS usage_credit (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      spent REAL NOT NULL, cap REAL NOT NULL, currency TEXT NOT NULL,
      pct INTEGER NOT NULL, resetAt INTEGER, scrapedAt INTEGER NOT NULL)`);
    // Per-model weekly passthrough sub-limits (e.g. "Current week (Fable)"): one row per model,
    // keyed by model — so surfacing another model's sub-limit later needs no schema migration.
    this.db.run(`CREATE TABLE IF NOT EXISTS usage_model_week (
      model TEXT PRIMARY KEY,
      pct INTEGER NOT NULL, resetAt INTEGER, scrapedAt INTEGER NOT NULL)`);
    this.db.run(`CREATE TABLE IF NOT EXISTS usage_caps_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      window TEXT NOT NULL, cap REAL NOT NULL, resetAt INTEGER NOT NULL,
      pct INTEGER NOT NULL, scrapedAt INTEGER NOT NULL)`);
    this.db.run(
      `CREATE INDEX IF NOT EXISTS usage_caps_history_window_ts ON usage_caps_history (window, scrapedAt)`,
    );
    this.db.run(`CREATE TABLE IF NOT EXISTS usage_credit_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      spent REAL NOT NULL, cap REAL NOT NULL, currency TEXT NOT NULL,
      pct INTEGER NOT NULL, resetAt INTEGER, scrapedAt INTEGER NOT NULL)`);
    this.db.run(
      `CREATE INDEX IF NOT EXISTS usage_credit_history_ts ON usage_credit_history (scrapedAt)`,
    );
    this.db.run(`CREATE TABLE IF NOT EXISTS held_tasks (
      id TEXT PRIMARY KEY,
      repoPath TEXT NOT NULL,
      input TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT 'usage'
    )`);
    this.migrateHeldTaskColumns();
    // Operator schedules (#3469) + their append-only run log. UNIQUE(scheduleId, slotKey) is the
    // claim-before-spawn gate: a slot's row is written BEFORE the launch, so a crash or restart
    // mid-spawn can never fire it twice.
    this.db.run(`CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      repoPath TEXT NOT NULL,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      days INTEGER NOT NULL,
      timesJson TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      launchJson TEXT NOT NULL,
      baselineAt INTEGER NOT NULL,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL
    )`);
    this.db.run(`CREATE TABLE IF NOT EXISTS schedule_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scheduleId TEXT NOT NULL,
      slotKey TEXT NOT NULL,
      outcome TEXT NOT NULL,
      sessionId TEXT,
      reason TEXT,
      at INTEGER NOT NULL,
      UNIQUE (scheduleId, slotKey)
    )`);
    // Base-moved notice state (#2589): the base tip a session was last told about (or already
    // contains) and when it was last steered. No row = anchor at the session's baseCommit.
    this.db.run(`CREATE TABLE IF NOT EXISTS base_notices (
      sessionId TEXT PRIMARY KEY,
      sha TEXT NOT NULL,
      notifiedAt INTEGER
    )`);
    // small key/value store for runtime-configurable settings (e.g. repoRoot)
    this.db.run(`CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    // Judge (decision-model) spend, one row per local day (issue #2369). Persisted rather than
    // counted in memory because an in-memory ceiling resets on restart, which makes it escapable by
    // exactly the crash-loop it exists to bound. `noticeAt` is the once-per-day latch for the
    // ceiling-reached notification, in the DB for the same reason. Pruned by age in the daily sweep
    // — a day-keyed table has no parent to cascade from, so nothing else would ever remove a row.
    this.db.run(`CREATE TABLE IF NOT EXISTS judge_spend (
      day TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0,
      usd REAL NOT NULL DEFAULT 0, noticeAt INTEGER)`);
    // Blocked-pane backstop (#2375). One row per decided episode: what the regexes flagged, the
    // tail they flagged it on, and what the judge said about it. This is the SHADOW LOG the arming
    // decision reads — it must therefore record agreements as well as disagreements, or there is no
    // negative class to measure against. Pruned by age in the daily sweep (no parent to cascade
    // from), and the tail is clipped at the call site since these rows are bulky.
    this.db.run(`CREATE TABLE IF NOT EXISTS block_judge_log (
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, shape TEXT NOT NULL, tail TEXT NOT NULL,
      p REAL, delayMs INTEGER NOT NULL, reason TEXT NOT NULL, mode TEXT NOT NULL,
      model TEXT, costUsd REAL NOT NULL DEFAULT 0, ts INTEGER NOT NULL)`);
    this.db.run(`CREATE INDEX IF NOT EXISTS block_judge_log_ts ON block_judge_log (ts)`);
    this.db.run(`CREATE TABLE IF NOT EXISTS repo_config (
      repoPath TEXT PRIMARY KEY, criticEnabled INTEGER NOT NULL DEFAULT 1,
      criticAllPrs INTEGER NOT NULL DEFAULT 0,
      autoDrainEnabled INTEGER NOT NULL DEFAULT 0,
      autoMergeEnabled INTEGER NOT NULL DEFAULT 0,
      maxAuto INTEGER NOT NULL DEFAULT 1,
      autoLabel TEXT NOT NULL DEFAULT 'shepherd:auto',
      priorityLabels TEXT NOT NULL DEFAULT '[]',
      usageCeilingPct INTEGER NOT NULL DEFAULT 80,
      repoMode TEXT NOT NULL DEFAULT 'forge',
      updatedAt INTEGER NOT NULL)`);
    this.migrateRepoConfigColumns();
    this.migrateFirstRunMarker();
    this.migrateSandboxInherit();
    this.migratePostgresImage();
    // On-demand Postgres leases (#4232): one per session holding a clone DB on the shared server.
    this.db.run(`CREATE TABLE IF NOT EXISTS postgres_leases (
      sessionId TEXT PRIMARY KEY, repoPath TEXT NOT NULL, db TEXT NOT NULL, role TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active', createdAt INTEGER NOT NULL)`);
    // #4270: existing leases were provisioned before squat checks depended on it → verified.
    if (
      !(this.db.query(`PRAGMA table_info(postgres_leases)`).all() as { name: string }[]).some(
        (c) => c.name === "roleVerified",
      )
    )
      this.db.run(`ALTER TABLE postgres_leases ADD COLUMN roleVerified INTEGER NOT NULL DEFAULT 1`);
    // Project-bootstrap state (#3105). Its own table, NOT repo_config columns: creating a
    // repo_config row for a new project would flip automationRowExists and skip the new-repo
    // default seeding. `off` = no row, so the table holds only bootstrapped repos (no prune).
    this.db.run(`CREATE TABLE IF NOT EXISTS repo_bootstrap (
      repoPath TEXT PRIMARY KEY, state TEXT NOT NULL, phase INTEGER NOT NULL DEFAULT 1,
      overrideAt INTEGER, updatedAt INTEGER NOT NULL)`);
    // #3112: when the CURRENT phase began — boot reconcile only counts facts newer than it, so a
    // re-activated repo never advances on an older run's merges. Legacy rows backfill updatedAt.
    if (
      !(this.db.query(`PRAGMA table_info(repo_bootstrap)`).all() as { name: string }[]).some(
        (c) => c.name === "phaseAt",
      )
    ) {
      this.db.run(`ALTER TABLE repo_bootstrap ADD COLUMN phaseAt INTEGER`);
      this.db.run(`UPDATE repo_bootstrap SET phaseAt = updatedAt`);
    }
    // #3411: a bootstrap merge's phase advance held until the default branch's CI is green.
    if (
      !(this.db.query(`PRAGMA table_info(repo_bootstrap)`).all() as { name: string }[]).some(
        (c) => c.name === "ciPendingAt",
      )
    ) {
      this.db.run(`ALTER TABLE repo_bootstrap ADD COLUMN ciPendingAt INTEGER`);
      this.db.run(`ALTER TABLE repo_bootstrap ADD COLUMN ciPendingSessionId TEXT`);
      this.db.run(`ALTER TABLE repo_bootstrap ADD COLUMN ciPendingSha TEXT`);
    }
    this.db.run(`CREATE TABLE IF NOT EXISTS local_prs (
      number    INTEGER PRIMARY KEY AUTOINCREMENT,
      repoPath  TEXT NOT NULL,
      branch    TEXT NOT NULL,
      base      TEXT NOT NULL,
      state     TEXT NOT NULL DEFAULT 'open',
      createdAt INTEGER NOT NULL,
      mergedAt  INTEGER,
      UNIQUE(repoPath, branch)
    )`);
    // Delivery metrics (#2151 R1). One row per task session carrying the PR timestamps that are
    // otherwise destroyed: `archive()` deletes the session's git cache outright, and
    // `pruneArchivedSessions` hard-deletes the sessions row at 30 days. Archive-decoupled by the
    // same rule as reviewer_spawns / post_merge_steps — NO FK, deliberately absent from the prune
    // cascade, own retention sweep. Display fields are denormalized so a row still reads once the
    // sessions row is gone. Forward-only: nothing backfills rows for pre-existing sessions (only
    // `mergedAt` of existing rows is filled, from `epic_integrated` — backfillEpicChildMergedAt).
    this.db.run(`CREATE TABLE IF NOT EXISTS delivery_facts (
      sessionId   TEXT PRIMARY KEY,
      repoPath    TEXT NOT NULL,
      desig       TEXT NOT NULL DEFAULT '',
      issueNumber INTEGER,
      prNumber    INTEGER,
      createdAt   INTEGER NOT NULL,
      prOpenedAt  INTEGER,
      mergedAt    INTEGER,
      firstCiHeadSha    TEXT,
      firstCiConclusion TEXT,
      updatedAt   INTEGER NOT NULL)`);
    this.migrateDeliveryFactColumns();
    this.db.run(`CREATE INDEX IF NOT EXISTS delivery_facts_merged ON delivery_facts (mergedAt)`);
    // Permanent daily counts over signals, reviewer_spawns and delivery_facts (src/daily-stats.ts).
    // Deliberately never pruned: it exists to outlive those tables' retention windows.
    this.db.run(`CREATE TABLE IF NOT EXISTS daily_stats (
      day TEXT NOT NULL, repoPath TEXT NOT NULL, metric TEXT NOT NULL, value INTEGER NOT NULL,
      PRIMARY KEY (day, repoPath, metric)) WITHOUT ROWID`);
    this.db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`, [
      DAILY_STATS_SINCE_KEY,
      String(Date.now()),
    ]);
    this.db.run(`CREATE TABLE IF NOT EXISTS reviews (
      sessionId TEXT PRIMARY KEY, headSha TEXT NOT NULL, patchId TEXT NOT NULL DEFAULT '',
      decision TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '', summaryCode TEXT, body TEXT NOT NULL DEFAULT '',
      findings TEXT NOT NULL DEFAULT '[]', findingsMeta TEXT NOT NULL DEFAULT '[]',
      addressRound INTEGER NOT NULL DEFAULT 0,
      addressCap INTEGER NOT NULL DEFAULT 3, errorRound INTEGER NOT NULL DEFAULT 0,
      streakReviews INTEGER NOT NULL DEFAULT 0, reviewedPatchIds TEXT NOT NULL DEFAULT '[]',
      seenNoteIds TEXT NOT NULL DEFAULT '[]',
      finalRoundPending INTEGER NOT NULL DEFAULT 0,
      finalRoundTimeoutMs INTEGER NOT NULL DEFAULT 900000,
      planDrift TEXT, planDriftNote TEXT,
      url TEXT, updatedAt INTEGER NOT NULL)`);
    this.migrateReviewColumns();
    this.db.run(`CREATE TABLE IF NOT EXISTS pr_reviews (
      repoPath TEXT NOT NULL, prNumber INTEGER NOT NULL,
      headSha TEXT NOT NULL, patchId TEXT NOT NULL DEFAULT '',
      decision TEXT NOT NULL DEFAULT '',
      reviewedPatchIds TEXT NOT NULL DEFAULT '[]',
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (repoPath, prNumber))`);
    this.db.run(`CREATE TABLE IF NOT EXISTS plan_gates (
      sessionId TEXT PRIMARY KEY, planHash TEXT NOT NULL DEFAULT '',
      decision TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', summaryCode TEXT, body TEXT NOT NULL DEFAULT '',
      findings TEXT NOT NULL DEFAULT '[]', round INTEGER NOT NULL DEFAULT 0,
      cap INTEGER NOT NULL DEFAULT 3, approved INTEGER NOT NULL DEFAULT 0,
      plan TEXT NOT NULL DEFAULT '', updatedAt INTEGER NOT NULL,
      blocks TEXT NOT NULL DEFAULT '[]',
      answeredQuestionKeys TEXT NOT NULL DEFAULT '[]',
      reviewerProvider TEXT,
      reviewerModel TEXT,
      reviewerEffort TEXT,
      livePlanHash TEXT,
      approvedAt INTEGER)`);
    this.migratePlanGateColumns();
    this.initPlanWindows();
    this.planDecisions = new PlanDecisionStore(this.db);
    this.migratePlanFormIds();
    // Plan revisions (#3514): every plan text a review started on, and every operator edit with
    // its edits. Numbered per session from 1; `edits` is a JSON PlanEdit[] ('[]' for the agent).
    this.db.run(`CREATE TABLE IF NOT EXISTS plan_revisions (
      sessionId TEXT NOT NULL,
      revision INTEGER NOT NULL,
      author TEXT NOT NULL,
      planHash TEXT NOT NULL,
      plan TEXT NOT NULL,
      edits TEXT NOT NULL DEFAULT '[]',
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (sessionId, revision))`);
    this.initProviderHandoffs();
    // Lasting steer constraints (#4590): re-injected after a Claude compaction. Hard delete.
    this.db.run(`CREATE TABLE IF NOT EXISTS lasting_constraints (
      id TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      text TEXT NOT NULL,
      createdAt INTEGER NOT NULL)`);
    this.db.run(
      `CREATE INDEX IF NOT EXISTS idx_lasting_constraints_session ON lasting_constraints (sessionId, createdAt)`,
    );
    // Operator task amendments (#2225). APPEND-ONLY BY DESIGN: no method anywhere updates `text`,
    // so an authorization record can never be rewritten after the fact. `retractedAt` is the soft
    // delete — a retracted row stops reaching every prompt but stays in the operator's record.
    // A fresh table (not a sessions column), so the generic `update()` whitelist is not in play.
    this.db.run(`CREATE TABLE IF NOT EXISTS task_amendments (
      id TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      text TEXT NOT NULL,
      createdAt INTEGER NOT NULL,
      retractedAt INTEGER)`);
    this.db.run(
      `CREATE INDEX IF NOT EXISTS idx_task_amendments_session ON task_amendments (sessionId, createdAt)`,
    );
    this.db.run(`CREATE TABLE IF NOT EXISTS recaps (
      sessionId TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      headSha TEXT NOT NULL DEFAULT '',
      base TEXT NOT NULL DEFAULT '',
      verdict TEXT,
      headline TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      skipReason TEXT,
      failureReason TEXT,
      diffState TEXT,
      openItems TEXT NOT NULL DEFAULT '[]',
      changedFiles TEXT NOT NULL DEFAULT '[]',
      spawnSessionId TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '',
      model TEXT,
      spawnedAt INTEGER NOT NULL,
      generatedAt INTEGER,
      updatedAt INTEGER NOT NULL,
      blocks TEXT NOT NULL DEFAULT '[]',
      pendingDiff TEXT NOT NULL DEFAULT '[]')`);
    // migrate recaps that predate the changedFiles column (existing rows default to none)
    const recapCols = this.db.query(`PRAGMA table_info(recaps)`).all() as { name: string }[];
    if (!recapCols.some((c) => c.name === "changedFiles")) {
      this.db.run(`ALTER TABLE recaps ADD COLUMN changedFiles TEXT NOT NULL DEFAULT '[]'`);
    }
    if (!recapCols.some((c) => c.name === "blocks")) {
      this.db.run(`ALTER TABLE recaps ADD COLUMN blocks TEXT NOT NULL DEFAULT '[]'`);
    }
    if (!recapCols.some((c) => c.name === "pendingDiff")) {
      this.db.run(`ALTER TABLE recaps ADD COLUMN pendingDiff TEXT NOT NULL DEFAULT '[]'`);
    }
    // skipReason: JSON RecapSkip ({code, params}) for a coded `failed` skip, rendered per-locale in
    // the UI. Legacy failed rows predate it (NULL) and keep rendering their baked headline/body prose.
    if (!recapCols.some((c) => c.name === "skipReason")) {
      this.db.run(`ALTER TABLE recaps ADD COLUMN skipReason TEXT`);
    }
    if (!recapCols.some((c) => c.name === "failureReason")) {
      this.db.run(`ALTER TABLE recaps ADD COLUMN failureReason TEXT`);
    }
    if (!recapCols.some((c) => c.name === "diffState")) {
      this.db.run(`ALTER TABLE recaps ADD COLUMN diffState TEXT`);
    }
    // migrate recaps that predate the base column (legacy rows default to '' — the dedup's
    // legacy guard then never force-regenerates them on base alone).
    if (!recapCols.some((c) => c.name === "base")) {
      this.db.run(`ALTER TABLE recaps ADD COLUMN base TEXT NOT NULL DEFAULT ''`);
    }
    // Manual operator steps — durable post-merge materialization (#1061, epic #1056 P3). One row
    // per merged session carrying its outstanding manual steps so they outlive the session. This
    // table is DELIBERATELY excluded from the pruneArchivedSessions cascade (archive-decoupled,
    // like reviewer_spawns / epic_completed) — owed steps must survive teardown AND the
    // archived-session prune. Display fields (desig/repoPath/prNumber/prTitle) are denormalized so
    // the Owed panel still renders after the underlying sessions row is pruned. clearedAt NULL =
    // still owed; stamped when every step is ticked done or the operator dismisses.
    this.db.run(`CREATE TABLE IF NOT EXISTS post_merge_steps (
      sessionId TEXT PRIMARY KEY,
      desig TEXT NOT NULL DEFAULT '',
      repoPath TEXT NOT NULL DEFAULT '',
      prNumber INTEGER,
      prTitle TEXT NOT NULL DEFAULT '',
      stepsJson TEXT NOT NULL DEFAULT '[]',
      trackingIssueUrl TEXT,
      trackingIssueNumber INTEGER,
      createdAt INTEGER NOT NULL,
      updatedAt INTEGER NOT NULL,
      clearedAt INTEGER)`);
    this.db.run(
      `CREATE INDEX IF NOT EXISTS post_merge_steps_cleared ON post_merge_steps (clearedAt)`,
    );
    // The Herd Rundown feature was removed; drop its per-day digest table. Historical
    // `rundown` rows in `reviewer_spawns` are deliberately KEPT — they carry real token
    // spend the usage breakdown still attributes.
    this.db.run(`DROP TABLE IF EXISTS herd_digests`);
    // Exact reviewer-cost attribution. Keyed by the *reviewer's* forced --session-id (which
    // locates its transcript), NOT the task — and deliberately carries NO foreign key to
    // `sessions`. `reviews`/`plan_gates` are keyed by the task sessionId and get deleted on
    // archive + cascade-pruned, so reviewer (critic/plan-gate) token burn vanishes with the
    // task. This table is the separate, append-only, archive-decoupled record that survives
    // both, so post-hoc cost reports can still attribute that burn. Each spawn forces a fresh
    // UUID, so a plain INSERT never collides on the PK.
    this.db.run(REVIEWER_SPAWNS_DDL);
    this.migrateReviewerSpawnColumns();
    this.db.run(
      `CREATE INDEX IF NOT EXISTS reviewer_spawns_task ON reviewer_spawns (taskSessionId)`,
    );
    // A rollout is owned by exactly one spawn: a partial UNIQUE index makes a duplicate
    // providerSessionId impossible (the many NULL rows don't collide), the safety net behind
    // setReviewerSpawnProviderSessionId's code-level guard (issue #1816).
    this.db.run(
      `CREATE UNIQUE INDEX IF NOT EXISTS reviewer_spawns_provider_session
         ON reviewer_spawns (providerSessionId) WHERE providerSessionId IS NOT NULL`,
    );
    this.db.run(`CREATE TABLE IF NOT EXISTS signals (
      id TEXT PRIMARY KEY, repoPath TEXT NOT NULL, sessionId TEXT,
      kind TEXT NOT NULL, payload TEXT NOT NULL, ts INTEGER NOT NULL)`);
    this.db.run(`CREATE INDEX IF NOT EXISTS signals_repo_ts ON signals (repoPath, ts)`);
    // #2863: the PR head a steer (`reply` signal) was sent on, so the loop check can tell "same
    // failure, same head" from "new head, new failure". NULL when no PR was cached.
    this.addMissingColumns("signals", { headSha: "TEXT" });
    // #4600 stuck report: `detail` is a block's category (permission, question, …) and `resolvedAt`
    // when the operator wait ended (the block cleared, the Action Request settled). NULL when not
    // recorded — older rows, other kinds, or an episode whose end was never observed.
    this.addMissingColumns("signals", { detail: "TEXT", resolvedAt: "INTEGER" });
    // Maintain loop (#2157). Readings are UPSERTED per band key — one row per band, bounded by the
    // band count, so they need no retention sweep. They deliberately do NOT live in `signals`: the
    // `incident_spike` band counts `signals` BY KIND, so a breach written there would feed the very
    // band that emitted it and amplify itself every sweep.
    this.db.run(`CREATE TABLE IF NOT EXISTS maintain_readings (
      bandKey TEXT PRIMARY KEY, bandId TEXT NOT NULL, repoPath TEXT, subject TEXT,
      tier INTEGER NOT NULL, value REAL NOT NULL, sampleN INTEGER NOT NULL,
      belowMinSample INTEGER NOT NULL, evaluatedAt INTEGER NOT NULL)`);
    // Append-only diagnosis-run log. This is the COOLDOWN ANCHOR, not just an audit trail: a row is
    // written for every run including the ones that file nothing (observe mode), which is what
    // bounds spend to one diagnosis per band per cooldown in EVERY configuration.
    this.db.run(`CREATE TABLE IF NOT EXISTS maintain_runs (
      id TEXT PRIMARY KEY, bandKey TEXT NOT NULL, bandId TEXT NOT NULL,
      tier INTEGER NOT NULL, value REAL NOT NULL, worktreePath TEXT NOT NULL,
      agentName TEXT NOT NULL, spawnSessionId TEXT NOT NULL, spawnedAt INTEGER NOT NULL,
      completedAt INTEGER, outcome TEXT, issueNumber INTEGER, issueUrl TEXT)`);
    this.db.run(
      `CREATE INDEX IF NOT EXISTS maintain_runs_band ON maintain_runs (bandKey, spawnedAt)`,
    );
    this.retireLearnings(path);
    this.retireTelemetry();
    // Up Next readiness scores (#2535), keyed by a content hash that already folds in the model
    // (`readinessHash`), so an edited issue or a model re-pin simply misses and is rescored — no
    // invalidation path. Only a usable `p` is ever stored: an unusable answer stays uncached and is
    // retried on the next refresh. Content-addressed rows have no parent to cascade from, so the
    // daily sweep's `pruneReadiness` age bound is the only thing that removes one.
    this.db.run(`CREATE TABLE IF NOT EXISTS up_next_readiness (
      hash TEXT PRIMARY KEY, p REAL NOT NULL, model TEXT NOT NULL, scoredAt INTEGER NOT NULL)`);
    // Steering reports (#4175). `report` is the JSON body (sample, sessions, labels, tables);
    // the scalar columns are what a listing needs without parsing it. Bounded by
    // insertSteeringReport, which keeps the newest STEERING_REPORTS_KEPT rows.
    this.db.run(`CREATE TABLE IF NOT EXISTS steering_reports (
      id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, windowStart INTEGER NOT NULL,
      windowEnd INTEGER NOT NULL, trigger TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
      model TEXT, report TEXT)`);
    // Stuck reports (#4600): same shape as steering_reports; `report` is the JSON body. Bounded by
    // insertStuckReport, which keeps the newest STUCK_REPORTS_KEPT rows.
    this.db.run(`CREATE TABLE IF NOT EXISTS stuck_reports (
      id TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, windowStart INTEGER NOT NULL,
      windowEnd INTEGER NOT NULL, trigger TEXT NOT NULL, status TEXT NOT NULL, error TEXT,
      steerError TEXT, model TEXT, report TEXT)`);
    // PK is composite (sessionId, id): step ids are scoped to a session so an agent may own a
    // short stable id (e.g. "s1") that survives a re-PUT, without colliding with the same id in
    // another session. Every build_queue_steps query is already session-scoped.
    this.db.run(`CREATE TABLE IF NOT EXISTS build_queue_steps (
      id TEXT NOT NULL, sessionId TEXT NOT NULL, position INTEGER NOT NULL,
      title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
      PRIMARY KEY (sessionId, id))`);
    this.migrateBuildQueueStepsPk();
    this.db.run(
      `CREATE INDEX IF NOT EXISTS build_queue_steps_session ON build_queue_steps (sessionId, position)`,
    );
    this.db.run(`CREATE TABLE IF NOT EXISTS build_queue_state (
      sessionId TEXT PRIMARY KEY, approved INTEGER NOT NULL DEFAULT 0, approvalKind TEXT, updatedAt INTEGER NOT NULL)`);
    // Epic-authoring draft (issue #1507): one per session. `children`/acceptance/nonGoals are
    // JSON blobs (replaced wholesale on each PUT — no per-row status like build_queue). `status`
    // drives the CAS materialize lifecycle; `materializedChildren` (key→number JSON) enables
    // partial-failure resume.
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_draft (
      sessionId TEXT PRIMARY KEY,
      parentTitle TEXT NOT NULL DEFAULT '',
      parentBody TEXT NOT NULL DEFAULT '',
      acceptanceCriteria TEXT NOT NULL DEFAULT '[]',
      nonGoals TEXT NOT NULL DEFAULT '[]',
      children TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'draft',
      materializedChildren TEXT NOT NULL DEFAULT '{}',
      parentNumber INTEGER,
      parentUrl TEXT,
      updatedAt INTEGER NOT NULL,
      revision INTEGER NOT NULL DEFAULT 0)`);
    this.addMissingColumns("epic_draft", { revision: "INTEGER NOT NULL DEFAULT 0" });
    // Crash recovery: any row left 'materializing' at boot is orphaned (no materialize survives a
    // restart — single-process ownership), so revert it to 'draft' (retaining materializedChildren)
    // so the operator can re-approve and resume. See src/epic-author.ts + the approve route.
    this.resetOrphanedEpicDraftMaterialize();
    // Scoped, durable per-plugin key/value (issue #1124). Plugins reach this ONLY via
    // ctx.state — they never touch the session schema. Composite PK keeps each plugin's
    // keys isolated; values are plugin-authored JSON strings.
    this.db.run(`CREATE TABLE IF NOT EXISTS plugin_state (
      pluginId TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updatedAt INTEGER NOT NULL,
      PRIMARY KEY (pluginId, key))`);
    // migrate build_queue_state rows that predate the approvalKind column (legacy rows NULL = unknown kind)
    const bqStateCols = this.db.query(`PRAGMA table_info(build_queue_state)`).all() as {
      name: string;
    }[];
    if (!bqStateCols.some((c) => c.name === "approvalKind"))
      this.db.run(`ALTER TABLE build_queue_state ADD COLUMN approvalKind TEXT`);
    // One stamp per workflow-protocol comment posted on a session's backlog issue
    // (issue-log: `waiting:<pr>` / `merged:<pr>`), so each transition comments exactly
    // once per PR across restarts and CI flaps.
    this.db.run(`CREATE TABLE IF NOT EXISTS issue_log (
      sessionId TEXT NOT NULL, key TEXT NOT NULL, createdAt INTEGER NOT NULL,
      PRIMARY KEY (sessionId, key))`);
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_run (
      repoPath TEXT PRIMARY KEY, parentIssueNumber INTEGER NOT NULL,
      mode TEXT NOT NULL DEFAULT 'auto', status TEXT NOT NULL DEFAULT 'idle', updatedAt INTEGER NOT NULL)`);
    this.addMissingColumns("epic_run", {
      agentProvider: "TEXT",
      model: "TEXT",
      effort: "TEXT",
      ignoreUsageCeiling: "INTEGER NOT NULL DEFAULT 0",
      landing: "TEXT NOT NULL DEFAULT 'integration'",
      machine: "TEXT",
    });
    // #2624: epics queued behind the repo's leading epic, promoted in `position` order when the
    // leader completes — each with its own settings, so a promotion never resets them to defaults.
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_queue (
      repoPath TEXT NOT NULL, parentIssueNumber INTEGER NOT NULL, position INTEGER NOT NULL,
      mode TEXT NOT NULL DEFAULT 'auto', agentProvider TEXT, model TEXT, effort TEXT,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (repoPath, parentIssueNumber))`);
    this.addMissingColumns("epic_queue", {
      landing: "TEXT NOT NULL DEFAULT 'integration'",
      machine: "TEXT",
    });
    // The remembered settings of an epic that neither holds the repo's epic_run row nor waits in
    // its queue — so editing an idle epic never has to touch (and so supersede) the leading run.
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_settings (
      repoPath TEXT NOT NULL, parentIssueNumber INTEGER NOT NULL,
      mode TEXT NOT NULL DEFAULT 'auto', agentProvider TEXT, model TEXT, effort TEXT,
      updatedAt INTEGER NOT NULL,
      PRIMARY KEY (repoPath, parentIssueNumber))`);
    this.addMissingColumns("epic_settings", {
      landing: "TEXT NOT NULL DEFAULT 'integration'",
      machine: "TEXT",
    });
    // Why an epic last stopped leading its repo (EpicRunEnd) — the epic_run row is overwritten by
    // the next run, so without this an ended or superseded epic cannot say why it does not run.
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_run_end (
      repoPath TEXT NOT NULL, parentIssueNumber INTEGER NOT NULL,
      cause TEXT NOT NULL, successor INTEGER, at INTEGER NOT NULL, via TEXT,
      PRIMARY KEY (repoPath, parentIssueNumber))`);
    // #645: the pinned integration-branch name, keyed PER EPIC (repoPath, parentIssueNumber)
    // — NOT on epic_run, which is one-row-per-repo and superseded when a new epic starts on that
    // repo, so a pin stored there would be inherited by the next epic and would outlive its own
    // epic's landing. A dedicated row per epic stays correct across supersession + into landing.
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_branch (
      repoPath TEXT NOT NULL, parentIssueNumber INTEGER NOT NULL,
      branch TEXT NOT NULL,
      PRIMARY KEY (repoPath, parentIssueNumber))`);
    this.migrateEpicBranchColumns();
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_integrated (
      repoPath TEXT NOT NULL, parentIssueNumber INTEGER NOT NULL, childNumber INTEGER NOT NULL,
      createdAt INTEGER NOT NULL,
      PRIMARY KEY (repoPath, parentIssueNumber, childNumber))`);
    this.migrateEpicIntegratedColumns();
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_completed (
      repoPath TEXT NOT NULL, parentIssueNumber INTEGER NOT NULL,
      parentTitle TEXT NOT NULL, completedAt INTEGER NOT NULL,
      dismissedAt INTEGER,
      childrenJson TEXT NOT NULL,
      landingPrNumber INTEGER,
      landingPrUrl TEXT,
      landingState TEXT NOT NULL DEFAULT 'pending',
      landingAttempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (repoPath, parentIssueNumber))`);
    this.migrateEpicCompletedColumns();
    // The epic clock (EpicClock), keyed PER EPIC like epic_branch (#645) — not on epic_run, which
    // one-row-per-repo supersession overwrites — so an epic keeps its clock across supersession and
    // into landing. Never pruned, like every other epic_* table: rows are bounded by epics.
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_clock (
      repoPath TEXT NOT NULL, parentIssueNumber INTEGER NOT NULL,
      startedAt INTEGER NOT NULL, pausedAt INTEGER,
      pausesJson TEXT NOT NULL DEFAULT '[]',
      landingStartedAt INTEGER, landedAt INTEGER, firstFinishAt INTEGER,
      PRIMARY KEY (repoPath, parentIssueNumber))`);
    this.migrateEpicClockColumns();
    this.backfillEpicClocks();
    this.backfillEpicChildMergedAt();
    // #645: a child whose PR targets a base other than the pinned epic branch is parked here at
    // retire (fail-closed: not merged, not integrated). Keyed per child; the row is the throttle
    // anchor (bounds prReviewMeta to ≤1/child/~60s while stuck) and the assembleEpic warning source.
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_base_mismatch (
      repoPath TEXT NOT NULL, parentIssueNumber INTEGER NOT NULL, childNumber INTEGER NOT NULL,
      actualBase TEXT NOT NULL, prNumber INTEGER, checkedAt INTEGER NOT NULL,
      PRIMARY KEY (repoPath, parentIssueNumber, childNumber))`);
    // #2069: one row per epic child whose PR Shepherd linked into a GitHub stack — the memo that
    // makes the composition pass idempotent across ticks and restarts. Keyed like its
    // `epic_integrated` sibling and, like every other epic_* table, never pruned: rows are bounded
    // by children-per-epic and there is no epic teardown path in this store to hang one off.
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_stack (
      repoPath TEXT NOT NULL, parentIssueNumber INTEGER NOT NULL, childNumber INTEGER NOT NULL,
      stackNumber INTEGER NOT NULL, prNumber INTEGER NOT NULL,
      baseBranch TEXT NOT NULL, position INTEGER NOT NULL, createdAt INTEGER NOT NULL,
      PRIMARY KEY (repoPath, parentIssueNumber, childNumber))`);
    // #3197: when an incremental epic's layer PR was observed merged (incremental children never
    // get an `epic_integrated` row). Null while unmerged, and always null for integration epics.
    this.addMissingColumns("epic_stack", { landedAt: "INTEGER" });
    // #2070: a stack that lost a middle layer. GitHub has no reorder/drop-one API, so the repair is
    // unstack-and-recreate: the drain dissolves the stack, DELETES its epic_stack rows and records
    // this marker, which halts stacking for the epic and drives the blocking assembleEpic warning.
    // `strandedJson` is the layers above the lost one — they, not the lost child, decide the clear.
    this.db.run(`CREATE TABLE IF NOT EXISTS epic_stack_wedge (
      repoPath TEXT NOT NULL, parentIssueNumber INTEGER NOT NULL, childNumber INTEGER NOT NULL,
      stackNumber INTEGER NOT NULL, strandedJson TEXT NOT NULL, detectedAt INTEGER NOT NULL,
      PRIMARY KEY (repoPath, parentIssueNumber, childNumber))`);
    // #1944: a DISPLAY-ONLY sidecar for transient-agent spawns that were clamped to fit the OS argv
    // budget, or refused outright. Deliberately NOT `plan_gates`/`reviews`: those are GATING rows,
    // and writing a synthetic `error` verdict there would wipe the findings the planning agent is
    // mid-way through applying (`publishSpawnAbort` writes `findings: []`; an `error` gate resolves
    // to `[]`) — every round, since the failure is deterministic. One row per (session, kind);
    // `inputKey` carries the suppression key (planHash / headSha) so a deterministic failure is not
    // retried on unchanged input, and `steers` bounds the plan gate's refusal steer.
    this.db.run(`CREATE TABLE IF NOT EXISTS spawn_notices (
      sessionId TEXT NOT NULL, kind TEXT NOT NULL,
      severity TEXT NOT NULL, reason TEXT,
      detail TEXT NOT NULL DEFAULT '',
      steers INTEGER NOT NULL DEFAULT 0,
      inputKey TEXT, updatedAt INTEGER NOT NULL,
      PRIMARY KEY (sessionId, kind))`);
    // Per-spawn prompt-budget instrument (issue #1999): total + per-block sizes of the assembled
    // `composeSystemPrompt` payload, so the Claude-5 context-engineering deletions can be scored
    // against a number instead of a vibe. NO foreign key, deliberately: the argv (and therefore this
    // row) is assembled BEFORE `store.create()` inserts the sessions row — the same reason
    // former `session_injected_learnings` had none. The reads INNER JOIN sessions, so a row from a
    // spawn that was then refused simply never surfaces. Such an orphan is also NOT swept: a sweep
    // would race the very window it targets (the row is written, then `prepareSpawn` awaits, then
    // the sessions row lands), and could delete a valid in-flight measurement. Refused spawns are
    // rare and a row is a couple of KB, so leaking them is the cheaper mistake.
    this.db.run(`CREATE TABLE IF NOT EXISTS session_prompt_budget (
      sessionId TEXT PRIMARY KEY, delivery TEXT NOT NULL,
      totalChars INTEGER NOT NULL, totalBytes INTEGER NOT NULL, totalTokens INTEGER NOT NULL,
      blocks TEXT NOT NULL, createdAt INTEGER NOT NULL)`);
    // Prompt A/B enrollment (src/prompt-experiments.ts): which arm a session's spawn prompt was
    // assembled under. Written at assembly, before the sessions row exists — so no foreign key, the
    // session_prompt_budget reasoning above. Outlives the session on purpose: the report joins it
    // with the archive-time usage snapshot, delivery facts and reviewer spawns, and it is pruned on
    // their retention window instead.
    this.db.run(`CREATE TABLE IF NOT EXISTS prompt_experiment_arms (
      sessionId TEXT NOT NULL, experiment TEXT NOT NULL, arm TEXT NOT NULL,
      path TEXT NOT NULL, enrolledAt INTEGER NOT NULL,
      PRIMARY KEY (sessionId, experiment))`);
    this.db.run(`CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
      ua TEXT NOT NULL DEFAULT '', locale TEXT NOT NULL DEFAULT 'en',
      catAgent INTEGER NOT NULL DEFAULT 1, catReviews INTEGER NOT NULL DEFAULT 1,
      catCi INTEGER NOT NULL DEFAULT 1,
      createdAt INTEGER NOT NULL)`);
    // migrate push tables that predate per-device locale (drives notification language)
    const pushCols = this.db.query(`PRAGMA table_info(push_subscriptions)`).all() as {
      name: string;
    }[];
    if (!pushCols.some((c) => c.name === "locale")) {
      this.db.run(`ALTER TABLE push_subscriptions ADD COLUMN locale TEXT NOT NULL DEFAULT 'en'`);
    }
    // migrate push tables that predate per-category selection (default: all categories on,
    // preserving the prior all-or-nothing behavior for existing devices)
    this.addMissingColumns("push_subscriptions", {
      catAgent: "INTEGER NOT NULL DEFAULT 1",
      catReviews: "INTEGER NOT NULL DEFAULT 1",
      catCi: "INTEGER NOT NULL DEFAULT 1",
      // last (re-)registration, for the settings device list (#2696); NULL reads as createdAt
      registeredAt: "INTEGER",
      // relayed notifications of connected machines' sessions (#3058); off until a device asks
      relayRemote: "INTEGER NOT NULL DEFAULT 0",
      coveredInstances: "TEXT NOT NULL DEFAULT '[]'",
    });
    // Named machine bearer tokens minted from the HUD (#2082). Only the SHA-256 of the plaintext
    // is stored — `hint` is the last 4 plaintext chars so the list can render `shp_…a9Fz`.
    // `lastUsedAt` / `expiresAt` are NULL for "never used" / "never expires".
    // `scope` is one of TOKEN_SCOPES (#2083); the route policy lives in src/token-scopes.ts.
    this.db.run(`CREATE TABLE IF NOT EXISTS access_tokens (
      id TEXT PRIMARY KEY, name TEXT NOT NULL,
      tokenHash TEXT NOT NULL UNIQUE, hint TEXT NOT NULL,
      createdAt INTEGER NOT NULL, lastUsedAt INTEGER, expiresAt INTEGER,
      scope TEXT NOT NULL DEFAULT 'full')`);
    // migrate tokens minted before per-token scopes (#2083). The column DEFAULT is the whole
    // migration: every pre-existing token keeps the full reach it was minted with, so no client
    // breaks on upgrade. New tokens carry whatever the mint request chose.
    this.addMissingColumns("access_tokens", {
      scope: "TEXT NOT NULL DEFAULT 'full'",
      repoPaths: "TEXT",
    });
    // Connected machines (#2759): other Shepherds this one reaches with a token minted THERE. Keyed
    // by the remote's own instance ID, so one machine can be connected once. `token` is the
    // plaintext credential for that machine (it has to be presented) and never leaves the server;
    // `label` NULL = show the `reportedName` the machine itself reports.
    this.db.run(`CREATE TABLE IF NOT EXISTS remote_instances (
      instanceId TEXT PRIMARY KEY, url TEXT NOT NULL, token TEXT NOT NULL,
      label TEXT, reportedName TEXT NOT NULL, createdAt INTEGER NOT NULL)`);
    this.db.run(`CREATE TABLE IF NOT EXISTS session_usage (
      sessionId      TEXT PRIMARY KEY,
      desig          TEXT NOT NULL,
      name           TEXT NOT NULL DEFAULT '',
      claudeSessionId TEXT NOT NULL DEFAULT '',
      repoPath       TEXT NOT NULL,
      model          TEXT NOT NULL,
      input          INTEGER NOT NULL,
      output         INTEGER NOT NULL,
      cacheRead      INTEGER NOT NULL,
      cacheWrite     INTEGER NOT NULL,
      total          INTEGER NOT NULL,
      weightedUnits  REAL NOT NULL,
      cacheReadUnits REAL NOT NULL,
      messageCount   INTEGER NOT NULL,
      byModel        TEXT NOT NULL DEFAULT '{}',
      rawByModel     TEXT NOT NULL DEFAULT '{}',
      createdAt      INTEGER NOT NULL,
      archivedAt     INTEGER NOT NULL,
      snapshotAt     INTEGER NOT NULL)`);
    this.db.run(`CREATE TABLE IF NOT EXISTS session_usage_bucket (
      sessionId      TEXT NOT NULL,
      bucketStart    INTEGER NOT NULL,
      input          INTEGER NOT NULL,
      output         INTEGER NOT NULL,
      cacheRead      INTEGER NOT NULL,
      cacheWrite     INTEGER NOT NULL,
      weightedUnits  REAL NOT NULL,
      cacheReadUnits REAL NOT NULL,
      byModel        TEXT NOT NULL DEFAULT '{}',
      rawByModel     TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (sessionId, bucketStart),
      FOREIGN KEY (sessionId) REFERENCES session_usage(sessionId) ON DELETE CASCADE
    )`);
    this.db.run(
      `CREATE INDEX IF NOT EXISTS session_usage_bucket_start ON session_usage_bucket (bucketStart)`,
    );
    // migrate session_usage rows that predate the human-readable name column (legacy rows
    // default to '' — the usage UI falls back to showing the desig alone for those)
    const usageCols = this.db.query(`PRAGMA table_info(session_usage)`).all() as { name: string }[];
    if (!usageCols.some((c) => c.name === "name")) {
      this.db.run(`ALTER TABLE session_usage ADD COLUMN name TEXT NOT NULL DEFAULT ''`);
    }
    this.addMissingColumns("session_usage", {
      rawByModel: "TEXT NOT NULL DEFAULT '{}'",
    });
    this.addMissingColumns("session_usage_bucket", {
      rawByModel: "TEXT NOT NULL DEFAULT '{}'",
    });
    // provenance column (see SessionUsageRow.claudeSessionId): legacy rows default to '',
    // which the archived-usage read tolerates as "pre-provenance"
    if (!usageCols.some((c) => c.name === "claudeSessionId")) {
      this.db.run(`ALTER TABLE session_usage ADD COLUMN claudeSessionId TEXT NOT NULL DEFAULT ''`);
    }
    // #4126: PR review feedback ingested per session. The item id is the dedupe key: a restart or
    // an edited comment never re-sends. `primed` rows predate the cutoff and are never shown.
    this.db.run(`CREATE TABLE IF NOT EXISTS review_feedback (
      sessionId TEXT NOT NULL, itemId TEXT NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL,
      isBot INTEGER NOT NULL, reviewState TEXT, path TEXT, line INTEGER, parentReviewId TEXT,
      body TEXT NOT NULL, createdAt INTEGER NOT NULL, status TEXT NOT NULL,
      sentAt INTEGER, sentBy TEXT,
      PRIMARY KEY (sessionId, itemId))`);
    // #4139: resolve bookkeeping; a table created by #4126 lacks these.
    this.addMissingColumns("review_feedback", {
      threadId: "TEXT",
      sentHeadSha: "TEXT",
      resolvedAt: "INTEGER",
    });
    this.db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)`, [
      REVIEW_FEEDBACK_ACTIVATED_KEY,
      String(Date.now()),
    ]);
    this.db.run(DISPATCHES_DDL);
    this.db.run(QUESTION_ANSWERS_DDL);
    this.db.run(REMOTE_DISPATCHES_DDL);
    this.db.run(HEAVY_SLOT_JOBS_DDL);
    // A table created before #3554 has no revision columns; a fresh one already has both.
    this.addMissingColumns("heavy_slot_jobs", { head: "TEXT", treeHash: "TEXT" });
    // Per-session newest-first lookups (lastHeavySlotResults) without a table scan.
    this.db.run(
      `CREATE INDEX IF NOT EXISTS heavy_slot_jobs_session_finished
         ON heavy_slot_jobs (sessionId, finishedAt DESC, id DESC)`,
    );
    // A table created before #2766 has no `uploads`, before #2775 no `project`; a fresh one already
    // has both (no write here).
    this.addMissingColumns("remote_dispatches", { uploads: "TEXT", project: "TEXT" });
    this.addMissingColumns("schedules", {
      intervalJson: "TEXT",
      usageLimitJson: "TEXT",
      tokenBudget: "INTEGER",
    });
    this.addMissingColumns("schedule_runs", {
      usageJson: "TEXT",
      pausedUntil: "INTEGER",
      tokensUsed: "INTEGER",
      budgetNotApplied: "TEXT",
    });
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS schedule_runs_history ON schedule_runs (scheduleId, at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS schedule_runs_at ON schedule_runs (at);
    `);
    // Commits the whole bootstrap (see the BEGIN above). No try/ROLLBACK: a throw here escapes the
    // constructor, so no caller ever holds this store, and SQLite discards the open transaction
    // when the handle is finalized. Deliberately no wrapping block — that would re-indent the
    // ~480 lines above and collide with every branch that appends a table here.
    this.db.run("COMMIT");
  }

  // ── settings (key/value) ─────────────────────────────────────────────────
  getSetting(key: string): string | null {
    const r = this.db.query(`SELECT value FROM settings WHERE key = ?`).get(key) as {
      value: string;
    } | null;
    return r ? r.value : null;
  }

  setSetting(key: string, value: string): void {
    this.db.run(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      [key, value],
    );
  }

  deleteSetting(key: string): void {
    this.db.run(`DELETE FROM settings WHERE key = ?`, [key]);
  }

  // ── access_tokens (named machine bearer tokens, issue #2082) ─────────────
  // Persistence only: minting, hashing and verification live in AccessTokenService
  // (src/access-tokens.ts), which holds the hot-path lookup map in memory.

  /** Every token, newest first. Rows carry the HASH — the plaintext exists only in the mint response. */
  listAccessTokens(): AccessTokenRow[] {
    const rows = this.db
      .query(
        `SELECT id, name, tokenHash, hint, createdAt, lastUsedAt, expiresAt, scope, repoPaths
       FROM access_tokens ORDER BY createdAt DESC`,
      )
      .all() as Array<Omit<AccessTokenRow, "repoPaths"> & { repoPaths: string | null }>;
    return rows.map((row) => ({ ...row, repoPaths: decodeStoredRepoPaths(row.repoPaths) }));
  }

  updateAccessTokenRepos(id: string, repoPaths: string[] | null): boolean {
    return (
      this.db.run("UPDATE access_tokens SET repoPaths = ? WHERE id = ?", [
        repoPaths === null ? null : JSON.stringify(repoPaths),
        id,
      ]).changes > 0
    );
  }

  insertAccessToken(row: AccessTokenRow): void {
    this.db.run(
      `INSERT INTO access_tokens (id, name, tokenHash, hint, createdAt, lastUsedAt, expiresAt, scope, repoPaths)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.id,
        row.name,
        row.tokenHash,
        row.hint,
        row.createdAt,
        row.lastUsedAt,
        row.expiresAt,
        row.scope,
        row.repoPaths === null ? null : JSON.stringify(row.repoPaths),
      ],
    );
  }

  /** True when a row was actually removed — the route turns a false into a 404. */
  deleteAccessToken(id: string): boolean {
    return this.db.run(`DELETE FROM access_tokens WHERE id = ?`, [id]).changes > 0;
  }

  touchAccessToken(id: string, at: number): void {
    this.db.run(`UPDATE access_tokens SET lastUsedAt = ? WHERE id = ?`, [at, id]);
  }

  // ── remote_instances (connected machines, issue #2759) ───────────────────
  // Persistence only: probing and connection state live in RemoteInstanceService
  // (src/remote-instances/service.ts), which is also the only reader of `token`.

  listRemoteInstances(): RemoteInstanceRow[] {
    return this.db
      .query(
        `SELECT instanceId, url, token, label, reportedName, createdAt
         FROM remote_instances ORDER BY createdAt, instanceId`,
      )
      .all() as RemoteInstanceRow[];
  }

  getRemoteInstance(instanceId: string): RemoteInstanceRow | null {
    return this.db
      .query(
        `SELECT instanceId, url, token, label, reportedName, createdAt
         FROM remote_instances WHERE instanceId = ?`,
      )
      .get(instanceId) as RemoteInstanceRow | null;
  }

  insertRemoteInstance(row: RemoteInstanceRow): void {
    this.db.run(
      `INSERT INTO remote_instances (instanceId, url, token, label, reportedName, createdAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [row.instanceId, row.url, row.token, row.label, row.reportedName, row.createdAt],
    );
  }

  /** True when the row exists — the route turns a false into a 404. */
  updateRemoteInstanceLabel(instanceId: string, label: string | null): boolean {
    return (
      this.db.run(`UPDATE remote_instances SET label = ? WHERE instanceId = ?`, [label, instanceId])
        .changes > 0
    );
  }

  updateRemoteInstanceReportedName(instanceId: string, reportedName: string): void {
    this.db.run(`UPDATE remote_instances SET reportedName = ? WHERE instanceId = ?`, [
      reportedName,
      instanceId,
    ]);
  }

  deleteRemoteInstance(instanceId: string): boolean {
    return (
      this.db.run(`DELETE FROM remote_instances WHERE instanceId = ?`, [instanceId]).changes > 0
    );
  }

  // ── heavy_slot_jobs (host-wide heavy-check slot, issue #3181) ─────────────
  // Persistence only: the queue, the brake and the process binding live in HeavySlotService
  // (src/heavy-slot.ts) and its pure core (src/heavy-slot-core.ts).

  listHeavySlotJobs(states: readonly HeavyJobState[]): HeavyJob[] {
    if (states.length === 0) return [];
    return this.db
      .query(
        `SELECT ${HEAVY_SLOT_JOB_COLUMNS} FROM heavy_slot_jobs
         WHERE state IN (${states.map(() => "?").join(", ")}) ORDER BY enqueuedAt, id`,
      )
      .all(...states) as HeavyJob[];
  }

  upsertHeavySlotJob(job: HeavyJob): void {
    this.db.run(
      `INSERT OR REPLACE INTO heavy_slot_jobs (${HEAVY_SLOT_JOB_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        job.id,
        job.sessionId,
        job.command,
        job.cwd,
        job.etaKey,
        job.state,
        job.enqueuedAt,
        job.offerExpiresAt,
        job.startedAt,
        job.finishedAt,
        job.releasedAt,
        job.exitCode,
        job.pgid,
        job.dropReason,
        job.head,
        job.treeHash,
      ],
    );
  }

  /** The latest job per session whose command has exited and whose source state was captured
   *  (#3554). Still-lingering jobs count: the exit code is known. One window pass, not a
   *  per-row correlated subquery: that was O(N²) over the unindexed table and blocked the loop
   *  for seconds on every GET /api/heavy-slot. */
  lastHeavySlotResults(): HeavyJob[] {
    return this.db
      .query(
        `SELECT ${HEAVY_SLOT_JOB_COLUMNS} FROM (
           SELECT ${HEAVY_SLOT_JOB_COLUMNS}, ROW_NUMBER() OVER (
             PARTITION BY sessionId ORDER BY finishedAt DESC, id DESC) AS rn
           FROM heavy_slot_jobs
           WHERE finishedAt IS NOT NULL AND treeHash IS NOT NULL AND state IN ('lingering', 'done'))
         WHERE rn = 1`,
      )
      .all() as HeavyJob[];
  }

  /** Slot occupancy (ms) of the most recent completed jobs, newest first, per eta key —
   *  `perKey` each. Dropped jobs never count: their occupancy says nothing about the command. */
  heavySlotDurations(perKey: number): Map<string, number[]> {
    const rows = this.db
      .query(
        `SELECT etaKey, releasedAt - startedAt AS ms FROM heavy_slot_jobs
         WHERE state = 'done' AND startedAt IS NOT NULL AND releasedAt IS NOT NULL
         ORDER BY releasedAt DESC`,
      )
      .all() as { etaKey: string; ms: number }[];
    const out = new Map<string, number[]>();
    for (const { etaKey, ms } of rows) {
      const list = out.get(etaKey) ?? [];
      if (list.length < perKey) list.push(ms);
      out.set(etaKey, list);
    }
    return out;
  }

  /** Delete finished (done/dropped) rows released before `before`. */
  pruneHeavySlotJobs(before: number): number {
    return this.db.run(
      `DELETE FROM heavy_slot_jobs WHERE state IN ('done', 'dropped') AND releasedAt < ?`,
      [before],
    ).changes;
  }

  // ── remote_dispatches (tasks sent to connected machines, issue #2763) ──────
  // Persistence only: sending, retrying and the outcome rules live in RemoteDispatcher
  // (src/remote-instances/dispatch.ts).

  /** Store a dispatch before it is sent. False when its client key (or id) is already taken — the
   *  caller then reads the row that won. */
  insertRemoteDispatch(row: RemoteDispatchRow): boolean {
    return (
      this.db.run(
        `INSERT INTO remote_dispatches (id, clientKey, instanceId, payloadHash, wireBody, state,
           sessionId, heldId, reason, code, httpStatus, createdAt, updatedAt, uploads, project)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        [
          row.id,
          row.clientKey,
          row.instanceId,
          row.payloadHash,
          row.wireBody,
          row.state,
          row.sessionId,
          row.heldId,
          row.reason,
          row.code,
          row.httpStatus,
          row.createdAt,
          row.updatedAt,
          row.uploads,
          row.project,
        ],
      ).changes === 1
    );
  }

  getRemoteDispatchByKey(clientKey: string): RemoteDispatchRow | null {
    return (
      (this.db
        .query(`SELECT ${REMOTE_DISPATCH_COLUMNS} FROM remote_dispatches WHERE clientKey = ?`)
        .get(clientKey) as RemoteDispatchRow | null) ?? null
    );
  }

  getRemoteDispatch(id: string): RemoteDispatchRow | null {
    return (
      (this.db
        .query(`SELECT ${REMOTE_DISPATCH_COLUMNS} FROM remote_dispatches WHERE id = ?`)
        .get(id) as RemoteDispatchRow | null) ?? null
    );
  }

  /** Spawns the drain sent to other machines for `project` (client keys `drain/…`, see
   *  src/drain-remote.ts) that may still be on their way or running there, updated since `since`;
   *  newest first. */
  listDrainRemoteDispatches(project: string, since: number): RemoteDispatchRow[] {
    return this.db
      .query(
        `SELECT ${REMOTE_DISPATCH_COLUMNS} FROM remote_dispatches
         WHERE project = ? AND clientKey LIKE 'drain/%' AND updatedAt >= ?
           AND state IN ('sending', 'unknown', 'held', 'started')
         ORDER BY createdAt DESC, id`,
      )
      .all(project, since) as RemoteDispatchRow[];
  }

  /** Dispatches not settled for good, oldest first: the ones no machine has confirmed yet (#2774:
   *  `sending`, `unknown`, `canceling`), the ones waiting here for their machine and the ones held
   *  there (#2775: `waiting`, `held`). What the reconciler follows up and the herd shows. */
  listOpenRemoteDispatches(): RemoteDispatchRow[] {
    return this.db
      .query(
        `SELECT ${REMOTE_DISPATCH_COLUMNS} FROM remote_dispatches
         WHERE state IN ('sending', 'unknown', 'canceling', 'waiting', 'held')
         ORDER BY createdAt, id`,
      )
      .all() as RemoteDispatchRow[];
  }

  /** The operator cancels a dispatch no machine has confirmed (#2774), or one its machine holds
   *  (#2775). Never from any other state: a known outcome is never turned into a cancel. */
  markRemoteDispatchCanceling(id: string, now = Date.now()): boolean {
    return (
      this.db.run(
        `UPDATE remote_dispatches SET state = 'canceling', updatedAt = ?
           WHERE id = ? AND state IN ('sending', 'unknown', 'held')`,
        [now, id],
      ).changes === 1
    );
  }

  // A waiting dispatch (#2775) was never sent, so each of these writes only while it still waits:
  // whichever of a send, a redirect or a cancel gets there first wins, and the others see `false`.

  /** It goes out now: the text the machine will receive replaces the stored body. */
  startWaitingRemoteDispatch(id: string, wireBody: string, now = Date.now()): boolean {
    return (
      this.db.run(
        `UPDATE remote_dispatches SET state = 'sending', wireBody = ?, updatedAt = ?
           WHERE id = ? AND state = 'waiting'`,
        [wireBody, now, id],
      ).changes === 1
    );
  }

  /** It waits for another machine now (a redirect whose send did not get through). */
  retargetWaitingRemoteDispatch(
    id: string,
    instanceId: string,
    wireBody: string,
    now = Date.now(),
  ): boolean {
    return (
      this.db.run(
        `UPDATE remote_dispatches SET instanceId = ?, wireBody = ?, updatedAt = ?
           WHERE id = ? AND state = 'waiting'`,
        [instanceId, wireBody, now, id],
      ).changes === 1
    );
  }

  /** It never goes out: canceled, `code` says by whom or why. */
  cancelWaitingRemoteDispatch(id: string, code: string | null, now = Date.now()): boolean {
    return (
      this.db.run(
        `UPDATE remote_dispatches SET state = 'canceled', code = ?, updatedAt = ?
           WHERE id = ? AND state = 'waiting'`,
        [code, now, id],
      ).changes === 1
    );
  }

  /** It never goes out: its machine could not take it after all (`code` says why, `reason` the
   *  detail) — the project could not be cloned there. */
  rejectWaitingRemoteDispatch(
    id: string,
    code: string,
    reason: string | null,
    now = Date.now(),
  ): boolean {
    return (
      this.db.run(
        `UPDATE remote_dispatches SET state = 'rejected', code = ?, reason = ?, updatedAt = ?
           WHERE id = ? AND state = 'waiting'`,
        [code, reason, now, id],
      ).changes === 1
    );
  }

  /** It runs on this machine instead: the row goes, its client key now names a local dispatch. */
  deleteWaitingRemoteDispatch(id: string): boolean {
    return (
      this.db.run(`DELETE FROM remote_dispatches WHERE id = ? AND state = 'waiting'`, [id])
        .changes === 1
    );
  }

  /** What became of a task its machine held (#2775): started or dropped there. Only over `held`. */
  settleHeldRemoteDispatch(id: string, o: RemoteDispatchOutcome, now = Date.now()): void {
    this.db.run(
      `UPDATE remote_dispatches SET state = ?, sessionId = ?, heldId = ?, reason = ?, code = ?,
         httpStatus = ?, updatedAt = ?
         WHERE id = ? AND state = 'held'`,
      [o.state, o.sessionId, o.heldId, o.reason, o.code, o.httpStatus, now, id],
    );
  }

  /** Remember where a dispatch's attachments landed on its machine (#2766) — once: every later
   *  send of it reuses these paths, so it is never uploaded twice and its body never changes. */
  setRemoteDispatchUploads(id: string, uploads: string, now = Date.now()): void {
    this.db.run(
      `UPDATE remote_dispatches SET uploads = ?, updatedAt = ? WHERE id = ? AND uploads IS NULL`,
      [uploads, now, id],
    );
  }

  /** Record what the machine answered. Only over a row not yet confirmed (`sending`, `unknown`,
   *  `canceling`): a known outcome is never downgraded by a later retry that got no answer. */
  settleRemoteDispatch(id: string, o: RemoteDispatchOutcome, now = Date.now()): void {
    this.db.run(
      `UPDATE remote_dispatches SET state = ?, sessionId = ?, heldId = ?, reason = ?, code = ?,
         httpStatus = ?, updatedAt = ?
         WHERE id = ? AND state IN ('sending', 'unknown', 'canceling')`,
      [o.state, o.sessionId, o.heldId, o.reason, o.code, o.httpStatus, now, id],
    );
  }

  // ── plugin_state (scoped per-plugin key/value, issue #1124) ──────────────
  getPluginState(pluginId: string, key: string): string | null {
    const r = this.db
      .query(`SELECT value FROM plugin_state WHERE pluginId = ? AND key = ?`)
      .get(pluginId, key) as { value: string } | null;
    return r ? r.value : null;
  }

  setPluginState(pluginId: string, key: string, value: string): void {
    this.db.run(
      `INSERT INTO plugin_state (pluginId, key, value, updatedAt) VALUES (?, ?, ?, ?)
       ON CONFLICT(pluginId, key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt`,
      [pluginId, key, value, Date.now()],
    );
  }

  deletePluginState(pluginId: string, key: string): void {
    this.db.run(`DELETE FROM plugin_state WHERE pluginId = ? AND key = ?`, [pluginId, key]);
  }

  listPluginStateKeys(pluginId: string): string[] {
    const rows = this.db
      .query(`SELECT key FROM plugin_state WHERE pluginId = ? ORDER BY key`)
      .all(pluginId) as { key: string }[];
    return rows.map((r) => r.key);
  }

  // ── doc-agent run history (capped KV JSON, newest-first) ─────────────────
  recordDocAgentRun(repoPath: string, run: import("./types").DocAgentRun): void {
    const key = `docagent:runs:${repoPath}`;
    const existing = this.listDocAgentRuns(repoPath);
    const updated = [run, ...existing].slice(0, 10);
    this.setSetting(key, JSON.stringify(updated));
  }

  listDocAgentRuns(repoPath: string): import("./types").DocAgentRun[] {
    const key = `docagent:runs:${repoPath}`;
    const raw = this.getSetting(key);
    if (!raw) return [];
    try {
      return JSON.parse(raw) as import("./types").DocAgentRun[];
    } catch {
      return [];
    }
  }

  // ── per-repo config (critic on/off) ───────────────────────────────────────
  getRepoConfig(repoPath: string): RepoConfig {
    const local = this.getLocalRepoConfig(repoPath);
    return effectiveRepoConfig(
      local,
      repoConfigDefaults(),
      local.repoMode === "lightweight" ? null : readRepoConfigFile(repoPath),
    );
  }

  /** Raw local values, also retained as the fallback when no valid repo file exists. */
  getLocalRepoConfig(repoPath: string): RepoConfig {
    const r = this.db
      .query(
        `SELECT criticEnabled, criticAllPrs, criticSmellLensEnabled, claudeReviewSkipsCritic, autoAddressEnabled, autopilotEnabled, planGateEnabled,
                autoDrainEnabled, autoMergeEnabled, buildQueueEnabled, draftMode, signoffAuthority,
                maxAuto, autoLabel, priorityLabels, usageCeilingPct, sandboxProfile, agentProvider, defaultModel, defaultEffort, defaultExecutionEffort, egressExtraHosts, egressIncludeStandard, repoMode,
                manualStepsIssueEnabled, preWarmEpicLandingCi, epicClaimAutoRelease, claudeShipStewardDefer, mergeWithoutCi, epicStacksEnabled, labelDrainAlongsideEpics, sharedBrowserEnabled, browserAllowedHosts, claudeAiConnectorsEnabled, hidden, pinned, previewStartScript, previewStartCommand, checkCommand, protectedPathsEnabled, protectedPaths, previewOpenMode, defaultTaskInstanceId,
                pluginAllowlist, skillAllowlist, reviewFeedbackMode, reviewFeedbackBots, reviewFeedbackResolve, postgresMode, postgresBypassRls, sharedRepos
         FROM repo_config WHERE repoPath = ?`,
      )
      .get(repoPath) as RepoCfgRow | null;
    return repoConfigFromRow(r);
  }

  setRepoConfig(repoPath: string, input: RepoConfig): void {
    const cfg = this.withStoredPostgresMode(
      repoPath,
      this.withStoredSharedRepos(repoPath, this.withStoredReviewFeedback(repoPath, input)),
    );
    this.db.run(
      `INSERT INTO repo_config
         (repoPath, criticEnabled, criticAllPrs, criticSmellLensEnabled, claudeReviewSkipsCritic, autoAddressEnabled, autopilotEnabled, planGateEnabled,
          autoDrainEnabled, autoMergeEnabled, buildQueueEnabled, draftMode, signoffAuthority,
          maxAuto, autoLabel, priorityLabels, usageCeilingPct, sandboxProfile, agentProvider, defaultModel, defaultEffort, defaultExecutionEffort, egressExtraHosts, egressIncludeStandard, repoMode,
          manualStepsIssueEnabled, preWarmEpicLandingCi, epicClaimAutoRelease, claudeShipStewardDefer, mergeWithoutCi, epicStacksEnabled, labelDrainAlongsideEpics, sharedBrowserEnabled, browserAllowedHosts, claudeAiConnectorsEnabled, hidden, pinned, previewStartScript, previewStartCommand, checkCommand, protectedPathsEnabled, protectedPaths, previewOpenMode, defaultTaskInstanceId, pluginAllowlist, skillAllowlist, reviewFeedbackMode, reviewFeedbackBots, reviewFeedbackResolve, postgresMode, postgresBypassRls, sharedRepos, updatedAt)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(repoPath) DO UPDATE SET criticEnabled = excluded.criticEnabled,
         criticAllPrs = excluded.criticAllPrs,
         criticSmellLensEnabled = excluded.criticSmellLensEnabled,
         claudeReviewSkipsCritic = excluded.claudeReviewSkipsCritic,
         autoAddressEnabled = excluded.autoAddressEnabled,
         autopilotEnabled = excluded.autopilotEnabled,
         planGateEnabled = excluded.planGateEnabled,
         autoDrainEnabled = excluded.autoDrainEnabled,
         autoMergeEnabled = excluded.autoMergeEnabled,
         buildQueueEnabled = excluded.buildQueueEnabled,
         draftMode = excluded.draftMode,
         signoffAuthority = excluded.signoffAuthority,
         maxAuto = excluded.maxAuto,
         autoLabel = excluded.autoLabel,
         priorityLabels = excluded.priorityLabels,
         usageCeilingPct = excluded.usageCeilingPct,
         sandboxProfile = excluded.sandboxProfile,
         agentProvider = excluded.agentProvider,
         defaultModel = excluded.defaultModel,
         defaultEffort = excluded.defaultEffort,
         defaultExecutionEffort = excluded.defaultExecutionEffort,
         egressExtraHosts = excluded.egressExtraHosts,
         egressIncludeStandard = excluded.egressIncludeStandard,
         repoMode = excluded.repoMode,
         manualStepsIssueEnabled = excluded.manualStepsIssueEnabled,
         preWarmEpicLandingCi = excluded.preWarmEpicLandingCi,
         epicClaimAutoRelease = excluded.epicClaimAutoRelease,
         claudeShipStewardDefer = excluded.claudeShipStewardDefer,
         mergeWithoutCi = excluded.mergeWithoutCi,
         epicStacksEnabled = excluded.epicStacksEnabled,
         labelDrainAlongsideEpics = excluded.labelDrainAlongsideEpics,
         sharedBrowserEnabled = excluded.sharedBrowserEnabled,
         browserAllowedHosts = excluded.browserAllowedHosts,
         claudeAiConnectorsEnabled = excluded.claudeAiConnectorsEnabled,
         hidden = excluded.hidden,
         pinned = excluded.pinned,
         previewStartScript = excluded.previewStartScript,
         previewStartCommand = excluded.previewStartCommand,
         checkCommand = excluded.checkCommand,
         protectedPathsEnabled = excluded.protectedPathsEnabled,
         protectedPaths = excluded.protectedPaths,
         previewOpenMode = excluded.previewOpenMode,
         defaultTaskInstanceId = excluded.defaultTaskInstanceId,
         pluginAllowlist = excluded.pluginAllowlist,
         skillAllowlist = excluded.skillAllowlist,
         reviewFeedbackMode = excluded.reviewFeedbackMode,
         reviewFeedbackBots = excluded.reviewFeedbackBots,
         reviewFeedbackResolve = excluded.reviewFeedbackResolve,
         postgresMode = excluded.postgresMode,
         postgresBypassRls = excluded.postgresBypassRls,
         sharedRepos = excluded.sharedRepos,
         updatedAt = excluded.updatedAt`,
      repoConfigParams(repoPath, cfg),
    );
  }

  /** #4232: a write that omits postgresMode (or postgresBypassRls) keeps the stored value. */
  private withStoredPostgresMode(repoPath: string, cfg: RepoConfig): RepoConfig {
    if (cfg.postgresMode !== undefined && cfg.postgresBypassRls !== undefined) return cfg;
    const stored = this.getLocalRepoConfig(repoPath);
    return {
      ...cfg,
      postgresMode: cfg.postgresMode ?? stored.postgresMode,
      postgresBypassRls: cfg.postgresBypassRls ?? stored.postgresBypassRls,
    };
  }

  /** A write that omits the shared repos keeps the stored list. */
  private withStoredSharedRepos(repoPath: string, cfg: RepoConfig): RepoConfig {
    if (cfg.sharedRepos !== undefined) return cfg;
    return { ...cfg, sharedRepos: this.getLocalRepoConfig(repoPath).sharedRepos };
  }

  /** Add one repo to `repoPath`'s shared repos (a read-modify-write with no await in between). */
  addSharedRepo(repoPath: string, repo: string): void {
    const local = this.getLocalRepoConfig(repoPath);
    this.setRepoConfig(repoPath, { ...local, sharedRepos: [...(local.sharedRepos ?? []), repo] });
  }

  /** The repo's session roles get superuser-like test privileges (PostgresService provision).
   *  Machine-local. */
  postgresBypassRls(repoPath: string): boolean {
    return this.getLocalRepoConfig(repoPath).postgresBypassRls === true;
  }

  /** #4126: a write that omits the review-feedback fields keeps the stored values. */
  private withStoredReviewFeedback(repoPath: string, cfg: RepoConfig): RepoConfig {
    if (
      cfg.reviewFeedbackMode !== undefined &&
      cfg.reviewFeedbackBots !== undefined &&
      cfg.reviewFeedbackResolve !== undefined
    )
      return cfg;
    const stored = this.getLocalRepoConfig(repoPath);
    return {
      ...cfg,
      reviewFeedbackMode: cfg.reviewFeedbackMode ?? stored.reviewFeedbackMode,
      reviewFeedbackBots: cfg.reviewFeedbackBots ?? stored.reviewFeedbackBots,
      reviewFeedbackResolve: cfg.reviewFeedbackResolve ?? stored.reviewFeedbackResolve,
    };
  }

  /** repoPaths flagged hidden from the Backlog repos panel — one batch read for the
   *  backlog payload (avoids a per-repo getRepoConfig). */
  hiddenRepoPaths(): Set<string> {
    const rows = this.db.query(`SELECT repoPath FROM repo_config WHERE hidden = 1`).all() as {
      repoPath: string;
    }[];
    return new Set(rows.map((r) => r.repoPath));
  }

  /** Repos whose stored sandbox profile is explicitly `trusted` (#4586), with their drain and
   *  auto-merge flags. Those flags only order and tag the nudge, so a repo file's rules come from
   *  the last cached read (drain and the merge train keep theirs warm) and never from Git here;
   *  a repo whose file was never read shows its local flags. One batch DB read. */
  trustedSandboxRepos(): {
    repoPath: string;
    autoDrainEnabled: boolean;
    autoMergeEnabled: boolean;
  }[] {
    const rows = this.db
      .query(
        `SELECT repoPath, autoDrainEnabled, autoMergeEnabled, repoMode FROM repo_config
         WHERE sandboxProfile = 'trusted'`,
      )
      .all() as {
      repoPath: string;
      autoDrainEnabled: number;
      autoMergeEnabled: number;
      repoMode: string;
    }[];
    return rows.map((r) => {
      const file = r.repoMode === "lightweight" ? null : peekRepoConfigFile(r.repoPath);
      // A file with rules is the whole rule set: an absent key there means its default (off).
      const flags = file ? { ...REPO_RULE_DEFAULTS, ...file.rules } : r;
      return {
        repoPath: r.repoPath,
        autoDrainEnabled: !!flags.autoDrainEnabled,
        autoMergeEnabled: !!flags.autoMergeEnabled,
      };
    });
  }

  /** Repos the operator dismissed from the move-to-standard nudge (#4586). */
  sandboxNudgeDismissed(): Set<string> {
    const list = parseStringListJson(this.getSetting("sandboxNudgeDismissed"));
    return new Set(list);
  }

  dismissSandboxNudge(repoPath: string): void {
    const next = this.sandboxNudgeDismissed().add(repoPath);
    this.setSetting("sandboxNudgeDismissed", JSON.stringify([...next]));
  }

  /** repoPath → mode for repos with on-demand Postgres switched on (#4232, `auto` #4238) — one
   *  batch read for Settings › Resources › Postgres's list, like hiddenRepoPaths. */
  postgresRepoModes(): Map<string, PostgresMode> {
    const rows = this.db
      .query(
        `SELECT repoPath, postgresMode FROM repo_config WHERE postgresMode IN ('on-request','auto')`,
      )
      .all() as { repoPath: string; postgresMode: PostgresMode }[];
    return new Map(rows.map((r) => [r.repoPath, r.postgresMode]));
  }

  /** Effective run overrides, including discovered repos configured only through Git. */
  reposWithOwnRunDefaults(candidates: Iterable<string> = []): RepoRunDefaults[] {
    return this.repoConfigPaths(candidates)
      .map((repoPath) => {
        const cfg = this.getRepoConfig(repoPath);
        return {
          repoPath,
          agentProvider: cfg.agentProvider ?? "inherit",
          defaultModel: cfg.defaultModel,
          defaultEffort: cfg.defaultEffort,
          defaultExecutionEffort: cfg.defaultExecutionEffort,
        };
      })
      .filter(
        (d) =>
          d.agentProvider !== "inherit" ||
          d.defaultModel !== "inherit" ||
          d.defaultEffort !== "inherit" ||
          d.defaultExecutionEffort !== "inherit",
      );
  }

  private repoConfigPaths(candidates: Iterable<string>): string[] {
    const rows = this.db.query(`SELECT repoPath FROM repo_config`).all() as { repoPath: string }[];
    return [...new Set([...candidates, ...rows.map((r) => r.repoPath)])];
  }

  /** repoPaths pinned to the top of the Backlog repos panel — one batch read, like
   *  hiddenRepoPaths. */
  pinnedRepoPaths(): Set<string> {
    const rows = this.db.query(`SELECT repoPath FROM repo_config WHERE pinned = 1`).all() as {
      repoPath: string;
    }[];
    return new Set(rows.map((r) => r.repoPath));
  }

  // ── project bootstrap (#3105) ─────────────────────────────────────────────

  getRepoBootstrap(repoPath: string): RepoBootstrap {
    const r = this.db
      .query(`SELECT state, phase, overrideAt, ciPendingAt FROM repo_bootstrap WHERE repoPath = ?`)
      .get(repoPath) as {
      state: string;
      phase: number;
      overrideAt: number | null;
      ciPendingAt: number | null;
    } | null;
    if (!r || (r.state !== "active" && r.state !== "done")) return { ...BOOTSTRAP_OFF };
    return {
      state: r.state,
      phase: r.phase,
      overrideAt: r.overrideAt ?? null,
      ciPendingAt: r.ciPendingAt ?? null,
    };
  }

  /** Set the bootstrap state + phase. `off` deletes the row. A state change clears any override,
   *  so an override never outlives the bootstrap run it was granted for; a new phase (or state)
   *  clears a held CI advance (#3411). */
  setRepoBootstrap(repoPath: string, next: { state: RepoBootstrap["state"]; phase: number }): void {
    if (next.state === "off") {
      this.db.run(`DELETE FROM repo_bootstrap WHERE repoPath = ?`, [repoPath]);
      return;
    }
    const cur = this.getRepoBootstrap(repoPath);
    const overrideAt = cur.state === next.state ? cur.overrideAt : null;
    const now = Date.now();
    // A new phase (or entering active) restarts the phase clock; anything else keeps it.
    const restart = cur.phase !== next.phase || (next.state === "active" && cur.state !== "active");
    this.db.run(
      `INSERT INTO repo_bootstrap (repoPath, state, phase, overrideAt, updatedAt, phaseAt)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(repoPath) DO UPDATE SET state = excluded.state, phase = excluded.phase,
         overrideAt = excluded.overrideAt, updatedAt = excluded.updatedAt,
         phaseAt = CASE WHEN ? THEN excluded.phaseAt ELSE COALESCE(phaseAt, excluded.phaseAt) END,
         ciPendingAt = CASE WHEN ? THEN NULL ELSE ciPendingAt END,
         ciPendingSessionId = CASE WHEN ? THEN NULL ELSE ciPendingSessionId END,
         ciPendingSha = CASE WHEN ? THEN NULL ELSE ciPendingSha END`,
      [repoPath, next.state, next.phase, overrideAt, now, now, ...Array(4).fill(restart ? 1 : 0)],
    );
  }

  /** #3411: hold the phase advance of `sessionId`'s bootstrap merge (seen at `at`) until the default
   *  branch's CI is green. Active repos only; a later merge re-arms it with the newer time and an
   *  unknown head until {@link setBootstrapCiPendingSha} anchors it. */
  setBootstrapCiPending(repoPath: string, at: number, sessionId: string): void {
    this.db.run(
      `UPDATE repo_bootstrap SET ciPendingAt = ?, ciPendingSessionId = ?, ciPendingSha = NULL,
         updatedAt = ? WHERE repoPath = ? AND state = 'active'`,
      [at, sessionId, Date.now(), repoPath],
    );
  }

  /** Anchor a held advance (#3411) on the default branch's current tip — the commit whose CI
   *  decides it. No-op when nothing is held. */
  setBootstrapCiPendingSha(repoPath: string, sha: string): void {
    this.db.run(
      `UPDATE repo_bootstrap SET ciPendingSha = ? WHERE repoPath = ? AND ciPendingAt IS NOT NULL`,
      [sha, repoPath],
    );
  }

  /** The held advance of `repoPath` (#3411): the merged session and the anchored head (null until
   *  known); null when none is held. */
  getBootstrapCiPending(repoPath: string): { sessionId: string; sha: string | null } | null {
    const r = this.db
      .query(
        `SELECT ciPendingSessionId AS sessionId, ciPendingSha AS sha FROM repo_bootstrap
         WHERE repoPath = ? AND ciPendingAt IS NOT NULL`,
      )
      .get(repoPath) as { sessionId: string | null; sha: string | null } | null;
    return r ? { sessionId: r.sessionId ?? "", sha: r.sha } : null;
  }

  /** Every repo in ACTIVE bootstrap with its phase clock — the boot reconcile's work list (#3112). */
  listActiveRepoBootstraps(): {
    repoPath: string;
    phase: number;
    phaseAt: number;
    ciPendingAt: number | null;
  }[] {
    return this.db
      .query(
        `SELECT repoPath, phase, COALESCE(phaseAt, updatedAt) AS phaseAt, ciPendingAt
         FROM repo_bootstrap WHERE state = 'active'`,
      )
      .all() as { repoPath: string; phase: number; phaseAt: number; ciPendingAt: number | null }[];
  }

  /** When the first bootstrap session of `sessionPhase` (1 = P1+P2, legacy stack rows count as 1;
   *  3 = P3) in `repoPath` merged at or after `since`; null when none did. Boot-reconcile fact
   *  (#3112) — the time chains into the next step, as the live advance restarts the phase clock. */
  bootstrapSessionMergedAt(
    repoPath: string,
    sessionPhase: BootstrapSessionPhase,
    since: number,
  ): { at: number; id: string } | null {
    const phaseCond =
      sessionPhase === 3
        ? `bootstrapPhase = 3`
        : `(bootstrapPhase = 1 OR (bootstrapPhase IS NULL AND bootstrapStackJson IS NOT NULL))`;
    const r = this.db
      .query(
        `SELECT id, archivedAt AS at FROM sessions WHERE repoPath = ? AND archiveReason = 'merged'
         AND archivedAt >= ? AND ${phaseCond} ORDER BY archivedAt LIMIT 1`,
      )
      .get(repoPath, since) as { at: number; id: string } | null;
    return r ?? null;
  }

  /** When the first epic draft of a session in `repoPath` was approved (issues materialized) at or
   *  after `since`; null when none was. Boot-reconcile fact for P4 → P5 (#3112). */
  epicDraftApprovedAt(repoPath: string, since: number): number | null {
    const r = this.db
      .query(
        `SELECT MIN(e.updatedAt) AS at FROM epic_draft e JOIN sessions s ON s.id = e.sessionId
         WHERE s.repoPath = ? AND e.status = 'approved' AND e.updatedAt >= ?`,
      )
      .get(repoPath, since) as { at: number | null } | null;
    return r?.at ?? null;
  }

  /** Grant (on) or revoke (off) the operator override of the bootstrap drain hold. No-op unless
   *  the repo is in active bootstrap. Returns whether a row was changed. */
  setRepoBootstrapOverride(repoPath: string, on: boolean): boolean {
    const res = this.db.run(
      `UPDATE repo_bootstrap SET overrideAt = ?, updatedAt = ? WHERE repoPath = ? AND state = 'active'`,
      [on ? Date.now() : null, Date.now(), repoPath],
    );
    return res.changes > 0;
  }

  // ── automation-confirmation (issue #1025) ────────────────────────────────

  /** True when the repo has been explicitly confirmed OR has any prior session (legacy repos). */
  isAutomationConfirmed(repoPath: string): boolean {
    const row = this.db
      .query(`SELECT automationConfirmedAt FROM repo_config WHERE repoPath = ?`)
      .get(repoPath) as { automationConfirmedAt: number | null } | null;
    if (row?.automationConfirmedAt != null) return true;
    return this.hasSessionForRepo(repoPath);
  }

  /** True when at least one session exists for the given repoPath. */
  hasSessionForRepo(repoPath: string): boolean {
    const row = this.db.query(`SELECT 1 FROM sessions WHERE repoPath = ? LIMIT 1`).get(repoPath);
    return row != null;
  }

  /** True when a repo_config row exists for the given repoPath. */
  automationRowExists(repoPath: string): boolean {
    const row = this.db.query(`SELECT 1 FROM repo_config WHERE repoPath = ? LIMIT 1`).get(repoPath);
    return row != null;
  }

  /** Stamp automationConfirmedAt = now. A row must already exist (PUT runs setRepoConfig first). */
  markAutomationConfirmed(repoPath: string): void {
    this.db.run(`UPDATE repo_config SET automationConfirmedAt = ? WHERE repoPath = ?`, [
      Date.now(),
      repoPath,
    ]);
  }

  // ── local_prs (lightweight-mode pseudo-PRs) ──────────────────────────────

  ensureLocalPr(repoPath: string, branch: string, base: string): LocalPr {
    const existing = this.getLocalPr(repoPath, branch);
    if (existing) return existing;
    this.db.run(
      `INSERT INTO local_prs (repoPath, branch, base, state, createdAt, mergedAt)
       VALUES (?, ?, ?, 'open', ?, NULL)`,
      [repoPath, branch, base, Date.now()],
    );
    return this.getLocalPr(repoPath, branch)!;
  }

  // ── postgres leases (#4232) ──────────────────────────────────────────────

  getPostgresLease(sessionId: string): PostgresLease | null {
    return (
      (this.db
        .query(`SELECT * FROM postgres_leases WHERE sessionId = ?`)
        .get(sessionId) as PostgresLease | null) ?? null
    );
  }

  listPostgresLeases(): PostgresLease[] {
    return this.db
      .query(`SELECT * FROM postgres_leases ORDER BY createdAt`)
      .all() as PostgresLease[];
  }

  /** Insert or re-activate the session's lease. */
  upsertPostgresLease(lease: Omit<PostgresLease, "state" | "createdAt" | "roleVerified">): void {
    this.db.run(
      `INSERT INTO postgres_leases (sessionId, repoPath, db, role, state, createdAt, roleVerified)
         VALUES (?, ?, ?, ?, 'active', ?, 0)
       ON CONFLICT(sessionId) DO UPDATE SET repoPath = excluded.repoPath, db = excluded.db,
         role = excluded.role, state = 'active'`,
      [lease.sessionId, lease.repoPath, lease.db, lease.role, Date.now()],
    );
  }

  /** #4270: the lease's session role passed `roleScript` (squat check + cleanup) once. */
  markPostgresRoleVerified(sessionId: string): void {
    this.db.run(`UPDATE postgres_leases SET roleVerified = 1 WHERE sessionId = ?`, [sessionId]);
  }

  setPostgresLeaseState(sessionId: string, state: PostgresLeaseState): void {
    this.db.run(`UPDATE postgres_leases SET state = ? WHERE sessionId = ?`, [state, sessionId]);
  }

  deletePostgresLease(sessionId: string): void {
    this.db.run(`DELETE FROM postgres_leases WHERE sessionId = ?`, [sessionId]);
  }

  getLocalPr(repoPath: string, branch: string): LocalPr | null {
    const r = this.db
      .query(
        `SELECT number, repoPath, branch, base, state, createdAt, mergedAt
         FROM local_prs WHERE repoPath = ? AND branch = ?`,
      )
      .get(repoPath, branch) as LocalPrRow | null;
    return r ? localPrFromRow(r) : null;
  }

  getLocalPrByNumber(number: number): LocalPr | null {
    const r = this.db
      .query(
        `SELECT number, repoPath, branch, base, state, createdAt, mergedAt
         FROM local_prs WHERE number = ?`,
      )
      .get(number) as LocalPrRow | null;
    return r ? localPrFromRow(r) : null;
  }

  markLocalPrMerged(number: number): void {
    this.db.run(`UPDATE local_prs SET state = 'merged', mergedAt = ? WHERE number = ?`, [
      Date.now(),
      number,
    ]);
  }

  // ── web push subscriptions ────────────────────────────────────────────────
  /** Upsert by endpoint. Categories survive a re-registration; the relay preferences do not — the
   *  latest registration says what the device knows now. */
  putPushSub(sub: PushSubInput, ua: string): void {
    const now = Date.now();
    this.db.run(
      `INSERT INTO push_subscriptions
         (endpoint, p256dh, auth, ua, locale, createdAt, registeredAt, relayRemote, coveredInstances)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh, auth = excluded.auth, ua = excluded.ua, locale = excluded.locale,
         registeredAt = excluded.registeredAt, relayRemote = excluded.relayRemote,
         coveredInstances = excluded.coveredInstances`,
      [
        sub.endpoint,
        sub.keys.p256dh,
        sub.keys.auth,
        ua,
        sub.locale ?? "en",
        now,
        now,
        sub.relay?.relayRemote ? 1 : 0,
        JSON.stringify(sub.relay?.coveredInstances ?? []),
      ],
    );
  }

  deletePushSub(endpoint: string): void {
    this.db.run(`DELETE FROM push_subscriptions WHERE endpoint = ?`, [endpoint]);
  }

  listPushSubs(): StoredPushSub[] {
    const rows = this.db
      .query(
        `SELECT endpoint, p256dh, auth, ua, locale, catAgent, catReviews, catCi, createdAt,
           COALESCE(registeredAt, createdAt) AS registeredAt, relayRemote, coveredInstances
         FROM push_subscriptions`,
      )
      .all() as (Omit<StoredPushSub, "cats" | "relayRemote" | "coveredInstances"> & {
      catAgent: number;
      catReviews: number;
      catCi: number;
      relayRemote: number;
      coveredInstances: string;
    })[];
    return rows.map(({ catAgent, catReviews, catCi, relayRemote, coveredInstances, ...rest }) => ({
      ...rest,
      cats: { agent: !!catAgent, reviews: !!catReviews, ci: !!catCi },
      relayRemote: !!relayRemote,
      coveredInstances: JSON.parse(coveredInstances) as string[],
    }));
  }

  getPushPrefs(endpoint: string): PushPrefs | null {
    const r = this.db
      .query(`SELECT catAgent, catReviews, catCi FROM push_subscriptions WHERE endpoint = ?`)
      .get(endpoint) as { catAgent: number; catReviews: number; catCi: number } | null;
    return r ? { agent: !!r.catAgent, reviews: !!r.catReviews, ci: !!r.catCi } : null;
  }

  /** Update a device's category selection; false when no such subscription exists. */
  setPushPrefs(endpoint: string, prefs: PushPrefs): boolean {
    const { changes } = this.db.run(
      `UPDATE push_subscriptions SET catAgent = ?, catReviews = ?, catCi = ? WHERE endpoint = ?`,
      [prefs.agent ? 1 : 0, prefs.reviews ? 1 : 0, prefs.ci ? 1 : 0, endpoint],
    );
    return changes > 0;
  }

  // ── epic run (one active epic per repo) ──────────────────────────────────
  getEpicRun(repoPath: string): EpicRun | null {
    const row = this.db
      .query(`SELECT ${EPIC_RUN_COLUMNS} FROM epic_run WHERE repoPath = ?`)
      .get(repoPath) as EpicRunRow | null;
    return row ? epicRunFromRow(row) : null;
  }

  /** All persisted epic_run rows (one per repo). Mirrors getEpicRun's row shape. */
  listEpicRuns(): EpicRun[] {
    return (this.db.query(`SELECT ${EPIC_RUN_COLUMNS} FROM epic_run`).all() as EpicRunRow[]).map(
      epicRunFromRow,
    );
  }

  /** Persist the repo's run. When the row passes to another epic, the previous epic's settings
   *  move to `epic_settings` and the new epic's remembered ones are dropped — they ride on the row
   *  now (see {@link EpicSettings}). An epic that stops leading gets its {@link EpicRunEnd}
   *  (`via`: the requesting token's name; `completed`: the drain finished it); one that leads
   *  again loses it. The write also drives the epics' clocks (see {@link EpicClock}): the epic
   *  it passes from stops, and `r`'s runs while `running` and stops otherwise. */
  setEpicRun(r: EpicRun, opts: { via?: string | null; completed?: boolean } = {}): void {
    this.db.transaction(() => {
      const prev = this.getEpicRun(r.repoPath);
      const now = Date.now();
      if (prev && prev.parentIssueNumber !== r.parentIssueNumber)
        this.stopEpicClock(r.repoPath, prev.parentIssueNumber, now);
      if (r.status === "running") this.runEpicClock(r.repoPath, r.parentIssueNumber, now);
      else this.stopEpicClock(r.repoPath, r.parentIssueNumber, now);
      const end = epicRunEnding(prev, r, opts);
      if (end)
        this.db.run(
          `INSERT INTO epic_run_end (repoPath, parentIssueNumber, cause, successor, at, via) VALUES (?,?,?,?,?,?)
          ON CONFLICT(repoPath, parentIssueNumber) DO UPDATE SET cause=excluded.cause, successor=excluded.successor, at=excluded.at, via=excluded.via`,
          [r.repoPath, end.parent, end.cause, end.successor, Date.now(), opts.via ?? null],
        );
      if (r.status === "running" || r.status === "paused")
        this.db.run(`DELETE FROM epic_run_end WHERE repoPath = ? AND parentIssueNumber = ?`, [
          r.repoPath,
          r.parentIssueNumber,
        ]);
      if (prev && prev.parentIssueNumber !== r.parentIssueNumber) this.setEpicSettings(prev);
      this.deleteEpicSettings(r.repoPath, r.parentIssueNumber);
      this.db.run(
        `INSERT INTO epic_run (repoPath, parentIssueNumber, mode, status, agentProvider, model, effort, ignoreUsageCeiling, landing, machine, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(repoPath) DO UPDATE SET parentIssueNumber=excluded.parentIssueNumber, mode=excluded.mode, status=excluded.status, agentProvider=excluded.agentProvider, model=excluded.model, effort=excluded.effort, ignoreUsageCeiling=excluded.ignoreUsageCeiling, landing=excluded.landing, machine=excluded.machine, updatedAt=excluded.updatedAt`,
        epicRunColumns(r),
      );
    })();
  }

  /** Why `parentIssueNumber` last stopped leading its repo; null while it leads or never did. */
  getEpicRunEnd(repoPath: string, parentIssueNumber: number): EpicRunEnd | null {
    return (
      (this.db
        .query(
          `SELECT cause, successor, at, via FROM epic_run_end WHERE repoPath = ? AND parentIssueNumber = ?`,
        )
        .get(repoPath, parentIssueNumber) as EpicRunEnd | null) ?? null
    );
  }

  // ── epic clock: one per epic, survives supersession and landing ──────────
  /** The epic's clock; null when it never ran. */
  getEpicClock(repoPath: string, parentIssueNumber: number): EpicClock | null {
    const row = this.db
      .query(
        `SELECT startedAt, pausedAt, pausesJson, landingStartedAt, landedAt, firstFinishAt
        FROM epic_clock WHERE repoPath = ? AND parentIssueNumber = ?`,
      )
      .get(repoPath, parentIssueNumber) as
      (Omit<EpicClock, "pauses"> & { pausesJson: string }) | null;
    if (!row) return null;
    const { pausesJson, ...clock } = row;
    const pauses = safeJsonParse<unknown>(pausesJson, []);
    return { ...clock, pauses: Array.isArray(pauses) ? (pauses as [number, number][]) : [] };
  }

  /** Start the epic's clock, or resume it: the open stop becomes a closed pause. Running → no-op. */
  private runEpicClock(repoPath: string, parentIssueNumber: number, now: number): void {
    const clock = this.getEpicClock(repoPath, parentIssueNumber);
    if (!clock) {
      this.db.run(
        `INSERT INTO epic_clock (repoPath, parentIssueNumber, startedAt) VALUES (?,?,?)`,
        [repoPath, parentIssueNumber, now],
      );
      return;
    }
    if (clock.pausedAt == null) return;
    const pauses = [...clock.pauses, [clock.pausedAt, Math.max(clock.pausedAt, now)]];
    this.db.run(
      `UPDATE epic_clock SET pausedAt = NULL, pausesJson = ? WHERE repoPath = ? AND parentIssueNumber = ?`,
      [JSON.stringify(pauses), repoPath, parentIssueNumber],
    );
  }

  /** Record the epic's drift anchor — the first forecast after its first merge. First write wins;
   *  an epic without a clock gets none. */
  recordEpicFirstFinish(repoPath: string, parentIssueNumber: number, finishAt: number): void {
    this.db.run(
      `UPDATE epic_clock SET firstFinishAt = COALESCE(firstFinishAt, ?)
       WHERE repoPath = ? AND parentIssueNumber = ?`,
      [finishAt, repoPath, parentIssueNumber],
    );
  }

  /** How long each of the repo's epic children integrated since `since` took, outside epic
   *  `excludeParent`: from the child's earliest session or delivery fact to its `epic_integrated`
   *  stamp — the measure `childTiming` (src/epic-timing.ts) gives a child. */
  listEpicStepDurations(repoPath: string, since: number, excludeParent: number): number[] {
    return (
      this.db
        .query(
          `SELECT ei.createdAt - MIN(w.createdAt) AS ms
           FROM epic_integrated ei
           JOIN (
             SELECT issueNumber, createdAt FROM delivery_facts WHERE repoPath = ?
             UNION ALL
             SELECT issueNumber, createdAt FROM sessions WHERE repoPath = ?
           ) w ON w.issueNumber = ei.childNumber
           WHERE ei.repoPath = ? AND ei.createdAt >= ? AND ei.parentIssueNumber <> ?
           GROUP BY ei.parentIssueNumber, ei.childNumber
           HAVING ms > 0`,
        )
        .all(repoPath, repoPath, repoPath, since, excludeParent) as { ms: number }[]
    ).map((r) => r.ms);
  }

  /** How long each of the repo's landed epics took to land (`landedAt − landingStartedAt`). */
  listEpicLandingDurations(repoPath: string): number[] {
    return (
      this.db
        .query(
          `SELECT landedAt - landingStartedAt AS ms FROM epic_clock
           WHERE repoPath = ? AND landingStartedAt IS NOT NULL AND landedAt IS NOT NULL`,
        )
        .all(repoPath) as { ms: number }[]
    ).map((r) => r.ms);
  }

  /** Stop a running clock. Never creates one, and never moves an existing stop. */
  private stopEpicClock(repoPath: string, parentIssueNumber: number, now: number): void {
    this.db.run(
      `UPDATE epic_clock SET pausedAt = ? WHERE repoPath = ? AND parentIssueNumber = ? AND pausedAt IS NULL`,
      [now, repoPath, parentIssueNumber],
    );
  }

  // ── epic settings: an epic off the run row and out of the queue ──────────
  /** The remembered settings of an epic that neither holds its repo's run row nor waits in its
   *  queue; null when it has none (it runs with the defaults). */
  getEpicSettings(repoPath: string, parentIssueNumber: number): EpicSettings | null {
    const row = this.db
      .query(
        `SELECT repoPath, parentIssueNumber, mode, agentProvider, model, effort, landing, machine
        FROM epic_settings WHERE repoPath = ? AND parentIssueNumber = ?`,
      )
      .get(repoPath, parentIssueNumber) as EpicSettings | null;
    return row ? withEpicLanding(row) : null;
  }

  setEpicSettings(s: EpicSettings): void {
    this.db.run(
      `INSERT INTO epic_settings (repoPath, parentIssueNumber, mode, agentProvider, model, effort, landing, machine, updatedAt) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(repoPath, parentIssueNumber) DO UPDATE SET mode=excluded.mode, agentProvider=excluded.agentProvider, model=excluded.model, effort=excluded.effort, landing=excluded.landing, machine=excluded.machine, updatedAt=excluded.updatedAt`,
      [
        s.repoPath,
        s.parentIssueNumber,
        s.mode,
        s.agentProvider ?? null,
        s.agentProvider ? (s.model ?? null) : null,
        s.agentProvider ? (s.effort ?? null) : null,
        epicLandingFromColumn(s.landing),
        s.machine ?? null,
        Date.now(),
      ],
    );
  }

  deleteEpicSettings(repoPath: string, parentIssueNumber: number): void {
    this.db.run(`DELETE FROM epic_settings WHERE repoPath = ? AND parentIssueNumber = ?`, [
      repoPath,
      parentIssueNumber,
    ]);
  }

  // ── epic queue (#2624): epics waiting behind the leading one ─────────────
  /** Append an epic to its repo's queue — or, with `head`, put it in front of every queued epic.
   *  Already queued → no-op (it keeps its position). */
  enqueueEpic(
    e: Omit<EpicQueueEntry, "position" | "createdAt">,
    opts: { head?: boolean } = {},
  ): void {
    const position = opts.head
      ? "COALESCE(MIN(position), 1) - 1"
      : "COALESCE(MAX(position), 0) + 1";
    this.db.run(
      `INSERT INTO epic_queue (repoPath, parentIssueNumber, position, mode, agentProvider, model, effort, landing, machine, createdAt)
      VALUES (?, ?, (SELECT ${position} FROM epic_queue WHERE repoPath = ?), ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(repoPath, parentIssueNumber) DO NOTHING`,
      [
        e.repoPath,
        e.parentIssueNumber,
        e.repoPath,
        e.mode,
        e.agentProvider ?? null,
        e.agentProvider ? (e.model ?? null) : null,
        e.agentProvider ? (e.effort ?? null) : null,
        epicLandingFromColumn(e.landing),
        e.machine ?? null,
        Date.now(),
      ],
    );
  }

  /** The repo's queue, head first. */
  listEpicQueue(repoPath: string): EpicQueueEntry[] {
    return (
      this.db
        .query(
          `SELECT repoPath, parentIssueNumber, position, mode, agentProvider, model, effort, landing, machine, createdAt
          FROM epic_queue WHERE repoPath = ? ORDER BY position`,
        )
        .all(repoPath) as EpicQueueEntry[]
    ).map(withEpicLanding);
  }

  getEpicQueueEntry(repoPath: string, parentIssueNumber: number): EpicQueueEntry | null {
    const row = this.db
      .query(
        `SELECT repoPath, parentIssueNumber, position, mode, agentProvider, model, effort, landing, machine, createdAt
        FROM epic_queue WHERE repoPath = ? AND parentIssueNumber = ?`,
      )
      .get(repoPath, parentIssueNumber) as EpicQueueEntry | null;
    return row ? withEpicLanding(row) : null;
  }

  /** Replace a queued epic's settings in place (position unchanged). */
  updateEpicQueueSettings(
    e: Pick<
      EpicQueueEntry,
      | "repoPath"
      | "parentIssueNumber"
      | "mode"
      | "agentProvider"
      | "model"
      | "effort"
      | "landing"
      | "machine"
    >,
  ): void {
    this.db.run(
      `UPDATE epic_queue SET mode = ?, agentProvider = ?, model = ?, effort = ?, landing = ?, machine = ?
      WHERE repoPath = ? AND parentIssueNumber = ?`,
      [
        e.mode,
        e.agentProvider ?? null,
        e.agentProvider ? (e.model ?? null) : null,
        e.agentProvider ? (e.effort ?? null) : null,
        epicLandingFromColumn(e.landing),
        e.machine ?? null,
        e.repoPath,
        e.parentIssueNumber,
      ],
    );
  }

  /** Drop an epic from its repo's queue; true when it was queued. */
  removeEpicQueueEntry(repoPath: string, parentIssueNumber: number): boolean {
    const { changes } = this.db.run(
      `DELETE FROM epic_queue WHERE repoPath = ? AND parentIssueNumber = ?`,
      [repoPath, parentIssueNumber],
    );
    return changes > 0;
  }

  /** Put the repo's queue in `order` (#2973). `order` must name exactly the queued epics, once
   *  each — else nothing changes and false comes back (the queue moved under the caller). */
  reorderEpicQueue(repoPath: string, order: readonly number[]): boolean {
    return this.db.transaction(() => {
      const queued = this.listEpicQueue(repoPath).map((e) => e.parentIssueNumber);
      const wanted = new Set(order);
      if (wanted.size !== order.length || queued.length !== order.length) return false;
      if (!queued.every((n) => wanted.has(n))) return false;
      order.forEach((parent, i) =>
        this.db.run(
          `UPDATE epic_queue SET position = ? WHERE repoPath = ? AND parentIssueNumber = ?`,
          [i + 1, repoPath, parent],
        ),
      );
      return true;
    })();
  }

  /** Take the queue's head off and return it; null when the queue is empty. */
  shiftEpicQueue(repoPath: string): EpicQueueEntry | null {
    return this.db.transaction(() => {
      const head = this.listEpicQueue(repoPath)[0] ?? null;
      if (head) this.removeEpicQueueEntry(repoPath, head.parentIssueNumber);
      return head;
    })();
  }

  /** Single source of truth for an epic's pinned integration-branch name (#645), keyed
   *  PER EPIC `(repoPath, parentIssueNumber)`. The name derives from the parent title, but
   *  the title can be edited mid-run — re-deriving everywhere would re-point new spawns +
   *  the landing base and orphan children already merged on the old branch. So we pin it
   *  once on first sight and read it forever: an existing pin is returned as-is; otherwise
   *  `derived` is persisted for THIS epic and returned. Per-epic keying is load-bearing —
   *  `epic_run` is one-row-per-repo and superseded when a new epic starts, so a repo-scoped
   *  pin would be inherited by the next epic and would be wrong for a superseded epic's
   *  still-pending landing PR. */
  getOrInitEpicIntegrationBranch(
    repoPath: string,
    parentIssueNumber: number,
    derived: string,
  ): string {
    const row = this.db
      .query(`SELECT branch FROM epic_branch WHERE repoPath = ? AND parentIssueNumber = ?`)
      .get(repoPath, parentIssueNumber) as { branch: string } | null;
    if (row) return row.branch; // already pinned for this epic
    this.db.run(
      `INSERT INTO epic_branch (repoPath, parentIssueNumber, branch) VALUES (?,?,?)
       ON CONFLICT(repoPath, parentIssueNumber) DO NOTHING`,
      [repoPath, parentIssueNumber, derived],
    );
    return derived;
  }

  /** SELECT-only sibling of getOrInitEpicIntegrationBranch. Returns the pinned integration
   *  branch for an epic, or null when no pin exists. Safe to call from read paths — never
   *  INSERTs a row. */
  getEpicIntegrationBranch(repoPath: string, parentIssueNumber: number): string | null {
    const row = this.db
      .query(`SELECT branch FROM epic_branch WHERE repoPath = ? AND parentIssueNumber = ?`)
      .get(repoPath, parentIssueNumber) as { branch: string } | null;
    return row?.branch ?? null;
  }

  /** #3191: drop an epic's integration-branch pin — a stale pin left by a view of an epic whose
   *  landing switched to incremental before it ever ran. No-op when there is none. */
  deleteEpicIntegrationBranch(repoPath: string, parentIssueNumber: number): void {
    this.db.run(`DELETE FROM epic_branch WHERE repoPath = ? AND parentIssueNumber = ?`, [
      repoPath,
      parentIssueNumber,
    ]);
  }

  /** #3101: the pinned epic branch's base-freshness facts; null when the epic has no pin. */
  getEpicBaseFreshness(
    repoPath: string,
    parentIssueNumber: number,
  ): { behindSince: number | null; conflictSince: number | null; reworkCount: number } | null {
    const row = this.db
      .query(
        `SELECT baseBehindSince, baseConflictSince, baseReworkCount FROM epic_branch
         WHERE repoPath = ? AND parentIssueNumber = ?`,
      )
      .get(repoPath, parentIssueNumber) as {
      baseBehindSince: number | null;
      baseConflictSince: number | null;
      baseReworkCount: number;
    } | null;
    if (!row) return null;
    return {
      behindSince: row.baseBehindSince,
      conflictSince: row.baseConflictSince,
      reworkCount: row.baseReworkCount,
    };
  }

  /** #3101: update the pinned epic branch's base-freshness facts (only the given fields). A no-op
   *  for an unpinned epic. */
  setEpicBaseFreshness(
    repoPath: string,
    parentIssueNumber: number,
    patch: { behindSince?: number | null; conflictSince?: number | null; reworkCount?: number },
  ): void {
    const cols: string[] = [];
    const vals: (number | null)[] = [];
    if (patch.behindSince !== undefined) {
      cols.push("baseBehindSince = ?");
      vals.push(patch.behindSince);
    }
    if (patch.conflictSince !== undefined) {
      cols.push("baseConflictSince = ?");
      vals.push(patch.conflictSince);
    }
    if (patch.reworkCount !== undefined) {
      cols.push("baseReworkCount = ?");
      vals.push(patch.reworkCount);
    }
    if (cols.length === 0) return;
    this.db.run(
      `UPDATE epic_branch SET ${cols.join(", ")} WHERE repoPath = ? AND parentIssueNumber = ?`,
      [...vals, repoPath, parentIssueNumber],
    );
  }

  /** Record that a child PR was squash-merged into the epic integration branch.
   *  Idempotent (PK upsert) — the drain may re-observe a merge across pumps.
   *  On conflict, updates only PR columns (guarded by COALESCE so a null re-observe
   *  cannot clobber previously-recorded good values). createdAt is never overwritten. */
  recordEpicIntegrated(
    repoPath: string,
    parentIssueNumber: number,
    childNumber: number,
    pr?: { number: number; url: string },
    mergedBase?: string,
  ): void {
    this.db.run(
      `INSERT INTO epic_integrated (repoPath, parentIssueNumber, childNumber, createdAt, prNumber, prUrl, mergedBase)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT DO UPDATE SET
         prNumber = COALESCE(excluded.prNumber, epic_integrated.prNumber),
         prUrl = COALESCE(NULLIF(excluded.prUrl, ''), epic_integrated.prUrl),
         mergedBase = COALESCE(excluded.mergedBase, epic_integrated.mergedBase)`,
      [
        repoPath,
        parentIssueNumber,
        childNumber,
        Date.now(),
        pr?.number ?? null,
        pr?.url ?? null,
        mergedBase ?? null,
      ],
    );
  }

  /** Child #s squash-merged into the integration branch for one epic. */
  listEpicIntegrated(repoPath: string, parentIssueNumber: number): Set<number> {
    const rows = this.db
      .query(`SELECT childNumber FROM epic_integrated WHERE repoPath = ? AND parentIssueNumber = ?`)
      .all(repoPath, parentIssueNumber) as { childNumber: number }[];
    return new Set(rows.map((r) => r.childNumber));
  }

  /** True when this issue was already squash-merged into an epic's integration branch (#1037).
   *  Single source of truth for "this is an integrated epic child" — the merged-PR teardown path
   *  consults it to ARCHIVE-ONLY (never `closeIssue`) such a child, keeping the invariant that an
   *  epic child closes only when the landing PR merges into the default branch. Keyed by
   *  (repoPath, childNumber): a child belongs to exactly one epic per repo. */
  isEpicIntegratedChild(repoPath: string, childNumber: number): boolean {
    return (
      this.db
        .query(`SELECT 1 FROM epic_integrated WHERE repoPath = ? AND childNumber = ? LIMIT 1`)
        .get(repoPath, childNumber) != null
    );
  }

  /** #3016: this child's integration record — its epic, the PR merged into the epic branch and that
   *  branch — or null while it is not integrated. The newest record wins (a child belongs to one
   *  epic per repo). */
  getEpicIntegration(
    repoPath: string,
    childNumber: number,
  ): { parentIssueNumber: number; prNumber: number | null; mergedBase: string | null } | null {
    return (
      (this.db
        .query(
          `SELECT parentIssueNumber, prNumber, mergedBase FROM epic_integrated
           WHERE repoPath = ? AND childNumber = ? ORDER BY createdAt DESC LIMIT 1`,
        )
        .get(repoPath, childNumber) as {
        parentIssueNumber: number;
        prNumber: number | null;
        mergedBase: string | null;
      } | null) ?? null
    );
  }

  /** The parent epic # when this child is integrated and its epic can still land (no completion
   *  row, or a non-dismissed one with landingState pending/open/error), else null. Such a child keeps its claim on purpose
   *  until the landing PR closes it (#1037), so it is not an orphan and must not be released
   *  (#3808). `merged`/`none` are terminal, and a dismissed row (parent closed) never advances: a
   *  still-claimed child of those epics IS orphaned. */
  epicClaimHoldParent(repoPath: string, childNumber: number): number | null {
    const row = this.db
      .query(
        `SELECT ei.parentIssueNumber AS parent FROM epic_integrated ei
         LEFT JOIN epic_completed ec
           ON ec.repoPath = ei.repoPath AND ec.parentIssueNumber = ei.parentIssueNumber
         WHERE ei.repoPath = ? AND ei.childNumber = ?
           AND ec.dismissedAt IS NULL
           AND COALESCE(ec.landingState, 'pending') NOT IN ('merged', 'none')
         LIMIT 1`,
      )
      .get(repoPath, childNumber) as { parent: number } | null;
    return row?.parent ?? null;
  }

  /** All integrated child rows for one epic, with PR details and mergedAt timestamp. */
  listEpicIntegratedDetails(
    repoPath: string,
    parentIssueNumber: number,
  ): {
    childNumber: number;
    prNumber: number | null;
    prUrl: string | null;
    mergedBase: string | null;
    mergedAt: number;
  }[] {
    return this.db
      .query(
        `SELECT childNumber, prNumber, prUrl, mergedBase, createdAt AS mergedAt
         FROM epic_integrated WHERE repoPath = ? AND parentIssueNumber = ?
         ORDER BY childNumber`,
      )
      .all(repoPath, parentIssueNumber) as {
      childNumber: number;
      prNumber: number | null;
      prUrl: string | null;
      mergedBase: string | null;
      mergedAt: number;
    }[];
  }

  // ── epic base-mismatch markers (#645) ─────────────────────────────────────
  /** Park a child whose PR targets the wrong base. Upsert — refreshes actualBase/prNumber/checkedAt
   *  (checkedAt is the throttle anchor, so it must advance on every recheck). */
  recordEpicBaseMismatch(
    repoPath: string,
    parentIssueNumber: number,
    childNumber: number,
    m: { actualBase: string; prNumber: number | null; checkedAt: number },
  ): void {
    this.db.run(
      `INSERT INTO epic_base_mismatch (repoPath, parentIssueNumber, childNumber, actualBase, prNumber, checkedAt)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT DO UPDATE SET
         actualBase = excluded.actualBase,
         prNumber = excluded.prNumber,
         checkedAt = excluded.checkedAt`,
      [repoPath, parentIssueNumber, childNumber, m.actualBase, m.prNumber, m.checkedAt],
    );
  }

  /** Clear a child's base-mismatch marker (the PR was re-targeted / merged correctly). */
  clearEpicBaseMismatch(repoPath: string, parentIssueNumber: number, childNumber: number): void {
    this.db.run(
      `DELETE FROM epic_base_mismatch WHERE repoPath = ? AND parentIssueNumber = ? AND childNumber = ?`,
      [repoPath, parentIssueNumber, childNumber],
    );
  }

  /** A single child's marker (or null) — drives the doRetire throttle read. */
  getEpicBaseMismatch(
    repoPath: string,
    parentIssueNumber: number,
    childNumber: number,
  ): { actualBase: string; prNumber: number | null; checkedAt: number } | null {
    return this.db
      .query(
        `SELECT actualBase, prNumber, checkedAt FROM epic_base_mismatch
         WHERE repoPath = ? AND parentIssueNumber = ? AND childNumber = ?`,
      )
      .get(repoPath, parentIssueNumber, childNumber) as {
      actualBase: string;
      prNumber: number | null;
      checkedAt: number;
    } | null;
  }

  /** All parked children for one epic — fed into assembleEpic for the actionable warnings. */
  listEpicBaseMismatches(
    repoPath: string,
    parentIssueNumber: number,
  ): { childNumber: number; actualBase: string; prNumber: number | null }[] {
    return this.db
      .query(
        `SELECT childNumber, actualBase, prNumber FROM epic_base_mismatch
         WHERE repoPath = ? AND parentIssueNumber = ? ORDER BY childNumber`,
      )
      .all(repoPath, parentIssueNumber) as {
      childNumber: number;
      actualBase: string;
      prNumber: number | null;
    }[];
  }

  // ── epic stack membership (#2069) ─────────────────────────────────────────
  /** Record that a child's PR is a member of the epic's GitHub stack. Idempotent (PK upsert) so a
   *  re-observed composition never duplicates a layer; `createdAt` is never overwritten. */
  recordEpicStackMember(
    repoPath: string,
    parentIssueNumber: number,
    m: {
      childNumber: number;
      stackNumber: number;
      prNumber: number;
      baseBranch: string;
      position: number;
    },
  ): void {
    this.db.run(
      `INSERT INTO epic_stack (repoPath, parentIssueNumber, childNumber, stackNumber, prNumber, baseBranch, position, createdAt)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT DO UPDATE SET
         stackNumber = excluded.stackNumber,
         prNumber = excluded.prNumber,
         baseBranch = excluded.baseBranch,
         position = excluded.position`,
      [
        repoPath,
        parentIssueNumber,
        m.childNumber,
        m.stackNumber,
        m.prNumber,
        m.baseBranch,
        m.position,
        Date.now(),
      ],
    );
  }

  /** The epic's recorded stack layers, bottom → top. */
  listEpicStack(
    repoPath: string,
    parentIssueNumber: number,
  ): {
    childNumber: number;
    stackNumber: number;
    prNumber: number;
    baseBranch: string;
    position: number;
    landedAt: number | null;
  }[] {
    return this.db
      .query(
        `SELECT childNumber, stackNumber, prNumber, baseBranch, position, landedAt FROM epic_stack
         WHERE repoPath = ? AND parentIssueNumber = ? ORDER BY position`,
      )
      .all(repoPath, parentIssueNumber) as {
      childNumber: number;
      stackNumber: number;
      prNumber: number;
      baseBranch: string;
      position: number;
      landedAt: number | null;
    }[];
  }

  /** #3197: stamp an incremental epic's stack layer as merged. Keyed on the PR too, so a merge of
   *  some OTHER pull request of the same child (a re-spawn) never marks the recorded layer. Keeps
   *  the first stamp; a no-op when the child has no row. */
  markEpicStackLanded(
    repoPath: string,
    parentIssueNumber: number,
    childNumber: number,
    prNumber: number,
  ): void {
    this.db.run(
      `UPDATE epic_stack SET landedAt = ?
       WHERE repoPath = ? AND parentIssueNumber = ? AND childNumber = ? AND prNumber = ?
         AND landedAt IS NULL`,
      [Date.now(), repoPath, parentIssueNumber, childNumber, prNumber],
    );
  }

  /** Drop every recorded layer of one stack (#2070) — called after `unstack` dissolved it. A row
   *  means "this PR is in this LIVE stack", so leaving them would keep the composition planner and
   *  the retire gate believing in a stack that no longer exists. */
  deleteEpicStack(repoPath: string, parentIssueNumber: number, stackNumber: number): void {
    this.db.run(
      `DELETE FROM epic_stack WHERE repoPath = ? AND parentIssueNumber = ? AND stackNumber = ?`,
      [repoPath, parentIssueNumber, stackNumber],
    );
  }

  // ── epic stack wedges (#2070) ─────────────────────────────────────────────
  /** Record a dissolved stack: `childNumber` is the child whose layer PR was orphaned, `stranded`
   *  the children whose layers sat above it. Idempotent (PK upsert). */
  recordEpicStackWedge(
    repoPath: string,
    parentIssueNumber: number,
    w: { childNumber: number; stackNumber: number; stranded: number[]; detectedAt: number },
  ): void {
    this.db.run(
      `INSERT INTO epic_stack_wedge (repoPath, parentIssueNumber, childNumber, stackNumber, strandedJson, detectedAt)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT DO UPDATE SET
         stackNumber = excluded.stackNumber,
         strandedJson = excluded.strandedJson`,
      [
        repoPath,
        parentIssueNumber,
        w.childNumber,
        w.stackNumber,
        JSON.stringify(w.stranded),
        w.detectedAt,
      ],
    );
  }

  /** Every live wedge for one epic — halts stacking and feeds the blocking assembleEpic warning.
   *  A row whose `strandedJson` is unparseable degrades to an empty list rather than throwing: the
   *  warning then names no stranded children, which is worse copy but still a visible wedge. */
  listEpicStackWedges(
    repoPath: string,
    parentIssueNumber: number,
  ): { childNumber: number; stackNumber: number; stranded: number[] }[] {
    return (
      this.db
        .query(
          `SELECT childNumber, stackNumber, strandedJson FROM epic_stack_wedge
           WHERE repoPath = ? AND parentIssueNumber = ? ORDER BY childNumber`,
        )
        .all(repoPath, parentIssueNumber) as {
        childNumber: number;
        stackNumber: number;
        strandedJson: string;
      }[]
    ).map((r) => ({
      childNumber: r.childNumber,
      stackNumber: r.stackNumber,
      stranded: parseStrandedChildren(r.strandedJson),
    }));
  }

  /** Clear a wedge marker — every child stranded by it has resolved. */
  clearEpicStackWedge(repoPath: string, parentIssueNumber: number, childNumber: number): void {
    this.db.run(
      `DELETE FROM epic_stack_wedge WHERE repoPath = ? AND parentIssueNumber = ? AND childNumber = ?`,
      [repoPath, parentIssueNumber, childNumber],
    );
  }

  /** Record a completed epic (all children done-in-epic). Idempotent upsert.
   *  On conflict, refreshes parentTitle/completedAt/childrenJson but leaves dismissedAt untouched
   *  so a previously dismissed epic never resurrects. The completion is where the epic's landing
   *  begins: the first one stamps its clock's `landingStartedAt` — unless `stampLanding` is false
   *  (#3838: an incremental epic has no landing phase, so its clock never shows one). */
  recordEpicCompleted(
    row: {
      repoPath: string;
      parentIssueNumber: number;
      parentTitle: string;
      completedAt: number;
      childrenJson: string;
    },
    { stampLanding = true }: { stampLanding?: boolean } = {},
  ): void {
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO epic_completed (repoPath, parentIssueNumber, parentTitle, completedAt, childrenJson)
         VALUES (?,?,?,?,?)
         ON CONFLICT DO UPDATE SET
           parentTitle = excluded.parentTitle,
           completedAt = excluded.completedAt,
           childrenJson = excluded.childrenJson`,
        [row.repoPath, row.parentIssueNumber, row.parentTitle, row.completedAt, row.childrenJson],
      );
      if (stampLanding)
        this.db.run(
          `UPDATE epic_clock SET landingStartedAt = COALESCE(landingStartedAt, ?)
           WHERE repoPath = ? AND parentIssueNumber = ?`,
          [row.completedAt, row.repoPath, row.parentIssueNumber],
        );
    })();
  }

  /** Drop the completion of an epic whose run is starting again — a running epic is not complete.
   *  Kept while its landing PR is open or merged: that row still tracks a real landing. A stale
   *  row would otherwise keep its terminal landingState (recordEpicCompleted never resets it) and
   *  dismissedAt, so the epic's real completion would open no landing PR and show no band. A
   *  dropped completion takes its landing stamps off the epic's clock with it. */
  clearEpicCompletedOnRestart(repoPath: string, parentIssueNumber: number): boolean {
    return this.db.transaction(() => {
      const r = this.db.run(
        `DELETE FROM epic_completed WHERE repoPath = ? AND parentIssueNumber = ?
         AND landingState NOT IN ('open', 'merged')`,
        [repoPath, parentIssueNumber],
      );
      if (r.changes === 0) return false;
      this.db.run(
        `UPDATE epic_clock SET landingStartedAt = NULL, landedAt = NULL
         WHERE repoPath = ? AND parentIssueNumber = ?`,
        [repoPath, parentIssueNumber],
      );
      return true;
    })();
  }

  /** The landing facts of a completed epic, regardless of dismissedAt — read after the parent-close
   *  dismissal to materialize its manual steps (#3103). */
  getEpicCompletedLanding(
    repoPath: string,
    parentIssueNumber: number,
  ): { parentTitle: string; childrenJson: string; landingPrNumber: number | null } | null {
    return this.db
      .query(
        `SELECT parentTitle, childrenJson, landingPrNumber FROM epic_completed
         WHERE repoPath = ? AND parentIssueNumber = ?`,
      )
      .get(repoPath, parentIssueNumber) as {
      parentTitle: string;
      childrenJson: string;
      landingPrNumber: number | null;
    } | null;
  }

  /** True if an epic_completed row exists for this key, regardless of dismissedAt.
   *  Used by the backfill pre-check so a dismissed-but-idle run isn't re-backfilled. */
  hasEpicCompleted(repoPath: string, parentIssueNumber: number): boolean {
    return (
      this.db
        .query(`SELECT 1 FROM epic_completed WHERE repoPath = ? AND parentIssueNumber = ? LIMIT 1`)
        .get(repoPath, parentIssueNumber) !== null
    );
  }

  /** All non-dismissed completed epics, optionally filtered by repoPath, newest-completed first. */
  listEpicCompleted(repoPath?: string): EpicCompletedRow[] {
    const byRepo = repoPath !== undefined;
    return this.queryEpicCompleted(
      `dismissedAt IS NULL${byRepo ? " AND repoPath = ?" : ""} ORDER BY completedAt DESC`,
      byRepo ? [repoPath] : [],
    );
  }

  /** #3838: every epic whose run ended (an `outcome` is set), dismissed or not, optionally one
   *  repo's — newest success (else completion) first, capped. */
  listEpicHistory(repoPath?: string, limit = 200): EpicCompletedRow[] {
    const byRepo = repoPath !== undefined;
    return this.queryEpicCompleted(
      `outcome IS NOT NULL${byRepo ? " AND repoPath = ?" : ""}
       ORDER BY COALESCE(succeededAt, completedAt) DESC, completedAt DESC LIMIT ?`,
      byRepo ? [repoPath, limit] : [limit],
    );
  }

  private queryEpicCompleted(where: string, params: (string | number)[]): EpicCompletedRow[] {
    const sql = `SELECT repoPath, parentIssueNumber, parentTitle, completedAt, childrenJson,
                landingPrNumber, landingPrUrl, landingState, landingAttempts,
                landingRebaseCount, landingRebaseDriverMisses, landingRebasePauseReason,
                migrationPathsJson, migrationsAckedAt, landingRepairCount, landingRepairHead,
                landingRepairSessionId, landingRerunHead, landingRerunCount, landingRerunUnavailable,
                landingConflictReworkCount, landingConflictSince, landingConflictEscalatedAt,
                outcome, succeededAt, acknowledgedAt, protectedPathsJson
         FROM epic_completed WHERE ${where}`;
    type Raw = Omit<
      EpicCompletedRow,
      "landingRebasePauseReason" | "landingRerunUnavailable" | "migrationPaths" | "protectedPaths"
    > & {
      landingRebasePauseReason: string | null;
      migrationPathsJson: string | null;
      protectedPathsJson: string | null;
      landingRerunUnavailable: number;
    };
    const rows = this.db.query(sql).all(...params) as Raw[];
    return rows.map(
      ({
        migrationPathsJson,
        protectedPathsJson,
        landingRebasePauseReason,
        landingRerunUnavailable,
        ...rest
      }) => ({
        ...rest,
        protectedPaths: parseNullableStringListJson(protectedPathsJson),
        landingRebasePauseReason: landingRebasePauseReason as "cap" | "conflict" | "driver" | null,
        landingRerunUnavailable: landingRerunUnavailable === 1,
        migrationPaths: parseFindings(migrationPathsJson),
      }),
    );
  }

  /** Write the Stage B (#635) landing-PR resolution onto a completed epic.
   *  Direct UPDATE (not part of recordEpicCompleted's preserve-by-omission upsert). The only
   *  writer of `merged`, so it stamps the epic clock's `landedAt` and the row's #3838 success
   *  (`landed`, `succeededAt`) — first observation wins. */
  setEpicLandingPr(
    repoPath: string,
    parentIssueNumber: number,
    fields: {
      state: EpicLandingState;
      prNumber: number | null;
      prUrl: string | null;
      attempts: number;
    },
  ): void {
    this.db.transaction(() => {
      const r = this.db.run(
        `UPDATE epic_completed SET landingState = ?, landingPrNumber = ?, landingPrUrl = ?, landingAttempts = ?
         WHERE repoPath = ? AND parentIssueNumber = ?`,
        [fields.state, fields.prNumber, fields.prUrl, fields.attempts, repoPath, parentIssueNumber],
      );
      if (fields.state === "merged" && r.changes > 0) {
        const now = Date.now();
        this.db.run(
          `UPDATE epic_clock SET landedAt = COALESCE(landedAt, ?)
           WHERE repoPath = ? AND parentIssueNumber = ?`,
          [now, repoPath, parentIssueNumber],
        );
        this.db.run(
          `UPDATE epic_completed SET outcome = 'landed', succeededAt = COALESCE(succeededAt, ?)
           WHERE repoPath = ? AND parentIssueNumber = ?`,
          [now, repoPath, parentIssueNumber],
        );
      }
    })();
  }

  /** #3838: an incremental epic's children all merged on their own — it succeeded with no landing
   *  PR. Marks its completion row terminal (`none`: nothing left to land) and stamps the success
   *  (first observation wins). Its clock is left alone: there was no landing phase to time. */
  markEpicIncrementalSucceeded(repoPath: string, parentIssueNumber: number, at: number): void {
    this.db.run(
      `UPDATE epic_completed SET landingState = 'none', outcome = 'incremental',
         succeededAt = COALESCE(succeededAt, ?)
       WHERE repoPath = ? AND parentIssueNumber = ?`,
      [at, repoPath, parentIssueNumber],
    );
  }

  /** #3838: the parent closed before anything landed — record that outcome (never over a success)
   *  and take the row out of the band. */
  settleEpicClosedUnlanded(repoPath: string, parentIssueNumber: number): void {
    this.db.run(
      `UPDATE epic_completed SET outcome = COALESCE(outcome, 'closed-unlanded'),
         dismissedAt = COALESCE(dismissedAt, ?)
       WHERE repoPath = ? AND parentIssueNumber = ?`,
      [Date.now(), repoPath, parentIssueNumber],
    );
  }

  /** #3838: the operator explicitly confirms a succeeded epic — stamps `acknowledgedAt` and takes
   *  the row out of the band (history keeps it). False when the row is not a success. Nothing but
   *  an operator action calls this: viewing, reloading or archiving a session never does. */
  acknowledgeEpicCompleted(repoPath: string, parentIssueNumber: number): boolean {
    const now = Date.now();
    return (
      this.db.run(
        `UPDATE epic_completed SET acknowledgedAt = COALESCE(acknowledgedAt, ?),
           dismissedAt = COALESCE(dismissedAt, ?)
         WHERE repoPath = ? AND parentIssueNumber = ? AND outcome IN ('landed', 'incremental')`,
        [now, now, repoPath, parentIssueNumber],
      ).changes > 0
    );
  }

  /** Persist the children's aggregated manual steps last written into the landing PR (#3103). */
  setEpicLandingManualSteps(
    repoPath: string,
    parentIssueNumber: number,
    steps: LandingManualStep[],
  ): void {
    this.db.run(
      `UPDATE epic_completed SET manualStepsJson = ? WHERE repoPath = ? AND parentIssueNumber = ?`,
      [JSON.stringify(steps), repoPath, parentIssueNumber],
    );
  }

  /** The aggregate {@link setEpicLandingManualSteps} wrote; [] when none / unparseable. Ignores
   *  `dismissedAt` — a landed epic's row may be dismissed before the Owed record is written. */
  getEpicLandingManualSteps(repoPath: string, parentIssueNumber: number): LandingManualStep[] {
    const r = this.db
      .query(
        `SELECT manualStepsJson FROM epic_completed WHERE repoPath = ? AND parentIssueNumber = ?`,
      )
      .get(repoPath, parentIssueNumber) as { manualStepsJson: string | null } | null;
    try {
      const parsed: unknown = JSON.parse(r?.manualStepsJson ?? "[]");
      return Array.isArray(parsed) ? (parsed as LandingManualStep[]) : [];
    } catch {
      return [];
    }
  }

  /** Write rebase-state fields onto a completed epic's row (#1071). Only updates the fields
   *  present in `fields` (partial SET), so callers can bump one counter without clobbering others.
   *  Mirrors {@link setEpicLandingPr}'s direct-UPDATE style. */
  setEpicLandingRebaseState(
    repoPath: string,
    parentIssueNumber: number,
    fields: {
      count?: number;
      driverMisses?: number;
      pauseReason?: "cap" | "conflict" | "driver" | null;
      /** Clock for the conflict-since stamp (#1841); defaults to Date.now(). */
      now?: number;
    },
  ): void {
    const sets: string[] = [];
    const vals: (string | number | null)[] = [];
    if (fields.count !== undefined) {
      sets.push("landingRebaseCount = ?");
      vals.push(fields.count);
    }
    if (fields.driverMisses !== undefined) {
      sets.push("landingRebaseDriverMisses = ?");
      vals.push(fields.driverMisses);
    }
    if ("pauseReason" in fields) {
      sets.push("landingRebasePauseReason = ?");
      vals.push(fields.pauseReason ?? null);
      // #1841: stamp when the conflict pause began (kept across repeat conflict writes) and reset
      // both conflict timestamps on any other reason/clear — drives the stale-conflict escalation.
      if (fields.pauseReason === "conflict") {
        sets.push("landingConflictSince = COALESCE(landingConflictSince, ?)");
        vals.push(fields.now ?? Date.now());
      } else {
        sets.push("landingConflictSince = NULL", "landingConflictEscalatedAt = NULL");
      }
    }
    if (sets.length === 0) return;
    vals.push(repoPath, parentIssueNumber);
    this.db.run(
      `UPDATE epic_completed SET ${sets.join(", ")} WHERE repoPath = ? AND parentIssueNumber = ?`,
      vals,
    );
  }

  /** Write the landing-repair session counters onto a completed epic's row: lifetime dispatch
   *  count + the epic-branch head SHA recorded at the last repair dispatch + that dispatch's
   *  session id (#2872, the card's "view session" link). Direct UPDATE, mirroring
   *  {@link setEpicLandingPr}'s style. */
  setEpicLandingRepairCount(
    repoPath: string,
    parentIssueNumber: number,
    count: number,
    head: string | null,
    sessionId: string | null = null,
  ): void {
    this.db.run(
      `UPDATE epic_completed SET landingRepairCount = ?, landingRepairHead = ?, landingRepairSessionId = ?
       WHERE repoPath = ? AND parentIssueNumber = ?`,
      [count, head, sessionId, repoPath, parentIssueNumber],
    );
  }

  /** #2872: persist the automatic failed-CI rerun budget of a landing PR — the head it was spent
   *  on, the reruns spent there, and whether that head has no rerunnable Actions run at all (the
   *  drain then escalates straight to the agent repair). Durable so a restart neither re-spends
   *  the budget nor loses what the landing card shows. Direct UPDATE, mirroring
   *  {@link setEpicLandingPr}'s style. */
  setEpicLandingRerun(
    repoPath: string,
    parentIssueNumber: number,
    fields: { head: string; count: number; unavailable: boolean },
  ): void {
    this.db.run(
      `UPDATE epic_completed SET landingRerunHead = ?, landingRerunCount = ?, landingRerunUnavailable = ?
       WHERE repoPath = ? AND parentIssueNumber = ?`,
      [fields.head, fields.count, fields.unavailable ? 1 : 0, repoPath, parentIssueNumber],
    );
  }

  /** Write the lifetime count of conflict-rework sessions dispatched for a completed epic's landing
   *  PR (#1841). Separate from {@link setEpicLandingRepairCount} so a conflict rework never burns
   *  the CI-repair budget. Direct UPDATE, mirroring {@link setEpicLandingPr}'s style. */
  setEpicLandingConflictReworkCount(
    repoPath: string,
    parentIssueNumber: number,
    count: number,
  ): void {
    this.db.run(
      `UPDATE epic_completed SET landingConflictReworkCount = ?
       WHERE repoPath = ? AND parentIssueNumber = ?`,
      [count, repoPath, parentIssueNumber],
    );
  }

  /** Record when a stale conflict pause was last re-escalated to the operator (#1841). Direct
   *  UPDATE, mirroring {@link setEpicLandingPr}'s style; cleared with the pause itself. */
  setEpicLandingConflictEscalatedAt(repoPath: string, parentIssueNumber: number, ts: number): void {
    this.db.run(
      `UPDATE epic_completed SET landingConflictEscalatedAt = ?
       WHERE repoPath = ? AND parentIssueNumber = ?`,
      [ts, repoPath, parentIssueNumber],
    );
  }

  /** Persist the migration paths detected in a completed epic's landing PR (#645). Stored as a
   *  JSON array; an empty array clears any prior detection. Direct UPDATE, mirroring
   *  {@link setEpicLandingPr}'s style. */
  setEpicMigrationPaths(repoPath: string, parentIssueNumber: number, paths: string[]): void {
    this.db.run(
      `UPDATE epic_completed SET migrationPathsJson = ? WHERE repoPath = ? AND parentIssueNumber = ?`,
      [JSON.stringify(paths), repoPath, parentIssueNumber],
    );
  }

  /** #4587: record what holds a landing PR's auto-land — the protected files it touches ([] =
   *  unlistable) — or null to clear it. Returns whether the stored value changed. */
  setEpicProtectedPaths(
    repoPath: string,
    parentIssueNumber: number,
    files: string[] | null,
  ): boolean {
    const json = files === null ? null : JSON.stringify(files);
    const res = this.db.run(
      `UPDATE epic_completed SET protectedPathsJson = ?
         WHERE repoPath = ? AND parentIssueNumber = ? AND protectedPathsJson IS NOT ?`,
      [json, repoPath, parentIssueNumber, json],
    );
    return res.changes > 0;
  }

  /** Acknowledge a completed epic's landing-PR migrations (#645): stamp `migrationsAckedAt` AND
   *  dismiss the row in one operator action. `migrationsAckedAt` is the durable audit record of
   *  WHEN the human acknowledged; the coupled `dismissedAt` is what actually clears the band and
   *  prevents a re-prompt (listEpicCompleted filters `dismissedAt IS NULL`). On a succeeded row
   *  (#3838) that operator action also acknowledges the success. */
  ackEpicMigrations(repoPath: string, parentIssueNumber: number): void {
    const now = Date.now();
    this.db.run(
      `UPDATE epic_completed SET migrationsAckedAt = ?, dismissedAt = ?, ${ACK_IF_SUCCEEDED}
       WHERE repoPath = ? AND parentIssueNumber = ?`,
      [now, now, now, repoPath, parentIssueNumber],
    );
  }

  /** Mark a completed epic as dismissed (hides it from listEpicCompleted) — the operator's
   *  "Remove from list". A succeeded row (#3838) leaves the band only when the operator removes
   *  it, so that removal also acknowledges the success; the parent-close reconcile never
   *  dismisses one. */
  dismissEpicCompleted(repoPath: string, parentIssueNumber: number): void {
    const now = Date.now();
    this.db.run(
      `UPDATE epic_completed SET dismissedAt = ?, ${ACK_IF_SUCCEEDED}
       WHERE repoPath = ? AND parentIssueNumber = ?`,
      [now, now, repoPath, parentIssueNumber],
    );
  }

  private nextDesignationSeq(): number {
    const row = this.db.query(`SELECT next FROM task_seq WHERE id = 1`).get() as { next: number };
    this.db.run(`UPDATE task_seq SET next = next + 1 WHERE id = 1`);
    return row.next;
  }

  /** Assemble a fresh Session row from creation input + the assigned seq/timestamp. */
  private buildSessionRow(input: NewSession, seq: number, now: number): Session {
    return {
      ...input,
      model: input.model ?? null,
      effort: input.effort ?? null,
      executionEffort: orNull(input.executionEffort),
      // A fresh spawn runs at its spawn flag (#3434) — the planning effort.
      activeEffort: orNull(input.effort),
      // Nothing has been observed yet — matches what reading the freshly inserted row gives back.
      // These are NOT part of the INSERT (see COLS): the columns default to NULL on their own.
      runtimeModel: null,
      runtimeEffort: null,
      // Same story for the cold-resume reading (#2042): a brand-new session has never parked.
      contextTokens: null,
      coldResumeAt: null,
      resumeCostUnits: null,
      // #2596: set after create (setGoal) when the spawn holds a goal — never part of the INSERT.
      goalCondition: null,
      goalState: null,
      claudeSessionId: input.claudeSessionId ?? "",
      providerSessionId: strOrEmpty(input.providerSessionId),
      agentProvider: input.agentProvider ?? "claude",
      id: input.id ?? randomUUID(),
      desig: `${DESIG_PREFIX}${String(seq).padStart(2, "0")}`,
      readyToMerge: false,
      autopilotEnabled: input.autopilotEnabled ?? null,
      autopilotStepCount: 0,
      autopilotPaused: false,
      autopilotComplete: false,
      autopilotQuestion: null,
      completionRepromptCount: 0,
      planGateEnabled: input.planGateEnabled ?? null,
      planPhase: input.planPhase ?? null,
      autoMergeEnabled: null,
      autoMergeRebaseCount: 0,
      autoMergeRebaseHead: null,
      autoMergeRebaseSteeredAt: null,
      auto: input.auto ?? false,
      issueNumber: input.issueNumber ?? null,
      epicParent: numOrNull(input.epicParent),
      incrementalEpicParent: numOrNull(input.incrementalEpicParent),
      homeIssueRepoPath: strOrNull(input.homeIssueRepoPath),
      homeIssueNumber: numOrNull(input.homeIssueNumber),
      misroutedTarget: strOrNull(input.misroutedTarget),
      sandboxApplied: input.sandboxApplied ?? null,
      sandboxDegraded: input.sandboxDegraded ?? false,
      egressApplied: input.egressApplied ?? false,
      egressDegraded: input.egressDegraded ?? false,
      research: input.research ?? false,
      // Boolean() (not `?? false`) so this new field adds no cyclomatic branch to the flat,
      // field-count-driven buildSessionRow (keeps it under its complexity cap).
      epicAuthoring: Boolean(input.epicAuthoring),
      landingRepair: Boolean(input.landingRepair),
      plain: Boolean(input.plain),
      bootstrap: isBootstrapInput(input),
      probe: Boolean(input.probe),
      terminal: Boolean(input.terminal),
      terminalTabId: strOrNull(input.terminalTabId),
      terminalPaneId: strOrNull(input.terminalPaneId),
      operatorAssistant: Boolean(input.operatorAssistant),
      assistantRepo: strOrNull(input.assistantRepo),
      baseCommit: strOrNull(input.baseCommit),
      status: initialStatus(input),
      lastState: "idle",
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      archiveReason: null,
      mergingSince: null,
      mergingTrainId: null,
      mergeTrainPrs: input.mergeTrainPrs ?? null,
      mergingPrNumber: null,
      haltReason: null,
      haltedAt: null,
      manualSteps: [],
      manualStepsAckedAt: null,
      ghGrants: [],
      sharedRepoGrants: [],
      artifacts: [],
      experimentId: null,
      experimentRole: null,
      spawnTerminalId: null, // stamped post-create by persistSpawnIdentity
      spawnAccountDir: null,
      launchMetadata: input.launchMetadata ?? null,
      codexLaunchId: strOrEmpty(input.codexLaunchId),
    };
  }

  create({ scheduleRun, researchStartedAt, researchStartHead, ...input }: NewSession): Session {
    return this.db.transaction(() => {
      const now = Date.now();
      const seq = this.nextDesignationSeq();
      const s = this.buildSessionRow(input, seq, now);
      this.db.run(
        `INSERT INTO sessions (${COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          s.id,
          s.desig,
          s.name,
          s.prompt,
          s.repoPath,
          s.baseBranch,
          s.branch,
          s.worktreePath,
          s.isolated ? 1 : 0,
          s.herdrSession,
          s.herdrAgentId,
          s.claudeSessionId,
          s.agentProvider ?? "claude",
          s.model,
          s.effort,
          s.readyToMerge ? 1 : 0,
          s.status,
          s.lastState,
          s.autopilotEnabled === null ? null : s.autopilotEnabled ? 1 : 0, // autopilotEnabled
          0, // autopilotStepCount
          0, // autopilotPaused
          0, // autopilotComplete
          null, // autopilotQuestion
          0, // completionRepromptCount
          s.planGateEnabled === null ? null : s.planGateEnabled ? 1 : 0, // planGateEnabled — inherit repo default
          s.planPhase, // planPhase — null = gate off
          null, // autoMergeEnabled — inherit repo default
          0, // autoMergeRebaseCount
          null, // autoMergeRebaseHead — none outstanding
          null, // autoMergeRebaseSteeredAt — never steered
          s.auto ? 1 : 0,
          s.issueNumber,
          numOrNull(s.epicParent), // stamped at spawn for an epic child; null everywhere else
          s.sandboxApplied,
          s.sandboxDegraded ? 1 : 0,
          s.egressApplied ? 1 : 0,
          s.egressDegraded ? 1 : 0,
          s.research ? 1 : 0,
          Number(s.epicAuthoring), // Number() not `? 1 : 0` — no ternary → no cognitive bump on the INSERT arrow
          Number(s.landingRepair), // Number() not `? 1 : 0` — no ternary → no cognitive bump on the INSERT arrow
          Number(s.terminal), // Number() not `? 1 : 0` — same rationale as the two kinds above
          strOrNull(s.terminalTabId), // helper, not inline `??` — no branch on the flat INSERT arrow
          strOrNull(s.terminalPaneId),
          s.createdAt,
          s.updatedAt,
          s.archivedAt,
          s.mergingSince,
          s.mergingTrainId,
          s.mergeTrainPrs !== null ? JSON.stringify(s.mergeTrainPrs) : null,
          null, // mergingPrNumber — always null at create
          null, // haltReason — always null at create
          null, // haltedAt — always null at create
          null, // manualStepsJson — always null at create (detected later from the PR body)
          null, // manualStepsAckedAt — always null at create (P2)
          null, // experimentId — always null at create (stamped post-create by startVariant/startComparison)
          null, // experimentRole — always null at create
          null, // spawnTerminalId — always null at create (stamped post-create by persistSpawnIdentity)
          null, // spawnAccountDir — always null at create
          strOrEmpty(s.providerSessionId), // "" at create for both providers; Codex id captured post-spawn
          launchMetadataJson(s.launchMetadata),
          null, // archiveReason — a fresh session has not been archived
          strOrEmpty(s.codexLaunchId),
          Number(s.plain), // Number() not `? 1 : 0` — same rationale as the other kind flags
          Number(s.operatorAssistant),
          strOrNull(s.baseCommit), // the worktree's HEAD at create (#2761); null without one
          strOrNull(s.assistantRepo), // an Operator Assistant's repo scope; null = global / not one
          numOrNull(s.incrementalEpicParent), // incremental-landing epic parent (#3191); null otherwise
          strOrNull(s.homeIssueRepoPath), // #3245: routed session's issue tracker repo; null otherwise
          numOrNull(s.homeIssueNumber),
          strOrNull(s.misroutedTarget), // #3245: issue targets another repo but session runs here
          strOrNull(s.executionEffort), // #3434: execution-phase effort; null = inherit (no switch)
          strOrNull(s.activeEffort), // #3434: the tier in force — the spawn effort at create
          strOrNull(s.codexSpeed),
          codexSpeedLaunchJson(s.codexSpeedLaunch),
        ],
      );
      this.setResearchStart(s.id, researchStartedAt, researchStartHead);
      this.setBootstrap(s.id, input);
      this.recordProbe(s, now);
      return this.setSchedule(s, scheduleRun);
    })();
  }

  private setResearchStart(id: string, startedAt?: number, head?: string | null): void {
    if (startedAt === undefined) return;
    this.db.run("UPDATE sessions SET researchStartedAt = ?, researchStartHead = ? WHERE id = ?", [
      startedAt,
      head ?? null,
      id,
    ]);
  }

  /** The House Stack a bootstrap session (#3109) was spawned with; null for every other session. */
  getBootstrapStack(id: string): ResolvedHouseStack | null {
    const r = this.db.query(`SELECT bootstrapStackJson FROM sessions WHERE id = ?`).get(id) as {
      bootstrapStackJson: string | null;
    } | null;
    if (!r?.bootstrapStackJson) return null;
    try {
      // A session spawned before Swift (or Python) joined the House Stack stored neither field.
      return {
        swift: [],
        swiftToolchain: null,
        pypi: [],
        pythonToolchain: null,
        ...JSON.parse(r.bootstrapStackJson),
      };
    } catch {
      return null;
    }
  }

  /** The phase a bootstrap session runs (#3110); null for every other session. A legacy bootstrap
   *  row (stack, no phase) predates P3 and ran P1+P2. */
  getBootstrapPhase(id: string): BootstrapSessionPhase | null {
    const r = this.db
      .query(`SELECT bootstrapPhase, bootstrapStackJson FROM sessions WHERE id = ?`)
      .get(id) as { bootstrapPhase: number | null; bootstrapStackJson: string | null } | null;
    if (r?.bootstrapPhase === 3) return 3;
    return r?.bootstrapPhase === 1 || r?.bootstrapStackJson ? 1 : null;
  }

  /** Persist a bootstrap session's resolved stack + phase; no-op for every other session. */
  private setBootstrap(
    id: string,
    input: Pick<NewSession, "bootstrapStack" | "bootstrapPhase">,
  ): void {
    if (!isBootstrapInput(input)) return;
    this.db.run(`UPDATE sessions SET bootstrapStackJson = ?, bootstrapPhase = ? WHERE id = ?`, [
      input.bootstrapStack ? JSON.stringify(input.bootstrapStack) : null,
      input.bootstrapPhase ?? null,
      id,
    ]);
  }

  get(id: string): Session | null {
    const r = this.db
      .query(`SELECT ${READ_COLS} FROM sessions WHERE id = ?`)
      .get(id) as SessionRow | null;
    return r ? this.hydrate(r) : null;
  }

  getSessionRepoPath(id: string): string | null {
    const row = this.db
      .query<{ repoPath: string }, [string]>("SELECT repoPath FROM sessions WHERE id = ?")
      .get(id);
    return row?.repoPath ?? null;
  }

  getResearchResultState(id: string) {
    return this.db
      .query<{ startedAt: number | null; startHead: string | null; url: string | null }, [string]>(
        `SELECT researchStartedAt AS startedAt, researchStartHead AS startHead, researchResultUrl AS url
         FROM sessions WHERE id = ? AND research = 1`,
      )
      .get(id);
  }

  /** One verified publication per session. A retry or cache refresh cannot replace it. */
  recordResearchResultUrl(id: string, repoPath: string, branch: string, url: string): boolean {
    return (
      this.db.run(
        `UPDATE sessions SET researchResultUrl = ?
       WHERE id = ? AND repoPath = ? AND branch = ? AND research = 1
         AND status != 'archived' AND researchResultUrl IS NULL`,
        [url, id, repoPath, branch],
      ).changes === 1
    );
  }

  getResearchIssuePublication(
    id: string,
    repoPath: string,
  ): { url: string | null; publication: "creating" | ResearchIssueReceipt | null } | null {
    const row = this.db
      .query<{ url: string | null; publication: string | null }, [string, string]>(
        `SELECT researchResultUrl AS url, researchIssuePublication AS publication
         FROM sessions WHERE id = ? AND repoPath = ? AND research = 1`,
      )
      .get(id, repoPath);
    if (!row) return null;
    if (row.publication === null) return { url: row.url, publication: null };
    const receipt = safeJsonParse<ResearchIssueReceipt | null>(row.publication, null);
    return { url: row.url, publication: receipt?.host === "github.com" ? receipt : "creating" };
  }

  /** Reserve before the external write so a concurrent or ambiguous attempt cannot create twice. */
  reserveResearchIssue(id: string, repoPath: string): boolean {
    return (
      this.db.run(
        `UPDATE sessions SET researchIssuePublication = 'creating'
       WHERE id = ? AND repoPath = ? AND research = 1 AND status != 'archived'
         AND operatorAssistant = 0 AND terminal = 0
         AND researchResultUrl IS NULL AND researchIssuePublication IS NULL`,
        [id, repoPath],
      ).changes === 1
    );
  }

  releaseResearchIssue(id: string, repoPath: string): void {
    this.db.run(
      `UPDATE sessions SET researchIssuePublication = NULL
       WHERE id = ? AND repoPath = ? AND research = 1 AND researchIssuePublication = 'creating'`,
      [id, repoPath],
    );
  }

  recordResearchIssueReceipt(id: string, repoPath: string, receipt: ResearchIssueReceipt): boolean {
    return (
      this.db.run(
        `UPDATE sessions SET researchIssuePublication = ?
       WHERE id = ? AND repoPath = ? AND research = 1 AND researchIssuePublication = 'creating'`,
        [JSON.stringify(receipt), id, repoPath],
      ).changes === 1
    );
  }

  /** An accepted publication can finish during archive. An earlier verified PR still wins. */
  confirmResearchIssue(
    id: string,
    repoPath: string,
    receipt: ResearchIssueReceipt,
    url: string,
  ): { url: string; changed: boolean } | null {
    const encoded = JSON.stringify(receipt);
    const row = this.db
      .query<{ url: string }, [string, string, string, string]>(
        `UPDATE sessions SET researchResultUrl = ?
         WHERE id = ? AND repoPath = ? AND research = 1 AND researchIssuePublication = ?
           AND researchResultUrl IS NULL
         RETURNING researchResultUrl AS url`,
      )
      .get(url, id, repoPath, encoded);
    if (row) return { url: row.url, changed: true };
    const existing = this.db
      .query<{ url: string }, [string, string, string]>(
        `SELECT researchResultUrl AS url FROM sessions
         WHERE id = ? AND repoPath = ? AND research = 1 AND researchIssuePublication = ?
           AND researchResultUrl IS NOT NULL`,
      )
      .get(id, repoPath, encoded);
    return existing ? { url: existing.url, changed: false } : null;
  }

  getSessionAttention(id: string, repoPath: string) {
    return this.db
      .query<
        Pick<
          Session,
          | "name"
          | "status"
          | "haltReason"
          | "planPhase"
          | "agentProvider"
          | "model"
          | "claudeSessionId"
          | "providerSessionId"
          | "codexLaunchId"
        > &
          Pick<SessionRow, "auto" | "autopilotEnabled" | "autopilotPaused" | "usagePauseJson"> & {
            researchResultUrl: string | null;
          },
        [string, string]
      >(
        `SELECT name, status, haltReason, planPhase, agentProvider, model, claudeSessionId, providerSessionId,
                codexLaunchId, auto, autopilotEnabled, autopilotPaused, usagePauseJson, researchResultUrl
         FROM sessions WHERE id = ? AND repoPath = ? AND operatorAssistant = 0
         AND (status != 'archived' OR (research = 1 AND researchResultUrl IS NOT NULL))`,
      )
      .get(id, repoPath);
  }

  /** The stamped epic parent of the session that owns `branch` as its WORK branch, or null when no
   *  such session exists (or it carries no stamp). The single read seam for callers that hold a PR
   *  but no session — the standalone PR critic — so they can answer epic-childness from the same
   *  fact the session-holding sites use. Rows of ANY status (archived included) count: a child's
   *  PR outlives its session. Newest-first so a relaunched child's row wins over a dead predecessor
   *  that never got the stamp. */
  getEpicParentByBranch(repoPath: string, branch: string): number | null {
    const r = this.db
      .query(
        `SELECT epicParent FROM sessions
           WHERE repoPath = ? AND branch = ? AND epicParent IS NOT NULL
           ORDER BY createdAt DESC LIMIT 1`,
      )
      .get(repoPath, branch) as { epicParent: number } | null;
    return r?.epicParent ?? null;
  }

  /** Publish a replacement only after its process started; failure rolls back the old live row. */
  commitOperatorAssistant(
    input: NewSession,
    replacedId?: string,
    runtime?: import("./operator-assistant-settings").AssistantRuntimeResolution,
  ): Session {
    return this.db.transaction(() => {
      if (replacedId) {
        const old = this.get(replacedId);
        if (
          !old?.operatorAssistant ||
          old.archivedAt ||
          (old.assistantRepo ?? null) !== (input.assistantRepo ?? null)
        )
          throw new Error("assistant source changed");
        this.archive(replacedId);
      }
      const created = this.create(input);
      this.setAutoMergeState(created.id, { enabled: false });
      this.setSpawnIdentity(created.id, input.herdrAgentId, null);
      if (runtime) this.setSetting(`assistantRuntime:${created.id}`, JSON.stringify(runtime));
      return this.get(created.id)!;
    })();
  }

  /** The live (unarchived) Operator Assistant of one scope — `repo` null is the global one — or
   *  null. Newest first, though the `sessions_operator_assistant_scope` index already allows at
   *  most one per scope. Backs `SessionService.ensureOperatorAssistant`. */
  getLiveOperatorAssistant(repo: string | null = null): Session | null {
    const r = this.db
      .query(
        `SELECT ${READ_COLS} FROM sessions
          WHERE operatorAssistant = 1 AND archivedAt IS NULL AND COALESCE(assistantRepo, '') = ?
          ORDER BY createdAt DESC LIMIT 1`,
      )
      .get(repo ?? "") as SessionRow | null;
    return r ? this.hydrate(r) : null;
  }

  /** Every live Operator Assistant: the global one first, then the repo-scoped ones oldest first. */
  listLiveOperatorAssistants(): Session[] {
    const rows = this.db
      .query(
        `SELECT ${READ_COLS} FROM sessions
          WHERE operatorAssistant = 1 AND archivedAt IS NULL
          ORDER BY assistantRepo IS NOT NULL, createdAt ASC`,
      )
      .all() as SessionRow[];
    return rows.map((r) => this.hydrate(r));
  }

  // ── Clean-terminal singleton lease ──────────────────────────────────────────

  /** The live (unarchived) clean-terminal session for a repo, or null. Backs focus-existing
   *  and the create-time singleton check. */
  getLiveTerminalSession(repoPath: string): Session | null {
    const r = this.db
      .query(
        `SELECT ${READ_COLS} FROM sessions
          WHERE repoPath = ? AND terminal = 1 AND archivedAt IS NULL LIMIT 1`,
      )
      .get(repoPath) as SessionRow | null;
    return r ? this.hydrate(r) : null;
  }

  /**
   * Reserve the one-clean-terminal-per-repo slot BEFORE any herdr spawn. One transaction:
   * (a) reclaim claims whose heartbeat went stale (owner crashed/wedged ≥ TTL — a live create
   * renews every TTL/6 via renewTerminalClaim, so it is never reclaimable); (b) refuse when a
   * live terminal session already exists (carrying its id so the caller can focus it); (c)
   * refuse when another create holds the claim; else insert. Single SQLite transaction on the
   * shared DB file ⇒ atomic across processes and bypass paths.
   */
  claimTerminalRepo(
    repoPath: string,
    sessionId: string,
    now: number = Date.now(),
  ): { ok: true } | { ok: false; existingId: string | null } {
    return this.db.transaction((): { ok: true } | { ok: false; existingId: string | null } => {
      this.db.run(`DELETE FROM terminal_claims WHERE renewedAt < ?`, [now - TERMINAL_CLAIM_TTL_MS]);
      const live = this.db
        .query(
          `SELECT id FROM sessions WHERE repoPath = ? AND terminal = 1 AND archivedAt IS NULL LIMIT 1`,
        )
        .get(repoPath) as { id: string } | null;
      if (live) return { ok: false, existingId: live.id };
      const holder = this.db
        .query(`SELECT sessionId FROM terminal_claims WHERE repoPath = ?`)
        .get(repoPath);
      if (holder) return { ok: false, existingId: null };
      this.db.run(`INSERT INTO terminal_claims (repoPath, sessionId, renewedAt) VALUES (?, ?, ?)`, [
        repoPath,
        sessionId,
        now,
      ]);
      return { ok: true };
    })();
  }

  /** Heartbeat for an in-flight terminal create — sessionId-matched so a reclaimed-and-reissued
   *  claim belonging to another create is never touched. */
  renewTerminalClaim(repoPath: string, sessionId: string, now: number = Date.now()): void {
    this.db.run(`UPDATE terminal_claims SET renewedAt = ? WHERE repoPath = ? AND sessionId = ?`, [
      now,
      repoPath,
      sessionId,
    ]);
  }

  /** Release a terminal-create claim (sessionId-matched; see renewTerminalClaim). */
  releaseTerminalClaim(repoPath: string, sessionId: string): void {
    this.db.run(`DELETE FROM terminal_claims WHERE repoPath = ? AND sessionId = ?`, [
      repoPath,
      sessionId,
    ]);
  }

  /**
   * Resolve a session by its human-facing designation (issue #1268) — the id an operator or an
   * external tool actually holds. Accepts `TASK-435` (case-insensitive) and the bare number `435`;
   * the bare form matches on the NUMERIC suffix, so `5` resolves the zero-padded `TASK-05` too.
   *
   * Deliberately unfiltered by status: archived rows are the main target (post-hoc analysis /
   * export happens after a task is done). A desig is unique in practice, but the store's own
   * sequence seed warns that pre-fix rows *could* collide — newest-first + LIMIT 1 makes that
   * resolve deterministically instead of throwing. Anything not desig-shaped → null.
   */
  getByDesig(desig: string): Session | null {
    const key = desig.trim().toUpperCase();
    // SUBSTR is 1-based, so the offset that strips the prefix is length + 1 (same as the seed query).
    const numericSuffix = `CAST(SUBSTR(desig, ${DESIG_PREFIX.length + 1}) AS INTEGER)`;
    let where: string;
    let param: string | number;
    if (key.startsWith(DESIG_PREFIX)) {
      where = `UPPER(desig) = ?`;
      param = key;
    } else if (/^\d+$/.test(key)) {
      where = `${numericSuffix} = ?`;
      param = Number(key);
    } else return null; // not desig-shaped
    const r = this.db
      .query(`SELECT ${READ_COLS} FROM sessions WHERE ${where} ORDER BY createdAt DESC LIMIT 1`)
      .get(param) as SessionRow | null;
    return r ? this.hydrate(r) : null;
  }

  /** Local running tasks only; mirrors live outside this store. */
  countRunningSessions(): number {
    return (
      this.db
        .query(
          "SELECT COUNT(*) AS count FROM sessions WHERE status = 'running' AND terminal = 0 AND operatorAssistant = 0",
        )
        .get() as { count: number }
    ).count;
  }

  list(opts?: { activeOnly?: boolean }): Session[] {
    const where = opts?.activeOnly ? `WHERE status != 'archived'` : ``;
    return (
      this.db
        .query(`SELECT ${READ_COLS} FROM sessions ${where} ORDER BY createdAt`)
        .all() as SessionRow[]
    ).map((r) => this.hydrate(r));
  }

  /** What the Done lens lists, newest-first: sessions archived since `sinceMs`, plus older ones
   *  whose post-merge steps are still owed, so an Owed card can always open its session there. */
  listDoneSessions(sinceMs: number): Session[] {
    return (
      this.db
        .query(
          `SELECT ${READ_COLS} FROM sessions
           WHERE status = 'archived' AND (archivedAt >= ? OR ${OWES_STEPS_SQL})
           ORDER BY archivedAt DESC`,
        )
        .all(sinceMs) as SessionRow[]
    ).map((r) => this.hydrate(r));
  }

  /** All archived sessions, newest-first by real archive time. Includes legacy rows whose
   *  archivedAt column is NULL (a `archivedAt >= 0` filter would drop them). */
  listArchivedSessions(): Session[] {
    return (
      this.db
        .query(
          `SELECT ${READ_COLS} FROM sessions WHERE status = 'archived' ORDER BY COALESCE(archivedAt, updatedAt, createdAt) DESC`,
        )
        .all() as SessionRow[]
    ).map((r) => this.hydrate(r));
  }

  update(
    id: string,
    patch: Partial<
      Pick<
        Session,
        | "name"
        | "status"
        | "lastState"
        | "branch"
        | "herdrAgentId"
        | "claudeSessionId"
        | "providerSessionId"
        | "codexLaunchId"
        | "agentProvider"
        | "model"
        | "launchMetadata"
        | "effort"
        | "executionEffort"
        | "activeEffort"
        | "readyToMerge"
        | "mergingSince"
        | "mergingTrainId"
        | "mergingPrNumber"
        | "planGateEnabled"
        | "planPhase"
      >
    >,
  ) {
    const cur = this.get(id);
    if (!cur) return;
    const next = { ...cur, ...patch, updatedAt: Date.now() };
    // Settled clock (#1156), derived from the status TRANSITION rather than from the patch alone:
    // a settled→settled write — `idle`→`done`, and the `done`→`done` rewrite boot `reconcile()`
    // performs for every unmatched session on EVERY restart — must CARRY the existing stamp. Were
    // it re-stamped there, the clock would reset on every boot and nothing would ever age out
    // (precisely the reason `updatedAt`, which that rewrite does bump, cannot serve as one).
    // Computed here rather than accepted through `patch` so no caller can bypass it.
    const settledAt = !isSettledStatus(next.status)
      ? null
      : isSettledStatus(cur.status)
        ? (cur.settledAt ?? null)
        : next.updatedAt;
    this.db.run(
      `UPDATE sessions SET name=?, status=?, lastState=?, branch=?, herdrAgentId=?, claudeSessionId=?, providerSessionId=?, codexLaunchId=?, agentProvider=?, model=?, launchMetadataJson=CASE WHEN ? THEN ? ELSE launchMetadataJson END, effort=?, executionEffort=?, activeEffort=?, readyToMerge=?, mergingSince=?, mergingTrainId=?, mergingPrNumber=?, planGateEnabled=?, planPhase=?, settledAt=?, updatedAt=? WHERE id=?`,
      [
        next.name,
        next.status,
        next.lastState,
        next.branch,
        next.herdrAgentId,
        next.claudeSessionId,
        strOrEmpty(next.providerSessionId),
        strOrEmpty(next.codexLaunchId),
        next.agentProvider ?? "claude",
        next.model,
        patch.launchMetadata !== undefined,
        launchMetadataJson(patch.launchMetadata),
        next.effort,
        next.executionEffort ?? null,
        next.activeEffort ?? null,
        next.readyToMerge ? 1 : 0,
        next.mergingSince,
        next.mergingTrainId,
        next.mergingPrNumber,
        next.planGateEnabled === null ? null : next.planGateEnabled ? 1 : 0,
        next.planPhase,
        settledAt,
        next.updatedAt,
        id,
      ],
    );
  }

  /** Set (or clear) the settled clock explicitly. `update()` derives it from the status
   *  transition on every status write, so this exists for the paths that must state it outright —
   *  tests, and any future caller that knows a settle time `update()` cannot infer. Bumps
   *  `updatedAt` like every other write. */
  setSettledAt(id: string, settledAt: number | null): void {
    this.db.run(`UPDATE sessions SET settledAt=?, updatedAt=? WHERE id=?`, [
      settledAt,
      Date.now(),
      id,
    ]);
  }

  /** Re-point a session's spawn base (#3102). The ONE sanctioned write after create: a stacked
   *  epic child whose predecessor already landed, once its PR has been re-targeted onto the epic's
   *  integration branch. Every other base-reading rule keeps treating the column as fixed. */
  setSessionBaseBranch(id: string, baseBranch: string): void {
    this.db.run(`UPDATE sessions SET baseBranch=?, updatedAt=? WHERE id=?`, [
      baseBranch,
      Date.now(),
      id,
    ]);
  }

  /** Patch a session's applied sandbox state (set at spawn by the sandbox wrapper).
   *  Only the provided keys are written. */
  setSandboxState(
    id: string,
    patch: {
      applied?: SandboxProfile | null;
      degraded?: boolean;
      egressApplied?: boolean;
      egressDegraded?: boolean;
    },
  ): void {
    const cur = this.get(id);
    if (!cur) return;
    const applied = patch.applied === undefined ? cur.sandboxApplied : patch.applied;
    const degraded = patch.degraded === undefined ? cur.sandboxDegraded : patch.degraded;
    const egressApplied =
      patch.egressApplied === undefined ? cur.egressApplied : patch.egressApplied;
    const egressDegraded =
      patch.egressDegraded === undefined ? cur.egressDegraded : patch.egressDegraded;
    this.db.run(
      `UPDATE sessions SET sandboxApplied=?, sandboxDegraded=?, egressApplied=?, egressDegraded=?, updatedAt=? WHERE id=?`,
      [applied, degraded ? 1 : 0, egressApplied ? 1 : 0, egressDegraded ? 1 : 0, Date.now(), id],
    );
  }

  /** Patch a session's autopilot fields. Only the provided keys are written. */
  setAutopilotState(
    id: string,
    patch: {
      enabled?: boolean | null;
      stepCount?: number;
      paused?: boolean;
      complete?: boolean;
      question?: string | null;
      completionReprompt?: number;
    },
  ): void {
    const cur = this.get(id);
    if (!cur) return;
    const enabled = patch.enabled === undefined ? cur.autopilotEnabled : patch.enabled;
    const stepCount = patch.stepCount ?? cur.autopilotStepCount;
    const paused = patch.paused ?? cur.autopilotPaused;
    const complete = patch.complete ?? cur.autopilotComplete;
    const question = patch.question === undefined ? cur.autopilotQuestion : patch.question;
    const completionReprompt = patch.completionReprompt ?? cur.completionRepromptCount;
    this.db.run(
      `UPDATE sessions SET autopilotEnabled=?, autopilotStepCount=?, autopilotPaused=?, autopilotComplete=?, autopilotQuestion=?, completionRepromptCount=?, updatedAt=? WHERE id=?`,
      [
        enabled === null ? null : enabled ? 1 : 0,
        stepCount,
        paused ? 1 : 0,
        complete ? 1 : 0,
        question,
        completionReprompt,
        Date.now(),
        id,
      ],
    );
  }

  /** Update full-auto merge fields. `enabled`: override (boolean|null). `rebaseCount`: absolute.
   *  `rebaseHead`: the head SHA last steered for (string), or null to clear. */
  setAutoMergeState(
    id: string,
    patch: {
      enabled?: boolean | null;
      rebaseCount?: number;
      rebaseHead?: string | null;
      /** Epoch ms of the last merge-train rebase steer (or autopilot conflict steer). Drives the expiring dedup AND the
       *  CI-fix stand-down's ownership window — cleared wherever rebaseHead is cleared. */
      rebaseSteeredAt?: number | null;
    },
  ): void {
    const cur = this.get(id);
    if (!cur) return;
    const enabled = patch.enabled === undefined ? cur.autoMergeEnabled : patch.enabled;
    const rebaseCount =
      patch.rebaseCount === undefined ? cur.autoMergeRebaseCount : patch.rebaseCount;
    const rebaseHead = patch.rebaseHead === undefined ? cur.autoMergeRebaseHead : patch.rebaseHead;
    const rebaseSteeredAt =
      patch.rebaseSteeredAt === undefined
        ? (cur.autoMergeRebaseSteeredAt ?? null)
        : patch.rebaseSteeredAt;
    this.db.run(
      `UPDATE sessions SET autoMergeEnabled=?, autoMergeRebaseCount=?, autoMergeRebaseHead=?, autoMergeRebaseSteeredAt=?, updatedAt=? WHERE id=?`,
      [
        enabled === null ? null : enabled ? 1 : 0,
        rebaseCount,
        rebaseHead,
        rebaseSteeredAt,
        Date.now(),
        id,
      ],
    );
  }

  /** Link a session into a comparison experiment (group id + role), or clear it with both
   *  null. Idempotent. Bumps updatedAt so a re-fetch reflects the change. */
  setExperiment(
    id: string,
    patch: { experimentId: string | null; role: ExperimentRole | null },
  ): void {
    const cur = this.get(id);
    if (!cur) return;
    this.db.run(`UPDATE sessions SET experimentId=?, experimentRole=?, updatedAt=? WHERE id=?`, [
      patch.experimentId,
      patch.role,
      Date.now(),
      id,
    ]);
  }

  /** All sessions tagged with `experimentId`, oldest-first (variants + the comparison session).
   *  Includes archived rows so a comparison can still reference a torn-down variant's branch. */
  variantsForExperiment(experimentId: string): Session[] {
    return (
      this.db
        .query(`SELECT ${READ_COLS} FROM sessions WHERE experimentId = ? ORDER BY createdAt`)
        .all(experimentId) as SessionRow[]
    ).map((r) => this.hydrate(r));
  }

  /** Map of repoPath → most-recent session createdAt (across all sessions, incl. archived). */
  lastUsedByRepo(): Record<string, number> {
    const rows = this.db
      .query(`SELECT repoPath, MAX(createdAt) AS t FROM sessions GROUP BY repoPath`)
      .all() as { repoPath: string; t: number }[];
    const out: Record<string, number> = {};
    for (const r of rows) out[r.repoPath] = r.t;
    return out;
  }

  /** repoPath → latest session createdAt or updatedAt — the warm set's activity input (#2837). */
  lastActivityByRepo(): Record<string, number> {
    const rows = this.db
      .query(
        `SELECT repoPath, MAX(MAX(createdAt), MAX(updatedAt)) AS t FROM sessions GROUP BY repoPath`,
      )
      .all() as { repoPath: string; t: number }[];
    const out: Record<string, number> = {};
    for (const r of rows) out[r.repoPath] = r.t;
    return out;
  }

  /** Record the operator opening a repo's view (#2837). */
  markRepoOpened(repoPath: string, at: number): void {
    this.db.run(
      `INSERT INTO repo_opened (repoPath, openedAt) VALUES (?, ?)
       ON CONFLICT(repoPath) DO UPDATE SET openedAt = MAX(openedAt, excluded.openedAt)`,
      [repoPath, at],
    );
  }

  /** repoPaths the operator opened at or after `since`. */
  repoOpenedSince(since: number): Set<string> {
    const rows = this.db
      .query(`SELECT repoPath FROM repo_opened WHERE openedAt >= ?`)
      .all(since) as { repoPath: string }[];
    return new Set(rows.map((r) => r.repoPath));
  }

  /** repoPaths whose automation keeps them warm (#2837): auto-drain or the all-PR critic. */
  warmAutomationRepoPaths(candidates: Iterable<string> = []): Set<string> {
    return new Set(
      this.repoConfigPaths(candidates).filter((repoPath) => {
        const cfg = this.getRepoConfig(repoPath);
        return cfg.autoDrainEnabled || cfg.criticAllPrs;
      }),
    );
  }

  /**
   * Map of repoPath → count of sessions (agents) created since `since` (ms epoch).
   * Drives the "recently worked on" shortcut in the repo picker — a measure of how
   * many agents were run on each repo in the recent window, across all sessions.
   */
  recentSessionCountsByRepo(since: number): Record<string, number> {
    const rows = this.db
      .query(`SELECT repoPath, COUNT(*) AS n FROM sessions WHERE createdAt >= ? GROUP BY repoPath`)
      .all(since) as { repoPath: string; n: number }[];
    const out: Record<string, number> = {};
    for (const r of rows) out[r.repoPath] = r.n;
    return out;
  }

  /**
   * Archive a session. `reason='merged'` ALSO stamps the delivery fact's `mergedAt` (#2151 R1).
   *
   * This is the stamp site because the merge train never emits `session:git` for a session it
   * merges: `AutoMergeService.doMerge` calls `settleMergedSession`, which archives and drops the
   * session from the PR poller. That settle path (shared by the train, `Drain.reapMerged` and the
   * manual merge route) is the only writer of `archive(id, 'merged')`, so stamping here is the one
   * point no merge path can bypass. Sourcing `mergedAt` from the git event alone would have
   * silently excluded every autonomous merge from the delivery metrics. The one merge that does not
   * settle here is the drain's epic-child squash into `epic/*` (archive reason "drain"):
   * `Drain.retireEpicChild` stamps that itself (#4606).
   *
   * It records the SETTLE time, not the forge's merge timestamp — a server that was down when the
   * PR merged stamps late. First-write-wins in `upsertDeliveryFact` keeps an earlier
   * poller-observed merge, which is the truer one.
   */
  archive(id: string, reason: SessionArchiveReason = "operator") {
    const now = Date.now();
    const s = reason === "merged" ? this.get(id) : null;
    this.db.transaction(() => {
      // The PR as Shepherd last saw it, kept before the git cache below goes (#3892). The delivery
      // fact keeps the FIRST PR; this is the one the session ended with.
      const pr = this.sessionGitCachePr(id);
      this.db.run(
        `UPDATE sessions SET status='archived', archivedAt=?, archiveReason=?, updatedAt=?,
           archivedPrNumber=?, archivedPrUrl=? WHERE id=? AND status!='archived'`,
        [now, reason, now, pr?.number ?? null, pr?.url ?? null, id],
      );
      if (s)
        this.upsertDeliveryFact({
          sessionId: s.id,
          repoPath: s.repoPath,
          desig: s.desig,
          issueNumber: s.issueNumber ?? null,
          createdAt: s.createdAt,
          mergedAt: now,
          now,
        });
      this.deleteSessionGitCache(id);
      this.setUsagePause(id, null);
    })();
  }

  listGithubReadCache(): GithubCacheRow[] {
    return this.db.query(`SELECT * FROM github_read_cache`).all() as GithubCacheRow[];
  }

  putGithubReadCache(row: GithubCacheRow): void {
    this.db.run(
      `INSERT INTO github_read_cache (slug, kind, entryKey, version, contentKey, fetchedAt, dataJson)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug, kind, entryKey) DO UPDATE SET version = excluded.version,
        contentKey = excluded.contentKey, fetchedAt = excluded.fetchedAt, dataJson = excluded.dataJson`,
      [row.slug, row.kind, row.entryKey, row.version, row.contentKey, row.fetchedAt, row.dataJson],
    );
  }

  deleteGithubReadCache(slug: string, kind: GithubCacheKind, entryKey?: string): void {
    if (entryKey === undefined)
      this.db.run(`DELETE FROM github_read_cache WHERE slug = ? AND kind = ?`, [slug, kind]);
    else
      this.db.run(`DELETE FROM github_read_cache WHERE slug = ? AND kind = ? AND entryKey = ?`, [
        slug,
        kind,
        entryKey,
      ]);
  }

  /** #4584: record the session's latest stop-gate pass (replaces any earlier one). No-op for an
   *  unknown session. */
  recordCheckPass(sessionId: string, pass: CheckPass): void {
    this.db.run(
      `INSERT INTO stop_gate_passes (sessionId, head, clean, command, passedAt)
       SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id = ?)
       ON CONFLICT(sessionId) DO UPDATE SET head=excluded.head, clean=excluded.clean,
         command=excluded.command, passedAt=excluded.passedAt`,
      [sessionId, pass.head, pass.clean ? 1 : 0, pass.command, Date.now(), sessionId],
    );
  }

  /** #4584: the session's latest stop-gate pass, or null when none is recorded. */
  getCheckPass(sessionId: string): CheckPass | null {
    const row = this.db
      .query(`SELECT head, clean, command FROM stop_gate_passes WHERE sessionId = ?`)
      .get(sessionId) as { head: string; clean: number; command: string } | null;
    return row ? { head: row.head, clean: row.clean === 1, command: row.command } : null;
  }

  putSessionGitCache(sessionId: string, state: GitState): boolean {
    return (
      this.db.run(
        `INSERT INTO session_git_cache (sessionId, gitJson, updatedAt)
       SELECT ?, ?, ? WHERE EXISTS (
         SELECT 1 FROM sessions WHERE id = ? AND status != 'archived'
       )
       ON CONFLICT(sessionId) DO UPDATE SET gitJson=excluded.gitJson, updatedAt=excluded.updatedAt`,
        [sessionId, JSON.stringify(state), Date.now(), sessionId],
      ).changes > 0
    );
  }

  /** Record the duration of every finished green job in `jobs` (a re-polled run is a no-op:
   *  one row per start time), keeping the newest {@link CI_JOB_DURATIONS_KEPT} per job. */
  recordCiJobDurations(repoPath: string, jobs: readonly WorkflowJob[] | undefined): void {
    for (const job of jobs ?? []) {
      if (job.state !== "success" || job.startedAt == null || job.completedAt == null) continue;
      const durationMs = job.completedAt - job.startedAt;
      if (!(durationMs >= 0)) continue;
      const inserted = this.db.run(
        `INSERT OR IGNORE INTO ci_job_durations (repoPath, name, startedAt, durationMs)
         VALUES (?, ?, ?, ?)`,
        [repoPath, job.name, job.startedAt, durationMs],
      ).changes;
      if (inserted === 0) continue;
      this.db.run(
        `DELETE FROM ci_job_durations WHERE repoPath = ? AND name = ? AND startedAt NOT IN (
           SELECT startedAt FROM ci_job_durations WHERE repoPath = ? AND name = ?
           ORDER BY startedAt DESC LIMIT ?)`,
        [repoPath, job.name, repoPath, job.name, CI_JOB_DURATIONS_KEPT],
      );
    }
  }

  /** Typical duration per job name for `repoPath`: the median of its newest
   *  {@link CI_JOB_DURATIONS_MEDIAN_OF} recorded green runs. Jobs never seen green are absent. */
  typicalCiJobDurations(repoPath: string): Map<string, number> {
    const rows = this.db
      .query<{ name: string; durationMs: number }, [string]>(
        `SELECT name, durationMs FROM ci_job_durations WHERE repoPath = ?
         ORDER BY name, startedAt DESC`,
      )
      .all(repoPath);
    const byName = new Map<string, number[]>();
    for (const { name, durationMs } of rows) {
      const list = byName.get(name) ?? [];
      if (list.length < CI_JOB_DURATIONS_MEDIAN_OF) list.push(durationMs);
      byName.set(name, list);
    }
    const typical = new Map<string, number>();
    for (const [name, list] of byName) {
      const sorted = list.toSorted((a, b) => a - b);
      const mid = sorted.length >> 1;
      typical.set(name, sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2);
    }
    return typical;
  }

  /** Number of recorded runs for one job (test seam for the retention bound). */
  ciJobDurationCount(repoPath: string, name: string): number {
    return (
      this.db
        .query<{ n: number }, [string, string]>(
          `SELECT COUNT(*) AS n FROM ci_job_durations WHERE repoPath = ? AND name = ?`,
        )
        .get(repoPath, name)?.n ?? 0
    );
  }

  /** One session's cached git state, or null when absent/unparseable. Unlike
   *  {@link listSessionGitCache} this is strictly READ-ONLY — it never prunes an invalid or
   *  archived row, because its caller is a plugin read (`ctx.sessions`) and a read must not
   *  mutate core state. Archived rows are excluded to match the list view's contract (the
   *  cache is written only for non-archived sessions; a row that raced archival reads null). */
  getSessionGitCache(sessionId: string): GitState | null {
    const row = this.db
      .query(
        `SELECT c.gitJson FROM session_git_cache c JOIN sessions s ON s.id = c.sessionId
         WHERE c.sessionId = ? AND s.status != 'archived'`,
      )
      .get(sessionId) as { gitJson: string } | null;
    return row ? parsePersistedGitState(row.gitJson) : null;
  }

  listSessionGitCache(): Record<string, GitState> {
    const rows = this.db
      .query(
        `SELECT c.sessionId, c.gitJson, s.status
         FROM session_git_cache c JOIN sessions s ON s.id = c.sessionId`,
      )
      .all() as { sessionId: string; gitJson: string; status: string }[];
    const result: Record<string, GitState> = {};
    const invalid: string[] = [];
    for (const row of rows) {
      const state = parsePersistedGitState(row.gitJson);
      if (row.status === "archived" || !state) invalid.push(row.sessionId);
      else result[row.sessionId] = state;
    }
    if (invalid.length > 0) {
      const remove = this.db.query(`DELETE FROM session_git_cache WHERE sessionId = ?`);
      this.db.transaction(() => {
        for (const sessionId of invalid) remove.run(sessionId);
      })();
    }
    return result;
  }

  /** The PR number and http(s) URL in a session's git cache, whatever its status; null without one. */
  private sessionGitCachePr(sessionId: string): { number: number; url: string | null } | null {
    const row = this.db
      .query(`SELECT gitJson FROM session_git_cache WHERE sessionId = ?`)
      .get(sessionId) as { gitJson: string } | null;
    const git = row ? parsePersistedGitState(row.gitJson) : null;
    if (git?.number == null) return null;
    return { number: git.number, url: isWebUrl(git.url) ? git.url : null };
  }

  /** The PR each archived session had when it was archived (#3892), by id; sessions without one
   *  are absent. */
  archivedPrs(ids: string[]): Map<string, { number: number; url: string | null }> {
    const out = new Map<string, { number: number; url: string | null }>();
    if (!ids.length) return out;
    const rows = this.db
      .query(
        `SELECT id, archivedPrNumber, archivedPrUrl FROM sessions
         WHERE id IN (SELECT value FROM json_each(?)) AND archivedPrNumber IS NOT NULL`,
      )
      .all(JSON.stringify(ids)) as {
      id: string;
      archivedPrNumber: number;
      archivedPrUrl: string | null;
    }[];
    for (const r of rows) out.set(r.id, { number: r.archivedPrNumber, url: r.archivedPrUrl });
    return out;
  }

  deleteSessionGitCache(sessionId: string): void {
    this.db.run(`DELETE FROM session_git_cache WHERE sessionId = ?`, [sessionId]);
  }

  /** Whether the session's PR is known to have merged: it was archived for that, or it has a
   *  post-merge record, which is only ever written on a merge (an operator's own archive of a
   *  merged session is recorded as `operator`). */
  sessionPrMerged(id: string): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM sessions WHERE id = ? AND (archiveReason = 'merged'
             OR EXISTS (SELECT 1 FROM post_merge_steps WHERE sessionId = sessions.id))`,
        )
        .get(id) != null
    );
  }

  unarchive(id: string) {
    const now = Date.now();
    // The drain reaps an auto session as soon as the poller reports its PR merged, so one brought
    // back after the merge leaves the drain: from here on it is the operator's.
    if (this.sessionPrMerged(id)) this.db.run(`UPDATE sessions SET auto=0 WHERE id=?`, [id]);
    // settledAt is cleared with the archive flags: a restored session is about to be re-spawned,
    // and carrying the clock from its previous life would let the auto-archive sweep (#1156)
    // re-archive it the moment it settles for a second, however long it then runs. The next
    // settle re-stamps it.
    this.db.run(
      `UPDATE sessions SET archivedAt=NULL, archiveReason=NULL, settledAt=NULL, updatedAt=? WHERE id=?`,
      [now, id],
    );
    // The archive-time usage snapshot is stale the moment the session is live again (a
    // replace can even swap its provider/lineage). Drop it so the archived-usage read can't
    // serve a pre-restore row — including a legacy blank-provenance one — as current; the
    // next archive re-snapshots the cumulative transcript.
    this.deleteSessionUsage(id);
  }

  // ── usage limit caps (CapStore) ──────────────────────────────────────────
  getCaps(): CapRow[] {
    return this.db
      .query(`SELECT window, cap, resetAt, pct, scrapedAt FROM usage_caps`)
      .all() as CapRow[];
  }

  putCap(row: CapRow): void {
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO usage_caps (window, cap, resetAt, pct, scrapedAt) VALUES (?,?,?,?,?)
         ON CONFLICT(window) DO UPDATE SET cap=excluded.cap, resetAt=excluded.resetAt,
           pct=excluded.pct, scrapedAt=excluded.scrapedAt`,
        [row.window as WindowKey, row.cap, row.resetAt, row.pct, row.scrapedAt],
      );
      this.db.run(
        `INSERT INTO usage_caps_history (window, cap, resetAt, pct, scrapedAt) VALUES (?,?,?,?,?)`,
        [row.window as WindowKey, row.cap, row.resetAt, row.pct, row.scrapedAt],
      );
    })();
  }

  deleteCap(window: WindowKey): void {
    this.db.run(`DELETE FROM usage_caps WHERE window = ?`, [window]);
  }

  getCreditSnapshot(): CreditSnapshot | null {
    return (
      (this.db
        .query(
          `SELECT spent, cap, currency, pct, resetAt, scrapedAt FROM usage_credit WHERE id = 1`,
        )
        .get() as CreditSnapshot | null) ?? null
    );
  }

  putCreditSnapshot(row: CreditSnapshot): void {
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO usage_credit (id, spent, cap, currency, pct, resetAt, scrapedAt) VALUES (1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET spent=excluded.spent, cap=excluded.cap, currency=excluded.currency,
           pct=excluded.pct, resetAt=excluded.resetAt, scrapedAt=excluded.scrapedAt`,
        [row.spent, row.cap, row.currency, row.pct, row.resetAt, row.scrapedAt],
      );
      this.db.run(
        `INSERT INTO usage_credit_history (spent, cap, currency, pct, resetAt, scrapedAt) VALUES (?,?,?,?,?,?)`,
        [row.spent, row.cap, row.currency, row.pct, row.resetAt, row.scrapedAt],
      );
    })();
  }

  getModelWeekSnapshots(): ModelWeekSnapshot[] {
    return this.db
      .query(`SELECT model, pct, resetAt, scrapedAt FROM usage_model_week`)
      .all() as ModelWeekSnapshot[];
  }

  putModelWeekSnapshot(row: ModelWeekSnapshot): void {
    this.db.run(
      `INSERT INTO usage_model_week (model, pct, resetAt, scrapedAt) VALUES (?, ?, ?, ?)
       ON CONFLICT(model) DO UPDATE SET pct=excluded.pct, resetAt=excluded.resetAt, scrapedAt=excluded.scrapedAt`,
      [row.model, row.pct, row.resetAt, row.scrapedAt],
    );
  }

  getCapsHistory(sinceTs: number): CapRow[] {
    return this.db
      .query(
        `SELECT window, cap, resetAt, pct, scrapedAt FROM usage_caps_history
         WHERE scrapedAt >= ? ORDER BY scrapedAt ASC`,
      )
      .all(sinceTs) as CapRow[];
  }

  getCreditHistory(sinceTs: number): CreditSnapshot[] {
    return this.db
      .query(
        `SELECT spent, cap, currency, pct, resetAt, scrapedAt FROM usage_credit_history
         WHERE scrapedAt >= ? ORDER BY scrapedAt ASC`,
      )
      .all(sinceTs) as CreditSnapshot[];
  }

  /** Delete history rows older than `beforeTs` from both tables; returns total rows removed. */
  pruneUsageHistory(beforeTs: number): number {
    const caps = (
      this.db
        .query(`SELECT COUNT(*) AS c FROM usage_caps_history WHERE scrapedAt < ?`)
        .get(beforeTs) as { c: number }
    ).c;
    const credits = (
      this.db
        .query(`SELECT COUNT(*) AS c FROM usage_credit_history WHERE scrapedAt < ?`)
        .get(beforeTs) as { c: number }
    ).c;
    this.db.run(`DELETE FROM usage_caps_history WHERE scrapedAt < ?`, [beforeTs]);
    this.db.run(`DELETE FROM usage_credit_history WHERE scrapedAt < ?`, [beforeTs]);
    return caps + credits;
  }

  // ── critic reviews ─────────────────────────────────────────────────────────
  private hydrateReview(r: ReviewVerdictRow): ReviewVerdict {
    const findings = parseFindings(r.findings);
    return {
      ...r,
      patchId: r.patchId ?? "",
      // Explicit: the `...r` spread would otherwise pass the raw column through un-validated.
      summaryCode: coerceReviewSummaryCode(r.summaryCode),
      findings,
      // #2165: the structured record. Legacy rows (column '[]', findings non-empty) synthesize
      // important/bug entries — see parseFindingsMeta; that is the migration for existing rows.
      findingsMeta: parseFindingsMeta(r.findingsMeta, findings),
      addressRound: r.addressRound ?? 0,
      addressCap: r.addressCap ?? 3,
      streakReviews: r.streakReviews ?? 0,
      reviewedPatchIds: parseFindings(r.reviewedPatchIds), // same string[] JSON shape as seenNoteIds
      errorRound: r.errorRound ?? 0,
      finalRoundPending: !!r.finalRoundPending,
      finalRoundTimeoutMs: r.finalRoundTimeoutMs ?? 900_000,
      seenNoteIds: parseFindings(r.seenNoteIds), // same string[] JSON shape as findings
      url: r.url ?? undefined,
      // Optional flag: present only on a pre-spawn abort row; a normal verdict omits it entirely.
      spawnAborted: r.spawnAborted ? true : undefined,
      // Optional flag: true only when the operator dismissed/took over this stalled rework.
      dismissed: r.dismissed ? true : undefined,
      // Explicit like summaryCode: the raw column is validated, never spread through un-checked.
      // Absent (undefined) rather than null when nothing was measured, mirroring spawnAborted /
      // dismissed above — so a verdict that carries no measurement also carries no key.
      planDrift: coercePlanDrift(r.planDrift) ?? undefined,
      planDriftNote: r.planDriftNote ?? undefined,
      // Absent rather than null when no automatic retry is scheduled, like spawnAborted/dismissed.
      autoRetryAt: r.autoRetryAt ?? undefined,
    } as ReviewVerdict;
  }

  getReview(sessionId: string): ReviewVerdict | null {
    const r = this.db
      .query(
        `SELECT sessionId, headSha, patchId, decision, summary, summaryCode, body, findings, findingsMeta, addressRound,
                addressCap, streakReviews, reviewedPatchIds, errorRound, finalRoundPending, finalRoundTimeoutMs, seenNoteIds, url, spawnAborted, dismissed, planDrift, planDriftNote, autoRetryAt, updatedAt
              FROM reviews WHERE sessionId = ?`,
      )
      .get(sessionId) as ReviewVerdictRow | null;
    return r ? this.hydrateReview(r) : null;
  }

  putReview(v: ReviewVerdict): void {
    // Destructured with defaults rather than two more `??` in the parameter list below: both are
    // optional on the verdict and NULL in the column, and the list is already at its budget.
    const { planDrift = null, planDriftNote = null, autoRetryAt = null } = v;
    this.db.run(
      `INSERT INTO reviews (sessionId, headSha, patchId, decision, summary, summaryCode, body, findings, findingsMeta, addressRound,
         addressCap, streakReviews, reviewedPatchIds, errorRound, finalRoundPending, finalRoundTimeoutMs, seenNoteIds, url, spawnAborted, dismissed, planDrift, planDriftNote, autoRetryAt, updatedAt)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(sessionId) DO UPDATE SET headSha=excluded.headSha, patchId=excluded.patchId,
         decision=excluded.decision,
         summary=excluded.summary, summaryCode=excluded.summaryCode,
         body=excluded.body, findings=excluded.findings, findingsMeta=excluded.findingsMeta,
         addressRound=excluded.addressRound, addressCap=excluded.addressCap,
         streakReviews=excluded.streakReviews, reviewedPatchIds=excluded.reviewedPatchIds,
         errorRound=excluded.errorRound, finalRoundPending=excluded.finalRoundPending,
         finalRoundTimeoutMs=excluded.finalRoundTimeoutMs, seenNoteIds=excluded.seenNoteIds,
         url=excluded.url, spawnAborted=excluded.spawnAborted, dismissed=excluded.dismissed,
         planDrift=excluded.planDrift, planDriftNote=excluded.planDriftNote,
         autoRetryAt=excluded.autoRetryAt, updatedAt=excluded.updatedAt`,
      [
        v.sessionId,
        v.headSha,
        v.patchId ?? "",
        v.decision,
        v.summary,
        v.summaryCode ?? null,
        v.body,
        JSON.stringify(v.findings ?? []),
        JSON.stringify(v.findingsMeta ?? []),
        v.addressRound ?? 0,
        v.addressCap ?? 3,
        v.streakReviews ?? 0,
        JSON.stringify(v.reviewedPatchIds ?? []),
        v.errorRound ?? 0,
        v.finalRoundPending ? 1 : 0,
        v.finalRoundTimeoutMs ?? 900_000,
        JSON.stringify(v.seenNoteIds ?? []),
        v.url ?? null,
        v.spawnAborted ? 1 : 0,
        v.dismissed ? 1 : 0,
        planDrift,
        planDriftNote,
        autoRetryAt,
        v.updatedAt,
      ],
    );
  }

  dropReview(sessionId: string): void {
    this.db.run(`DELETE FROM reviews WHERE sessionId = ?`, [sessionId]);
  }

  // ── review feedback (#4126) ──────────────────────────────────────────────
  /** Stores `item` unless its id is already known for the session (an edit never overwrites).
   *  Returns whether a row was inserted. */
  insertReviewFeedbackIfAbsent(
    sessionId: string,
    item: PrFeedbackItem,
    status: "pending" | "primed",
  ): boolean {
    const res = this.db.run(
      `INSERT OR IGNORE INTO review_feedback
         (sessionId, itemId, kind, author, isBot, reviewState, path, line, parentReviewId, body,
          createdAt, status, threadId)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        sessionId,
        item.id,
        item.kind,
        item.author,
        item.isBot ? 1 : 0,
        item.reviewState ?? null,
        item.path ?? null,
        item.line ?? null,
        item.parentReviewId ?? null,
        item.body,
        item.createdAt,
        status,
        item.threadId ?? null,
      ],
    );
    return res.changes > 0;
  }

  knownReviewFeedbackIds(sessionId: string): Set<string> {
    const rows = this.db
      .query(`SELECT itemId FROM review_feedback WHERE sessionId = ?`)
      .all(sessionId) as { itemId: string }[];
    return new Set(rows.map((r) => r.itemId));
  }

  /** Pending items for one session, oldest first. */
  listPendingReviewFeedback(sessionId: string): ReviewFeedbackRow[] {
    const rows = this.db
      .query(
        `SELECT ${REVIEW_FEEDBACK_COLS} FROM review_feedback
         WHERE sessionId = ? AND status = 'pending' ORDER BY createdAt, itemId`,
      )
      .all(sessionId) as ReviewFeedbackDbRow[];
    return rows.map(reviewFeedbackFromRow);
  }

  /** Pending items of every non-archived session that has any, oldest first per session. An
   *  archived session keeps its rows (restore must not resend handled items) but shows none. */
  listPendingReviewFeedbackAll(): Map<string, ReviewFeedbackRow[]> {
    const rows = this.db
      .query(
        `SELECT sessionId, ${REVIEW_FEEDBACK_COLS} FROM review_feedback
         WHERE status = 'pending'
           AND sessionId NOT IN (SELECT id FROM sessions WHERE status = 'archived')
         ORDER BY sessionId, createdAt, itemId`,
      )
      .all() as (ReviewFeedbackDbRow & { sessionId: string })[];
    const out = new Map<string, ReviewFeedbackRow[]>();
    for (const r of rows) {
      const list = out.get(r.sessionId) ?? [];
      list.push(reviewFeedbackFromRow(r));
      out.set(r.sessionId, list);
    }
    return out;
  }

  /** Marks the given PENDING items sent at `headSha` (the PR head they were steered at); other
   *  statuses are left alone. */
  markReviewFeedbackSent(
    sessionId: string,
    itemIds: string[],
    sentBy: "auto" | "operator",
    at: number,
    headSha?: string,
  ): void {
    this.updatePendingReviewFeedback(sessionId, itemIds, "sent", sentBy, at, headSha ?? null);
  }

  /** The given items of one session, any status, with their resolve bookkeeping (#4139).
   *  Unknown ids are absent. */
  getReviewFeedbackItems(sessionId: string, itemIds: string[]): ReviewFeedbackState[] {
    if (itemIds.length === 0) return [];
    const rows = this.db
      .query(
        `SELECT ${REVIEW_FEEDBACK_COLS}, sentHeadSha, resolvedAt FROM review_feedback
         WHERE sessionId = ? AND itemId IN (${itemIds.map(() => "?").join(",")})
         ORDER BY createdAt, itemId`,
      )
      .all(sessionId, ...itemIds) as (ReviewFeedbackDbRow & {
      sentHeadSha: string | null;
      resolvedAt: number | null;
    })[];
    return rows.map((r) => ({
      ...reviewFeedbackFromRow(r),
      sentHeadSha: r.sentHeadSha,
      resolvedAt: r.resolvedAt,
    }));
  }

  /** Stamps the given SENT, not yet resolved items resolved at `at` (#4139). */
  markReviewFeedbackResolved(sessionId: string, itemIds: string[], at: number): void {
    if (itemIds.length === 0) return;
    const q = this.db.query(
      `UPDATE review_feedback SET resolvedAt = ?
       WHERE sessionId = ? AND itemId = ? AND status = 'sent' AND resolvedAt IS NULL`,
    );
    this.db.transaction(() => {
      for (const itemId of itemIds) q.run(at, sessionId, itemId);
    })();
  }

  /** Marks the given PENDING items dismissed; other statuses are left alone. */
  markReviewFeedbackDismissed(sessionId: string, itemIds: string[]): void {
    this.updatePendingReviewFeedback(sessionId, itemIds, "dismissed", null, null, null);
  }

  private updatePendingReviewFeedback(
    sessionId: string,
    itemIds: string[],
    status: "sent" | "dismissed",
    sentBy: "auto" | "operator" | null,
    at: number | null,
    headSha: string | null,
  ): void {
    if (itemIds.length === 0) return;
    const q = this.db.query(
      `UPDATE review_feedback SET status = ?, sentBy = ?, sentAt = ?, sentHeadSha = ?
       WHERE sessionId = ? AND itemId = ? AND status = 'pending'`,
    );
    this.db.transaction(() => {
      for (const itemId of itemIds) q.run(status, sentBy, at, headSha, sessionId, itemId);
    })();
  }

  /** Distinct `sentAt` stamps of automatic sends at or after `sinceTs`: one per steer. */
  reviewFeedbackAutoSentSince(sessionId: string, sinceTs: number): number[] {
    const rows = this.db
      .query(
        `SELECT DISTINCT sentAt FROM review_feedback
         WHERE sessionId = ? AND sentBy = 'auto' AND sentAt >= ? ORDER BY sentAt`,
      )
      .all(sessionId, sinceTs) as { sentAt: number }[];
    return rows.map((r) => r.sentAt);
  }

  /** When the feature first ran on this DB (epoch ms), stamped at table creation. */
  reviewFeedbackActivatedAt(): number {
    const raw = Number(this.getSetting(REVIEW_FEEDBACK_ACTIVATED_KEY));
    if (Number.isFinite(raw) && raw > 0) return raw;
    const now = Date.now();
    this.setSetting(REVIEW_FEEDBACK_ACTIVATED_KEY, String(now));
    return now;
  }

  // ── issue workflow log (one stamp per posted issue comment) ───────────────
  hasIssueLog(sessionId: string, key: string): boolean {
    return (
      this.db
        .query(`SELECT 1 FROM issue_log WHERE sessionId = ? AND key = ?`)
        .get(sessionId, key) != null
    );
  }

  markIssueLog(sessionId: string, key: string): void {
    this.db.run(`INSERT OR IGNORE INTO issue_log (sessionId, key, createdAt) VALUES (?, ?, ?)`, [
      sessionId,
      key,
      Date.now(),
    ]);
  }

  /** Re-point an existing verdict at a new head without re-reviewing. Used when a head
   *  change (rebase/force-push) leaves the reviewed diff content-identical (same patchId):
   *  the prior decision/findings/rounds still apply, so only headSha + updatedAt move. */
  bumpReviewHead(sessionId: string, headSha: string, updatedAt: number): void {
    this.db.run(`UPDATE reviews SET headSha = ?, updatedAt = ? WHERE sessionId = ?`, [
      headSha,
      updatedAt,
      sessionId,
    ]);
  }

  snapshotReviews(): Record<string, ReviewVerdict> {
    const rows = this.db
      .query(
        `SELECT sessionId, headSha, patchId, decision, summary, summaryCode, body, findings, findingsMeta, addressRound,
                addressCap, streakReviews, reviewedPatchIds, errorRound, finalRoundPending, finalRoundTimeoutMs, seenNoteIds, url, spawnAborted, dismissed, planDrift, planDriftNote, autoRetryAt, updatedAt FROM reviews`,
      )
      .all() as ReviewVerdictRow[];
    const out: Record<string, ReviewVerdict> = {};
    for (const r of rows) out[r.sessionId] = this.hydrateReview(r);
    return out;
  }

  // ── pre-execution plan gates ─────────────────────────────────────────────────
  private hydratePlanGate(r: PlanGateRow): PlanGate {
    // Persisted blocks were already validated + server-grounded at gate finalization. Parse as
    // trusted data — do NOT re-run parseVisualBlocks, the LLM-input trust boundary, which would
    // strip the server-forced `inferred` flag off data-model/api-endpoint/mermaid blocks.
    // parseVisualBlocks runs only on fresh spawn output, never on DB reads.
    let blocks: VisualBlock[] = [];
    try {
      const parsed = JSON.parse(r.blocks);
      if (Array.isArray(parsed)) blocks = parsed as VisualBlock[];
    } catch {
      blocks = [];
    }
    const answeredQuestionKeys = parseStringListJson(r.answeredQuestionKeys).filter(
      (key) => typeof key === "string",
    );
    const reviewIdentity: PlanGate["reviewIdentity"] = r.reviewIdentity
      ? JSON.parse(r.reviewIdentity)
      : undefined;
    const gate: PlanGate = {
      ...(reviewIdentity && { reviewIdentity }),
      sessionId: r.sessionId,
      planHash: r.planHash ?? "",
      decision: r.decision,
      summary: r.summary ?? "",
      summaryCode: coerceSummaryCode(r.summaryCode),
      body: r.body ?? "",
      findings: parseFindings(r.findings),
      round: r.round ?? 0,
      cap: r.cap ?? 3,
      approved: !!r.approved,
      plan: r.plan ?? "",
      reviewerProvider:
        r.reviewerProvider === "claude" || r.reviewerProvider === "codex"
          ? r.reviewerProvider
          : null,
      reviewerModel: r.reviewerModel ?? null,
      reviewerEffort: r.reviewerEffort ?? null,
      updatedAt: r.updatedAt,
      blocks,
      answeredQuestionKeys,
      finalRoundPending: !!r.finalRoundPending,
      dismissed: !!r.dismissed,
      livePlanHash: r.livePlanHash,
      approvedAt: r.approvedAt,
      effortSwitchError: coerceEffortSwitchError(r.effortSwitchError),
      operatorRelease: hydrateOperatorRelease(r),
    } as PlanGate;
    this.planDecisions.view(gate);
    return gate;
  }

  getPlanGate(sessionId: string): PlanGate | null {
    const r = this.db
      .query(
        `SELECT sessionId, planHash, decision, summary, summaryCode, body, findings, round, cap, approved, plan, updatedAt, blocks, answeredQuestionKeys, reviewerProvider, reviewerModel, reviewerEffort, finalRoundPending, dismissed, livePlanHash, approvedAt, effortSwitchError, operatorReleaseRevision, operatorReleaseFrom, operatorReleaseAt, reviewIdentity
              FROM plan_gates WHERE sessionId = ?`,
      )
      .get(sessionId) as PlanGateRow | null;
    return r ? this.hydratePlanGate(r) : null;
  }

  /** Approved verdict metadata for attention reads and the Go delivery guard. */
  getPlanGateApproval(sessionId: string) {
    const row = this.db
      .query<
        Pick<
          PlanGateRow,
          "planHash" | "livePlanHash" | "round" | "dismissed" | "approvedAt" | "updatedAt"
        > & { approvalRunId: string | null },
        [string]
      >(
        `SELECT planHash, livePlanHash, round, dismissed, approvedAt, updatedAt, approvalRunId
         FROM plan_gates WHERE sessionId = ? AND approved = 1`,
      )
      .get(sessionId);
    if (!row) return null;
    return {
      occurrence: row.approvalRunId
        ? `review:${row.approvalRunId}`
        : `legacy:${row.approvedAt ?? row.updatedAt}`,
      legacy: row.approvalRunId === null,
      planHash: row.planHash ?? "",
      livePlanHash: row.livePlanHash,
      round: row.round ?? 0,
      dismissed: Boolean(row.dismissed),
    };
  }

  /** Bind pre-upgrade gates once, before a later planning window opens. */
  private migratePlanFormIds(): void {
    for (const { sessionId } of this.db
      .query<{ sessionId: string }, []>(
        "SELECT sessionId FROM plan_gates WHERE reviewIdentity IS NULL AND blocks LIKE '%question-form%'",
      )
      .all()) {
      const gate = this.getPlanGate(sessionId);
      if (gate?.blocks?.some((b) => b.type === "question-form")) this.putPlanGate(gate);
    }
  }

  private bindUnversionedPlanForm(gate: PlanGate): PlanGate {
    if (gate.reviewIdentity || !gate.blocks?.some((b) => b.type === "question-form")) return gate;
    const windowId = this.getPlanWindow(gate.sessionId)?.id ?? null;
    return {
      ...gate,
      ...bindPlanForms(
        gate.sessionId,
        windowId,
        gate.planHash,
        gate.blocks,
        gate.answeredQuestionKeys,
      ),
      reviewIdentity: { windowId, runId: null },
    };
  }

  putPlanGate(gate: PlanGate, approvalRunId?: string): void {
    const g = this.bindUnversionedPlanForm(gate);
    this.db.run(
      `INSERT INTO plan_gates (sessionId, planHash, decision, summary, summaryCode, body, findings, round, cap, approved, plan, updatedAt, blocks, answeredQuestionKeys, reviewerProvider, reviewerModel, reviewerEffort, finalRoundPending, dismissed, livePlanHash, approvedAt, effortSwitchError, operatorReleaseRevision, operatorReleaseFrom, operatorReleaseAt, reviewIdentity, approvalRunId)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CASE WHEN ? THEN ? END)
       ON CONFLICT(sessionId) DO UPDATE SET planHash=excluded.planHash, decision=excluded.decision,
         summary=excluded.summary, summaryCode=excluded.summaryCode, body=excluded.body, findings=excluded.findings,
         round=excluded.round, cap=excluded.cap, approved=excluded.approved,
         plan=excluded.plan, updatedAt=excluded.updatedAt, blocks=excluded.blocks,
         answeredQuestionKeys=excluded.answeredQuestionKeys,
         reviewerProvider=excluded.reviewerProvider, reviewerModel=excluded.reviewerModel,
         reviewerEffort=excluded.reviewerEffort,
         finalRoundPending=excluded.finalRoundPending, dismissed=excluded.dismissed,
         livePlanHash=excluded.livePlanHash, approvedAt=excluded.approvedAt,
         effortSwitchError=excluded.effortSwitchError,
         operatorReleaseRevision=excluded.operatorReleaseRevision,
         operatorReleaseFrom=excluded.operatorReleaseFrom,
         operatorReleaseAt=excluded.operatorReleaseAt,
         reviewIdentity=excluded.reviewIdentity,
         approvalRunId=CASE WHEN excluded.approved = 1
           THEN COALESCE(excluded.approvalRunId, plan_gates.approvalRunId) ELSE NULL END`,
      [
        g.sessionId,
        g.planHash ?? "",
        g.decision,
        g.summary,
        g.summaryCode ?? null,
        g.body,
        JSON.stringify(g.findings ?? []),
        g.round ?? 0,
        g.cap ?? 3,
        g.approved ? 1 : 0,
        g.plan ?? "",
        g.updatedAt,
        JSON.stringify(g.blocks ?? []),
        JSON.stringify(g.answeredQuestionKeys ?? []),
        g.reviewerProvider ?? null,
        g.reviewerModel ?? null,
        g.reviewerEffort ?? null,
        g.finalRoundPending ? 1 : 0,
        g.dismissed ? 1 : 0,
        orNull(g.livePlanHash),
        orNull(g.approvedAt),
        orNull(g.effortSwitchError),
        ...operatorReleaseColumns(g.operatorRelease),
        orNull(JSON.stringify(g.reviewIdentity)),
        Number(g.approved),
        orNull(approvalRunId),
      ],
    );
  }

  /** Record (or clear, with null) why the last mid-session effort switch did not happen (#3434).
   *  A direct UPDATE so it never races a verdict write's other columns; no row → no-op. */
  setPlanGateEffortSwitchError(sessionId: string, code: EffortSwitchError | null): void {
    this.db.run(`UPDATE plan_gates SET effortSwitchError = ? WHERE sessionId = ?`, [
      code,
      sessionId,
    ]);
  }

  dropPlanGate(sessionId: string): void {
    this.db.run(`DELETE FROM plan_gates WHERE sessionId = ?`, [sessionId]);
  }

  // ── #3514 plan revisions ────────────────────────────────────────────────

  /** A session's plan revisions, oldest first. */
  listPlanRevisions(sessionId: string): PlanRevision[] {
    return (
      this.db
        .query(
          `SELECT sessionId, revision, author, planHash, plan, edits, createdAt FROM plan_revisions
           WHERE sessionId = ? ORDER BY revision ASC`,
        )
        .all(sessionId) as PlanRevisionRow[]
    ).map(hydratePlanRevision);
  }

  latestPlanRevision(sessionId: string): PlanRevision | null {
    const r = this.db
      .query(
        `SELECT sessionId, revision, author, planHash, plan, edits, createdAt FROM plan_revisions
         WHERE sessionId = ? ORDER BY revision DESC LIMIT 1`,
      )
      .get(sessionId) as PlanRevisionRow | null;
    return r ? hydratePlanRevision(r) : null;
  }

  /** Record the agent's plan text as the next revision, unless the latest revision already holds
   *  this exact text. Returns the revision number that holds it. */
  recordAgentPlanRevision(sessionId: string, planHash: string, plan: string): number {
    return this.db.transaction(() => {
      const latest = this.latestPlanRevision(sessionId);
      if (latest?.planHash === planHash) return latest.revision;
      return this.insertPlanRevision(sessionId, "agent", planHash, plan, [], latest);
    })();
  }

  /** Record an operator edit (#3514): the text it was made on is recorded first when no revision
   *  holds it yet, then the edited text as the operator's revision. Returns both numbers — the
   *  steer says "revision `from` → `to`". */
  recordOperatorPlanRevision(
    sessionId: string,
    base: { planHash: string; plan: string },
    next: { planHash: string; plan: string },
    edits: PlanEdit[],
  ): { from: number; to: number } {
    return this.db.transaction(() => {
      const from = this.recordAgentPlanRevision(sessionId, base.planHash, base.plan);
      const latest = this.latestPlanRevision(sessionId);
      const to = this.insertPlanRevision(
        sessionId,
        "operator",
        next.planHash,
        next.plan,
        edits,
        latest,
      );
      return { from, to };
    })();
  }

  dropPlanRevisions(sessionId: string): void {
    this.db.transaction(() => {
      this.db.run(`DELETE FROM plan_revisions WHERE sessionId = ?`, [sessionId]);
      this.db.run(`DELETE FROM plan_windows WHERE sessionId = ?`, [sessionId]);
    })();
  }

  private insertPlanRevision(
    sessionId: string,
    author: PlanRevision["author"],
    planHash: string,
    plan: string,
    edits: PlanEdit[],
    latest: PlanRevision | null,
  ): number {
    const revision = (latest?.revision ?? 0) + 1;
    this.db.run(
      `INSERT INTO plan_revisions (sessionId, revision, author, planHash, plan, edits, createdAt)
       VALUES (?,?,?,?,?,?,?)`,
      [
        sessionId,
        revision,
        author,
        planHash,
        redactKnownSecretValues(plan),
        JSON.stringify(redactStringsDeep(edits)),
        Date.now(),
      ],
    );
    return revision;
  }

  // ── #1944 spawn notices (display-only sidecar; NEVER a gating row) ─────────

  /** Upsert a notice. Returns true when the row actually CHANGED — callers gate their `onChange`
   *  broadcast on that, so a deterministic failure repeating every poll does not spam the socket.
   *  `steers` is preserved across upserts (it is bumped only by {@link bumpSpawnNoticeSteers}) so
   *  the refusal-steer bound survives a re-reported failure. */
  putSpawnNotice(n: Omit<SpawnNotice, "steers">): boolean {
    const prev = this.getSpawnNotice(n.sessionId, n.kind);
    if (
      prev &&
      prev.severity === n.severity &&
      (prev.reason ?? null) === (n.reason ?? null) &&
      prev.detail === n.detail &&
      (prev.inputKey ?? null) === (n.inputKey ?? null)
    ) {
      return false;
    }
    this.db.run(
      `INSERT INTO spawn_notices (sessionId, kind, severity, reason, detail, steers, inputKey, updatedAt)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT DO UPDATE SET
         severity = excluded.severity, reason = excluded.reason,
         detail = excluded.detail, inputKey = excluded.inputKey,
         updatedAt = excluded.updatedAt`,
      [
        n.sessionId,
        n.kind,
        n.severity,
        n.reason ?? null,
        n.detail,
        prev?.steers ?? 0,
        n.inputKey ?? null,
        n.updatedAt,
      ],
    );
    return true;
  }

  getSpawnNotice(sessionId: string, kind: SpawnNoticeKind): SpawnNotice | null {
    const r = this.db
      .query(
        `SELECT sessionId, kind, severity, reason, detail, steers, inputKey, updatedAt
         FROM spawn_notices WHERE sessionId = ? AND kind = ?`,
      )
      .get(sessionId, kind) as SpawnNotice | null;
    return r;
  }

  /** Increment the refusal-steer counter and return the NEW total, so the caller can compare it
   *  against the bound without a second read. */
  bumpSpawnNoticeSteers(sessionId: string, kind: SpawnNoticeKind): number {
    this.db.run(`UPDATE spawn_notices SET steers = steers + 1 WHERE sessionId = ? AND kind = ?`, [
      sessionId,
      kind,
    ]);
    return this.getSpawnNotice(sessionId, kind)?.steers ?? 0;
  }

  /** Clear one notice. Returns true when a row was actually removed (drives `onChange`). */
  clearSpawnNotice(sessionId: string, kind: SpawnNoticeKind): boolean {
    const had = this.getSpawnNotice(sessionId, kind) != null;
    if (had) {
      this.db.run(`DELETE FROM spawn_notices WHERE sessionId = ? AND kind = ?`, [sessionId, kind]);
    }
    return had;
  }

  /** Every notice for one session — the bootstrap snapshot + `onChange` payload source. */
  listSpawnNotices(sessionId: string): SpawnNotice[] {
    return this.db
      .query(
        `SELECT sessionId, kind, severity, reason, detail, steers, inputKey, updatedAt
         FROM spawn_notices WHERE sessionId = ? ORDER BY kind`,
      )
      .all(sessionId) as SpawnNotice[];
  }

  /** All notices, keyed by session — mirrors snapshotPlanGates for the bootstrap payload. */
  snapshotSpawnNotices(): Record<string, SpawnNotice[]> {
    const rows = this.db
      .query(
        `SELECT sessionId, kind, severity, reason, detail, steers, inputKey, updatedAt
         FROM spawn_notices ORDER BY sessionId, kind`,
      )
      .all() as SpawnNotice[];
    const out: Record<string, SpawnNotice[]> = {};
    for (const r of rows) (out[r.sessionId] ??= []).push(r);
    return out;
  }

  dropSpawnNotices(sessionId: string): void {
    this.db.run(`DELETE FROM spawn_notices WHERE sessionId = ?`, [sessionId]);
  }

  // ── operator task amendments (issue #2225) ─────────────────────────────────
  //
  // The ONLY writers of `task_amendments`. There is deliberately no setter for `text`: the table is
  // append-only with a soft retraction, because an authorization record that can be edited after
  // the fact is exactly the property that would make this channel a scope-laundering vector.
  //
  // Every read orders by `createdAt ASC, rowid ASC`. The rowid tiebreak is load-bearing, not
  // decoration: two amendments recorded in the SAME millisecond are ordinary (a fast operator, or
  // copyTaskAmendments writing a whole set), and ordering them by the random uuid `id` would show
  // them to the critic in an arbitrary order — with "newest last" and later amendments superseding
  // earlier ones, that inverts what the operator authorized. SQLite's implicit rowid is insertion
  // order, which is exactly the intended tiebreak.

  /** Record one operator amendment. `text` is stored verbatim (already trimmed + length-checked at
   *  the HTTP boundary — see AMENDMENT_MAX_CHARS). */
  addTaskAmendment(sessionId: string, text: string, now: number = Date.now()): TaskAmendment {
    const row: TaskAmendment = {
      id: randomUUID(),
      sessionId,
      text,
      createdAt: now,
      retractedAt: null,
    };
    this.db.run(
      `INSERT INTO task_amendments (id, sessionId, text, createdAt, retractedAt) VALUES (?,?,?,?,?)`,
      [row.id, row.sessionId, row.text, row.createdAt, null],
    );
    return row;
  }

  /** Every amendment on a session, retracted ones included, oldest first. The UI's record view —
   *  prompt builders want {@link listActiveTaskAmendments}. */
  listTaskAmendments(sessionId: string): TaskAmendment[] {
    return (
      this.db
        .query(
          `SELECT id, sessionId, text, createdAt, retractedAt FROM task_amendments
           WHERE sessionId = ? ORDER BY createdAt ASC, rowid ASC`,
        )
        .all(sessionId) as TaskAmendmentRow[]
    ).map(hydrateTaskAmendment);
  }

  /** The amendments that still STAND, oldest first — what every prompt builder reads. Retracted
   *  rows are excluded here, at the source, so no consumer can forget to filter them. */
  listActiveTaskAmendments(sessionId: string): TaskAmendment[] {
    return (
      this.db
        .query(
          `SELECT id, sessionId, text, createdAt, retractedAt FROM task_amendments
           WHERE sessionId = ? AND retractedAt IS NULL ORDER BY createdAt ASC, rowid ASC`,
        )
        .all(sessionId) as TaskAmendmentRow[]
    ).map(hydrateTaskAmendment);
  }

  /** Soft-retract one amendment. Scoped to `sessionId` as well as `id` so a caller cannot retract
   *  another session's amendment by guessing an id, and idempotent: re-retracting keeps the FIRST
   *  retraction's timestamp rather than moving it. Returns the row, or null when it does not exist
   *  on that session. */
  retractTaskAmendment(
    sessionId: string,
    id: string,
    now: number = Date.now(),
  ): TaskAmendment | null {
    this.db.run(
      `UPDATE task_amendments SET retractedAt = ? WHERE id = ? AND sessionId = ? AND retractedAt IS NULL`,
      [now, id, sessionId],
    );
    const r = this.db
      .query(
        `SELECT id, sessionId, text, createdAt, retractedAt FROM task_amendments
         WHERE id = ? AND sessionId = ?`,
      )
      .get(id, sessionId) as TaskAmendmentRow | null;
    return r ? hydrateTaskAmendment(r) : null;
  }

  /** Bootstrap snapshot for the UI: every non-archived session's amendments, keyed by session id.
   *  Sessions with none are absent (the client treats a missing key as an empty list). */
  snapshotTaskAmendments(): Record<string, TaskAmendment[]> {
    const rows = this.db
      .query(
        `SELECT a.id, a.sessionId, a.text, a.createdAt, a.retractedAt FROM task_amendments a
         JOIN sessions s ON s.id = a.sessionId
         WHERE s.archivedAt IS NULL ORDER BY a.createdAt ASC, a.rowid ASC`,
      )
      .all() as TaskAmendmentRow[];
    const out: Record<string, TaskAmendment[]> = {};
    for (const r of rows) (out[r.sessionId] ??= []).push(hydrateTaskAmendment(r));
    return out;
  }

  /** Copy an already-resolved set of amendments onto `toSessionId` as fresh rows (#2225). Used by
   *  relaunch, where the replacement continues the SAME task and the operator's amendments still
   *  apply.
   *
   *  Takes the ROWS, not a source session id, on purpose: the caller resolves the set ONCE and
   *  hands the identical set to the new agent's spawn prompt and to these rows, so the agent and
   *  its critic can never be judging against different amendment sets. Fresh ids, but the ORIGINAL
   *  `createdAt` is kept — it records when the operator actually said it, which is what the prompt
   *  block and the UI display, and keeping it preserves the source ordering for free. */
  copyTaskAmendments(toSessionId: string, amendments: readonly TaskAmendment[]): number {
    if (amendments.length === 0) return 0;
    this.db.transaction(() => {
      for (const a of amendments) this.addTaskAmendment(toSessionId, a.text, a.createdAt);
    })();
    return amendments.length;
  }

  // ── lasting steer constraints (issue #4590) ────────────────────────────────

  /** A session's lasting constraints, oldest first (rowid breaks same-millisecond ties). */
  listLastingConstraints(sessionId: string): LastingConstraint[] {
    return this.db
      .query(
        `SELECT id, sessionId, text, createdAt FROM lasting_constraints
         WHERE sessionId = ? ORDER BY createdAt ASC, rowid ASC`,
      )
      .all(sessionId) as LastingConstraint[];
  }

  /** Store one lasting constraint, or null when the session already holds
   *  {@link LASTING_MAX_ITEMS} (count and insert in one transaction, so the cap holds). */
  addLastingConstraint(
    sessionId: string,
    text: string,
    now: number = Date.now(),
  ): LastingConstraint | null {
    return this.db.transaction((): LastingConstraint | null => {
      const { n } = this.db
        .query(`SELECT COUNT(*) AS n FROM lasting_constraints WHERE sessionId = ?`)
        .get(sessionId) as { n: number };
      if (n >= LASTING_MAX_ITEMS) return null;
      const row: LastingConstraint = { id: randomUUID(), sessionId, text, createdAt: now };
      this.db.run(
        `INSERT INTO lasting_constraints (id, sessionId, text, createdAt) VALUES (?,?,?,?)`,
        [row.id, row.sessionId, row.text, row.createdAt],
      );
      return row;
    })();
  }

  /** Remove one lasting constraint; scoped to its session. False when it is not there. */
  removeLastingConstraint(sessionId: string, id: string): boolean {
    return (
      this.db.run(`DELETE FROM lasting_constraints WHERE id = ? AND sessionId = ?`, [id, sessionId])
        .changes > 0
    );
  }

  // ── spawn-prompt budget (issue #1999) ──────────────────────────────────────

  /** Record what one spawn's assembled system prompt cost, block by block. Upsert by sessionId:
   *  a relaunch REPLACES the previous measurement rather than accumulating rows, so the record
   *  always describes the payload the live agent actually carries. */
  putSessionPromptBudget(r: {
    sessionId: string;
    delivery: PromptBudgetDelivery;
    totalChars: number;
    totalBytes: number;
    totalTokens: number;
    blocks: PromptBlockMeasure[];
    createdAt: number;
  }): void {
    this.db.run(
      `INSERT INTO session_prompt_budget
         (sessionId, delivery, totalChars, totalBytes, totalTokens, blocks, createdAt)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(sessionId) DO UPDATE SET
         delivery = excluded.delivery, totalChars = excluded.totalChars,
         totalBytes = excluded.totalBytes, totalTokens = excluded.totalTokens,
         blocks = excluded.blocks, createdAt = excluded.createdAt`,
      [
        r.sessionId,
        r.delivery,
        r.totalChars,
        r.totalBytes,
        r.totalTokens,
        JSON.stringify(r.blocks),
        r.createdAt,
      ],
    );
  }

  /** Hydrate one joined row. `blocks` is tolerant of a malformed JSON payload (→ `[]`) rather than
   *  throwing a read that only feeds a diagnostic view. */
  private hydratePromptBudget(row: PromptBudgetRow): PromptBudgetRecord {
    let blocks: PromptBlockMeasure[] = [];
    try {
      const parsed: unknown = JSON.parse(row.blocks);
      if (Array.isArray(parsed)) blocks = parsed as PromptBlockMeasure[];
    } catch {
      blocks = [];
    }
    return {
      sessionId: row.sessionId,
      desig: row.desig,
      repoPath: row.repoPath,
      agentProvider: row.agentProvider,
      auto: row.auto === 1,
      delivery: row.delivery,
      totalChars: row.totalChars,
      totalBytes: row.totalBytes,
      totalTokens: row.totalTokens,
      blocks,
      createdAt: row.createdAt,
    };
  }

  /** The recorded breakdown for one session, or null. INNER JOIN: a measurement whose spawn was
   *  then refused (no sessions row) reads as absent, which is the honest answer. */
  getSessionPromptBudget(sessionId: string): PromptBudgetRecord | null {
    const row = this.db
      .query(`${PROMPT_BUDGET_SELECT} WHERE b.sessionId = ?`)
      .get(sessionId) as PromptBudgetRow | null;
    return row ? this.hydratePromptBudget(row) : null;
  }

  /** Recent recorded spawns, newest first. Spans attended and drain, Claude and Codex — one row per
   *  session, so the list is a spawn history, not a per-turn log. */
  listSessionPromptBudgets(limit: number): PromptBudgetRecord[] {
    const rows = this.db
      .query(`${PROMPT_BUDGET_SELECT} ORDER BY b.createdAt DESC, b.sessionId DESC LIMIT ?`)
      .all(limit) as PromptBudgetRow[];
    return rows.map((r) => this.hydratePromptBudget(r));
  }

  snapshotPlanGates(): Record<string, PlanGate> {
    const rows = this.db
      .query(
        `SELECT sessionId, planHash, decision, summary, summaryCode, body, findings, round, cap, approved, plan, updatedAt, blocks, answeredQuestionKeys, reviewerProvider, reviewerModel, reviewerEffort, finalRoundPending, dismissed, livePlanHash, approvedAt, effortSwitchError, operatorReleaseRevision, operatorReleaseFrom, operatorReleaseAt, reviewIdentity FROM plan_gates`,
      )
      .all() as PlanGateRow[];
    const out: Record<string, PlanGate> = {};
    for (const r of rows) out[r.sessionId] = this.hydratePlanGate(r);
    return out;
  }

  private initProviderHandoffs(): void {
    this.db.run(`CREATE TABLE IF NOT EXISTS provider_handoffs (
      id TEXT PRIMARY KEY, sessionId TEXT NOT NULL, requestId TEXT NOT NULL,
      phase TEXT NOT NULL, record TEXT NOT NULL, updatedAt INTEGER NOT NULL,
      UNIQUE(sessionId, requestId))`);
    this.db.run(
      `CREATE INDEX IF NOT EXISTS idx_provider_handoffs_session ON provider_handoffs(sessionId)`,
    );
  }

  getProviderHandoff(sessionId: string, id?: string): HandoffRecord | null {
    const row = id
      ? this.db
          .query("SELECT record FROM provider_handoffs WHERE sessionId = ? AND id = ?")
          .get(sessionId, id)
      : this.db
          .query(
            "SELECT record FROM provider_handoffs WHERE sessionId = ? ORDER BY rowid DESC LIMIT 1",
          )
          .get(sessionId);
    return row ? (JSON.parse((row as { record: string }).record) as HandoffRecord) : null;
  }

  findProviderHandoffRequest(sessionId: string, requestId: string): HandoffRecord | null {
    const row = this.db
      .query("SELECT record FROM provider_handoffs WHERE sessionId = ? AND requestId = ?")
      .get(sessionId, requestId) as { record: string } | null;
    return row ? (JSON.parse(row.record) as HandoffRecord) : null;
  }

  putProviderHandoff(record: HandoffRecord): void {
    this.db.run(
      `INSERT INTO provider_handoffs (id, sessionId, requestId, phase, record, updatedAt)
      VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET phase=excluded.phase, record=excluded.record, updatedAt=excluded.updatedAt`,
      [
        record.id,
        record.sessionId,
        record.requestId,
        record.phase,
        JSON.stringify(record),
        record.updatedAt,
      ],
    );
  }

  commitProviderHandoff(record: HandoffRecord, persistIdentity: () => void): void {
    this.db.transaction(() => {
      this.putProviderHandoff(record);
      persistIdentity();
    })();
  }

  pendingProviderHandoffs(): HandoffRecord[] {
    return (
      this.db
        .query(
          `SELECT record FROM provider_handoffs WHERE phase NOT IN ('observed','failed')
      AND rowid IN (SELECT MAX(rowid) FROM provider_handoffs GROUP BY sessionId)`,
        )
        .all() as { record: string }[]
    ).map((row) => JSON.parse(row.record) as HandoffRecord);
  }

  providerHandoffAutomationHeld(sessionId: string): boolean {
    return (
      this.providerHandoffHeld(sessionId) ||
      (this.getProviderHandoff(sessionId)?.phase === "observed" &&
        this.getProviderHandoff(sessionId)?.waitingForOperator === true)
    );
  }

  providerHandoffHeld(sessionId: string): boolean {
    const current = this.getProviderHandoff(sessionId);
    return (
      !!current &&
      current.phase !== "observed" &&
      !(current.phase === "failed" && current.sourceStopped === false)
    );
  }

  // ── session recaps ────────────────────────────────────────────────────────────
  private hydrateRecap(r: RecapRow): Recap {
    // Persisted blocks were already validated + server-grounded at finalize (the real DiffFile is
    // joined onto diff blocks there). Parse as trusted data — do NOT re-run parseVisualBlocks, the
    // LLM-input trust boundary, which strips the joined `file` off diff blocks. parseVisualBlocks
    // runs only on fresh spawn output (recap-core.ts), never on DB reads.
    return {
      sessionId: r.sessionId,
      state: r.state,
      headSha: r.headSha ?? "",
      base: r.base ?? "",
      verdict: r.verdict ?? null,
      headline: r.headline ?? "",
      body: r.body ?? "",
      skip: parseSkipReason(r.skipReason),
      failure: r.skipReason ? null : parseFailureReason(r.failureReason),
      diffState:
        r.diffState === "none" || r.diffState === "present" || r.diffState === "landed"
          ? r.diffState
          : null,
      openItems: safeJsonArray(r.openItems),
      changedFiles: safeJsonArray(r.changedFiles),
      blocks: parseRecapBlocks(r.blocks),
      spawnSessionId: r.spawnSessionId ?? "",
      cwd: r.cwd ?? "",
      model: r.model ?? null,
      spawnedAt: r.spawnedAt,
      generatedAt: r.generatedAt ?? null,
      updatedAt: r.updatedAt,
    } as Recap;
  }

  private parsePendingDiff(raw: unknown): DiffFile[] {
    try {
      const p = JSON.parse(raw as string);
      return Array.isArray(p) ? (p as DiffFile[]) : [];
    } catch {
      return [];
    }
  }

  getRecap(sessionId: string): Recap | null {
    const r = this.db
      .query(
        `SELECT sessionId, state, headSha, base, verdict, headline, body, skipReason, failureReason, diffState, openItems, changedFiles, blocks,
                spawnSessionId, cwd, model, spawnedAt, generatedAt, updatedAt
              FROM recaps WHERE sessionId = ?`,
      )
      .get(sessionId) as RecapRow | null;
    return r ? this.hydrateRecap(r) : null;
  }

  putRecap(recap: Recap): void {
    this.db.run(
      `INSERT INTO recaps (sessionId, state, headSha, base, verdict, headline, body, skipReason, failureReason, diffState, openItems, changedFiles,
         blocks, spawnSessionId, cwd, model, spawnedAt, generatedAt, updatedAt)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(sessionId) DO UPDATE SET state=excluded.state, headSha=excluded.headSha,
         base=excluded.base,
         verdict=excluded.verdict, headline=excluded.headline, body=excluded.body,
         skipReason=excluded.skipReason,
         failureReason=excluded.failureReason,
         diffState=excluded.diffState,
         openItems=excluded.openItems, changedFiles=excluded.changedFiles,
         blocks=excluded.blocks,
         spawnSessionId=excluded.spawnSessionId,
         cwd=excluded.cwd, model=excluded.model, spawnedAt=excluded.spawnedAt,
         generatedAt=excluded.generatedAt, updatedAt=excluded.updatedAt`,
      [
        recap.sessionId,
        recap.state,
        recap.headSha ?? "",
        recap.base ?? "",
        recap.verdict ?? null,
        redactKnownSecretValues(recap.headline ?? ""),
        redactKnownSecretValues(recap.body ?? ""),
        serializeRecapSkip(recap),
        serializeRecapFailure(recap),
        recap.diffState ?? null,
        JSON.stringify(redactStringsDeep(recap.openItems ?? [])),
        JSON.stringify(recap.changedFiles ?? []),
        JSON.stringify(redactStringsDeep(recap.blocks ?? [])),
        recap.spawnSessionId ?? "",
        recap.cwd ?? "",
        recap.model ?? null,
        recap.spawnedAt,
        recap.generatedAt ?? null,
        recap.updatedAt,
      ],
    );
  }

  /** All recaps, including pre-feature `empty` rows whose historical cause the UI explains. */
  snapshotRecaps(): Record<string, Recap> {
    const rows = this.db
      .query(
        `SELECT sessionId, state, headSha, base, verdict, headline, body, skipReason, failureReason, diffState, openItems, changedFiles, blocks,
                spawnSessionId, cwd, model, spawnedAt, generatedAt, updatedAt
              FROM recaps`,
      )
      .all() as RecapRow[];
    const out: Record<string, Recap> = {};
    for (const r of rows) out[r.sessionId] = this.hydrateRecap(r);
    return out;
  }

  /** Rows currently in-flight — used by the service's finalize loop (restart-safe). */
  generatingRecaps(): Recap[] {
    const rows = this.db
      .query(
        `SELECT sessionId, state, headSha, base, verdict, headline, body, skipReason, failureReason, diffState, openItems, changedFiles, blocks,
                pendingDiff, spawnSessionId, cwd, model, spawnedAt, generatedAt, updatedAt
              FROM recaps WHERE state = 'generating'`,
      )
      .all() as RecapRow[];
    return rows.map((r) => ({
      ...this.hydrateRecap(r),
      pendingDiff: this.parsePendingDiff(r.pendingDiff),
    }));
  }

  /** Set/clear the transient diff carrier used by finalize's block-join. Server-only — never read by
   *  the client-facing getRecap/snapshotRecaps paths. Pass [] to clear. */
  setRecapPendingDiff(sessionId: string, files: DiffFile[]): void {
    this.db.run(`UPDATE recaps SET pendingDiff = ? WHERE sessionId = ?`, [
      JSON.stringify(files ?? []),
      sessionId,
    ]);
  }

  dropRecap(sessionId: string): void {
    this.db.run(`DELETE FROM recaps WHERE sessionId = ?`, [sessionId]);
  }

  // ── post-merge steps (durable manual-step materialization, #1061) ─────────────

  private readonly POST_MERGE_COLS = `sessionId, desig, repoPath, prNumber, prTitle, stepsJson,
    trackingIssueUrl, trackingIssueNumber, createdAt, updatedAt, clearedAt`;

  /** Materialize a merged session's outstanding manual steps. IDEMPOTENT: a row already present
   *  (the merged event replays — boot warm-tick) is left untouched, preserving any tick-state.
   *  Returns true only when it actually inserted (so the caller emits/logs + attempts the gated
   *  tracking issue exactly once on first materialization). DB ops are synchronous on the single
   *  event loop, so the existence-check + insert is atomic from any caller's view. */
  materializePostMergeSteps(rec: {
    sessionId: string;
    desig: string;
    repoPath: string;
    prNumber: number | null;
    prTitle: string;
    steps: PostMergeStep[];
  }): boolean {
    const exists = this.db
      .query(`SELECT 1 FROM post_merge_steps WHERE sessionId = ? LIMIT 1`)
      .get(rec.sessionId);
    if (exists) return false;
    const t = Date.now();
    this.db.run(
      `INSERT INTO post_merge_steps (sessionId, desig, repoPath, prNumber, prTitle, stepsJson, createdAt, updatedAt)
       VALUES (?,?,?,?,?,?,?,?)`,
      [
        rec.sessionId,
        rec.desig,
        rec.repoPath,
        rec.prNumber,
        rec.prTitle,
        JSON.stringify(rec.steps),
        t,
        t,
      ],
    );
    return true;
  }

  getPostMergeSteps(sessionId: string): PostMergeSteps | null {
    const r = this.db
      .query(`SELECT ${this.POST_MERGE_COLS} FROM post_merge_steps WHERE sessionId = ?`)
      .get(sessionId) as PostMergeStepsRow | null;
    return r ? hydratePostMergeSteps(r) : null;
  }

  /** All records still owing steps (clearedAt IS NULL), newest-materialized first. */
  listOutstandingPostMergeSteps(): PostMergeSteps[] {
    const rows = this.db
      .query(
        `SELECT ${this.POST_MERGE_COLS} FROM post_merge_steps WHERE clearedAt IS NULL ORDER BY createdAt DESC`,
      )
      .all() as PostMergeStepsRow[];
    return rows.map(hydratePostMergeSteps);
  }

  /** Every post-merge record (cleared or not) materialized for one PR of a repo (#3103). */
  listPostMergeStepsForPr(repoPath: string, prNumber: number): PostMergeSteps[] {
    const rows = this.db
      .query(
        `SELECT ${this.POST_MERGE_COLS} FROM post_merge_steps WHERE repoPath = ? AND prNumber = ?`,
      )
      .all(repoPath, prNumber) as PostMergeStepsRow[];
    return rows.map(hydratePostMergeSteps);
  }

  /** Manual steps stored on the newest session that worked `issueNumber` in `repoPath` and has
   *  any (archived included) — the fallback when its PR body can't be re-fetched (#3103). */
  latestSessionManualStepsForIssue(repoPath: string, issueNumber: number): ManualStep[] {
    const r = this.db
      .query(
        `SELECT manualStepsJson FROM sessions
         WHERE repoPath = ? AND issueNumber = ? AND manualStepsJson IS NOT NULL AND manualStepsJson != '[]'
         ORDER BY createdAt DESC LIMIT 1`,
      )
      .get(repoPath, issueNumber) as { manualStepsJson: string | null } | null;
    return parseManualStepsJson(r?.manualStepsJson);
  }

  /** Tick (or un-tick) one step. Recomputes clearedAt: stamped when every step is done, cleared
   *  again if any is re-opened. Returns the updated record, or null if no row / unknown step. */
  setPostMergeStepDone(sessionId: string, stepId: string, done: boolean): PostMergeSteps | null {
    const rec = this.getPostMergeSteps(sessionId);
    if (!rec) return null;
    const t = Date.now();
    let found = false;
    const steps = rec.steps.map((s) => {
      if (s.id !== stepId) return s;
      found = true;
      return { ...s, doneAt: done ? (s.doneAt ?? t) : null };
    });
    if (!found) return rec;
    const allDone = steps.length > 0 && steps.every((s) => s.doneAt != null);
    const clearedAt = allDone ? (rec.clearedAt ?? t) : null;
    this.db.run(
      `UPDATE post_merge_steps SET stepsJson = ?, clearedAt = ?, updatedAt = ? WHERE sessionId = ?`,
      [JSON.stringify(steps), clearedAt, t, sessionId],
    );
    return { ...rec, steps, clearedAt, updatedAt: t };
  }

  /** Operator dismiss — clear the whole record (stamp clearedAt). Returns updated record or null. */
  dismissPostMergeSteps(sessionId: string): PostMergeSteps | null {
    const rec = this.getPostMergeSteps(sessionId);
    if (!rec) return null;
    const t = Date.now();
    const clearedAt = rec.clearedAt ?? t;
    this.db.run(`UPDATE post_merge_steps SET clearedAt = ?, updatedAt = ? WHERE sessionId = ?`, [
      clearedAt,
      t,
      sessionId,
    ]);
    return { ...rec, clearedAt, updatedAt: t };
  }

  /** Link the opt-in tracking issue onto the record (idempotency keys off trackingIssueUrl). */
  setPostMergeTrackingIssue(sessionId: string, url: string, number: number): void {
    this.db.run(
      `UPDATE post_merge_steps SET trackingIssueUrl = ?, trackingIssueNumber = ?, updatedAt = ? WHERE sessionId = ?`,
      [url, number, Date.now(), sessionId],
    );
  }

  /** #2596: the session's goal — condition + "held"/"active", or both null for none. */
  setGoal(id: string, condition: string | null, state: GoalState | null): void {
    this.db.run(
      `UPDATE sessions SET goalCondition = ?, goalState = ?, updatedAt = ? WHERE id = ?`,
      [condition, state, Date.now(), id],
    );
  }

  /** Triggers run in the phase writer's transaction, including create() and generic update(). */
  private initPlanWindows(): void {
    if (
      this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='plan_windows'").get()
    )
      return;
    this.db.run(`CREATE TABLE plan_windows (
      id INTEGER PRIMARY KEY AUTOINCREMENT, sessionId TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      startedAt INTEGER NOT NULL, endedAt INTEGER)`);
    this.db.run("CREATE INDEX plan_windows_session ON plan_windows(sessionId, id)");
    // The pre-upgrade phase of a historical turn cannot be proved. Evidence starts now.
    this.db.run(
      `INSERT INTO plan_windows(sessionId, startedAt)
      SELECT id, ? FROM sessions WHERE planPhase = 'planning' AND status != 'archived'`,
      [Date.now()],
    );
    this.db
      .run(`CREATE TRIGGER plan_window_created AFTER INSERT ON sessions WHEN NEW.planPhase = 'planning'
      BEGIN INSERT INTO plan_windows(sessionId, startedAt) VALUES(NEW.id, NEW.createdAt); END`);
    this.db.run(`CREATE TRIGGER plan_window_opened AFTER UPDATE OF planPhase ON sessions
      WHEN OLD.planPhase IS NOT 'planning' AND NEW.planPhase = 'planning'
      BEGIN INSERT INTO plan_windows(sessionId, startedAt) VALUES(NEW.id, NEW.updatedAt); END`);
    this.db.run(`CREATE TRIGGER plan_window_closed AFTER UPDATE OF planPhase ON sessions
      WHEN OLD.planPhase = 'planning' AND NEW.planPhase IS NOT 'planning'
      BEGIN UPDATE plan_windows SET endedAt = NEW.updatedAt WHERE sessionId = NEW.id AND endedAt IS NULL; END`);
  }

  getPlanWindow(sessionId: string): PlanWindow | null {
    return this.db
      .query<PlanWindow, [string]>(
        `SELECT id, startedAt, endedAt FROM plan_windows
      WHERE sessionId = ? ORDER BY id DESC LIMIT 1`,
      )
      .get(sessionId);
  }

  setPlanPhase(id: string, phase: Session["planPhase"]): void {
    this.db.run(`UPDATE sessions SET planPhase = ?, updatedAt = ? WHERE id = ?`, [
      phase,
      Date.now(),
      id,
    ]);
  }

  setHaltReason(id: string, reason: Session["haltReason"], haltedAt: number | null): void {
    this.db.run(`UPDATE sessions SET haltReason = ?, haltedAt = ?, updatedAt = ? WHERE id = ?`, [
      reason,
      haltedAt,
      Date.now(),
      id,
    ]);
  }

  setCodexSpeed(id: string, speed: Session["codexSpeed"]): void {
    this.db.run(`UPDATE sessions SET codexSpeed = ?, codexStandardBlocked = 0 WHERE id = ?`, [
      speed ?? null,
      id,
    ]);
  }

  setCodexSpeedLaunch(id: string, launch: Session["codexSpeedLaunch"]): void {
    this.db.run(
      `UPDATE sessions SET codexSpeedLaunchJson = ?, codexSpeedObservedJson = NULL,
       codexStandardBlocked = 0 WHERE id = ?`,
      [codexSpeedLaunchJson(launch), id],
    );
  }

  setCodexStandardBlocked(id: string, blocked: boolean): void {
    this.db.run(
      `UPDATE sessions SET codexStandardBlocked = ? WHERE id = ? AND codexSpeed = 'standard'`,
      [Number(blocked), id],
    );
  }

  /**
   * Persist the OBSERVED runtime identity — what the agent actually ran, read out of its
   * transcript/rollout (#1823).
   *
   * **Partial by contract.** The two fields are independent and either source can legitimately
   * report only one: `codexRuntimeIdentity()` returns just the `session_meta` provenance model
   * before the first `turn_context` lands, and `claudeRuntimeIdentity()` never reports an effort at
   * all (Claude transcripts don't record one). An absent field therefore PRESERVES whatever is
   * already stored rather than clearing it — that is what `COALESCE(?, <column>)` buys. A field that
   * IS supplied overwrites unconditionally, so a genuine mid-session model change still lands.
   *
   * Deliberately NOT routed through {@link update}: that is a fixed-column UPDATE which restamps
   * `updatedAt`, and this runs off the poller's probe path — a stamp per tick would churn every
   * consumer that orders by it. This setter leaves `updatedAt` alone, unlike {@link setHaltReason}.
   */
  setRuntimeIdentity(
    id: string,
    identity: {
      runtimeModel?: string | null;
      runtimeEffort?: string | null;
      codexSpeedObserved?: NonNullable<Session["codexSpeedObserved"]>;
    },
  ): void {
    const model = identity.runtimeModel ?? null;
    const effort = identity.runtimeEffort ?? null;
    const observed = identity.codexSpeedObserved;
    if (observed) {
      this.db.run(
        `UPDATE sessions SET codexSpeedObservedJson = ?
         WHERE id = ? AND agentProvider = 'codex'
         AND json_extract(codexSpeedLaunchJson, '$.startedAt') <= ?
         AND COALESCE(json_extract(codexSpeedObservedJson, '$.at'), 0) <= ?`,
        [JSON.stringify(observed), id, observed.at, observed.at],
      );
    }
    if (model === null && effort === null) return; // nothing observed → nothing to write
    this.db.run(
      `UPDATE sessions
         SET runtimeModel = COALESCE(?, runtimeModel),
             runtimeEffort = COALESCE(?, runtimeEffort)
       WHERE id = ?`,
      [model, effort, id],
    );
  }

  /**
   * Write — or with `null`, CLEAR — a session's cold-resume reading (#2042).
   *
   * Unlike {@link setRuntimeIdentity} this does NOT coalesce: the three fields are one measurement
   * of one park and must move together, so a null argument blanks all three rather than preserving
   * the last park's numbers. That clear is what keeps a resumed session from carrying a
   * `coldResumeAt` that is already in the past — which would otherwise satisfy "now > coldResumeAt"
   * forever and pin the HUD's warning across active, rewarmed work.
   *
   * Also deliberately not routed through {@link update}: this runs off the poller's status-edge
   * path and must not restamp `updatedAt`, for the same reason {@link setRuntimeIdentity} doesn't.
   */
  setResumeSignal(id: string, signal: ResumeSignal | null): void {
    this.db.run(
      `UPDATE sessions
         SET contextTokens = ?,
             coldResumeAt = ?,
             resumeCostUnits = ?
       WHERE id = ?`,
      [
        signal?.contextTokens ?? null,
        signal?.coldResumeAt ?? null,
        signal?.resumeCostUnits ?? null,
        id,
      ],
    );
  }

  /**
   * Sessions whose observed runtime identity is still incomplete, newest first — the boot backfill's
   * candidate set (see `src/runtime-identity.ts`).
   *
   * The predicate is per FIELD, not per row: a Codex row that only ever got its model written stays
   * a candidate so a later boot can still pick the effort out of its rollout. Claude rows are asked
   * about `runtimeModel` ONLY — no Claude transcript reports an effort, so including it there would
   * make every Claude row a candidate forever, re-read on each boot for a value that can never
   * arrive.
   *
   * Rows with no session id of the right kind are excluded outright: without one there is nothing to
   * resolve a transcript by, so they can never be filled. That also keeps clean-terminal rows (no
   * agent, hence no id) from occupying the cap on every boot.
   */
  listIncompleteRuntimeIdentity(limit = 500): Array<{
    id: string;
    agentProvider: AgentProvider;
    worktreePath: string;
    claudeSessionId: string | null;
    providerSessionId: string | null;
    spawnAccountDir: string | null;
  }> {
    return this.db
      .query(
        `SELECT id, agentProvider, worktreePath, claudeSessionId, providerSessionId, spawnAccountDir
           FROM sessions
          WHERE (agentProvider = 'codex'
                 AND COALESCE(providerSessionId, '') <> ''
                 AND (runtimeModel IS NULL OR runtimeEffort IS NULL))
             OR (agentProvider <> 'codex'
                 AND COALESCE(claudeSessionId, '') <> ''
                 AND runtimeModel IS NULL)
          ORDER BY createdAt DESC
          LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      agentProvider: AgentProvider;
      worktreePath: string;
      claudeSessionId: string | null;
      providerSessionId: string | null;
      spawnAccountDir: string | null;
    }>;
  }

  /** Write the poller/reconcile-immune spawn-identity markers (herdr-restart account-loss
   *  detection). The ONLY writer is {@link SessionService}'s `persistSpawnIdentity` helper,
   *  which applies the sticky/conditional rule (never null-over-non-null); this setter itself
   *  is an unconditional targeted UPDATE, mirroring {@link setHaltReason}. */
  setSpawnIdentity(
    id: string,
    spawnTerminalId: string | null,
    spawnAccountDir: string | null,
  ): void {
    this.db.run(
      `UPDATE sessions SET spawnTerminalId=?, spawnAccountDir=?, updatedAt=? WHERE id=?`,
      [spawnTerminalId, spawnAccountDir, Date.now(), id],
    );
  }

  /** Record the claude.ai-connector setting a Claude spawn/resume baked into its overlay. The ONLY
   *  writer is SessionService's persistSpawnIdentity; ConnectorRestartService reads it back. */
  setClaudeAiConnectors(id: string, on: boolean): void {
    this.db.run(`UPDATE sessions SET claudeAiConnectors=?, updatedAt=? WHERE id=?`, [
      Number(on),
      Date.now(),
      id,
    ]);
  }

  /** Persist the lifecycle and its existing run row atomically. */
  setUsagePause(id: string, pause: UsagePause | null, operator = false): void {
    const previous = this.get(id)?.usagePause;
    this.db.transaction(() => {
      this.db.run(`UPDATE sessions SET usagePauseJson = ?, updatedAt = ? WHERE id = ?`, [
        pause ? JSON.stringify(pause) : null,
        Date.now(),
        id,
      ]);
      if (operator && previous?.reason === "budget")
        this.db.run(`UPDATE sessions SET scheduleBudgetJson = NULL WHERE id = ?`, [id]);
      if (pause?.reason === "budget" && pause.phase === "paused") {
        this.db.run(`UPDATE sessions SET scheduleBudgetEnded = 1 WHERE id = ?`, [id]);
        this.db.run(
          `UPDATE schedule_runs SET outcome = 'stopped:budget', tokensUsed = ?, pausedUntil = NULL WHERE sessionId = ? AND outcome IN ('spawned', 'spawned:failover', 'paused', 'stopped:budget')`,
          [pause.tokensUsed ?? null, id],
        );
      }
      if (operator) this.db.run(`UPDATE sessions SET usagePauseOptOut = 1 WHERE id = ?`, [id]);
      if (pause?.phase === "paused" && pause.reason !== "budget")
        this.db.run(
          `UPDATE schedule_runs SET outcome = 'paused', pausedUntil = ?
          WHERE sessionId = ? AND outcome IN ('spawned', 'spawned:failover', 'paused')`,
          [pause.resumeAt, id],
        );
      else if (!pause)
        this.db.run(
          `UPDATE schedule_runs SET outcome = CASE
          WHEN (SELECT status FROM sessions WHERE id = ?) = 'archived' THEN outcome ELSE 'spawned' END,
          pausedUntil = NULL WHERE sessionId = ? AND outcome = 'paused'`,
          [id, id],
        );
    })();
  }

  /** Bind the exact firing, including a held launch, before automatic consumers can run. */
  bindScheduleBudget(
    id: string,
    scheduleId: string,
    slotKey: string,
    tokenBudget: number | null,
  ): void {
    const s = this.get(id);
    if (!s || tokenBudget === null) return;
    this.db.transaction(() => {
      this.db.run(
        `UPDATE schedule_runs SET sessionId = ?, reason = CASE WHEN outcome = 'held' THEN NULL ELSE reason END, outcome = CASE WHEN outcome = 'held' THEN 'spawned' ELSE outcome END WHERE scheduleId = ? AND slotKey = ?`,
        [id, scheduleId, slotKey],
      );
      if ((s.agentProvider ?? "claude") === "codex") {
        this.db.run(
          `UPDATE schedule_runs SET budgetNotApplied = 'codex' WHERE scheduleId = ? AND slotKey = ?`,
          [scheduleId, slotKey],
        );
      } else {
        this.db.run(
          `UPDATE sessions SET scheduleBudgetJson = ? WHERE id = ? AND scheduleBudgetJson IS NULL AND scheduleBudgetEnded = 0`,
          [JSON.stringify({ tokenBudget, tokensUsed: null }), id],
        );
      }
    })();
  }

  scheduleBudget(
    id: string,
  ): { tokenBudget: number; tokensUsed: number | null; ended: boolean } | null {
    const row = this.db
      .query(`SELECT scheduleBudgetJson, scheduleBudgetEnded FROM sessions WHERE id = ?`)
      .get(id) as {
      scheduleBudgetJson: string | null;
      scheduleBudgetEnded: number;
    } | null;
    return row?.scheduleBudgetJson
      ? { ...JSON.parse(row.scheduleBudgetJson), ended: row.scheduleBudgetEnded === 1 }
      : null;
  }

  updateScheduleTokens(id: string, tokensUsed: number): void {
    const budget = this.scheduleBudget(id);
    if (!budget) return;
    this.db.transaction(() => {
      this.db.run(`UPDATE sessions SET scheduleBudgetJson = ? WHERE id = ?`, [
        JSON.stringify({ tokenBudget: budget.tokenBudget, tokensUsed }),
        id,
      ]);
      this.db.run(
        `UPDATE schedule_runs SET tokensUsed = ? WHERE sessionId = ? AND outcome IN ('spawned', 'spawned:failover', 'paused')`,
        [tokensUsed, id],
      );
    })();
  }

  usagePauseOptedOut(id: string): boolean {
    const row = this.db.query(`SELECT usagePauseOptOut FROM sessions WHERE id = ?`).get(id) as {
      usagePauseOptOut: number;
    } | null;
    return row?.usagePauseOptOut === 1;
  }

  /** Operator shelve toggle. Dedicated setter: written only by SessionService.setShelved. */
  setShelved(id: string, shelved: boolean): void {
    this.db.run(`UPDATE sessions SET shelved=?, updatedAt=? WHERE id=?`, [
      Number(shelved),
      Date.now(),
      id,
    ]);
  }

  /** #4293: the operator's "Enable Artifact for this session". One-way — the trim never takes the
   *  tool back from a session the operator gave it to. Written only by SessionService.enableArtifact. */
  setArtifactEnabled(id: string): void {
    this.db.run(`UPDATE sessions SET artifactEnabled=1, updatedAt=? WHERE id=?`, [Date.now(), id]);
  }

  /** Record the ingress-key stamp (#3341) a Claude spawn/resume carried. Written by
   *  SessionService's persistSpawnIdentity (and its legacy backfill); ConnectorRestartService reads
   *  it back via SessionService.ingressStale. */
  setIngressStamp(id: string, stamp: string): void {
    this.db.run(`UPDATE sessions SET ingressStamp=?, updatedAt=? WHERE id=?`, [
      stamp,
      Date.now(),
      id,
    ]);
  }

  /** Persist a provider-native session id (the Codex rollout UUID) discovered post-spawn. Dedicated
   *  setter (the generic update() whitelist would work too, but this mirrors {@link setSpawnIdentity}'s
   *  targeted-UPDATE style for a post-spawn-discovered marker). Callers only ever pass a non-empty id. */
  setProviderSessionId(id: string, providerSessionId: string): void {
    this.db.run(`UPDATE sessions SET providerSessionId = ?, updatedAt = ? WHERE id = ?`, [
      providerSessionId,
      Date.now(),
      id,
    ]);
  }

  /**
   * Codex rows whose launch marker never resolved to a native id — the boot backfill's candidates
   * (see `backfillCodexProviderSessionIds`). Newest first and capped, so rows whose rollout is gone
   * for good can't grow the per-boot work. Rows without a launch id have no provenance to resolve.
   */
  listCodexRowsMissingProviderSessionId(limit = 200): Array<{
    id: string;
    worktreePath: string;
    codexLaunchId: string;
    createdAt: number;
  }> {
    return this.db
      .query(
        `SELECT id, worktreePath, codexLaunchId, createdAt
           FROM sessions
          WHERE agentProvider = 'codex'
            AND terminal = 0
            AND COALESCE(codexLaunchId, '') <> ''
            AND COALESCE(providerSessionId, '') = ''
          ORDER BY createdAt DESC
          LIMIT ?`,
      )
      .all(limit) as Array<{
      id: string;
      worktreePath: string;
      codexLaunchId: string;
      createdAt: number;
    }>;
  }

  /**
   * Backfill a native id ONLY while the row still carries the launch it was resolved for and has no
   * id yet — so it can never overwrite a live capture or a relaunch's fresh identity. Leaves
   * `updatedAt` alone (like {@link setRuntimeIdentity}): filling in history is not an update the
   * operator made. True when the row was written.
   */
  fillProviderSessionId(id: string, codexLaunchId: string, providerSessionId: string): boolean {
    return (
      this.db.run(
        `UPDATE sessions SET providerSessionId = ?
          WHERE id = ? AND codexLaunchId = ? AND COALESCE(providerSessionId, '') = ''`,
        [providerSessionId, id, codexLaunchId],
      ).changes > 0
    );
  }

  /** Persist the manual operator steps detected in a session's PR body (#1059). Stored as a JSON
   *  array; an empty array clears any prior detection. Dedicated setter (the generic update()
   *  whitelist would silently drop it), mirroring {@link setHaltReason}'s direct-UPDATE style.
   *  A blocking step the stored set did not have clears `manualStepsAckedAt`: the operator's
   *  acknowledgement ({@link ackManualSteps}) covered only the steps known at the time. */
  setSessionManualSteps(id: string, steps: ManualStep[]): void {
    const clearAck = addsBlockingStep(this.get(id)?.manualSteps ?? [], steps);
    this.db.run(
      `UPDATE sessions SET manualStepsJson = ?, updatedAt = ?${clearAck ? ", manualStepsAckedAt = NULL" : ""} WHERE id = ?`,
      [JSON.stringify(steps), Date.now(), id],
    );
  }

  /** Replace a session's active opt-in gh grants (#4119); [] clears them. Callers audit the change
   *  with {@link logGhGrant}. */
  setGhGrants(id: string, grants: GhGrant[]): void {
    this.db.run(`UPDATE sessions SET ghGrantsJson = ?, updatedAt = ? WHERE id = ?`, [
      grants.length > 0 ? JSON.stringify(grants) : null,
      Date.now(),
      id,
    ]);
  }

  /** Replace the repos shared with one session; [] clears them. Audited via {@link logGhGrant}. */
  setSharedRepoGrants(id: string, grants: SharedRepoGrant[]): void {
    this.db.run(`UPDATE sessions SET sharedRepoGrantsJson = ?, updatedAt = ? WHERE id = ?`, [
      grants.length > 0 ? JSON.stringify(grants) : null,
      Date.now(),
      id,
    ]);
  }

  /** Append one gh grant audit row (#4119). */
  logGhGrant(row: Omit<GhGrantLogRow, "id">): void {
    this.db.run(
      `INSERT INTO gh_grant_log (sessionId, permission, action, actor, detail, at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [row.sessionId, row.permission, row.action, row.actor, row.detail, row.at],
    );
  }

  /** Record that `names` (never values) were injected into `sessionId`'s spawn (#4122). */
  recordAgentSecretInjection(
    sessionId: string,
    repoPath: string,
    names: string[],
    at = Date.now(),
  ): void {
    if (names.length === 0) return;
    const insert = this.db.query(
      `INSERT INTO agent_secret_log (sessionId, repoPath, name, at) VALUES (?, ?, ?, ?)`,
    );
    this.db.transaction(() => {
      for (const name of names) insert.run(sessionId, repoPath, name, at);
    })();
  }

  /** NAME → last injection time for `repoPath`'s agent secrets (#4122). */
  agentSecretLastInjected(repoPath: string): Record<string, number> {
    const rows = this.db
      .query(`SELECT name, MAX(at) AS at FROM agent_secret_log WHERE repoPath = ? GROUP BY name`)
      .all(repoPath) as { name: string; at: number }[];
    const out: Record<string, number> = {};
    for (const r of rows)
      Object.defineProperty(out, r.name, { value: r.at, enumerable: true, writable: true });
    return out;
  }

  /** A session's gh grant audit trail, oldest first (#4119). */
  ghGrantLog(sessionId: string): GhGrantLogRow[] {
    return this.db
      .query(
        `SELECT id, sessionId, permission, action, actor, detail, at FROM gh_grant_log
          WHERE sessionId = ? ORDER BY id`,
      )
      .all(sessionId) as GhGrantLogRow[];
  }

  /** Persist a session's published artifacts (#3875) — always the whole list, as
   *  src/session-artifacts.ts merged it. Dedicated setter, like {@link setSessionManualSteps}. */
  setSessionArtifacts(id: string, artifacts: SessionArtifact[], hideMark?: number): void {
    this.db.run(
      `UPDATE sessions SET artifactsJson = ?, artifactsHideMark = COALESCE(?, artifactsHideMark),
        updatedAt = ? WHERE id = ?`,
      [JSON.stringify(artifacts), hideMark ?? null, Date.now(), id],
    );
  }

  /** The newest hide stamp ever issued for a session's artifact row (#3877), null before the
   *  first. An undo never lowers it, so every hide gets a stamp no earlier one had. */
  artifactsHideMark(id: string): number | null {
    const row = this.db.query(`SELECT artifactsHideMark FROM sessions WHERE id = ?`).get(id) as {
      artifactsHideMark: number | null;
    } | null;
    return row?.artifactsHideMark ?? null;
  }

  /** #4587: the PR head the operator signed this session's protected-path changes off for, or
   *  null. Only that exact head clears the merge train's `protected_paths` hold. */
  protectedPathsSignoff(id: string): string | null {
    const row = this.db
      .query(`SELECT protectedPathsSignoffHead FROM sessions WHERE id = ?`)
      .get(id) as { protectedPathsSignoffHead: string | null } | null;
    return row?.protectedPathsSignoffHead ?? null;
  }

  /** #4587: sign off the protected-path changes of `headSha` (replaces any earlier head). */
  signOffProtectedPaths(id: string, headSha: string): void {
    this.db.run(`UPDATE sessions SET protectedPathsSignoffHead = ?, updatedAt = ? WHERE id = ?`, [
      headSha,
      Date.now(),
      id,
    ]);
  }

  /** Acknowledge a session's manual operator steps (#1060): stamp `manualStepsAckedAt`, clearing
   *  the auto-merge gate. Ack = "operator owns these" (acknowledged-will-do, mirrors
   *  {@link ackEpicMigrations}) — NOT an assertion the steps are done. Idempotent: `COALESCE`
   *  keeps the FIRST ack time, so a re-ack is a durable no-op. */
  ackManualSteps(id: string): void {
    const now = Date.now();
    this.db.run(
      `UPDATE sessions SET manualStepsAckedAt = COALESCE(manualStepsAckedAt, ?), updatedAt = ? WHERE id = ?`,
      [now, now, id],
    );
  }

  // ── reviewer spawn cost attribution ──────────────────────────────────────────
  /** Record a freshly-spawned reviewer/satellite session. Token/completed columns stay NULL until
   *  finalize (`completeReviewerSpawn`). A plain INSERT is correct — every spawn forces a
   *  fresh reviewerSessionId UUID, so the PK never collides. */
  recordReviewerSpawn(r: {
    reviewerSessionId: string;
    taskSessionId: string;
    kind: "review" | "plan_gate" | "recap" | "doc_agent" | "maintain" | "classifier" | "plugin";
    worktreePath: string;
    reviewerProvider?: AgentProvider | null;
    model: string | null;
    reviewerEffort?: string | null;
    spawnedAt: number;
    /** plan_gate only: hash of the plan text this reviewer was given (#4160). */
    reviewedPlanHash?: string | null;
    planSnapshot?: PlanReviewSnapshot;
  }): void {
    this.db.run(
      `INSERT INTO reviewer_spawns
         (reviewerSessionId, taskSessionId, kind, worktreePath, reviewerProvider, model, reviewerEffort, spawnedAt, reviewedPlanHash, planSnapshot)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [
        r.reviewerSessionId,
        r.taskSessionId,
        r.kind,
        r.worktreePath,
        r.reviewerProvider ?? null,
        r.model,
        r.reviewerEffort ?? null,
        r.spawnedAt,
        r.reviewedPlanHash ?? null,
        r.planSnapshot ? JSON.stringify(r.planSnapshot) : null,
      ],
    );
  }

  /** Fill a spawn's token totals + completedAt once its transcript is read. No-op when the
   *  reviewerSessionId is unknown (the WHERE simply matches nothing). */
  completeReviewerSpawn(
    reviewerSessionId: string,
    u: SessionUsage | null,
    completedAt: number,
  ): void {
    // Backfill the TRUE model from the transcript: the spawn-time `model` column held the
    // configured override, which is null when auto-resolved — but the transcript names the model
    // that actually ran. A reviewer spawn is one model, so `dominantModel(u)` is it. It returns
    // null for empty usage or records that named no real model (only parseLine's "unknown"
    // sentinel), and COALESCE then keeps the recorded value — the sentinel never overwrites it.
    // This lets usage-report weight a GC'd-transcript spawn's cost by its real tier, not a
    // task-model proxy. `u.messageCount` is intentionally dropped — not a cost fact.
    //
    // `u === null` means the token total is UNKNOWN (a Codex rollout that hasn't resolved yet), NOT
    // proven-zero: write NULL token columns so a later backfill can fill the real values, while
    // still setting `completedAt` (the review DID finish — never strand the row). `0` stays
    // reserved for a resolved transcript that genuinely reports no tokens. (issue #1816)
    this.db.run(
      `UPDATE reviewer_spawns SET inputTokens = ?, outputTokens = ?, cacheReadTokens = ?,
         cacheWriteTokens = ?, cacheWrite1hTokens = ?, totalTokens = ?, completedAt = ?,
         model = COALESCE(?, model)
         WHERE reviewerSessionId = ?`,
      [
        u?.input ?? null,
        u?.output ?? null,
        u?.cacheRead ?? null,
        u?.cacheWrite ?? null,
        u?.cacheWrite1h ?? null,
        u?.total ?? null,
        completedAt,
        u ? dominantModel(u) : null,
        reviewerSessionId,
      ],
    );
  }

  /** How many `kind` spawns for `taskSessionId` started at or after `since` — completed or not.
   *  Backs the per-plugin rolling run cap (PluginAgentService, #2463). Indexed by
   *  `reviewer_spawns_task`. */
  countReviewerSpawnsSince(
    kind: ReviewerSpawnRow["kind"],
    taskSessionId: string,
    since: number,
  ): number {
    return (
      this.db
        .query(
          `SELECT COUNT(*) AS c FROM reviewer_spawns
             WHERE taskSessionId = ? AND kind = ? AND spawnedAt >= ?`,
        )
        .get(taskSessionId, kind, since) as { c: number }
    ).c;
  }

  /** True when a reviewer (critic / plan-gate / doc-agent …) spawn for `taskSessionId` is still
   *  in flight — a row with no `completedAt`, spawned at or after `since`. Drives the auto-archive
   *  sweep's work-in-flight gate (#1156): tearing a session's worktree down under a running
   *  reviewer would strand it. Indexed by `reviewer_spawns_task`.
   *
   *  `since` is REQUIRED, not a convenience. An unfinished row is not proof of a live reviewer:
   *  the boot reconciles that finalize orphans cover only `review` (ReviewService.adoptOrphans)
   *  and `doc_agent` (DocAgentService.sweepDanglingRows), so a `classifier`, `recap` or `maintain`
   *  row orphaned by a crash mid-run stays NULL forever — as does a `plan_gate` row whose orphan
   *  disposition is `skip`. Without an age bound, one such row would bar its session from ever
   *  being archived, and the caller's fail-closed gate would have no way back open. */
  hasInflightReviewerSpawn(taskSessionId: string, since: number): boolean {
    return (
      this.db
        .query(
          `SELECT 1 FROM reviewer_spawns
             WHERE taskSessionId = ? AND completedAt IS NULL AND spawnedAt >= ? LIMIT 1`,
        )
        .get(taskSessionId, since) != null
    );
  }

  /** Completed Codex spawn rows whose token totals are still UNKNOWN (NULL) — the rows a boot-time
   *  backfill can still fill once their rollout shows up. Newest first, capped: a rollout that never
   *  appears (GC'd) would otherwise be retried forever, and only recent runs still have one on disk.
   *  Excludes claude rows (their transcript is read at finalize or never) and legacy NULL-provider
   *  rows (no provider ⇒ nothing to dispatch on). (#1816) */
  listBackfillableCodexSpawns(limit = 200): ReviewerSpawnRow[] {
    return this.db
      .query(
        `SELECT * FROM reviewer_spawns
           WHERE completedAt IS NOT NULL AND totalTokens IS NULL AND reviewerProvider = 'codex'
           ORDER BY spawnedAt DESC LIMIT ?`,
      )
      .all(limit) as ReviewerSpawnRow[];
  }

  /** Fill a completed row's token totals after the fact. Unlike `completeReviewerSpawn` this does
   *  NOT touch `completedAt` — the run finished when it finished; only the previously-unknown cost
   *  is being recorded. Guarded on `totalTokens IS NULL` so it can never overwrite real totals.
   *  Returns true when a row was actually filled. (#1816) */
  backfillReviewerSpawnUsage(reviewerSessionId: string, u: SessionUsage): boolean {
    this.db.run(
      `UPDATE reviewer_spawns SET inputTokens = ?, outputTokens = ?, cacheReadTokens = ?,
         cacheWriteTokens = ?, cacheWrite1hTokens = ?, totalTokens = ?, model = COALESCE(?, model)
         WHERE reviewerSessionId = ? AND totalTokens IS NULL`,
      [
        u.input,
        u.output,
        u.cacheRead,
        u.cacheWrite,
        u.cacheWrite1h,
        u.total,
        dominantModel(u),
        reviewerSessionId,
      ],
    );
    // `changes()` reports rows modified by the last INSERT/UPDATE/DELETE; a SELECT doesn't reset it.
    return (this.db.query<{ n: number }, []>(`SELECT changes() AS n`).get()?.n ?? 0) > 0;
  }

  /** Persist a spawn's resolved Codex rollout id, ONCE. Idempotent (writes only while the column is
   *  still NULL, so a re-resolution never overwrites) and ownership-guarded (a rolloutId already
   *  owned by another row is refused, not written — the partial UNIQUE index would otherwise throw
   *  inside the tick). After this, the row resolves exactly by id and survives a restart. (#1816) */
  setReviewerSpawnProviderSessionId(reviewerSessionId: string, providerSessionId: string): void {
    const owner = this.db
      .query<{ reviewerSessionId: string }, [string]>(
        `SELECT reviewerSessionId FROM reviewer_spawns WHERE providerSessionId = ?`,
      )
      .get(providerSessionId);
    if (owner && owner.reviewerSessionId !== reviewerSessionId) {
      console.warn(
        `[store] refusing to bind rollout ${providerSessionId} to ${reviewerSessionId}: already owned by ${owner.reviewerSessionId}`,
      );
      return;
    }
    this.db.run(
      `UPDATE reviewer_spawns SET providerSessionId = ?
         WHERE reviewerSessionId = ? AND providerSessionId IS NULL`,
      [providerSessionId, reviewerSessionId],
    );
  }

  /**
   * Review-spawn outcomes in a window, for the `critic_error_rate` band (#2157).
   *
   * Read straight off `reviewer_spawns` rather than off `DeliveryStats.criticErrors`: that field
   * counts only spawns belonging to tasks whose merge SETTLED in the window, which biases the rate
   * downward exactly when review errors are what's blocking merges.
   *
   * A NULL `outcome` is a legacy row or a spawn that never finalized — UNKNOWN, so it counts as
   * neither an error nor a verdict, matching how `applyReviewSpawn` treats it in delivery-metrics.
   */
  countReviewOutcomes(since: number): { verdicts: number; errors: number } {
    const row = this.db
      .query(
        `SELECT
           SUM(CASE WHEN outcome IN ('clean','changes_requested') THEN 1 ELSE 0 END) AS verdicts,
           SUM(CASE WHEN outcome = 'error' THEN 1 ELSE 0 END) AS errors
         FROM reviewer_spawns WHERE kind = 'review' AND spawnedAt >= ?`,
      )
      .get(since) as { verdicts: number | null; errors: number | null };
    return { verdicts: row.verdicts ?? 0, errors: row.errors ?? 0 };
  }

  /** All reviewer-spawn rows, oldest-spawned first. Column names already match the
   *  ReviewerSpawnRow fields, so a direct cast suffices. */
  listReviewerSpawns(): ReviewerSpawnRow[] {
    return this.db
      .query(`SELECT * FROM reviewer_spawns ORDER BY spawnedAt`)
      .all() as ReviewerSpawnRow[];
  }

  /** Drop reviewer-spawn rows older than `beforeTs` (own retention sweep — these are
   *  decoupled from the session archive path on purpose). Returns the count removed. */
  pruneReviewerSpawns(beforeTs: number): number {
    const n = (
      this.db
        .query(`SELECT COUNT(*) AS c FROM reviewer_spawns WHERE spawnedAt < ?`)
        .get(beforeTs) as { c: number }
    ).c;
    this.db.run(`DELETE FROM reviewer_spawns WHERE spawnedAt < ?`, [beforeTs]);
    return n;
  }

  /** Stamp a reviewer run's terminal outcome (#2151 R1) and, for a review that was shown an
   *  approved plan, its non-blocking plan-drift measurement (#2155). Separate from
   *  `completeReviewerSpawn` on purpose: that one is called through the shared `captureUsage` helper
   *  by recap and the doc agent too, neither of which has a verdict to report. No-op on an
   *  unknown id. `planDrift` is written on every call, so a caller with no measurement (the plan
   *  gate, a plan-less review) leaves the column NULL = not measured. */
  setReviewerSpawnOutcome(
    reviewerSessionId: string,
    outcome: ReviewerSpawnOutcome,
    planDrift: PlanDrift | null = null,
  ): void {
    this.db.run(
      `UPDATE reviewer_spawns SET outcome = ?, planDrift = ? WHERE reviewerSessionId = ?`,
      [outcome, planDrift, reviewerSessionId],
    );
  }

  // ── delivery facts (#2151 R1) ────────────────────────────────────────────────
  /**
   * Create-or-fill one session's delivery fact row. Every timestamp is FIRST-WRITE-WINS
   * (`COALESCE(existing, new)`): the merged event replays on the boot warm-tick, and both the
   * `session:git` observation, the merge-teardown archive and the drain's epic-child merge can
   * stamp `mergedAt` for the same session — whichever lands first is the earliest, hence the
   * truest, observation.
   *
   * `repoPath`/`desig`/`createdAt` are set once at insert and never overwritten, so a later
   * partial call can't blank them.
   */
  upsertDeliveryFact(f: {
    sessionId: string;
    repoPath: string;
    desig: string;
    issueNumber: number | null;
    prNumber?: number | null;
    createdAt: number;
    prOpenedAt?: number | null;
    mergedAt?: number | null;
    firstCiHeadSha?: string | null;
    firstCiConclusion?: CiConclusion | null;
    now: number;
  }): void {
    this.db.run(
      `INSERT INTO delivery_facts
         (sessionId, repoPath, desig, issueNumber, prNumber, createdAt, prOpenedAt, mergedAt,
          firstCiHeadSha, firstCiConclusion, updatedAt)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(sessionId) DO UPDATE SET
         issueNumber = COALESCE(delivery_facts.issueNumber, excluded.issueNumber),
         prNumber    = COALESCE(delivery_facts.prNumber, excluded.prNumber),
         prOpenedAt  = COALESCE(delivery_facts.prOpenedAt, excluded.prOpenedAt),
         mergedAt    = COALESCE(delivery_facts.mergedAt, excluded.mergedAt),
         -- The retained CI conclusion and the head it belongs to move as ONE unit: both take the
         -- existing value whenever a conclusion is already stored, so a later observation can
         -- never leave the sha of push #2 next to the conclusion of push #1.
         firstCiHeadSha = CASE WHEN delivery_facts.firstCiConclusion IS NULL
                               THEN excluded.firstCiHeadSha ELSE delivery_facts.firstCiHeadSha END,
         firstCiConclusion = COALESCE(delivery_facts.firstCiConclusion, excluded.firstCiConclusion),
         updatedAt   = excluded.updatedAt`,
      [
        f.sessionId,
        f.repoPath,
        f.desig,
        f.issueNumber,
        f.prNumber ?? null,
        f.createdAt,
        f.prOpenedAt ?? null,
        f.mergedAt ?? null,
        f.firstCiHeadSha ?? null,
        f.firstCiConclusion ?? null,
        f.now,
      ],
    );
  }

  /** Delivery facts for sessions that MERGED at or after `since` (0 = all time), newest first.
   *  Unmerged sessions are excluded — every delivery indicator is keyed off a completed task. */
  listMergedDeliveryFacts(since: number): DeliveryFact[] {
    return this.db
      .query(
        `SELECT * FROM delivery_facts WHERE mergedAt IS NOT NULL AND mergedAt >= ?
         ORDER BY mergedAt DESC`,
      )
      .all(since) as DeliveryFact[];
  }

  /** Earliest instrumented session, or null on a fresh install. Drives the lens's
   *  "measuring since" note — delivery instrumentation is forward-only, so an empty window must
   *  read as young instrumentation rather than as a delivery drought. */
  earliestDeliveryFactAt(): number | null {
    const row = this.db.query(`SELECT MIN(createdAt) AS t FROM delivery_facts`).get() as {
      t: number | null;
    };
    return row?.t ?? null;
  }

  /** One repo's delivery facts for sessions on any of `issueNumbers` — an epic's children. */
  listDeliveryFactsForIssues(repoPath: string, issueNumbers: number[]): DeliveryFact[] {
    if (issueNumbers.length === 0) return [];
    return this.db
      .query(
        `SELECT * FROM delivery_facts
         WHERE repoPath = ? AND issueNumber IN (${issueNumbers.map(() => "?").join(",")})`,
      )
      .all(repoPath, ...issueNumbers) as DeliveryFact[];
  }

  /** Routed sessions have a home issue but no issue number in their delivery fact. */
  listDeliveryFactsForSessions(ids: string[]): DeliveryFact[] {
    if (!ids.length) return [];
    return this.db
      .query(`SELECT * FROM delivery_facts WHERE sessionId IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as DeliveryFact[];
  }

  /** Drop delivery facts for sessions created before `beforeTs` (own retention sweep, matching
   *  reviewer_spawns' window — the two are read together). Returns the count removed. */
  pruneDeliveryFacts(beforeTs: number): number {
    const n = (
      this.db
        .query(`SELECT COUNT(*) AS c FROM delivery_facts WHERE createdAt < ?`)
        .get(beforeTs) as { c: number }
    ).c;
    this.db.run(`DELETE FROM delivery_facts WHERE createdAt < ?`, [beforeTs]);
    return n;
  }

  /** Raise the permanent `daily_stats` counts from all live source rows (src/daily-stats.ts). */
  rollupDailyStats(): void {
    rollupDailyStats(this.db);
  }

  /** The first day `daily_stats` has a count for; null when it is empty. */
  firstDailyStatsDay(): string | null {
    const row = this.db.query<{ day: string | null }, []>(
      `SELECT MIN(day) AS day FROM daily_stats`,
    );
    return row.get()?.day ?? null;
  }

  /** One calendar year of aggregates for Shepherd Wrapped (src/wrapped.ts). */
  wrapped(year: number, now: number): Wrapped {
    return buildWrapped(this.db, year, now);
  }

  // ── prompt A/B enrollment (src/prompt-experiments.ts) ───────────────────────
  /** Record a session's arm. First write wins: a relaunch never re-rolls or re-dates it. */
  enrollPromptExperiment(r: {
    sessionId: string;
    experiment: PromptExperimentId;
    arm: PromptExperimentArm;
    path: PromptExperimentPath;
    enrolledAt: number;
  }): void {
    this.db.run(
      `INSERT OR IGNORE INTO prompt_experiment_arms (sessionId, experiment, arm, path, enrolledAt)
       VALUES (?,?,?,?,?)`,
      [r.sessionId, r.experiment, r.arm, r.path, r.enrolledAt],
    );
  }

  /** The arm a session was enrolled under, or null when it never was. */
  getPromptExperimentArm(
    sessionId: string,
    experiment: PromptExperimentId,
  ): PromptExperimentArm | null {
    const row = this.db
      .query(`SELECT arm FROM prompt_experiment_arms WHERE sessionId = ? AND experiment = ?`)
      .get(sessionId, experiment) as { arm: string } | null;
    return row?.arm === "treatment" || row?.arm === "control" ? row.arm : null;
  }

  /** Drop enrollments older than `beforeTs` (delivery facts' window — they are read together). */
  prunePromptExperimentArms(beforeTs: number): void {
    this.db.run(`DELETE FROM prompt_experiment_arms WHERE enrolledAt < ?`, [beforeTs]);
  }

  // ── judge spend (issue #2369) ────────────────────────────────────────────────
  /** Today's (or any day's) judge spend, or null when nothing was spent that day. */
  getJudgeSpend(day: string): { calls: number; usd: number } | null {
    const row = this.db.query(`SELECT calls, usd FROM judge_spend WHERE day = ?`).get(day) as
      { calls: number; usd: number } | undefined;
    return row ?? null;
  }

  /** Book one completed judge call against `day`. */
  addJudgeSpend(day: string, usd: number): void {
    this.db.run(
      `INSERT INTO judge_spend (day, calls, usd) VALUES (?, 1, ?)
       ON CONFLICT(day) DO UPDATE SET calls = calls + 1, usd = usd + excluded.usd`,
      [day, usd],
    );
  }

  /** Claim the day's single ceiling-reached notice. True exactly once per day, for the caller that
   *  won it — the UPDATE's own WHERE is the latch, so concurrent callers cannot both notify. */
  claimJudgeCeilingNotice(day: string, at: number): boolean {
    this.db.run(`INSERT OR IGNORE INTO judge_spend (day) VALUES (?)`, [day]);
    return (
      this.db.run(`UPDATE judge_spend SET noticeAt = ? WHERE day = ? AND noticeAt IS NULL`, [
        at,
        day,
      ]).changes > 0
    );
  }

  /** Drop day rows older than `beforeDay` (a `YYYY-MM-DD` key, which sorts lexicographically). */
  pruneJudgeSpend(beforeDay: string): number {
    const n = (
      this.db.query(`SELECT COUNT(*) AS c FROM judge_spend WHERE day < ?`).get(beforeDay) as {
        c: number;
      }
    ).c;
    this.db.run(`DELETE FROM judge_spend WHERE day < ?`, [beforeDay]);
    return n;
  }

  // ── blocked-pane backstop log (issue #2375) ──────────────────────────────────
  /** Record one decided backstop episode. Best-effort by contract — the caller swallows a throw
   *  rather than lose a block emit over a log write. */
  addBlockJudgeLog(row: BlockJudgeLogRow): void {
    this.db.run(
      `INSERT INTO block_judge_log
         (id, sessionId, shape, tail, p, delayMs, reason, mode, model, costUsd, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        randomUUID(),
        row.sessionId,
        row.shape,
        row.tail,
        row.p,
        row.delayMs,
        row.reason,
        row.mode,
        row.model,
        row.costUsd,
        row.ts,
      ],
    );
  }

  /** Every logged episode since `sinceTs`, newest first. The offline read the arming gate uses. */
  listBlockJudgeLog(sinceTs: number): BlockJudgeLogRow[] {
    return this.db
      .query(
        `SELECT sessionId, shape, tail, p, delayMs, reason, mode, model, costUsd, ts
           FROM block_judge_log WHERE ts >= ? ORDER BY ts DESC`,
      )
      .all(sinceTs) as BlockJudgeLogRow[];
  }

  /** Drop rows older than `beforeTs`. These carry terminal tails, so retention is shorter than the
   *  spend table's — nothing else ever removes one. */
  pruneBlockJudgeLog(beforeTs: number): number {
    const n = (
      this.db.query(`SELECT COUNT(*) AS c FROM block_judge_log WHERE ts < ?`).get(beforeTs) as {
        c: number;
      }
    ).c;
    this.db.run(`DELETE FROM block_judge_log WHERE ts < ?`, [beforeTs]);
    return n;
  }

  // ── Up Next readiness cache (issue #2535) ────────────────────────────────────
  /** Cached `p` for each hash that has one; misses are simply absent. Chunked so a large Up Next
   *  (200 issues per repo × many repos) never approaches SQLite's bound-parameter limit. */
  getReadiness(hashes: readonly string[]): Map<string, number> {
    const out = new Map<string, number>();
    for (let i = 0; i < hashes.length; i += READINESS_LOOKUP_CHUNK) {
      const chunk = hashes.slice(i, i + READINESS_LOOKUP_CHUNK);
      const rows = this.db
        .query(
          `SELECT hash, p FROM up_next_readiness WHERE hash IN (${chunk.map(() => "?").join(",")})`,
        )
        .all(...chunk) as { hash: string; p: number }[];
      for (const r of rows) out.set(r.hash, r.p);
    }
    return out;
  }

  /** Upsert one score. A rescore of the same hash (same content, same model) just refreshes it. */
  putReadiness(row: ReadinessRow): void {
    this.db.run(
      `INSERT INTO up_next_readiness (hash, p, model, scoredAt) VALUES (?, ?, ?, ?)
       ON CONFLICT(hash) DO UPDATE SET
         p = excluded.p, model = excluded.model, scoredAt = excluded.scoredAt`,
      [row.hash, row.p, row.model, row.scoredAt],
    );
  }

  /** Drop scores taken before `beforeTs`. Returns the count removed. */
  pruneReadiness(beforeTs: number): number {
    return this.db.run(`DELETE FROM up_next_readiness WHERE scoredAt < ?`, [beforeTs]).changes;
  }

  // ── signals ──────────────────────────────────────────────────────────────────
  /** Every message typed into `sessionId` since it was created (the `reply` signals sendSteerTo
   *  records), oldest first. Scoped by the session's repo so the (repoPath, ts) index serves it. */
  listSessionSteers(sessionId: string): { ts: number; payload: string; headSha: string | null }[] {
    const s = this.get(sessionId);
    if (!s) return [];
    return this.db
      .query<{ ts: number; payload: string; headSha: string | null }, [string, string, number]>(
        `SELECT ts, payload, headSha FROM signals
         WHERE repoPath = ? AND sessionId = ? AND kind = 'reply' AND ts >= ?
         ORDER BY ts, rowid`,
      )
      .all(s.repoPath, sessionId, s.createdAt);
  }

  addSignal(input: {
    repoPath: string;
    sessionId: string | null;
    kind: SignalKind;
    payload: string;
    /** The PR head a steer was sent on (#2863); omitted/null when unknown. */
    headSha?: string | null;
    /** A block's category (#4600); omitted/null for every other kind. */
    detail?: string | null;
  }): Signal {
    const sig: Signal = {
      id: randomUUID(),
      repoPath: input.repoPath,
      sessionId: input.sessionId,
      kind: input.kind,
      payload: input.payload,
      ts: Date.now(),
    };
    this.db.run(
      `INSERT INTO signals (id, repoPath, sessionId, kind, payload, ts, headSha, detail)
       VALUES (?,?,?,?,?,?,?,?)`,
      [
        sig.id,
        sig.repoPath,
        sig.sessionId,
        sig.kind,
        sig.payload,
        sig.ts,
        input.headSha ?? null,
        input.detail ?? null,
      ],
    );
    return sig;
  }

  /** Stamp when a signal's operator wait ended (#4600). A later call overwrites: an episode that
   *  flaps back within its window ends at its last clear. */
  resolveSignal(id: string, ts: number): void {
    this.db.run(`UPDATE signals SET resolvedAt = ? WHERE id = ?`, [ts, id]);
  }

  /** The stuck report's rows since `sinceTs` (#4600), newest first, at most `limit`. Payloads are
   *  cut in SQL so a pasted wall of text never reaches the loop: a block keeps its END (the dialog
   *  chrome is at the bottom of the tail), a steer its start. */
  listStuckSignals(sinceTs: number, limit: number): StuckSignalRow[] {
    return this.db
      .query<StuckSignalRow, [number, number]>(
        `SELECT id, sessionId, kind,
           CASE WHEN kind = 'reply' THEN substr(payload, 1, 600) ELSE substr(payload, -2000) END
             AS payload,
           ts, detail, resolvedAt
         FROM signals
         WHERE ts >= ? AND kind IN ('block', 'stall', 'action_request', 'reply')
         ORDER BY ts DESC, rowid DESC LIMIT ?`,
      )
      .all(sinceTs, limit);
  }

  listSignals(repoPath: string, opts?: { sinceTs?: number; limit?: number }): Signal[] {
    const since = opts?.sinceTs ?? 0;
    const limit = opts?.limit ?? 1000;
    const rows = this.db
      .query(
        `SELECT id, repoPath, sessionId, kind, payload, ts FROM signals
         WHERE repoPath = ? AND ts >= ? ORDER BY ts DESC LIMIT ?`,
      )
      .all(repoPath, since, limit) as Signal[];
    return rows;
  }

  /** One session's newest signals, newest first — the Operator Assistant's `herd_status` (#1446). */
  listSessionSignals(sessionId: string, limit: number): Signal[] {
    return this.db
      .query(
        `SELECT id, repoPath, sessionId, kind, payload, ts FROM signals
         WHERE sessionId = ? ORDER BY ts DESC LIMIT ?`,
      )
      .all(sessionId, limit) as Signal[];
  }

  /** One session's agent problem reports the operator has not dismissed, oldest first. */
  listAgentReports(sessionId: string): Signal[] {
    return this.db
      .query(
        `SELECT g.id, g.repoPath, g.sessionId, g.kind, g.payload, g.ts FROM signals g
         JOIN sessions s ON s.id = g.sessionId
         WHERE g.sessionId = ? AND g.kind = 'agent_report'
           AND g.ts > COALESCE(s.agentReportsDismissedAt, 0)
         ORDER BY g.ts, g.rowid`,
      )
      .all(sessionId) as Signal[];
  }

  /** Every session's undismissed agent problem reports, keyed by session id (bootstrap). */
  snapshotAgentReports(): Record<string, Signal[]> {
    const rows = this.db
      .query(
        `SELECT g.id, g.repoPath, g.sessionId, g.kind, g.payload, g.ts FROM signals g
         JOIN sessions s ON s.id = g.sessionId
         WHERE g.kind = 'agent_report' AND s.archivedAt IS NULL
           AND g.ts > COALESCE(s.agentReportsDismissedAt, 0)
         ORDER BY g.sessionId, g.ts, g.rowid`,
      )
      .all() as Signal[];
    const out: Record<string, Signal[]> = {};
    for (const r of rows) (out[r.sessionId as string] ??= []).push(r);
    return out;
  }

  /** Count of ALL agent problem reports a session ever filed (dismissed included) — the cap. */
  countAgentReports(sessionId: string): number {
    const row = this.db
      .query(`SELECT COUNT(*) AS n FROM signals WHERE sessionId = ? AND kind = 'agent_report'`)
      .get(sessionId) as { n: number };
    return row.n;
  }

  /** Hide a session's current agent problem reports from the HUD; later reports show again. */
  dismissAgentReports(sessionId: string, now: number): boolean {
    const res = this.db.run(`UPDATE sessions SET agentReportsDismissedAt = ? WHERE id = ?`, [
      now,
      sessionId,
    ]);
    return res.changes > 0;
  }

  /** In-window signal tally by kind across every repo (#2151 R1's repeat-incident indicator).
   *  `sessions` counts DISTINCT non-null sessionIds, which is what separates one thrashing task
   *  from a class of problem recurring across many. Aggregated in SQL so the read stays bounded
   *  by the number of kinds, not by the signal volume. */
  countSignalsByKind(since: number): { kind: SignalKind; occurrences: number; sessions: number }[] {
    return this.db
      .query(
        `SELECT kind, COUNT(*) AS occurrences, COUNT(DISTINCT sessionId) AS sessions
         FROM signals WHERE ts >= ? GROUP BY kind ORDER BY occurrences DESC, kind ASC`,
      )
      .all(since) as { kind: SignalKind; occurrences: number; sessions: number }[];
  }

  /** Recent signals of ONE kind across EVERY repo, newest first (#2157 evidence).
   *
   *  Global on purpose: the `incident_spike` band is scored by `countSignalsByKind`, which has no
   *  repo dimension. Fetching evidence per-repo instead would hand the diagnosis agent an empty
   *  evidence block for a band breached by signals in some other repo — the exact case it exists
   *  to explain. `limit` bounds the read; the prompt builder caps what it actually embeds. */
  listSignalsByKind(kind: SignalKind, sinceTs: number, limit: number): Signal[] {
    return this.db
      .query(
        `SELECT id, repoPath, sessionId, kind, payload, ts FROM signals
         WHERE kind = ? AND ts >= ? ORDER BY ts DESC, rowid DESC LIMIT ?`,
      )
      .all(kind, sinceTs, limit) as Signal[];
  }

  /** The hosts the egress firewall blocked for `repoPath` (#3922): one row per host, newest block
   *  first, capped at `limit` hosts. One read of (host, session) pairs — the watcher reports a
   *  host at most once per session and caps hosts per session, so the pairs stay few. */
  listEgressBlocks(repoPath: string, limit = 200): EgressBlock[] {
    const pairs = this.db
      .query<{ host: string; sessionId: string | null; n: number; last: number }, [string]>(
        `SELECT payload AS host, sessionId, COUNT(*) AS n, MAX(ts) AS last
         FROM signals WHERE repoPath = ? AND kind = 'egress_drop'
         GROUP BY payload, sessionId ORDER BY last DESC`,
      )
      .all(repoPath);
    const byHost = new Map<string, EgressBlock>();
    for (const p of pairs) {
      let b = byHost.get(p.host);
      if (!b) {
        b = { host: p.host, count: 0, sessions: 0, sessionIds: [], lastSeen: p.last };
        byHost.set(p.host, b);
      }
      b.count += p.n;
      if (p.sessionId === null) continue;
      b.sessions++;
      if (b.sessionIds.length < 5) b.sessionIds.push(p.sessionId);
    }
    return [...byHost.values()].slice(0, limit);
  }

  /** The hosts the egress firewall blocked for ONE session (#4598's dry-run report). */
  listEgressBlocksForSession(sessionId: string): string[] {
    return (
      this.db
        .query<{ host: string }, [string]>(
          `SELECT DISTINCT payload AS host FROM signals
           WHERE sessionId = ? AND kind = 'egress_drop' ORDER BY host`,
        )
        .all(sessionId) as { host: string }[]
    ).map((r) => r.host);
  }

  // ── autonomous-tier dry runs (#4598) ─────────────────────────────────────────

  /** A probe session's `autonomy_probes` row, written in its create transaction. */
  private recordProbe(s: Session, now: number): void {
    if (s.probe) this.insertAutonomyProbe(s.id, s.repoPath, now);
  }

  insertAutonomyProbe(sessionId: string, repoPath: string, startedAt = Date.now()): void {
    this.db.run(`INSERT INTO autonomy_probes (sessionId, repoPath, startedAt) VALUES (?, ?, ?)`, [
      sessionId,
      repoPath,
      startedAt,
    ]);
  }

  /** Store (or overwrite) a probe's report. Returns false for a session that is not a probe. */
  setAutonomyProbeReport(sessionId: string, reportJson: string, at = Date.now()): boolean {
    return (
      this.db.run(`UPDATE autonomy_probes SET reportJson = ?, reportedAt = ? WHERE sessionId = ?`, [
        reportJson,
        at,
        sessionId,
      ]).changes > 0
    );
  }

  /** The repo's most recent probe, or null. */
  latestAutonomyProbe(repoPath: string): AutonomyProbeRow | null {
    return (
      (this.db
        .query(
          `SELECT sessionId, repoPath, startedAt, reportJson, reportedAt FROM autonomy_probes
           WHERE repoPath = ? ORDER BY startedAt DESC, rowid DESC LIMIT 1`,
        )
        .get(repoPath) as AutonomyProbeRow | null) ?? null
    );
  }

  pruneSignals(beforeTs: number): number {
    const n = (
      this.db.query(`SELECT COUNT(*) AS c FROM signals WHERE ts < ?`).get(beforeTs) as { c: number }
    ).c;
    this.db.run(`DELETE FROM signals WHERE ts < ?`, [beforeTs]);
    return n;
  }

  // ── maintain loop (#2157) ────────────────────────────────────────────────────

  /** Record this sweep's reading for a band, replacing the previous one. One row per band key, so
   *  the table is bounded by the band count and needs no retention sweep. */
  upsertMaintainReading(r: BandReading): void {
    this.db.run(
      `INSERT INTO maintain_readings
         (bandKey, bandId, repoPath, subject, tier, value, sampleN, belowMinSample, evaluatedAt)
       VALUES (?,?,?,?,?,?,?,?,?)
       ON CONFLICT(bandKey) DO UPDATE SET
         bandId = excluded.bandId, repoPath = excluded.repoPath, subject = excluded.subject,
         tier = excluded.tier, value = excluded.value, sampleN = excluded.sampleN,
         belowMinSample = excluded.belowMinSample, evaluatedAt = excluded.evaluatedAt`,
      [
        r.key,
        r.bandId,
        r.repoPath,
        r.subject,
        r.tier,
        r.value,
        r.sampleN,
        r.belowMinSample ? 1 : 0,
        r.evaluatedAt,
      ],
    );
  }

  /**
   * Drop every reading whose band key the latest sweep did NOT produce, and return how many went
   * (#2242).
   *
   * `upsertMaintainReading` only ever writes, so a band that stops being evaluated — a kind added
   * to the incident-band exclusion, a repo that no longer exists — would otherwise leave its last
   * reading in the table forever. That is not merely untidy: `listMaintainReadings` orders
   * `tier DESC`, so a retired tier-2 row pins itself to the top of the Delivery lens band card at
   * a frozen `evaluatedAt`, and the exclusion that retired it looks inert to the operator.
   *
   * An EMPTY `keepKeys` deletes nothing. A sweep always produces at least the global bands, so an
   * empty set means the caller has no measurement rather than a measurement of nothing — wiping
   * the table on it would turn a degraded gather into data loss.
   */
  pruneMaintainReadings(keepKeys: readonly string[]): number {
    if (keepKeys.length === 0) return 0;
    const placeholders = keepKeys.map(() => "?").join(",");
    return this.db.run(`DELETE FROM maintain_readings WHERE bandKey NOT IN (${placeholders})`, [
      ...keepKeys,
    ]).changes;
  }

  /** Every band's latest reading, most severe first then most recent. */
  listMaintainReadings(): BandReading[] {
    const rows = this.db
      .query(
        `SELECT bandKey, bandId, repoPath, subject, tier, value, sampleN, belowMinSample, evaluatedAt
         FROM maintain_readings ORDER BY tier DESC, evaluatedAt DESC, bandKey ASC`,
      )
      .all() as Array<
      Omit<BandReading, "key" | "belowMinSample"> & {
        bandKey: string;
        belowMinSample: number;
      }
    >;
    return rows.map(({ bandKey, belowMinSample, ...rest }) => ({
      ...rest,
      key: bandKey,
      belowMinSample: belowMinSample === 1,
    }));
  }

  /** Persist a steering report, then drop all but the newest {@link STEERING_REPORTS_KEPT}. */
  insertSteeringReport(r: SteeringReport): void {
    const body = { sample: r.sample, sessions: r.sessions, labels: r.labels, tables: r.tables };
    this.db.run(
      `INSERT OR REPLACE INTO steering_reports
         (id, createdAt, windowStart, windowEnd, trigger, status, error, model, report)
       VALUES (?,?,?,?,?,?,?,?,?)`,
      [
        r.id,
        r.createdAt,
        r.windowStart,
        r.windowEnd,
        r.trigger,
        r.status,
        r.error,
        r.model,
        JSON.stringify(body),
      ],
    );
    this.db.run(
      `DELETE FROM steering_reports WHERE id NOT IN
         (SELECT id FROM steering_reports ORDER BY createdAt DESC, rowid DESC LIMIT ?)`,
      [STEERING_REPORTS_KEPT],
    );
  }

  /** The newest steering report (of `trigger`, when given), or null when there is none. */
  latestSteeringReport(trigger?: SteeringReport["trigger"]): SteeringReport | null {
    return this.listSteeringReports(trigger, 1)[0] ?? null;
  }

  /** Stored steering reports (of `trigger`, when given), newest first (#4176 trend). */
  listSteeringReports(
    trigger?: SteeringReport["trigger"],
    limit = STEERING_REPORTS_KEPT,
  ): SteeringReport[] {
    const rows = this.db
      .query(
        `SELECT * FROM steering_reports WHERE (?1 IS NULL OR trigger = ?1)
         ORDER BY createdAt DESC, rowid DESC LIMIT ?2`,
      )
      .all(trigger ?? null, limit) as SteeringReportRow[];
    return rows.map(hydrateSteeringReport);
  }

  /** Persist a stuck report, then drop all but the newest {@link STUCK_REPORTS_KEPT}. */
  insertStuckReport(r: StuckReport): void {
    this.db.run(
      `INSERT OR REPLACE INTO stuck_reports
         (id, createdAt, windowStart, windowEnd, trigger, status, error, steerError, model, report)
       VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [
        r.id,
        r.createdAt,
        r.windowStart,
        r.windowEnd,
        r.trigger,
        r.status,
        r.error,
        r.steerError,
        r.model,
        r.body ? JSON.stringify(r.body) : null,
      ],
    );
    this.db.run(
      `DELETE FROM stuck_reports WHERE id NOT IN
         (SELECT id FROM stuck_reports ORDER BY createdAt DESC, rowid DESC LIMIT ?)`,
      [STUCK_REPORTS_KEPT],
    );
  }

  /** The newest stuck report (of `trigger`, when given), or null when there is none. */
  latestStuckReport(trigger?: StuckReport["trigger"]): StuckReport | null {
    const row = this.db
      .query(
        `SELECT * FROM stuck_reports WHERE (?1 IS NULL OR trigger = ?1)
         ORDER BY createdAt DESC, rowid DESC LIMIT 1`,
      )
      .get(trigger ?? null) as StuckReportRow | null;
    return row ? hydrateStuckReport(row) : null;
  }

  insertMaintainRun(run: MaintainRun): void {
    this.db.run(
      `INSERT INTO maintain_runs
         (id, bandKey, bandId, tier, value, worktreePath, agentName, spawnSessionId,
          spawnedAt, completedAt, outcome, issueNumber, issueUrl)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        run.id,
        run.bandKey,
        run.bandId,
        run.tier,
        run.value,
        run.worktreePath,
        run.agentName,
        run.spawnSessionId,
        run.spawnedAt,
        run.completedAt,
        run.outcome,
        run.issueNumber,
        run.issueUrl,
      ],
    );
  }

  /** Close out a run. Guarded on `completedAt IS NULL` so a late finalize can never overwrite an
   *  outcome an earlier one already settled (the restart-adoption path can race its own timeout). */
  finishMaintainRun(
    id: string,
    o: { outcome: MaintainOutcome; completedAt: number; issueNumber?: number; issueUrl?: string },
  ): void {
    this.db.run(
      `UPDATE maintain_runs SET outcome = ?, completedAt = ?, issueNumber = ?, issueUrl = ?
         WHERE id = ? AND completedAt IS NULL`,
      [o.outcome, o.completedAt, o.issueNumber ?? null, o.issueUrl ?? null, id],
    );
  }

  /** Runs that never completed — the restart-adoption set. */
  listInflightMaintainRuns(): MaintainRun[] {
    return this.db
      .query(`SELECT * FROM maintain_runs WHERE completedAt IS NULL ORDER BY spawnedAt`)
      .all() as MaintainRun[];
  }

  /** Most recent COMPLETED run for a band, whatever its outcome and whether or not it filed. This
   *  is the cooldown anchor: observe mode files nothing, so anchoring on a filed issue would leave
   *  a persistent breach with no anchor and re-spawn a diagnosis every sweep. */
  lastCompletedMaintainRun(bandKey: string): MaintainRun | null {
    return (this.db
      .query(
        `SELECT * FROM maintain_runs WHERE bandKey = ? AND completedAt IS NOT NULL
         ORDER BY completedAt DESC LIMIT 1`,
      )
      .get(bandKey) ?? null) as MaintainRun | null;
  }

  /** Newest runs, for the Delivery lens's band card. */
  listMaintainRuns(limit: number): MaintainRun[] {
    return this.db
      .query(`SELECT * FROM maintain_runs ORDER BY spawnedAt DESC LIMIT ?`)
      .all(limit) as MaintainRun[];
  }

  /** Drop diagnosis-run rows older than `beforeTs`. Its own retention sweep, like reviewer_spawns.
   *  In-flight rows (completedAt IS NULL) are never dropped — they are the adoption set. */
  pruneMaintainRuns(beforeTs: number): number {
    const n = (
      this.db
        .query(
          `SELECT COUNT(*) AS c FROM maintain_runs WHERE spawnedAt < ? AND completedAt IS NOT NULL`,
        )
        .get(beforeTs) as { c: number }
    ).c;
    this.db.run(`DELETE FROM maintain_runs WHERE spawnedAt < ? AND completedAt IS NOT NULL`, [
      beforeTs,
    ]);
    return n;
  }

  /**
   * Delete archived sessions beyond the retention window — those older than `maxAgeMs`
   * OR ranked past the newest `keepNewest` (global, union: whichever evicts first). Only
   * `status = 'archived'` rows are eligible; live sessions are never touched, and neither is one
   * that still owes post-merge steps: its Owed card must be able to bring it back. Each victim's
   * `reviews` row is cascaded in the same transaction so it can't orphan. `signals` are left
   * to their own prune. Age and rank both key off COALESCE(archivedAt, updatedAt, createdAt)
   * so legacy archived rows predating the `archivedAt` column still sort/expire correctly.
   * Returns the number of sessions removed.
   */
  pruneArchivedSessions(opts: { maxAgeMs: number; keepNewest: number }): number {
    const cutoff = Date.now() - opts.maxAgeMs;
    const rank = `COALESCE(archivedAt, updatedAt, createdAt)`;
    // Victim set expressed as a predicate (re-used by the count + both deletes) rather
    // than a bound id list — a large first sweep could otherwise exceed SQLite's 32766
    // bound-parameter cap. Each use carries the same two params (cutoff, keepNewest).
    const victims = `status = 'archived' AND NOT ${OWES_STEPS_SQL} AND (
        ${rank} < ?
        OR id NOT IN (
          SELECT id FROM sessions WHERE status = 'archived' ORDER BY ${rank} DESC LIMIT ?
        )
      )`;
    const params = [cutoff, opts.keepNewest];
    return this.db.transaction(() => {
      const n = (
        this.db.query(`SELECT COUNT(*) AS c FROM sessions WHERE ${victims}`).get(...params) as {
          c: number;
        }
      ).c;
      if (n === 0) return 0;
      // reviews first (keyed by sessionId) so the cascade can't orphan; the sessions
      // subquery still resolves the same set afterward (deleting reviews doesn't touch it).
      this.db.run(
        `DELETE FROM reviews WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(
        `DELETE FROM build_queue_steps WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(
        `DELETE FROM build_queue_state WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(
        `DELETE FROM plan_gates WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(
        `DELETE FROM plan_revisions WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(
        `DELETE FROM spawn_notices WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(
        `DELETE FROM issue_log WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(
        `DELETE FROM recaps WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(
        `DELETE FROM session_prompt_budget WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(
        `DELETE FROM task_amendments WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(
        `DELETE FROM lasting_constraints WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(
        `DELETE FROM base_notices WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      // NOTE: post_merge_steps is INTENTIONALLY NOT cascaded here (#1061) — owed manual steps must
      // outlive the archived session AND this prune. Its display fields are denormalized so it
      // renders fine once the sessions row below is gone. The same holds for delivery_facts
      // (#2151 R1): outliving this prune is its whole purpose, so a merged task keeps counting
      // toward the delivery metrics after its sessions row is gone. Don't "tidy" either into
      // this cascade.
      this.db.run(
        `DELETE FROM provider_handoffs WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      // #4144: review_feedback outlives archive (a restore must not resend handled items) and
      // goes with the sessions row here.
      this.db.run(
        `DELETE FROM review_feedback WHERE sessionId IN (SELECT id FROM sessions WHERE ${victims})`,
        params,
      );
      this.db.run(`DELETE FROM sessions WHERE ${victims}`, params);
      return n;
    })();
  }

  /** Clean terminals used to be created `running` and nothing ever moved them, so they read as
   *  working forever and never showed under the Ready lens. They now start idle (see
   *  initialStatus); this brings rows from before that change along. Every boot, idempotent:
   *  no path sets a clean terminal back to running (resume/relaunch refuse it, the poller skips it). */
  private normalizeCleanTerminalStatus(): void {
    this.db.run(`UPDATE sessions SET status = 'idle' WHERE terminal = 1 AND status = 'running'`);
  }

  // migrate reviews that predate the auto-address loop columns
  // migrate older DBs that predate later sessions columns
  private migrateSessionColumns(): void {
    const cols = this.db.query(`PRAGMA table_info(sessions)`).all() as { name: string }[];
    const add = (name: string, ddl: string) => {
      if (!cols.some((c) => c.name === name)) this.db.run(`ALTER TABLE sessions ADD COLUMN ${ddl}`);
    };
    add("model", `model TEXT`);
    // Agent problem reports (`agent_report` signals) at or before this are dismissed in the HUD.
    add("agentReportsDismissedAt", `agentReportsDismissedAt INTEGER`);
    add("effort", `effort TEXT`);
    // Observed runtime identity (#1823) — what the agent ACTUALLY ran, read out of its
    // transcript/rollout by the poller. Distinct from `model`/`effort` above, which are what the
    // operator CONFIGURED and are NULL whenever they left the pickers on default. Nullable with no
    // default: NULL means "not observed", never "default". Deliberately absent from `COLS`/`create()`
    // — nothing is known at insert time.
    add("runtimeModel", `runtimeModel TEXT`);
    add("runtimeEffort", `runtimeEffort TEXT`);
    add("codexSpeed", `codexSpeed TEXT`);
    add("codexSpeedLaunchJson", `codexSpeedLaunchJson TEXT`);
    add("codexSpeedObservedJson", `codexSpeedObservedJson TEXT`);
    add("codexStandardBlocked", `codexStandardBlocked INTEGER NOT NULL DEFAULT 0`);
    // Claude Code `/goal` (#2596): held until Go / active in the transcript. Written after create.
    add("goalCondition", `goalCondition TEXT`);
    add("goalState", `goalState TEXT`);
    // Execution-phase effort selection + the tier in force (#3434). A pre-existing row's agent
    // runs at its spawn effort, so `activeEffort` backfills from `effort` once.
    add("executionEffort", `executionEffort TEXT`);
    if (!cols.some((c) => c.name === "activeEffort")) {
      this.db.run(`ALTER TABLE sessions ADD COLUMN activeEffort TEXT`);
      this.db.run(`UPDATE sessions SET activeEffort = effort`);
    }
    // Cold-resume reading (#2042) — what the NEXT turn into this session will cost, measured by the
    // poller at the moment the session parks and cleared the moment it resumes. Like the runtime
    // identity above, nullable with no default and absent from `COLS`/`create()`: nothing is known
    // at insert time. NULL means "not parked with a usable reading", never a cost of zero.
    add("contextTokens", `contextTokens INTEGER`);
    add("coldResumeAt", `coldResumeAt INTEGER`);
    add("resumeCostUnits", `resumeCostUnits REAL`);
    add("claudeSessionId", `claudeSessionId TEXT NOT NULL DEFAULT ''`);
    add("providerSessionId", `providerSessionId TEXT NOT NULL DEFAULT ''`);
    add("codexLaunchId", `codexLaunchId TEXT NOT NULL DEFAULT ''`);
    add("agentProvider", `agentProvider TEXT NOT NULL DEFAULT 'claude'`);
    add("readyToMerge", `readyToMerge INTEGER NOT NULL DEFAULT 0`);
    // nullable: NULL = inherit repo default, 0/1 = explicit per-session override
    add("autopilotEnabled", `autopilotEnabled INTEGER`);
    add("autopilotStepCount", `autopilotStepCount INTEGER NOT NULL DEFAULT 0`);
    add("autopilotPaused", `autopilotPaused INTEGER NOT NULL DEFAULT 0`);
    add("autopilotComplete", `autopilotComplete INTEGER NOT NULL DEFAULT 0`);
    add("autopilotQuestion", `autopilotQuestion TEXT`);
    add("completionRepromptCount", `completionRepromptCount INTEGER NOT NULL DEFAULT 0`);
    // nullable: NULL = inherit / gate off, 0/1 = explicit per-session override
    add("planGateEnabled", `planGateEnabled INTEGER`);
    add("planPhase", `planPhase TEXT`);
    add("autoMergeEnabled", `autoMergeEnabled INTEGER`);
    add("autoMergeRebaseCount", `autoMergeRebaseCount INTEGER NOT NULL DEFAULT 0`);
    add("autoMergeRebaseHead", `autoMergeRebaseHead TEXT`);
    add("autoMergeRebaseSteeredAt", `autoMergeRebaseSteeredAt INTEGER`);
    add("auto", `auto INTEGER NOT NULL DEFAULT 0`);
    add("issueNumber", `issueNumber INTEGER`);
    // Epic-child identity (#2067): the epic parent issue number, stamped at spawn. Nullable with no
    // default — legacy rows migrate to NULL, which the shared predicate reads as "unknown" and
    // answers from the base-branch name instead, so in-flight epics survive the deploy.
    add("epicParent", `epicParent INTEGER`);
    // Incremental-landing epic parent (#3191): NOT an epic-child identity (see Session). Nullable.
    add("incrementalEpicParent", `incrementalEpicParent INTEGER`);
    // #3469: the operator schedule whose firing spawned this session. Nullable, no default.
    add("scheduleId", `scheduleId TEXT`);
    // #3245: a session routed to the repo its ticket targets keeps issueNumber NULL and links its
    // issue here; misroutedTarget flags a session running outside its ticket's target repo.
    add("homeIssueRepoPath", `homeIssueRepoPath TEXT`);
    add("homeIssueNumber", `homeIssueNumber INTEGER`);
    add("misroutedTarget", `misroutedTarget TEXT`);
    // sandbox badge/banner: applied profile (nullable for legacy rows) + degrade flag.
    add("sandboxApplied", `sandboxApplied TEXT`);
    add("sandboxDegraded", `sandboxDegraded INTEGER NOT NULL DEFAULT 0`);
    // egress firewall: applied flag + degrade flag (legacy rows default false/false).
    add("egressApplied", `egressApplied INTEGER NOT NULL DEFAULT 0`);
    add("egressDegraded", `egressDegraded INTEGER NOT NULL DEFAULT 0`);
    add("mergingSince", `mergingSince INTEGER`);
    add("mergingTrainId", `mergingTrainId TEXT`);
    // research task kind: default 0 (false) for pre-existing rows.
    add("research", `research INTEGER NOT NULL DEFAULT 0`);
    // epic-authoring task kind: default 0 (false) for pre-existing rows.
    add("epicAuthoring", `epicAuthoring INTEGER NOT NULL DEFAULT 0`);
    // epic-landing-PR repair task kind: default 0 (false) for pre-existing rows.
    add("landingRepair", `landingRepair INTEGER NOT NULL DEFAULT 0`);
    // plain task kind (agent without guards): default 0 (false) for pre-existing rows.
    add("plain", `plain INTEGER NOT NULL DEFAULT 0`);
    // bootstrap task kind (#3109): the resolved House Stack its directive pins; null on every
    // other row, so `bootstrap` is derived from presence (see READ_COLS).
    add("bootstrapStackJson", `bootstrapStackJson TEXT`);
    // bootstrap phase (#3110): 1 = P1+P2, 3 = P3 gap sweep; null on every non-bootstrap row.
    add("bootstrapPhase", `bootstrapPhase INTEGER`);
    // clean-terminal task kind (bare shell in the main checkout): default 0 for pre-existing rows.
    add("terminal", `terminal INTEGER NOT NULL DEFAULT 0`);
    // clean-terminal pane target (pane-direct, no agent): tab to close on decommission + the
    // socket-transport attach pane. Nullable — null on every non-terminal row.
    add("terminalTabId", `terminalTabId TEXT`);
    add("terminalPaneId", `terminalPaneId TEXT`);
    // Operator Assistant kind (#1446): Shepherd's own diagnostic session. Default 0 for every
    // pre-existing row.
    add("operatorAssistant", `operatorAssistant INTEGER NOT NULL DEFAULT 0`);
    // A repo-scoped Operator Assistant's repo; null = the global one (and on every other row).
    add("assistantRepo", `assistantRepo TEXT`);
    add("mergeTrainPrs", `mergeTrainPrs TEXT`);
    add("mergingPrNumber", `mergingPrNumber INTEGER`);
    // halt detection: reason + timestamp; nullable, no default (null = not halted).
    add("haltReason", `haltReason TEXT`);
    add("haltedAt", `haltedAt INTEGER`);
    // manual operator steps (#1059): detected carrier steps (JSON ManualStep[]) + the epoch the
    // operator acknowledged them. manualStepsAckedAt is written by P2; the column lands here so P2
    // is purely additive. Both nullable: absence = no detection ran / not yet acknowledged.
    add("manualStepsJson", `manualStepsJson TEXT`);
    add("manualStepsAckedAt", `manualStepsAckedAt INTEGER`);
    // comparison experiments: group id + role (variant|comparison). Both nullable; legacy
    // rows default to null (not part of any experiment).
    add("experimentId", `experimentId TEXT`);
    add("experimentRole", `experimentRole TEXT`);
    // Poller/reconcile-immune spawn-identity markers (herdr-restart account-loss detection):
    // the terminalId of the pane Shepherd itself last spawned on the owning account, and that
    // account's CLAUDE_CONFIG_DIR. Both nullable; written only via setSpawnIdentity.
    add("spawnTerminalId", `spawnTerminalId TEXT`);
    add("spawnAccountDir", `spawnAccountDir TEXT`);
    // The claude.ai-connector setting the live agent was spawned with (written only via
    // setClaudeAiConnectors). Nullable, no default: null reads as "spawned with connectors off".
    add("claudeAiConnectors", `claudeAiConnectors INTEGER`);
    // The ingress-key stamp (#3341) the live Claude agent was spawned/resumed with (written only via
    // setIngressStamp). Nullable: null = spawned before the stamp existed.
    add("ingressStamp", `ingressStamp TEXT`);
    // Operator shelve flag (written only via setShelved).
    add("shelved", `shelved INTEGER NOT NULL DEFAULT 0`);
    // #4293: the operator turned Claude's Artifact tool back on for this session (written only via
    // setArtifactEnabled); every later resume keeps it off the trim's deny list.
    add("artifactEnabled", `artifactEnabled INTEGER NOT NULL DEFAULT 0`);
    add("usagePauseJson", `usagePauseJson TEXT`);
    // #4119: the opt-in gh permissions the operator granted this session (JSON GhGrant[]); null =
    // none. Written only via setGhGrants; the audit trail lives in gh_grant_log.
    add("ghGrantsJson", `ghGrantsJson TEXT`);
    // Repos the operator let this session read (JSON SharedRepoGrant[]); null = none.
    add("sharedRepoGrantsJson", `sharedRepoGrantsJson TEXT`);
    // #3875: the artifacts the agent published (JSON SessionArtifact[]), written only via
    // setSessionArtifacts. Nullable: NULL reads as none.
    add("artifactsJson", `artifactsJson TEXT`);
    // #3877: the newest artifact-row hide stamp issued, written only via setSessionArtifacts.
    add("artifactsHideMark", `artifactsHideMark INTEGER`);
    // #4587: the PR head the operator signed protected-path changes off for; written only via
    // signOffProtectedPaths.
    add("protectedPathsSignoffHead", `protectedPathsSignoffHead TEXT`);
    add("scheduleBudgetJson", `scheduleBudgetJson TEXT`);
    add("scheduleBudgetEnded", `scheduleBudgetEnded INTEGER NOT NULL DEFAULT 0`);
    add("usagePauseOptOut", `usagePauseOptOut INTEGER NOT NULL DEFAULT 0`);
    add("launchMetadataJson", `launchMetadataJson TEXT`);
    add("archiveReason", `archiveReason TEXT`);
    // The commit the worktree was actually created from (#2761). Nullable, no default: legacy rows
    // never recorded one, and NULL means "unknown", never "no base".
    add("baseCommit", `baseCommit TEXT`);
    add("researchStartedAt", `researchStartedAt INTEGER`);
    add("researchStartHead", `researchStartHead TEXT`);
    add("researchResultUrl", `researchResultUrl TEXT`);
    add("researchIssuePublication", `researchIssuePublication TEXT`);
    // The PR a session had when it was archived (#3892), for the Done list's "Open PR": `archive()`
    // copies it from the git cache it deletes. Not in `READ_COLS`; read through `archivedPrs`.
    add("archivedPrNumber", `archivedPrNumber INTEGER`);
    add("archivedPrUrl", `archivedPrUrl TEXT`);
    // Settled clock (#1156): when the session last stopped working. Written ONLY by `update()`
    // (which derives it from the status transition) and `setSettledAt`. Nullable — null means
    // "never settled", never "settled at epoch 0".
    //
    // The backfill runs exactly once, in the same branch that creates the column, and seeds rows
    // already sitting in a settled status from `updatedAt`. It CANNOT live outside that branch: a
    // later boot would re-seed a row whose clock was deliberately cleared. `updatedAt` is a weak
    // proxy (boot reconcile rewrites `done` rows and bumps it), so in practice this dates an
    // existing backlog to roughly the last restart rather than to when it truly settled — a
    // one-time imprecision that costs the operator one grace window, and the only evidence the DB
    // actually holds.
    if (!cols.some((c) => c.name === "settledAt")) {
      this.db.run(`ALTER TABLE sessions ADD COLUMN settledAt INTEGER`);
      this.db.run(
        `UPDATE sessions SET settledAt = updatedAt WHERE status IN ('idle','done') AND settledAt IS NULL`,
      );
    }
    // Durable one-clean-terminal-per-repo invariant. Partial: only LIVE terminal rows count, so
    // archiving frees the slot. Created here (after the column adds above) so the terminal
    // column exists on legacy DBs before the index references it.
    this.db.run(
      `CREATE UNIQUE INDEX IF NOT EXISTS sessions_terminal_singleton
         ON sessions (repoPath) WHERE terminal = 1 AND archivedAt IS NULL`,
    );
    // At most one live Operator Assistant per scope (#1446): one global (assistantRepo NULL, folded
    // to '' so NULLs collide) plus one per repo. The same partial-index shape as the terminal
    // singleton above: archiving (New conversation, close) frees the slot. Replaces the old
    // install-wide singleton, which a legacy DB still carries.
    this.db.run(`DROP INDEX IF EXISTS sessions_operator_assistant_singleton`);
    this.db.run(
      `CREATE UNIQUE INDEX IF NOT EXISTS sessions_operator_assistant_scope
         ON sessions (COALESCE(assistantRepo, '')) WHERE operatorAssistant = 1 AND archivedAt IS NULL`,
    );
    // Pre-spawn reservation lease for clean-terminal creates (heartbeat-renewed; see
    // claimTerminalRepo). Its own table so a reservation never surfaces as a session row.
    this.db.run(`CREATE TABLE IF NOT EXISTS terminal_claims (
      repoPath TEXT PRIMARY KEY,
      sessionId TEXT NOT NULL,
      renewedAt INTEGER NOT NULL)`);
  }

  // Migrate build_queue_steps from the legacy global `PRIMARY KEY (id)` to the composite
  // `PRIMARY KEY (sessionId, id)`. SQLite can't ALTER a primary key, so this rebuilds the table
  // once. Detect the legacy shape via PRAGMA (the `id` column carries pk=1 while `sessionId`
  // carries pk=0); a table already on the composite PK reports sessionId with pk>0 and is skipped.
  // Idempotent + transactional; existing ids are globally-unique UUIDs, so they migrate trivially.
  private migrateBuildQueueStepsPk(): void {
    const cols = this.db.query(`PRAGMA table_info(build_queue_steps)`).all() as {
      name: string;
      pk: number;
    }[];
    const sessionIdInPk = cols.some((c) => c.name === "sessionId" && c.pk > 0);
    if (sessionIdInPk) return; // already composite (or freshly created above)
    this.db.transaction(() => {
      this.db.run(`CREATE TABLE build_queue_steps_new (
        id TEXT NOT NULL, sessionId TEXT NOT NULL, position INTEGER NOT NULL,
        title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL,
        PRIMARY KEY (sessionId, id))`);
      this.db.run(
        `INSERT INTO build_queue_steps_new (id, sessionId, position, title, detail, status, createdAt, updatedAt)
         SELECT id, sessionId, position, title, detail, status, createdAt, updatedAt FROM build_queue_steps`,
      );
      this.db.run(`DROP TABLE build_queue_steps`);
      this.db.run(`ALTER TABLE build_queue_steps_new RENAME TO build_queue_steps`);
    })();
  }

  /** Add columns to held_tasks that postdate the original schema (existing rows default
   *  to 'usage' — they were all usage-gate holds before capacity-hold support was added). */
  private migrateHeldTaskColumns(): void {
    const cols = this.db.query(`PRAGMA table_info(held_tasks)`).all() as { name: string }[];
    if (!cols.some((c) => c.name === "reason")) {
      this.db.run(`ALTER TABLE held_tasks ADD COLUMN reason TEXT NOT NULL DEFAULT 'usage'`);
    }
  }

  /** Retire the learnings feature's storage (#3139). Before dropping, the active rules (incl.
   *  auto-trials) are dumped once to `learnings-export-<ts>.json` beside a file-backed DB so useful
   *  ones can be hand-copied into CLAUDE.md. Gated on the `learnings` table, so a fresh or
   *  already-retired DB issues no writes. A failed export logs and skips the drop for this boot —
   *  the next boot retries — so the rules are never discarded without their dump. */
  private retireLearnings(dbPath: string): void {
    const exists = this.db
      .query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'learnings'`)
      .get();
    if (exists) {
      const active = this.db
        .query(`SELECT * FROM learnings WHERE status = 'active' ORDER BY rowid`)
        .all();
      if (active.length > 0 && dbPath !== ":memory:") {
        const file = join(dirname(dbPath), `learnings-export-${Date.now()}.json`);
        try {
          writeFileSync(file, JSON.stringify(active, null, 2) + "\n", { mode: 0o600 });
          console.log(`[store] exported ${active.length} active learning(s) to ${file}`);
        } catch (err) {
          console.warn(`[store] learnings export failed, keeping the tables this boot:`, err);
          return;
        }
      }
      for (const table of [
        "learnings",
        "session_injected_learnings",
        "learning_relevance",
        "learning_prune_tombstones",
        "learning_merge_suggestions",
      ])
        this.db.run(`DROP TABLE IF EXISTS ${table}`);
      this.db.run(
        `DELETE FROM settings WHERE key LIKE 'learnings:%' OR key LIKE 'distiller:%' OR key IN (
           'distillerIntervalDays', 'houseRuleRelevance',
           'distillerCli', 'distillerModel', 'distillerEffort',
           'optimizerCli', 'optimizerModel', 'optimizerEffort',
           'mergeSuggestCli', 'mergeSuggestModel', 'mergeSuggestEffort')`,
      );
    }
    const cols = this.db.query(`PRAGMA table_info(repo_config)`).all() as { name: string }[];
    for (const col of ["learningsEnabled", "autoOptimizeFlagged"])
      if (cols.some((c) => c.name === col))
        this.db.run(`ALTER TABLE repo_config DROP COLUMN ${col}`);
  }

  // Telemetry removed: drop its orphaned settings rows.
  private retireTelemetry(): void {
    this.db.run(`DELETE FROM settings WHERE key IN ('telemetryConsent', 'telemetryHealth')`);
  }

  // migrate repo_config that predates these opt-in columns. auto-address defaults
  // OFF (the spendier loop — existing repos opt in explicitly).
  private migrateRepoConfigColumns(): void {
    const cols = this.db.query(`PRAGMA table_info(repo_config)`).all() as { name: string }[];
    const add = (name: string, ddl: string) => {
      if (!cols.some((c) => c.name === name))
        this.db.run(`ALTER TABLE repo_config ADD COLUMN ${ddl}`);
    };
    add("autoAddressEnabled", `autoAddressEnabled INTEGER NOT NULL DEFAULT 0`);
    add("criticAllPrs", `criticAllPrs INTEGER NOT NULL DEFAULT 0`);
    // #1824: named Fowler code-smell lens for the session critic. Default OFF — experimental
    // trial, extra tokens/round; non-blocking (body section, never findings).
    add("criticSmellLensEnabled", `criticSmellLensEnabled INTEGER NOT NULL DEFAULT 0`);
    // #4147: Claude Code Review stands in for the critic. Default OFF.
    add("claudeReviewSkipsCritic", `claudeReviewSkipsCritic INTEGER NOT NULL DEFAULT 0`);
    add("autopilotEnabled", `autopilotEnabled INTEGER NOT NULL DEFAULT 0`);
    add("planGateEnabled", `planGateEnabled INTEGER NOT NULL DEFAULT 0`);
    add("autoDrainEnabled", `autoDrainEnabled INTEGER NOT NULL DEFAULT 0`);
    add("autoMergeEnabled", `autoMergeEnabled INTEGER NOT NULL DEFAULT 0`);
    add("buildQueueEnabled", `buildQueueEnabled INTEGER NOT NULL DEFAULT 0`);
    add("maxAuto", `maxAuto INTEGER NOT NULL DEFAULT 1`);
    add("autoLabel", `autoLabel TEXT NOT NULL DEFAULT 'shepherd:auto'`);
    add("priorityLabels", `priorityLabels TEXT NOT NULL DEFAULT '[]'`);
    add("usageCeilingPct", `usageCeilingPct INTEGER NOT NULL DEFAULT 80`);
    add("draftMode", `draftMode INTEGER NOT NULL DEFAULT 0`);
    add("signoffAuthority", `signoffAuthority TEXT NOT NULL DEFAULT 'human'`);
    // #4586: a row written without a profile follows the global default. Rows that predate the
    // column keep the unconfined tier they ran with, so the upgrade flips no existing repo.
    if (!cols.some((c) => c.name === "sandboxProfile")) {
      this.db.run(
        `ALTER TABLE repo_config ADD COLUMN sandboxProfile TEXT NOT NULL DEFAULT 'inherit'`,
      );
      this.db.run(`UPDATE repo_config SET sandboxProfile = 'trusted'`);
    }
    // #3441: per-repo coding CLI; 'inherit' follows the global defaultAgentProvider.
    add("agentProvider", `agentProvider TEXT NOT NULL DEFAULT 'inherit'`);
    add("defaultModel", `defaultModel TEXT NOT NULL DEFAULT 'inherit'`);
    add("defaultEffort", `defaultEffort TEXT NOT NULL DEFAULT 'inherit'`);
    add("defaultExecutionEffort", `defaultExecutionEffort TEXT NOT NULL DEFAULT 'inherit'`);
    // per-repo egress extra-hosts: JSON-encoded string array (nullable, default []).
    add("egressExtraHosts", `egressExtraHosts TEXT`);
    // standard allowed hosts: 'inherit' (null) | 'on' | 'off'; inherit follows egressStandardDefault.
    add("egressIncludeStandard", `egressIncludeStandard TEXT`);
    // per-repo mode: 'forge' (GitHub-backed, default) or 'lightweight' (local-only).
    add("repoMode", `repoMode TEXT NOT NULL DEFAULT 'forge'`);
    // #1061: open a GitHub tracking issue for manual operator steps on merge. Default OFF —
    // outbound write gated behind explicit per-repo opt-in (house rule).
    add("manualStepsIssueEnabled", `manualStepsIssueEnabled INTEGER NOT NULL DEFAULT 0`);
    // default OFF — opt-in; pre-warm epic landing CI via an early draft landing PR (#1664)
    add("preWarmEpicLandingCi", `preWarmEpicLandingCi INTEGER NOT NULL DEFAULT 0`);
    // default OFF — opt-in; auto-release an orphaned claim blocking a running epic (#4025)
    add("epicClaimAutoRelease", `epicClaimAutoRelease INTEGER NOT NULL DEFAULT 0`);
    // default OFF — opt-in; no rebase/CI-fix steers while Claude's PR Steward watches (#4146)
    add("claudeShipStewardDefer", `claudeShipStewardDefer INTEGER NOT NULL DEFAULT 0`);
    // default OFF — opt-in; let autonomous merges land in a repo with no CI (#3104)
    add("mergeWithoutCi", `mergeWithoutCi INTEGER NOT NULL DEFAULT 0`);
    // default OFF — opt-in; stack epic children onto their predecessor's PR branch (#2069)
    add("epicStacksEnabled", `epicStacksEnabled INTEGER NOT NULL DEFAULT 0`);
    add("labelDrainAlongsideEpics", `labelDrainAlongsideEpics INTEGER NOT NULL DEFAULT 0`);
    // default OFF — opt-in; per-repo Shared Browser (agents can read every login in its profile)
    add("sharedBrowserEnabled", `sharedBrowserEnabled INTEGER NOT NULL DEFAULT 0`);
    // #2883: hosts an autonomous Browser Attach may reach; JSON string array (nullable, default []).
    add("browserAllowedHosts", `browserAllowedHosts TEXT`);
    // default OFF — opt-in; let this repo's Claude sessions load the claude.ai account connectors
    add("claudeAiConnectorsEnabled", `claudeAiConnectorsEnabled INTEGER NOT NULL DEFAULT 0`);
    // Hidden from the Backlog repos panel (list-only declutter). Default OFF.
    add("hidden", `hidden INTEGER NOT NULL DEFAULT 0`);
    // Pinned to the top of the Backlog repos panel (list-only ordering). Default OFF.
    add("pinned", `pinned INTEGER NOT NULL DEFAULT 0`);
    // Local preview launcher metadata. Nullable: absent until first successful script setup.
    add("previewStartScript", `previewStartScript TEXT`);
    add("previewStartCommand", `previewStartCommand TEXT`);
    // #4583: stop-gate check command; NULL = scripts/check.sh fallback.
    add("checkCommand", `checkCommand TEXT`);
    // #4587: protected-path merge hold; default ON, list NULL = default globs.
    add("protectedPathsEnabled", `protectedPathsEnabled INTEGER NOT NULL DEFAULT 1`);
    add("protectedPaths", `protectedPaths TEXT`);
    add("defaultTaskInstanceId", "defaultTaskInstanceId TEXT");
    add("previewOpenMode", `previewOpenMode TEXT NOT NULL DEFAULT 'ask'`);
    // #3780: plugin / personal-skill allowlists; JSON string array, NULL = untouched.
    add("pluginAllowlist", `pluginAllowlist TEXT`);
    add("skillAllowlist", `skillAllowlist TEXT`);
    // #4126: review-feedback steer mode + bot allowlist (JSON string array, NULL = preset).
    add("reviewFeedbackMode", `reviewFeedbackMode TEXT NOT NULL DEFAULT 'autopilot'`);
    add("reviewFeedbackBots", `reviewFeedbackBots TEXT`);
    // #4139: opt-in reply + resolve of inline threads the agent declares addressed.
    add("reviewFeedbackResolve", `reviewFeedbackResolve INTEGER NOT NULL DEFAULT 0`);
    add("postgresMode", `postgresMode TEXT NOT NULL DEFAULT 'off'`);
    add("postgresBypassRls", `postgresBypassRls INTEGER NOT NULL DEFAULT 0`);
    add("sharedRepos", `sharedRepos TEXT`);
    // Issue #1025: first-task automation-confirmation. Nullable — new repos start unconfirmed.
    if (!cols.some((c) => c.name === "automationConfirmedAt")) {
      this.db.run(`ALTER TABLE repo_config ADD COLUMN automationConfirmedAt INTEGER`);
      // Issue #1025: pre-feature rows = already-engaged repos ⇒ treat as already-confirmed so the
      // first-task confirm step only fires for genuinely new repos. Backfill from updatedAt (NOT NULL
      // on every row, store.ts:607). Gated inside this column-missing branch so it runs EXACTLY ONCE —
      // a server bounce must never auto-confirm a freshly-seeded-but-unconfirmed row.
      this.db.run(
        `UPDATE repo_config SET automationConfirmedAt = updatedAt WHERE automationConfirmedAt IS NULL`,
      );
    }
  }

  // One-time first-run classification (see first-run gate). Runs once per DB, keyed off its
  // OWN marker so it can never re-fire: on a NEW install it runs on boot 1 against an empty DB
  // (before bootstrapAuth seeds any secret) → not pre-existing → not stamped, so the gate
  // applies; a genuinely pre-existing DB (auth secrets / a chosen root / any session already
  // present) is stamped resolved once so it is never gated.
  private migrateFirstRunMarker(): void {
    if (this.getSetting("firstRunMigrated")) return; // run-once, idempotent on its OWN marker
    const preExisting =
      !!this.getSetting("cookieSecret") ||
      !!this.getSetting("passwordHash") ||
      !!this.getSetting("repoRoot") ||
      this.list().length > 0;
    if (preExisting) this.setSetting("firstRunResolved", "1");
    this.setSetting("firstRunMigrated", "1"); // unconditional → never runs again
  }

  /**
   * #2100 one-shot: a repo with no repo_config row used to read sandboxProfile "trusted"; it now
   * reads "inherit" (→ the new standard default). Pin every repo that already HAS sessions but no
   * row to an explicit "trusted" row — the old absent-row defaults verbatim — so an upgrade never
   * flips an existing repo. Run-once on its own marker; a fresh DB has no sessions → no-op.
   */
  private migrateSandboxInherit(): void {
    if (this.getSetting("sandboxInheritMigrated")) return;
    const rows = this.db
      .query(
        `SELECT DISTINCT repoPath FROM sessions
         WHERE repoPath NOT IN (SELECT repoPath FROM repo_config)`,
      )
      .all() as { repoPath: string }[];
    const pinned: RepoConfig = { ...repoConfigFromRow(null), sandboxProfile: "trusted" };
    this.db.transaction(() => {
      for (const { repoPath } of rows) this.setRepoConfig(repoPath, pinned);
      this.setSetting("sandboxInheritMigrated", "1");
    })();
  }

  /** One-shot: installs that stored the old default Postgres image move to the one with pgvector
   *  (a saved setting always names its image). Run-once on its own marker, so an operator who sets
   *  `postgres:18` again keeps it. */
  private migratePostgresImage(): void {
    if (this.getSetting("postgresPgvectorMigrated")) return;
    this.db.transaction(() => {
      const upgraded = upgradeStockImage(this.getSetting(POSTGRES_SETTING));
      if (upgraded) this.setSetting(POSTGRES_SETTING, upgraded);
      this.setSetting("postgresPgvectorMigrated", "1");
    })();
  }

  private migrateEpicIntegratedColumns(): void {
    const cols = this.db.query(`PRAGMA table_info(epic_integrated)`).all() as { name: string }[];
    const add = (name: string, ddl: string) => {
      if (!cols.some((c) => c.name === name))
        this.db.run(`ALTER TABLE epic_integrated ADD COLUMN ${ddl}`);
    };
    add("prNumber", `prNumber INTEGER`);
    add("prUrl", `prUrl TEXT`);
    // #645: the branch the child actually squash-merged into. Nullable — pre-existing rows
    // backfill to NULL and never fire divergence warnings (forward-looking only; no backfill).
    add("mergedBase", `mergedBase TEXT`);
  }

  /** Give an epic that already led its repo when the epic clock shipped (running or paused, no
   *  clock row) a clock. `startedAt` is the earliest known start among its child work and the run
   *  row's `updatedAt` — the last write while the epic led, so never before its real start, and
   *  the only candidate when no child is known. A paused epic's clock stopped at that write.
   *  Idempotent: an epic that has a clock is skipped. */
  private backfillEpicClocks(): void {
    const runs = this.db
      .query(
        `SELECT r.repoPath, r.parentIssueNumber, r.status, r.updatedAt FROM epic_run r
         WHERE r.status IN ('running', 'paused') AND NOT EXISTS (
           SELECT 1 FROM epic_clock c
           WHERE c.repoPath = r.repoPath AND c.parentIssueNumber = r.parentIssueNumber)`,
      )
      .all() as {
      repoPath: string;
      parentIssueNumber: number;
      status: string;
      updatedAt: number;
    }[];
    for (const r of runs) {
      const starts = this.epicChildStarts(r.repoPath, r.parentIssueNumber);
      this.db.run(
        `INSERT INTO epic_clock (repoPath, parentIssueNumber, startedAt, pausedAt) VALUES (?,?,?,?)`,
        [
          r.repoPath,
          r.parentIssueNumber,
          Math.min(r.updatedAt, ...starts),
          r.status === "paused" ? r.updatedAt : null,
        ],
      );
    }
  }

  /** #4606: fill `delivery_facts.mergedAt` for epic children the drain squash-merged before its
   *  retire path stamped it (archive reason "drain" stamps nothing, so the fact only had it when
   *  the PR poller happened to see the merge first). Source: the child's `epic_integrated` row,
   *  matched on (repoPath, prNumber), its `createdAt` being when the merge was recorded. A PR
   *  shared by more than one delivery fact (a follow-up session adopting it) or by more than one
   *  integration row is ambiguous and skipped, so no merge is counted twice. Never creates rows;
   *  idempotent — a filled row no longer matches `mergedAt IS NULL`. */
  private backfillEpicChildMergedAt(): void {
    this.db.run(
      `WITH ei AS (
         SELECT repoPath, prNumber, MIN(createdAt) AS mergedAt FROM epic_integrated
         WHERE prNumber IS NOT NULL GROUP BY repoPath, prNumber HAVING COUNT(*) = 1),
       df AS (
         SELECT repoPath, prNumber FROM delivery_facts
         WHERE prNumber IS NOT NULL GROUP BY repoPath, prNumber HAVING COUNT(*) = 1)
       UPDATE delivery_facts SET mergedAt = ei.mergedAt
       FROM ei JOIN df ON df.repoPath = ei.repoPath AND df.prNumber = ei.prNumber
       WHERE delivery_facts.mergedAt IS NULL
         AND delivery_facts.repoPath = ei.repoPath AND delivery_facts.prNumber = ei.prNumber`,
    );
  }

  /** Every recorded start of an epic's child work: its sessions (stamped `epicParent`, else the
   *  legacy integration-branch name — drain's `sessionEpicParent`) plus the delivery facts of their
   *  issues and of the epic's integrated children. */
  private epicChildStarts(repoPath: string, parentIssueNumber: number): number[] {
    const sessions = (
      this.db
        .query(
          `SELECT createdAt, issueNumber, epicParent, baseBranch FROM sessions WHERE repoPath = ?`,
        )
        .all(repoPath) as {
        createdAt: number;
        issueNumber: number | null;
        epicParent: number | null;
        baseBranch: string;
      }[]
    ).filter((s) => (s.epicParent ?? epicParentFromBranch(s.baseBranch)) === parentIssueNumber);
    const issues = new Set([
      ...sessions.flatMap((s) => (s.issueNumber == null ? [] : [s.issueNumber])),
      ...this.listEpicIntegrated(repoPath, parentIssueNumber),
    ]);
    const facts = this.listDeliveryFactsForIssues(repoPath, [...issues]);
    return [...sessions, ...facts].map((x) => x.createdAt);
  }

  /** #3101: base-freshness columns on `epic_branch` — when the running epic's integration branch
   *  was first seen behind the default branch (drives the `epic_base_stale` hold), when a cadence
   *  rebase last hit a genuine conflict (`epic_base_conflict` hold), and the lifetime auto
   *  base-rework count. Durable so a restart cannot reset the stale clock. */
  private migrateEpicBranchColumns(): void {
    const cols = this.db.query(`PRAGMA table_info(epic_branch)`).all() as { name: string }[];
    const add = (name: string, ddl: string) => {
      if (!cols.some((c) => c.name === name))
        this.db.run(`ALTER TABLE epic_branch ADD COLUMN ${ddl}`);
    };
    add("baseBehindSince", `baseBehindSince INTEGER`);
    add("baseConflictSince", `baseConflictSince INTEGER`);
    add("baseReworkCount", `baseReworkCount INTEGER NOT NULL DEFAULT 0`);
  }

  /** Columns added to `epic_clock` after it first shipped. */
  private migrateEpicClockColumns(): void {
    const cols = this.db.query(`PRAGMA table_info(epic_clock)`).all() as { name: string }[];
    // #2937: the forecast's drift anchor.
    if (!cols.some((c) => c.name === "firstFinishAt"))
      this.db.run(`ALTER TABLE epic_clock ADD COLUMN firstFinishAt INTEGER`);
  }

  private migrateEpicCompletedColumns(): void {
    const cols = this.db.query(`PRAGMA table_info(epic_completed)`).all() as { name: string }[];
    const add = (name: string, ddl: string) => {
      if (!cols.some((c) => c.name === name))
        this.db.run(`ALTER TABLE epic_completed ADD COLUMN ${ddl}`);
    };
    // Stage B (#635) landing-PR lifecycle. NOT NULL columns carry constant defaults so the
    // ALTER backfills existing rows to 'pending'/0.
    add("landingPrNumber", `landingPrNumber INTEGER`);
    add("landingPrUrl", `landingPrUrl TEXT`);
    add("landingState", `landingState TEXT NOT NULL DEFAULT 'pending'`);
    add("landingAttempts", `landingAttempts INTEGER NOT NULL DEFAULT 0`);
    // #1071: rebase-state counters + pause reason for session-less landing PRs.
    add("landingRebaseCount", `landingRebaseCount INTEGER NOT NULL DEFAULT 0`);
    add("landingRebaseDriverMisses", `landingRebaseDriverMisses INTEGER NOT NULL DEFAULT 0`);
    add("landingRebasePauseReason", `landingRebasePauseReason TEXT`);
    // Migration-awareness checkpoint (#645). migrationPathsJson: paths of migration files
    // detected in the landing PR (JSON array). migrationsAckedAt: a durable audit timestamp
    // recording WHEN a human acknowledged those migrations — written alongside dismissedAt by
    // ackEpicMigrations. It is a record, NOT a gate: re-prompt suppression is the coupled
    // dismissedAt (listEpicCompleted filters `dismissedAt IS NULL`), so an acked row is hidden
    // by the dismiss, never by this column. Both nullable: absence = no detection ran / not
    // yet acknowledged.
    add("migrationPathsJson", `migrationPathsJson TEXT`);
    add("migrationsAckedAt", `migrationsAckedAt INTEGER`);
    // #4587: protected files holding the landing PR's auto-land (JSON array); NULL = not held.
    add("protectedPathsJson", `protectedPathsJson TEXT`);
    // Landing-repair session counters: lifetime dispatch count + the epic-branch head SHA
    // recorded at the last repair dispatch. Mirrors landingRebaseCount / landingPrUrl's
    // nullable-TEXT handling.
    add("landingRepairCount", `landingRepairCount INTEGER NOT NULL DEFAULT 0`);
    add("landingRepairHead", `landingRepairHead TEXT`);
    // #2872: the session id of the last CI-repair dispatch (the landing card links to it) and the
    // persisted failed-CI rerun budget (head + reruns spent + "no rerunnable run" flag).
    add("landingRepairSessionId", `landingRepairSessionId TEXT`);
    add("landingRerunHead", `landingRerunHead TEXT`);
    add("landingRerunCount", `landingRerunCount INTEGER NOT NULL DEFAULT 0`);
    add("landingRerunUnavailable", `landingRerunUnavailable INTEGER NOT NULL DEFAULT 0`);
    // #1841: lifetime conflict-rework dispatch count — its own budget, independent of the CI
    // repair counter above.
    add("landingConflictReworkCount", `landingConflictReworkCount INTEGER NOT NULL DEFAULT 0`);
    // #1841: when the current conflict pause began + when it was last re-escalated (both null
    // outside a conflict pause) — the stale-conflict chip/push clock.
    add("landingConflictSince", `landingConflictSince INTEGER`);
    add("landingConflictEscalatedAt", `landingConflictEscalatedAt INTEGER`);
    // #3103: the children's manual steps as last aggregated into the landing PR body (JSON
    // LandingManualStep[]). Nullable: absence = never aggregated. Read back at landing merge when
    // the landing PR body itself can't be fetched, so the Owed record never loses them.
    add("manualStepsJson", `manualStepsJson TEXT`);
    // #3838: how the epic ended, when it succeeded and when the operator confirmed it. All
    // nullable. On first add, a row whose landing PR already merged backfills to `landed` at its
    // clock's landedAt (else its completion); nothing backfills an acknowledgement.
    add("succeededAt", `succeededAt INTEGER`);
    add("acknowledgedAt", `acknowledgedAt INTEGER`);
    if (!cols.some((c) => c.name === "outcome")) {
      this.db.run(`ALTER TABLE epic_completed ADD COLUMN outcome TEXT`);
      const clock = this.db
        .query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'epic_clock'`)
        .get();
      const landedAt = clock
        ? `(SELECT c.landedAt FROM epic_clock c WHERE c.repoPath = epic_completed.repoPath
             AND c.parentIssueNumber = epic_completed.parentIssueNumber)`
        : "NULL";
      this.db.run(
        `UPDATE epic_completed SET outcome = 'landed',
           succeededAt = COALESCE(${landedAt}, completedAt)
         WHERE landingState = 'merged'`,
      );
    }
  }

  /** Retained first-push CI columns (#2159) for a DB created before they existed. Both are
   *  nullable with no default: instrumentation is forward-only, so an old row reads "never
   *  observed" and is excluded from the rate's denominator rather than counted as a pass. */
  private migrateDeliveryFactColumns(): void {
    const cols = this.db.query(`PRAGMA table_info(delivery_facts)`).all() as { name: string }[];
    const add = (name: string, ddl: string) => {
      if (!cols.some((c) => c.name === name))
        this.db.run(`ALTER TABLE delivery_facts ADD COLUMN ${ddl}`);
    };
    add("firstCiHeadSha", `firstCiHeadSha TEXT`);
    add("firstCiConclusion", `firstCiConclusion TEXT`);
  }

  private migrateReviewColumns(): void {
    const cols = this.db.query(`PRAGMA table_info(reviews)`).all() as { name: string }[];
    const add = (name: string, ddl: string) => {
      if (!cols.some((c) => c.name === name)) this.db.run(`ALTER TABLE reviews ADD COLUMN ${ddl}`);
    };
    add("findings", `findings TEXT NOT NULL DEFAULT '[]'`);
    // #2165: the structured findings record (severity + pass). Pre-existing rows backfill to '[]'
    // and are reconstituted at read time by hydrateReview, which synthesizes an important/bug entry
    // per stored finding — so no backfill pass is needed and a legacy row re-raises unchanged.
    add("findingsMeta", `findingsMeta TEXT NOT NULL DEFAULT '[]'`);
    add("addressRound", `addressRound INTEGER NOT NULL DEFAULT 0`);
    // addressCap's DEFAULT 3 only backfills pre-#247 rows; every live row carries
    // ReviewService's actual cap, so the literal here is a one-time migration value, not
    // an ongoing mirror. errorRound/seenNoteIds back the error-escalation + note dedup.
    add("addressCap", `addressCap INTEGER NOT NULL DEFAULT 3`);
    add("errorRound", `errorRound INTEGER NOT NULL DEFAULT 0`);
    // Per-streak spawn ceiling + churn/revert dedup (#501). Old rows backfill to 0 / '[]':
    // a row at rest hydrates to a fresh streak (next head reviews once and starts counting),
    // and an empty reviewedPatchIds set keeps the patchId OR-branch as the lone rebase-skip.
    add("streakReviews", `streakReviews INTEGER NOT NULL DEFAULT 0`);
    add("reviewedPatchIds", `reviewedPatchIds TEXT NOT NULL DEFAULT '[]'`);
    add("seenNoteIds", `seenNoteIds TEXT NOT NULL DEFAULT '[]'`);
    // patchId backs rebase-skip: pre-existing rows backfill to '' (unknown), so the
    // next head change reviews once and records the fingerprint going forward.
    add("patchId", `patchId TEXT NOT NULL DEFAULT ''`);
    add("finalRoundPending", `finalRoundPending INTEGER NOT NULL DEFAULT 0`);
    // 900000ms = 15min; one-time backfill for pre-existing rows, not an ongoing mirror —
    // live rows carry ReviewService's DEFAULT_FINAL_ROUND_TIMEOUT_MS.
    add("finalRoundTimeoutMs", `finalRoundTimeoutMs INTEGER NOT NULL DEFAULT 900000`);
    // spawnAborted (#1211): marks a row that records a pre-spawn onSpawn abort (critic never ran),
    // exempting it from the same-head re-review dedup. Pre-existing rows backfill to 0 (real reviews).
    add("spawnAborted", `spawnAborted INTEGER NOT NULL DEFAULT 0`);
    // dismissed: operator took over this stalled critic rework; classification/attention consumers
    // skip it. Pre-existing rows backfill to 0 (not dismissed).
    add("dismissed", `dismissed INTEGER NOT NULL DEFAULT 0`);
    // summaryCode: sentinel for a server-authored no-verdict reason, rendered per-locale in the UI.
    // Pre-existing rows backfill to NULL (render their stored `summary` prose verbatim).
    add("summaryCode", `summaryCode TEXT`);
    // planDrift/planDriftNote (#2155): non-blocking plan-fidelity measurement. Pre-existing rows
    // backfill to NULL = "not measured", which every consumer renders as nothing at all.
    add("planDrift", `planDrift TEXT`);
    add("planDriftNote", `planDriftNote TEXT`);
    // autoRetryAt: when the auto path re-runs a critic that failed technically on this head (NULL =
    // no automatic retry). ONE-TIME backfill when the column first appears: an existing retry-eligible
    // error row (not a pre-spawn abort, not dismissed, budget left) becomes due now, so PRs stranded
    // by a technical critic failure before this column existed recover on deploy within the normal
    // budget instead of waiting for an operator click.
    if (!cols.some((c) => c.name === "autoRetryAt")) {
      add("autoRetryAt", `autoRetryAt INTEGER`);
      this.db.run(
        `UPDATE reviews SET autoRetryAt = ?
           WHERE decision='error' AND spawnAborted=0 AND dismissed=0 AND errorRound < addressCap`,
        [Date.now()],
      );
    }
    // Migrate legacy `error` rows that baked the English summary in. They predate the four-way
    // split and recorded no cause, so they can only map to the generic timeout sentinel — which is
    // what the overwhelming majority of them were (the deadline is the common terminal state).
    // Idempotent (after the flip the WHERE no longer matches) and no-clobber (only the exact prose,
    // only `error` rows, only where no code has been recorded yet).
    this.db.run(
      `UPDATE reviews SET summaryCode='no-verdict-timeout', summary=''
         WHERE decision='error' AND summaryCode IS NULL
           AND summary='critic did not produce a verdict'`,
    );
  }

  private migratePlanGateColumns(): void {
    const cols = this.db.query(`PRAGMA table_info(plan_gates)`).all() as { name: string }[];
    const add = (name: string, ddl: string) => {
      if (!cols.some((c) => c.name === name))
        this.db.run(`ALTER TABLE plan_gates ADD COLUMN ${ddl}`);
    };
    add("blocks", `blocks TEXT NOT NULL DEFAULT '[]'`);
    add("answeredQuestionKeys", `answeredQuestionKeys TEXT NOT NULL DEFAULT '[]'`);
    add("reviewerProvider", `reviewerProvider TEXT`);
    add("reviewerModel", `reviewerModel TEXT`);
    add("reviewIdentity", `reviewIdentity TEXT`);
    add("reviewerEffort", `reviewerEffort TEXT`);
    // finalRoundPending: the cap-th plan-rework steer just landed and the agent is revising the
    // FINAL round (planStallStatus reads it). dismissed: operator took over this stalled plan
    // rework. Pre-existing rows backfill to 0 (not final / not dismissed).
    add("finalRoundPending", `finalRoundPending INTEGER NOT NULL DEFAULT 0`);
    add("dismissed", `dismissed INTEGER NOT NULL DEFAULT 0`);
    // summaryCode: sentinel for a server-authored summary (error → "no-verdict"), rendered per-locale
    // in the UI. Pre-existing rows backfill to NULL (render their stored `summary` prose verbatim).
    add("summaryCode", `summaryCode TEXT`);
    // livePlanHash: hash of the live plan file at the last settle-edge check; approvedAt: when the
    // plan was last approved (#2224). Pre-existing rows backfill to NULL — "never checked" / "never
    // approved", which is exactly how an unmigrated gate should read: not edited, not re-gated.
    add("livePlanHash", `livePlanHash TEXT`);
    add("approvedAt", `approvedAt INTEGER`);
    add("approvalRunId", `approvalRunId TEXT`);
    // effortSwitchError (#3434): why the last mid-session effort switch didn't happen; NULL = none.
    add("effortSwitchError", `effortSwitchError TEXT`);
    // operatorRelease (#3518): the operator released this plan with edits; NULL = a reviewer's plain approval.
    add("operatorReleaseRevision", `operatorReleaseRevision INTEGER`);
    add("operatorReleaseFrom", `operatorReleaseFrom INTEGER`);
    add("operatorReleaseAt", `operatorReleaseAt INTEGER`);
    // Migrate legacy `error` rows that baked the English summary in: flip the exact known prose to the
    // sentinel code + clear the summary so the UI localizes it. Idempotent (after the flip the WHERE
    // no longer matches) and no-clobber (only the exact prose string, only `error` rows).
    this.db.run(
      `UPDATE plan_gates SET summaryCode='no-verdict', summary=''
         WHERE decision='error' AND summary='plan reviewer did not produce a verdict'`,
    );
  }

  private migrateReviewerSpawnColumns(): void {
    const cols = this.db.query(`PRAGMA table_info(reviewer_spawns)`).all() as { name: string }[];
    const add = (name: string, ddl: string) => {
      if (!cols.some((c) => c.name === name))
        this.db.run(`ALTER TABLE reviewer_spawns ADD COLUMN ${ddl}`);
    };
    add("reviewerProvider", `reviewerProvider TEXT`);
    add("reviewerEffort", `reviewerEffort TEXT`);
    // Codex-native rollout id, backfilled once a spawn's rollout resolves (issue #1816). Legacy rows
    // stay NULL and fall back to cwd resolution; the partial UNIQUE index (created in init) can't
    // trip on them precisely because they're NULL.
    add("providerSessionId", `providerSessionId TEXT`);
    // Terminal state of the run, stamped once at finalize (#2151 R1). Legacy rows stay NULL and the
    // delivery metrics skip them — a NULL is "unknown", never "clean".
    add("outcome", `outcome TEXT`);
    // Non-blocking plan-drift measurement (#2155). NULL on every legacy row and on every spawn that
    // was shown no plan — the delivery metrics exclude those rather than reading them as `none`.
    add("planDrift", `planDrift TEXT`);
    // The 1h-TTL share of cacheWriteTokens, so spawns price each part at its own rate (#2929).
    // Legacy rows stay NULL and price entirely at 5m, as before.
    add("cacheWrite1hTokens", `cacheWrite1hTokens INTEGER`);
    // The plan hash a plan_gate reviewer was given (#4160), so a restart adopts its verdict onto the
    // text it read. Legacy rows stay NULL and adopt the live plan, as before.
    add("reviewedPlanHash", `reviewedPlanHash TEXT`);
    add("planSnapshot", `planSnapshot TEXT`);
    add("planQuestionApplied", `planQuestionApplied INTEGER NOT NULL DEFAULT 0`);
  }

  // ── build queue ──────────────────────────────────────────────────────────────
  getBuildQueue(sessionId: string): BuildQueue {
    const rows = this.db
      .query(
        `SELECT id, position, title, detail, status
         FROM build_queue_steps WHERE sessionId = ? ORDER BY position`,
      )
      .all(sessionId) as {
      id: string;
      position: number;
      title: string;
      detail: string;
      status: string;
    }[];
    const state = this.db
      .query(`SELECT approved, approvalKind FROM build_queue_state WHERE sessionId = ?`)
      .get(sessionId) as { approved: number; approvalKind: string | null } | null;
    const steps: BuildStep[] = rows.map((r) => ({
      id: r.id,
      title: r.title,
      detail: r.detail,
      status: r.status as BuildStepStatus,
      position: r.position,
    }));
    const kind = state?.approvalKind as "auto" | "operator" | null | undefined;
    return {
      sessionId,
      steps,
      approved: state ? !!state.approved : false,
      ...(kind ? { approvalKind: kind } : {}),
    };
  }

  /**
   * Replace a session's whole queue, preserving step identity across the re-PUT two ways:
   *
   *  1. **Verbatim client ids.** A step posted WITH an `id` keeps that id as-is (matched or new),
   *     so an agent that owns stable ids (e.g. "s1") survives reorder/insert/delete with no
   *     regeneration. A matched id also preserves its prior `status` + `createdAt` (unless an
   *     explicit `status` is given — that still wins).
   *  2. **Conservative carry-over for an OMITTED id.** Reuse the existing step's id only when the
   *     step at the SAME position has the SAME title (position AND title must agree). This never
   *     mis-binds; any insert/delete/rename/reorder falls back to a fresh UUID. It is the safe
   *     synthesis of the two single-key heuristics (positional / title-keyed) that are each unsafe
   *     alone, and it keeps cached ids valid for the common "revise the tail, keep finished steps"
   *     re-PUT even when the agent omits ids.
   *
   * Duplicate explicit ids are rejected upstream (`validateBuildSteps`); the `reserved`/`used`
   * guards below additionally ensure no two rows resolve to the same id (which would throw on the
   * composite PK): an omitted-id step never carries over an id another step claims explicitly, nor
   * one already assigned earlier in this PUT.
   */
  replaceBuildQueue(sessionId: string, steps: BuildStepInput[]): BuildQueue {
    const now = Date.now();
    this.db.transaction(() => {
      // read existing rows (inside the txn) to preserve status + createdAt across the replace
      const byId = new Map<string, { status: BuildStepStatus; createdAt: number }>();
      const byPosition = new Map<
        number,
        { id: string; title: string; status: BuildStepStatus; createdAt: number }
      >();
      const existingRows = this.db
        .query(
          `SELECT id, position, title, status, createdAt FROM build_queue_steps WHERE sessionId = ?`,
        )
        .all(sessionId) as {
        id: string;
        position: number;
        title: string;
        status: string;
        createdAt: number;
      }[];
      for (const r of existingRows) {
        byId.set(r.id, { status: r.status as BuildStepStatus, createdAt: r.createdAt });
        byPosition.set(r.position, {
          id: r.id,
          title: r.title,
          status: r.status as BuildStepStatus,
          createdAt: r.createdAt,
        });
      }
      // ids the agent claims explicitly this PUT — an omitted-id carry-over must not steal one.
      const reserved = new Set(steps.filter((s) => s.id).map((s) => s.id!));
      const used = new Set<string>();

      this.db.run(`DELETE FROM build_queue_steps WHERE sessionId = ?`, [sessionId]);
      for (let i = 0; i < steps.length; i++) {
        const input = steps[i]!;
        let id: string;
        let prior: { status: BuildStepStatus; createdAt: number } | null = null;
        if (input.id) {
          id = input.id; // verbatim
          prior = byId.get(id) ?? null;
        } else {
          const cand = byPosition.get(i);
          if (cand && cand.title === input.title && !reserved.has(cand.id) && !used.has(cand.id)) {
            id = cand.id; // position+title carry-over
            prior = { status: cand.status, createdAt: cand.createdAt };
          } else {
            id = randomUUID();
          }
        }
        used.add(id);
        const status = input.status ?? prior?.status ?? "pending";
        const createdAt = prior?.createdAt ?? now;
        this.db.run(
          `INSERT INTO build_queue_steps (id, sessionId, position, title, detail, status, createdAt, updatedAt)
           VALUES (?,?,?,?,?,?,?,?)`,
          [id, sessionId, i, input.title, input.detail ?? "", status, createdAt, now],
        );
      }
    })();
    return this.getBuildQueue(sessionId);
  }

  /**
   * Resolve a posted step `idOrPrefix` against this session's actual step ids (exact match first,
   * else an unambiguous ≥8-char prefix — see the pure `resolveStepId` helper). The POST handler
   * uses this to turn a short/abbreviated id into the full id (or a clear 404/409) so a status
   * update can't silently no-op on an unmatched id.
   */
  resolveStepId(sessionId: string, idOrPrefix: string): StepIdResolution {
    const rows = this.db
      .query(`SELECT id FROM build_queue_steps WHERE sessionId = ?`)
      .all(sessionId) as { id: string }[];
    return resolveStepId(
      rows.map((r) => r.id),
      idOrPrefix,
    );
  }

  /**
   * Update the status of a single step. Returns true when the TARGET row was actually
   * changed (unchanged contract; the cascade below is additive).
   *
   * Monotonic forward-fill: when a step is advanced to `active` or `done`, every EARLIER
   * step still `pending` or `active` is auto-completed to `done`, in the same transaction. The
   * build-queue contract is ordered execution ("work the steps in order"), so reaching
   * step N implies steps before it are done — this keeps the displayed status from lagging
   * actual progress even when the agent under-reports (e.g. marks a later step but never
   * the earlier ones, or marks each step `active` on start but batches every `done` at the
   * end — which otherwise stacks several ACTIVE steps). Advancing leaves no earlier step `active`.
   * Deterministic and server-side: needs zero agent compliance.
   *
   * Strictly monotonic + safe: only `pending|active → done`, only at LOWER positions; never
   * un-completes a step, never touches later steps, and never overrides `skipped` (an
   * explicit terminal state the agent sets to drop a step). A step the agent silently
   * jumped over (left `pending`) is treated as `done` — the reasonable default under the
   * ordered contract; the agent has the explicit `skipped` status if it means otherwise.
   * Only fires on `active`/`done`, never on `pending` (un-set) or `skipped`.
   */
  setBuildStepStatus(sessionId: string, stepId: string, status: BuildStepStatus): boolean {
    const now = Date.now();
    let changed = false;
    this.db.transaction(() => {
      const { changes } = this.db.run(
        `UPDATE build_queue_steps SET status = ?, updatedAt = ? WHERE id = ? AND sessionId = ?`,
        [status, now, stepId, sessionId],
      );
      changed = changes > 0;
      if (!changed) return;
      if (status === "active" || status === "done") {
        const row = this.db
          .query(`SELECT position FROM build_queue_steps WHERE id = ? AND sessionId = ?`)
          .get(stepId, sessionId) as { position: number } | null;
        if (row) {
          this.db.run(
            `UPDATE build_queue_steps SET status = 'done', updatedAt = ?
             WHERE sessionId = ? AND position < ? AND status IN ('pending', 'active')`,
            [now, sessionId, row.position],
          );
        }
      }
    })();
    return changed;
  }

  /** Flip the human-curation gate for a session's queue. */
  setBuildQueueApproved(sessionId: string, approved: boolean, kind?: "auto" | "operator"): void {
    const approvalKind = approved ? (kind ?? null) : null;
    this.db.run(
      `INSERT INTO build_queue_state (sessionId, approved, approvalKind, updatedAt) VALUES (?,?,?,?)
       ON CONFLICT(sessionId) DO UPDATE SET approved = excluded.approved, approvalKind = excluded.approvalKind, updatedAt = excluded.updatedAt`,
      [sessionId, approved ? 1 : 0, approvalKind, Date.now()],
    );
  }

  // ── epic authoring drafts (issue #1507) ────────────────────────────────────

  /** Read a session's epic draft, or null when none has been authored. */
  getEpicDraft(sessionId: string): EpicDraft | null {
    const r = this.db.query(`SELECT * FROM epic_draft WHERE sessionId = ?`).get(sessionId) as {
      sessionId: string;
      parentTitle: string;
      parentBody: string;
      acceptanceCriteria: string;
      nonGoals: string;
      children: string;
      status: string;
      materializedChildren: string;
      parentNumber: number | null;
      parentUrl: string | null;
      revision: number;
    } | null;
    if (!r) return null;
    return {
      sessionId: r.sessionId,
      revision: r.revision,
      parent: {
        title: r.parentTitle,
        body: r.parentBody,
        acceptanceCriteria: safeJsonArray(r.acceptanceCriteria),
        nonGoals: safeJsonArray(r.nonGoals),
      },
      children: safeJsonParse(r.children, []) as EpicDraftChild[],
      status: r.status as EpicDraft["status"],
      materializedChildren: safeJsonParse(r.materializedChildren, {}) as Record<string, number>,
      parentNumber: r.parentNumber,
      parentUrl: r.parentUrl,
    };
  }

  /** Author/replace a session's draft CONTENT and bump its `revision` (#3324). Resets the
   *  materialize lifecycle to `draft` and clears any prior materialized state (the amend loop
   *  re-drafts before approval). Callers refuse this once a partial materialize exists. */
  replaceEpicDraft(sessionId: string, content: EpicDraftContent): EpicDraft {
    this.db.run(
      `INSERT INTO epic_draft
         (sessionId, parentTitle, parentBody, acceptanceCriteria, nonGoals, children,
          status, materializedChildren, parentNumber, parentUrl, updatedAt, revision)
       VALUES (?,?,?,?,?,?, 'draft', '{}', NULL, NULL, ?, 1)
       ON CONFLICT(sessionId) DO UPDATE SET
         parentTitle = excluded.parentTitle, parentBody = excluded.parentBody,
         acceptanceCriteria = excluded.acceptanceCriteria, nonGoals = excluded.nonGoals,
         children = excluded.children, status = 'draft', materializedChildren = '{}',
         parentNumber = NULL, parentUrl = NULL, updatedAt = excluded.updatedAt,
         revision = epic_draft.revision + 1`,
      [
        sessionId,
        content.parent.title,
        content.parent.body,
        JSON.stringify(content.parent.acceptanceCriteria ?? []),
        JSON.stringify(content.parent.nonGoals ?? []),
        JSON.stringify(content.children ?? []),
        Date.now(),
      ],
    );
    return this.getEpicDraft(sessionId)!;
  }

  /** CAS `draft → materializing`, run BEFORE the first createIssue. Returns true when this call
   *  won the transition (the caller proceeds); false when the row is absent, not `draft`
   *  (already materializing/approved — the caller 409s or returns the stored result), or no
   *  longer at the `revision` the operator reviewed (#3324). */
  beginEpicDraftMaterialize(sessionId: string, revision: number): boolean {
    const { changes } = this.db.run(
      `UPDATE epic_draft SET status = 'materializing', updatedAt = ?
       WHERE sessionId = ? AND status = 'draft' AND revision = ?`,
      [Date.now(), sessionId, revision],
    );
    return changes > 0;
  }

  /** Persist a child's real issue number the instant it is created (partial-failure resume). */
  recordEpicDraftChild(sessionId: string, key: string, number: number): void {
    this.db.transaction(() => {
      const row = this.db
        .query(`SELECT materializedChildren FROM epic_draft WHERE sessionId = ?`)
        .get(sessionId) as { materializedChildren: string } | null;
      if (!row) return;
      const map = safeJsonParse(row.materializedChildren, {}) as Record<string, number>;
      map[key] = number;
      this.db.run(
        `UPDATE epic_draft SET materializedChildren = ?, updatedAt = ? WHERE sessionId = ?`,
        [JSON.stringify(map), Date.now(), sessionId],
      );
    })();
  }

  /** Persist the parent number/url the instant it is created (resume skips re-creating it). */
  recordEpicDraftParent(sessionId: string, parentNumber: number, parentUrl: string): void {
    this.db.run(
      `UPDATE epic_draft SET parentNumber = ?, parentUrl = ?, updatedAt = ? WHERE sessionId = ?`,
      [parentNumber, parentUrl, Date.now(), sessionId],
    );
  }

  /** On-error transition `materializing → draft`, retaining materializedChildren so an explicit
   *  retry re-wins the CAS and resumes. */
  revertEpicDraftToDraft(sessionId: string): void {
    this.db.run(
      `UPDATE epic_draft SET status = 'draft', updatedAt = ? WHERE sessionId = ? AND status = 'materializing'`,
      [Date.now(), sessionId],
    );
  }

  /** Boot sweep: revert every orphaned `materializing` row to `draft` (see the table DDL note). */
  resetOrphanedEpicDraftMaterialize(): void {
    this.db.run(
      `UPDATE epic_draft SET status = 'draft', updatedAt = ? WHERE status = 'materializing'`,
      [Date.now()],
    );
  }

  /** Terminal transition `→ approved` with the created parent's number/url. */
  setEpicDraftApproved(sessionId: string, parentNumber: number, parentUrl: string): void {
    this.db.run(
      `UPDATE epic_draft SET status = 'approved', parentNumber = ?, parentUrl = ?, updatedAt = ? WHERE sessionId = ?`,
      [parentNumber, parentUrl, Date.now(), sessionId],
    );
  }

  /** Return one BuildQueue per session that has ≥1 step, via a single JOIN.
   *  Sessions with no steps are omitted entirely. */
  listBuildQueues(): BuildQueue[] {
    const rows = this.db
      .query(
        `SELECT s.id AS stepId, s.sessionId, s.position, s.title, s.detail, s.status, st.approved, st.approvalKind
         FROM build_queue_steps s
         LEFT JOIN build_queue_state st ON st.sessionId = s.sessionId
         ORDER BY s.sessionId, s.position`,
      )
      .all() as {
      stepId: string;
      sessionId: string;
      position: number;
      title: string;
      detail: string;
      status: string;
      approved: number | null;
      approvalKind: string | null;
    }[];
    const map = new Map<string, BuildQueue>();
    for (const r of rows) {
      let q = map.get(r.sessionId);
      if (!q) {
        const kind = r.approvalKind as "auto" | "operator" | null;
        q = {
          sessionId: r.sessionId,
          steps: [],
          approved: !!r.approved,
          ...(kind ? { approvalKind: kind } : {}),
        };
        map.set(r.sessionId, q);
      }
      q.steps.push({
        id: r.stepId,
        title: r.title,
        detail: r.detail,
        status: r.status as BuildStepStatus,
        position: r.position,
      });
    }
    return [...map.values()];
  }

  // ── standalone repo-level PR reviews ─────────────────────────────────────
  getPrReview(repoPath: string, prNumber: number): PrReview | null {
    const r = this.db
      .query(
        `SELECT repoPath, prNumber, headSha, patchId, decision, reviewedPatchIds, updatedAt
         FROM pr_reviews WHERE repoPath = ? AND prNumber = ?`,
      )
      .get(repoPath, prNumber) as PrReviewRow | null;
    if (!r) return null;
    return {
      repoPath: r.repoPath,
      prNumber: r.prNumber,
      headSha: r.headSha,
      patchId: r.patchId ?? "",
      decision: (r.decision ?? "") as ReviewDecision | "",
      reviewedPatchIds: parseFindings(r.reviewedPatchIds),
      updatedAt: r.updatedAt,
    };
  }

  putPrReview(r: PrReview): void {
    this.db.run(
      `INSERT INTO pr_reviews (repoPath, prNumber, headSha, patchId, decision, reviewedPatchIds, updatedAt)
       VALUES (?,?,?,?,?,?,?)
       ON CONFLICT(repoPath, prNumber) DO UPDATE SET headSha=excluded.headSha,
         patchId=excluded.patchId, decision=excluded.decision,
         reviewedPatchIds=excluded.reviewedPatchIds, updatedAt=excluded.updatedAt`,
      [
        r.repoPath,
        r.prNumber,
        r.headSha,
        r.patchId ?? "",
        r.decision ?? "",
        JSON.stringify(r.reviewedPatchIds ?? []),
        r.updatedAt,
      ],
    );
  }

  /** Re-point an existing pr_review at a new head without changing the verdict. No-op when no row exists. */
  bumpPrReviewHead(repoPath: string, prNumber: number, headSha: string, now: number): void {
    this.db.run(
      `UPDATE pr_reviews SET headSha = ?, updatedAt = ? WHERE repoPath = ? AND prNumber = ?`,
      [headSha, now, repoPath, prNumber],
    );
  }

  private hydrate(r: SessionRow): Session {
    const {
      manualStepsJson,
      launchMetadataJson,
      usagePauseJson,
      ghGrantsJson,
      sharedRepoGrantsJson,
      artifactsJson,
      codexSpeed,
      codexSpeedLaunchJson,
      codexSpeedObservedJson,
      codexStandardBlocked,
      ...session
    } = r;
    return {
      ...session,
      isolated: !!r.isolated,
      readyToMerge: !!r.readyToMerge,
      claudeSessionId: r.claudeSessionId ?? "",
      providerSessionId: strOrEmpty(r.providerSessionId),
      codexLaunchId: strOrEmpty(r.codexLaunchId),
      agentProvider: r.agentProvider === "codex" ? "codex" : "claude",
      ...hydrateCodexSpeed({
        agentProvider: r.agentProvider,
        operatorAssistant: r.operatorAssistant,
        codexSpeed,
        codexSpeedLaunchJson,
        codexSpeedObservedJson,
        codexStandardBlocked,
      }),
      // runtimeModel/runtimeEffort need no line here: `migrateSessionColumns()` runs inside the
      // constructor's open transaction, so every read has the columns and SQLite yields null for an
      // unobserved row — exactly the wire value — which the spread above already carries.
      autopilotEnabled: nullableBool(r.autopilotEnabled),
      autopilotStepCount: r.autopilotStepCount ?? 0,
      autopilotPaused: !!r.autopilotPaused,
      autopilotComplete: !!r.autopilotComplete,
      autopilotQuestion: r.autopilotQuestion ?? null,
      completionRepromptCount: r.completionRepromptCount ?? 0,
      planGateEnabled: nullableBool(r.planGateEnabled),
      planPhase: r.planPhase ?? null,
      goalState: goalStateOf(r.goalState),
      autoMergeEnabled: nullableBool(r.autoMergeEnabled),
      autoMergeRebaseCount: r.autoMergeRebaseCount ?? 0,
      autoMergeRebaseHead: r.autoMergeRebaseHead ?? null,
      autoMergeRebaseSteeredAt: r.autoMergeRebaseSteeredAt,
      auto: !!r.auto,
      issueNumber: r.issueNumber ?? null,
      epicParent: r.epicParent,
      incrementalEpicParent: r.incrementalEpicParent,
      homeIssueRepoPath: r.homeIssueRepoPath,
      homeIssueNumber: r.homeIssueNumber,
      misroutedTarget: r.misroutedTarget,
      sandboxApplied: isSandboxProfile(r.sandboxApplied) ? r.sandboxApplied : null,
      sandboxDegraded: !!r.sandboxDegraded,
      egressApplied: !!r.egressApplied,
      egressDegraded: !!r.egressDegraded,
      research: !!r.research,
      epicAuthoring: !!r.epicAuthoring,
      landingRepair: !!r.landingRepair,
      plain: !!r.plain,
      bootstrap: !!r.bootstrap,
      probe: !!r.probe,
      terminal: !!r.terminal,
      terminalTabId: strOrNull(r.terminalTabId),
      terminalPaneId: strOrNull(r.terminalPaneId),
      operatorAssistant: !!r.operatorAssistant,
      assistantRepo: strOrNull(r.assistantRepo),
      mergingSince: r.mergingSince ?? null,
      mergingTrainId: r.mergingTrainId ?? null,
      mergeTrainPrs: parseMergeTrainPrsJson(r.mergeTrainPrs),
      mergingPrNumber: r.mergingPrNumber ?? null,
      haltReason: r.haltReason ?? null,
      haltedAt: r.haltedAt ?? null,
      manualSteps: parseManualStepsJson(manualStepsJson),
      manualStepsAckedAt: r.manualStepsAckedAt ?? null,
      ghGrants: parseGhGrantsJson(ghGrantsJson),
      sharedRepoGrants: parseSharedRepoGrantsJson(sharedRepoGrantsJson),
      archiveReason: parseArchiveReason(r.archiveReason),
      launchMetadata: parseLaunchMetadataJson(launchMetadataJson),
      experimentId: r.experimentId ?? null,
      experimentRole:
        r.experimentRole === "variant" || r.experimentRole === "comparison"
          ? (r.experimentRole as ExperimentRole)
          : null,
      spawnTerminalId: r.spawnTerminalId ?? null,
      spawnAccountDir: r.spawnAccountDir ?? null,
      claudeAiConnectors: nullableBool(r.claudeAiConnectors),
      ingressStamp: r.ingressStamp,
      shelved: !!r.shelved,
      artifactEnabled: !!r.artifactEnabled,
      usagePause: safeJsonParse<UsagePause | null>(usagePauseJson, null),
      artifacts: parseArtifactsJson(artifactsJson),
    } as Session;
  }

  // ── held tasks (usage-aware task holding) ──────────────────────────────────

  addHeldTask(row: {
    id: string;
    repoPath: string;
    input: StandardCreateInput;
    createdAt: number;
    reason: HeldReason;
  }): void {
    this.db.run(
      `INSERT INTO held_tasks (id, repoPath, input, createdAt, reason) VALUES (?, ?, ?, ?, ?)`,
      [row.id, row.repoPath, JSON.stringify(row.input), row.createdAt, row.reason],
    );
  }

  listHeldTasks(): HeldTask[] {
    const rows = this.db
      .query(
        `SELECT id, repoPath, input, createdAt, reason FROM held_tasks ORDER BY (reason = 'capacity'), createdAt ASC`,
      )
      .all() as {
      id: string;
      repoPath: string;
      input: string;
      createdAt: number;
      reason: string;
    }[];
    return rows.map((r) => ({
      ...r,
      input: JSON.parse(r.input) as StandardCreateInput,
      reason: r.reason as HeldReason,
    }));
  }

  getHeldTask(id: string): HeldTask | null {
    const r = this.db
      .query(`SELECT id, repoPath, input, createdAt, reason FROM held_tasks WHERE id = ?`)
      .get(id) as {
      id: string;
      repoPath: string;
      input: string;
      createdAt: number;
      reason: string;
    } | null;
    if (!r) return null;
    return {
      ...r,
      input: JSON.parse(r.input) as StandardCreateInput,
      reason: r.reason as HeldReason,
    };
  }

  removeHeldTask(id: string): void {
    this.db.run(`DELETE FROM held_tasks WHERE id = ?`, [id]);
    this.db.run(`DELETE FROM settings WHERE key = ?`, [`codexHeldAccount:${id}`]);
  }

  /** Replace a held task's stored input (e.g. an operator edited it while it stays
   *  held). repoPath mirrors input.repoPath so a repo change updates both columns. */
  updateHeldTask(id: string, input: StandardCreateInput): void {
    this.db.run(`UPDATE held_tasks SET repoPath = ?, input = ? WHERE id = ?`, [
      input.repoPath,
      JSON.stringify(input),
      id,
    ]);
  }

  // ── base-moved notices (#2589) ─────────────────────────────────────────────

  getBaseNotice(sessionId: string): { sha: string; notifiedAt: number | null } | null {
    return (
      (this.db
        .query(`SELECT sha, notifiedAt FROM base_notices WHERE sessionId = ?`)
        .get(sessionId) as { sha: string; notifiedAt: number | null } | null) ?? null
    );
  }

  /** Record the base tip a session now knows about. `notifiedAt` null keeps the previous steer
   *  time (a silent advance — the session already contains the tip). */
  setBaseNotice(sessionId: string, sha: string, notifiedAt: number | null): void {
    this.db.run(
      `INSERT INTO base_notices (sessionId, sha, notifiedAt) VALUES (?, ?, ?)
       ON CONFLICT(sessionId) DO UPDATE SET sha = excluded.sha,
         notifiedAt = COALESCE(excluded.notifiedAt, base_notices.notifiedAt)`,
      [sessionId, sha, notifiedAt],
    );
  }

  // ── operator schedules (#3469) ─────────────────────────────────────────────

  private hydrateSchedule(r: ScheduleRow): Schedule {
    return {
      id: r.id,
      repoPath: r.repoPath,
      name: r.name,
      prompt: r.prompt,
      days: r.days,
      times: JSON.parse(r.timesJson) as string[],
      interval: r.intervalJson ? (JSON.parse(r.intervalJson) as ScheduleInterval) : null,
      usageLimit: r.usageLimitJson ? JSON.parse(r.usageLimitJson) : null,
      tokenBudget: r.tokenBudget ?? null,
      enabled: !!r.enabled,
      launch: JSON.parse(r.launchJson) as ScheduleLaunch,
      baselineAt: r.baselineAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  /** All schedules, or one repo's, oldest first. */
  listSchedules(repoPath?: string): Schedule[] {
    const rows = (
      repoPath === undefined
        ? this.db.query(`SELECT * FROM schedules ORDER BY createdAt`).all()
        : this.db
            .query(`SELECT * FROM schedules WHERE repoPath = ? ORDER BY createdAt`)
            .all(repoPath)
    ) as ScheduleRow[];
    return rows.map((r) => this.hydrateSchedule(r));
  }

  getSchedule(id: string): Schedule | null {
    const r = this.db.query(`SELECT * FROM schedules WHERE id = ?`).get(id) as ScheduleRow | null;
    return r ? this.hydrateSchedule(r) : null;
  }

  /** Insert a schedule. `baselineAt` = now, so slots already past today never fire. */
  insertSchedule(input: ScheduleInput, now: number): Schedule {
    const id = randomUUID();
    this.db.run(
      `INSERT INTO schedules (id, repoPath, name, prompt, days, timesJson, intervalJson, usageLimitJson, tokenBudget, enabled, launchJson,
         baselineAt, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.repoPath,
        input.name,
        input.prompt,
        input.days,
        JSON.stringify(input.times),
        input.interval ? JSON.stringify(input.interval) : null,
        input.usageLimit ? JSON.stringify(input.usageLimit) : null,
        input.tokenBudget ?? null,
        input.enabled ? 1 : 0,
        JSON.stringify(input.launch),
        now,
        now,
        now,
      ],
    );
    return this.getSchedule(id)!;
  }

  /** Replace a schedule's editable fields (repoPath stays). `rebaseline` re-stamps `baselineAt`
   *  — the caller passes it on enable and on a cadence change. */
  updateSchedule(id: string, input: ScheduleInput, now: number, rebaseline: boolean): void {
    this.db.transaction(() => {
      this.db.run(
        `UPDATE schedules SET name = ?, prompt = ?, days = ?, timesJson = ?, intervalJson = ?, usageLimitJson = ?, tokenBudget = ?, enabled = ?,
         launchJson = ?, baselineAt = CASE WHEN ? THEN ? ELSE baselineAt END, updatedAt = ?
       WHERE id = ?`,
        [
          input.name,
          input.prompt,
          input.days,
          JSON.stringify(input.times),
          input.interval ? JSON.stringify(input.interval) : null,
          input.usageLimit ? JSON.stringify(input.usageLimit) : null,
          input.tokenBudget ?? null,
          input.enabled ? 1 : 0,
          JSON.stringify(input.launch),
          rebaseline ? 1 : 0,
          now,
          now,
          id,
        ],
      );
      if (!input.enabled || rebaseline) {
        this.db.run(
          `UPDATE schedule_runs SET outcome = 'skipped:limit-expired', reason = ?
         WHERE scheduleId = ? AND outcome = 'waiting:limit'`,
          [input.enabled ? "cadence-changed" : "disabled", id],
        );
      }
    })();
  }

  /** Delete a schedule and its run log. Sessions keep their (now dangling) `scheduleId`. */
  deleteSchedule(id: string): boolean {
    return this.db.transaction(() => {
      this.db.run(`DELETE FROM schedule_runs WHERE scheduleId = ?`, [id]);
      return this.db.run(`DELETE FROM schedules WHERE id = ?`, [id]).changes === 1;
    })();
  }

  /** #3469: link a fresh session to its schedule. Written after the INSERT (like the bootstrap
   *  stack) so COLS' hand-counted placeholder list stays untouched. */
  private setSchedule(s: Session, run?: StandardCreateInput["scheduleRun"]): Session {
    if (!s.scheduleId) return { ...s, scheduleId: null, scheduleName: null };
    this.db.run(`UPDATE sessions SET scheduleId = ? WHERE id = ?`, [s.scheduleId, s.id]);
    if (run) this.bindScheduleBudget(s.id, s.scheduleId, run.slotKey, run.tokenBudget);
    const r = this.db.query(`SELECT name FROM schedules WHERE id = ?`).get(s.scheduleId) as {
      name: string;
    } | null;
    return { ...s, scheduleName: r?.name ?? null };
  }

  /** Claim a slot (`claimed` row). True only for the ONE caller whose insert landed. */
  claimScheduleRun(scheduleId: string, slotKey: string, now: number): boolean {
    return (
      this.db.run(
        `INSERT INTO schedule_runs (scheduleId, slotKey, outcome, at) VALUES (?, ?, 'claimed', ?)
         ON CONFLICT(scheduleId, slotKey) DO NOTHING`,
        [scheduleId, slotKey, now],
      ).changes === 1
    );
  }

  hasScheduleRun(scheduleId: string, slotKey: string): boolean {
    return !!this.db
      .query(`SELECT 1 FROM schedule_runs WHERE scheduleId = ? AND slotKey = ?`)
      .get(scheduleId, slotKey);
  }

  /** Record how a claimed slot ended. */
  settleScheduleRun(
    scheduleId: string,
    slotKey: string,
    outcome: ScheduleOutcome,
    extra: { sessionId?: string | null; reason?: string | null; usage?: ScheduleRun["usage"] } = {},
  ): void {
    this.db.run(
      `UPDATE schedule_runs SET outcome = ?, sessionId = ?, reason = ?,
         usageJson = CASE WHEN ? THEN ? ELSE usageJson END
       WHERE scheduleId = ? AND slotKey = ?`,
      [
        outcome,
        extra.sessionId ?? null,
        extra.reason ?? null,
        extra.usage !== undefined ? 1 : 0,
        extra.usage ? JSON.stringify(extra.usage) : null,
        scheduleId,
        slotKey,
      ],
    );
  }

  /**
   * Record that a scheduled session's run turned out to be a no-op, with the agent's summary as
   * the reason. Targets the run this session owns (`spawned`, `spawned:failover`, or already `noop`).
   * A run that was held and released later carries no sessionId, so the fallback is the schedule's
   * LATEST firing (overlap/stale skips aside) — only while that firing is still an unowned `held`
   * row, never an older one. Returns false when no row matched; the caller must not close then.
   */
  markScheduleRunNoop(sessionId: string, scheduleId: string, summary: string): boolean {
    if (this.get(sessionId)?.usagePause?.reason === "budget") return false;
    const bySession = this.db.run(
      `UPDATE schedule_runs SET outcome = 'noop', reason = ?
       WHERE scheduleId = ? AND sessionId = ? AND outcome IN ('spawned', 'spawned:failover', 'noop')`,
      [summary, scheduleId, sessionId],
    );
    if (bySession.changes > 0) return true;
    const held = this.db.run(
      `UPDATE schedule_runs SET outcome = 'noop', reason = ?, sessionId = ?
       WHERE id = (SELECT id FROM schedule_runs WHERE scheduleId = ?
                   AND outcome NOT LIKE 'skipped:%' ORDER BY at DESC, id DESC LIMIT 1)
         AND outcome = 'held' AND sessionId IS NULL`,
      [summary, sessionId, scheduleId],
    );
    return held.changes > 0;
  }

  /** A relaunch replaced `fromSessionId` with `toSessionId`: its schedule run follows. */
  repointScheduleRun(fromSessionId: string, toSessionId: string): void {
    const budget = this.scheduleBudget(fromSessionId);
    const replacement = this.get(toSessionId);
    const prior = this.db
      .query(`SELECT scheduleBudgetEnded FROM sessions WHERE id = ?`)
      .get(fromSessionId) as { scheduleBudgetEnded: number } | null;
    this.db.transaction(() => {
      if (budget && replacement && prior?.scheduleBudgetEnded === 0) {
        if ((replacement.agentProvider ?? "claude") === "codex")
          this.db.run(
            `UPDATE schedule_runs SET budgetNotApplied = 'codex', tokensUsed = NULL WHERE sessionId = ? AND outcome != 'stopped:budget'`,
            [fromSessionId],
          );
        else
          this.db.run(`UPDATE sessions SET scheduleBudgetJson = ? WHERE id = ?`, [
            JSON.stringify({ tokenBudget: budget.tokenBudget, tokensUsed: null }),
            toSessionId,
          ]);
      }
      this.db.run(
        `UPDATE sessions SET scheduleBudgetEnded = (SELECT scheduleBudgetEnded FROM sessions WHERE id = ?) WHERE id = ?`,
        [fromSessionId, toSessionId],
      );
      this.db.run(`UPDATE schedule_runs SET sessionId = ? WHERE sessionId = ?`, [
        toSessionId,
        fromSessionId,
      ]);
    })();
  }

  private hydrateScheduleRun(
    row: Omit<ScheduleRun, "usage"> & { usageJson: string | null },
  ): ScheduleRun {
    const { usageJson, ...run } = row;
    return { ...run, usage: usageJson ? JSON.parse(usageJson) : null };
  }

  getScheduleRun(scheduleId: string, slotKey: string): ScheduleRun | null {
    const row = this.db
      .query(`SELECT * FROM schedule_runs WHERE scheduleId = ? AND slotKey = ?`)
      .get(scheduleId, slotKey) as
      (Omit<ScheduleRun, "usage"> & { usageJson: string | null }) | null;
    return row ? this.hydrateScheduleRun(row) : null;
  }

  /** All pending limit waits, without the history display's limit. */
  listWaitingScheduleRuns(scheduleId: string): ScheduleRun[] {
    const rows = this.db
      .query(
        `SELECT * FROM schedule_runs WHERE scheduleId = ? AND outcome = 'waiting:limit' ORDER BY at, id`,
      )
      .all(scheduleId) as (Omit<ScheduleRun, "usage"> & { usageJson: string | null })[];
    return rows.map((row) => this.hydrateScheduleRun(row));
  }

  /** A schedule's runs, newest first. */
  listScheduleRuns(scheduleId: string, limit: number): ScheduleRun[] {
    const rows = this.db
      .query(`SELECT * FROM schedule_runs WHERE scheduleId = ? ORDER BY at DESC, id DESC LIMIT ?`)
      .all(scheduleId, limit) as (Omit<ScheduleRun, "usage"> & { usageJson: string | null })[];
    return rows.map((row) => this.hydrateScheduleRun(row));
  }

  /** True while a session this schedule spawned is still open (not archived). */
  hasOpenScheduledSession(scheduleId: string): boolean {
    return !!this.db
      .query(
        `SELECT 1 FROM sessions WHERE scheduleId = ? AND status != 'archived' AND scheduleBudgetEnded = 0 LIMIT 1`,
      )
      .get(scheduleId);
  }

  /** Drop run rows older than `before`. Safe: a slot that old is past the stale cap, so it can
   *  never be re-considered for firing. */
  pruneScheduleRuns(before: number): void {
    this.db.run(`DELETE FROM schedule_runs WHERE at < ?`, [before]);
  }

  countHeldTasks(): number {
    const row = this.db.query(`SELECT COUNT(*) AS n FROM held_tasks`).get() as { n: number };
    return row.n;
  }

  // ── dispatches (keyed POST /api/sessions, #2761) ───────────────────────────

  /** Claim `id` as a `pending` dispatch. True only for the ONE caller whose insert landed — the
   *  atomic gate that keeps two requests with the same key from both running. */
  reserveDispatch(row: {
    id: string;
    payloadHash: string;
    repoPath: string;
    now: number;
  }): boolean {
    return (
      this.db.run(
        `INSERT INTO dispatches (id, state, payloadHash, repoPath, createdAt, updatedAt)
         VALUES (?, 'pending', ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
        [row.id, row.payloadHash, row.repoPath, row.now, row.now],
      ).changes === 1
    );
  }

  getDispatch(id: string): DispatchRecord | null {
    return (
      (this.db
        .query(
          `SELECT id, state, payloadHash, repoPath, sessionId, heldId, reason, code, httpStatus,
                  createdAt, updatedAt FROM dispatches WHERE id = ?`,
        )
        .get(id) as DispatchRecord | null) ?? null
    );
  }

  /** Record how a `pending` dispatch ended. A no-op on any other state: an outcome is written once. */
  settleDispatch(id: string, o: DispatchOutcome, now = Date.now()): void {
    this.db.run(
      `UPDATE dispatches SET state = ?, sessionId = ?, heldId = ?, reason = ?, code = ?,
         httpStatus = ?, updatedAt = ? WHERE id = ? AND state = 'pending'`,
      [o.state, o.sessionId, o.heldId, o.reason, o.code, o.httpStatus, now, id],
    );
  }

  /** Reserve an id that never arrived as cancelled, so a late submission with it never starts.
   *  False when the id already exists (the caller reads what it is). */
  cancelUnknownDispatch(id: string, now = Date.now()): boolean {
    return (
      this.db.run(
        `INSERT INTO dispatches (id, state, reason, code, httpStatus, createdAt, updatedAt)
         VALUES (?, 'failed', 'dispatch canceled before it arrived', 'dispatch_canceled', 409, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
        [id, now, now],
      ).changes === 1
    );
  }

  /** A held dispatch's task was spawned (manually or by the release sweep): it is now `started`. */
  markHeldDispatchStarted(heldId: string, sessionId: string, now = Date.now()): void {
    this.db.run(
      `UPDATE dispatches SET state = 'started', sessionId = ?, updatedAt = ?
         WHERE heldId = ? AND state = 'held'`,
      [sessionId, now, heldId],
    );
  }

  /** A held dispatch's task was discarded by the operator: it will never start. */
  markHeldDispatchDiscarded(heldId: string, now = Date.now()): void {
    this.db.run(
      `UPDATE dispatches SET state = 'failed', reason = 'held task discarded',
         code = 'held_discarded', httpStatus = 409, updatedAt = ?
         WHERE heldId = ? AND state = 'held'`,
      [now, heldId],
    );
  }

  // ── question_answers (keyed answers to one native question, #4352) ─────────

  /** Claim `key` as a `pending` answer. True only for the ONE caller whose insert landed. */
  reserveQuestionAnswer(
    row: Pick<
      QuestionAnswerRecord,
      "key" | "sessionId" | "repoPath" | "payloadHash" | "decisionRef" | "revision"
    >,
    now = Date.now(),
  ): boolean {
    return (
      this.db.run(
        `INSERT INTO question_answers
           (key, sessionId, repoPath, payloadHash, decisionRef, revision, state, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(key) DO NOTHING`,
        [
          row.key,
          row.sessionId,
          row.repoPath,
          row.payloadHash,
          row.decisionRef,
          row.revision,
          now,
          now,
        ],
      ).changes === 1
    );
  }

  getQuestionAnswer(key: string): QuestionAnswerRecord | null {
    return (
      (this.db
        .query(
          `SELECT key, sessionId, repoPath, payloadHash, decisionRef, revision, state, code,
                  keysSent, keysTotal, createdAt, updatedAt FROM question_answers WHERE key = ?`,
        )
        .get(key) as QuestionAnswerRecord | null) ?? null
    );
  }

  /** Record how a `pending` answer ended. A no-op on any other state: an outcome is written once. */
  settleQuestionAnswer(key: string, o: QuestionAnswerOutcome, now = Date.now()): void {
    this.db.run(
      `UPDATE question_answers SET state = ?, code = ?, keysSent = ?, keysTotal = ?, updatedAt = ?
         WHERE key = ? AND state = 'pending'`,
      [o.state, o.code, o.keysSent, o.keysTotal, now, key],
    );
  }

  // ── session usage snapshots ──────────────────────────────────────────────────

  /** Persist (or overwrite) a per-session authoring spend snapshot. Idempotent:
   *  re-archiving the same sessionId overwrites, never duplicates. */
  upsertSessionUsage(snap: SessionUsageSnapshot): void {
    this.db.run(
      `INSERT INTO session_usage
         (sessionId, desig, name, claudeSessionId, repoPath, model, input, output, cacheRead, cacheWrite, total,
          weightedUnits, cacheReadUnits, messageCount, byModel, rawByModel, createdAt, archivedAt, snapshotAt)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(sessionId) DO UPDATE SET
         desig = excluded.desig,
         name = excluded.name,
         claudeSessionId = excluded.claudeSessionId,
         repoPath = excluded.repoPath,
         model = excluded.model,
         input = excluded.input,
         output = excluded.output,
         cacheRead = excluded.cacheRead,
         cacheWrite = excluded.cacheWrite,
         total = excluded.total,
         weightedUnits = excluded.weightedUnits,
         cacheReadUnits = excluded.cacheReadUnits,
         messageCount = excluded.messageCount,
         byModel = excluded.byModel,
         rawByModel = excluded.rawByModel,
         createdAt = excluded.createdAt,
         archivedAt = excluded.archivedAt,
         snapshotAt = excluded.snapshotAt`,
      [
        snap.sessionId,
        snap.desig,
        snap.name,
        snap.claudeSessionId ?? "",
        snap.repoPath,
        snap.model,
        snap.input,
        snap.output,
        snap.cacheRead,
        snap.cacheWrite,
        snap.total,
        snap.weightedUnits,
        snap.cacheReadUnits,
        snap.messageCount,
        JSON.stringify(snap.byModel),
        JSON.stringify(snap.rawByModel),
        snap.createdAt,
        snap.archivedAt,
        snap.snapshotAt,
      ],
    );
  }

  /** All session usage snapshots, with model maps hydrated from JSON. */
  listSessionUsage(): SessionUsageSnapshot[] {
    const rows = this.db.query(`SELECT * FROM session_usage`).all() as SessionUsageRow[];
    return rows.map((row) => {
      const rawByModel = JSON.parse(row.rawByModel) as Record<string, number>;
      if (Object.keys(rawByModel).length === 0 && row.total > 0) rawByModel.unknown = row.total;
      return {
        ...row,
        byModel: JSON.parse(row.byModel) as Record<string, number>,
        rawByModel,
      };
    });
  }

  /** One session's archive-time usage snapshot, or null when none was recorded
   *  (writer skips operational archetypes / empty transcripts; backfill can miss). */
  getSessionUsage(sessionId: string): SessionUsageSnapshot | null {
    const row = this.db
      .query(`SELECT * FROM session_usage WHERE sessionId = ?`)
      .get(sessionId) as SessionUsageRow | null;
    return row
      ? {
          ...row,
          byModel: JSON.parse(row.byModel) as Record<string, number>,
          rawByModel: JSON.parse(row.rawByModel) as Record<string, number>,
        }
      : null;
  }

  /** Drop a session's archive-time usage snapshot (+ its buckets via FK cascade). Called on
   *  restore/unarchive: the snapshot is archive-final, so once the session is live again it is
   *  provisional — the next archive re-snapshots the (cumulative) transcript. This closes the
   *  restore → replace → re-archive-with-skipped-snapshot staleness: a legacy blank-provenance
   *  row can't survive a restore to be served as the replacement's usage. Idempotent. */
  deleteSessionUsage(sessionId: string): void {
    this.db.run(`DELETE FROM session_usage WHERE sessionId = ?`, [sessionId]);
  }

  // ── per-session usage buckets ────────────────────────────────────────────────

  /** Replace all bucket rows for sessionId atomically.
   *  DELETE existing + INSERT all new in one transaction — idempotent on re-archive.
   *  Requires the parent session_usage row to already exist (FK). */
  replaceSessionUsageBuckets(sessionId: string, buckets: SessionUsageBucket[]): void {
    this.db.transaction(() => {
      this.db.run(`DELETE FROM session_usage_bucket WHERE sessionId = ?`, [sessionId]);
      for (const b of buckets) {
        this.db.run(
          `INSERT INTO session_usage_bucket
             (sessionId, bucketStart, input, output, cacheRead, cacheWrite, weightedUnits, cacheReadUnits, byModel, rawByModel)
           VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [
            // bind the method's sessionId (which scoped the DELETE), not b.sessionId, so a
            // bucket row can never land under a different parent than the one being replaced.
            sessionId,
            b.bucketStart,
            b.input,
            b.output,
            b.cacheRead,
            b.cacheWrite,
            b.weightedUnits,
            b.cacheReadUnits,
            JSON.stringify(b.byModel),
            JSON.stringify(b.rawByModel),
          ],
        );
      }
    })();
  }

  /** Sum bucket rows per session for the given cutoff window.
   *  Selects rows WHERE bucketStart = 0 OR bucketStart >= floorHour(cutoff).
   *  Folds in JS (no SQL SUM) so float math matches archive-time folding. */
  sumSessionUsageBucketsSince(cutoff: number): Map<string, WindowedBucketSum> {
    const floorHour = cutoff - (cutoff % 3_600_000);
    type BucketRow = {
      sessionId: string;
      bucketStart: number;
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      weightedUnits: number;
      cacheReadUnits: number;
      byModel: string;
      rawByModel: string;
    };
    const rows = this.db
      .query(
        `SELECT sessionId, bucketStart, input, output, cacheRead, cacheWrite,
                weightedUnits, cacheReadUnits, byModel, rawByModel
         FROM session_usage_bucket
         WHERE bucketStart = 0 OR bucketStart >= ?`,
      )
      .all(floorHour) as BucketRow[];

    const result = new Map<string, WindowedBucketSum>();
    for (const row of rows) {
      const existing = result.get(row.sessionId);
      const rowByModel = JSON.parse(row.byModel) as Record<string, number>;
      const rowRawByModel = JSON.parse(row.rawByModel) as Record<string, number>;
      const rowRawTotal = row.input + row.output + row.cacheRead + row.cacheWrite;
      if (Object.keys(rowRawByModel).length === 0 && rowRawTotal > 0) {
        rowRawByModel.unknown = rowRawTotal;
      }
      if (!existing) {
        result.set(row.sessionId, {
          input: row.input,
          output: row.output,
          cacheRead: row.cacheRead,
          cacheWrite: row.cacheWrite,
          weightedUnits: row.weightedUnits,
          cacheReadUnits: row.cacheReadUnits,
          byModel: { ...rowByModel },
          rawByModel: { ...rowRawByModel },
        });
      } else {
        existing.input += row.input;
        existing.output += row.output;
        existing.cacheRead += row.cacheRead;
        existing.cacheWrite += row.cacheWrite;
        existing.weightedUnits += row.weightedUnits;
        existing.cacheReadUnits += row.cacheReadUnits;
        for (const [model, units] of Object.entries(rowByModel)) {
          existing.byModel[model] = (existing.byModel[model] ?? 0) + units;
        }
        for (const [model, tokens] of Object.entries(rowRawByModel)) {
          existing.rawByModel[model] = (existing.rawByModel[model] ?? 0) + tokens;
        }
      }
    }
    return result;
  }

  /** Sum weighted units per hour across ALL sessions' persisted buckets, for the timeline.
   *  Selects rows WHERE bucketStart >= floorHour(cutoff) AND bucketStart != 0 (the timeless
   *  bucket has no placeable hour). cutoff===0 ⇒ all timestamped buckets. Returns a map keyed
   *  by bucketStart (ms-epoch hour) → Σ weightedUnits.
   *  Folds in JS (no SQL SUM) so float math matches archive-time folding, exactly as
   *  sumSessionUsageBucketsSince does. */
  sumUsageUnitsByHourSince(cutoff: number): Map<number, number> {
    const floorHour = cutoff - (cutoff % 3_600_000);
    const rows = this.db
      .query(
        `SELECT bucketStart, weightedUnits
         FROM session_usage_bucket
         WHERE bucketStart != 0 AND bucketStart >= ?`,
      )
      .all(floorHour) as { bucketStart: number; weightedUnits: number }[];
    const result = new Map<number, number>();
    for (const row of rows) {
      result.set(row.bucketStart, (result.get(row.bucketStart) ?? 0) + row.weightedUnits);
    }
    return result;
  }

  /** Distinct sessionIds that have at least one bucket row. */
  bucketedSessionIds(): Set<string> {
    const rows = this.db.query(`SELECT DISTINCT sessionId FROM session_usage_bucket`).all() as {
      sessionId: string;
    }[];
    return new Set(rows.map((r) => r.sessionId));
  }
}
