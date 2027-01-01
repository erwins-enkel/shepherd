import type { RepoLeitrechnerService, RepoLeitrechnerStatus } from "./repo-leitrechner";
import { classifyClaim, epicClaimBlockers, logClaim, type ClaimDiagnostic } from "./drain-claims";
import type { CapacityCheck } from "./codex-capacity";
import type { RepoConfig, SessionStore } from "./store";
import { codeReviewGate } from "./forge/claude-ship";
import type { EpicStructure, GitForge, GitState, Issue, PrStatus } from "./forge/types";
import type { AgentProvider, CreateSessionInput, Session, SessionArchiveReason } from "./types";
import type { SessionStateChange } from "./session-snapshot";
import type { UsageLimits } from "./usage-limits";
import {
  recordEpicIntegrationIfChild,
  recordIncrementalStackLanding,
  settleMergedSession,
} from "./merge-teardown";
import { isFullAuto } from "./full-auto";
import { issueSpawnPrompt } from "./issue-spawn-prompt";
import { promptIssues } from "./prompt-issue";
import {
  ACTIVE_LABEL,
  buildRunSummary,
  slotHolders,
  computeNext,
  drainEnabled,
  selectCandidates,
  mappedIssueSet,
  needsOpenPrCheck,
  ARCHIVED_MAPPING_GRACE_MS,
  nextCandidate,
  type AutoSessionView,
  type MappedSessionView,
  type DrainDecision,
  type DrainRepoState,
  type HoldReason,
  type RunSummary,
  type StandalonePool,
} from "./drain-core";
import { bootstrapMissing } from "./bootstrap";
import {
  archivedReviewSessions,
  assembleEpic,
  withIntegrationFacts,
  withRetiredPrs,
} from "./epic-model";
import { withEpicTiming } from "./epic-timing";
import { forecastEpic } from "./epic-forecast";
import { repoLeadTimes } from "./delivery-metrics";
import {
  epicIntegrationBranch as epicBranchName,
  sessionEpicParent,
  branchReferencesEpic,
} from "./epic-branch";
import {
  epicQuiescentForCadenceRebase,
  epicLandingLocked,
  effectiveEpicLanding,
  epicNotYetStarted,
  unlandedPredecessorEpics,
  queuedEpicRun,
  selectEpicCandidates,
  type Epic,
  type EpicChild,
  type EpicChildElsewhere,
  type EpicChildRemoteSettle,
  type RemoteSettlePending,
  type RemoteSettleReason,
  type EpicQueueEntry,
  type EpicRun,
  type EpicStackContext,
} from "./epic-core";
import { decomposeEpicChains } from "./epic-chains";
import {
  bottomMostUnmergedPr,
  buildStackSpawnPlan,
  deadStackBaseAction,
  detectStackWedge,
  epicChildBaseOk,
  hasLiveStackedSuccessor,
  isStackedBase,
  EPIC_STACK_COMPOSE_TTL_MS,
  landedStackChildren,
  liveChainSegment,
  planStackComposition,
  stackRetireGate,
  stackRootedAt,
  wedgeCleared,
  type EpicStackMember,
  type StackComposition,
  type StackPredecessorFact,
  type StrandedChildFact,
  type WedgeChildFact,
} from "./epic-stack";
import { detectMigrationPaths } from "./epic-migrations";
import { effectiveProtectedPaths, protectedMatches } from "./protected-paths";
import {
  anyLiveRepairSession,
  buildRollup,
  incrementalRollup,
  completedEpicRows,
  computeLandingReady,
  enrichLandingEpics,
  EPIC_LANDING_STRANDED_MS,
  LANDING_REPAIR_CAP,
  LANDING_RERUN_CAP,
  publicCompletedEpic,
  storeEnrichDeps,
  type CompletedEpic,
  type CompletedEpicChild,
  type EpicLandingState,
} from "./completed-epic";
import { buildLandingPrTitle, buildLandingPrBody, type LandingManualStep } from "./epic-landing";
import { collectLandingManualSteps } from "./epic-landing-steps";
import { parseEpicBody } from "./epic-parse";
import { diagnoseEpic, type EpicDiagnosis } from "./epic-diagnosis";
import { noCiMergeHeld, repoHasNoCiCached } from "./checks-gate";
import { verdictGateFailure } from "./automerge-core";
import {
  EmptyDiffError,
  MergeEnqueuedError,
  MergePendingError,
  type StackInfo,
} from "./forge/types";
import { readEpicStructureByParts } from "./forge/epic-structure";
import { config } from "./config";
import { resolveSpawnAgentProvider } from "./agent-provider";
import { rebaseLandingBranch, isUnionDriverReady, branchBehindDefault } from "./landing-rebase";
import { LandingPrReads } from "./landing-pr-reads";
import { LandingGateWatch } from "./landing-gate-watch";
import type { OpenPrSnapshotService } from "./open-pr-snapshot";
import type { NotifyInput } from "./push";
import type { StartEntry } from "./start-queue-core";
import {
  placementQuery,
  requirementsFromLabels,
  routeOf,
  type ChildRoute,
} from "./drain-placement";
import {
  landableRemotePr,
  remoteChildGate,
  remoteSettleGate,
  settleRefusalReason,
  type IntegratedDispatch,
  type RemoteSettleOutcome,
  type RemoteWork,
} from "./drain-remote";
import type { Capability } from "./remote-instances/capabilities";
import type { Placement, PlacementDecision } from "./remote-instances/placement";
import type { RemoteOutcome } from "./remote-instances/dispatch";
import type { MirroredSession, SessionHost } from "./remote-instances/sessions";

/** #645 (c): re-scan the host for stray `epic/*` branches at most this often per epic. The
 *  scan is an advisory divergence warning, not gating — a 5-minute staleness is harmless and
 *  keeps `gh api matching-refs` off the per-pump hot path. */
const EPIC_BRANCH_SCAN_TTL_MS = 5 * 60_000;

/** #2070: the "nothing is stack-held" answer, shared so every non-stacked repo's state carries the
 *  same empty set instead of allocating one per pump iteration. */
const EMPTY_SESSION_SET: ReadonlySet<string> = new Set<string>();

/** #790: after a drain spawn for an issue fails (e.g. worktree isolation aborted), back off
 *  re-attempting that issue for this long. Without it, abort + the ~30s tick would loop
 *  spawn→abort→re-claim with GitHub label-API churn. A transient failure self-heals after the
 *  window; a persistent one stops churning. */
const SPAWN_FAIL_COOLDOWN_MS = 5 * 60_000;
/** #4025: how long an orphaned claim must block a running epic before `epicClaimAutoRelease`
 *  frees it. Fixed; the clock is in-memory, so a restart restarts the grace. */
export const EPIC_CLAIM_AUTO_RELEASE_MS = 30 * 60_000;
/** #4025: claims stamped by a spawn that has not finished yet (`[{repoPath, number, at}]`). A
 *  process killed between the stamp and the persisted session leaves its entry for the next
 *  tick to settle. */
export const PENDING_CLAIMS_KEY = "drain:pending-claims";
interface PendingClaim {
  repoPath: string;
  number: number;
  at: number;
}
const samePendingClaim = (a: PendingClaim, repoPath: string, number: number) =>
  a.repoPath === repoPath && a.number === number;

/** #1757: can this forge create the epic integration branch? A forge that resolves but lacks
 *  `ensureBranch` (Gitea/local) genuinely cannot — that drives the operator-facing
 *  NO_INTEGRATION_BRANCH_WARNING. An ABSENT forge is a different, unknown condition (we couldn't
 *  ask), so it reports `true` (no warning): the warning states a specific fact about the forge, and
 *  asserting it when no forge resolved would be telling the operator something untrue. */
function forgeCanEnsureBranch(forge: GitForge | null | undefined): boolean {
  return forge ? forge.ensureBranch != null : true;
}

/** #1757: `forge.ensureBranch` THREW while resolving an epic child's spawn base, so the integration
 *  branch could not be ensured. Thrown by resolveSpawnBase and caught (typed) in doSpawn, which
 *  records `epicBase` on the spawn-failure entry so the drain can surface an `epic_base_unavailable`
 *  hold. TYPED deliberately: doSpawn's catch also wraps `service.create()`, so an untyped marker
 *  would turn ANY epic-child spawn failure (sandbox hold, provider error, transient create error)
 *  into a mislabeled, epic-wide hold. Carries the branch for the operator-facing detail. */
class EpicBaseUnavailableError extends Error {
  constructor(
    readonly integrationBranch: string,
    cause?: unknown,
  ) {
    super(`epic integration branch \`${integrationBranch}\` could not be ensured on the forge`);
    this.name = "EpicBaseUnavailableError";
    this.cause = cause;
  }
}

/** #645 (Task 2): once a child's PR is found targeting the wrong base, don't re-pay the
 *  `prReviewMeta` API call on every pump while the operator hasn't fixed it — recheck at most
 *  this often per child. Bounds the cost to ≤1 call/child/~60s while a child stays blocked. */
const EPIC_BASE_RECHECK_TTL_MS = 60_000;
/** #1401: one reconcile sweep per epic per this window (plus one on the first tick after a
 *  restart — the throttle map is in-memory). Slow on purpose: the sweep is convergence repair
 *  for merges whose event-time recording was missed, not a hot path. */
const EPIC_RECONCILE_TTL_MS = 5 * 60_000;
/** The epic forecast prices a step from the repo's epic steps integrated in this window — the
 *  same 30 days as its lead-time fallback. */
const EPIC_STEP_WINDOW_MS = 30 * 86_400_000;

/** Cap on epic-landing-PR open attempts (#635, Stage B). A failed `openPr` flips the
 *  `epic_completed` row to `landingState:'error'` and increments `landingAttempts`; the
 *  autonomous tick retries until this many failures, then PARKS the row in `error` —
 *  still surfaced on the band, but excluded from the retry set so it makes no further
 *  forge calls. Bounds the cost of a permanently-broken landing (no perpetual retry). */
const MAX_LANDING_ATTEMPTS = 5;

/** Provisional banner prepended to the body of a #1664 pre-warm DRAFT landing PR — signals the PR
 *  was opened early to warm CI while the epic is still draining, so its body/child list are not yet
 *  final (Task 3's completion rebuild uses the plain builder, dropping this marker). Forge data
 *  authored by Shepherd (like `buildLandingPrBody`), passed verbatim to GitHub — NEVER i18n'd. */
const PREWARM_DRAFT_NOTICE =
  "> ⚠️ Pre-warm draft — CI is being warmed while the epic drains; the body and child list are finalized when the epic lands.\n\n";

/** The completed-epic row fields the red-landing rerun (C) + repair escalation read (#2872: the
 *  rerun budget is persisted on the row, see {@link LANDING_RERUN_CAP}). */
type LandingRerunRow = {
  landingRepairCount: number;
  parentTitle: string;
  landingPrUrl: string | null;
  landingRerunHead: string | null;
  landingRerunCount: number;
  landingRerunUnavailable: boolean;
};

/** #1841: one lifetime AUTO conflict-rework attempt per epic landing PR (durable via
 *  `landingConflictReworkCount`, independent of the CI-repair budget). The operator's manual
 *  "Resolve conflicts" dispatch bypasses it. Exhausted ⇒ the row stays conflict-paused. */
const LANDING_CONFLICT_REWORK_CAP = 1;

/** #1841: a running epic's integration branch is rebased onto the default branch at most this often
 *  (and only in a quiescent window — see epicQuiescentForCadenceRebase), keeping drift small so the
 *  landing-time rebase stays a rebase, not a rework. */
const CADENCE_REBASE_INTERVAL_MS = 60 * 60_000;
/** #3101: a running epic's integration branch first seen behind the default branch this long ago
 *  holds new spawns (`epic_base_stale`) until the epic is quiescent and the rebase can run. */
const BASE_STALE_HOLD_MS = 4 * 60 * 60_000;
/** #3101: auto base-rework agents per conflict episode of a running epic's integration branch (the
 *  episode ends when the branch follows the default branch again) — the first plus one retry. The
 *  manual dispatch bypasses it. */
const EPIC_BASE_REWORK_CAP = 2;

/** #3101: the running epic a base-freshness pass acts on. */
interface EpicBaseTarget {
  key: string;
  parent: number;
  parentTitle: string;
  branch: string;
  defaultBranch: string;
  /** No child running/in review and no session based on the branch — safe to force-push. */
  quiescent: boolean;
}

/** #3957: the running integration epic whose remote children a remote-retire pass may land. */
interface RemoteRetireTarget {
  key: string;
  parent: number;
  pinned: string;
  forge: GitForge;
  /** Un-integrated children sent to another machine by this drain, with no live session here. */
  children: EpicChild[];
  work: ReadonlyMap<number, RemoteWork>;
  sent: ReadonlyMap<number, SessionHost>;
}

/** #3957: where a remote child runs, for its trouble hold — its session there as the UI names a
 *  mirrored one (`machine · TASK-n`), else the machine, issue and PR. */
function remoteChildLabel(child: number, pr: number, t: RemoteRetireTarget): string {
  const w = t.work.get(child);
  if (w?.desig) return `${w.host.name} · ${w.desig}`;
  const host = w?.host ?? t.sent.get(child);
  return `${host ? `${host.name} · ` : ""}#${child} · PR #${pr}`;
}

/** Outcome of the operator-triggered {@link DrainService.repairLandingCi} (#2872). */
export type RepairLandingCiResult =
  | { ok: true }
  | {
      ok: false;
      error: "no-landing" | "unsupported" | "busy" | "repairing" | "not-red" | "spawn-failed";
    };

/** Outcome of the operator-triggered {@link DrainService.resolveLandingConflict}. */
export type ResolveLandingConflictResult =
  | { ok: true }
  | {
      ok: false;
      error:
        "no-landing" | "unsupported" | "busy" | "repairing" | "not-conflicting" | "spawn-failed";
    };

/** Auto-land merge-error guardrails (#1044) — mirror AutoMergeService's per-head cap + backoff.
 *  After this many consecutive merge failures on the SAME landing-PR head, back the epic off so it
 *  stops re-firing forge.merge each tick; one retry per backoff window thereafter. In-memory only
 *  (a merge failure is NOT persisted on the row — `landingAttempts`/`error` track the OPEN action,
 *  not the merge — so the manual CTA and the next eligible tick can still retry). */
const LAND_MERGE_ERROR_CAP = 3;
const LAND_MERGE_BACKOFF_MS = 300_000;
import {
  clampCodexModelForAuth,
  drainSpawnModel,
  modelForProviderOrDefault,
  resolveProviderDefaultModelSetting,
  type CodexAuthMode,
} from "./default-model";
import { readCodexAuthMode } from "./codex-auth";
import {
  drainSpawnEffort,
  resolveDefaultEffortSetting,
  resolveProviderDefaultEffortSetting,
} from "./default-effort";
import { homedir } from "node:os";
import {
  resolveProfile,
  autoHoldCode,
  codexAutoHoldReason,
  egressApplies,
  detectBackend,
  safeRealpath,
  type SandboxBackend,
  type SandboxProfile,
} from "./sandbox";
import { defaultSandboxProfile } from "./sandbox-default";
import { detectEgressBackend, type EgressBackend } from "./egress";
import { autoBlockers, remoteIsHttps, type AutoBlockers } from "./auto-blockers";
import { remoteUrl } from "./forge/index";
import { epicBaseDirective, epicStackedBaseDirective } from "./autopilot";
import { parseTargetRepo, resolveTargetRepo, sessionIssue, targetsOtherRepo } from "./target-repo";
import { isShelved } from "./shelve";
import { isUsagePaused } from "./schedule-pause";

/** #1071: After this many consecutive driver-absent / driver-broken results without a successful
 *  rebase, escalate to the operator (pauseReason='driver'). Keeps a persistently-misconfigured
 *  clone from silently retrying forever while giving transient registration glitches a few chances
 *  to self-heal before surfacing. */
const DRIVER_MISS_CAP = 3;

/** Live per-repo drain status pushed to the client (and used for bootstrap). */
export interface DrainStatus {
  leitrechnerStatus?: RepoLeitrechnerStatus;
  repoPath: string;
  enabled: boolean;
  /** Held on trouble (blocked / changes_requested / error) — an operator banner. */
  paused: boolean;
  /** The HoldReason.code when holding; null while active (spawning/retiring). */
  reason: string | null;
  /** HoldReason.detail (a desig or pct) when holding; else null. */
  detail: string | null;
  /** Candidate issues not yet mapped to a session. */
  queued: number;
  /** Non-archived auto sessions for the repo (counts toward cap). */
  inFlight: number;
  /** maxAuto. */
  max: number;
  /** Parent issue number when an epic is running; null in label-mode. */
  epicParent: number | null;
  /** The repo's usage ceiling (%) the `usage` hold compares against. */
  usageCeilingPct: number;
  /** The running epic's run lifted the usage ceiling (`epic_run.ignoreUsageCeiling`). */
  usageCeilingIgnored: boolean;
  /** Read-only run picture (leading / winding-down epics, slot holders, next). Optional on the
   *  wire; the drain always sets it. */
  runSummary?: RunSummary;
  claimDiagnostics?: ClaimDiagnostic[];
  claimDiagnosticsFailed?: boolean;
  /** #4303: the repo-rules fetch failed this many times in a row; next background attempt at
   *  `retryAt` (epoch ms). Absent below the notice threshold. */
  configFetchFailing?: { failures: number; retryAt: number };
  /** #3016: integrated children of this repo whose session on the machine that ran them is still
   *  to settle there, and why — also once the epic's record is gone. Optional on the wire. */
  remoteSettle?: RemoteSettlePending[];
}

/** True while the repo's epic run is running with the usage ceiling lifted. A paused or idle row
 *  never carries the flag (the store clears it), but the status check keeps that explicit here. */
function usageCeilingLifted(run: EpicRun | null): boolean {
  return run?.status === "running" && run.ignoreUsageCeiling === true;
}

/** #3102: children of `parent` whose PR merged out of band into a non-epic branch — an archived
 *  `merged` session for a not-integrated child that has no live session now. Store-only. */
function offEpicMerges(
  repoPath: string,
  parent: number,
  all: Session[],
  integrated: ReadonlySet<number>,
): { childNumber: number; spawnBase: string }[] {
  const mine = all.filter(
    (x) =>
      x.repoPath === repoPath && x.auto && x.issueNumber != null && sessionEpicParent(x) === parent,
  );
  const live = new Set(mine.filter((x) => x.status !== "archived").map((x) => x.issueNumber));
  const out = new Map<number, string>();
  for (const x of mine) {
    if (x.archiveReason !== "merged" || x.status !== "archived") continue;
    if (integrated.has(x.issueNumber!) || live.has(x.issueNumber)) continue;
    out.set(x.issueNumber!, x.baseBranch);
  }
  return [...out].map(([childNumber, spawnBase]) => ({ childNumber, spawnBase }));
}

/** #4025: {@link epicClaimBlockers} for a RUNNING epic only — a paused one already reads as paused,
 *  and label mode (no children) has none. */
function runningEpicClaimBlockers(
  run: EpicRun | null,
  children: EpicChild[],
  stack: EpicStackContext | undefined,
  claims: ClaimDiagnostic[],
  mapped: ReadonlySet<number>,
): number[] {
  return run?.status === "running" ? epicClaimBlockers(children, stack, claims, mapped) : [];
}

/** #3245: live auto sessions working an issue of `repoPath` — its own sessions AND those routed to
 *  the ticket's target repo — paired with that issue number. */
function liveIssueSessionsFor(
  all: Session[],
  repoPath: string,
): { s: Session; issueNumber: number }[] {
  return all.flatMap((s) => {
    const issue = sessionIssue(s);
    if (!issue || issue.repoPath !== repoPath || !s.auto || s.status === "archived") return [];
    return [{ s, issueNumber: issue.number }];
  });
}

/** #3245: sessions running in another repo for an issue of `repoPath`, as dedup views keyed by
 *  that issue. Branch-less: their branch lives in the target repo, so this repo's open-PR check
 *  can't speak for them — once past the archive grace they map only through the kept claim. */
function routedHomeViews(all: Session[], repoPath: string): MappedSessionView[] {
  return all
    .filter((s) => s.homeIssueRepoPath === repoPath && s.homeIssueNumber != null)
    .map((s) => ({
      issueNumber: s.homeIssueNumber!,
      status: s.status,
      branch: null,
      archivedAt: s.archivedAt,
    }));
}

/** #4697: live sessions without a linked issue whose prompt says which issues they work, as dedup
 *  views. They hold no claim, so they map only while live. */
function promptIssueViews(repoSessions: Session[], slug: string | null): MappedSessionView[] {
  return repoSessions.flatMap((s) =>
    promptIssues(s, slug).map((issueNumber) => ({
      issueNumber,
      status: s.status,
      branch: null,
      archivedAt: s.archivedAt,
    })),
  );
}

/** One queued backlog issue behind {@link DrainStatus.queued} — the rows the
 *  client's queue popover renders. */
export interface QueuedItem {
  number: number;
  title: string;
  url: string;
}

export interface DrainDeps {
  leitrechner?: Pick<RepoLeitrechnerService, "refresh" | "status">;
  /** #4303: the repo's repo-rules fetch failure streak worth showing, or null. */
  configFetchFailure?: (repoPath: string) => { failures: number; retryAt: number } | null;
  capacity?: CapacityCheck;
  store: Pick<
    SessionStore,
    | "get"
    | "list"
    | "getSetting"
    | "setSetting"
    | "deleteSetting"
    | "getRepoConfig"
    | "getRepoBootstrap"
    | "getReview"
    | "getPrReview"
    | "setEpicProtectedPaths"
    | "archive"
    | "getEpicRun"
    | "setEpicRun"
    | "getEpicRunEnd"
    | "getEpicClock"
    | "listDeliveryFactsForIssues"
    | "listDeliveryFactsForSessions"
    | "listMergedDeliveryFacts"
    | "setSessionBaseBranch"
    | "recordEpicFirstFinish"
    | "listEpicLandingDurations"
    | "listEpicStepDurations"
    | "listEpicQueue"
    | "shiftEpicQueue"
    | "getOrInitEpicIntegrationBranch"
    | "getEpicIntegrationBranch"
    | "getEpicIntegration"
    | "getEpicBaseFreshness"
    | "setEpicBaseFreshness"
    | "listEpicIntegrated"
    | "isEpicIntegratedChild"
    | "epicClaimHoldParent"
    | "recordEpicIntegrated"
    | "upsertDeliveryFact"
    | "listEpicIntegratedDetails"
    | "recordEpicCompleted"
    | "markEpicIncrementalSucceeded"
    | "clearEpicCompletedOnRestart"
    | "listEpicCompleted"
    | "setEpicLandingPr"
    | "setEpicLandingRebaseState"
    | "setEpicLandingRepairCount"
    | "setEpicLandingRerun"
    | "setEpicLandingConflictReworkCount"
    | "setEpicLandingConflictEscalatedAt"
    | "setEpicMigrationPaths"
    | "setEpicLandingManualSteps"
    | "listPostMergeStepsForPr"
    | "latestSessionManualStepsForIssue"
    | "recordEpicStackMember"
    | "listEpicStack"
    | "markEpicStackLanded"
    | "deleteEpicStack"
    | "recordEpicStackWedge"
    | "listEpicStackWedges"
    | "clearEpicStackWedge"
    | "recordEpicBaseMismatch"
    | "clearEpicBaseMismatch"
    | "getEpicBaseMismatch"
    | "listEpicBaseMismatches"
  >;
  service: {
    create(input: CreateSessionInput): Promise<Session>;
    archive(
      id: string,
      reapKeys?: string[],
      reason?: SessionArchiveReason,
      automatic?: boolean,
    ): Promise<number>;
  };
  resolveForge: (repoPath: string) => GitForge | null;
  /** A cold repo (#2837): forge reads serve their cache and start no new call. */
  frozen?: (repoPath: string) => boolean;
  prCache: { snapshot(): Record<string, GitState> };
  usage: { limits(now: number): UsageLimits };
  /** Candidate repo paths (e.g. listRepos output). */
  repos: () => string[];
  /** → events.emit("drain:status", status). */
  emitStatus: (status: DrainStatus) => void;
  /** → events.emit("session:archived", {id}). */
  emitArchived: (id: string) => void;
  /** → prPoller.drop(id). */
  dropPrCache: (id: string) => void;
  /** → events.emit("epic:update", epic). Optional — absent in tests that don't need it. */
  emitEpic?: (epic: Epic) => void;
  /** #3107: an ACTIVE bootstrap repo's red must-haves (`GreenfieldService.mustHavesMissing`).
   *  Absent → none, so the gate hinges on the phases alone. */
  bootstrapMustHaves?: (repoPath: string) => string[];
  /** → events.emit("epic:completed", e). Optional — absent in tests that don't need it. */
  emitEpicCompleted?: (epic: CompletedEpic) => void;
  /** #2858: → events.emit("epic:landing-gate", e) — an open landing row whose gate moved, enriched.
   *  Absent ⇒ the drain skips the landing-gate observation entirely. */
  emitLandingGate?: (epic: CompletedEpic) => void;
  /** #2858: a read of a landing PR neither this tick's passes nor a current snapshot cover — the
   *  shared, TTL-bounded GET read — or null to skip it (e.g. no client connected to notify). */
  landingPrFallback?: (
    repoPath: string,
    forge: GitForge,
    branch: string,
  ) => Promise<PrStatus> | null;
  /** → events.emit("epic:completed-cleared", key). Optional — absent in tests that don't need it. */
  emitEpicCompletedCleared?: (key: { repoPath: string; parentIssueNumber: number }) => void;
  /** → events.emit("session:new", s). Optional — absent in tests that don't need it. */
  emitSessionNew?: (s: Session) => void;
  /** #3245: a ticket names a `Target repo:` no registered repo matches, so the drain refuses to
   *  start it. Called once per (repo, issue) per process. Absent in tests that don't assert it. */
  onTargetRepoUnregistered?: (e: { repoPath: string; issue: number; slug: string }) => void;
  now?: () => number;
  /** Short cache for listIssues (default 10s). */
  issuesTtlMs?: number;
  /** Sandbox backend probe seam (tests inject so no real bwrap spawns); defaults to the
   *  cached real self-test in sandbox.ts. Mirrors SessionService's seam. */
  detectBackend?: () => SandboxBackend;
  /** Egress backend probe seam (tests inject so no real netns/dnsmasq spawns); defaults to
   *  the cached real self-test in egress.ts. Probed only for an autonomous-profile repo
   *  with an FS backend, so a drain-spawned autonomous session is refused-loud when egress
   *  is unavailable. */
  detectEgressBackend?: () => EgressBackend;
  /** #3453: a repo's `origin` URL, or null without one (tests inject); defaults to
   *  `git remote get-url origin`, read fresh so a switched remote shows at once. */
  originUrl?: (repoPath: string) => string | null;
  /** Live Codex auth mode; read per model resolution because login mode can change at runtime. */
  readCodexAuthMode?: () => CodexAuthMode;
  /** #1071: maximum genuine rebase attempts (cap budget). Wired from config.autoMergeRebaseCap
   *  in index.ts; injected directly so tests can set a small cap without touching global config. */
  rebaseCap: number;
  /** #1071: injectable seam for rebaseLandingBranch (tests inject a fake). Defaults to the real
   *  impl (src/landing-rebase.ts) in the constructor. */
  rebaseLandingBranch?: typeof rebaseLandingBranch;
  /** #3101: injectable seam for branchBehindDefault (tests inject a fake). */
  branchBehindDefault?: typeof branchBehindDefault;
  /** #1071: injectable seam for the driver-pause fast-path re-probe (tests inject a fake).
   *  Defaults to the real isUnionDriverReady (src/landing-rebase.ts) in the constructor. */
  isDriverRegistered?: (repoPath: string) => Promise<boolean>;
  /** #1838: push a notification (→ push.notify). Optional — absent in tests that don't assert it.
   *  Used by enterLandingConflict to surface a genuine-conflict landing pause to the operator. */
  notify?: (input: NotifyInput) => Promise<boolean> | void;
  /** #2805: true while GitHub's REST write backoff is engaged (→ restWriteRateLimit.blocked()).
   *  The periodic passes that exist to make REST writes — the landing CI re-run and the epic stack
   *  composition — skip their GitHub work instead of spawning `gh` into another 403. Absent → never
   *  blocked. */
  restWritesBlocked?: () => boolean;
  /** #2873: the repo's PR fingerprint key (→ the pr-poller's repoFreshness), or null without
   *  fingerprint coverage. While it holds, a settled landing PR is not re-read. Absent → no reuse
   *  across ticks (still one read per tick). */
  prFreshness?: (repoPath: string) => string | null;
  /** #2873: the shared open-PR snapshot; a current one may answer a settled landing PR's read.
   *  #3238: also tells whether an archived session's branch still has an open PR. Absent →
   *  per-head reads only, and archived sessions stay mapped. */
  openPrSnapshot?: Pick<OpenPrSnapshotService, "peekCurrent" | "get">;
  /** The memory-pressure start gate (HeavySlotService): a backlog spawn waits in the host's start
   *  queue while the brake holds and starts in order after it. Absent → never holds. */
  startGate?: {
    admitStart(entry: StartEntry): Promise<boolean>;
    forgetStart(key: string): void;
    waitingStart(key: string): boolean;
  };
  /** Other machines (src/drain-placement.ts): a spawn whose labels call for a capability this
   *  machine lacks, or whose epic names another machine, goes there. Absent → every spawn runs
   *  here, as it always did. */
  machines?: DrainMachinePort;
}

/** What the drain needs of the connected machines (wired in index.ts). */
export interface DrainMachinePort {
  /** Some registered machine could take a task (`placementActive`). */
  active(): boolean;
  /** This Shepherd's instance ID. */
  selfId(): string;
  /** The shared machine choice (src/remote-instances/decide.ts) for a spawn in `repoPath`;
   *  `override` null = automatic. */
  decide(
    repoPath: string,
    requirements: Capability[],
    override: string | null,
  ): Promise<PlacementDecision>;
  /** Send a spawn for `issue` to the machine `placement` names, as a remote dispatch keyed
   *  `drain/<issue>/…` (src/drain-remote.ts). `body` is a create body; `repoPath` names the
   *  project here. */
  submit(input: {
    repoPath: string;
    issue: number;
    placement: Placement;
    body: Record<string, unknown>;
  }): Promise<RemoteOutcome>;
  /** The spawns sent from `repoPath` still on their way or running elsewhere, by issue. */
  work(repoPath: string): ReadonlyMap<number, RemoteWork>;
  /** #3957: the issues whose newest drain spawn from `repoPath` started on another machine, and
   *  that machine — mirrored or not ({@link dispatchedElsewhereOf}). Absent: none known. */
  dispatchedElsewhere?(repoPath: string): ReadonlyMap<number, SessionHost>;
  /** #3016: the integrated drain spawns from `repoPath` still to settle on their machines
   *  ({@link integratedDispatchesOf}). Absent: none known. */
  integratedDispatches?(
    repoPath: string,
    integrationOf: (issue: number) => { parentIssueNumber: number; prNumber: number | null } | null,
  ): IntegratedDispatch[];
  /** #3016: the machine's link is open, so a request can reach it. */
  machineOnline?(instanceId: string): boolean;
  /** #3016: a session as the mirror shows it; undefined when it does not. */
  mirroredSession?(sessionId: string): MirroredSession | undefined;
  /** #3016: ask the machine to settle an integrated child it ran (its `settle-integrated`). */
  settle?(
    instanceId: string,
    sessionId: string,
    prNumber: number | null,
  ): Promise<RemoteSettleOutcome>;
}

/** A remote dispatch outcome after which the spawn may be running there: keep its claim. */
const REMOTE_SPAWNED: ReadonlySet<RemoteOutcome["kind"]> = new Set(["started", "held", "unknown"]);

/** #3016: a settle request that did not settle is asked again after this… */
const REMOTE_SETTLE_RETRY_MS = 60_000;
/** …or after this when that machine cannot do it (an older Shepherd) or sees no epic child. */
const REMOTE_SETTLE_SLOW_RETRY_MS = 15 * 60_000;
/** #3016: settle requests one tick sends per repo — a restart re-asks every integrated child once. */
const REMOTE_SETTLE_PER_TICK = 5;

/** #3016: one integrated child's settle on the machine that ran it, as the drain tracks it. */
interface RemoteSettleTrack {
  issue: number;
  parentIssueNumber: number;
  host: SessionHost;
  sessionId: string;
  /** Why it is still open; null before the first look. */
  reason: RemoteSettleReason | null;
  /** No request before this. */
  nextAt: number;
  inFlight: boolean;
  /** Settled there, or nothing left to settle: never asked again in this process. */
  done: boolean;
}

const NO_REMOTE_WORK: ReadonlyMap<number, RemoteWork> = new Map();
const NO_REMOTE_HOSTS: ReadonlyMap<number, SessionHost> = new Map();
const NO_PRS: ReadonlySet<number> = new Set();

/** The start-queue key of a repo's next backlog spawn. */
const drainStartKey = (repoPath: string) => `drain:${repoPath}`;
const MEMORY_HOLD: DrainDecision = { kind: "hold", reason: { code: "memory_pressure" } };

/** A forge that implements the whole stacked-PR surface (#2068). `unstack` is part of it because
 *  #2070's mid-stack repair has no other primitive — GitHub cannot reorder or drop one layer. */
type StackForge = GitForge &
  Required<Pick<GitForge, "stackForPr" | "createStack" | "addToStack" | "unstack">>;

/** Does this forge expose that surface? Branches on the METHODS, never on `kind`: Gitea/Local omit
 *  them, and a future adapter may add them. Narrows, so the composition helpers can call the
 *  methods without re-asserting each one. */
function forgeHasStacks(forge: GitForge | null): forge is StackForge {
  return !!forge?.stackForPr && !!forge.createStack && !!forge.addToStack && !!forge.unstack;
}

/** Everything the #2069 composition helpers need about the epic they are composing, assembled once
 *  per pass so each helper stays a thin forge call + row write. */
interface StackComposeCtx {
  repoPath: string;
  parent: number;
  /** The trunk every stack of this epic must have: its pinned integration branch, or the default
   *  branch for an incremental epic (#3197). */
  pinned: string;
  /** PR number → the epic child it belongs to (live children only). */
  childByPr: Map<number, number>;
  /** child # → the base its session was spawned on, recorded on the stack row. */
  baseByChild: Map<number, string>;
}

/**
 * Side-effect harness for the self-draining work queue. It assembles a
 * {@link DrainRepoState} per repo, calls the pure {@link computeNext} core, and
 * applies the returned decision (spawn / retire / hold), looping until the core
 * holds. Driven by pr-poller events (onGit/onStatus), the archive event
 * (onArchived), and a periodic tick().
 *
 * The drain NEVER merges PRs. A ready session is retired (session archived,
 * pane stopped, worktree removed) and its open, issue-linked PR is left for a
 * human to merge. Archiving frees the concurrency slot so the next backlog item
 * can spawn. When the human merges, the `Closes #N` link auto-closes the issue,
 * preventing re-spawn.
 */
export class DrainService {
  // repoPath lock held across the whole async pump — a concurrent pump for the
  // same repo bails immediately so we never double-spawn/double-retire.
  private pumping = new Set<string>();
  // In-flight guard for ensureLandingPr, keyed `${repoPath}#${parentIssueNumber}`.
  // ensureLandingPr is a read-modify-write across awaits and runs OUTSIDE the per-repo
  // `pumping` lock (reachable from tick(), which has no re-entrancy guard, and from the
  // pumpStep completion edge). Two overlapping resolutions for the same epic would
  // otherwise both read prStatus=none → both openPr (two landing PRs) and both read the
  // same landingAttempts → lose an increment. This set makes the second invocation a
  // no-op; it'll be retried next tick anyway.
  private landingInFlight = new Set<string>();
  /** Landing-repair spawn back-off, keyed `${repoPath}#${parentIssueNumber}` → timestamp of the last
   *  FAILED spawn. A hold/egress/transient refusal must NOT permanently burn the one lifetime attempt
   *  (`landingRepairCount`) — it backs off SPAWN_FAIL_COOLDOWN_MS and retries; only a SUCCESSFUL
   *  spawn increments the durable count (and clears this entry). In-memory (ephemeral). */
  private repairSpawnCooldown = new Map<string, number>();
  // Auto-land (#1044) per-epic merge-error backoff, keyed `${repoPath}#${parentIssueNumber}`:
  // consecutive merge failures on the current landing-PR head + when the epic is blocked until.
  // A new head or a success clears the entry. In-memory (ephemeral); mirrors AutoMergeService.
  private landMergeFail = new Map<string, { head: string; count: number; blockedUntil: number }>();
  /** #4587: each landing PR's changed paths, keyed `${repoPath}#${prNumber}`, with the head they
   *  were read on — a new head re-reads. Successful reads only. In-memory (ephemeral). */
  private landingChangedPaths = new Map<string, { head: string; paths: string[] }>();
  // sessionIds whose claim label onArchived must NOT release. Populated in doRetire
  // (a ready PR stays open → keep the claim so no instance re-spawns it; the human
  // merge auto-closes the issue, retiring the claim) and in onGit ONLY for a merge
  // whose closeIssue FAILED (issue still open → keep the claim). A plain abandon
  // (manual archive, never retired) is absent here, so onArchived drops the label
  // and re-queues the issue. Consumed (deleted) in onArchived.
  private retainClaimOnArchive = new Set<string>();
  private issuesCache = new Map<string, { issues: Issue[]; ts: number; failed?: boolean }>();
  private epicStructureCache = new Map<string, { reads: EpicStructure; ts: number }>();
  // #645 (c): throttle the host epic/* branch scan — keyed `${repoPath}#${parentIssueNumber}`,
  // refreshed at most every EPIC_BRANCH_SCAN_TTL_MS. In-memory only (ephemeral advisory warning;
  // recomputing on restart is fine — no persisted column).
  private epicBranchScanCache = new Map<
    string,
    { at: number; divergent: string[]; failed?: boolean }
  >();
  // #2069: `${repoPath}#${parentIssueNumber}` → last stack-composition pass, plus its in-flight
  // guard (the pass is a read-modify-write across awaits, and tick() has no re-entrancy lock).
  // In-memory on purpose: a restart composes on the next tick and the pass is idempotent.
  private epicStackComposedAt = new Map<string, number>();
  private epicStackInFlight = new Set<string>();
  // #3102: sessionId → when its dead-base candidate was last probed WITHOUT being re-targeted (a
  // hold, a no-op or a failure); re-probed after EPIC_BASE_RECHECK_TTL_MS so a candidate that
  // cannot move costs at most one forge round per minute. In-memory: the pass is idempotent, so a
  // restart only costs one early re-probe.
  private deadBaseCheckedAt = new Map<string, number>();
  // #2070: repoPath → sessionId → when its live-stack confirmation REFUSED at retire (a layer below
  // it is not a landed epic child). The persisted rows cannot predict that answer, so without this
  // the session would be re-selected and consume the pump's one retire attempt every tick, starving
  // the repo's whole drain. Cleared when an epic child integrates, and EXPIRING as well — a layer
  // merged out-of-band (operator, merge train) records through a path that never reaches this map,
  // and a permanently stale hold would be a silent stall. Expiry degrades that to one re-check per
  // window. In-memory: a restart simply re-checks.
  private stackConfirmHeld = new Map<string, Map<string, number>>();
  // #1841: `${repoPath}#${parentIssueNumber}` → earliest next cadence-rebase attempt. In-memory on
  // purpose: a restart re-attempts once (a no-op `current` when nothing moved), then re-throttles.
  private cadenceRebaseNextAt = new Map<string, number>();
  // #3101: `${repoPath}#${parent}` → last fetched default-branch head, and the head an operator
  // "continue anyway" was given at (the base override lapses when the default branch moves). The
  // predecessor override holds for the epic until restart. In-memory on purpose: restart re-holds.
  private lastDefaultSha = new Map<string, string>();
  private epicBaseOverride = new Map<string, string>();
  private predecessorOverride = new Set<string>();
  // #3101: epics whose last base pass found them behind but busy — the only ones an armed stale
  // hold re-checks every tick (see cadenceRebaseTarget). Cleared by any pass that runs.
  private awaitingQuiescence = new Set<string>();
  private lastEpicSig = new Map<string, string>();
  // #1401: `${repoPath}#${parentIssueNumber}` → last reconcile-sweep timestamp. In-memory on
  // purpose: a restart sweeps immediately (deploy ⇒ a pre-existing stall self-heals within one
  // tick), then settles to one sweep per EPIC_RECONCILE_TTL_MS.
  private epicReconcileAt = new Map<string, number>();
  // #3957: per repo, the leading epic's remote-child PRs that wait for this host's critic verdict on
  // their head (read by the standalone critic), and the remote child the critic blocks (a trouble
  // hold). Rewritten by every remote-retire pass; in-memory: a restart re-derives them in one tick.
  private remoteReviewPrs = new Map<string, ReadonlySet<number>>();
  private remoteTrouble = new Map<string, HoldReason>();
  // #3957: `${repoPath}#${child}` → the PR the last issue-reference read found for a remote child
  // whose PR the mirror does not name (null: none), and when. Only the read is throttled, like the
  // reconcile sweep (a child still running there has no PR yet); its answer stands until the next.
  private remoteRefs = new Map<string, { at: number; pr: number | null }>();
  // #3016: repo → `${issue}#${sessionId}` → the settle of an integrated child on the machine that
  // ran it. In-memory: a restart re-derives it from the dispatch rows and integration records and
  // asks each such machine once more (it answers idempotently).
  private remoteSettle = new Map<string, Map<string, RemoteSettleTrack>>();
  // #3016: session → the `archivedAt` whose claim onArchived already decided, so a second
  // announcement of the same archive is a no-op. A restore and a new archive get a new stamp.
  private claimDecidedAt = new Map<string, number>();
  // #3016: repos whose last emitted status listed an open remote settle (see owesSettlePicture).
  private settleShown = new Set<string>();
  // #4303: repos whose last emitted status showed a failing repo-rules fetch.
  private configFetchShown = new Set<string>();
  /** #3245: (repoPath#issue) keys already reported as naming an unregistered target repo. */
  private unregisteredTargetSignaled = new Set<string>();
  /** #790: `${repoPath}#${issueNumber}` → last spawn failure; throttles re-spawn of an issue whose
   *  create() keeps throwing. Cleared on a successful spawn. In-memory.
   *
   *  #1757: the entry also carries `epicBase` when — and ONLY when — the failure was a typed
   *  {@link EpicBaseUnavailableError} (the forge's `ensureBranch` threw). buildState derives the
   *  `epic_base_unavailable` hold from that, applying the cooldown freshness test ITSELF: the lazy
   *  expiry delete lives inside doSpawn (below), which the hold PREVENTS from running — so a
   *  membership-only check would latch the hold forever instead of letting it lapse and retry. */
  private spawnFailures = new Map<string, { at: number; epicBase?: string }>();
  private approvedNext = new Set<string>();
  /** What the clients last saw per repo: a leading or winding-down epic (`live`), an epic child
   *  holding a slot (`child`). Once such a repo is no longer pumped (its epic ended or paused, drain
   *  off), the tick owes it read-only statuses until one shows neither — else the panel freezes on
   *  the last pump's picture (see refreshRunPicture). */
  private shownRuns = new Map<string, { live: boolean; child: boolean }>();
  private publishedStatuses = new Map<string, string>();
  /** Extra-credit cost-guard baseline (account-wide, in-memory/ephemeral). The scraped paid-credit
   *  total is CUMULATIVE MONTHLY, but paid overage only accrues once a subscription window is
   *  exhausted — so a nonzero month-to-date total while the weekly window still has headroom is
   *  HISTORICAL spend, not imminent spend, and must not freeze the drain until the monthly credit
   *  reset. We anchor the total at first observation and re-anchor at each weekly-window reset AND
   *  at each monthly credit-budget rollover (detected by the credit reset epoch advancing, with a
   *  spend-drop fallback for an unparseable reset label), then gate on spend accrued SINCE that
   *  anchor (see {@link effectiveCreditSpent}). null until first observed. On restart the anchor
   *  re-captures the current total, which is why a deploy of this fix immediately clears a stale
   *  historical-spend pause. */
  private creditBaseline: {
    spent: number;
    weekResetAt: number | null;
    monthResetAt: number | null;
  } | null = null;
  private now: () => number;
  private issuesTtlMs: number;
  /** #1071: injectable seam; defaults to the real rebaseLandingBranch import. */
  private rebaseLandingBranch: typeof rebaseLandingBranch;
  /** #3101: injectable seam; defaults to the real branchBehindDefault import. */
  private branchBehindDefault: typeof branchBehindDefault;
  /** #1071: injectable seam; defaults to the real isUnionDriverReady import. */
  private isDriverRegistered: (repoPath: string) => Promise<boolean>;
  /** #2873: the landing passes' shared landing-PR read (one per tick; settled PRs left alone). */
  private readonly landingPrs: LandingPrReads;
  /** #2858: which open landing rows' gates changed since the last push. */
  private readonly landingGates = new LandingGateWatch((row) => this.deps.emitLandingGate?.(row));

  constructor(private deps: DrainDeps) {
    this.now = deps.now ?? Date.now;
    this.issuesTtlMs = deps.issuesTtlMs ?? 10_000;
    this.landingPrs = new LandingPrReads({
      now: this.now,
      freshness: deps.prFreshness,
      snapshot: deps.openPrSnapshot,
    });
    // Every rebase may force-push the integration branch → its landing PR must be read afresh.
    const rebase = deps.rebaseLandingBranch ?? rebaseLandingBranch;
    this.rebaseLandingBranch = (repoPath, branch, defaultBranch, rebaseDeps) =>
      rebase(repoPath, branch, defaultBranch, rebaseDeps).finally(() =>
        this.landingPrs.invalidate(repoPath, branch),
      );
    this.isDriverRegistered = deps.isDriverRegistered ?? isUnionDriverReady;
    this.branchBehindDefault = deps.branchBehindDefault ?? branchBehindDefault;
  }

  /** Operator approves the next epic-attended spawn for the given repo. */
  approveEpicNext(repoPath: string): void {
    this.approvedNext.add(repoPath);
  }

  /** The global default profile (#2100) through this service's backend seam, so a test's injected
   *  backend decides the built-in standard-vs-trusted fallback too. */
  private readonly defaultProfile = (): SandboxProfile =>
    defaultSandboxProfile(() => this.detectBackend());

  /** Sandbox backend probe: injected seam (tests) or the real cached self-test. Presence-check
   *  (not `?? real()`) since the seam legitimately returns null.
   *
   *  Passes the probe env, matching SessionService and resolveBackend. A bare `detectBackend()`
   *  would resolve node via `resolveNodeBin()` with no override — which ignores SHEPHERD_NODE_BIN,
   *  while `config.nodeBin` honours it — so on a host that sets it the self-test would run against a
   *  different node than every real spawn. The verdict is pinned for the whole process, and `null`
   *  means RUN UNCONFINED, so whichever caller probes first must get this right. */
  private detectBackend(): SandboxBackend {
    if (this.deps.detectBackend) return this.deps.detectBackend();
    return detectBackend({
      home: homedir(),
      claudeDir: config.claudeDir,
      nodeBinReal: safeRealpath(config.nodeBin),
    });
  }

  /** Egress backend probe: injected seam (tests) or the real cached self-test. Presence-check
   *  (not `?? real()`) since the seam legitimately returns null. */
  private detectEgressBackend(): EgressBackend {
    return this.deps.detectEgressBackend ? this.deps.detectEgressBackend() : detectEgressBackend();
  }

  private clampCodexModel(model: string | null, provider: "claude" | "codex"): string | null {
    return clampCodexModelForAuth(
      model,
      provider,
      this.deps.readCodexAuthMode?.() ?? readCodexAuthMode(),
    );
  }

  /** The CLI a drain spawn into `spawnRepo` runs (#3441): the running epic's own CLI → that repo's
   *  coding CLI → the global default, read live. */
  private spawnProvider(
    spawnRepo: string,
    epicProvider: AgentProvider | null | undefined,
  ): AgentProvider {
    return resolveSpawnAgentProvider(
      epicProvider,
      this.deps.store.getRepoConfig(spawnRepo).agentProvider,
      config.defaultAgentProvider,
    );
  }

  private resolvedSpawnModel(
    decision: Extract<DrainDecision, { kind: "spawn" }>,
    provider: AgentProvider,
    repoDefaultModel: string,
  ): string | null {
    const settings = decision.epicProviderSettings;
    const model = settings
      ? modelForProviderOrDefault(settings.model, settings.agentProvider)
      : drainSpawnModel(
          resolveProviderDefaultModelSetting(
            repoDefaultModel,
            provider,
            config.defaultModel,
            config.defaultCodexModel,
          ),
        );
    return this.clampCodexModel(model, provider);
  }

  /** Fetch and cache the epic's structure (parent issue + sub-issues + blocked-by maps). A forge
   *  with `getEpicStructure` reads it in one query from its own longer-lived cache (#2807); this
   *  short cache only spares repeat calls within a pump. */
  private async epicStructure(repoPath: string, run: EpicRun): Promise<EpicStructure | null> {
    const key = `${repoPath}:${run.parentIssueNumber}`;
    const cached = this.epicStructureCache.get(key);
    if (cached && this.now() - cached.ts < this.issuesTtlMs) return cached.reads;
    const forge = this.deps.resolveForge(repoPath);
    if (!forge) return null;
    const reads = forge.getEpicStructure
      ? await forge.getEpicStructure(run.parentIssueNumber)
      : await readEpicStructureByParts(forge, run.parentIssueNumber);
    this.epicStructureCache.set(key, { reads, ts: this.now() });
    return reads;
  }

  // public: also called by the epic server routes (Task 9) for on-demand epic assembly
  /** Assemble the live Epic for this repo's running epic (used by buildState + server). */
  async buildEpic(repoPath: string, run: EpicRun): Promise<Epic | null> {
    const struct = await this.epicStructure(repoPath, run);
    if (!struct) return null;
    const native = struct.subIssues.length > 0;
    let openIssues: {
      number: number;
      title: string;
      url: string;
      body: string;
      labels: string[];
    }[] = [];
    let openIssuesTruncated = false;
    if (!native) {
      const open = await this.listIssues(repoPath);
      // The markdown resolver reads a member missing from the open list as closed, so a failed
      // listing ([]) would read as "every child done" and auto-complete a live epic. No open
      // list, no epic this round (buildState surfaces it as the `epic_unreadable` hold).
      if (this.issueListingFailed(repoPath)) return null;
      openIssues = open.map((i) => ({
        number: i.number,
        title: i.title,
        url: i.url,
        body: i.body,
        labels: i.labels,
      }));
      openIssuesTruncated = open.length >= 200;
    }
    const prSnap = this.deps.prCache.snapshot();
    const all = this.deps.store.list();
    // #3245: a child routed to its target repo runs there but still maps to this repo's issue.
    const sessions = liveIssueSessionsFor(all, repoPath).map(({ s: x, issueNumber }) => ({
      id: x.id,
      issueNumber,
      prNumber: prSnap[x.id]?.number ?? null,
    }));
    const integrated = this.deps.store.listEpicIntegrated(repoPath, run.parentIssueNumber);
    const parentTitle = struct.parent?.title ?? `#${run.parentIssueNumber}`;
    const integratedDetails = this.deps.store.listEpicIntegratedDetails(
      repoPath,
      run.parentIssueNumber,
    );
    const facts = await this.epicBranchFacts(repoPath, run, parentTitle, all, integratedDetails);
    const { persistedBranch, recordedMismatches, recordedOffEpic } = facts;
    const base = {
      repoPath,
      run,
      integrated,
      parent: {
        number: run.parentIssueNumber,
        title: parentTitle,
        body: struct.parent?.body ?? "",
        url: struct.parent?.url ?? "",
      },
      parentLabels: struct.parent?.labels ?? [],
      elsewhere: this.elsewhereOf(repoPath),
      subIssues: struct.subIssues,
      blockedBy: struct.blockedBy,
      openIssues,
      openIssuesTruncated,
      sessions,
      persistedBranch,
      integratedBases: facts.integratedBases,
      divergentBranches: facts.divergentBranches,
      // (#2070) stacks dissolved after losing a middle layer — blocking, and it supersedes the
      // generic base-mismatch remedy for the children it stranded.
      stackWedges: this.deps.store.listEpicStackWedges(repoPath, run.parentIssueNumber),
      // #1757: a forge without ensureBranch (Gitea/local) cannot create the integration branch, so
      // every child of this epic degrades onto the default branch. The epic still progresses, but
      // not the way the epic model implies — surface it as a warning instead of a console.warn.
      //
      // An UNRESOLVABLE forge is NOT the same thing (epicStructure can serve a cached build after
      // the forge is gone), and the warning asserts a specific, checkable fact — "this forge cannot
      // create branches". Claiming that when we simply couldn't ask would be a false statement to
      // the operator, so no-forge stays silent (true) rather than warning for the wrong reason.
      // #3191: an incremental epic never uses an integration branch, so the degrade is moot.
      integrationBranchSupported:
        persistedBranch == null || forgeCanEnsureBranch(this.deps.resolveForge(repoPath)),
    };
    // Self-heal orphaned base-mismatch markers (#645). The marker is only cleared inside the
    // retire path (doRetire → epicChildBaseBlocked), which re-runs only while the child PR is
    // still open. A blocked child resolved out-of-band (PR merged into default → issue closed)
    // never re-enters retire, so its marker — and its actionable "epic blocked until fixed"
    // warning — would persist forever. assembleEpic is PURE; the model decides done-in-epic as
    // `integrationMerged || issueClosed`, so derive the same done-set from the assembled children
    // (no forge call), clear markers for any now-done child, and surface only the still-blocked
    // ones. Idempotent (runs every build) and fail-safe.
    const probe = assembleEpic({
      ...base,
      baseMismatches: recordedMismatches,
      offEpicMerges: recordedOffEpic,
    });
    const doneInEpic = new Set(
      probe.children.filter((c) => c.integrationMerged || c.issueClosed).map((c) => c.number),
    );
    // An operator who landed the work by hand and closed the issue resolves the warning.
    const liveOffEpic = recordedOffEpic.filter((o) => !doneInEpic.has(o.childNumber));
    const liveMismatches = recordedMismatches.filter((mm) => {
      if (doneInEpic.has(mm.childNumber)) {
        this.deps.store.clearEpicBaseMismatch(repoPath, run.parentIssueNumber, mm.childNumber);
        return false;
      }
      return true;
    });
    // No swept markers → the probe is already correct; reuse it rather than re-assembling.
    const epic =
      liveMismatches.length === recordedMismatches.length &&
      liveOffEpic.length === recordedOffEpic.length
        ? probe
        : assembleEpic({ ...base, baseMismatches: liveMismatches, offEpicMerges: liveOffEpic });
    const runEnd = this.deps.store.getEpicRunEnd(repoPath, run.parentIssueNumber);
    const reviewed = await this.withArchivedReviews(epic, all);
    return this.timeEpic(
      repoPath,
      runEnd ? { ...reviewed, runEnd } : reviewed,
      all,
      integratedDetails,
    );
  }

  /** A background read may serve a stale snapshot under rate limits. Only the cache's
   *  current view can confirm a review, including after warming a previously cold repo. */
  private async currentReviewUrls(repoPath: string): Promise<Map<number, string>> {
    const open = new Map<number, string>();
    const cache = this.deps.openPrSnapshot;
    const forge = this.deps.resolveForge(repoPath);
    if (!cache || !forge) return open;
    await cache.get(forge, { background: true });
    const current = cache.peekCurrent(forge);
    if (current && !current.value.capped) {
      for (const { number, url } of current.value.prs) {
        if (/^https?:\/\//i.test(url) && URL.canParse(url)) open.set(number, url);
      }
    }
    return open;
  }

  private async withArchivedReviews(epic: Epic, sessions: Session[]): Promise<Epic> {
    if (!this.deps.openPrSnapshot) return epic;
    const candidates = archivedReviewSessions(epic, sessions);
    if (!candidates.size) return epic;
    const facts = this.deps.store.listDeliveryFactsForSessions(
      [...candidates.values()].map((s) => s.id),
    );
    const bySession = new Map(facts.map((f) => [f.sessionId, f]));
    const prs = new Map<number, { repoPath: string; number: number }>();
    for (const [issue, session] of candidates) {
      const fact = bySession.get(session.id);
      if (
        session.archiveReason !== "merged" &&
        fact &&
        fact.repoPath === session.repoPath &&
        fact.issueNumber === session.issueNumber &&
        fact.prNumber != null &&
        fact.mergedAt == null
      ) {
        prs.set(issue, { repoPath: fact.repoPath, number: fact.prNumber });
      }
    }
    if (!prs.size) return epic;
    const repos = new Set([...prs.values()].map((pr) => pr.repoPath));
    const urls = new Map(
      await Promise.all(
        [...repos].map(async (repo) => {
          // best-effort: an unreadable PR repository cannot confirm a review for its children.
          const open = await this.currentReviewUrls(repo).catch(() => null);
          return [repo, open] as const;
        }),
      ),
    );
    return {
      ...epic,
      children: epic.children.map((child) => {
        const pr = prs.get(child.number);
        const url = pr && urls.get(pr.repoPath)?.get(pr.number);
        return pr && url ? { ...child, archivedReview: { number: pr.number, url } } : child;
      }),
    };
  }

  /** The pin-keyed inputs of {@link buildEpic}'s divergence / base warnings. An incremental epic
   *  (#3191) has no integration branch: nothing is pinned (a view must never pin — that would
   *  re-arm every branch-keyed pass) and none of these warnings apply. */
  private async epicBranchFacts(
    repoPath: string,
    run: EpicRun,
    parentTitle: string,
    all: Session[],
    integratedDetails: ReturnType<SessionStore["listEpicIntegratedDetails"]>,
  ): Promise<{
    persistedBranch: string | null;
    integratedBases: Map<number, string>;
    divergentBranches: string[];
    recordedMismatches: ReturnType<SessionStore["listEpicBaseMismatches"]>;
    recordedOffEpic: { childNumber: number; spawnBase: string }[];
  }> {
    const integratedBases = new Map<number, string>();
    if (effectiveEpicLanding(run) === "incremental")
      return {
        persistedBranch: null,
        integratedBases,
        divergentBranches: [],
        recordedMismatches: [],
        recordedOffEpic: [],
      };
    const parent = run.parentIssueNumber;
    // The pinned canonical name (#645) — divergence is measured against THIS, not the live title.
    const persistedBranch = this.deps.store.getOrInitEpicIntegrationBranch(
      repoPath,
      parent,
      epicBranchName(parent, parentTitle),
    );
    // (b) recorded merge base per integrated child (null bases — legacy rows — are skipped).
    for (const d of integratedDetails) {
      if (d.mergedBase) integratedBases.set(d.childNumber, d.mergedBase);
    }
    return {
      persistedBranch,
      integratedBases,
      // (c) throttled host scan for stray epic/* refs that reference this epic.
      divergentBranches: await this.scanDivergentEpicBranches(repoPath, parent, persistedBranch),
      // (Task 2) children parked at retire because their PR targets the wrong base.
      recordedMismatches: this.deps.store.listEpicBaseMismatches(repoPath, parent),
      // (#3102) children whose PR merged out of band into a non-epic branch.
      recordedOffEpic: offEpicMerges(
        repoPath,
        parent,
        all,
        new Set(integratedDetails.map((d) => d.childNumber)),
      ),
    };
  }

  /** Attach the epic clock and per-child start/end (see {@link withEpicTiming}), then the forecast
   *  (see {@link forecastEpic}). Every session of the repo is a candidate — live or archived, auto
   *  or not: any session on a child issue is work on it. Callers that already hold the session list
   *  or integrated rows pass them in. The first forecast after the first merge is persisted as the
   *  epic's drift anchor. */
  private timeEpic(
    repoPath: string,
    epic: Epic,
    all = this.deps.store.list(),
    integrated = this.deps.store.listEpicIntegratedDetails(repoPath, epic.parentIssueNumber),
  ): Epic {
    const now = this.now();
    const clock = this.deps.store.getEpicClock(repoPath, epic.parentIssueNumber);
    const facts = this.deps.store.listDeliveryFactsForIssues(
      repoPath,
      epic.children.map((c) => c.number),
    );
    // Preserve the historical PR even after the forge stops listing it as open.
    const retired = new Set(
      all.filter((s) => s.status === "archived" && s.archiveReason === "drain").map((s) => s.id),
    );
    const facted = withIntegrationFacts(
      withRetiredPrs(epic, retired, facts),
      integrated,
      this.remoteSettleOf(repoPath),
    );
    const timed = withEpicTiming(facted, {
      clock,
      sessions: all
        .filter((s) => s.repoPath === repoPath)
        .map((s) => ({
          id: s.id,
          issueNumber: s.issueNumber,
          createdAt: s.createdAt,
          endedAt: s.status === "archived" ? (s.archivedAt ?? s.updatedAt) : null,
        })),
      facts,
      integratedAt: new Map(integrated.map((d) => [d.childNumber, d.mergedAt])),
      now,
    });
    const forecast = forecastEpic(timed, {
      leadTimeMs: repoLeadTimes(this.deps.store, repoPath, now),
      epicStepMs: this.deps.store.listEpicStepDurations(
        repoPath,
        now - EPIC_STEP_WINDOW_MS,
        epic.parentIssueNumber,
      ),
      maxAuto: this.deps.store.getRepoConfig(repoPath).maxAuto,
      // What the drain's cap counts (buildState's autoSessions).
      slotsUsed: all.filter(
        (s) => s.repoPath === repoPath && s.auto && s.status !== "archived" && !s.landingRepair,
      ).length,
      landingMs: this.deps.store.listEpicLandingDurations(repoPath),
      firstFinishAt: clock?.firstFinishAt ?? null,
      now,
    });
    if (clock && clock.firstFinishAt == null && forecast?.firstFinishAt != null)
      this.deps.store.recordEpicFirstFinish(
        repoPath,
        epic.parentIssueNumber,
        forecast.firstFinishAt,
      );
    const landingLocked = epicLandingLocked({ hasClock: clock != null });
    return { ...timed, forecast, landingLocked };
  }

  /** On-demand structural diagnosis for one epic parent (GET /api/epic/diagnose). Reuses the
   *  cached epicStructure + buildEpic (so it does the SAME idempotent branch-pin / base-mismatch
   *  bookkeeping as buildEpic — deliberately, matching handleEpicGet; no forge/GitHub writes) and
   *  layers the raw native/body facts the pure diagnosis needs. */
  async diagnoseEpic(repoPath: string, run: EpicRun): Promise<EpicDiagnosis | null> {
    const struct = await this.epicStructure(repoPath, run);
    if (!struct) return null;
    const epic = await this.buildEpic(repoPath, run); // reuses the just-cached struct
    if (!epic) return null;
    const parsedBody = parseEpicBody(struct.parent?.body ?? "");
    const native = struct.subIssues.length > 0;
    let openIssuesTruncated = false;
    if (!native) {
      const open = await this.listIssues(repoPath);
      openIssuesTruncated = open.length >= 200;
    }
    return diagnoseEpic({
      epic,
      subIssues: struct.subIssues,
      blockedBy: struct.blockedBy,
      parsedBody,
      openIssuesTruncated,
    });
  }

  /** #645 (c): list host `epic/*` branches that reference `parentNumber` as a digit-bounded
   *  token but are NOT the pinned branch — i.e. divergent epic branches. Throttled per epic
   *  (EPIC_BRANCH_SCAN_TTL_MS) and best-effort: a forge without `listBranches` or a scan
   *  failure yields the cached or empty list and never breaks buildEpic. */
  private async scanDivergentEpicBranches(
    repoPath: string,
    parentNumber: number,
    persistedBranch: string,
  ): Promise<string[]> {
    const forge = this.deps.resolveForge(repoPath);
    if (!forge?.listBranches) return [];
    const key = `${repoPath}#${parentNumber}`;
    const cached = this.epicBranchScanCache.get(key);
    if (cached && this.now() - cached.at < EPIC_BRANCH_SCAN_TTL_MS) return cached.divergent;
    if (this.deps.frozen?.(repoPath)) return cached?.divergent ?? [];
    try {
      const branches = await forge.listBranches("epic/");
      const divergent = branches.filter(
        (b) => b !== persistedBranch && branchReferencesEpic(b, parentNumber),
      );
      this.epicBranchScanCache.set(key, { at: this.now(), divergent });
      return divergent;
    } catch (err) {
      // Stamp the failure too: an uncached failure re-scanned on every build — each one a
      // `gh api` call straight into a rate limit (#2656). Warn on the first failure only.
      if (!cached?.failed)
        console.warn(`[drain] epic-branch scan for #${parentNumber} failed:`, err);
      const divergent = cached?.divergent ?? [];
      this.epicBranchScanCache.set(key, { at: this.now(), divergent, failed: true });
      return divergent;
    }
  }

  /** Emit the epic only when something meaningful changed (de-dup by signature). A child sent to
   *  another machine counts its session there: the confirmed start keeps the child's state but
   *  gives the UI the id that places the mirrored session in its epic group. */
  private emitEpicIfChanged(repoPath: string, epic: Epic): void {
    const sig = JSON.stringify({
      st: epic.run.status,
      md: epic.run.mode,
      kids: epic.children.map(
        (c) =>
          [
            c.number,
            c.state,
            c.prNumber,
            c.archivedReview?.number ?? null,
            c.archivedReview?.url ?? null,
            c.elsewhere?.host.instanceId ?? null,
            c.elsewhere?.sessionId ?? null,
            c.integratedPrNumber ?? null,
            c.remoteSettle?.reason ?? null,
          ] as const,
      ),
      warn: epic.warnings.length,
    });
    if (this.lastEpicSig.get(repoPath) === sig) return;
    this.lastEpicSig.set(repoPath, sig);
    this.deps.emitEpic?.(epic);
  }

  // ── state assembly ──────────────────────────────────────────────────────────

  /**
   * Effective extra-credit spend for the drain cost guard: paid pay-as-you-go overage accrued
   * since the current weekly subscription window began (see {@link creditBaseline}), NOT the raw
   * cumulative month-to-date total. Paid overage can only be spent while a subscription window is
   * exhausted, so a nonzero month-to-date total with fresh weekly headroom is historical spend
   * that must not pause the drain until the (much later) monthly credit reset — the bug this
   * fixes. Returns 0 when credits are absent or stale (fail-safe: never pause on a missing/stale
   * scrape). Idempotent within a pump: the anchor only advances on first observation and when the
   * weekly reset boundary moves, so repeated per-repo calls in one pump (and the read-path
   * snapshot()/queue()) can't drift it, and it never flaps — a credit pause holds until the weekly
   * window actually resets rather than clearing the instant spawning stops.
   */
  private effectiveCreditSpent(limits: UsageLimits): number {
    const credits = limits.credits;
    if (!credits || credits.stale) return 0;
    const weekResetAt = limits.week?.resetAt ?? null;
    const monthResetAt = credits.resetAt; // the monthly credit-budget reset epoch (null if unparsed)
    const b = this.creditBaseline;
    // First observation (incl. after a restart): anchor the historical total; govern only spend
    // from here. A subscription window with headroom means no paid spend is happening now, so
    // baselining out the pre-existing total is safe; any genuinely new spend still rises above it.
    if (!b) {
      this.creditBaseline = { spent: credits.spent, weekResetAt, monthResetAt };
      return 0;
    }
    // Monthly credit budget rolled over → the new cycle starts at 0, so ALL of it is new spend.
    // Detect via EITHER the monthly reset epoch advancing (the robust signal — catches a new cycle
    // that already reached/exceeded last month's total before our first fresh scrape, e.g. Shepherd
    // stale/down across the boundary; a spend-drop check alone would then subtract the old anchor
    // and under-count) OR, as a fallback when the reset label was unparseable (null epoch), the
    // scraped total dropping below the anchor. Anchor at 0 and count the observed new-cycle total in
    // full — NEVER subtract the old-month anchor. Checked BEFORE the weekly roll so a coincident
    // monthly+weekly reset still counts (the weekly branch re-anchors to current, which would mask).
    const monthlyRolled =
      (monthResetAt != null && b.monthResetAt != null && monthResetAt > b.monthResetAt) ||
      credits.spent < b.spent;
    if (monthlyRolled) {
      this.creditBaseline = { spent: 0, weekResetAt, monthResetAt };
      return credits.spent;
    }
    // Weekly subscription window rolled over → fresh headroom (temporarily) stops paid spend, so
    // last week's overage no longer gates this week's drain. Anchor at the current total (spend in
    // earlier weeks of the SAME month is historical, unlike the fresh-from-0 monthly case above).
    if (weekResetAt != null && b.weekResetAt != null && weekResetAt > b.weekResetAt) {
      this.creditBaseline = { spent: credits.spent, weekResetAt, monthResetAt };
      return 0;
    }
    // Adopt late-arriving anchors (weekly calibration or a monthly reset label that only parsed
    // after we first observed credits) without disturbing the spend anchor — so future resets
    // stay detectable.
    if (b.weekResetAt == null && weekResetAt != null) b.weekResetAt = weekResetAt;
    if (b.monthResetAt == null && monthResetAt != null) b.monthResetAt = monthResetAt;
    return Math.max(0, credits.spent - b.spent);
  }

  private claimReads = new Map<
    string,
    { at: number; pending: boolean; value: Promise<ClaimDiagnostic[]> }
  >();
  private claimListingFailed = new Set<string>();
  private resolvingClaims = new Set<string>();
  /** #4025: `releaseKey`s of claims this process is stamping right now (journal entries in use). */
  private inflightClaims = new Set<string>();
  /** #4025: per repo, the running epic's orphan-blocked children from the last pump step. */
  private lastEpicClaimBlockers = new Map<string, number[]>();
  /** #4025: per repo, child → when it was first seen blocking (auto-release grace clock). */
  private orphanSince = new Map<string, Map<number, number>>();

  private releaseKey(repoPath: string, number: number): string {
    return `drain:released:${JSON.stringify([repoPath, number])}`;
  }

  /** An archived attempt whose claim the operator explicitly released (resolveClaim). Excluded
   *  from {@link mappedIssues}: the release already verified no open PR, so it must not wait out
   *  the archived grace or stay mapped fail-closed when open PRs are unknown (fork/capped). */
  private releasedArchive(s: Session): boolean {
    if (s.status !== "archived" || s.issueNumber == null) return false;
    const ids: string[] = JSON.parse(
      this.deps.store.getSetting(this.releaseKey(s.repoPath, s.issueNumber)) ?? "[]",
    );
    return ids.includes(s.id);
  }

  /** Claim scans share a five-minute cache (including failures) across status consumers. */
  async claimDiagnostics(repoPath: string): Promise<ClaimDiagnostic[]> {
    const hit = this.claimReads.get(repoPath);
    const run = this.deps.store.getEpicRun(repoPath);
    const managed =
      this.deps.store.getRepoConfig(repoPath).autoDrainEnabled ||
      run?.status === "running" ||
      run?.status === "paused";
    // Disabled repos retain known diagnostics without starting any forge reads.
    if (!managed) return this.withoutLiveClaims(repoPath, (await hit?.value) ?? []);
    if (hit && (hit.pending || this.now() - hit.at < 5 * 60_000))
      return this.withoutLiveClaims(repoPath, await hit.value);
    const forge = this.deps.resolveForge(repoPath);
    // Unsupported hosts can explain already-known claims, but diagnostics must not add
    // a backlog dependency to native epic runs or start reads for a disabled drain.
    if (!forge?.issuePullRequestReferences && !forge?.listClaimedIssues) {
      const rows = (this.issuesCache.get(repoPath)?.issues ?? []).flatMap((issue) => {
        const row = classifyClaim(issue, false, null);
        return row ? [row] : [];
      });
      return this.withoutLiveClaims(repoPath, rows);
    }
    const entry = { at: this.now(), pending: true, value: Promise.resolve<ClaimDiagnostic[]>([]) };
    entry.value = this.readClaimDiagnostics(repoPath, forge, hit?.value).finally(() => {
      entry.pending = false;
      entry.at = this.now();
    });
    this.claimReads.set(repoPath, entry);
    return this.withoutLiveClaims(repoPath, await entry.value);
  }

  private withoutLiveClaims(repoPath: string, rows: ClaimDiagnostic[]): ClaimDiagnostic[] {
    if (rows.length === 0) return rows;
    const live = new Set(
      this.deps.store
        .list()
        .filter((s) => s.repoPath === repoPath && s.status !== "archived")
        .map((s) => s.issueNumber),
    );
    // #3808: an integrated child of an unlanded epic keeps its claim on purpose — not an orphan.
    return rows.filter(
      (c) =>
        !live.has(c.number) && this.deps.store.epicClaimHoldParent(repoPath, c.number) === null,
    );
  }

  private async readClaimDiagnostics(
    repoPath: string,
    forge: GitForge | null,
    previous?: Promise<ClaimDiagnostic[]>,
  ): Promise<ClaimDiagnostic[]> {
    let issues: Issue[];
    try {
      issues = forge?.listClaimedIssues
        ? await forge.listClaimedIssues()
        : await this.listIssues(repoPath);
      if (!forge?.listClaimedIssues && this.issueListingFailed(repoPath))
        throw new Error("issue listing failed");
      this.claimListingFailed.delete(repoPath);
    } catch {
      this.claimListingFailed.add(repoPath);
      return ((await previous) ?? []).map((row) => ({
        ...row,
        evidence: "unknown",
        mergedPrs: [],
      }));
    }
    const live = new Set(
      this.deps.store
        .list()
        .filter((s) => s.repoPath === repoPath && s.status !== "archived")
        .map((s) => s.issueNumber),
    );
    const rows: ClaimDiagnostic[] = [];
    // Serial to bound GraphQL pressure to one active claim read per repo.
    for (const issue of issues) {
      if (
        !issue.labels.includes(ACTIVE_LABEL) ||
        live.has(issue.number) ||
        this.deps.store.epicClaimHoldParent(repoPath, issue.number) !== null
      )
        continue;
      const refs =
        // best-effort: unreadable refs classify as unknown (per-issue loop, diagnostics only)
        (await forge?.issuePullRequestReferences?.(issue.number).catch(() => null)) ?? null;
      const nowLive = this.deps.store
        .list()
        .some(
          (s) =>
            s.repoPath === repoPath && s.issueNumber === issue.number && s.status !== "archived",
        );
      const row = classifyClaim(issue, nowLive, refs);
      if (row) rows.push(row);
    }
    return rows;
  }

  async resolveClaim(
    repoPath: string,
    number: number,
    action: "release" | "close",
    via = "operator",
  ): Promise<
    { ok: true } | { ok: false; error: "changed" | "unverified" | "unsupported" | "failed" }
  > {
    const key = this.releaseKey(repoPath, number);
    if (this.resolvingClaims.has(key)) return { ok: false, error: "changed" };
    this.resolvingClaims.add(key);
    try {
      const forge = this.deps.resolveForge(repoPath);
      if (
        !forge?.getIssue ||
        !forge.issuePullRequestReferences ||
        (action === "release" ? !forge.removeIssueLabel : !forge.closeIssue)
      )
        return { ok: false, error: "unsupported" };
      const refs = await forge.issuePullRequestReferences(number);
      // Read issue and local sessions AFTER the asynchronous evidence read, not from the displayed snapshot.
      const issue = await forge.getIssue(number);
      if (!issue || refs === null) return { ok: false, error: "unverified" };
      if (
        this.deps.store
          .list()
          .some(
            (s) => s.repoPath === repoPath && s.issueNumber === number && s.status !== "archived",
          ) ||
        refs.some((p) => p.state === "open") ||
        (action === "release" && this.deps.store.epicClaimHoldParent(repoPath, number) !== null)
      )
        return { ok: false, error: "changed" };
      const stateResult = this.claimStateResult(issue, action, key);
      if (stateResult) return stateResult;
      if (action === "close") {
        if (!refs.some((p) => p.state === "merged")) return { ok: false, error: "changed" };
        await forge.closeIssue!(number);
      } else {
        await this.releaseArchivedClaim(repoPath, number, key, forge);
        logClaim("release", repoPath, number, { via });
      }
      this.claimReads.delete(repoPath);
      this.issuesCache.delete(repoPath);
      await this.refreshRunPicture(repoPath);
      return { ok: true };
    } catch {
      return { ok: false, error: "failed" };
    } finally {
      this.resolvingClaims.delete(key);
    }
  }

  private claimStateResult(issue: Issue, action: "release" | "close", key: string) {
    if (issue.state === "closed" && action === "close") return { ok: true as const };
    if (issue.state !== "open") return { ok: false as const, error: "unverified" as const };
    if (!issue.labels.includes(ACTIVE_LABEL)) {
      return action === "release" && this.deps.store.getSetting(key) !== null
        ? { ok: true as const }
        : { ok: false as const, error: "changed" as const };
    }
    return null;
  }

  private async releaseArchivedClaim(
    repoPath: string,
    number: number,
    key: string,
    forge: GitForge,
  ): Promise<void> {
    const ids = this.deps.store
      .list()
      .filter((s) => s.repoPath === repoPath && s.issueNumber === number && s.status === "archived")
      .map((s) => s.id);
    const previous = this.deps.store.getSetting(key);
    // Persist before removing the remote label so a crash cannot strand local dedup.
    this.deps.store.setSetting(key, JSON.stringify(ids));
    try {
      await forge.removeIssueLabel!(number, ACTIVE_LABEL);
    } catch (error) {
      if (previous === null) this.deps.store.deleteSetting(key);
      else this.deps.store.setSetting(key, previous);
      throw error;
    }
  }

  /** #4025: free claims that have blocked the running epic for {@link EPIC_CLAIM_AUTO_RELEASE_MS}
   *  when the repo opted in (`epicClaimAutoRelease`). The grace clock runs either way, so opting
   *  in later counts from first sight. {@link resolveClaim} re-checks session, PR and hold first. */
  private async autoReleaseEpicClaims(repoPath: string): Promise<void> {
    const running = this.deps.store.getEpicRun(repoPath)?.status === "running";
    const blockers = running ? (this.lastEpicClaimBlockers.get(repoPath) ?? []) : [];
    const seen = this.orphanSince.get(repoPath);
    const since = new Map(blockers.map((n) => [n, seen?.get(n) ?? this.now()] as const));
    if (since.size === 0) {
      this.orphanSince.delete(repoPath);
      return;
    }
    this.orphanSince.set(repoPath, since);
    if (!this.deps.store.getRepoConfig(repoPath).epicClaimAutoRelease) return;
    for (const [n, at] of since) {
      if (this.now() - at < EPIC_CLAIM_AUTO_RELEASE_MS) continue;
      const result = await this.resolveClaim(repoPath, n, "release", "auto-release");
      if (result.ok) {
        since.delete(n);
        continue;
      }
      // Refused (changed / unverifiable): wait out another grace rather than retry every tick.
      since.set(n, this.now());
      console.warn(`[claim] auto-release refused ${repoPath}#${n}: ${result.error}`);
    }
  }

  /** {@link autoReleaseEpicClaims}'s input: the blockers of the latest pump step. */
  private noteEpicClaimBlockers(repoPath: string, state: { epicClaimBlockers?: number[] }): void {
    this.lastEpicClaimBlockers.set(repoPath, state.epicClaimBlockers ?? []);
  }

  private pendingClaims(): PendingClaim[] {
    try {
      const v: unknown = JSON.parse(this.deps.store.getSetting(PENDING_CLAIMS_KEY) ?? "[]");
      return Array.isArray(v) ? (v as PendingClaim[]) : [];
    } catch {
      return [];
    }
  }

  private writePendingClaims(entries: PendingClaim[]): void {
    if (entries.length) this.deps.store.setSetting(PENDING_CLAIMS_KEY, JSON.stringify(entries));
    else this.deps.store.deleteSetting(PENDING_CLAIMS_KEY);
  }

  /** #4025: journal the claim `fn` stamps for as long as `fn` runs — from before the stamp until a
   *  session is persisted, the remote dispatch answered, or the claim released. */
  private async withPendingClaim(
    repoPath: string,
    number: number,
    fn: () => Promise<void>,
  ): Promise<void> {
    const key = this.releaseKey(repoPath, number);
    this.inflightClaims.add(key);
    const others = this.pendingClaims().filter((e) => !samePendingClaim(e, repoPath, number));
    this.writePendingClaims([...others, { repoPath, number, at: this.now() }]);
    try {
      await fn();
    } finally {
      this.inflightClaims.delete(key);
      this.writePendingClaims(
        this.pendingClaims().filter((e) => !samePendingClaim(e, repoPath, number)),
      );
    }
  }

  /** #4025: settle journal entries no spawn in this process owns — a previous process died
   *  between stamping the claim and persisting its session. A claim some session or remote
   *  dispatch now holds is kept; any other is released. A failed release stays for next tick. */
  private async reconcilePendingClaims(): Promise<void> {
    const entries = this.pendingClaims().filter(
      (e) => !this.inflightClaims.has(this.releaseKey(e.repoPath, e.number)),
    );
    const settled: PendingClaim[] = [];
    for (const e of entries) if (await this.settlePendingClaim(e)) settled.push(e);
    if (settled.length === 0) return;
    // Re-read: a spawn may have journaled (or re-journaled) an issue during the awaits above.
    this.writePendingClaims(
      this.pendingClaims().filter(
        (e) =>
          this.inflightClaims.has(this.releaseKey(e.repoPath, e.number)) ||
          !settled.some((x) => samePendingClaim(x, e.repoPath, e.number)),
      ),
    );
  }

  /** True when the entry is settled (drop it), false to retry next tick. */
  private async settlePendingClaim(e: PendingClaim): Promise<boolean> {
    if (this.claimHeld(e.repoPath, e.number)) return true;
    const forge = this.deps.resolveForge(e.repoPath);
    if (!forge?.removeIssueLabel) return true; // nothing can release it here; don't keep it forever
    try {
      await forge.removeIssueLabel(e.number, ACTIVE_LABEL);
    } catch (err) {
      console.warn(
        `[claim] release interrupted-spawn claim ${e.repoPath}#${e.number} failed:`,
        err,
      );
      return false;
    }
    logClaim("release", e.repoPath, e.number, { via: "interrupted-spawn" });
    return true;
  }

  /** A live session (own or routed) or a remote dispatch works this issue of `repoPath`. */
  private claimHeld(repoPath: string, number: number): boolean {
    if (this.remoteWork(repoPath).has(number)) return true;
    return this.deps.store.list().some((s) => {
      const issue = s.status === "archived" ? null : sessionIssue(s);
      return issue?.repoPath === repoPath && issue.number === number;
    });
  }

  private async buildState(repoPath: string): Promise<{
    state: DrainRepoState & {
      epicParent: number | null;
      runSummary: RunSummary;
      claimDiagnostics?: ClaimDiagnostic[];
      epicClaimBlockers?: number[];
    };
    epic: Epic | null;
  }> {
    const cfg = this.deps.store.getRepoConfig(repoPath);
    // ALL sessions (incl. archived) for dedup: an archived session keeps its issue mapped only
    // briefly after archive or while its branch has an open PR (see mappedIssueSet, #3238).
    // autoSessions/cap use only the non-archived subset.
    const allSessions = this.deps.store.list();
    const allRepoSessions = allSessions.filter((s) => s.repoPath === repoPath);
    const snapshot = this.deps.prCache.snapshot();
    const autoSessions: AutoSessionView[] = allRepoSessions
      .filter((s) => s.status !== "archived" && s.auto)
      .map((s) => {
        const review = this.deps.store.getReview(s.id);
        return {
          id: s.id,
          desig: s.desig,
          issueNumber: s.issueNumber,
          status: s.status,
          git: snapshot[s.id] ?? null,
          reviewDecision: review?.decision ?? null,
          reviewHeadSha: review?.headSha ?? null,
          findings: review?.findings ?? [],
          humanApproved: snapshot[s.id]?.latestReview?.state === "approved",
          isDraft: snapshot[s.id]?.isDraft ?? false,
          codeReviewGate: codeReviewGate(cfg, snapshot[s.id]?.claudeShip),
          fullAuto: isFullAuto(s, cfg),
          epicParent: sessionEpicParent(s),
          incrementalEpicParent: s.incrementalEpicParent ?? null,
          landingRepair: !!s.landingRepair,
          misrouted: !!s.misroutedTarget,
          shelved: !!s.shelved,
          usagePaused: isUsagePaused(s),
        };
      });
    const limits = this.deps.usage.limits(this.now());
    const usagePct = Math.max(limits.session5h?.pct ?? 0, limits.week?.pct ?? 0);

    // Epic branch: only override label-drain when the epic is actively running or paused.
    // An idle epic_run row (or no row at all) falls through to label-drain as normal.
    const epicRun = this.deps.store.getEpicRun(repoPath);
    const epicActive = !!epicRun && (epicRun.status === "running" || epicRun.status === "paused");
    let candidates: Issue[] = [];
    let epicAttended = false;
    let epicParent: number | null = null;
    let epicIntegrationBranch: string | null = null;
    let epicProviderSettings: DrainRepoState["epicProviderSettings"] = null;
    let epicStackBases: DrainRepoState["epicStackBases"] = null;
    let stackHeldSessions: ReadonlySet<string> = EMPTY_SESSION_SET;
    let epicIncrementalParent: number | null = null;
    let spawnAgentProvider = this.spawnProvider(repoPath, null);
    let builtEpic: Epic | null = null;
    // Read-only runSummary.next source: the epic's candidates even while the run is PAUSED (the
    // decision `candidates` above stay running-only, so `queued`/computeNext are unchanged).
    let summaryCandidates: Issue[] = [];
    let leadingEpic: number | null = null;
    let epicChildren: EpicChild[] = [];
    let epicStackCtx: EpicStackContext | undefined;
    if (epicActive) {
      leadingEpic = epicRun!.parentIssueNumber;
      // Epic is running/paused: source candidates from its dependency-gated children
      // instead of the label-based listIssues path.
      builtEpic = await this.buildEpic(repoPath, epicRun!);
      if (builtEpic) {
        epicParent = epicRun!.parentIssueNumber;
        epicProviderSettings = epicRun!.agentProvider
          ? {
              agentProvider: epicRun!.agentProvider,
              model: epicRun!.model ?? null,
              effort: epicRun!.effort ?? null,
            }
          : null;
        spawnAgentProvider = this.spawnProvider(repoPath, epicRun!.agentProvider);
        const branchState = this.epicBranchState(repoPath, cfg, epicRun!, builtEpic);
        epicIntegrationBranch = branchState.integrationBranch;
        epicStackBases = branchState.stackBases;
        stackHeldSessions = branchState.stackHeld;
        epicIncrementalParent = branchState.incrementalParent;
        epicChildren = builtEpic.children;
        epicStackCtx = branchState.ctx;
        summaryCandidates = selectEpicCandidates(epicChildren, branchState.ctx);
        if (epicRun!.status === "running") candidates = summaryCandidates;
        epicAttended = epicRun!.mode === "attended";
      }
    } else if (this.labelDrainEnabled(repoPath, cfg.autoDrainEnabled)) {
      // Label mode: only hit the forge when drain is enabled — don't hammer listIssues for
      // repos that aren't draining.
      candidates = selectCandidates(
        await this.listIssues(repoPath),
        cfg.autoLabel,
        cfg.priorityLabels,
      );
      summaryCandidates = candidates;
    }
    // #4103: standalone labeled issues beside the leading epic, when the repo opted in.
    const alongside = await this.standaloneCandidates(repoPath, cfg, epicRun, builtEpic);
    // summaryCandidates ⊇ candidates: one check covers the decision and runSummary.next.
    const mappedIssueNumbers = await this.mappedIssues(
      repoPath,
      this.dedupViews(repoPath, allSessions),
      [...summaryCandidates, ...alongside.candidates],
    );
    const spawnState = await this.spawnState(repoPath, candidates, mappedIssueNumbers, {
      epicProvider: epicProviderSettings?.agentProvider ?? null,
      run: epicRun,
      epic: builtEpic,
      stackBases: epicStackBases,
    });
    // After spawnState: mappedIssueNumbers carries the remote dispatches by now.
    const standalone = await this.standalonePool(repoPath, alongside, mappedIssueNumbers);
    // enabled reflects whether spawning (and retiring) is active — see drainEnabled.
    const enabled = drainEnabled(epicRun, cfg.autoDrainEnabled);
    const stall = this.epicStall(repoPath, epicActive, epicRun, builtEpic, epicParent);

    const claimDiagnostics = await this.claimDiagnostics(repoPath);
    // #4025: mappedIssueNumbers carries the remote dispatches by now (spawnState adds them).
    const epicBlockers = runningEpicClaimBlockers(
      epicRun,
      epicChildren,
      epicStackCtx,
      claimDiagnostics,
      mappedIssueNumbers,
    );
    return {
      state: {
        enabled,
        leitrechnerHold: this.leitrechnerHold(repoPath, epicActive),
        criticEnabled: cfg.criticEnabled,
        draftMode: cfg.draftMode,
        signoffAuthority: cfg.signoffAuthority,
        maxAuto: cfg.maxAuto,
        usageCeilingPct: cfg.usageCeilingPct,
        usageCeilingIgnored: usageCeilingLifted(epicRun),
        usagePct,
        // Extra-credit cost guard: paid overage accrued since the current weekly window began
        // (0 when credits is null/stale/post-reset — fail-safe), against the account-wide live
        // ceiling. NOT the raw month-to-date total — see effectiveCreditSpent for why (a nonzero
        // cumulative total with fresh weekly headroom is historical, not imminent, spend).
        creditSpent: this.effectiveCreditSpent(limits),
        creditSpendCeiling: config.extraCreditsDrainCeiling,
        autoSessions,
        mappedIssueNumbers,
        claimDiagnostics,
        epicClaimBlockers: epicBlockers,
        candidates,
        spawnAgentProvider,
        epicAttended,
        epicApprovedNext: this.approvedNext.has(repoPath),
        epicParent: stall.epicParent,
        epicIntegrationBranch,
        epicProviderSettings,
        epicStackBases,
        epicIncrementalParent,
        stackHeldSessions,
        epicBaseUnavailable: this.freshEpicBaseFailure(repoPath),
        epicUnreadable: stall.epicUnreadable,
        ...this.epicBaseHoldState(repoPath, builtEpic, epicIntegrationBranch),
        remoteTrouble: this.remoteTrouble.get(repoPath),
        bootstrapMissing: this.bootstrapHoldFor(repoPath),
        ...spawnState,
        standalone,
        epicChildIssues: new Set(epicChildren.map((c) => c.number)),
        runSummary: buildRunSummary({
          leadingEpic,
          autoSessions,
          maxAuto: cfg.maxAuto,
          candidates: summaryCandidates,
          priorityLabels: cfg.priorityLabels,
          mappedIssueNumbers,
          epicChildren,
          queued: this.deps.store.listEpicQueue(repoPath).map((e) => e.parentIssueNumber),
          standaloneCandidates: alongside.candidates,
          remoteHolding: spawnState.remoteHolding,
        }),
      },
      epic: builtEpic,
    };
  }

  /** #4103: the standalone labeled issues that may use free slots beside the leading epic.
   *  `engaged` is false — and `candidates` empty — when there is no such pool: no epic leads, the
   *  repo did not opt in, label-drain is off or not this machine's, or the epic could not be
   *  assembled (its children unknown → fail closed). An issue that is the leading epic's parent or
   *  child, or a queued epic's parent, is excluded. */
  private async standaloneCandidates(
    repoPath: string,
    cfg: RepoConfig,
    run: EpicRun | null,
    epic: Epic | null,
  ): Promise<{ engaged: boolean; candidates: Issue[] }> {
    const off = { engaged: false, candidates: [] };
    if (run?.status !== "running" && run?.status !== "paused") return off;
    if (!epic || !cfg.labelDrainAlongsideEpics) return off;
    if (!this.labelDrainEnabled(repoPath, cfg.autoDrainEnabled)) return off;
    const excluded = new Set<number>([
      run.parentIssueNumber,
      ...epic.children.map((c) => c.number),
      ...this.deps.store.listEpicQueue(repoPath).map((e) => e.parentIssueNumber),
    ]);
    const candidates = selectCandidates(
      await this.listIssues(repoPath),
      cfg.autoLabel,
      cfg.priorityLabels,
    ).filter((i) => !excluded.has(i.number));
    return { engaged: true, candidates };
  }

  /** #4103: the {@link StandalonePool} for an engaged pool (null otherwise): the repo's own
   *  provider, the next candidate's spawn gate / placement (no epic CLI or machine), and the
   *  lead-machine hold. */
  private async standalonePool(
    repoPath: string,
    { engaged, candidates }: { engaged: boolean; candidates: Issue[] },
    mappedIssueNumbers: Set<number>,
  ): Promise<StandalonePool | null> {
    if (!engaged) return null;
    const gate = await this.nextSpawnGate(repoPath, candidates, mappedIssueNumbers, {
      epicProvider: null,
      machine: null,
      epicChildren: null,
      stackBases: null,
    });
    return {
      candidates,
      spawnAgentProvider: this.spawnProvider(repoPath, null),
      leitrechnerHold: this.leitrechnerHold(repoPath, false),
      ...gate,
    };
  }

  /** Every session that may map an issue of `repoPath`: its own, those routed to another repo, and
   *  live unlinked ones by the issues their prompt works. */
  private dedupViews(repoPath: string, allSessions: Session[]): MappedSessionView[] {
    const own = allSessions.filter((s) => s.repoPath === repoPath);
    return [
      ...own.filter((s) => !this.releasedArchive(s)),
      ...routedHomeViews(allSessions, repoPath),
      ...promptIssueViews(own, this.deps.resolveForge(repoPath)?.slug ?? null),
    ];
  }

  /** {@link mappedIssueSet}, reading the open-PR snapshot only when a candidate's dedup needs it. */
  private async mappedIssues(
    repoPath: string,
    sessions: MappedSessionView[],
    candidates: Issue[],
  ): Promise<Set<number>> {
    const recentSince = this.now() - ARCHIVED_MAPPING_GRACE_MS;
    const openBranches = needsOpenPrCheck(sessions, candidates, recentSince)
      ? await this.openPrBranches(repoPath)
      : null;
    return mappedIssueSet(sessions, openBranches, recentSince);
  }

  /** Head branches of the repo's open PRs, or null when unknown (no forge, fork, no snapshot
   *  support, read failed, or the snapshot was truncated) — callers then fail closed. */
  private async openPrBranches(repoPath: string): Promise<ReadonlySet<string> | null> {
    const forge = this.deps.resolveForge(repoPath);
    if (!forge || forge.isFork || !this.deps.openPrSnapshot) return null;
    // best-effort: null = unknown; callers fail closed
    const snap = await this.deps.openPrSnapshot.get(forge, { background: true }).catch(() => null);
    return snap && !snap.capped ? new Set(snap.statuses.keys()) : null;
  }

  /** The branch half of {@link buildState} for the active epic: its pinned integration branch and
   *  stacks. An incremental epic (#3191) has no integration branch — children base on the default
   *  branch and land one at a time — so nothing is pinned; its parent is carried to stamp each
   *  child's `incrementalEpicParent`, and its stacks (#3197) are rooted at the default branch. */
  private epicBranchState(
    repoPath: string,
    cfg: RepoConfig,
    run: EpicRun,
    epic: Epic,
  ): {
    integrationBranch: string | null;
    stackBases: DrainRepoState["epicStackBases"];
    stackHeld: ReadonlySet<string>;
    ctx: EpicStackContext | undefined;
    incrementalParent: number | null;
  } {
    if (effectiveEpicLanding(run) === "incremental") {
      // #3197: stacks still apply — rooted at the default branch. The merge train lands them, not
      // the drain's retire path, so nothing is retire-held here.
      const stack = this.epicStackContext(repoPath, cfg, epic);
      return {
        integrationBranch: null,
        stackBases: stack.baseByChild,
        stackHeld: EMPTY_SESSION_SET,
        ctx: stack.ctx,
        incrementalParent: run.parentIssueNumber,
      };
    }
    // Pin the canonical name once (#645): re-deriving from the live title would re-point
    // spawns + the landing base on a mid-run title edit, orphaning already-merged children.
    const integrationBranch = this.deps.store.getOrInitEpicIntegrationBranch(
      repoPath,
      epic.parentIssueNumber,
      epicBranchName(epic.parentIssueNumber, epic.parentTitle),
    );
    // #2069: with `epicStacksEnabled`, a child whose only outstanding blocker is a chain
    // predecessor with an OPEN PR is admitted early and based on that predecessor's branch.
    // An absent `ctx` (flag off / no forge support / nothing stackable) ⇒ the pre-#2069 call.
    const stack = this.epicStackContext(repoPath, cfg, epic);
    return {
      integrationBranch,
      stackBases: stack.baseByChild,
      stackHeld: this.stackHeldSessions(repoPath, cfg, epic),
      ctx: stack.ctx,
      incrementalParent: null,
    };
  }

  /** #3105/#3107: what holds this repo's drain for bootstrap. Must-haves are read (and scanned)
   *  only for an active repo — every other repo never touches the greenfield scan. */
  private bootstrapHoldFor(repoPath: string): string[] | null {
    const b = this.deps.store.getRepoBootstrap(repoPath);
    if (b.state !== "active") return null;
    return bootstrapMissing(b, this.deps.bootstrapMustHaves?.(repoPath) ?? []);
  }

  /** #3102: re-target a stacked child whose predecessor already landed onto the epic branch.
   *
   *  The race: a child is spawned on its predecessor's head while that PR is open, the predecessor
   *  then retires (squash into the epic branch) BEFORE the child opens its own PR, and the child's
   *  PR is opened against a branch that has already merged. Composition will not seed a stack on it
   *  and the retire gate refuses it forever.
   *
   *  Store-first: only a live child on a STACKED base whose predecessor (the session owning that
   *  branch) is an integrated child of the same epic costs a forge call at all. Keyed on branch
   *  shape, not `epicStacksEnabled` — a child spawned stacked stays stacked after an opt-out. Once
   *  the session's base is flipped to the pinned branch, it is an ordinary epic child and every
   *  existing rule (retire fast path, stack composition, wedge clearing) takes over.
   *
   *  Only a child whose head CONTAINS the landed predecessor's final tip is moved. Its verdict and
   *  CI were judged against that tip (the dead base), and the epic already holds the same content
   *  squashed, so landing it on the epic adds exactly the reviewed diff. A child cut from an EARLIER
   *  predecessor head is held: a 3-way squash would resurrect anything the predecessor's later
   *  rework removed, unreviewed. It stays blocked until its branch absorbs that tip —
   *  or is rebased onto the epic branch: a head that contains the PINNED tip squashes to exactly its
   *  own (CI'd, reviewed) content. That second test is what makes the logged remedy work at all: the
   *  epic holds the predecessor only as a squash commit, so a rebased head never contains the dead
   *  branch's tip. */
  private async retargetDeadStackBasesForRepo(repoPath: string): Promise<void> {
    try {
      const forge = this.deps.resolveForge(repoPath);
      if (!forge?.retargetPr || !forge.prReviewMeta || !forge.branchContains) return;
      if (forge.kind === "github" && this.deps.restWritesBlocked?.()) return;
      const sessions = this.deps.store.list().filter((s) => s.repoPath === repoPath);
      const snap = this.deps.prCache.snapshot();
      // #3197: an incremental epic's stacks are rooted at the default branch (cached by the forge).
      const defaultBranch = sessions.some((s) => s.incrementalEpicParent != null && s.auto)
        ? await forge.defaultBranch()
        : null;
      for (const s of sessions) {
        const trunk = this.landedStackBaseTrunk(s, sessions, defaultBranch);
        const pr = snap[s.id];
        if (!trunk || pr?.state !== "open" || pr.number == null) continue; // no PR yet — next tick
        if (!this.deadBaseProbeDue(s.id)) continue;
        if (await this.retargetDeadStackBase(forge, s, pr, trunk)) {
          this.deadBaseCheckedAt.delete(s.id);
        } else {
          this.deadBaseCheckedAt.set(s.id, this.now());
        }
      }
    } catch (err) {
      console.warn(`[drain] dead stack-base retarget pass failed for ${repoPath}:`, err);
    }
  }

  /** #3102: may this candidate be probed now? See {@link deadBaseCheckedAt}. */
  private deadBaseProbeDue(sessionId: string): boolean {
    const at = this.deadBaseCheckedAt.get(sessionId);
    return at === undefined || this.now() - at >= EPIC_BASE_RECHECK_TTL_MS;
  }

  /** #3102: the stack trunk of `s`'s epic when `s` is a live stacked child whose spawn branch
   *  belongs to a sibling that has landed, else null. Store-only. An integration epic's trunk is
   *  its pinned branch and "landed" is an `epic_integrated` row; an incremental epic's (#3197) is
   *  the default branch and "landed" is the sibling's session having been archived as merged. */
  private landedStackBaseTrunk(
    s: Session,
    repoSessions: Session[],
    defaultBranch: string | null,
  ): string | null {
    if (s.status === "archived" || !s.auto || s.issueNumber == null) return null;
    if (s.incrementalEpicParent != null) {
      if (!defaultBranch || !isStackedBase(s.baseBranch, defaultBranch)) return null;
      const landed = repoSessions.some(
        (p) => p.branch === s.baseBranch && p.archiveReason === "merged",
      );
      return landed ? defaultBranch : null;
    }
    const parent = sessionEpicParent(s);
    if (parent == null) return null;
    const pinned = this.deps.store.getEpicIntegrationBranch(s.repoPath, parent);
    if (!pinned || !isStackedBase(s.baseBranch, pinned)) return null;
    const pred = repoSessions.find((p) => p.branch === s.baseBranch && p.issueNumber != null);
    if (!pred) return null;
    return this.deps.store.listEpicIntegrated(s.repoPath, parent).has(pred.issueNumber!)
      ? pinned
      : null;
  }

  /** #3102: may a head land on the trunk without carrying unreviewed content? Yes when it contains
   *  the landed predecessor's final tip (`deadBase`) or the trunk's tip. */
  private async headSafeOnTrunk(
    forge: GitForge,
    headSha: string,
    deadBase: string,
    trunk: string,
  ): Promise<boolean> {
    return (
      (await forge.branchContains!(deadBase, headSha)) ||
      (await forge.branchContains!(trunk, headSha))
    );
  }

  /** One candidate: probe, then move it. True only when the session was moved onto `pinned` (the
   *  stack trunk — the epic branch, or the default branch for an incremental epic). */
  private async retargetDeadStackBase(
    forge: GitForge,
    s: Session,
    pr: GitState,
    pinned: string,
  ): Promise<boolean> {
    const prNumber = pr.number!;
    try {
      const prBase = (await forge.prReviewMeta!(prNumber))?.baseRefName ?? null;
      const action = deadStackBaseAction({
        sessionBase: s.baseBranch,
        trunk: pinned,
        predecessorIntegrated: true,
        prBase,
      });
      if (action === "none") return false;
      // The dead base is kept on the remote (keepBranchForStackedSuccessor), so its tip IS the
      // predecessor's merged head. Unknown head ⇒ cannot vouch ⇒ hold.
      if (!pr.headSha || !(await this.headSafeOnTrunk(forge, pr.headSha, s.baseBranch, pinned))) {
        if (!this.deadBaseCheckedAt.has(s.id)) {
          console.log(
            `[drain] epic child pr#${prNumber} (issue #${s.issueNumber}): base \`${s.baseBranch}\` already landed, but the branch contains neither its final tip nor \`${pinned}\` — holding (rebase it onto \`${pinned}\`)`,
          );
        }
        return false;
      }
      if (action === "retarget") await forge.retargetPr!(prNumber, pinned);
      this.deps.store.setSessionBaseBranch(s.id, pinned);
      const parent = sessionEpicParent(s);
      if (parent != null) this.deps.store.clearEpicBaseMismatch(s.repoPath, parent, s.issueNumber!);
      console.log(
        `[drain] epic child pr#${prNumber} (issue #${s.issueNumber}): base \`${s.baseBranch}\` already landed — ${action === "retarget" ? "re-targeted onto" : "adopted"} \`${pinned}\``,
      );
      return true;
    } catch (err) {
      console.warn(`[drain] re-target of pr#${prNumber} onto ${pinned} failed:`, err);
      return false;
    }
  }

  /** #2069: link an epic's child PRs into a GitHub stack rooted at its trunk (pinned integration
   *  branch, or the default branch for an incremental epic — #3197),
   *  one step per pass. Runs from `tick()` beside the other self-guarding epic passes — NOT from
   *  `pumpStep`, which iterates up to 100 times per pump.
   *
   *  The guard ladder is ordered cheapest-first so an opted-out or unengaged repo costs ZERO forge
   *  calls. The whole body is wrapped: `tick()` calls its passes unguarded, and #2068's stack
   *  WRITES deliberately propagate their errors, so an unwrapped throw here would break the tick
   *  for every later repo.
   *
   *  #2070: the pass ALSO runs — sweep-only — when the repo has opted back out but still carries a
   *  live wedge marker. That marker drives a blocking "epic blocked until fixed" warning, and its
   *  only clearing path is this sweep; gating it behind the flag would leave the warning permanently
   *  unclearable for anyone who turned stacking off after a wedge. The extra work is one store read
   *  per tick for an epic that never wedged. */
  private async composeEpicStacksForRepo(repoPath: string): Promise<void> {
    try {
      const er = this.deps.store.getEpicRun(repoPath);
      if (er?.status !== "running") return;
      const parent = er.parentIssueNumber;
      const forge = this.deps.resolveForge(repoPath);
      // #2805: stack writes would 403 during a REST write backoff. Return BEFORE the TTL stamp so the
      // first tick after the window composes; the wedge sweep waits the window out too.
      if (forge?.kind === "github" && this.deps.restWritesBlocked?.()) return;
      const stackForge =
        this.deps.store.getRepoConfig(repoPath).epicStacksEnabled && forgeHasStacks(forge)
          ? forge
          : null;
      const wedged = this.deps.store.listEpicStackWedges(repoPath, parent).length > 0;
      if (!stackForge && !wedged) return;
      const incremental = effectiveEpicLanding(er) === "incremental";
      const pinned = await this.epicStackTrunk(repoPath, parent, incremental, forge);
      if (!pinned) return;
      const key = `${repoPath}#${parent}`;
      const last = this.epicStackComposedAt.get(key);
      if (last !== undefined && this.now() - last < EPIC_STACK_COMPOSE_TTL_MS) return;
      if (this.epicStackInFlight.has(key)) return;
      this.epicStackInFlight.add(key);
      try {
        this.epicStackComposedAt.set(key, this.now());
        const epic = await this.buildEpic(repoPath, er);
        if (!epic) return;
        if (!stackForge) {
          this.sweepEpicStackWedges(repoPath, parent, pinned, epic); // opted out — clearing only
          return;
        }
        await this.repairOrComposeEpicStack(
          stackForge,
          repoPath,
          parent,
          pinned,
          epic,
          incremental,
        );
      } finally {
        this.epicStackInFlight.delete(key);
      }
    } catch (err) {
      console.warn(`[drain] epic stack composition failed for ${repoPath}:`, err);
    }
  }

  /** One composition pass for an opted-in epic: heal, repair, then compose at most one step. */
  private async repairOrComposeEpicStack(
    forge: StackForge,
    repoPath: string,
    parent: number,
    trunk: string,
    epic: Epic,
    incremental: boolean,
  ): Promise<void> {
    // #3197: an incremental epic's closed-issue layers are probed for a merge before the wedge
    // detector may read the closed issue as a lost layer.
    const stillLive = incremental
      ? await this.healLandedStackLayers(forge, repoPath, parent, epic)
      : undefined;
    // #2070: repair before composing. A live wedge halts stacking for the epic entirely —
    // composing over a dissolved stack would just rebuild the shape the operator has to fix.
    if (await this.repairEpicStack(forge, repoPath, parent, trunk, epic, stillLive)) return;
    await this.composeOneEpicStack(forge, repoPath, parent, trunk, epic);
  }

  /** The trunk this epic's stacks must be rooted at: its pinned integration branch — a READ-ONLY
   *  getter, never INSERTing a title-drifted pin from a side path (see tryAutoLandEpic); unpinned ⇒
   *  no child has been based on anything yet ⇒ nothing to compose — or, for an incremental epic
   *  (#3197), the default branch (cached by the forge). Null when it cannot be known. */
  private async epicStackTrunk(
    repoPath: string,
    parent: number,
    incremental: boolean,
    forge: GitForge | null,
  ): Promise<string | null> {
    if (!incremental) return this.deps.store.getEpicIntegrationBranch(repoPath, parent);
    return forge ? await forge.defaultBranch() : null;
  }

  /** #3197: an incremental child's issue closes when its PR merges (`Closes #N`), and that close
   *  can be observed before the merge event stamps the layer landed. The wedge detector reads a
   *  closed issue on an unlanded layer as LOST — so first ask the host about exactly those rows:
   *  a merged PR is stamped landed (self-healing a missed event too), a closed one stays lost, and
   *  an open one — or an unreadable state — is still a live layer for this pass. Returns those
   *  still-live children. */
  private async healLandedStackLayers(
    forge: GitForge,
    repoPath: string,
    parent: number,
    epic: Epic,
  ): Promise<Set<number>> {
    const stillLive = new Set<number>();
    const closedIssues = new Set(epic.children.filter((c) => c.issueClosed).map((c) => c.number));
    for (const row of this.deps.store.listEpicStack(repoPath, parent)) {
      if (row.landedAt != null || !closedIssues.has(row.childNumber)) continue;
      let state: string | null = null;
      try {
        state = (await forge.prReviewMeta?.(row.prNumber))?.state ?? null;
      } catch (err) {
        console.warn(`[drain] epic #${parent}: layer pr#${row.prNumber} state read failed:`, err);
      }
      if (state === "merged") {
        this.deps.store.markEpicStackLanded(repoPath, parent, row.childNumber, row.prNumber);
      } else if (state !== "closed") {
        stillLive.add(row.childNumber);
      }
    }
    return stillLive;
  }

  /** #2070: mid-stack loss. A closed or abandoned middle layer blocks every layer above it, and
   *  GitHub has NO reorder or drop-one endpoint (`gh stack modify` is TUI-only) — so the single
   *  repair primitive is unstack-and-recreate. Returns true when stacking is halted for this epic,
   *  either because a wedge is still live or because this pass just raised one.
   *
   *  Fail-visible by design: the layers above keep their branches for an operator or a repair steer,
   *  the blocking `assembleEpic` warning names them and the remedy, and the halt keeps the drain
   *  from quietly re-stacking around the hole. */
  private async repairEpicStack(
    forge: StackForge,
    repoPath: string,
    parent: number,
    pinned: string,
    epic: Epic,
    /** #3197: closed-issue layers whose PR is still open (see healLandedStackLayers). */
    stillLive?: ReadonlySet<number>,
  ): Promise<boolean> {
    if (this.sweepEpicStackWedges(repoPath, parent, pinned, epic)) return true;
    const rows = this.deps.store.listEpicStack(repoPath, parent);
    if (rows.length === 0) return false;
    const spawnBases = this.epicChildSpawnBases(repoPath);
    const landed = landedStackChildren(rows);
    const facts = new Map<number, WedgeChildFact>(
      epic.children.map((c) => [
        c.number,
        {
          // #3197: an incremental epic's landed layer counts as integrated (it has no rows there).
          integrationMerged: c.integrationMerged || landed.has(c.number),
          issueClosed: c.issueClosed && !stillLive?.has(c.number),
          prNumber: c.prNumber,
          spawnBase: spawnBases.get(c.number) ?? null,
        },
      ]),
    );
    const wedge = detectStackWedge({
      rows,
      facts,
      closedPrs: this.closedEpicChildPrs(repoPath),
      trunk: pinned,
    });
    if (!wedge) return false;
    await forge.unstack(wedge.stackNumber);
    this.deps.store.deleteEpicStack(repoPath, parent, wedge.stackNumber);
    this.deps.store.recordEpicStackWedge(repoPath, parent, {
      childNumber: wedge.lostChild,
      stackNumber: wedge.stackNumber,
      stranded: wedge.stranded,
      detectedAt: this.now(),
    });
    console.warn(
      `[drain] epic #${parent}: stack ${wedge.stackNumber} dissolved — child #${wedge.lostChild}'s layer PR is gone, stranding #${wedge.stranded.join(", #")}`,
    );
    return true;
  }

  /** Drop wedge markers whose stranded children have all resolved. Returns true while any marker is
   *  still live (stacking stays halted). Keyed on the STRANDED children, never on the lost one: a
   *  loss caused BY an issue closing would otherwise clear itself on the very next pass, after the
   *  rows the detector needs to re-raise it have already been deleted. */
  private sweepEpicStackWedges(
    repoPath: string,
    parent: number,
    pinned: string,
    epic: Epic,
  ): boolean {
    const wedges = this.deps.store.listEpicStackWedges(repoPath, parent);
    if (wedges.length === 0) return false;
    const spawnBases = this.epicChildSpawnBases(repoPath);
    const landed = landedStackChildren(this.deps.store.listEpicStack(repoPath, parent));
    const facts = new Map<number, StrandedChildFact>(
      epic.children.map((c) => [
        c.number,
        {
          integrationMerged: c.integrationMerged || landed.has(c.number),
          issueClosed: c.issueClosed,
          spawnBase: spawnBases.get(c.number) ?? null,
        },
      ]),
    );
    let live = 0;
    for (const w of wedges) {
      if (wedgeCleared({ stranded: w.stranded, facts, trunk: pinned })) {
        this.deps.store.clearEpicStackWedge(repoPath, parent, w.childNumber);
        console.log(`[drain] epic #${parent}: stack wedge on child #${w.childNumber} cleared`);
      } else {
        live++;
      }
    }
    return live > 0;
  }

  /** PR numbers of this repo's live auto sessions whose pull request is CLOSED (never merged) — the
   *  other way a stack layer goes missing while its child still holds that PR. */
  private closedEpicChildPrs(repoPath: string): ReadonlySet<number> {
    const snap = this.deps.prCache.snapshot();
    const closed = new Set<number>();
    for (const s of this.deps.store.list()) {
      if (s.repoPath !== repoPath || !s.auto || s.status === "archived") continue;
      const git = snap[s.id];
      if (git?.state === "closed" && git.number != null) closed.add(git.number);
    }
    return closed;
  }

  /** Plan and apply at most ONE composition step across the epic's chains. Only children still in
   *  flight take part: a done-in-epic layer is no longer something to stack onto (its successor
   *  bases on the integration branch again), so it is dropped from the chain before planning. */
  private async composeOneEpicStack(
    forge: StackForge,
    repoPath: string,
    parent: number,
    pinned: string,
    epic: Epic,
  ): Promise<void> {
    const rows = this.deps.store.listEpicStack(repoPath, parent);
    const landed = landedStackChildren(rows);
    const liveChildren = new Set(
      epic.children
        .filter((c) => !c.integrationMerged && !landed.has(c.number) && !c.issueClosed)
        .map((c) => c.number),
    );
    const live = (n: number) => liveChildren.has(n);
    const prByChild = new Map<number, number>();
    for (const c of epic.children) {
      if (c.prNumber != null && live(c.number)) prByChild.set(c.number, c.prNumber);
    }
    const existing = new Map<number, EpicStackMember>(rows.map((r) => [r.childNumber, r]));
    const ctx: StackComposeCtx = {
      repoPath,
      parent,
      pinned,
      childByPr: new Map([...prByChild].map(([child, pr]) => [pr, child])),
      baseByChild: this.epicChildSpawnBases(repoPath),
    };
    for (const chain of decomposeEpicChains(epic.children).chains) {
      const plan = planStackComposition({
        chain: liveChainSegment(chain, live),
        prByChild,
        existing,
      });
      if (plan.kind === "none") continue;
      if (plan.kind === "create") await this.seedEpicStack(forge, ctx, plan);
      else await this.extendEpicStack(forge, ctx, plan);
      return; // one mutation per pass; the next tick carries the chain further
    }
  }

  /** Session spawn base per child issue — the `baseBranch` recorded on each stack row, so the
   *  persisted layer says what the child was actually built on. */
  private epicChildSpawnBases(repoPath: string): Map<number, string> {
    const out = new Map<number, string>();
    for (const s of this.deps.store.list()) {
      if (s.repoPath === repoPath && s.auto && s.issueNumber != null && s.status !== "archived") {
        out.set(s.issueNumber, s.baseBranch);
      }
    }
    return out;
  }

  /** Create the stack from its bottom two layers.
   *
   *  The bottom layer's base IS the stack's trunk, so it is verified against the pinned branch
   *  first: children are only ADVISED to target the epic branch (that is why the retire base gate
   *  exists), and seeding on a child that targeted `main` would root the whole stack — every layer
   *  above it included — at `main`. An already-existing stack is adopted instead of duplicated. */
  private async seedEpicStack(
    forge: StackForge,
    ctx: StackComposeCtx,
    { bottom, next }: Extract<StackComposition, { kind: "create" }>,
  ): Promise<void> {
    if (await this.adoptExistingStack(forge, ctx, bottom.prNumber)) return;
    const base = (await forge.prReviewMeta?.(bottom.prNumber))?.baseRefName;
    if (base !== ctx.pinned) {
      console.warn(
        `[drain] epic #${ctx.parent}: not seeding a stack — child #${bottom.childNumber} pr#${bottom.prNumber} targets \`${base ?? "?"}\`, not the epic branch \`${ctx.pinned}\``,
      );
      return;
    }
    const stack = await forge.createStack([bottom.prNumber, next.prNumber]);
    this.recordStackLayers(ctx, stack.number, [bottom.prNumber, next.prNumber]);
    console.log(
      `[drain] epic #${ctx.parent}: stack ${stack.number} created on \`${ctx.pinned}\` from pr#${bottom.prNumber} + pr#${next.prNumber}`,
    );
  }

  /** Append one layer to the top of an existing stack. */
  private async extendEpicStack(
    forge: StackForge,
    ctx: StackComposeCtx,
    plan: Extract<StackComposition, { kind: "add" }>,
  ): Promise<void> {
    if (await this.adoptExistingStack(forge, ctx, plan.prNumber)) return;
    await forge.addToStack(plan.stackNumber, plan.prNumber);
    this.deps.store.recordEpicStackMember(ctx.repoPath, ctx.parent, {
      childNumber: plan.childNumber,
      stackNumber: plan.stackNumber,
      prNumber: plan.prNumber,
      baseBranch: ctx.baseByChild.get(plan.childNumber) ?? ctx.pinned,
      position: plan.position,
    });
    console.log(
      `[drain] epic #${ctx.parent}: pr#${plan.prNumber} added to stack ${plan.stackNumber} at position ${plan.position}`,
    );
  }

  /** Did the host already stack this PR? Adopting what is there is what makes the pass idempotent
   *  across a restart between the mutation and its row write, and keeps Shepherd from creating a
   *  second stack over PRs someone stacked by hand. A stack rooted somewhere OTHER than the epic
   *  branch is reported and left alone: GitHub has no reorder/insert API, so repair means
   *  unstack-and-recreate — a deliberate act, not a side effect of a composition pass.
   *
   *  The read fails open to null (#2068), i.e. "not stacked"; a create/add then either succeeds or
   *  throws host-side, which the caller logs. */
  private async adoptExistingStack(
    forge: StackForge,
    ctx: StackComposeCtx,
    prNumber: number,
  ): Promise<boolean> {
    const stack = await forge.stackForPr(prNumber);
    if (!stack) return false;
    if (!stackRootedAt(stack, ctx.pinned)) {
      console.warn(
        `[drain] epic #${ctx.parent}: pr#${prNumber} is in stack ${stack.number} rooted at \`${stack.baseRef}\`, not \`${ctx.pinned}\` — leaving it alone`,
      );
      return true;
    }
    this.recordStackLayers(ctx, stack.number, stack.prNumbers);
    return true;
  }

  /** Persist `prNumbers` (bottom → top) as this epic's stack layers. PRs that belong to no child
   *  of this epic are skipped rather than guessed at. */
  private recordStackLayers(ctx: StackComposeCtx, stackNumber: number, prNumbers: number[]): void {
    prNumbers.forEach((prNumber, i) => {
      const childNumber = ctx.childByPr.get(prNumber);
      if (childNumber === undefined) return;
      this.deps.store.recordEpicStackMember(ctx.repoPath, ctx.parent, {
        childNumber,
        stackNumber,
        prNumber,
        baseBranch: ctx.baseByChild.get(childNumber) ?? ctx.pinned,
        position: i + 1,
      });
    });
  }

  /** #2070: the sessions of stacked children that may NOT merge yet, because a layer below them in
   *  the stack has not landed. Store reads only — a held layer costs zero forge calls per tick, and
   *  the drain re-derives this on every pump iteration.
   *
   *  Unions the in-memory {@link stackConfirmHeld}: a live-stack confirmation that refused at retire
   *  is a hold the rows could not predict, and without it that session would be re-selected and end
   *  the pump every single tick — starving the whole repo, not just that layer. */
  private stackHeldSessions(repoPath: string, cfg: RepoConfig, epic: Epic): ReadonlySet<string> {
    const confirmHeld = this.freshStackConfirmHolds(repoPath);
    if (!cfg.epicStacksEnabled) return confirmHeld;
    const held = new Set<string>(confirmHeld);
    const rows = this.deps.store.listEpicStack(repoPath, epic.parentIssueNumber);
    if (rows.length > 0) {
      const integratedChildren = this.deps.store.listEpicIntegrated(
        repoPath,
        epic.parentIssueNumber,
      );
      for (const c of epic.children) {
        if (c.sessionId === null) continue;
        const gate = stackRetireGate({ rows, childNumber: c.number, integratedChildren });
        if (gate.kind === "hold") held.add(c.sessionId);
      }
    }
    return held;
  }

  /** #2069: what the drain knows about each epic child as a potential stack PREDECESSOR — the
   *  branch a successor would be based on, and whether its PR is actually open. Same session
   *  filter as buildEpic (auto, issue-linked, not archived), so a child that reads as
   *  stack-ready here is one whose `EpicChild.prNumber` is populated there. A re-spawned issue
   *  can map to several rows; the one with an open PR wins. */
  private stackPredecessorFacts(repoPath: string): Map<number, StackPredecessorFact> {
    const snap = this.deps.prCache.snapshot();
    const facts = new Map<number, StackPredecessorFact>();
    for (const s of this.deps.store.list()) {
      if (s.repoPath !== repoPath || !s.auto || s.issueNumber == null) continue;
      if (s.status === "archived") continue;
      const git = snap[s.id];
      const prOpen = git?.state === "open" && git.number != null;
      if (!prOpen && facts.get(s.issueNumber)?.prOpen) continue;
      facts.set(s.issueNumber, { headBranch: s.branch, prOpen });
    }
    return facts;
  }

  /** #2069: the stack facts `selectEpicCandidates` needs to admit a child early, plus the branch
   *  each such child must be based on. Both absent — and therefore zero behaviour change — unless
   *  the repo opted in, the forge supports stacks, AND some child is actually stackable right now.
   *
   *  Returns a struct rather than a nullable one so the caller needs no `?.`/`??` — buildState is
   *  at its complexity cap and this must not be what pushes it over.
   *
   *  #2070: a live wedge suppresses stacked bases entirely. This path is INDEPENDENT of the
   *  composition pass, so halting composition alone would keep spawning children onto sibling
   *  branches that nothing will ever stack — each then refused at retire. Suppressing here is what
   *  makes a wedged epic fall back to the pre-#2069 wait-for-merge behaviour. */
  private epicStackContext(
    repoPath: string,
    cfg: RepoConfig,
    epic: Epic,
  ): { ctx?: EpicStackContext; baseByChild: Map<number, string> | null } {
    if (!cfg.epicStacksEnabled || !forgeHasStacks(this.deps.resolveForge(repoPath))) {
      return { baseByChild: null };
    }
    if (this.deps.store.listEpicStackWedges(repoPath, epic.parentIssueNumber).length > 0) {
      return { baseByChild: null };
    }
    const decomposition = decomposeEpicChains(epic.children);
    const plan = buildStackSpawnPlan({
      children: epic.children,
      decomposition,
      facts: this.stackPredecessorFacts(repoPath),
    });
    // #3245: a child routed to another repo can't stack on a branch here — it waits for merges.
    const ownSlug = this.deps.resolveForge(repoPath)?.slug ?? null;
    const predecessorOf = new Map(decomposition.predecessorOf);
    for (const c of epic.children) {
      if (!targetsOtherRepo(c.body, ownSlug)) continue;
      predecessorOf.delete(c.number);
      plan.baseByChild.delete(c.number);
    }
    if (plan.baseByChild.size === 0) return { baseByChild: null };
    return {
      ctx: { predecessorOf, stackReady: plan.stackReady },
      baseByChild: plan.baseByChild,
    };
  }

  /** Record a spawn failure for the #790 cooldown, tagging it with the epic integration branch ONLY
   *  for the typed {@link EpicBaseUnavailableError} (#1757). doSpawn's catch also wraps
   *  `service.create()`, so tagging any failure would raise a mislabeled, epic-wide
   *  `epic_base_unavailable` hold for an unrelated cause (sandbox hold, provider error, transient
   *  create error) — a far broader pause than the per-issue cooldown, with the wrong copy. */
  private recordSpawnFailure(failKey: string, err: unknown): void {
    const epicBase = err instanceof EpicBaseUnavailableError ? err.integrationBranch : undefined;
    this.spawnFailures.set(failKey, { at: this.now(), ...(epicBase ? { epicBase } : {}) });
  }

  /** #1757: the integration branch of a RECENT, still-cooling epic-base spawn failure for this repo
   *  (`ensureBranch` threw), or null. Feeds the `epic_base_unavailable` hold.
   *
   *  The freshness test lives HERE, not in the map's lifecycle, and that is load-bearing: the lazy
   *  cooldown-expiry delete lives inside doSpawn — which the hold PREVENTS from running — so a
   *  membership-only check would hold the epic forever instead of lapsing and retrying. Scanning is
   *  scoped to this repo (`failKey` is `${repoPath}#${number}`) so another repo's failure can never
   *  hold this one. Freshest qualifying entry wins. */
  private freshEpicBaseFailure(repoPath: string): string | null {
    const prefix = `${repoPath}#`;
    let best: { at: number; epicBase: string } | null = null;
    for (const [key, fail] of this.spawnFailures) {
      if (!key.startsWith(prefix) || !fail.epicBase) continue;
      if (this.now() - fail.at >= SPAWN_FAIL_COOLDOWN_MS) continue; // stale → no longer holds
      if (!best || fail.at > best.at) best = { at: fail.at, epicBase: fail.epicBase };
    }
    return best?.epicBase ?? null;
  }

  /** The epic the drain status names, and whether it is the `epic_unreadable` stall: an active
   *  epic that could not be assembled because its issue listing failed still names its parent, so
   *  its banner says why it stopped instead of reading as an empty backlog. Kept out of buildState,
   *  which sits at its complexity cap. */
  private epicStall(
    repoPath: string,
    epicActive: boolean,
    run: EpicRun | null,
    built: Epic | null,
    epicParent: number | null,
  ): { epicParent: number | null; epicUnreadable: boolean } {
    if (!epicActive || !run || built || !this.issueListingFailed(repoPath))
      return { epicParent, epicUnreadable: false };
    return { epicParent: run.parentIssueNumber, epicUnreadable: true };
  }

  /** True while this repo's open-issue listing is failing (served as [] from the failure cache). */
  issueListingFailed(repoPath: string): boolean {
    return this.issuesCache.get(repoPath)?.failed === true;
  }

  /** Short-TTL cache around the forge's listIssues (the pump may re-read state
   *  many times in one drain). A forge throw yields [] — never crashes the pump —
   *  and is cached for the same TTL, so a rate-limited forge is not re-listed on
   *  every read (#2656). Only the first failure of a streak is warned. */
  private async listIssues(repoPath: string): Promise<Issue[]> {
    const cached = this.issuesCache.get(repoPath);
    if (cached && this.now() - cached.ts < this.issuesTtlMs) return cached.issues;
    const forge = this.deps.resolveForge(repoPath);
    try {
      const issues = forge ? await forge.listIssues() : [];
      this.issuesCache.set(repoPath, { issues, ts: this.now() });
      return issues;
    } catch (err) {
      if (!cached?.failed) console.warn(`[drain] listIssues failed for ${repoPath}:`, err);
      this.issuesCache.set(repoPath, { issues: [], ts: this.now(), failed: true });
      return [];
    }
  }

  private toStatus(
    repoPath: string,
    state: DrainRepoState & {
      epicParent: number | null;
      runSummary: RunSummary;
      claimDiagnostics?: ClaimDiagnostic[];
      epicClaimBlockers?: number[];
    },
    decision: DrainDecision,
  ): DrainStatus {
    const hold = decision.kind === "hold" ? decision.reason : null;
    // cap is conveyed by inFlight/max, empty is normal idle — neither pauses.
    const paused =
      hold !== null &&
      [
        "remote_leitrechner",
        "leitrechner_unreachable",
        "config_refresh_failed",
        "blocked",
        "changes_requested",
        "error",
        "usage",
        "credits",
        // #1757: the epic can't base its children — genuinely stuck until the forge recovers, so it
        // reads as a paused banner (amber), not a quiet idle state.
        "epic_base_unavailable",
        // #3101: base freshness — the epic waits on a rebase, a conflict, or a predecessor landing.
        "epic_base_stale",
        "epic_base_conflict",
        "epic_predecessor_unlanded",
        // A running epic the forge can't be read for — stuck until the listing recovers.
        "epic_unreadable",
        // #3105: the repo is still bootstrapping — nothing spawns until it is done or overridden.
        "bootstrap_incomplete",
        // #3452: the next spawn's sandbox, CLI, host or target repo refuses unattended work —
        // stuck until the operator changes the setting (or the host gains the backend).
        "sandbox_interactive",
        "sandbox_provider_unconfined",
        "sandbox_backend_unavailable",
        "sandbox_egress_unavailable",
        "target_repo_drain_off",
        // The host is short on memory: the spawn waits its turn in the start queue.
        "memory_pressure",
      ].includes(hold.code);
    const queued = state.candidates.filter((c) => !state.mappedIssueNumbers.has(c.number)).length;
    // #4025: a running epic whose next child is held only by an orphaned claim is stuck, not idle.
    const epicBlocker =
      hold?.code === "empty" && state.epicParent != null ? state.epicClaimBlockers?.[0] : undefined;
    return {
      repoPath,
      leitrechnerStatus: this.deps.leitrechner?.status(repoPath),
      enabled: state.enabled,
      paused: paused || epicBlocker !== undefined,
      reason:
        epicBlocker !== undefined
          ? "epic_claim_orphaned"
          : this.labelModeReason(repoPath, state, hold?.code ?? null),
      claimDiagnostics: state.claimDiagnostics ?? [],
      claimDiagnosticsFailed: this.claimListingFailed.has(repoPath),
      ...this.configFetchStatus(repoPath),
      detail: epicBlocker !== undefined ? String(epicBlocker) : (hold?.detail ?? null),
      queued,
      inFlight: slotHolders(state.autoSessions).length,
      max: state.maxAuto,
      epicParent: state.epicParent,
      usageCeilingPct: state.usageCeilingPct,
      usageCeilingIgnored: !!state.usageCeilingIgnored,
      runSummary: state.runSummary,
      remoteSettle: this.remoteSettlePending(repoPath),
    };
  }

  /** {@link toStatus}'s label-mode reading of an idle hold: claim diagnostics explain `empty`. */
  private labelModeReason(
    repoPath: string,
    state: { epicParent: number | null; claimDiagnostics?: ClaimDiagnostic[] },
    code: string | null,
  ): string | null {
    if (code !== "empty" || state.epicParent != null) return code;
    if (this.claimListingFailed.has(repoPath)) return "claim_check_failed";
    return state.claimDiagnostics?.some((c) => c.evidence === "complete")
      ? "orphaned_claims"
      : code;
  }

  // ── the loop ────────────────────────────────────────────────────────────────

  /**
   * Auto-complete check + emit for an in-flight epic.
   * If the epic is running and every child is merged, transitions the stored run
   * to idle and emits the updated epic. Otherwise just emits the current state.
   * Pump-only — snapshot()/queue() must never call this.
   * Returns true when it auto-completed the epic this call (running→idle).
   */
  private handleEpicSideEffects(repoPath: string, epicRun: EpicRun, epic: Epic): boolean {
    const allMerged =
      epicRun.status === "running" &&
      epic.children.length > 0 &&
      epic.children.every((c) => c.state === "merged");
    // #3191: an incremental epic's children already landed on the default branch — no landing
    // PR; pumpStep closes its parent. #3838: it still records its row, as an immediate success.
    const recorded = allMerged && this.recordEpicCompletion(repoPath, epicRun, epic);
    if (!recorded) {
      // Not done — or CONTRACT(#635): the record failed, stay running and retry next pump.
      this.emitEpicIfChanged(repoPath, epic);
      return false;
    }
    const completedRun = { ...epicRun, status: "idle" as const };
    this.deps.store.setEpicRun(completedRun, { completed: true });
    // Emit a final epic:update reflecting the completed/idle state before
    // the next buildState sees idle and stops emitting epicParent — re-timed, so it carries
    // the stopped clock and the landing start the completion just recorded.
    this.emitEpicIfChanged(repoPath, this.timeEpic(repoPath, { ...epic, run: completedRun }));
    this.promoteQueuedEpic(repoPath);
    return true;
  }

  /** CONTRACT(#635): record before status flip — persist the durable completed-epic rollup (+ emit)
   *  BEFORE {@link handleEpicSideEffects} flips the run to idle, and gate the flip on the record
   *  succeeding. A failed record (false) leaves the epic running so the next pump re-observes
   *  all-merged and retries the idempotent upsert, rather than silently losing the rollup. */
  private recordEpicCompletion(repoPath: string, epicRun: EpicRun, epic: Epic): boolean {
    try {
      const incremental = effectiveEpicLanding(epicRun) === "incremental";
      const rollup = incremental
        ? incrementalRollup(epic.children)
        : buildRollup(
            epic.children,
            this.deps.store.listEpicIntegratedDetails(repoPath, epicRun.parentIssueNumber),
          );
      const now = this.now();
      const completed: CompletedEpic = {
        repoPath,
        parentIssueNumber: epicRun.parentIssueNumber,
        parentTitle: epic.parentTitle,
        completedAt: now,
        children: rollup,
        integrationBranch: this.deps.store.getEpicIntegrationBranch(
          repoPath,
          epicRun.parentIssueNumber,
        ),
        // Recorded as pending — its final state here; ensureLandingPr (driven by the
        // autonomous tick) opens the landing PR and transitions landingState/landingPrNumber.
        // #3838: an incremental epic has nothing to land — it succeeded right here.
        landingPrNumber: null,
        landingPrUrl: null,
        landingState: incremental ? "none" : "pending",
        outcome: incremental ? "incremental" : null,
        succeededAt: incremental ? now : null,
        acknowledgedAt: null,
        // Migration detection (#645) runs at landing-open, not completion — see ensureLandingPr.
        migrationPaths: [],
        migrationsAckedAt: null,
        landingRebasePauseReason: null,
        landingRepairCount: 0,
        landingRepairHead: null,
        landingConflictReworkCount: 0,
      };
      this.deps.store.recordEpicCompleted(
        {
          repoPath: completed.repoPath,
          parentIssueNumber: completed.parentIssueNumber,
          parentTitle: completed.parentTitle,
          completedAt: completed.completedAt,
          childrenJson: JSON.stringify(rollup),
        },
        { stampLanding: !incremental },
      );
      if (incremental)
        this.deps.store.markEpicIncrementalSucceeded(repoPath, epicRun.parentIssueNumber, now);
      this.deps.emitEpicCompleted?.(completed);
      return true;
    } catch (err) {
      console.warn(
        `[drain] epic-completed record failed for ${repoPath}#${epicRun.parentIssueNumber}:`,
        err,
      );
      return false;
    }
  }

  /** The completion edge after {@link handleEpicSideEffects} flipped the run idle: an integration
   *  epic opens its landing PR; an incremental one (#3191) closes its parent issue. */
  private async afterEpicCompleted(repoPath: string, epic: Epic): Promise<void> {
    if (effectiveEpicLanding(epic.run) === "incremental")
      await this.closeIncrementalParent(repoPath, epic.parentIssueNumber);
    else await this.openLandingPrOnComplete(repoPath, epic);
  }

  /** #3191: every child of an incremental epic landed on its own, so the epic is done — close its
   *  parent issue. Best-effort: a failure only logs; the completed-epics reconcile retries it. */
  private async closeIncrementalParent(repoPath: string, parent: number): Promise<void> {
    try {
      await this.deps.resolveForge(repoPath)?.closeIssue?.(parent);
    } catch (err) {
      console.warn(`[drain] closing incremental epic #${parent} failed for ${repoPath}:`, err);
    }
  }

  /** #2624: the leading epic just completed — or, #2973, the operator stopped it — start the
   *  queue's head with ITS stored settings (never `defaultEpicRun`, which would reset them). An
   *  attended approval belonged to the finished epic, so it does not carry over. Returns the
   *  promoted entry; null when the queue was empty. */
  promoteQueuedEpic(repoPath: string): EpicQueueEntry | null {
    const next = this.deps.store.shiftEpicQueue(repoPath);
    if (!next) return null;
    this.approvedNext.delete(repoPath);
    this.deps.store.setEpicRun({ ...queuedEpicRun(next), status: "running" });
    // A re-queued epic that completed (or falsely completed) before is starting again — same
    // reason as the PUT /api/epic start path (clearEpicCompletedOnRestart).
    if (this.deps.store.clearEpicCompletedOnRestart(repoPath, next.parentIssueNumber))
      this.deps.emitEpicCompletedCleared?.({ repoPath, parentIssueNumber: next.parentIssueNumber });
    console.info(`[drain] ${repoPath}: queued epic #${next.parentIssueNumber} starts`);
    return next;
  }

  /**
   * Re-read the resolved `epic_completed` row and emit it as a {@link CompletedEpic}
   * so the integrated-epics band reflects the new landing state. Called by every
   * resolve branch of {@link ensureLandingPr} after `setEpicLandingPr` writes, so the
   * band sees the latest landing fields without duplicating the build. A
   * vanished row (dismissed mid-flight) silently no-ops.
   */
  private emitCompleted(repoPath: string, parentIssueNumber: number): void {
    const row = this.deps.store
      .listEpicCompleted(repoPath)
      .find((r) => r.parentIssueNumber === parentIssueNumber);
    if (!row) return;
    // Display-only emit; called from ensureLandingPr's catch path, so a malformed
    // childrenJson must NOT throw past the handler (breaking its never-throws contract).
    let children: CompletedEpicChild[];
    try {
      children = JSON.parse(row.childrenJson) as CompletedEpicChild[];
    } catch (err) {
      console.warn(
        `[drain] emitCompleted skipped — bad childrenJson for ${repoPath}#${parentIssueNumber}:`,
        err,
      );
      return;
    }
    const completed: CompletedEpic = {
      repoPath,
      parentIssueNumber,
      parentTitle: row.parentTitle,
      completedAt: row.completedAt,
      children,
      integrationBranch: this.deps.store.getEpicIntegrationBranch(repoPath, parentIssueNumber),
      landingPrNumber: row.landingPrNumber,
      landingPrUrl: row.landingPrUrl,
      landingState: row.landingState,
      migrationPaths: row.migrationPaths,
      migrationsAckedAt: row.migrationsAckedAt,
      landingRebasePauseReason: row.landingRebasePauseReason,
      landingRepairCount: row.landingRepairCount,
      landingRepairHead: row.landingRepairHead,
      landingConflictReworkCount: row.landingConflictReworkCount,
      outcome: row.outcome,
      succeededAt: row.succeededAt,
      acknowledgedAt: row.acknowledgedAt,
    };
    this.deps.emitEpicCompleted?.(completed);
  }

  /** Write the resolved landing fields to the `epic_completed` row and re-emit the band's
   *  CompletedEpic. The store-write + emit pair recurs in every resolve branch of
   *  {@link ensureLandingPr}; collapsing it here removes copy-paste drift risk. */
  private resolveLanding(
    repoPath: string,
    parentIssueNumber: number,
    fields: {
      state: EpicLandingState;
      prNumber: number | null;
      prUrl: string | null;
      attempts: number;
    },
  ): void {
    this.deps.store.setEpicLandingPr(repoPath, parentIssueNumber, fields);
    this.emitCompleted(repoPath, parentIssueNumber);
  }

  /**
   * Migration-awareness checkpoint (#645): fetch the landing PR's changed paths, detect migration
   * files, and persist them on the `epic_completed` row so the band can prompt the operator to
   * acknowledge before clearing it. STRICTLY best-effort + fail-safe — the whole body is wrapped:
   * a forge without `prChangedPaths`, a fetch failure, or any throw leaves no paths (hence no
   * chip) and is swallowed. It NEVER affects the landing resolution and NEVER throws past the
   * caller (which owns ensureLandingPr's never-throws contract). Re-emits so the chip appears live.
   */
  private async detectAndPersistMigrations(
    forge: GitForge,
    repoPath: string,
    parentIssueNumber: number,
    prNumber: number,
  ): Promise<void> {
    if (!forge.prChangedPaths) return; // host can't enumerate PR files → detection off
    try {
      const paths = await forge.prChangedPaths(prNumber);
      const migrations = detectMigrationPaths(paths);
      if (migrations.length === 0) return; // nothing to flag → leave the row untouched
      this.deps.store.setEpicMigrationPaths(repoPath, parentIssueNumber, migrations);
      this.emitCompleted(repoPath, parentIssueNumber);
    } catch (err) {
      console.warn(
        `[drain] migration detection skipped for ${repoPath}#${parentIssueNumber} (PR #${prNumber}):`,
        err,
      );
    }
  }

  /**
   * Open (or reuse) the aggregate `epic/<#>-<slug> → <default>` landing PR for a completed
   * epic and record its resolution on the `epic_completed` row — a single idempotent
   * operation (#635, Stage B).
   *
   * DECOUPLED FROM THE IDLE FLIP (NEVER wedges the repo's drain): completion already
   * recorded the row + flipped `running → idle` (see {@link handleEpicSideEffects}); a
   * running epic suppresses the repo's label-mode drain, so we MUST NOT gate that flip on
   * the landing PR — a single forge hiccup would otherwise freeze ALL autonomous drain for
   * the repo. This runs separately and surfaces failure on the band (`landingState:'error'`),
   * never by holding the run open. It MUST NEVER throw: every forge touch is wrapped and
   * mapped to a terminal/retryable state.
   *
   * Idempotent: `prStatus(integrationBranch)` (the integration branch is only ever the
   * landing PR's head, and prStatus reads `--state all`) reuses any prior PR (open/merged),
   * treats a human-closed PR as terminal `none` (we don't re-open what an operator closed),
   * and only opens when there is none. An `EmptyDiffError` (nothing to land) resolves `none`;
   * any other failure resolves `error` and increments `landingAttempts` for capped retry.
   */
  private async ensureLandingPr(
    repoPath: string,
    parentIssueNumber: number,
    parentTitle: string,
  ): Promise<void> {
    const forge = this.deps.resolveForge(repoPath);
    if (!forge) return;

    // Serialize per (repo, parent): bail if a resolution for this epic is already mid-flight.
    // The body is a read-modify-write across awaits and runs outside the `pumping` lock, so an
    // overlapping invocation (tick() ⟷ pumpStep edge) would otherwise double-open the PR and
    // lose a landingAttempts increment. The second caller no-ops; the tick retries it anyway.
    const inFlightKey = `${repoPath}#${parentIssueNumber}`;
    if (this.landingInFlight.has(inFlightKey)) return;
    this.landingInFlight.add(inFlightKey);
    try {
      const row = this.deps.store
        .listEpicCompleted(repoPath)
        .find((r) => r.parentIssueNumber === parentIssueNumber);
      if (!row) return; // nothing recorded (or already dismissed/landed)

      // Terminal / parked short-circuit — never re-touch the forge for a resolved or
      // capped-out row. `open`/`merged`/`none` are terminal; `error` at/over the cap is parked.
      if (
        row.landingState === "open" ||
        row.landingState === "merged" ||
        row.landingState === "none"
      )
        return;
      if (row.landingState === "error" && row.landingAttempts >= MAX_LANDING_ATTEMPTS) return;

      // Cheap pre-gate: a pure-legacy epic accumulated nothing on the integration branch,
      // so there is nothing to land. The authoritative empty-diff check is the openPr
      // EmptyDiffError below; this just avoids a doomed openPr round-trip.
      const integratedDetails = this.deps.store.listEpicIntegratedDetails(
        repoPath,
        parentIssueNumber,
      );
      if (integratedDetails.length === 0) {
        this.resolveLanding(repoPath, parentIssueNumber, {
          state: "none",
          prNumber: null,
          prUrl: null,
          attempts: row.landingAttempts,
        });
        return;
      }

      // Read the pinned name (#645) so the landing PR bases on the SAME branch children
      // merged into — even if the epic's title was edited after the branch was first pinned.
      const integrationBranch = this.deps.store.getOrInitEpicIntegrationBranch(
        repoPath,
        parentIssueNumber,
        epicBranchName(parentIssueNumber, parentTitle),
      );
      const cfg = this.deps.store.getRepoConfig(repoPath);
      const resolution = await this.classifyLanding(
        forge,
        row,
        integrationBranch,
        cfg.preWarmEpicLandingCi,
      );
      this.resolveLanding(repoPath, parentIssueNumber, resolution);
      if (resolution.state === "open") this.landingPrs.markOpened(repoPath, integrationBranch);
      if (resolution.state === "open" && resolution.prNumber != null) {
        // #1838: the open-time rebase (in openNewLandingPr / adoptOpenLanding) hit a genuine
        // conflict — layer the conflict pause + operator push on AFTER resolveLanding has persisted
        // the PR, so a store/notify hiccup can never demote the just-opened PR to error+attempts++.
        if (resolution.rebaseConflict) {
          this.enterLandingConflict(repoPath, parentIssueNumber, resolution.prNumber);
        }
        // Migration-awareness checkpoint (#645): once the landing PR's number is known, detect any
        // migration files it carries so the band can ask the operator to acknowledge them. Strictly
        // best-effort — a detection failure (or a forge without prChangedPaths) leaves no paths,
        // hence no chip, and NEVER affects the landing resolution above.
        await this.detectAndPersistMigrations(
          forge,
          repoPath,
          parentIssueNumber,
          resolution.prNumber,
        );
      }
    } finally {
      this.landingInFlight.delete(inFlightKey);
    }
  }

  /**
   * Resolve what the landing PR's state should become by talking to the forge: reuse an
   * existing open PR (adopting + finalizing a pre-warm draft — #1664), record an already-merged
   * one as `merged`, treat a human-closed non-draft one as terminal `none` (a closed draft is
   * re-opened), open a new one, or classify the failure (EmptyDiffError → `none`; anything
   * else → `error` + attempt++). Pure decision — the caller persists + emits. NEVER throws:
   * every forge touch is wrapped here (the editPr/markReady adoption calls carry their OWN
   * try/catch so a finalize hiccup can't bubble to the outer catch and demote a healthy
   * adoption to a null-ref `error`).
   */
  private async classifyLanding(
    forge: GitForge,
    row: {
      repoPath: string;
      parentIssueNumber: number;
      parentTitle: string;
      childrenJson: string;
      landingAttempts: number;
    },
    integrationBranch: string,
    preWarm: boolean,
  ): Promise<{
    state: EpicLandingState;
    prNumber: number | null;
    prUrl: string | null;
    attempts: number;
    rebaseConflict?: boolean;
  }> {
    const { repoPath, parentIssueNumber, landingAttempts } = row;
    try {
      // Idempotency guard: prStatus reads `--state all`, so it sees any prior PR whose head
      // is the integration branch (which is only ever the landing PR's head).
      const existing = await forge.prStatus(integrationBranch);
      if (existing.state === "open") {
        // Reuse — never open a second PR. Covers the open-succeeded/record-failed gap AND the
        // #1664 pre-warm adoption: finalize the early draft from the FINAL rollup.
        return await this.adoptOpenLanding(forge, row, integrationBranch, existing, preWarm);
      }
      if (existing.state === "merged") {
        // Already merged (epic landed) — record as terminal `merged` so the band reads
        // accurately post-merge rather than "awaiting merge" until the parent-close reconcile.
        return {
          state: "merged",
          prNumber: existing.number ?? null,
          prUrl: existing.url ?? null,
          attempts: landingAttempts,
        };
      }
      if (existing.state === "closed") {
        if (existing.isDraft !== true) {
          // A human deliberately closed a real (non-draft) landing PR (unmerged) — terminal,
          // do NOT re-open it.
          return { state: "none", prNumber: null, prUrl: null, attempts: landingAttempts };
        }
        // A #1664 pre-warm DRAFT was closed mid-drain (prStatus reads `--state all`, so isDraft
        // is populated for closed PRs too; the integration branch is only ever the landing PR's
        // head ⇒ closed+draft unambiguously means "pre-warm draft closed"). Fall through to open
        // a fresh NON-draft landing PR from the final rollup.
      }
      // existing.state === "none" (or a closed pre-warm draft) → no live PR, open one.
      return await this.openNewLandingPr(forge, row, integrationBranch);
    } catch (err) {
      if (err instanceof EmptyDiffError) {
        // No net diff vs default (already landed, or integrations that net to nothing) —
        // terminal `none`, NOT an error. The length>0 pre-gate can't detect a zero net diff.
        return { state: "none", prNumber: null, prUrl: null, attempts: landingAttempts };
      }
      // Transient/unknown failure (network, no push access) → error + count it; retried by
      // the autonomous tick until the cap, then parked. NEVER holds the run.
      console.warn(
        `[drain] ensureLandingPr openPr failed for ${repoPath}#${parentIssueNumber} (attempt ${landingAttempts + 1}/${MAX_LANDING_ATTEMPTS}):`,
        err,
      );
      return { state: "error", prNumber: null, prUrl: null, attempts: landingAttempts + 1 };
    }
  }

  /** The children's aggregated manual steps for the landing body (#3103). `landingPrNumber` is the
   *  landing PR being refreshed: its current body's ticks are kept (a failed read only loses those
   *  landing-only ticks). Never throws. */
  private async landingManualSteps(
    forge: GitForge,
    repoPath: string,
    children: CompletedEpicChild[],
    landingPrNumber: number | null,
  ): Promise<LandingManualStep[]> {
    let priorLandingBody: string | null = null;
    if (landingPrNumber != null) {
      try {
        priorLandingBody = (await forge.prReviewMeta?.(landingPrNumber))?.body ?? null;
      } catch (err) {
        console.warn(
          `[drain] landing pr#${landingPrNumber} body read failed for ${repoPath}:`,
          err,
        );
      }
    }
    return collectLandingManualSteps({
      forge,
      store: this.deps.store,
      repoPath,
      children,
      priorLandingBody,
    });
  }

  /**
   * A.3 sub-step of {@link adoptOpenLanding} (#1664), split out to keep that method under the
   * fallow complexity gate. Refreshes the existing PR's title/body from the final rollup —
   * caller already gated the call on `preWarm || existing.isDraft`. Swallows its own errors
   * (same try/catch + console.warn wording as before the split) and reports success/failure
   * back to the caller so A.4 stays coupled: never un-draft onto a stale body.
   */
  private async refreshLandingBody(
    forge: GitForge,
    row: {
      repoPath: string;
      parentIssueNumber: number;
      parentTitle: string;
      childrenJson: string;
      landingAttempts: number;
    },
    integrationBranch: string,
    existing: PrStatus,
  ): Promise<boolean> {
    const { repoPath, parentIssueNumber, parentTitle } = row;
    try {
      const defaultBranch = await forge.defaultBranch();
      const children = JSON.parse(row.childrenJson) as CompletedEpicChild[];
      const title = buildLandingPrTitle(parentIssueNumber, parentTitle);
      const manualSteps = await this.landingManualSteps(
        forge,
        repoPath,
        children,
        existing.number ?? null,
      );
      const body = buildLandingPrBody({
        parentNumber: parentIssueNumber,
        parentTitle,
        integrationBranch,
        defaultBranch,
        children,
        manualSteps,
      }); // plain builder — NO provisional marker
      if (forge.editPr && existing.number != null) {
        await forge.editPr(existing.number, { title, body });
        this.deps.store.setEpicLandingManualSteps(repoPath, parentIssueNumber, manualSteps);
      }
      // editPr absent or number null ⇒ nothing to do, refresh counts as successful
      return true;
    } catch (err) {
      console.warn(
        `[drain] landing body refresh failed for ${repoPath}#${parentIssueNumber}:`,
        err,
      );
      return false;
    }
  }

  /**
   * A.4 sub-step of {@link adoptOpenLanding} (#1664), split out to keep that method under the
   * fallow complexity gate. Caller already gated the call on `existing.isDraft === true &&
   * bodyRefreshed`. Swallows its own errors (same try/catch + console.warn wording as before the
   * split) and reports success back to the caller.
   */
  private async markLandingReady(
    forge: GitForge,
    repoPath: string,
    parentIssueNumber: number,
    existing: PrStatus,
  ): Promise<boolean> {
    if (!forge.markReady || existing.number == null) return false;
    try {
      await forge.markReady(existing.number);
      return true;
    } catch (err) {
      console.warn(`[drain] markReady failed for ${repoPath}#${parentIssueNumber}:`, err);
      return false;
    }
  }

  /**
   * Extracted from {@link classifyLanding}'s `existing.state === "open"` branch (#1664) to keep
   * complexity under the fallow gate. Reuses the existing open PR: refreshes its body from the
   * final rollup (A.3, delegated to {@link refreshLandingBody}) and marks it ready if it's still
   * a draft (A.4, delegated to {@link markLandingReady}). MUST be called from inside
   * classifyLanding's outer try — it does not add its own catch-all; both sub-steps swallow
   * their own forge-call errors exactly as classifyLanding did before the extraction.
   */
  private async adoptOpenLanding(
    forge: GitForge,
    row: {
      repoPath: string;
      parentIssueNumber: number;
      parentTitle: string;
      childrenJson: string;
      landingAttempts: number;
    },
    integrationBranch: string,
    existing: PrStatus,
    preWarm: boolean,
  ): Promise<{
    state: EpicLandingState;
    prNumber: number | null;
    prUrl: string | null;
    attempts: number;
    rebaseConflict?: boolean;
  }> {
    const { repoPath, parentIssueNumber, landingAttempts } = row;
    // #1838: a pre-warm draft (drain.ts openPr, no rebase) is finalized here, bypassing
    // openNewLandingPr — so rebase the integration branch onto the current default at adoption too.
    // For the record-failed re-adoption (already rebased at its openNewLandingPr) this hits the
    // seam's `current` short-circuit and cheaply returns false. Wrapped so a defaultBranch hiccup
    // degrades to no-rebase (PR still adopted) — honoring adoptOpenLanding's "sub-steps swallow
    // their own forge-call errors" contract rather than demoting a healthy adoption to error.
    let rebaseConflict = false;
    try {
      const defaultBranch = await forge.defaultBranch();
      rebaseConflict = await this.rebaseIntegrationAtLanding(
        forge,
        repoPath,
        integrationBranch,
        defaultBranch,
        parentIssueNumber,
      );
    } catch (err) {
      console.warn(
        `[drain] open-time rebase prep failed for ${repoPath}#${parentIssueNumber}:`,
        err,
      );
    }
    // A.3 — refresh body from the FINAL rollup. Gated on the UNION (preWarm || existing.isDraft)
    //       so the flag-off record-failed-gap (non-draft) stays a no-op, but ANY actual draft
    //       is refreshed even if the operator disabled the flag (or un-drafted) mid-drain.
    const bodyRefreshed =
      preWarm || existing.isDraft === true
        ? await this.refreshLandingBody(forge, row, integrationBranch, existing)
        : true;
    // A.4 — mark ready exactly once, ONLY for an actual draft, and ONLY if the body refresh
    //       succeeded (coupled: never un-draft onto a stale body).
    const readied =
      existing.isDraft === true && bodyRefreshed
        ? await this.markLandingReady(forge, repoPath, parentIssueNumber, existing)
        : false;
    // Do NOT finalize a still-draft PR to terminal `open`: if it is still a draft and we could
    // not ready it this tick, return `error`+attempts+1 (carrying the PR ref) so
    // ensureLandingPrsForRepo retries under the cap and, if persistent, parks it VISIBLY as
    // `error` rather than a healthy-looking `open` that auto-land skips forever.
    if (existing.isDraft === true && !readied) {
      return {
        state: "error",
        prNumber: existing.number ?? null,
        prUrl: existing.url ?? null,
        attempts: landingAttempts + 1,
      };
    }
    return {
      state: "open",
      prNumber: existing.number ?? null,
      prUrl: existing.url ?? null,
      attempts: landingAttempts,
      rebaseConflict,
    };
  }

  /**
   * #1838: Best-effort open-time rebase of an epic's integration branch onto the default branch,
   * reusing the union-aware landing-rebase seam. Called at landing-PR OPEN time (openNewLandingPr)
   * and at pre-warm-draft ADOPTION time (adoptOpenLanding) so a landing PR is never born behind an
   * advanced default. GitHub-only (the seam force-pushes to origin; other forges have no remote to
   * rebase against) and repair-fenced (never --force-with-lease over a live repair session's
   * commits, mirroring doLandingRebase). NEVER throws — the seam returns a result union, so a
   * skipped/short-circuited/faulted attempt yields false. Returns true ONLY on a genuine (non-union)
   * conflict, so the caller keeps the PR open and routes it to enterLandingConflict.
   *
   * Safe to force-push here: both call sites run post-completion (adoption is only reached via
   * classifyLanding, which requires a completed-epic row), so every child PR is already merged.
   */
  private async rebaseIntegrationAtLanding(
    forge: GitForge,
    repoPath: string,
    integrationBranch: string,
    defaultBranch: string,
    parent: number,
  ): Promise<boolean> {
    if (forge.kind !== "github") return false;
    if (this.hasLiveRepairSession(repoPath, integrationBranch)) return false;
    const res = await this.rebaseLandingBranch(repoPath, integrationBranch, defaultBranch);
    if (res.kind === "conflict") {
      console.warn(
        `[drain] open-time rebase for ${repoPath}#${parent} hit a genuine conflict; ` +
          `opening/adopting the landing PR paused`,
      );
      return true;
    }
    return false;
  }

  /**
   * #1838: Transition an epic's landing row into the genuine-conflict pause and notify the operator.
   * Single source of truth for the conflict pause + push, called from BOTH the open-time paths (via
   * ensureLandingPr, after resolveLanding has persisted the PR) and the reactive rebase pass's
   * conflict case. The pause is edge-set (callers reach this only on the transition into conflict),
   * so the push fires once per transition; a cooldownKey backstops any repeat. NEVER lets a notify
   * throw/reject escape — a push hiccup must not demote a successfully-opened landing PR.
   */
  private enterLandingConflict(repoPath: string, parent: number, landingPr: number | null): void {
    this.deps.store.setEpicLandingRebaseState(repoPath, parent, {
      pauseReason: "conflict",
      now: this.now(),
    });
    this.emitCompleted(repoPath, parent);
    try {
      void Promise.resolve(
        this.deps.notify?.({
          kind: "landing_conflict",
          sessionId: "",
          tag: `landing-conflict:${repoPath}#${parent}`,
          name: "epic",
          epicNumber: parent,
          landingPr: landingPr ?? undefined,
          cooldownKey: `landing_conflict:${repoPath}#${parent}`,
        }),
      ).catch((err) =>
        console.warn(`[drain] landing_conflict notify failed for ${repoPath}#${parent}:`, err),
      );
    } catch (err) {
      console.warn(`[drain] landing_conflict notify threw for ${repoPath}#${parent}:`, err);
    }
  }

  /**
   * Extracted from {@link classifyLanding}'s fall-through "no live PR, open one" tail (#1664) to
   * keep complexity under the fallow gate. Covers `existing.state === "none"` and a closed
   * pre-warm draft. MUST be called from inside classifyLanding's outer try — it deliberately has
   * NO try/catch of its own, so an `openPr` throw (including EmptyDiffError) propagates to
   * classifyLanding's catch and is mapped to `none`/`error` exactly as before the extraction.
   */
  private async openNewLandingPr(
    forge: GitForge,
    row: {
      repoPath: string;
      parentIssueNumber: number;
      parentTitle: string;
      childrenJson: string;
      landingAttempts: number;
    },
    integrationBranch: string,
  ): Promise<{
    state: EpicLandingState;
    prNumber: number | null;
    prUrl: string | null;
    attempts: number;
    rebaseConflict?: boolean;
  }> {
    const { parentIssueNumber, parentTitle, landingAttempts } = row;
    const defaultBranch = await forge.defaultBranch();
    // #1838: rebase the integration branch onto the current default BEFORE opening, so the PR is
    // not born behind/conflicting. A genuine conflict is left un-pushed by the seam; open the PR
    // anyway (the operator needs a PR to see) and signal it so the caller pauses + notifies.
    const rebaseConflict = await this.rebaseIntegrationAtLanding(
      forge,
      row.repoPath,
      integrationBranch,
      defaultBranch,
      parentIssueNumber,
    );
    const children = JSON.parse(row.childrenJson) as CompletedEpicChild[];
    const title = buildLandingPrTitle(parentIssueNumber, parentTitle);
    const manualSteps = await this.landingManualSteps(forge, row.repoPath, children, null);
    const body = buildLandingPrBody({
      parentNumber: parentIssueNumber,
      parentTitle,
      integrationBranch,
      defaultBranch,
      children,
      manualSteps,
    });
    const status = await forge.openPr({
      head: integrationBranch,
      base: defaultBranch,
      title,
      body,
    });
    this.deps.store.setEpicLandingManualSteps(row.repoPath, parentIssueNumber, manualSteps);
    return {
      state: "open",
      prNumber: status.number ?? null,
      prUrl: status.url ?? null,
      attempts: landingAttempts,
      rebaseConflict,
    };
  }

  /**
   * DB-gated landing-PR retry for one repo, run UNGATED in {@link tick} (even for an idle
   * epic in a repo with autoDrain off). It touches the forge ONLY when a completed epic
   * still needs its landing PR resolved (`pending`, or `error` below the cap) — so steady
   * state (all rows `open`/`none`/parked-`error`) is zero forge calls. This is the genuinely-
   * autonomous home: it covers both an edge-time openPr failure and a completion recorded
   * across a restart (no UI required).
   */
  private async ensureLandingPrsForRepo(repoPath: string): Promise<void> {
    const pending = this.deps.store
      .listEpicCompleted(repoPath)
      .filter(
        (r) =>
          (r.landingState === "pending" || r.landingState === "error") &&
          r.landingAttempts < MAX_LANDING_ATTEMPTS,
      );
    for (const r of pending) {
      try {
        await this.ensureLandingPr(repoPath, r.parentIssueNumber, r.parentTitle);
      } catch (err) {
        // ensureLandingPr already swallows; this is defense-in-depth.
        console.warn(
          `[drain] ensureLandingPr retry failed for ${repoPath}#${r.parentIssueNumber}:`,
          err,
        );
      }
    }
  }

  /**
   * #1071: Session-less rebase pass for stuck (behind/conflicting) epic landing PRs.
   * Runs each tick between ensureLandingPrsForRepo and autoLandLandingPrsForRepo so that
   * a behind/conflicting PR is driven back to landable before the auto-land pass sees it.
   *
   * Gate: !draftMode && (autoMergeEnabled || autoDrainEnabled || epicRun.status==='running').
   * DELIBERATE DEVIATION from autoLandLandingPrsForRepo's `draftMode ? false : autoMergeEnabled`
   * gate: that gate would leave a drain-on / auto-merge-off repo with no rebase (forcing the
   * operator to rebase manually before the manual land CTA can succeed). Here we include
   * autoDrainEnabled and the running-epic-run case to stay consistent with the tick's pump gate.
   * Not engaged, a paused row still gets the clear-only pass (clearResolvedLandingPause) so a
   * manually resolved conflict doesn't leave the landing card paused forever.
   *
   * GitHub-only (forge.kind === 'github'): mergeStateStatus is GitHub-specific; LocalForge has no
   * remote to push to; Gitea is out of scope.
   *
   * DELIBERATE DEVIATION from autoLandLandingPrsForRepo re migration-bearing rows: unlike auto-land
   * (which skips rows with migrationPaths.length > 0 to require an operator ack/land), the rebase
   * pass processes them too. The pass NEVER merges, so keeping a migration-bearing landing PR
   * mergeable only makes the operator's manual ack/land CTA usable; skipping them would re-strand
   * exactly the PRs that most need a human. See plan §"Migration-bearing epics are still rebased".
   *
   * NEVER calls forge.merge. Landing stays with tryAutoLandEpic (auto-merge on) or the operator's
   * manual land CTA.
   */
  private async rebaseStuckLandingPrsForRepo(repoPath: string): Promise<void> {
    // Gate: automation must be engaged for this repo to rebase.
    const cfg = this.deps.store.getRepoConfig(repoPath);
    const er = this.deps.store.getEpicRun(repoPath);
    const engaged =
      !cfg.draftMode && (cfg.autoMergeEnabled || cfg.autoDrainEnabled || er?.status === "running");

    // GitHub-only: mergeStateStatus is not available on other forge kinds.
    const forge = this.deps.resolveForge(repoPath);
    if (!forge || forge.kind !== "github") return;

    // DB-gate: only open rows with a recorded landing PR number are candidates.
    // Unlike autoLandLandingPrsForRepo, we do NOT skip migration-bearing rows (see doc above).
    // Not engaged: only paused rows, for the clear-only pass (zero forge calls when none are).
    const open = this.deps.store
      .listEpicCompleted(repoPath)
      .filter(
        (r) =>
          r.landingState === "open" &&
          r.landingPrNumber != null &&
          (engaged || r.landingRebasePauseReason !== null),
      );
    if (open.length === 0) return;

    const defaultBranch = engaged ? await forge.defaultBranch() : "";

    for (const row of open) {
      const parent = row.parentIssueNumber;
      const key = `${repoPath}#${parent}`;

      // Serialize per (repo, parent) — shared key namespace with ensureLandingPr /
      // autoLandLandingPrsForRepo; they act on disjoint landingStates of one epic.
      if (this.landingInFlight.has(key)) continue;
      this.landingInFlight.add(key);

      try {
        if (engaged) await this.processStuckLandingRow(repoPath, forge, defaultBranch, row);
        else await this.clearResolvedLandingPause(repoPath, forge, parent);
      } catch (err) {
        // Defense in depth: one stuck epic must not break the whole tick.
        console.warn(`[drain] rebaseStuckLandingPrsForRepo failed for ${key}:`, err);
      } finally {
        this.landingInFlight.delete(key);
      }
    }
  }

  /**
   * #1841 cadence rebase: while an epic RUNS, rebase its integration branch onto the default branch
   * whenever the epic is quiescent (no child running/in review, no session based on the branch), so
   * the landing PR's open-time rebase only ever replays a small delta. Children are never rebased —
   * quiescence means no live branch is built on the head being rewritten.
   *
   * #3101: a busy epic is never quiescent, so the opportunistic rebase alone let a branch drift for
   * a whole run (aetherial epic/55, epic/169). Each due pass therefore also probes whether the branch
   * is behind; the first sighting is stamped durably (`baseBehindSince`) and, once it is
   * {@link BASE_STALE_HOLD_MS} old, the drain holds new spawns (`epic_base_stale`) until in-flight
   * children finish and the rebase can run. A genuine conflict holds too (`epic_base_conflict`) and
   * dispatches up to {@link EPIC_BASE_REWORK_CAP} base-rework agents per conflict episode; with none
   * dispatched it notifies.
   *
   * Engaged-only (running, non-draft-mode), GitHub-only (the seam force-pushes to origin),
   * repair-fenced, holds the repo's `pumping` slot (no spawn mid-rewrite), `landingInFlight`-
   * serialized, and throttled per epic (1h) — except while a stale hold waits for quiescence, which
   * re-checks quiescence every tick (no fetch). Whole body wrapped: tick() calls its passes unguarded.
   */
  private async cadenceRebaseEpicBranchForRepo(repoPath: string): Promise<void> {
    // Hold the repo's pump slot for the whole pass (quiescence check → force-push): an
    // event-driven pump (status/review/git) outside tick() must not spawn a child from the
    // pre-rebase head mid-rewrite. A pump already running ⇒ not quiescent-safe; skip this tick.
    if (this.pumping.has(repoPath)) return;
    this.pumping.add(repoPath);
    try {
      const target = await this.cadenceRebaseTarget(repoPath);
      if (!target) return;
      this.landingInFlight.add(target.key);
      try {
        await this.refreshEpicBase(repoPath, target);
      } finally {
        this.landingInFlight.delete(target.key);
      }
    } catch (err) {
      console.warn(`[drain] cadenceRebaseEpicBranchForRepo failed for ${repoPath}:`, err);
    } finally {
      this.pumping.delete(repoPath);
    }
  }

  /** The gates of {@link cadenceRebaseEpicBranchForRepo}, cheapest first (store reads before any
   *  forge call). Returns the epic to probe/rebase, or null to skip this tick. */
  private async cadenceRebaseTarget(repoPath: string): Promise<EpicBaseTarget | null> {
    const cfg = this.deps.store.getRepoConfig(repoPath);
    const er = this.deps.store.getEpicRun(repoPath);
    if (cfg.draftMode || er?.status !== "running") return null;
    const parent = er.parentIssueNumber;
    const key = `${repoPath}#${parent}`;
    const due = this.now() >= (this.cadenceRebaseNextAt.get(key) ?? 0);
    // #3101 fast path: an armed stale hold that a busy epic made wait re-checks quiescence every
    // tick, so the rebase runs the moment the last child lets go. Never for a recorded conflict, and
    // only until one attempt has run — a failed rebase falls back to the hourly throttle.
    const fastPath =
      this.awaitingQuiescence.has(key) &&
      this.epicBaseStaleArmed(repoPath, parent) &&
      this.deps.store.getEpicBaseFreshness(repoPath, parent)?.conflictSince == null;
    if (!due && !fastPath) return null;
    if (this.landingInFlight.has(key)) return null;
    const forge = this.deps.resolveForge(repoPath);
    if (!forge || forge.kind !== "github") return null;
    // READ-ONLY getter (never INSERT a title-drifted pin from here). Null ⇒ unpinned ⇒ skip.
    // #3101: no "nothing integrated yet" skip — a pinned branch left over from an earlier run can be
    // far behind with no child merged; the probe is a `current` no-op for a fresh one.
    const branch = this.deps.store.getEpicIntegrationBranch(repoPath, parent);
    if (!branch || this.hasLiveRepairSession(repoPath, branch)) return null;
    const epic = await this.buildEpic(repoPath, er);
    if (!epic) return null;
    const quiescent = this.epicBaseQuiescent(repoPath, epic.children, branch);
    // The fast path only acts on quiescence; the hourly probe runs either way (it keeps the stale
    // clock and an operator override's default-branch head current while the epic is busy).
    if (!due && !quiescent) return null;
    return {
      key,
      parent,
      parentTitle: epic.parentTitle,
      branch,
      defaultBranch: await forge.defaultBranch(),
      quiescent,
    };
  }

  /** #3101: {@link epicQuiescentForCadenceRebase}, minus repair sessions — a LIVE one already fences
   *  the pass ({@link hasLiveRepairSession}); a finished one is never archived by autopilot and would
   *  otherwise keep the epic "busy" (and its base holds armed) until the stale sweep. */
  private epicBaseQuiescent(repoPath: string, children: EpicChild[], branch: string): boolean {
    const sessions = this.deps.store.list().filter((s) => !s.landingRepair);
    return epicQuiescentForCadenceRebase(children, sessions, repoPath, branch);
  }

  /** #3101: one due base-freshness pass — probe, stamp/clear the stale clock, rebase when
   *  quiescent, and route a genuine conflict into the conflict hold. */
  private async refreshEpicBase(repoPath: string, t: EpicBaseTarget): Promise<void> {
    const { key, parent, branch, defaultBranch } = t;
    const now = this.now();
    this.cadenceRebaseNextAt.set(key, now + CADENCE_REBASE_INTERVAL_MS);
    this.awaitingQuiescence.delete(key);
    const probe = await this.branchBehindDefault(repoPath, branch, defaultBranch);
    if (probe.kind === "transient") return;
    this.lastDefaultSha.set(key, probe.defaultSha);
    if (probe.kind === "current") return this.clearEpicBaseHolds(repoPath, parent);
    if (this.deps.store.getEpicBaseFreshness(repoPath, parent)?.behindSince == null)
      this.deps.store.setEpicBaseFreshness(repoPath, parent, { behindSince: now });
    if (!t.quiescent) {
      this.awaitingQuiescence.add(key); // arms the fast path once the stale hold is armed
      return;
    }
    const res = await this.rebaseLandingBranch(repoPath, branch, defaultBranch);
    if (res.kind !== "current")
      console.warn(`[drain] cadence rebase of \`${branch}\` for ${key}: ${res.kind}`);
    if (res.kind === "rebased" || res.kind === "current")
      return this.clearEpicBaseHolds(repoPath, parent);
    if (res.kind === "conflict") await this.enterEpicBaseConflict(repoPath, t);
  }

  /** #3101: the integration branch follows the default branch again — drop both base holds, the
   *  operator's override, and the per-episode rework count. */
  private clearEpicBaseHolds(repoPath: string, parent: number): void {
    this.deps.store.setEpicBaseFreshness(repoPath, parent, {
      behindSince: null,
      conflictSince: null,
      reworkCount: 0,
    });
    this.epicBaseOverride.delete(`${repoPath}#${parent}`);
  }

  /** #3101: a genuine cadence-rebase conflict — stamp the conflict hold, then hand it to an auto
   *  base-rework agent (up to {@link EPIC_BASE_REWORK_CAP} per episode); with none dispatched (cap
   *  spent, epic run no longer running, spawn refused), push the operator (cooldown-keyed, so a
   *  retry each interval does not re-notify). Skipped while the operator has overridden the hold. */
  private async enterEpicBaseConflict(repoPath: string, t: EpicBaseTarget): Promise<void> {
    const { key, parent } = t;
    if (this.deps.store.getEpicBaseFreshness(repoPath, parent)?.conflictSince == null)
      this.deps.store.setEpicBaseFreshness(repoPath, parent, { conflictSince: this.now() });
    if (this.epicBaseOverridden(key)) return;
    if (await this.dispatchEpicBaseRework(repoPath, t, false)) {
      // Re-probe as soon as the rework session lets go of the branch (the repair fence skips us
      // while it lives).
      this.cadenceRebaseNextAt.set(key, 0);
      return;
    }
    try {
      void Promise.resolve(
        this.deps.notify?.({
          kind: "epic_base_conflict",
          sessionId: "",
          tag: `epic-base-conflict:${key}`,
          name: "epic",
          epicNumber: parent,
          cooldownKey: `epic_base_conflict:${key}`,
        }),
      ).catch((err) => console.warn(`[drain] epic_base_conflict notify failed for ${key}:`, err));
    } catch (err) {
      console.warn(`[drain] epic_base_conflict notify threw for ${key}:`, err);
    }
  }

  /** #3101: the task prompt for a base-rework session — like {@link conflictReworkPrompt}, but for a
   *  RUNNING epic's integration branch, which has no landing PR yet. */
  private epicBaseReworkPrompt(o: {
    parent: number;
    parentTitle: string;
    branch: string;
    defaultBranch: string;
  }): string {
    const { branch, defaultBranch } = o;
    return (
      `Bring the integration branch of epic #${o.parent} ("${o.parentTitle}") up to date with ` +
      `\`${defaultBranch}\`. Rebasing \`${branch}\` onto \`${defaultBranch}\` hits a genuine ` +
      `conflict, so no new child of the epic starts until it is resolved. ` +
      `You are working in a scratch branch cut from \`${branch}\` (it has no commits of its own).\n` +
      `1. Run \`git fetch origin\` and record the integration branch head: ` +
      `\`git rev-parse origin/${branch}\` — call it <lease-sha>. Then \`git reset --hard <lease-sha>\`.\n` +
      `2. Rebase onto the default branch: \`git rebase origin/${defaultBranch}\`. Resolve every ` +
      `conflict so BOTH the epic's intent and \`${defaultBranch}\`'s changes survive — never just ` +
      `take one side.\n` +
      `3. Adapt the epic's work to \`${defaultBranch}\`'s advancements even where git reports no ` +
      `textual conflict (renamed APIs, moved files, changed types or behaviour).\n` +
      `4. Run the repo's own lint/type-check/tests and fix what the rebase broke.\n` +
      `5. Publish with exactly: \`git push --force-with-lease=${branch}:<lease-sha> origin HEAD:${branch}\`. ` +
      `If the lease is rejected, someone else pushed — start again from step 1; never drop the lease.\n` +
      `Do NOT open a pull request — the push is the whole deliverable.`
    );
  }

  /** #3101: dispatch ONE base-rework `landingRepair` session for a conflict-held running epic. Auto
   *  requires the epic run itself to be running (like the pump — NOT autoDrainEnabled, so an epic run
   *  on a drain-off repo is not frozen until the operator acts) + {@link EPIC_BASE_REWORK_CAP} per
   *  conflict episode; `manual` (the epic panel's "Resolve conflict") bypasses both and the spawn
   *  back-off. Always refused while a live repair session holds the branch. True iff spawned. */
  private async dispatchEpicBaseRework(
    repoPath: string,
    t: Pick<EpicBaseTarget, "parent" | "parentTitle" | "branch" | "defaultBranch">,
    manual: boolean,
  ): Promise<boolean> {
    const fresh = this.deps.store.getEpicBaseFreshness(repoPath, t.parent);
    if (!fresh) return false;
    if (!manual) {
      const er = this.deps.store.getEpicRun(repoPath);
      if (er?.status !== "running" || er.parentIssueNumber !== t.parent) return false;
      if (fresh.reworkCount >= EPIC_BASE_REWORK_CAP) return false;
    }
    if (this.hasLiveRepairSession(repoPath, t.branch)) return false;
    const key = `${repoPath}#${t.parent}`;
    const spawned = await this.spawnLandingRepairSession({
      repoPath,
      branch: t.branch,
      head: this.lastDefaultSha.get(key) ?? "",
      prompt: this.epicBaseReworkPrompt(t),
      capacityKey: `drain:epic-base-rework:${repoPath}:${t.parent}`,
      cooldownKey: `epic-base:${key}`,
      what: "epic base-rework",
      ignoreCooldown: manual,
    });
    if (!spawned) return false;
    this.deps.store.setEpicBaseFreshness(repoPath, t.parent, {
      reworkCount: fresh.reworkCount + 1,
    });
    console.warn(`[drain] dispatched ${manual ? "manual" : "auto"} epic base-rework for ${key}`);
    return true;
  }

  /** #3101: is a stale hold armed — the branch first seen behind at least BASE_STALE_HOLD_MS ago? */
  private epicBaseStaleArmed(repoPath: string, parent: number): boolean {
    const since = this.deps.store.getEpicBaseFreshness(repoPath, parent)?.behindSince;
    return since != null && this.now() - since >= BASE_STALE_HOLD_MS;
  }

  /** #3101: the operator chose "continue anyway" and the default branch has not moved since. */
  private epicBaseOverridden(key: string): boolean {
    return (
      this.epicBaseOverride.has(key) &&
      this.epicBaseOverride.get(key) === this.lastDefaultSha.get(key)
    );
  }

  /** #3101: the base-freshness facts {@link computeNext} reads for the RUNNING epic — conflict,
   *  stale, and (for an epic not yet begun) other epics whose landing is still open. */
  private epicBaseHoldState(
    repoPath: string,
    epic: Epic | null,
    branch: string | null,
  ): Pick<DrainRepoState, "epicBaseConflict" | "epicBaseStale" | "epicPredecessorUnlanded"> {
    const er = this.deps.store.getEpicRun(repoPath);
    if (!epic || !branch || er?.status !== "running") return {};
    const parent = er.parentIssueNumber;
    const key = `${repoPath}#${parent}`;
    const fresh = this.deps.store.getEpicBaseFreshness(repoPath, parent);
    const overridden = this.epicBaseOverridden(key);
    const integrated = this.deps.store.listEpicIntegratedDetails(repoPath, parent).length;
    const predecessors =
      !this.predecessorOverride.has(key) && epicNotYetStarted(epic.children, integrated)
        ? unlandedPredecessorEpics(this.deps.store.listEpicCompleted(repoPath), parent)
        : [];
    return {
      epicBaseConflict: !overridden && fresh?.conflictSince != null ? branch : null,
      epicBaseStale: !overridden && this.epicBaseStaleArmed(repoPath, parent) ? branch : null,
      epicPredecessorUnlanded: predecessors.length ? predecessors : null,
    };
  }

  /**
   * #3101: operator "continue anyway" for the running epic's base hold. `base` (stale/conflict)
   * lifts both base holds until the default branch moves again (keyed to its freshly-fetched head);
   * `predecessor` lifts the unlanded-predecessor hold for this epic. In-memory: a restart
   * re-evaluates. Never throws.
   */
  async overrideEpicBaseHold(
    repoPath: string,
    parent: number,
    kind: "base" | "predecessor",
  ): Promise<{ ok: true } | { ok: false; error: "no-epic" | "transient" }> {
    try {
      const er = this.deps.store.getEpicRun(repoPath);
      if (er?.status !== "running" || er.parentIssueNumber !== parent)
        return { ok: false, error: "no-epic" };
      const key = `${repoPath}#${parent}`;
      if (kind === "predecessor") {
        this.predecessorOverride.add(key);
      } else {
        const branch = this.deps.store.getEpicIntegrationBranch(repoPath, parent);
        const forge = this.deps.resolveForge(repoPath);
        if (!branch || !forge) return { ok: false, error: "no-epic" };
        const probe = await this.branchBehindDefault(repoPath, branch, await forge.defaultBranch());
        if (probe.kind === "transient") return { ok: false, error: "transient" };
        this.lastDefaultSha.set(key, probe.defaultSha);
        this.epicBaseOverride.set(key, probe.defaultSha);
      }
      void this.pump(repoPath);
      return { ok: true };
    } catch (err) {
      console.warn(`[drain] overrideEpicBaseHold failed for ${repoPath}#${parent}:`, err);
      return { ok: false, error: "transient" };
    }
  }

  /**
   * #3101: operator "Resolve conflict" for a conflict-held running epic — dispatches a base-rework
   * session, bypassing autoDrainEnabled, the per-episode cap and the spawn back-off. Serialized with
   * the cadence pass via landingInFlight. Never throws.
   */
  async resolveEpicBaseConflict(
    repoPath: string,
    parent: number,
  ): Promise<
    { ok: true } | { ok: false; error: "no-epic" | "not-conflicting" | "busy" | "spawn-failed" }
  > {
    const key = `${repoPath}#${parent}`;
    if (this.landingInFlight.has(key)) return { ok: false, error: "busy" };
    this.landingInFlight.add(key);
    try {
      const er = this.deps.store.getEpicRun(repoPath);
      const branch = this.deps.store.getEpicIntegrationBranch(repoPath, parent);
      const forge = this.deps.resolveForge(repoPath);
      if (er?.status !== "running" || er.parentIssueNumber !== parent || !branch || !forge)
        return { ok: false, error: "no-epic" };
      if (this.deps.store.getEpicBaseFreshness(repoPath, parent)?.conflictSince == null)
        return { ok: false, error: "not-conflicting" };
      if (this.hasLiveRepairSession(repoPath, branch)) return { ok: false, error: "busy" };
      const epic = await this.buildEpic(repoPath, er);
      const ok = await this.dispatchEpicBaseRework(
        repoPath,
        {
          parent,
          parentTitle: epic?.parentTitle ?? "",
          branch,
          defaultBranch: await forge.defaultBranch(),
        },
        true,
      );
      if (!ok) return { ok: false, error: "spawn-failed" };
      this.cadenceRebaseNextAt.set(key, 0);
      return { ok: true };
    } catch (err) {
      console.warn(`[drain] resolveEpicBaseConflict failed for ${key}:`, err);
      return { ok: false, error: "spawn-failed" };
    } finally {
      this.landingInFlight.delete(key);
    }
  }

  /**
   * #1664 pre-warm pass: open the epic's aggregate landing PR EARLY as a draft — while the epic is
   * still draining — so its CI is already green (or diagnosable) by the time the epic completes.
   * Opt-in per repo (`preWarmEpicLandingCi`, default off). GitHub-only + engaged-only (running,
   * non-draft-mode), matching rebaseStuckLandingPrsForRepo's gate shape.
   *
   * LOAD-BEARING invariant: this pass writes NO DB row (no `epic_completed` / `landingState`). The
   * rebase pass (rebaseStuckLandingPrsForRepo) force-pushes only rows in `listEpicCompleted` with
   * `landingState:"open"`; a draft with no row is therefore never force-rewritten under still-open
   * child PRs during the drain. The completion/adoption path (Task 3) is what records the row.
   *
   * The ENTIRE body is wrapped in one try/catch: tick() calls the landing passes UNGUARDED (each
   * guards itself), and the steps below touch the forge (prStatus / buildEpic issue reads /
   * defaultBranch / openPr) — an unguarded throw would break the whole tick for all later repos.
   */
  private async ensureDraftLandingPrForRepo(repoPath: string): Promise<void> {
    try {
      // 1. Opt-in gate (no forge).
      const cfg = this.deps.store.getRepoConfig(repoPath);
      if (!cfg.preWarmEpicLandingCi) return;

      // 2. Engaged predicate: a running epic, not draft-mode (no forge).
      const er = this.deps.store.getEpicRun(repoPath);
      if (cfg.draftMode || er?.status !== "running") return;

      // 3. GitHub-only (matching rebaseStuckLandingPrsForRepo).
      const forge = this.deps.resolveForge(repoPath);
      if (!forge || forge.kind !== "github") return;

      // 4. ≥1 integration-merged child — nothing on the branch to pre-warm otherwise (same
      //    source ensureLandingPr's pre-gate uses).
      const parent = er.parentIssueNumber;
      const details = this.deps.store.listEpicIntegratedDetails(repoPath, parent);
      if (details.length === 0) return;

      // 5. Read the pinned integration branch (READ-ONLY getter — never INSERT a title-drifted
      //    pin from this path; see the comment at tryAutoLandEpic). Null ⇒ unpinned ⇒ skip.
      const branch = this.deps.store.getEpicIntegrationBranch(repoPath, parent);
      if (!branch) return;

      // 6. Serialize per (repo, parent) — shared key namespace with ensureLandingPr et al.
      const key = `${repoPath}#${parent}`;
      if (this.landingInFlight.has(key)) return;
      this.landingInFlight.add(key);
      try {
        // 7. Idempotency: prStatus reads `--state all`, so a prior open/merged/CLOSED draft on
        //    this head all early-return here. A closed draft is NOT re-opened mid-run (respect
        //    the operator's close; re-open-at-completion is Task 3, not here).
        const existing = await this.landingPrs.read(repoPath, forge, branch);
        if (existing.state !== "none") return;

        // 8. buildEpic returns null for a repo with no epic structure — guard before use.
        const epic = await this.buildEpic(repoPath, er);
        if (!epic) return;

        // 9. Build the PR fields with the shared epic-landing builders.
        const children = buildRollup(epic.children, details);
        const defaultBranch = await forge.defaultBranch();
        const title = buildLandingPrTitle(parent, epic.parentTitle);
        const baseBody = buildLandingPrBody({
          parentNumber: parent,
          parentTitle: epic.parentTitle,
          integrationBranch: branch,
          defaultBranch,
          children,
          manualSteps: await this.landingManualSteps(forge, repoPath, children, null),
        });

        // 10. Prepend the provisional marker (this pass only — the shared builder is unchanged).
        const body = PREWARM_DRAFT_NOTICE + baseBody;

        // 11. Open the draft. EmptyDiffError ⇒ nothing to pre-warm yet (silent). NO DB row.
        try {
          await forge.openPr({ head: branch, base: defaultBranch, title, body, draft: true });
        } catch (err) {
          if (err instanceof EmptyDiffError) return;
          throw err;
        }
      } finally {
        this.landingInFlight.delete(key);
      }
    } catch (err) {
      console.warn(`[drain] ensureDraftLandingPrForRepo failed for ${repoPath}:`, err);
    }
  }

  /**
   * Process one stuck landing PR row: handle driver-pause fast-path, probe PR state,
   * clear resolved pauses, and attempt rebase when appropriate.
   * Called from rebaseStuckLandingPrsForRepo (already serialized by landingInFlight).
   */
  private async processStuckLandingRow(
    repoPath: string,
    forge: GitForge,
    defaultBranch: string,
    row: {
      parentIssueNumber: number;
      landingRebasePauseReason: "cap" | "conflict" | "driver" | null;
    },
  ): Promise<void> {
    const parent = row.parentIssueNumber;

    // a. Driver-pause fast-path: if paused because the driver was absent/broken,
    //    cheaply re-probe git config before making any forge call.
    if (row.landingRebasePauseReason === "driver") {
      if (await this.isDriverRegistered(repoPath)) {
        // Driver now registered → clear the pause and fall through to probe prStatus.
        this.deps.store.setEpicLandingRebaseState(repoPath, parent, {
          count: 0,
          driverMisses: 0,
          pauseReason: null,
        });
        this.emitCompleted(repoPath, parent);
        // Fall through — pauseReason is now null so we do NOT return below.
      } else {
        // Still absent → stay paused, no prStatus call.
        return;
      }
    }

    // b. Read the pinned integration branch (read-only; null = unpinned → skip).
    const branch = this.deps.store.getEpicIntegrationBranch(repoPath, parent);
    if (branch === null) return;

    // c. Check current PR state (#2873: shared with the other landing passes of this tick).
    const pr = await this.landingPrs.read(repoPath, forge, branch);
    if (this.reconcileNotOpenLanding(repoPath, parent, branch, pr)) return;

    // d. Compute stuck flags.
    const behind = pr.mergeStateStatus === "behind";
    const conflicting = pr.mergeable === false;
    const stuck = behind || conflicting;

    // e. Reason-aware clear: if PR is no longer stuck, clear all rebase state and stop.
    if (!stuck) {
      this.clearLandingRebaseStateIfNeeded(repoPath, parent);
      return;
    }

    // Re-read fresh counter values (the open[] snapshot is from the start of this tick).
    const freshRow = this.deps.store
      .listEpicCompleted(repoPath)
      .find((r) => r.parentIssueNumber === parent);
    if (!freshRow) return;

    if (freshRow.landingRebasePauseReason === "conflict" && !conflicting) {
      // Operator resolved the conflict; PR may still be behind. Clear conflict pause,
      // then attempt the rebase immediately with the corrected (cleared) state.
      this.deps.store.setEpicLandingRebaseState(repoPath, parent, {
        count: 0,
        pauseReason: null,
      });
      this.emitCompleted(repoPath, parent);
      await this.doLandingRebase(
        repoPath,
        parent,
        { ...freshRow, landingRebaseCount: 0, landingRebasePauseReason: null },
        branch,
        defaultBranch,
      );
      return;
    }

    // f. Still conflict-paused (and still conflicting) → #1841: auto-dispatch ONE capped
    //    conflict-rework session. Its force-with-lease push un-conflicts the PR; the reason-aware
    //    clear above then lifts the pause on a later tick.
    if (freshRow.landingRebasePauseReason === "conflict") {
      await this.handleConflictPausedLanding(repoPath, branch, defaultBranch, pr, freshRow);
      return;
    }

    // g. Otherwise paused (cap/driver) → skip.
    if (freshRow.landingRebasePauseReason !== null) return;

    // h. Attempt rebase.
    await this.doLandingRebase(repoPath, parent, freshRow, branch, defaultBranch);
  }

  /** Clear-only counterpart of processStuckLandingRow for a repo without automation engaged: a
   *  paused landing whose PR is no longer conflicting (e.g. the operator's "Resolve conflicts"
   *  agent pushed) drops its pause. Never rebases, dispatches, merges or notifies. */
  private async clearResolvedLandingPause(
    repoPath: string,
    forge: GitForge,
    parent: number,
  ): Promise<void> {
    const branch = this.deps.store.getEpicIntegrationBranch(repoPath, parent);
    if (branch === null) return;
    const pr = await this.landingPrs.read(repoPath, forge, branch);
    if (this.reconcileNotOpenLanding(repoPath, parent, branch, pr)) return;
    // Only a definite `true`: a just-opened or just-pushed PR reads null while GitHub computes.
    if (pr.mergeable !== true) return;
    if (pr.mergeStateStatus !== "behind") {
      this.clearLandingRebaseStateIfNeeded(repoPath, parent);
      return;
    }
    // Behind but mergeable: the conflict is resolved; the remaining rebase is the operator's.
    const fresh = this.deps.store
      .listEpicCompleted(repoPath)
      .find((r) => r.parentIssueNumber === parent);
    if (fresh?.landingRebasePauseReason !== "conflict") return;
    this.deps.store.setEpicLandingRebaseState(repoPath, parent, { count: 0, pauseReason: null });
    this.emitCompleted(repoPath, parent);
  }

  /** #1841: a landing still conflict-paused AND still conflicting — auto-dispatch the capped
   *  conflict-rework session; when none is dispatched, fall back to the stale re-escalation. */
  private async handleConflictPausedLanding(
    repoPath: string,
    branch: string,
    defaultBranch: string,
    pr: PrStatus,
    row: Parameters<DrainService["dispatchConflictRework"]>[4] &
      Parameters<DrainService["maybeReescalateLandingConflict"]>[2],
  ): Promise<void> {
    const dispatched = await this.dispatchConflictRework(
      repoPath,
      branch,
      defaultBranch,
      pr.headSha ?? "",
      row,
      false,
    );
    if (!dispatched) this.maybeReescalateLandingConflict(repoPath, branch, row);
  }

  /** #1841: time-based re-escalation of a long-lived conflict pause (the stranded escalation skips
   *  conflict pauses — it needs landingReady). Once the pause has stood past EPIC_LANDING_STRANDED_MS
   *  with no live repair/rework session on the branch, re-send the landing_conflict push, at most
   *  once per EPIC_LANDING_STRANDED_MS (persisted, so restarts don't re-push). A legacy row paused
   *  before the since-stamp existed is stamped now (escalates one window after deploy). Never
   *  throws — a push hiccup must not break the rebase pass. */
  private maybeReescalateLandingConflict(
    repoPath: string,
    branch: string,
    row: {
      parentIssueNumber: number;
      landingPrNumber: number | null;
      landingConflictSince: number | null;
      landingConflictEscalatedAt: number | null;
    },
  ): void {
    const parent = row.parentIssueNumber;
    const now = this.now();
    if (row.landingConflictSince === null) {
      this.deps.store.setEpicLandingRebaseState(repoPath, parent, { pauseReason: "conflict", now });
      return;
    }
    if (this.hasLiveRepairSession(repoPath, branch)) return;
    const age = now - row.landingConflictSince;
    if (age <= EPIC_LANDING_STRANDED_MS) return;
    const last = row.landingConflictEscalatedAt;
    if (last !== null && now - last <= EPIC_LANDING_STRANDED_MS) return;
    this.deps.store.setEpicLandingConflictEscalatedAt(repoPath, parent, now);
    try {
      void Promise.resolve(
        this.deps.notify?.({
          kind: "landing_conflict",
          sessionId: "",
          tag: `landing-conflict:${repoPath}#${parent}`,
          name: "epic",
          epicNumber: parent,
          landingPr: row.landingPrNumber ?? undefined,
          staleHours: Math.floor(age / 3_600_000),
          cooldownKey: `landing_conflict_stale:${repoPath}#${parent}`,
        }),
      ).catch((err) =>
        console.warn(
          `[drain] stale landing_conflict notify failed for ${repoPath}#${parent}:`,
          err,
        ),
      );
    } catch (err) {
      console.warn(`[drain] stale landing_conflict notify threw for ${repoPath}#${parent}:`, err);
    }
  }

  /**
   * If the landing PR is no longer stuck, clear all rebase counters/state.
   * Only writes when there is something to clear (avoid spurious DB writes on steady state).
   */
  private clearLandingRebaseStateIfNeeded(repoPath: string, parent: number): void {
    const r2 = this.deps.store
      .listEpicCompleted(repoPath)
      .find((r) => r.parentIssueNumber === parent);
    if (
      r2 &&
      (r2.landingRebaseCount !== 0 ||
        r2.landingRebaseDriverMisses !== 0 ||
        r2.landingRebasePauseReason !== null)
    ) {
      this.deps.store.setEpicLandingRebaseState(repoPath, parent, {
        count: 0,
        driverMisses: 0,
        pauseReason: null,
      });
      this.emitCompleted(repoPath, parent);
    }
  }

  /**
   * Inner rebase attempt for one epic's landing PR. Checks the cap, calls rebaseLandingBranch,
   * and maps the result union to the appropriate state update + emitCompleted.
   * Called from rebaseStuckLandingPrsForRepo (already serialized by landingInFlight).
   */
  private async doLandingRebase(
    repoPath: string,
    parent: number,
    row: {
      landingRebaseCount: number;
      landingRebaseDriverMisses: number;
      landingRebasePauseReason: "cap" | "conflict" | "driver" | null;
      landingPrNumber: number | null;
    },
    branch: string,
    defaultBranch: string,
  ): Promise<void> {
    // A live repair session owns this branch — never --force-with-lease over its commits. Before the
    // cap check so a live session doesn't get a spurious pauseReason:"cap" write.
    if (this.hasLiveRepairSession(repoPath, branch)) return;
    // Cap check: if we've already used the full budget, pause.
    if (row.landingRebaseCount >= this.deps.rebaseCap) {
      this.deps.store.setEpicLandingRebaseState(repoPath, parent, { pauseReason: "cap" });
      this.emitCompleted(repoPath, parent);
      return;
    }

    const res = await this.rebaseLandingBranch(repoPath, branch, defaultBranch);
    switch (res.kind) {
      case "rebased":
        // Genuine rebase: burn one cap attempt, reset driver-miss counter.
        this.deps.store.setEpicLandingRebaseState(repoPath, parent, {
          count: row.landingRebaseCount + 1,
          driverMisses: 0,
        });
        this.emitCompleted(repoPath, parent);
        break;

      case "current":
        // Branch already contains origin/<default> (GitHub mergeability lag, or a redundant
        // attempt after a concurrent push) — no real commits to replay; reset all counters
        // to avoid a false cap-exhaustion on the next tick.
        this.deps.store.setEpicLandingRebaseState(repoPath, parent, {
          count: 0,
          driverMisses: 0,
          pauseReason: null,
        });
        this.emitCompleted(repoPath, parent);
        break;

      case "conflict":
        // Genuine conflict (non-union path, or union path + driver self-test passed). #1838: route
        // through the shared helper so the conflict pause + operator push are set as one transition.
        this.enterLandingConflict(repoPath, parent, row.landingPrNumber);
        break;

      case "driver-absent":
      case "driver-broken": {
        // Environment fault — NOT a content problem. Increment the miss counter without
        // burning the cap (per plan: "no count burn"). Escalate after DRIVER_MISS_CAP
        // consecutive misses; before that, log and retry next cycle.
        const m = row.landingRebaseDriverMisses + 1;
        if (m >= DRIVER_MISS_CAP) {
          this.deps.store.setEpicLandingRebaseState(repoPath, parent, {
            driverMisses: m,
            pauseReason: "driver",
          });
          this.emitCompleted(repoPath, parent);
        } else {
          this.deps.store.setEpicLandingRebaseState(repoPath, parent, { driverMisses: m });
          console.warn(
            `[drain] driver fault (${res.kind}) for ${repoPath}#${parent}, miss ${m}/${DRIVER_MISS_CAP}`,
          );
        }
        break;
      }

      case "transient":
        // Transient error (stale lease, fetch failure, etc.) — log only, no state change.
        // Will be retried on the next tick.
        console.warn(`[drain] transient rebase error for ${repoPath}#${parent}, will retry`);
        break;
    }
  }

  /**
   * C: auto-rerun the failed CI on a red epic landing PR (flake absorption). Runs each tick between
   * rebaseStuckLandingPrsForRepo (owns behind/conflict) and autoLandLandingPrsForRepo (lands green).
   * GitHub-only (rerun API is GitHub-specific), engaged-gated, capped per head, fail-closed, and
   * `landingInFlight`-serialized (shared key namespace with the other landing passes).
   * NEVER merges — a rerun that greens is landed by tryAutoLandEpic / the manual CTA; a red one that
   * exhausts its budget is surfaced by `landingCiFailing` (index.ts).
   */
  private async rerunRedLandingCiForRepo(repoPath: string): Promise<void> {
    const cfg = this.deps.store.getRepoConfig(repoPath);
    const er = this.deps.store.getEpicRun(repoPath);
    const engaged =
      !cfg.draftMode && (cfg.autoMergeEnabled || cfg.autoDrainEnabled || er?.status === "running");
    if (!engaged) return;
    const forge = this.deps.resolveForge(repoPath);
    if (!forge || forge.kind !== "github") return;
    // #2805: a REST write backoff → don't spend reads on a rerun that would 403. The budget-spent
    // repair dispatch below waits out the window too.
    if (this.deps.restWritesBlocked?.()) return;
    // Capability gate (both are optional on GitForge — GitHub-only). Capture locals so TS keeps the
    // non-undefined narrowing across the awaits below — bound, since GithubForge's methods use
    // `this` (#3278).
    if (!forge.latestFailedRunForPr || !forge.rerunWorkflowRun) return;
    const latestFailedRunForPr = forge.latestFailedRunForPr.bind(forge);
    const rerunWorkflowRun = forge.rerunWorkflowRun.bind(forge);

    const open = this.deps.store
      .listEpicCompleted(repoPath)
      .filter((r) => r.landingState === "open" && r.landingPrNumber != null);
    if (open.length === 0) return;

    for (const row of open) {
      const parent = row.parentIssueNumber;
      const key = `${repoPath}#${parent}`;
      if (this.landingInFlight.has(key)) continue;
      this.landingInFlight.add(key);
      try {
        await this.processRedLandingRerun(
          repoPath,
          forge,
          parent,
          row.landingPrNumber!,
          latestFailedRunForPr,
          rerunWorkflowRun,
          row,
        );
      } catch (err) {
        console.warn(`[drain] rerunRedLandingCiForRepo failed for ${key}:`, err);
      } finally {
        this.landingInFlight.delete(key);
      }
    }
  }

  /** Process one open landing row: rerun its failed CI iff terminally red, mergeable, not behind,
   *  not draft, and under the per-head budget. Serialized by the caller via landingInFlight. */
  private async processRedLandingRerun(
    repoPath: string,
    forge: GitForge,
    parent: number,
    prNumber: number,
    latestFailedRunForPr: (prNumber: number) => Promise<number | null>,
    rerunWorkflowRun: (runId: number, o: { failedOnly: boolean }) => Promise<void>,
    row: LandingRerunRow,
  ): Promise<void> {
    const branch = this.deps.store.getEpicIntegrationBranch(repoPath, parent);
    if (branch === null) return;
    // A live repair session owns this branch: don't rerun CI on the commits it is pushing, and don't
    // dispatch a second repair session. (Also fences rebase/auto-land — see those passes.)
    if (this.hasLiveRepairSession(repoPath, branch)) return;
    const pr = await this.landingPrs.read(repoPath, forge, branch);
    if (this.reconcileNotOpenLanding(repoPath, parent, branch, pr) || pr.isDraft) return;
    // Only a TERMINAL failure on an otherwise-mergeable, not-behind PR. behind/conflicting → the rebase
    // pass; pending/none/success → nothing to rerun.
    if (pr.checks !== "failure" || pr.mergeStateStatus === "behind" || pr.mergeable === false)
      return;

    const head = pr.headSha ?? "";
    // #2872: the budget is persisted on the row. A new head resets it (new commits = a fresh failure
    // to absorb); the same head accumulates across ticks AND restarts.
    const sameHead = row.landingRerunHead === head;
    const used = sameHead ? row.landingRerunCount : 0;
    if (used >= LANDING_RERUN_CAP || (sameHead && row.landingRerunUnavailable)) {
      // Rerun budget spent (or nothing rerunnable on this head) + CI still terminally red: escalate
      // to ONE capped agent repair session.
      await this.maybeDispatchLandingRepair(repoPath, parent, prNumber, pr, branch, row);
      return;
    }

    const runId = await latestFailedRunForPr(prNumber);
    if (runId == null) {
      // #2872: no failed Actions run resolvable (e.g. a third-party app's check) — nothing for C to
      // absorb. Record it for this head (the landing card shows the rerun stage as skipped) and
      // escalate straight to the repair instead of stopping silently.
      this.deps.store.setEpicLandingRerun(repoPath, parent, {
        head,
        count: used,
        unavailable: true,
      });
      await this.maybeDispatchLandingRepair(repoPath, parent, prNumber, pr, branch, row);
      return;
    }
    // #2657: a failed re-run spends the budget too, or it would retry every tick forever.
    this.deps.store.setEpicLandingRerun(repoPath, parent, {
      head,
      count: used + 1,
      unavailable: false,
    });
    // The re-run sets the checks pending without moving the PR fingerprint: read afresh next tick.
    await rerunWorkflowRun(runId, { failedOnly: true }).finally(() =>
      this.landingPrs.invalidate(repoPath, branch),
    );
    console.warn(
      `[drain] rerunning failed landing CI for ${repoPath}#${parent} (run ${runId}, ${used + 1}/${LANDING_RERUN_CAP})`,
    );
  }

  /** True while a genuinely-live repair session (Task 4's isLiveRepairSession) holds this epic's
   *  integration branch. Fences the branch-mutating landing passes and de-dupes a 2nd repair spawn. */
  private hasLiveRepairSession(repoPath: string, integrationBranch: string): boolean {
    return anyLiveRepairSession(this.deps.store.list(), repoPath, integrationBranch, this.now());
  }

  /** C's rerun budget is spent and CI is genuinely red: dispatch ONE capped agent repair session that
   *  pushes directly to the epic integration branch. Cap-exhausted / auto-drain-off / a recent spawn
   *  refusal all fall back to landingCiFailing (the operator backstop). NOT via doSpawn — that stamps
   *  ACTIVE_LABEL on the closed epic issue; use service.create directly (mirrors research spawns). */
  private async maybeDispatchLandingRepair(
    repoPath: string,
    parent: number,
    prNumber: number,
    pr: PrStatus,
    branch: string,
    row: { landingRepairCount: number; parentTitle: string; landingPrUrl: string | null },
  ): Promise<void> {
    const cfg = this.deps.store.getRepoConfig(repoPath);
    if (!cfg.autoDrainEnabled) return; // spawning respects the drain toggle → else the landingCiFailing backstop
    if (row.landingRepairCount >= LANDING_REPAIR_CAP) return; // one lifetime attempt spent → backstop
    if (this.hasLiveRepairSession(repoPath, branch)) return; // de-dupe (belt-and-suspenders w/ the fence)
    const head = pr.headSha ?? "";
    const session = await this.spawnLandingRepairSession({
      repoPath,
      branch,
      head,
      prompt: this.ciRepairPrompt({
        parent,
        parentTitle: row.parentTitle,
        prNumber,
        prUrl: row.landingPrUrl,
        branch,
        pr,
      }),
      capacityKey: `drain:repair:${repoPath}:${parent}`,
      cooldownKey: `${repoPath}#${parent}`,
      what: "landing-repair",
    });
    if (!session) return;
    // Increment ONLY on a successful spawn; record the head so the attempt is observable (head-advance)
    // and the session id so the landing card can link to it (#2872).
    this.deps.store.setEpicLandingRepairCount(
      repoPath,
      parent,
      row.landingRepairCount + 1,
      head,
      session.id,
    );
    console.warn(
      `[drain] dispatched landing-repair session for ${repoPath}#${parent} (landing PR #${prNumber}, head ${head})`,
    );
  }

  /** The task prompt for a CI-repair session — auto ({@link maybeDispatchLandingRepair}) and manual
   *  ({@link repairLandingCi}). #2872: names the red checks (name + URL, when the forge reports per-check
   *  detail) and allows a fix to the landing PR's metadata (a check validating its title/body) as well
   *  as a pushed code fix. The goal-neutral landingRepairDirective defers to this for the push command. */
  private ciRepairPrompt(o: {
    parent: number;
    parentTitle: string;
    prNumber: number;
    prUrl: string | null;
    branch: string;
    pr: PrStatus;
  }): string {
    const { branch, prNumber } = o;
    const failed = (o.pr.jobs ?? []).filter((j) => j.state === "failure");
    const checks =
      failed.length > 0
        ? `Red checks:\n${failed.map((j) => `- ${j.name}${j.url ? ` (${j.url})` : ""}`).join("\n")}\n`
        : "";
    return (
      `Repair the failing CI on the landing pull request for epic #${o.parent} ("${o.parentTitle}"). ` +
      `Landing PR #${prNumber}${o.prUrl ? ` (${o.prUrl})` : ""} targets the epic ` +
      `integration branch \`${branch}\`. You are working in a scratch branch cut from \`${branch}\`. ` +
      `Goal: drive the landing PR's CI green.\n` +
      checks +
      `- A code fix: commit it, then publish it by pushing your commit to the integration branch with ` +
      `\`git push origin HEAD:${branch}\` — this updates the landing PR's head and re-triggers its CI.\n` +
      `- A check that validates the landing PR itself (title, body, labels): fix the PR's metadata ` +
      `instead, e.g. \`gh pr edit ${prNumber} --title "…"\`, then re-run the failed check ` +
      `(\`gh run rerun <run-id> --failed\`) if editing did not re-trigger it. No push is needed for that.\n` +
      `Do NOT open a new pull request.`
    );
  }

  /** Shared spawn step for a `landingRepair` session on an epic integration branch — the CI repair
   *  ({@link maybeDispatchLandingRepair}) and the conflict rework ({@link dispatchConflictRework}).
   *  Resolves model/effort from repo config, honours the capacity gate and a per-`cooldownKey`
   *  spawn-failure back-off (skipped when `ignoreCooldown` — an operator click), and calls
   *  service.create directly (NOT doSpawn — that stamps ACTIVE_LABEL on the closed epic issue).
   *  The spawned session ONLY on a successful spawn (else null); callers bump their own durable
   *  budget on a session. Never throws. */
  private async spawnLandingRepairSession(input: {
    repoPath: string;
    branch: string;
    head: string;
    prompt: string;
    capacityKey: string;
    cooldownKey: string;
    what: string;
    ignoreCooldown?: boolean;
  }): Promise<Session | null> {
    const { repoPath, cooldownKey } = input;
    const lastFail = this.repairSpawnCooldown.get(cooldownKey);
    const coolingDown = lastFail !== undefined && this.now() - lastFail < SPAWN_FAIL_COOLDOWN_MS;
    if (coolingDown && !input.ignoreCooldown) return null; // recent refusal
    const cfg = this.deps.store.getRepoConfig(repoPath);
    // #3441: the repo's coding CLI → global; no epic CLI here — the run may already be done.
    const provider = this.spawnProvider(repoPath, null);
    const cfgModel = this.clampCodexModel(
      drainSpawnModel(
        resolveProviderDefaultModelSetting(
          cfg.defaultModel,
          provider,
          config.defaultModel,
          config.defaultCodexModel,
        ),
      ),
      provider,
    );
    const cfgEffort = drainSpawnEffort(
      resolveProviderDefaultEffortSetting(cfg.defaultEffort, provider, config),
    );
    if (
      this.deps.capacity &&
      !(await this.deps.capacity({
        owner: "drain",
        key: input.capacityKey,
        target: repoPath,
        provider,
        model: cfgModel,
        fingerprint: input.head || undefined,
      }))
    )
      return null;
    let session: Session;
    try {
      session = await this.deps.service.create({
        repoPath,
        baseBranch: input.branch,
        prompt: input.prompt,
        agentProvider: provider,
        model: cfgModel,
        effort: cfgEffort,
        executionEffort: drainExecutionEffort(cfg.defaultExecutionEffort),
        images: [],
        auto: true,
        landingRepair: true,
      });
      this.repairSpawnCooldown.delete(cooldownKey);
      // The session will push to the branch: once it lets go, read the landing PR afresh.
      this.landingPrs.invalidate(repoPath, input.branch);
    } catch (err) {
      // Refusal (hold/egress/transient): back off; the caller does NOT burn its lifetime attempt.
      this.repairSpawnCooldown.set(cooldownKey, this.now());
      // Log only the error message, never the error object: a create/auth failure can carry the
      // provider apiKey in its request config, and passing `err` to the logger trips CodeQL's
      // js/clear-text-logging. The message string alone is off that taint path.
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[drain] ${input.what} spawn for ${cooldownKey} failed: ${reason}`);
      return null;
    }
    // Success-only, outside the spawn try: push the new session to the UI live. A throwing
    // listener must not turn a real spawn into a refusal (cooldown, unbumped budget, duplicate).
    try {
      this.deps.emitSessionNew?.(session);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[drain] ${input.what} session:new emit for ${cooldownKey} failed: ${reason}`);
    }
    return session;
  }

  /** #1841: the task prompt for a conflict-rework session. The goal + exact force-with-lease push
   *  live here (the goal-neutral landingRepairDirective defers to it). The lease pins the push to
   *  the integration-branch head the agent started from, so a concurrent push is never clobbered. */
  private conflictReworkPrompt(o: {
    parent: number;
    parentTitle: string;
    prNumber: number | null;
    prUrl: string | null;
    branch: string;
    defaultBranch: string;
  }): string {
    const { branch, defaultBranch } = o;
    const pr =
      o.prNumber != null
        ? `Landing PR #${o.prNumber}${o.prUrl ? ` (${o.prUrl})` : ""}`
        : "The landing PR";
    return (
      `Resolve the merge conflict blocking the landing pull request for epic #${o.parent} ("${o.parentTitle}"). ` +
      `${pr} merges the epic integration branch \`${branch}\` into \`${defaultBranch}\`, but ` +
      `\`${defaultBranch}\` has advanced with changes that genuinely conflict with the epic's work. ` +
      `You are working in a scratch branch cut from \`${branch}\` (it has no commits of its own).\n` +
      `1. Run \`git fetch origin\` and record the integration branch head: ` +
      `\`git rev-parse origin/${branch}\` — call it <lease-sha>. Then \`git reset --hard <lease-sha>\`.\n` +
      `2. Rebase onto the default branch: \`git rebase origin/${defaultBranch}\`. Resolve every ` +
      `conflict so BOTH the epic's intent and \`${defaultBranch}\`'s changes survive — never just ` +
      `take one side.\n` +
      `3. Adapt the epic's work to \`${defaultBranch}\`'s advancements even where git reports no ` +
      `textual conflict (renamed APIs, moved files, changed types or behaviour).\n` +
      `4. Run the repo's own lint/type-check/tests and fix what the rebase broke.\n` +
      `5. Publish with exactly: \`git push --force-with-lease=${branch}:<lease-sha> origin HEAD:${branch}\`. ` +
      `If the lease is rejected, someone else pushed — start again from step 1; never drop the lease.\n` +
      `Do NOT open a pull request and do NOT merge the landing PR — the push is the whole deliverable.`
    );
  }

  /** #1841: dispatch ONE conflict-rework `landingRepair` session for a conflict-paused landing PR.
   *  Auto (drain tick) respects autoDrainEnabled + the lifetime LANDING_CONFLICT_REWORK_CAP; `manual`
   *  (the landing card's "Resolve conflicts") bypasses both and the spawn back-off. Always refused
   *  while a live repair session holds the branch. Bumps `landingConflictReworkCount` — never the CI
   *  repair budget — ONLY on a successful spawn. True iff a session was spawned. */
  private async dispatchConflictRework(
    repoPath: string,
    branch: string,
    defaultBranch: string,
    head: string,
    row: {
      parentIssueNumber: number;
      parentTitle: string;
      landingPrNumber: number | null;
      landingPrUrl: string | null;
      landingConflictReworkCount: number;
    },
    manual: boolean,
  ): Promise<boolean> {
    const parent = row.parentIssueNumber;
    if (!manual) {
      if (!this.deps.store.getRepoConfig(repoPath).autoDrainEnabled) return false;
      if (row.landingConflictReworkCount >= LANDING_CONFLICT_REWORK_CAP) return false;
    }
    if (this.hasLiveRepairSession(repoPath, branch)) return false;
    const spawned = await this.spawnLandingRepairSession({
      repoPath,
      branch,
      head,
      prompt: this.conflictReworkPrompt({
        parent,
        parentTitle: row.parentTitle,
        prNumber: row.landingPrNumber,
        prUrl: row.landingPrUrl,
        branch,
        defaultBranch,
      }),
      capacityKey: `drain:conflict-rework:${repoPath}:${parent}`,
      cooldownKey: `conflict:${repoPath}#${parent}`,
      what: "landing conflict-rework",
      ignoreCooldown: manual,
    });
    if (!spawned) return false;
    this.deps.store.setEpicLandingConflictReworkCount(
      repoPath,
      parent,
      row.landingConflictReworkCount + 1,
    );
    this.emitCompleted(repoPath, parent);
    console.warn(
      `[drain] dispatched ${manual ? "manual" : "auto"} landing conflict-rework session for ` +
        `${repoPath}#${parent} (head ${head})`,
    );
    return true;
  }

  /**
   * #1841: operator-triggered conflict rework (the landing card's "Resolve conflicts"). Bypasses
   * autoDrainEnabled, the lifetime cap and the spawn back-off; still refused while a live repair
   * session holds the branch, and only for an OPEN GitHub landing PR that is actually conflicting
   * (`mergeable === false`, or GitHub still computing while the row is conflict-paused). Serialized
   * with the drain's landing passes via landingInFlight so a tick can't double-spawn. Never throws.
   */
  async resolveLandingConflict(
    repoPath: string,
    parent: number,
  ): Promise<ResolveLandingConflictResult> {
    return this.withOperatorLanding(
      repoPath,
      parent,
      "resolveLandingConflict",
      (row, branch, forge) => this.resolveLandingConflictLocked(repoPath, forge, branch, row),
    );
  }

  /** Shared preamble of the operator-triggered landing dispatches ({@link resolveLandingConflict},
   *  {@link repairLandingCi}): needs an OPEN landing row with a recorded PR and a pinned integration
   *  branch on a GitHub forge, and runs `run` serialized with the drain's landing passes via
   *  landingInFlight (a tick can't double-spawn). Never throws — a throw maps to `spawn-failed`. */
  private async withOperatorLanding<R extends { ok: boolean }>(
    repoPath: string,
    parent: number,
    what: string,
    run: (
      row: ReturnType<DrainDeps["store"]["listEpicCompleted"]>[number],
      branch: string,
      forge: GitForge,
    ) => Promise<R>,
  ): Promise<R | { ok: false; error: "no-landing" | "unsupported" | "busy" | "spawn-failed" }> {
    const row = this.deps.store
      .listEpicCompleted(repoPath)
      .find((r) => r.parentIssueNumber === parent);
    if (!row || row.landingState !== "open" || row.landingPrNumber == null)
      return { ok: false, error: "no-landing" };
    const branch = this.deps.store.getEpicIntegrationBranch(repoPath, parent);
    if (branch === null) return { ok: false, error: "no-landing" };
    const forge = this.deps.resolveForge(repoPath);
    if (!forge || forge.kind !== "github") return { ok: false, error: "unsupported" };
    const key = `${repoPath}#${parent}`;
    if (this.landingInFlight.has(key)) return { ok: false, error: "busy" };
    this.landingInFlight.add(key);
    let result: R;
    try {
      result = await run(row, branch, forge);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[drain] ${what} failed for ${key}: ${reason}`);
      return { ok: false, error: "spawn-failed" };
    } finally {
      this.landingInFlight.delete(key);
    }
    // #2858: push the new repairing gate now — the client's re-seed GET serves the pushed gate.
    if (result.ok) await this.observeLandingGatesSafely(repoPath);
    return result;
  }

  private async resolveLandingConflictLocked(
    repoPath: string,
    forge: GitForge,
    branch: string,
    row: Parameters<DrainService["dispatchConflictRework"]>[4] & {
      landingRebasePauseReason: "cap" | "conflict" | "driver" | null;
    },
  ): Promise<ResolveLandingConflictResult> {
    if (this.hasLiveRepairSession(repoPath, branch)) return { ok: false, error: "repairing" };
    const pr = await forge.prStatus(branch);
    if (pr.state !== "open") return { ok: false, error: "no-landing" };
    const conflicting =
      pr.mergeable === false ||
      (pr.mergeable == null && row.landingRebasePauseReason === "conflict");
    if (!conflicting) return { ok: false, error: "not-conflicting" };
    const defaultBranch = await forge.defaultBranch();
    const spawned = await this.dispatchConflictRework(
      repoPath,
      branch,
      defaultBranch,
      pr.headSha ?? "",
      row,
      true,
    );
    return spawned ? { ok: true } : { ok: false, error: "spawn-failed" };
  }

  /**
   * #2872: operator-triggered CI repair (the landing card's "Fix CI failures"). Bypasses
   * autoDrainEnabled, the lifetime LANDING_REPAIR_CAP and the spawn back-off; still refused while a
   * live repair session holds the branch, and only for an OPEN GitHub landing PR whose checks are
   * terminally red. Bumps `landingRepairCount` (like the manual conflict rework bumps its own count)
   * and records the head + session id. Serialized with the drain's landing passes via
   * landingInFlight so a tick can't double-spawn. Never throws.
   */
  async repairLandingCi(repoPath: string, parent: number): Promise<RepairLandingCiResult> {
    return this.withOperatorLanding(
      repoPath,
      parent,
      "repairLandingCi",
      async (row, branch, forge) => {
        if (this.hasLiveRepairSession(repoPath, branch)) return { ok: false, error: "repairing" };
        const pr = await forge.prStatus(branch);
        if (pr.state !== "open") return { ok: false, error: "no-landing" };
        if (pr.checks !== "failure") return { ok: false, error: "not-red" };
        const head = pr.headSha ?? "";
        const session = await this.spawnLandingRepairSession({
          repoPath,
          branch,
          head,
          prompt: this.ciRepairPrompt({
            parent,
            parentTitle: row.parentTitle,
            prNumber: row.landingPrNumber!,
            prUrl: row.landingPrUrl,
            branch,
            pr,
          }),
          capacityKey: `drain:repair:${repoPath}:${parent}`,
          cooldownKey: `${repoPath}#${parent}`,
          what: "landing-repair",
          ignoreCooldown: true,
        });
        if (!session) return { ok: false, error: "spawn-failed" };
        this.deps.store.setEpicLandingRepairCount(
          repoPath,
          parent,
          row.landingRepairCount + 1,
          head,
          session.id,
        );
        this.emitCompleted(repoPath, parent);
        console.warn(
          `[drain] dispatched manual landing-repair session for ${repoPath}#${parent} (landing PR #${row.landingPrNumber}, head ${head})`,
        );
        return { ok: true };
      },
    );
  }

  /**
   * AUTO-LAND (#1044): opt-in autonomous merge of a completed epic's aggregate landing PR. Runs in
   * {@link tick} alongside {@link ensureLandingPrsForRepo} — the session-less landing PR has no
   * managed session, so it can't ride the session-owned `AutoMergeService`; the drain (which
   * already OPENS these PRs) is its home. Mirrors the manual land endpoint's action
   * (`forge.merge` + landingState→'merged') and AutoMergeService's guardrails, scoped to landing PRs
   * — including its critic verdict gate (#3367), read from the standalone critic's pr_reviews row.
   *
   * Opt-in gate: `draftMode ? false : autoMergeEnabled` — the SAME effective merge predicate the
   * session train uses (isFullAuto's merge half), so draftMode suppresses auto-land too.
   *
   * DELIBERATE BROADENING vs isFullAuto (#1044): the gate intentionally does NOT also require
   * autopilot. A landing PR is session-less, so autopilot (a session-stepping flag) is orthogonal;
   * `autoMergeEnabled` is the operator's "automate my merges" opt-in and the correct signal. A repo
   * with autoMerge ON + autopilot OFF — which sees ZERO session auto-merges today (isFullAuto is
   * false there) — WILL now begin auto-landing epic landing PRs. Intended; flagged in the PR body.
   *
   * DB-gated to zero forge calls in steady state: candidates are only `open` rows carrying a
   * recorded landing PR, and only when the opt-in is on.
   */
  private async autoLandLandingPrsForRepo(repoPath: string): Promise<void> {
    const cfg = this.deps.store.getRepoConfig(repoPath);
    const mergeOn = cfg.draftMode ? false : cfg.autoMergeEnabled;
    if (!mergeOn) return;
    const forge = this.deps.resolveForge(repoPath);
    if (!forge) return;
    const open = this.deps.store
      .listEpicCompleted(repoPath)
      .filter((r) => r.landingState === "open" && r.landingPrNumber != null);
    for (const r of open) {
      // Migration-bearing epics are NEVER auto-landed — they require the operator's manual
      // ack/land (#645 checkpoint). The predicate is just `migrationPaths.length > 0`:
      // ackEpicMigrations also stamps dismissedAt, and listEpicCompleted filters dismissedAt IS
      // NULL, so an acked row is already gone from this list — a `migrationsAckedAt == null`
      // conjunct would be dead. Consequence: ack dismisses WITHOUT merging; such epics land only
      // via the manual CTA.
      if (r.migrationPaths.length > 0) continue;
      // Serialize per (repo, parent) against an overlapping tick / ensureLandingPr edge (shared
      // key namespace with ensureLandingPr — they act on disjoint landingStates of one epic).
      const key = `${repoPath}#${r.parentIssueNumber}`;
      if (this.landingInFlight.has(key)) continue;
      this.landingInFlight.add(key);
      try {
        await this.tryAutoLandEpic(forge, repoPath, r.parentIssueNumber, r.landingPrNumber!);
      } catch (err) {
        // tryAutoLandEpic is fail-closed internally; defense-in-depth so one epic can't break tick.
        console.warn(`[drain] auto-land failed for ${key}:`, err);
      } finally {
        this.landingInFlight.delete(key);
      }
    }
  }

  /**
   * Resolve + (maybe) merge ONE open landing PR. Fail-closed everywhere; never throws past the
   * caller's guard:
   *   - unpinned branch / prStatus throw → skip (never merge on an unreadable PR).
   *   - PR merged out-of-band → reconcile row to 'merged' (covers a manual land / external merge,
   *     and closes the manual-vs-auto DB-staleness window).
   *   - PR closed/none → reconcile to terminal 'none' (human-closed/vanished) so we stop re-polling.
   *   - draft / not-ready / no critic clearance for this head (#3367) / backed-off → skip.
   *   - ready → forge.merge; success → reconcile 'merged' + clear backoff; failure → see
   *     {@link handleAutoLandMergeError} (lost race reconciles; genuine failure arms the backoff).
   */
  private async tryAutoLandEpic(
    forge: GitForge,
    repoPath: string,
    parentIssueNumber: number,
    prNumber: number,
  ): Promise<void> {
    // Read-only branch read (NOT getOrInitEpicIntegrationBranch — never INSERT a title-drifted pin
    // from this path). Matches the manual land endpoint + band enrichment. Null ⇒ unpinned ⇒ skip.
    const branch = this.deps.store.getEpicIntegrationBranch(repoPath, parentIssueNumber);
    if (branch === null) return;
    // A live repair session owns this branch — don't merge (deleteBranch:true) out from under it.
    if (this.hasLiveRepairSession(repoPath, branch)) return;
    let pr: PrStatus;
    try {
      pr = await this.landingPrs.read(repoPath, forge, branch);
    } catch (err) {
      console.warn(`[drain] auto-land prStatus failed for ${repoPath}#${parentIssueNumber}:`, err);
      return; // fail-closed
    }
    if (this.reconcileNotOpenLanding(repoPath, parentIssueNumber, branch, pr)) return;
    if (pr.isDraft) return; // never merge a draft (computeLandingReady's Gitea fallback can't tell)
    // not green / mergeable yet (no-CI repos: a terminal checks:"none" + clean mergeStateStatus is ready)
    const noCi = repoHasNoCiCached(forge.kind, repoPath);
    if (!computeLandingReady(pr, noCi)) return;
    const cfg = this.deps.store.getRepoConfig(repoPath);
    // #3104: no CI ran on it — hold for the operator (Land CTA) unless the repo opts in.
    if (noCiMergeHeld(pr.checks, noCi, cfg.mergeWithoutCi)) return;
    // F09: bind the merge to the head just read as ready; without one there is nothing to bind.
    if (!pr.headSha) return;
    // #3367: the session train's verdict gate, on the landing PR's pr_reviews row — the critic
    // must have cleared this exact head. Held → Land CTA (or the next sweep's verdict).
    if (this.landingVerdictHeld(repoPath, prNumber, pr.headSha, cfg.criticEnabled)) return;
    // #4587: protected paths (or unlistable files) → the operator lands it (Land CTA).
    if (await this.landingProtectedHeld(forge, repoPath, parentIssueNumber, prNumber, pr.headSha))
      return;
    const key = `${repoPath}#${parentIssueNumber}`;
    if (this.landMergeBlocked(key, pr.headSha)) return; // backed off on this head
    try {
      await forge.merge(prNumber, {
        method: forge.mergeMethod,
        deleteBranch: true,
        expectedHeadSha: pr.headSha,
      });
    } catch (err) {
      await this.handleAutoLandMergeError(forge, repoPath, parentIssueNumber, branch, key, pr, err);
      return;
    } finally {
      // Merged or not, the attempt may have moved the PR: read it afresh next tick.
      this.landingPrs.invalidate(repoPath, branch);
    }
    this.landMergeFail.delete(key); // success clears any backoff
    this.landingChangedPaths.delete(`${repoPath}#${prNumber}`);
    this.reconcileAutoLand(repoPath, parentIssueNumber, "merged", pr);
  }

  /** #4587: whether the landing PR's head touches protected paths — or its changed files can't be
   *  listed (fail closed) — with the repo's hold on. Records what holds it on the `epic_completed`
   *  row (null once a later head is clean) so the band can say why it isn't landing. Not a merge
   *  attempt: arms no backoff. */
  private async landingProtectedHeld(
    forge: GitForge,
    repoPath: string,
    parentIssueNumber: number,
    prNumber: number,
    headSha: string,
  ): Promise<boolean> {
    const cfg = this.deps.store.getRepoConfig(repoPath);
    const files =
      cfg.protectedPathsEnabled === true
        ? protectedMatches(
            await this.landingPathsFor(forge, repoPath, prNumber, headSha),
            effectiveProtectedPaths(cfg),
          )
        : [];
    const held = files === null ? [] : files.length > 0 ? files : null;
    if (this.deps.store.setEpicProtectedPaths(repoPath, parentIssueNumber, held))
      this.emitCompleted(repoPath, parentIssueNumber);
    return held !== null;
  }

  /** The landing PR's changed paths on `headSha`, cached per head; null when unlistable. */
  private async landingPathsFor(
    forge: GitForge,
    repoPath: string,
    prNumber: number,
    headSha: string,
  ): Promise<string[] | null> {
    const key = `${repoPath}#${prNumber}`;
    const hit = this.landingChangedPaths.get(key);
    if (hit?.head === headSha) return hit.paths;
    if (!forge.prChangedPaths) return null;
    try {
      const paths = await forge.prChangedPaths(prNumber);
      this.landingChangedPaths.set(key, { head: headSha, paths });
      return paths;
    } catch (err) {
      console.warn(`[drain] landing pr#${prNumber} changed-paths read failed; holding:`, err);
      return null;
    }
  }

  /** Whether the standalone critic's landing-PR verdict holds the merge of `headSha`. Same
   *  semantics as the session train ({@link verdictGateFailure}): critic ON needs a non-blocking
   *  verdict for this exact head; a stored changes_requested/error blocks either way. */
  private landingVerdictHeld(
    repoPath: string,
    prNumber: number,
    headSha: string,
    criticEnabled: boolean,
  ): boolean {
    const review = this.deps.store.getPrReview(repoPath, prNumber);
    const view = {
      reviewDecision: review?.decision || null, // "" = row without a verdict yet
      reviewHeadSha: review?.headSha ?? null,
      headSha,
    };
    return verdictGateFailure(view, criticEnabled) !== null;
  }

  /**
   * A failed auto-land merge. Re-read live state ONCE (forge-agnostic — doesn't parse host-specific
   * error strings): a PR that is now merged/closed means a concurrent manual land (the server's
   * handleEpicsCompletedLand takes no shared lock with this loop) won the race — reconcile WITHOUT
   * arming the backoff (a lost race must not poison the cap). A still-open/unreadable PR is a
   * genuine failure → leave landingState 'open' (manual CTA + next tick can retry) and arm the
   * per-head backoff.
   */
  private async handleAutoLandMergeError(
    forge: GitForge,
    repoPath: string,
    parentIssueNumber: number,
    branch: string,
    key: string,
    pr: PrStatus,
    err: unknown,
  ): Promise<void> {
    let live: PrStatus | null;
    try {
      live = await forge.prStatus(branch);
    } catch {
      live = null;
    }
    if (live && live.state === "merged") {
      this.landMergeFail.delete(key);
      this.reconcileAutoLand(repoPath, parentIssueNumber, "merged", live);
      return;
    }
    if (live && (live.state === "closed" || live.state === "none")) {
      this.landMergeFail.delete(key);
      this.reconcileAutoLand(repoPath, parentIssueNumber, "none", live);
      return;
    }
    // #2059: an async merge that is still in flight host-side (merge queue, or a poll that
    // outlived its budget) is NOT a failure — the merge may well land. Recording it would burn
    // LAND_MERGE_ERROR_CAP against a non-failure, and the live re-read above already reconciles
    // to 'merged' on the next tick once it does. A StackedMergeRefusedError deliberately falls
    // through to the backoff instead: unlike the other two it is a DURABLE refusal, so without
    // the cap it would re-fire forge.merge on every tick forever.
    if (err instanceof MergeEnqueuedError || err instanceof MergePendingError) {
      console.warn(`[drain] auto-land for ${key} still in flight (${err.code}):`, err.message);
      return;
    }
    console.warn(`[drain] auto-land merge failed for ${key}:`, err);
    this.recordLandMergeFailure(key, pr.headSha ?? "");
  }

  /** Persist a reconciled landing state + re-emit the band's CompletedEpic (reuses resolveLanding).
   *  'merged' keeps the live/recorded PR number+url; terminal 'none' nulls them (mirrors
   *  classifyLanding's human-closed branch). */
  private reconcileAutoLand(
    repoPath: string,
    parentIssueNumber: number,
    state: EpicLandingState,
    pr: PrStatus,
  ): void {
    const row = this.deps.store
      .listEpicCompleted(repoPath)
      .find((r) => r.parentIssueNumber === parentIssueNumber);
    this.resolveLanding(repoPath, parentIssueNumber, {
      state,
      prNumber: state === "merged" ? (pr.number ?? row?.landingPrNumber ?? null) : null,
      prUrl: state === "merged" ? (pr.url ?? row?.landingPrUrl ?? null) : null,
      attempts: row?.landingAttempts ?? 0,
    });
  }

  /** A landing PR that is no longer open settles its row: merged out-of-band (a manual land / external
   *  merge) → 'merged'; closed/vanished → terminal 'none'. Every landing pass calls it, so a stale
   *  'open' row stops being re-read even with auto-land off (#2657). True when the PR is not open.
   *  A row opened this tick is left alone: this tick's read may predate the open. */
  private reconcileNotOpenLanding(
    repoPath: string,
    parent: number,
    branch: string,
    pr: PrStatus,
  ): boolean {
    if (pr.state === "open") return false;
    if (this.landingPrs.openedThisTick(repoPath, branch)) return true;
    this.reconcileAutoLand(repoPath, parent, pr.state === "merged" ? "merged" : "none", pr);
    return true;
  }

  /** True while this epic's auto-land is backed off: CAP failures on the current head, inside the
   *  window. A new head or a success clears the entry. Mirrors AutoMergeService.computeMergeBlocked. */
  private landMergeBlocked(key: string, head: string): boolean {
    const f = this.landMergeFail.get(key);
    return !!f && f.head === head && f.count >= LAND_MERGE_ERROR_CAP && this.now() < f.blockedUntil;
  }

  /** Record a merge failure against the current head; arm the backoff window at the cap. Mirrors
   *  AutoMergeService.recordMergeFailure. */
  private recordLandMergeFailure(key: string, head: string): void {
    const cur = this.landMergeFail.get(key);
    const count = cur && cur.head === head ? cur.count + 1 : 1;
    this.landMergeFail.set(key, {
      head,
      count,
      blockedUntil: count >= LAND_MERGE_ERROR_CAP ? this.now() + LAND_MERGE_BACKOFF_MS : 0,
    });
  }

  /**
   * Execute one step of the drain loop: build state, run epic side-effects,
   * compute the next decision, emit status, then apply the decision.
   * Returns false when the loop should break (hold or error), true to continue.
   */
  private async pumpStep(
    repoPath: string,
    attemptedRetire: Set<string>,
    attemptedSpawn: Set<number>,
  ): Promise<boolean> {
    let decision: DrainDecision;
    try {
      const { state, epic } = await this.buildState(repoPath);
      this.noteEpicClaimBlockers(repoPath, state);
      // Auto-complete: a running epic whose every child is merged transitions to idle.
      // This clears the banner, re-enables label-drain, and ensures the panel updates.
      let epicAutoCompleted = false;
      if (epic && state.epicParent !== null) {
        const epicRun = this.deps.store.getEpicRun(repoPath);
        if (epicRun) epicAutoCompleted = this.handleEpicSideEffects(repoPath, epicRun, epic);
      }
      if (epicAutoCompleted && epic) await this.afterEpicCompleted(repoPath, epic);
      decision = await this.gateStart(repoPath, computeNext(state));
      // When the epic just auto-completed (running→idle), the state we built still
      // carries epicParent from the now-idle run. Emit a corrected status built from
      // the post-transition state (epicParent=null) so the AutomationPanel banner
      // clears immediately without a manual reload. The decision for THIS step can
      // still use the original state — only the emitted status needs the correction.
      if (epicAutoCompleted) {
        const { state: idleState } = await this.buildState(repoPath);
        this.emitStatus(this.toStatus(repoPath, idleState, decision));
      } else {
        this.emitStatus(this.toStatus(repoPath, state, decision));
      }
    } catch (err) {
      console.warn(`[drain] pump iteration failed for ${repoPath}:`, err);
      return false; // don't spin on a bad iteration
    }
    if (decision.kind === "retire") {
      if (attemptedRetire.has(decision.sessionId)) return false; // defer to next tick
      attemptedRetire.add(decision.sessionId);
      await this.doRetire(repoPath, decision);
      return true;
    }
    if (decision.kind === "spawn") {
      if (attemptedSpawn.has(decision.issue.number)) return false; // defer to next tick
      attemptedSpawn.add(decision.issue.number);
      await this.doSpawn(repoPath, decision);
      return true;
    }
    return false; // hold
  }

  /**
   * Best-effort landing PR on the completion edge. DECOUPLED from the (already-done) record+idle
   * flip: {@link ensureLandingPr} resolves to a state and never throws, but the try/catch is
   * defense-in-depth — a landing failure must NEVER hold the run open (that would freeze the
   * whole repo's drain). The autonomous tick retries it.
   */
  private async openLandingPrOnComplete(repoPath: string, epic: Epic): Promise<void> {
    try {
      await this.ensureLandingPr(repoPath, epic.parentIssueNumber, epic.parentTitle);
    } catch (err) {
      console.warn(
        `[drain] ensureLandingPr (completion edge) failed for ${repoPath}#${epic.parentIssueNumber}:`,
        err,
      );
    }
  }

  /**
   * The start gate between a spawn decision and the spawn: under memory pressure the repo waits in
   * the host's start queue (as a `memory_pressure` hold) and spawns when its turn comes. Any other
   * decision means the repo no longer waits to start.
   */
  private async gateStart(repoPath: string, decision: DrainDecision): Promise<DrainDecision> {
    const gate = this.deps.startGate;
    if (!gate) return decision;
    const key = drainStartKey(repoPath);
    // A spawn for another machine loads that machine, not this one.
    if (decision.kind !== "spawn" || decision.remote) {
      gate.forgetStart(key);
      return decision;
    }
    const { number, title } = decision.issue;
    const entry: StartEntry = { key, kind: "drain", repoPath, issueNumber: number, label: title };
    return (await gate.admitStart(entry)) ? decision : MEMORY_HOLD;
  }

  /** {@link gateStart} for a status built without side effects: a waiting repo reads as held. */
  private presentGate(repoPath: string, decision: DrainDecision): DrainDecision {
    const waiting = this.deps.startGate?.waitingStart(drainStartKey(repoPath));
    return decision.kind === "spawn" && waiting ? MEMORY_HOLD : decision;
  }

  private labelDrainEnabled(repoPath: string, enabled: boolean): boolean {
    return enabled && this.deps.leitrechner?.status(repoPath).allowed !== false;
  }

  private leitrechnerHold(repoPath: string, epicActive: boolean): HoldReason | null {
    if (epicActive) return null;
    const status = this.deps.leitrechner?.status(repoPath);
    return status?.pauseReason
      ? { code: status.pauseReason, detail: status.name ?? status.instanceId ?? undefined }
      : null;
  }

  private async labelStartAllowed(
    repoPath: string,
    decision: Extract<DrainDecision, { kind: "spawn" }>,
  ): Promise<boolean> {
    if (decision.epicParent != null || decision.incrementalEpicParent != null) return true;
    return (await this.deps.leitrechner?.refresh(repoPath))?.allowed !== false;
  }

  /** A claim is ours until submission. A blocked start returns it to the backlog. */
  private async claimedStartAllowed(
    repoPath: string,
    forge: GitForge,
    decision: Extract<DrainDecision, { kind: "spawn" }>,
  ): Promise<boolean> {
    if (await this.labelStartAllowed(repoPath, decision)) return true;
    try {
      await forge.removeIssueLabel?.(decision.issue.number, ACTIVE_LABEL);
      logClaim("release", repoPath, decision.issue.number, {
        via: decision.remote ? "drain-remote" : "drain",
        reason: "leitrechner",
      });
    } catch (err) {
      console.warn(`[drain] release label for issue #${decision.issue.number} failed:`, err);
    }
    return false;
  }

  /** Drain `repoPath`: build state → computeNext → apply, until the core holds.
   *  Re-entrant-safe via the per-repo `pumping` lock. */
  async pump(repoPath: string): Promise<void> {
    if (this.pumping.has(repoPath)) return; // a drain for this repo is already running
    this.pumping.add(repoPath);
    try {
      await this.deps.leitrechner?.refresh(repoPath);
      // Per-pump guard: each session is retire-attempted / spawn-attempted at most
      // once per pump invocation to avoid churning on repeated failures.
      const attemptedRetire = new Set<string>();
      const attemptedSpawn = new Set<number>();
      // Hard iteration cap as a runaway backstop; each spawn/retire changes state,
      // so a well-behaved drain ends on a hold well before this.
      for (let i = 0; i < 100; i++) {
        const shouldContinue = await this.pumpStep(repoPath, attemptedRetire, attemptedSpawn);
        if (!shouldContinue) break;
      }
    } finally {
      this.pumping.delete(repoPath);
    }
  }

  /**
   * #645 (Task 2): verify an epic child's PR base before retire merges it into the integration
   * branch. The child is only *told* (advisory prompt/steer) to open its PR with
   * `--base <integration branch>`; nothing forces it. Returns `true` when retire must FAIL CLOSED
   * (do not merge/record/archive/drop-claim) — either the PR targets the wrong base, the probe
   * failed, or a fresh mismatch marker is throttling the recheck. `false` ⇒ base verified (or the
   * forge can't tell — Gitea has no `prReviewMeta`, so behavior is unchanged). Side effects: parks
   * / clears the `epic_base_mismatch` marker (the throttle anchor + assembleEpic warning source).
   *
   * #2069: the accept RULE itself lives in `epicChildBaseOk` and nothing here second-guesses it.
   * A stacked child (based on a sibling's head, not the epic branch) is accepted ONLY as a member
   * of a stack whose trunk is the pinned branch — plain base equality would squash-merge an
   * uncomposed child into its SIBLING'S branch. The stack read is skipped entirely in the healthy
   * unstacked case, so an opted-out repo pays nothing.
   */
  private async epicChildBaseBlocked(
    forge: GitForge,
    repoPath: string,
    parent: number,
    s: Session,
    decision: Extract<DrainDecision, { kind: "retire" }>,
  ): Promise<boolean> {
    if (!forge.prReviewMeta) return false; // Gitea: can't tell — preserve today's behavior exactly.
    const child = s.issueNumber!;
    // Throttle: a fresh (<60s) marker means we already found the wrong base recently — stay blocked
    // without re-paying the prReviewMeta call. Bounds it to ≤1 call/child/~60s while stuck.
    const existing = this.deps.store.getEpicBaseMismatch(repoPath, parent, child);
    if (existing && this.now() - existing.checkedAt < EPIC_BASE_RECHECK_TTL_MS) return true;
    let actual: string | undefined;
    try {
      actual = (await forge.prReviewMeta(decision.prNumber))?.baseRefName;
    } catch (err) {
      // Probe failure is not a green light — stay blocked (do NOT merge into the wrong place on a
      // transient API error). Refresh the marker so the throttle still applies.
      console.warn(
        `[drain] epic child base-check pr#${decision.prNumber} (issue #${child}) failed; staying blocked:`,
        err,
      );
      this.deps.store.recordEpicBaseMismatch(repoPath, parent, child, {
        actualBase: existing?.actualBase ?? "",
        prNumber: decision.prNumber,
        checkedAt: this.now(),
      });
      return true;
    }
    const pinned = this.deps.store.getEpicIntegrationBranch(repoPath, parent);
    const stacked = isStackedBase(s.baseBranch, pinned);
    // Fast path: an ordinary child on the epic branch, targeting it. No stack read at all.
    if (!stacked && actual === s.baseBranch) {
      this.deps.store.clearEpicBaseMismatch(repoPath, parent, child); // matched — clear stale marker.
      return false;
    }
    const stack = await this.readPrStack(forge, repoPath, decision.prNumber);
    if (
      epicChildBaseOk({
        actualBase: actual ?? "",
        sessionBase: s.baseBranch,
        stack,
        trunk: pinned,
      })
    ) {
      this.deps.store.clearEpicBaseMismatch(repoPath, parent, child);
      return false;
    }
    this.deps.store.recordEpicBaseMismatch(repoPath, parent, child, {
      actualBase: actual ?? "",
      prNumber: decision.prNumber,
      checkedAt: this.now(),
    });
    console.warn(
      stacked
        ? `[drain] epic child pr#${decision.prNumber} (issue #${child}) is based on \`${s.baseBranch}\` but is not in a stack rooted at \`${pinned ?? "?"}\` — blocked (merging it would land in a sibling's branch)`
        : `[drain] epic child pr#${decision.prNumber} (issue #${child}) targets \`${actual ?? "?"}\`, not the epic branch \`${s.baseBranch}\` — blocked until re-targeted`,
    );
    return true; // fail closed: child stays un-integrated; dependents stay blocked.
  }

  /** #2069: the stack a child PR belongs to, or null. Reads the host only for a repo that opted
   *  in on a forge that supports stacks, so the flag-off path makes no call. Fails open to null
   *  (the read itself does too), which is the conservative answer everywhere it is consumed. */
  private async readPrStack(
    forge: GitForge,
    repoPath: string,
    prNumber: number,
  ): Promise<StackInfo | null> {
    if (!forge.stackForPr || !this.deps.store.getRepoConfig(repoPath).epicStacksEnabled) {
      return null;
    }
    try {
      return await forge.stackForPr(prNumber);
    } catch (err) {
      console.warn(`[drain] stack read for pr#${prNumber} failed; treating as unstacked:`, err);
      return null;
    }
  }

  /** #2069: must this child's head branch survive its own merge? True when a chain successor is
   *  already spawned and still in flight — that successor is based on this branch and may not have
   *  opened its PR yet. Flag-gated and epic-scoped; a non-opted-in repo answers false without
   *  touching the epic. Over-answering true only leaves a merged branch on the remote (which a
   *  stack merge does anyway, per #2068); answering false wrongly orphans a live child. */
  private async keepBranchForStackedSuccessor(
    repoPath: string,
    parent: number,
    childNumber: number,
  ): Promise<boolean> {
    if (!this.deps.store.getRepoConfig(repoPath).epicStacksEnabled) return false;
    const er = this.deps.store.getEpicRun(repoPath);
    if (!er || er.parentIssueNumber !== parent) return false;
    const epic = await this.buildEpic(repoPath, er); // cached structure; usually a hit this pump
    if (!epic) return false;
    return hasLiveStackedSuccessor({
      children: epic.children,
      decomposition: decomposeEpicChains(epic.children),
      childNumber,
    });
  }

  /** #2070: may this epic child's PR be landed right now, and does landing it need `allowStacked`?
   *
   *  `true` → merge with `allowStacked` (it is the bottom-most unmerged layer, so exactly one PR
   *  lands). `false` → merge exactly as before. `null` → HOLD: do not merge, do not record, leave
   *  the session live for the next tick.
   *
   *  The store answer (free) comes first, so a held layer never spends a forge call; the live-stack
   *  read happens only at the moment of merging. It is not redundant with the rows: the rows
   *  describe what Shepherd composed, and a foreign PR hand-added to the stack would not appear in
   *  them — landing then would silently merge every ungated layer beneath us. Anything the live read
   *  cannot vouch for fails closed to a hold. */
  private async stackedMergeAllowed(
    forge: GitForge,
    repoPath: string,
    parent: number,
    s: Session,
    decision: Extract<DrainDecision, { kind: "retire" }>,
  ): Promise<boolean | null> {
    if (!this.deps.store.getRepoConfig(repoPath).epicStacksEnabled) return false;
    const gate = stackRetireGate({
      rows: this.deps.store.listEpicStack(repoPath, parent),
      childNumber: s.issueNumber!,
      integratedChildren: this.deps.store.listEpicIntegrated(repoPath, parent),
    });
    if (gate.kind === "plain") return false;
    if (gate.kind === "hold") {
      // buildState marks these so retireDecision skips them; reaching here means the rows changed
      // mid-pump. Holding is still correct — just don't merge.
      console.log(
        `[drain] epic child pr#${decision.prNumber} (issue #${s.issueNumber}) holds: stack layer #${gate.belowChild} below it has not landed (${gate.reason})`,
      );
      return null;
    }
    const stack = await this.readPrStack(forge, repoPath, decision.prNumber);
    // Not stacked (or unreadable — the read fails open): merge the old way. If it IS stacked after
    // all, #2061's own probe refuses the merge and the next tick retries; both directions are safe.
    if (!stack) return false;
    const integratedPrs = new Set(
      this.deps.store
        .listEpicIntegratedDetails(repoPath, parent)
        .map((d) => d.prNumber)
        .filter((n): n is number => n != null),
    );
    if (bottomMostUnmergedPr(stack.prNumbers, integratedPrs) === decision.prNumber) return true;
    this.holdStackConfirm(repoPath, decision.sessionId);
    console.warn(
      `[drain] epic child pr#${decision.prNumber} (issue #${s.issueNumber}) is not the bottom-most unmerged layer of stack ${stack.number} — held (merging it would land the layers beneath it)`,
    );
    return null;
  }

  /** Remember a live-stack confirmation refusal so {@link stackHeldSessions} keeps this session out
   *  of the retire decision. Without it the session is re-selected every tick and ends the pump
   *  before any spawn or any other retire runs. */
  private holdStackConfirm(repoPath: string, sessionId: string): void {
    const held = this.stackConfirmHeld.get(repoPath) ?? new Map<string, number>();
    held.set(sessionId, this.now());
    this.stackConfirmHeld.set(repoPath, held);
  }

  /** Confirmation refusals still inside their window; expired ones are dropped so the layer is
   *  re-checked (the layer below may have been merged through a path that never clears this map). */
  private freshStackConfirmHolds(repoPath: string): ReadonlySet<string> {
    const held = this.stackConfirmHeld.get(repoPath);
    if (!held) return EMPTY_SESSION_SET;
    for (const [id, at] of held) {
      if (this.now() - at >= EPIC_STACK_COMPOSE_TTL_MS) held.delete(id);
    }
    if (held.size === 0) {
      this.stackConfirmHeld.delete(repoPath);
      return EMPTY_SESSION_SET;
    }
    return new Set(held.keys());
  }

  /**
   * Epic-child retire (base already verified by {@link epicChildBaseBlocked}): squash-merge the PR
   * INTO its integration branch, record it as integrated so dependents unblock (no GitHub issue
   * auto-close — the child issue stays open until the epic→default PR lands), then archive. The
   * claim is RETAINED (releasing would re-spawn the still-open issue). A merge throw leaves the
   * session live for next-tick retry (no record/archive); an archive throw is recoverable — the
   * integration is already recorded and the pr-poller reaps the merged PR.
   */
  private async retireEpicChild(
    forge: GitForge,
    repoPath: string,
    parent: number,
    s: Session,
    decision: Extract<DrainDecision, { kind: "retire" }>,
  ): Promise<void> {
    // deleteBranch removes the child's MERGED head (task) branch on origin — standard post-merge
    // hygiene. It is the PR's head, never the integration branch (the base), so the accumulating
    // integration branch is untouched. #2069 carves out ONE case: a stacked successor is BASED on
    // that head, and deleting it makes the successor's `gh pr create --base <branch>` fail outright
    // (GitHub closes an already-open PR whose base ref disappears). `mergeStacked` ignores
    // deleteBranch for the same reason; this is the legacy path's equivalent.
    // #2070: a stacked layer may only be landed when it is the bottom-most unmerged one. Asked
    // FIRST so a held layer does no other work at all.
    const stacked = await this.stackedMergeAllowed(forge, repoPath, parent, s, decision);
    if (stacked === null) return; // held — a layer below has not landed; next tick re-checks.
    // F09: bind the merge to the head the gate evaluated; without one there is nothing to bind.
    if (!decision.headSha) {
      console.warn(`[drain] epic child pr#${decision.prNumber} has no known head; not merging`);
      return;
    }
    const keepBranch = await this.keepBranchForStackedSuccessor(repoPath, parent, s.issueNumber!);
    try {
      await forge.merge(decision.prNumber, {
        method: "squash",
        deleteBranch: !keepBranch,
        expectedHeadSha: decision.headSha,
        ...(stacked ? { allowStacked: true } : {}),
      });
    } catch (err) {
      console.warn(
        `[drain] epic child merge pr#${decision.prNumber} (issue #${s.issueNumber}) into ${s.baseBranch} failed:`,
        err,
      );
      return; // leave the session live; next tick retries. Do NOT record or archive.
    }
    // #4606: the drain archives with reason "drain", which stamps nothing, so record the merge in
    // the delivery fact here — before the archive, so a failed or paused teardown keeps it.
    // First-write-wins keeps an earlier poller-observed merge.
    const mergedAt = Date.now();
    this.deps.store.upsertDeliveryFact({
      sessionId: s.id,
      repoPath: s.repoPath,
      desig: s.desig,
      issueNumber: s.issueNumber,
      prNumber: decision.prNumber,
      createdAt: s.createdAt,
      mergedAt,
      now: mergedAt,
    });
    this.deps.store.recordEpicIntegrated(
      repoPath,
      parent,
      s.issueNumber!,
      {
        number: decision.prNumber,
        url: this.deps.prCache.snapshot()[decision.sessionId]?.url ?? "",
      },
      // #645 (b): the branch this child actually squash-merged into. A stacked layer lands on its
      // STACK'S TRUNK — the pinned epic branch — not on `s.baseBranch`, which for any layer above
      // the bottom is its predecessor's head branch. Recording the session base there would make
      // divergenceWarnings (b) claim, permanently and falsely, that the child merged into a sibling.
      stacked
        ? this.deps.store.getEpicIntegrationBranch(repoPath, parent) || s.baseBranch
        : s.baseBranch,
    );
    // The answer to every other layer's gate just changed.
    this.stackConfirmHeld.delete(repoPath);
    // If teardown loses to a pause or fails, keep the PR cached so the poller can retry after
    // continuation. The recorded epic integration still prevents closing this child early.
    if (!(await this.archiveRetiredSession(decision.sessionId))) return;
    // Keep the claim: the child issue stays open until the epic lands; releasing would let it
    // re-spawn. Mirrors the non-epic retire path.
    this.retainArchivedClaim(decision.sessionId);
  }

  private retainArchivedClaim(sessionId: string): void {
    this.retainClaimOnArchive.add(sessionId);
    this.deps.dropPrCache(sessionId);
    this.deps.emitArchived(sessionId);
  }

  /**
   * Retire a ready session: ensure the PR links its issue (so the forge
   * auto-closes the issue when a human merges), then archive the session
   * (stops the pane, removes the worktree, marks the row archived). The open,
   * linked PR is left for a human to merge — the drain never merges.
   * Archiving frees the concurrency slot so the next backlog item can spawn.
   */
  private async doRetire(
    repoPath: string,
    decision: Extract<DrainDecision, { kind: "retire" }>,
  ): Promise<void> {
    const forge = this.deps.resolveForge(repoPath);
    if (!forge) return;
    const s = this.deps.store.get(decision.sessionId);
    // Epic child: squash-merge the PR INTO its integration branch (not the default branch) and
    // record it so dependents unblock without a GitHub issue auto-close (the child issue stays
    // open until the final epic→default PR lands). Detected by the session's persisted epic-child
    // identity (#2067) and keyed on THAT epic, not on the repo's leading epic_run (#2618): a child
    // of a superseded epic must integrate under its own epic, whether another epic now leads or
    // none is running. The epic must have a pinned integration branch — the one it merges into.
    const parent = s ? sessionEpicParent(s) : null;
    if (
      s?.issueNumber != null &&
      parent != null &&
      this.deps.store.getEpicIntegrationBranch(repoPath, parent) != null
    ) {
      // #645 (Task 2): enforce the child PR's actual base against the integration branch. On
      // mismatch (or while throttled-blocked from a prior mismatch) this returns true → fail
      // closed: skip merge/record/archive/claim-drop so the child stays un-integrated and the
      // operator re-targets the PR (the remedy is surfaced via assembleEpic warnings).
      if (await this.epicChildBaseBlocked(forge, repoPath, parent, s, decision)) return;
      await this.retireEpicChild(forge, repoPath, parent, s, decision);
      return;
    }
    if (s) await this.linkRetiredIssue(forge, s, decision.prNumber);
    // Isolate teardown: a worktree-remove / archive throw must not abort the
    // whole pump (which would skip remaining spawns/retires this tick). On
    // failure we warn and defer — the session stays live and mergeable, so the
    // next tick retries; we must NOT drop the pr-cache or emit "archived" for a
    // session that didn't actually archive.
    if (!(await this.archiveRetiredSession(decision.sessionId))) return;
    // The PR is left OPEN for a human to merge, so the issue stays open and claimed.
    // Mark the archive as a retire so onArchived KEEPS the claim — releasing it here
    // would let another instance re-spawn an issue that already has a ready PR. The
    // human merge auto-closes the issue (`Closes #N`), retiring the claim with it.
    // Set before emitArchived so a synchronous onArchived sees it.
    this.retainArchivedClaim(decision.sessionId);
  }

  /** #3101: `ensureBranch` never moves an EXISTING branch, so an integration branch pinned by an
   *  earlier (superseded) run of this epic would base its first child on a stale default branch.
   *  While nothing is integrated and no session is based on it, bring it to `origin/<default>`
   *  first (a fast-forward in practice). Best-effort: a failure only logs — the cadence pass and
   *  its holds own any remaining drift. GitHub-only, like every integration-branch force-push. */
  private async freshenUnstartedEpicBase(
    repoPath: string,
    forge: GitForge,
    decision: Extract<DrainDecision, { kind: "spawn" }>,
    def: string,
  ): Promise<void> {
    const branch = decision.integrationBranch;
    if (!branch || decision.epicParent == null || forge.kind !== "github") return;
    if (this.deps.store.listEpicIntegratedDetails(repoPath, decision.epicParent).length > 0) return;
    if (this.hasLiveRepairSession(repoPath, branch)) return;
    if (!this.epicBaseQuiescent(repoPath, [], branch)) return;
    const res = await this.rebaseLandingBranch(repoPath, branch, def);
    if (res.kind !== "current")
      console.warn(`[drain] pre-spawn refresh of \`${branch}\` for ${repoPath}: ${res.kind}`);
  }

  /**
   * Resolve the base branch + agent prompt for a spawn. Epic children base on (and ensure on
   * the host) the integration branch — so each builds on its predecessors' merged work — and
   * get a directive to target it as their PR base; a non-epic spawn bases on the default branch
   * with the bare task title.
   *
   * The two epic failure modes are NOT the same and are handled differently (#1757):
   *
   *  - `ensureBranch` THREW (GitHub; a rate-limit, 5xx, race): FAIL CLOSED — throw
   *    {@link EpicBaseUnavailableError}. Degrading this ONE child onto the default branch would mix
   *    bases mid-epic: it would lose `epicBaseDirective`, open its PR against main, and — since a
   *    degraded child gets NO `epicParent` stamp, so `isFullAuto` does not exclude it — the merge
   *    train would then land it on main automatically, while its siblings integrate on the epic
   *    branch. A retry may well succeed, so doSpawn's catch backs off (cooldown) and the drain holds
   *    visibly (`epic_base_unavailable`) meanwhile.
   *
   *  - The forge simply LACKS `ensureBranch` (gitea/local): DEGRADE, as before. On such a forge NO
   *    child can ever get an integration branch, so the epic degrades CONSISTENTLY — every child
   *    bases on the default branch, lands on main one at a time, and the epic still progresses (a
   *    merged child closes its issue, and epic done-ness is `integrationMerged || issueClosed`).
   *    Failing closed here would convert a degraded-but-progressing epic into permanent zero
   *    progress with no operator path out. Instead the degrade is surfaced as an epic WARNING
   *    (assembleEpic → EpicPanel), so it is visible rather than a server-side console.warn.
   */
  private async resolveSpawnBase(
    repoPath: string,
    forge: GitForge,
    decision: Extract<DrainDecision, { kind: "spawn" }>,
  ): Promise<{ base: string; prompt: string; epicParent: number | null }> {
    const { number, title } = decision.issue;
    const stacked = await this.stackedSpawnBase(forge, decision);
    if (stacked) return stacked;
    const def = await forge.defaultBranch();
    let base = def;
    if (decision.integrationBranch && forge.ensureBranch) {
      try {
        await forge.ensureBranch(decision.integrationBranch, def);
        base = decision.integrationBranch;
      } catch (err) {
        // Fail closed — see the doc comment. Never silently base an epic child on the default
        // branch when the forge CAN create branches: that child would land on main mid-epic.
        throw new EpicBaseUnavailableError(decision.integrationBranch, err);
      }
    } else if (decision.integrationBranch) {
      console.warn(
        `[drain] forge lacks ensureBranch; basing epic child #${number} on ${def} (epic runs without an integration branch — see the epic warning)`,
      );
    }
    // Epic child actually based on the integration branch → tell the agent to target it as the
    // PR base (the agent opens its own PR and would otherwise default to the main branch).
    // The directive rides AFTER the templated title so a `/`-leading title can't reach argv
    // position 0 and be parsed as a slash command (issueSpawnPrompt).
    const usingEpicBase = !!decision.integrationBranch && base === decision.integrationBranch;
    if (usingEpicBase) {
      try {
        await this.freshenUnstartedEpicBase(repoPath, forge, decision, def);
      } catch (err) {
        console.warn(`[drain] pre-spawn refresh failed for ${repoPath}:`, err);
      }
    }
    const task = issueSpawnPrompt(number, title);
    const prompt = usingEpicBase ? `${task}\n\n${epicBaseDirective(base)}` : task;
    // Stamp epic-child identity (#2067) ONLY for a child that actually got the integration branch.
    // A DEGRADED child (forge without `ensureBranch`) bases on the default branch and behaves like
    // any ordinary session — the merge train carries it and it retires normally — so stamping it
    // would silently reroute every gitea/local epic through the squash-into-integration path.
    const epicParent = usingEpicBase ? (decision.epicParent ?? null) : null;
    return { base, prompt, epicParent };
  }

  /** Best-effort issue link on a retired PR: a failure must NOT block teardown. #3245: a routed
   *  session links its home issue cross-repo (`Closes owner/name#n`), so a human merge in the
   *  target repo closes it; a misrouted session links nothing — its merge must not close it. */
  private async linkRetiredIssue(forge: GitForge, s: Session, prNumber: number): Promise<void> {
    const issue = sessionIssue(s);
    if (!issue || s.misroutedTarget) return;
    const foreign = issue.repoPath !== s.repoPath;
    const issueSlug = foreign ? this.deps.resolveForge(issue.repoPath)?.slug : undefined;
    if (foreign && !issueSlug) return; // can't name the home repo — never link this repo's own #n
    try {
      await forge.ensureIssueLink?.(prNumber, issue.number, issueSlug ?? undefined);
    } catch (err) {
      console.warn(
        `[drain] ensureIssueLink pr#${prNumber} issue#${issue.number} failed for ${s.id}:`,
        err,
      );
    }
  }

  /** #3245: the repo a ticket's session runs in — `repoPath`, or the registered repo its
   *  `Target repo:` marker names. Null when the marker names no registered repo: the ticket is
   *  refused (no claim, no spawn) and the operator told once per process. */
  private spawnRepoFor(repoPath: string, issue: number, body: string): string | null {
    const spawnRepo = this.spawnRepoOf(repoPath, body);
    if (spawnRepo !== null) return spawnRepo;
    const slug = parseTargetRepo(body)!;
    console.warn(`[drain] issue #${issue} held — target repo ${slug} is not registered`);
    const key = `${repoPath}#${issue}`;
    if (!this.unregisteredTargetSignaled.has(key)) {
      this.unregisteredTargetSignaled.add(key);
      this.deps.onTargetRepoUnregistered?.({ repoPath, issue, slug });
    }
    return null;
  }

  /** {@link spawnRepoFor} without the refusal's log and signal — safe for buildState. */
  private spawnRepoOf(repoPath: string, body: string): string | null {
    const slug = parseTargetRepo(body);
    if (!slug) return repoPath;
    const target = resolveTargetRepo(slug, repoPath, {
      listRepoPaths: this.deps.repos,
      resolveForge: this.deps.resolveForge,
    });
    if (target.kind === "self") return repoPath;
    return target.kind === "routed" ? target.repoPath : null;
  }

  /** Base, prompt and epic stamps for a spawn. #3245: a ROUTED child (spawnRepo ≠ repoPath) bases
   *  on the target repo's default branch and carries no epic stamp — it can't join this repo's
   *  integration branch or stacks, and lands like an ordinary session there. */
  private async spawnPlan(
    repoPath: string,
    spawnRepo: string,
    forge: GitForge,
    decision: Extract<DrainDecision, { kind: "spawn" }>,
  ): Promise<{
    base: string;
    prompt: string;
    epicParent: number | null;
    incrementalEpicParent: number | null;
  }> {
    if (spawnRepo === repoPath) {
      const plan = await this.resolveSpawnBase(repoPath, forge, decision);
      return { ...plan, incrementalEpicParent: decision.incrementalEpicParent ?? null };
    }
    const target = this.deps.resolveForge(spawnRepo);
    if (!target) throw new Error(`no forge for target repo ${spawnRepo}`);
    return {
      base: await target.defaultBranch(),
      prompt: issueSpawnPrompt(decision.issue.number, decision.issue.title),
      epicParent: null,
      incrementalEpicParent: null,
    };
  }

  /** The sandbox auto-gate pre-check for a drain spawn: why create() would refuse it, or null.
   *  Asked BEFORE claiming so a held issue doesn't churn the claim label every tick. */
  private spawnSandboxHold(
    repoProfile: string | null | undefined,
    provider: AgentProvider,
  ): HoldReason | null {
    const profile = resolveProfile(undefined, repoProfile, this.defaultProfile);
    // F12: the provider that will actually run (epic's, else the global default) can be refused
    // by create() regardless of backends — hold it here too, before claiming. Checked first
    // (#3452): Codex runs unconfined whatever the host can confine, so it names the real blocker.
    if (codexAutoHoldReason(provider, profile))
      return { code: "sandbox_provider_unconfined", detail: provider };
    // backend is backend-independent for trusted (autoHoldCode → null), so skip the real
    // bwrap self-test on a trusted repo — else auto-drain pays a probe every first tick.
    const backend = profile === "trusted" ? null : this.detectBackend();
    // Probe egress only for an autonomous repo with an FS backend, so a drain-spawned
    // autonomous session is also refused-loud (EGRESS_UNAVAILABLE_REASON) when egress is
    // unavailable. Undefined elsewhere → autoHoldCode's 2-arg semantics (egress not considered).
    const egressBackend =
      egressApplies(profile) && backend !== null ? this.detectEgressBackend() : undefined;
    const code = autoHoldCode(profile, backend, egressBackend);
    return code ? { code, detail: profile } : null;
  }

  /** #3453: what keeps `run`'s children from starting unattended in this repo and which settings
   *  changes would start them — the drain's spawn gate as a model. Independent of the run's status,
   *  so a queued or not-yet-started epic gets the same answer (the pre-check). Reads the same
   *  profile and CLI as {@link spawnSandboxHold}; a trusted repo skips the probes and the git read,
   *  which autoBlockers ignores there. */
  autoBlockers(repoPath: string, run: Pick<EpicRun, "agentProvider">): AutoBlockers {
    const rc = this.deps.store.getRepoConfig(repoPath);
    const profile = resolveProfile(undefined, rc.sandboxProfile, this.defaultProfile);
    const agentProvider = resolveSpawnAgentProvider(
      run.agentProvider,
      rc.agentProvider,
      config.defaultAgentProvider,
    );
    const trusted = profile === "trusted";
    const originUrl = this.deps.originUrl ?? ((path: string) => remoteUrl(path, "origin"));
    return autoBlockers(
      { agentProvider },
      { profile, remoteHttps: !trusted && remoteIsHttps(originUrl(repoPath)) },
      {
        bwrap: !trusted && this.detectBackend() !== null,
        egress: !trusted && this.detectEgressBackend() !== null,
      },
    );
  }

  /** #3452: why a spawn into `spawnRepo` must not start unattended, or null — #3325's target-repo
   *  opt-in, then the sandbox auto-gate. A spawn sent to another machine (`remote`) skips the
   *  sandbox gate: that machine applies its own. No side effects: buildState asks it for the next
   *  candidate (snapshot() included), and doSpawn re-asks it before claiming. */
  private spawnGate(
    repoPath: string,
    spawnRepo: string,
    provider: AgentProvider,
    remote = false,
  ): HoldReason | null {
    const rc = this.deps.store.getRepoConfig(spawnRepo);
    // #3325: an auto spawn routed into another repo needs THAT repo's own auto-drain opt-in —
    // a ticket in A must not start unattended work in a repo the operator never opted in.
    if (spawnRepo !== repoPath && !rc.autoDrainEnabled) {
      const detail = this.deps.resolveForge(spawnRepo)?.slug ?? spawnRepo;
      return { code: "target_repo_drain_off", detail };
    }
    return remote ? null : this.spawnSandboxHold(rc.sandboxProfile, provider);
  }

  /** {@link buildState}'s part on the next spawn and the spawns on other machines. Those map their
   *  issue too — the claim label may not have reached the issue cache yet — and hold a slot until
   *  they open their PR there. `epic` is the running epic as built (null in label mode); its
   *  run's `machine` names where its children go. */
  private async spawnState(
    repoPath: string,
    candidates: Issue[],
    mappedIssueNumbers: Set<number>,
    ctx: {
      /** The running epic's own CLI; null when it has none (and always in label mode). */
      epicProvider: AgentProvider | null;
      run: EpicRun | null;
      epic: Epic | null;
      stackBases: DrainRepoState["epicStackBases"];
    },
  ): Promise<Pick<DrainRepoState, "spawnHold" | "spawnRemote" | "remoteHolding">> {
    const remoteWork = this.remoteWork(repoPath);
    for (const issue of remoteWork.keys()) mappedIssueNumbers.add(issue);
    const remoteHolding = [...remoteWork]
      .filter(([, w]) => w.prNumber === null)
      .map(([issueNumber, w]) => ({ issueNumber, ...w }));
    const gate = await this.nextSpawnGate(repoPath, candidates, mappedIssueNumbers, {
      epicProvider: ctx.epicProvider,
      machine: ctx.epic ? (ctx.run?.machine ?? null) : null,
      epicChildren: ctx.epic?.children ?? null,
      stackBases: ctx.stackBases,
    });
    return { ...gate, remoteHolding };
  }

  /** #3452: the hold of the candidate `computeNext` would spawn next, so it holds there and
   *  drain:status names it — the machine it belongs on (src/drain-placement.ts) first, then
   *  {@link spawnGate}. Or the record of the other machine it goes to. An unregistered target repo
   *  is doSpawn's refusal, not this. */
  private async nextSpawnGate(
    repoPath: string,
    candidates: Issue[],
    mappedIssueNumbers: Set<number>,
    ctx: {
      /** The running epic's own CLI; null when it has none (and always in label mode). */
      epicProvider: AgentProvider | null;
      /** The running epic's named machine; null = automatic, and always in label mode. */
      machine: string | null;
      /** The running epic's children; null in label mode. */
      epicChildren: EpicChild[] | null;
      stackBases: DrainRepoState["epicStackBases"];
    },
  ): Promise<Pick<DrainRepoState, "spawnHold" | "spawnRemote">> {
    const next = nextCandidate({ candidates, mappedIssueNumbers });
    if (!next) return { spawnHold: null, spawnRemote: null };
    const spawnRepo = this.spawnRepoOf(repoPath, next.body);
    if (spawnRepo === null) return { spawnHold: null, spawnRemote: null };
    const route = await this.routeFor(spawnRepo, next, ctx);
    if (route.kind === "hold") {
      return { spawnHold: { issue: next.number, reason: route.reason }, spawnRemote: null };
    }
    const remote = route.kind === "remote";
    const provider = this.spawnProvider(spawnRepo, ctx.epicProvider);
    const reason = this.spawnGate(repoPath, spawnRepo, provider, remote);
    if (reason) return { spawnHold: { issue: next.number, reason }, spawnRemote: null };
    return {
      spawnHold: null,
      spawnRemote: remote ? { issue: next.number, placement: route.placement } : null,
    };
  }

  /** Where `next` runs: here, on another machine, or nowhere right now (a hold). Its requirements
   *  come from its labels — an epic child's from its own and its epic's (EpicChild.requirements).
   *  Without requirements and a named machine it runs here unasked; without other machines,
   *  `placementQuery` says what is still checked. */
  private async routeFor(
    spawnRepo: string,
    next: Issue,
    ctx: {
      machine: string | null;
      epicChildren: EpicChild[] | null;
      stackBases: DrainRepoState["epicStackBases"];
    },
  ): Promise<ChildRoute> {
    const machines = this.deps.machines;
    if (!machines) return { kind: "here" };
    const requirements = ctx.epicChildren
      ? (ctx.epicChildren.find((c) => c.number === next.number)?.requirements ?? [])
      : requirementsFromLabels(next.labels);
    const selfId = machines.selfId();
    const { machine } = ctx;
    const query = placementQuery({ requirements, machine, selfId, active: machines.active() });
    if (!query) return { kind: "here" };
    const stacked = ctx.stackBases?.has(next.number) ?? false;
    try {
      const decision = await machines.decide(spawnRepo, requirements, query.override);
      return routeOf(decision, { selfId, stacked, machine });
    } catch (err) {
      // Never start a spawn here that belongs elsewhere just because the choice failed.
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[drain] machine choice for issue #${next.number} failed: ${reason}`);
      return {
        kind: "hold",
        reason: { code: "no_suitable_machine", detail: requirements.join(", ") },
      };
    }
  }

  /** The spawns this drain sent from `repoPath` to other machines (src/drain-remote.ts). */
  private remoteWork(repoPath: string): ReadonlyMap<number, RemoteWork> {
    try {
      return this.deps.machines?.work(repoPath) ?? NO_REMOTE_WORK;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[drain] remote work for ${repoPath} unreadable: ${reason}`);
      return NO_REMOTE_WORK;
    }
  }

  /** #3957: the issues whose newest drain spawn from `repoPath` started on another machine. */
  private dispatchedElsewhere(repoPath: string): ReadonlyMap<number, SessionHost> {
    try {
      return this.deps.machines?.dispatchedElsewhere?.(repoPath) ?? NO_REMOTE_HOSTS;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[drain] remote dispatches for ${repoPath} unreadable: ${reason}`);
      return NO_REMOTE_HOSTS;
    }
  }

  /** {@link remoteWork} as the epic model shows it (EpicChild.elsewhere). */
  private elsewhereOf(repoPath: string): ReadonlyMap<number, EpicChildElsewhere> {
    return new Map(
      [...this.remoteWork(repoPath)].map(([issue, w]) => [
        issue,
        { host: w.host, sessionId: w.sessionId, prNumber: w.prNumber },
      ]),
    );
  }

  /** #2069: a STACKED child bases on its chain predecessor's live PR head. `ensureBranch` is
   *  deliberately NOT called: the branch already exists (an open PR implies it was pushed), and
   *  "ensuring" it would create it at the default branch's tip if it had since been deleted —
   *  silently basing the child on an EMPTY predecessor. An integration epic's child keeps its
   *  `epicParent` stamp: it must stay off the merge train and retire into the epic. #3197: an
   *  incremental epic's stacked child lands on the default branch — its trunk — and stays an
   *  ordinary session (`incrementalEpicParent` is stamped by doSpawn, never `epicParent`). Null
   *  when the child is not stacked. */
  private async stackedSpawnBase(
    forge: GitForge,
    decision: Extract<DrainDecision, { kind: "spawn" }>,
  ): Promise<{ base: string; prompt: string; epicParent: number | null } | null> {
    const stackBase = decision.stackedBase;
    if (!stackBase || !(decision.integrationBranch || decision.incrementalEpicParent)) return null;
    const trunk = decision.integrationBranch ?? (await forge.defaultBranch());
    const { number, title } = decision.issue;
    return {
      base: stackBase,
      prompt: `${issueSpawnPrompt(number, title)}\n\n${epicStackedBaseDirective(stackBase, trunk)}`,
      epicParent: decision.integrationBranch ? (decision.epicParent ?? null) : null,
    };
  }

  private async spawnCapacity(
    repoPath: string,
    decision: Extract<DrainDecision, { kind: "spawn" }>,
    provider: AgentProvider,
    defaultModel: string,
  ): Promise<boolean> {
    // A spawn for another machine runs on that machine's engines, which it checks itself.
    if (!this.deps.capacity || decision.remote) return true;
    const number = decision.issue.number;
    return this.deps.capacity({
      owner: "drain",
      key: `drain:${repoPath}:${number}`,
      target: repoPath,
      provider,
      model: this.resolvedSpawnModel(decision, provider, defaultModel),
      fingerprint: String(number),
    });
  }

  private async doSpawn(
    repoPath: string,
    decision: Extract<DrainDecision, { kind: "spawn" }>,
  ): Promise<void> {
    const forge = this.deps.resolveForge(repoPath);
    if (!forge) return;
    const { number, body } = decision.issue;
    const failKey = `${repoPath}#${number}`;
    const lastFail = this.spawnFailures.get(failKey);
    if (lastFail !== undefined) {
      if (this.now() - lastFail.at < SPAWN_FAIL_COOLDOWN_MS) {
        return; // #790: recently failed to spawn this issue — back off to avoid claim/label churn
      }
      this.spawnFailures.delete(failKey); // #790: cooldown elapsed — drop the stale entry so the map can't grow unbounded
    }
    // Sandbox auto-gate pre-check: skip a held issue cleanly BEFORE claiming the label
    // or spawning, so a repo whose profile refuses auto (standard, or autonomous with no
    // backend) doesn't churn the claim label every tick. create() re-checks and throws as
    // defense-in-depth (its try releases the claim), but skipping here avoids that churn.
    // #3245: a ticket naming another `Target repo:` runs there (null = unregistered → refused).
    const spawnRepo = this.spawnRepoFor(repoPath, number, body);
    if (spawnRepo === null) return;
    // The session runs in spawnRepo, so ITS sandbox profile and model defaults apply.
    const rc = this.deps.store.getRepoConfig(spawnRepo);
    // #3452: computeNext already holds on this gate (spawnHold); re-checked in case the config
    // changed since buildState.
    const provider = this.spawnProvider(spawnRepo, decision.epicProviderSettings?.agentProvider);
    const hold = this.spawnGate(repoPath, spawnRepo, provider, !!decision.remote);
    if (hold) {
      console.warn(`[drain] issue #${number} held — ${hold.code} (${hold.detail})`);
      return;
    }
    if (!(await this.spawnCapacity(repoPath, decision, provider, rc.defaultModel))) return;
    // Pre-spawn claim re-check (closes the stale-cache race). The candidate came
    // from the short-TTL issuesCache, which can be up to issuesTtlMs old — long
    // enough for a SECOND instance to have stamped ACTIVE_LABEL since. A fresh,
    // uncached single-issue read catches that: if the claim is already present, an
    // earlier instance owns it, so yield without spawning (and without releasing
    // its label). Best-effort and optional: a host without getIssue, or a null
    // (gone/unreadable) read, falls through to spawn — local dedup still applies.
    // NOTE: this narrows, it does not eliminate, the window — two instances reading
    // fresh-and-unclaimed in the same instant still both stamp (see drain-core's
    // ACTIVE_LABEL note). That residual is accepted; closing it fully needs a
    // server-ordered claim (out of scope here).
    // SCOPE: the re-check inspects ONLY the claim label (ACTIVE_LABEL), not whether
    // the opt-in autoLabel is still present. A candidate another operator un-labeled
    // (opted out) between the cached list read and now is NOT caught here — it still
    // spawns. Re-validating the opt-in is a separate concern from the claim race this
    // closes, and the next tick's fresh listIssues drops a de-labeled issue anyway.
    try {
      const fresh = await forge.getIssue?.(number);
      if (fresh?.labels.includes(ACTIVE_LABEL)) return;
    } catch (err) {
      console.warn(`[drain] pre-spawn re-check for issue #${number} failed:`, err);
      // fall through to spawn — best-effort, never stall the drain.
    }
    if (!(await this.labelStartAllowed(repoPath, decision))) return;
    await this.withPendingClaim(repoPath, number, () =>
      this.claimAndSpawn(repoPath, spawnRepo, forge, decision, provider, rc),
    );
  }

  /** {@link doSpawn} from the claim on: stamp, then spawn here or on another machine, releasing
   *  the claim when the spawn fails. Runs inside the pending-claim journal (#4025). */
  private async claimAndSpawn(
    repoPath: string,
    spawnRepo: string,
    forge: GitForge,
    decision: Extract<DrainDecision, { kind: "spawn" }>,
    provider: AgentProvider,
    rc: RepoConfig,
  ): Promise<void> {
    const { number, url, title, body } = decision.issue;
    const failKey = `${repoPath}#${number}`;
    // Claim the issue on the host BEFORE spawning. The active label is the only
    // cross-instance signal, so stamp it first to shrink the window in which a
    // second shepherd grabs the same issue. Best-effort: a claim failure (label
    // API hiccup) must not stall the drain — we still spawn and lean on local
    // dedup. (Re-)claiming is idempotent.
    try {
      if (forge.addIssueLabel) {
        await forge.addIssueLabel(number, ACTIVE_LABEL);
        logClaim("claim", repoPath, number, { via: decision.remote ? "drain-remote" : "drain" });
      }
    } catch (err) {
      console.warn(`[drain] claim label for issue #${number} failed:`, err);
    }
    // consume the attended-mode approval on attempt; a failed spawn requires re-approval (approval is not issue-bound).
    // #4103: only an epic spawn consumes it — a standalone issue beside the epic was never gated.
    if (decision.epicParent != null || decision.incrementalEpicParent != null)
      this.approvedNext.delete(repoPath);
    // Hold the created session so we can announce it AFTER the try/catch. Emitting
    // inside the try would route a throwing session:new listener into the catch
    // below (EventHub.emit has no per-listener guard), which releases the claim
    // label for an already-created session → duplicate re-spawn next tick. The UI
    // session list is push-only, so without this emit a drain-spawned (incl. epic
    // sub-issue) session never appears until a full page reload.
    if (decision.remote) {
      await this.spawnElsewhere(repoPath, spawnRepo, forge, decision, decision.remote);
      return;
    }
    let session: Session | undefined;
    try {
      const plan = await this.spawnPlan(repoPath, spawnRepo, forge, decision);
      if (!(await this.claimedStartAllowed(repoPath, forge, decision))) return;
      const epicSettings = decision.epicProviderSettings;
      // Auto-spawns honor an explicit operator default-model — the repo override
      // wins over the global default; when both are unset ("inherit"/"auto") they
      // fall back to no --model flag (Claude's own default). The Fable promo is a
      // client-only UI concern and is NEVER applied to autonomous spawns.
      session = await this.deps.service.create({
        repoPath: spawnRepo,
        baseBranch: plan.base,
        prompt: plan.prompt,
        // #3441: the CLI the gates above already resolved (epic → spawn repo → global).
        agentProvider: provider,
        model: this.resolvedSpawnModel(decision, provider, rc.defaultModel),
        effort: epicSettings
          ? epicSettings.effort
          : drainSpawnEffort(
              resolveProviderDefaultEffortSetting(rc.defaultEffort, provider, config),
            ),
        executionEffort: drainExecutionEffort(rc.defaultExecutionEffort),
        images: [],
        auto: true,
        issueRef: { number, url, title, body },
        // persisted epic-child identity; null for a label-drain, degraded or routed spawn
        epicParent: plan.epicParent,
        // #3191: an incremental epic's child — an ordinary session that lands on its own.
        incrementalEpicParent: plan.incrementalEpicParent,
        issueRepoPath: repoPath, // #3245: the issue's tracker; differs from repoPath only when routed
      });
      this.spawnFailures.delete(failKey); // #790: clear any prior failure cooldown on success
      logClaim("claim", repoPath, number, {
        via: "drain",
        desig: session.desig,
        reason: "spawned",
      });
      // The new auto session appears in the next buildState → counts toward the
      // cap AND mappedIssueNumbers, so the loop won't re-spawn this issue and
      // naturally stops at cap.
    } catch (err) {
      this.recordSpawnFailure(failKey, err);
      console.warn(`[drain] spawn failed for issue #${number}:`, err);
      // Release the claim so the unspawned issue returns to the pool (best-effort).
      try {
        await forge.removeIssueLabel?.(number, ACTIVE_LABEL);
        logClaim("release", repoPath, number, { via: "drain", reason: "spawn-failed" });
      } catch (rerr) {
        console.warn(`[drain] release label for issue #${number} failed:`, rerr);
      }
    }
    // Success-only, outside the try: push the new session to the UI live.
    if (session) this.deps.emitSessionNew?.(session);
  }

  /** doSpawn's step for a spawn that runs on another machine (src/drain-placement.ts): the same
   *  base and prompt as here, sent as a remote dispatch with the issue linked. Only the epic's own
   *  CLI settings ride along — without them the machine uses its own defaults, as it does for
   *  everything that follows (critic, autopilot, merge). The claim was stamped by the caller: it
   *  stays while the task may run there (started, held there, or no answer yet) and is released
   *  on a refusal, which backs off like a failed spawn here. */
  private async spawnElsewhere(
    repoPath: string,
    spawnRepo: string,
    forge: GitForge,
    decision: Extract<DrainDecision, { kind: "spawn" }>,
    placement: Placement,
  ): Promise<void> {
    const { number, url, title, body } = decision.issue;
    const failKey = `${repoPath}#${number}`;
    let outcome: RemoteOutcome | null = null;
    let failure: unknown = null;
    try {
      const plan = await this.spawnPlan(repoPath, spawnRepo, forge, decision);
      if (!(await this.claimedStartAllowed(repoPath, forge, decision))) return;
      const epicSettings = decision.epicProviderSettings;
      outcome = await this.deps.machines!.submit({
        repoPath: spawnRepo,
        issue: number,
        placement,
        body: {
          repoPath: spawnRepo,
          baseBranch: plan.base,
          prompt: plan.prompt,
          ...(epicSettings && {
            agentProvider: epicSettings.agentProvider,
            ...(epicSettings.model && { model: epicSettings.model }),
            ...(epicSettings.effort && { effort: epicSettings.effort }),
          }),
          images: [],
          issueRef: { number, url, title, body },
          requirements: placement.requirements,
          placement,
        },
      });
    } catch (err) {
      failure = err;
    }
    if (outcome && REMOTE_SPAWNED.has(outcome.kind)) {
      this.spawnFailures.delete(failKey);
      console.warn(`[drain] issue #${number} sent to ${placement.target.name} (${outcome.kind})`);
      logClaim("retain", repoPath, number, {
        via: "drain-remote",
        reason: `${placement.target.name}:${outcome.kind}`,
      });
      return;
    }
    const reason = failure ?? new Error(`remote spawn ${outcome?.kind ?? "failed"}`);
    this.recordSpawnFailure(failKey, reason);
    const detail = reason instanceof Error ? reason.message : String(reason);
    console.warn(
      `[drain] spawn on ${placement.target.name} failed for issue #${number}: ${detail}`,
    );
    try {
      await forge.removeIssueLabel?.(number, ACTIVE_LABEL);
      logClaim("release", repoPath, number, { via: "drain-remote", reason: "dispatch-failed" });
    } catch (rerr) {
      console.warn(`[drain] release label for issue #${number} failed:`, rerr);
    }
  }

  // ── event handlers (public surface) ───────────────────────────────────────────

  /** SessionConsumer entry (#1094 seam). Sources the trigger row from the shared snapshot
   *  instead of a fresh store.get — drain runs FIRST in the ordered chain, so the snapshot
   *  (built this tick) is current for its purposes. Mirrors onGit/onStatus exactly. */
  async handle(change: SessionStateChange): Promise<void> {
    const s = change.snapshot.session;
    if (change.kind === "git") {
      // #1401: record epic integration BEFORE the auto gate — a manual (auto=0) session never
      // reaches reapMerged, so this is the only event-time hook covering its merged PR. Also
      // deliberately before settleMergedSession (via reapMerged below) so the #1037
      // isIntegratedEpicChild guard sees the fresh row and archives-only.
      if (change.git.state === "merged") await this.recordEpicIntegrationForMerge(s, change.git);
      if (!s.auto) return; // drain only manages auto sessions
      if (change.git.state === "merged") {
        await this.reapMerged(s);
        return;
      }
      await this.pumpIfEnabled(s.repoPath);
      return;
    }
    // kind === "status"
    await this.pumpIfEnabled(s.repoPath);
  }

  /** pr-poller observed a new git state for a session. */
  async onGit(id: string, git: GitState): Promise<void> {
    const s = this.deps.store.get(id);
    if (!s) return;
    // #1401: record BEFORE the auto gate (see handle() — same manual-session coverage).
    if (git.state === "merged") await this.recordEpicIntegrationForMerge(s, git);
    if (!s.auto) return; // drain only manages auto sessions
    if (git.state === "merged") {
      await this.reapMerged(s);
      return;
    }
    // open/green/other → the retire gate may now fire (e.g. CI just went green).
    // Skip drain-disabled repos — no spawn/retire there, just WS noise.
    await this.pumpIfEnabled(s.repoPath);
  }

  /** #1401: event-time epic-integration recording for a poller-observed merge. Thin adapter
   *  over the shared helper (which owns the gates: issue-linked, active epic, merged base ==
   *  pinned integration branch, never-throws). Ungated by `s.auto` — see handle()/onGit(). */
  private async recordEpicIntegrationForMerge(s: Session, git: GitState): Promise<void> {
    recordIncrementalStackLanding(s, git.number, this.deps.store);
    await recordEpicIntegrationIfChild(
      s,
      { number: git.number, url: git.url, baseRefName: git.baseRefName },
      { store: this.deps.store, forge: this.deps.resolveForge(s.repoPath) },
    );
  }

  /**
   * #1401 reconcile sweep: backfill `epic_integrated` rows for children whose merged PR was
   * settled without recording (out-of-band merges, or a missed event). Event-time recording is
   * one-shot and already consumed for such children, so a stalled epic can only converge through
   * this pass. Runs from tick() ungated by the drain toggle, but is internally cheap: nothing for
   * repos without an active epic, and one sweep per epic per {@link EPIC_RECONCILE_TTL_MS}
   * otherwise.
   *
   * Mapping is session-records-only: every stored session row for the child (ANY status incl.
   * archived, ANY auto flag) contributes its branch; each DISTINCT branch is probed via
   * branch-keyed `prStatus` until one records. All rows — not first-match — because
   * `store.list()` is createdAt-ordered, so a dead predecessor session (spawned first, never opened
   * a PR) sorts before the manual respawn whose PR actually merged. Branches whose LIVE session
   * currently shows an open PR are skipped — their merge will be recorded event-time; probing them
   * every sweep would just burn forge reads on healthy in-flight children.
   *
   * Worst case: one `prStatus` per distinct not-open-PR branch per un-integrated child per TTL.
   * After a backfill the same tick's pump reads the new row → handleEpicSideEffects completes
   * the epic → the landing PR opens. No manual DB surgery.
   */
  private async reconcileEpicIntegrations(repoPath: string): Promise<void> {
    const run = this.deps.store.getEpicRun(repoPath);
    if (!run || (run.status !== "running" && run.status !== "paused")) return;
    const key = `${repoPath}#${run.parentIssueNumber}`;
    const last = this.epicReconcileAt.get(key);
    if (last !== undefined && this.now() - last < EPIC_RECONCILE_TTL_MS) return;
    this.epicReconcileAt.set(key, this.now());
    const forge = this.deps.resolveForge(repoPath);
    if (!forge) return;
    const epic = await this.buildEpic(repoPath, run);
    if (!epic) return;
    const candidates = epic.children.filter((c) => !c.integrationMerged && !c.issueClosed);
    if (candidates.length === 0) return;
    const rows = this.deps.store
      .list()
      .filter(
        (x) => x.repoPath === repoPath && x.issueNumber != null && x.branch && !x.misroutedTarget,
      );
    for (const child of candidates) {
      const childRows = rows.filter((x) => x.issueNumber === child.number);
      await this.reconcileEpicChild(forge, repoPath, run.parentIssueNumber, child, childRows);
    }
  }

  /** {@link reconcileEpicIntegrations} for one child. A claimed child with no session here ran on
   *  another machine (sent there by this drain, or started there by hand): only the forge can tell
   *  that its PR merged into the epic branch. #3957: so did a child sent there after an earlier
   *  attempt here — its archived local row must not hide the merge made there, so it gets both
   *  probes. */
  private async reconcileEpicChild(
    forge: GitForge,
    repoPath: string,
    parent: number,
    child: EpicChild,
    childRows: Session[],
  ): Promise<void> {
    const here = childRows.length > 0;
    if (child.elsewhere || (!here && child.claimed))
      await this.probeElsewhereIntegration(forge, repoPath, parent, child.number);
    if (here) await this.probeChildIntegration(forge, repoPath, child.number, childRows);
  }

  /** {@link reconcileEpicIntegrations} for a child without a session here: a merged PR linked to
   *  its issue whose base is the pinned epic branch integrates it. A forge that cannot list an
   *  issue's PRs or read a PR's base (Gitea) is not asked; a failed or unknown (`null`) read warns
   *  and waits for the next sweep — it is never taken for "no PRs". */
  private async probeElsewhereIntegration(
    forge: GitForge,
    repoPath: string,
    parent: number,
    childNumber: number,
  ): Promise<void> {
    if (!forge.issuePullRequestReferences || !forge.prReviewMeta) return;
    const pinned = this.deps.store.getEpicIntegrationBranch(repoPath, parent);
    if (!pinned) return; // incremental: a child is done when its issue closes
    try {
      const refs = await forge.issuePullRequestReferences(childNumber);
      if (refs === null) {
        console.warn(
          `[drain] epic reconcile of #${childNumber} (elsewhere): its PR references are unknown (forge read failed or incomplete); retrying next sweep`,
        );
        return;
      }
      for (const pr of refs.filter((r) => r.state === "merged")) {
        const base = (await forge.prReviewMeta(pr.number))?.baseRefName;
        if (base !== pinned) continue;
        this.deps.store.recordEpicIntegrated(
          repoPath,
          parent,
          childNumber,
          { number: pr.number, url: pr.url },
          pinned,
        );
        return;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[drain] epic reconcile of #${childNumber} (elsewhere) failed: ${reason}`);
    }
  }

  /**
   * #3957: land the leading integration epic's children this drain sent to another machine. That
   * machine never will — it keeps epic children off its merge train and does not lead the epic — so
   * a green child PR would wait there forever, and the epic's base, unable to rebase under an open
   * child PR, would go stale behind it (epic #3016). Same gate as a local child (`readyToRetire`):
   * the PR's facts come from the forge (the open-PR snapshot, by number — never the mirror's copy),
   * the verdict from this host's critic, asked for through {@link remoteChildReviewPrs}. Merged
   * squash, bound to the head that passed, like `retireEpicChild`; the claim stays and the child issue
   * stays open until the epic lands. That machine does not settle its session on its own — it is an
   * ordinary session there — so {@link settleRemoteEpicChildrenForRepo} asks it to (#3016). A child
   * started there by hand is never merged here, as a manual session here is not.
   * At most one merge per tick: the next child's mergeability is re-read against the moved branch.
   * Never throws: tick() calls its passes unguarded.
   */
  private async retireRemoteEpicChildrenForRepo(repoPath: string): Promise<void> {
    try {
      const target = await this.remoteRetireTarget(repoPath);
      if (target === "none") {
        this.remoteReviewPrs.delete(repoPath);
        this.remoteTrouble.delete(repoPath);
        return;
      }
      if (!target) return;
      this.landingInFlight.add(target.key);
      try {
        await this.retireRemoteEpicChildren(repoPath, target);
      } finally {
        this.landingInFlight.delete(target.key);
      }
    } catch (err) {
      console.warn(`[drain] remote epic child retire failed for ${repoPath}:`, err);
    }
  }

  /** The gates of {@link retireRemoteEpicChildrenForRepo}, cheapest first: `none` when there is
   *  nothing to land here (no running integration epic, no child sent elsewhere — the pass's state
   *  is dropped), null to skip this tick (another pass holds the branch, the epic is unreadable). */
  private async remoteRetireTarget(repoPath: string): Promise<RemoteRetireTarget | "none" | null> {
    const run = this.deps.store.getEpicRun(repoPath);
    if (run?.status !== "running" || effectiveEpicLanding(run) === "incremental") return "none";
    const parent = run.parentIssueNumber;
    const pinned = this.deps.store.getEpicIntegrationBranch(repoPath, parent);
    const forge = this.deps.resolveForge(repoPath);
    if (!pinned || forge?.kind !== "github") return "none";
    const work = this.remoteWork(repoPath);
    const sent = this.dispatchedElsewhere(repoPath);
    if (work.size === 0 && sent.size === 0) return "none";
    const key = `${repoPath}#${parent}`;
    if (this.landingInFlight.has(key) || this.hasLiveRepairSession(repoPath, pinned)) return null;
    const epic = await this.buildEpic(repoPath, run);
    if (!epic) return null;
    const liveHere = new Set(
      this.deps.store
        .list()
        .filter((s) => s.repoPath === repoPath && s.status !== "archived" && s.issueNumber != null)
        .map((s) => s.issueNumber!),
    );
    const children = epic.children.filter(
      (c) =>
        !c.integrationMerged &&
        !c.issueClosed &&
        !liveHere.has(c.number) &&
        (c.elsewhere !== undefined || sent.has(c.number)),
    );
    if (children.length === 0) return "none";
    return { key, parent, pinned, forge, children, work, sent };
  }

  /** One {@link retireRemoteEpicChildrenForRepo} pass over its candidates. An unreadable snapshot
   *  keeps the last pass's state: nothing is known to have changed. */
  private async retireRemoteEpicChildren(repoPath: string, t: RemoteRetireTarget): Promise<void> {
    const open = await this.openPrsByNumber(t.forge);
    if (!open) return;
    const cfg = this.deps.store.getRepoConfig(repoPath);
    const waiting = new Set<number>();
    let trouble: HoldReason | null = null;
    let merged = false;
    for (const child of t.children) {
      const number = await this.remoteChildPr(repoPath, t, child, open);
      const pr = number == null ? undefined : open.get(number);
      if (!landableRemotePr(pr, t.pinned)) continue;
      const gate = remoteChildGate(pr, this.deps.store.getPrReview(repoPath, pr.number!), cfg);
      if (gate.kind === "trouble")
        trouble ??= { code: gate.code, detail: remoteChildLabel(child.number, pr.number!, t) };
      else if (gate.kind === "verdict_pending") waiting.add(pr.number!);
      else if (gate.kind === "ready" && !merged)
        merged = await this.mergeRemoteChild(repoPath, t, child.number, pr);
    }
    this.remoteReviewPrs.set(repoPath, waiting);
    if (trouble) this.remoteTrouble.set(repoPath, trouble);
    else this.remoteTrouble.delete(repoPath);
  }

  /** The repo's open PRs by number, from the open-PR snapshot; null when it is unreadable or
   *  truncated — then nothing is known about any of them. */
  private async openPrsByNumber(forge: GitForge): Promise<Map<number, PrStatus> | null> {
    // best-effort: null = unknown; callers treat nothing as known
    const snap = await this.deps.openPrSnapshot?.get(forge, { background: true }).catch(() => null);
    if (!snap || snap.capped) return null;
    const open = new Map<number, PrStatus>();
    for (const pr of snap.statuses.values()) if (pr.number != null) open.set(pr.number, pr);
    return open;
  }

  /** The open PR of a remote child: the one the mirror names, else — the mirror lost it, or the
   *  session — the single open PR linked to its issue that targets the epic branch, read at most
   *  once per {@link EPIC_RECONCILE_TTL_MS} and remembered in between. An unknown read is never
   *  taken for "none": the last answer stands. */
  private async remoteChildPr(
    repoPath: string,
    t: RemoteRetireTarget,
    child: EpicChild,
    open: ReadonlyMap<number, PrStatus>,
  ): Promise<number | null> {
    const named = t.work.get(child.number)?.prNumber;
    if (named != null) return named;
    if (!t.forge.issuePullRequestReferences) return null;
    const key = `${repoPath}#${child.number}`;
    const last = this.remoteRefs.get(key);
    if (last && this.now() - last.at < EPIC_RECONCILE_TTL_MS) return last.pr;
    const refs = await t.forge.issuePullRequestReferences(child.number);
    let pr = last?.pr ?? null;
    if (refs === null) {
      console.warn(
        `[drain] remote epic child #${child.number}: its PR references are unknown; retrying later`,
      );
    } else {
      const linked = refs.filter(
        (r) => r.state === "open" && open.get(r.number)?.baseRefName === t.pinned,
      );
      if (linked.length > 1)
        console.warn(
          `[drain] remote epic child #${child.number}: ${linked.length} open PRs into ${t.pinned}; not merging any`,
        );
      pr = linked.length === 1 ? linked[0]!.number : null;
    }
    this.remoteRefs.set(key, { at: this.now(), pr });
    return pr;
  }

  /** Squash-merge one remote child's PR into the epic branch, bound to the head its gate passed,
   *  and record it integrated. A failed merge records nothing; the next tick retries. */
  private async mergeRemoteChild(
    repoPath: string,
    t: RemoteRetireTarget,
    child: number,
    pr: PrStatus,
  ): Promise<boolean> {
    const number = pr.number!;
    try {
      await t.forge.merge(number, {
        method: "squash",
        deleteBranch: true,
        expectedHeadSha: pr.headSha!,
      });
    } catch (err) {
      console.warn(
        `[drain] remote epic child merge pr#${number} (issue #${child}) into ${t.pinned} failed:`,
        err,
      );
      return false;
    }
    this.deps.store.recordEpicIntegrated(
      repoPath,
      t.parent,
      child,
      { number, url: pr.url ?? "" },
      t.pinned,
    );
    // The epic may be quiescent now: let this tick's cadence pass refresh a stale base.
    this.cadenceRebaseNextAt.set(t.key, 0);
    console.warn(`[drain] merged remote epic child #${child} (pr#${number}) into ${t.pinned}`);
    return true;
  }

  /** #3957: the remote-child PRs whose head waits for this host's critic verdict — the standalone
   *  critic reviews them although the repo does not review every PR. */
  remoteChildReviewPrs(repoPath: string): ReadonlySet<number> {
    return this.remoteReviewPrs.get(repoPath) ?? NO_PRS;
  }

  /**
   * #3016: settle the integrated children this drain sent elsewhere on the machines that ran them.
   * There each is an ordinary session (the create route makes no auto one), so that machine's drain
   * never reaps it once its PR merged; this host merged it and recorded the integration, so it asks
   * that machine (`settle-integrated`, src/integrated-child-settle.ts), which checks everything
   * itself and archives it like a retired epic child: claim kept, issue open until the epic lands.
   *
   * Driven by the dispatch rows and this host's integration records, never by the mirror alone: a
   * mirror not loaded yet, behind, or without the session does not hide the work — the machine is
   * asked and answers for itself. The mirror only spares a request it would refuse (working,
   * waiting, shelved). One request per session at a time, {@link REMOTE_SETTLE_PER_TICK} per repo
   * and tick, retried after {@link REMOTE_SETTLE_RETRY_MS}; what stays open is shown on the child
   * (`EpicChild.remoteSettle`). Ungated by the drain toggle and the epic run, like the landing
   * passes. Requests run detached; never throws.
   */
  private settleRemoteEpicChildrenForRepo(repoPath: string): void {
    const machines = this.deps.machines;
    if (!machines?.integratedDispatches || !machines.settle) return;
    let dispatches: IntegratedDispatch[];
    try {
      dispatches = machines.integratedDispatches(repoPath, (issue) =>
        this.deps.store.getEpicIntegration(repoPath, issue),
      );
    } catch (err) {
      console.warn(`[drain] integrated remote children of ${repoPath} unreadable:`, err);
      return;
    }
    const prev = this.remoteSettle.get(repoPath);
    const next = new Map<string, RemoteSettleTrack>();
    const now = this.now();
    let sent = 0;
    for (const d of dispatches) {
      const key = `${d.issue}#${d.sessionId}`;
      const t = prev?.get(key) ?? {
        issue: d.issue,
        parentIssueNumber: d.parentIssueNumber,
        host: d.host,
        sessionId: d.sessionId,
        reason: null,
        nextAt: 0,
        inFlight: false,
        done: false,
      };
      next.set(key, t);
      if (t.done || t.inFlight || now < t.nextAt) continue;
      const gate = remoteSettleGate({
        online: machines.machineOnline?.(d.host.instanceId) ?? false,
        mirrored: machines.mirroredSession?.(d.sessionId),
      });
      if (gate.kind === "pending") {
        t.reason = gate.reason;
        continue;
      }
      if (sent >= REMOTE_SETTLE_PER_TICK) continue;
      sent++;
      t.inFlight = true;
      t.reason = "requested";
      void machines
        .settle(d.host.instanceId, d.sessionId, d.prNumber)
        .catch((): RemoteSettleOutcome => ({ kind: "failed" }))
        .then((outcome) => this.settled(t, d, outcome));
    }
    if (next.size > 0) this.remoteSettle.set(repoPath, next);
    else this.remoteSettle.delete(repoPath);
  }

  /** #4303: the repo's rules fetch keeps failing (shown even with the drain off), or the clients
   *  still show it failing and need the status that clears it. */
  private owesConfigFetchPicture(repoPath: string): boolean {
    return !!this.deps.configFetchFailure?.(repoPath) || this.configFetchShown.has(repoPath);
  }

  private configFetchStatus(repoPath: string): Pick<DrainStatus, "configFetchFailing"> {
    const failing = this.deps.configFetchFailure?.(repoPath);
    return failing ? { configFetchFailing: failing } : {};
  }

  /** #3016: a repo the tick does not pump still owes a status while a remote settle is open or the
   *  clients last saw one — so the herd learns of it, and of its end, with the epic long done. */
  private owesSettlePicture(repoPath: string): boolean {
    return this.remoteSettlePending(repoPath).length > 0 || this.settleShown.has(repoPath);
  }

  /** #3016: record what the machine answered to one settle request. */
  private settled(t: RemoteSettleTrack, d: IntegratedDispatch, outcome: RemoteSettleOutcome): void {
    t.inFlight = false;
    const now = this.now();
    switch (outcome.kind) {
      case "settled":
      case "gone":
        t.done = true;
        t.reason = null;
        return;
      case "refused":
        t.reason = settleRefusalReason(outcome.code);
        t.nextAt =
          now + (t.reason === "rejected" ? REMOTE_SETTLE_SLOW_RETRY_MS : REMOTE_SETTLE_RETRY_MS);
        break;
      case "unsupported":
        t.reason = "unsupported";
        t.nextAt = now + REMOTE_SETTLE_SLOW_RETRY_MS;
        break;
      case "failed":
        t.reason = "failed";
        t.nextAt = now + REMOTE_SETTLE_RETRY_MS;
        break;
    }
    console.warn(
      `[drain] settle of epic child #${d.issue} on ${d.host.name} still open: ${t.reason}`,
    );
  }

  /** #3016: the integrated children of `repoPath` still to settle elsewhere, by issue
   *  (`EpicChild.remoteSettle`). */
  private remoteSettleOf(repoPath: string): ReadonlyMap<number, EpicChildRemoteSettle> {
    return new Map(
      this.remoteSettlePending(repoPath).map(({ issueNumber, host, sessionId, reason }) => [
        issueNumber,
        { host, sessionId, reason },
      ]),
    );
  }

  /** #3016: the same, with child and epic, for the repo's drain status (`DrainStatus.remoteSettle`)
   *  — it outlives the epic's record. */
  private remoteSettlePending(repoPath: string): RemoteSettlePending[] {
    return [...(this.remoteSettle.get(repoPath)?.values() ?? [])]
      .filter((t) => !t.done)
      .map((t) => ({
        issueNumber: t.issue,
        parentIssueNumber: t.parentIssueNumber,
        host: t.host,
        sessionId: t.sessionId,
        reason: t.reason ?? "requested",
      }));
  }

  /** One child's probe pass for {@link reconcileEpicIntegrations}: try each DISTINCT branch
   *  among the child's session rows until one records. Rows arrive in `store.list()`
   *  (createdAt) order — dead predecessors first — which is exactly why every branch is tried.
   *  A live row whose snapshot shows an OPEN PR is skipped (event-time recording owns it);
   *  per-branch probe errors warn + continue. */
  private async probeChildIntegration(
    forge: GitForge,
    repoPath: string,
    childNumber: number,
    rows: Session[],
  ): Promise<void> {
    const prSnap = this.deps.prCache.snapshot();
    const seen = new Set<string>();
    for (const row of rows) {
      const branch = row.branch!;
      if (seen.has(branch)) continue;
      seen.add(branch);
      // Live session with an open PR → event-time recording owns it; skip the probe.
      if (row.status !== "archived" && prSnap[row.id]?.state === "open") continue;
      let pr: PrStatus;
      try {
        pr = await forge.prStatus(branch);
      } catch (err) {
        console.warn(`[drain] epic reconcile prStatus(${branch}) failed for ${repoPath}:`, err);
        continue;
      }
      if (pr.state !== "merged") continue;
      // The helper re-applies the full gate set (active epic, base resolution incl. the
      // base-incapable carve-out via THIS row's baseBranch, pinned match, idempotent upsert).
      await recordEpicIntegrationIfChild(
        row,
        { number: pr.number, url: pr.url, baseRefName: pr.baseRefName },
        { store: this.deps.store, forge },
      );
      if (this.deps.store.isEpicIntegratedChild(repoPath, childNumber)) return; // recorded
    }
  }

  private async archiveRetiredSession(id: string): Promise<boolean> {
    if (isUsagePaused(this.deps.store.get(id))) return false;
    try {
      await this.deps.service.archive(id, undefined, "drain", true);
      return true;
    } catch (err) {
      console.warn(`[drain] archive failed for ${id}:`, err);
      return false;
    }
  }

  /** Reap a session whose PR was observed merged out-of-band — a human or GitHub
   *  auto-merge the poller STILL tracked (the retire path drops the pr-cache first,
   *  so this fires only for a merge that beat the retire). Closes the backlog issue
   *  and settles its claim, then archives. Does NOT pump — the emitted
   *  session:archived routes to onArchived, the single advance path. Best-effort:
   *  the merge is done, so a close failure must not block teardown. */
  private async reapMerged(s: Session): Promise<void> {
    // Shelved: never auto-decommissioned. Its epic integration is already recorded by the
    // callers; the merged session waits in the Shelved group until unshelved or decommissioned by
    // hand (Clear merged skips shelved sessions).
    if (isUsagePaused(s) || isShelved(s)) return;
    await settleMergedSession(s, {
      canArchive: (id) => !isUsagePaused(this.deps.store.get(id)),
      resolveForge: this.deps.resolveForge,
      archive: (sid, reason) => this.deps.service.archive(sid, undefined, reason, true),
      dropPrCache: this.deps.dropPrCache,
      emitArchived: this.deps.emitArchived,
      retainClaim: (sid) => this.retainClaimOnArchive.add(sid),
      // #1037: an integrated epic child observed merged mid-archive must archive-only, never close.
      isIntegratedEpicChild: (sess) =>
        sess.issueNumber != null &&
        this.deps.store.isEpicIntegratedChild(sess.repoPath, sess.issueNumber),
    });
  }

  /** A session was unshelved. A shelved auto session whose PR merged meanwhile was skipped by
   *  reapMerged, and the poller never re-reports a merged PR — so settle it now from the cached
   *  git state, exactly as the merged transition would have. */
  async onUnshelved(id: string): Promise<void> {
    const s = this.deps.store.get(id);
    if (!s?.auto || s.status === "archived" || isUsagePaused(s) || isShelved(s)) return;
    if (this.deps.prCache.snapshot()[id]?.state !== "merged") return;
    await this.reapMerged(s);
  }

  /** A session was archived (retired auto session, or a manual archive). The
   *  single advance step: a freed slot lets the next candidate spawn. Skips
   *  drain-disabled repos so a manual archive there doesn't pump/emit. */
  async onArchived(id: string): Promise<void> {
    const s = this.deps.store.get(id); // archived rows still return → repoPath available
    if (!s) return;
    // #3016: one archive, one claim decision. A caller that joined a running archive
    // (`SessionService.archive` coalesces them) announces it too; that second announcement must
    // not undo the first's — e.g. release the claim a settle retained.
    const archivedAt = s.archivedAt ?? null;
    if (archivedAt != null && this.claimDecidedAt.get(id) === archivedAt) return;
    if (archivedAt != null) this.claimDecidedAt.set(id, archivedAt);
    const retainClaim = this.retainClaimOnArchive.delete(id); // true → retire, or merged-but-close-failed
    // Drop the host claim label for ANY archived session holding a claim — whether
    // the drain stamped it (auto spawn) or a human stamped it by linking an issue at
    // task creation (via the create route). Release fires UNLESS retainClaim is set:
    // a retire (ready PR still open) or merged-but-close-failed (issue still open),
    // both of which keep the claim. The remaining case is an ABANDON (manual archive
    // of a session that never retired), which re-queues the issue. NOTE: the release
    // re-queues it for OTHER instances at once; this instance keeps mapping it via its
    // archived session for ARCHIVED_MAPPING_GRACE_MS, then only while that session's
    // branch has an open PR (or open PRs are unknown) — see mappedIssueSet (#3238).
    // CAVEAT: an abandon does not inspect PR state, so manually archiving a session
    // (auto OR a manually-linked one) that already opened a PR — without going through
    // the retire path — releases the claim and lets ANOTHER instance spawn a DUPLICATE
    // against that still-open PR. This instance's own drain is held off by the open-PR
    // check on GitHub (non-fork); on forges without an open-PR snapshot it stays mapped
    // (fail-closed). Accepted: a manual archive is a deliberate "drop this" signal, and the
    // retire path (not manual archive) is how a ready PR is normally handed off with its
    // claim kept. Unconditional of the drain toggle
    // (mirrors onGit's closeIssue) so a disabled-mid-flight session still frees its
    // claim. A session without an issueNumber never set a claim, so it's skipped.
    // A legacy manual session created before issue-link stamping carries an
    // issueNumber but never had the label applied; the remove is then a harmless
    // idempotent no-op (best-effort, swallowed below) — not worth a per-session
    // "was-stamped" flag to suppress.
    // #3245: a routed session's claim sits on its home issue, in the home repo's tracker.
    const issue = sessionIssue(s);
    if (retainClaim && issue)
      logClaim("retain", issue.repoPath, issue.number, { via: "archive", desig: s.desig });
    if (!retainClaim && issue) {
      try {
        await this.deps
          .resolveForge(issue.repoPath)
          ?.removeIssueLabel?.(issue.number, ACTIVE_LABEL);
        logClaim("release", issue.repoPath, issue.number, { via: "archive", desig: s.desig });
      } catch (err) {
        console.warn(`[drain] release label #${issue.number} for ${id} failed:`, err);
      }
    }
    await this.pumpIfEnabled(s.repoPath);
    if (issue && issue.repoPath !== s.repoPath) await this.pumpIfEnabled(issue.repoPath);
  }

  /** A session's status changed. Pump its repo, skipping drain-disabled repos. */
  async onStatus(id: string): Promise<void> {
    await this.pumpForSession(id);
  }

  /** Used by the merge train: a merge whose closeIssue failed keeps the claim (issue still open). */
  retainClaim(id: string): void {
    this.retainClaimOnArchive.add(id);
  }

  /** A critic verdict landed for a session. A clean verdict for the current head
   *  may now unblock the retire gate — pump promptly rather than waiting for the tick. */
  async onReview(id: string): Promise<void> {
    await this.pumpForSession(id);
  }

  /** Pump a session's repo, skipping when the session is gone. The shared body of
   *  the status/review event handlers. */
  private async pumpForSession(id: string): Promise<void> {
    const s = this.deps.store.get(id);
    if (!s) return;
    await this.pumpIfEnabled(s.repoPath);
  }

  /** Pump a repo unless its drain toggle is off AND no epic is running. */
  private async pumpIfEnabled(repoPath: string): Promise<void> {
    const cfg = this.deps.store.getRepoConfig(repoPath);
    const er = this.deps.store.getEpicRun(repoPath);
    // a paused epic must not pump (no new spawns) but still appears in snapshot()
    if (!(cfg.autoDrainEnabled || er?.status === "running")) return;
    await this.pump(repoPath);
  }

  /** Every drain:status goes out here, so {@link shownRuns} tracks what the clients last saw. */
  private emitStatus(status: DrainStatus): void {
    if (status.remoteSettle?.length) this.settleShown.add(status.repoPath);
    else this.settleShown.delete(status.repoPath);
    if (status.configFetchFailing) this.configFetchShown.add(status.repoPath);
    else this.configFetchShown.delete(status.repoPath);
    const summary = status.runSummary;
    const live = !!summary && (summary.leadingEpic != null || summary.windingDown.length > 0);
    const child =
      !!summary &&
      (summary.slots.holders.some((h) => h.epicParent != null) ||
        summary.landingRepairs.length > 0);
    if (live || child) this.shownRuns.set(status.repoPath, { live, child });
    else this.shownRuns.delete(status.repoPath);
    const signature = JSON.stringify(status);
    if (this.publishedStatuses.get(status.repoPath) === signature) return;
    this.deps.emitStatus(status);
    this.publishedStatuses.set(status.repoPath, signature);
  }

  /** Does the tick owe an unpumped repo a fresh run picture? While an epic child is in flight there,
   *  and until a status shows the clients nothing live any more. A paused leader alone does not
   *  change, and assembling its epic costs a forge read per tick — so a paused repo is refreshed
   *  only for epic children: its own or a superseded epic's, winding down. */
  private owesRunPicture(
    repoPath: string,
    run: EpicRun | null,
    epicChildRepos: ReadonlySet<string>,
  ): boolean {
    if (epicChildRepos.has(repoPath)) return true;
    const shown = this.shownRuns.get(repoPath);
    return run?.status === "paused" ? !!shown?.child : !!shown;
  }

  /** The run picture of a repo the tick does not pump (no running epic, drain off), built and
   *  emitted WITHOUT side effects — like {@link snapshot}. Without it a superseded or ended epic's
   *  panel freezes on the last pump's status: "#39 in Arbeit" long after #39 finished. No forge
   *  call without an active epic; a paused one is assembled (a cached forge read). */
  private async refreshRunPicture(repoPath: string): Promise<void> {
    try {
      const { state } = await this.buildState(repoPath);
      this.emitStatus(
        this.toStatus(repoPath, state, this.presentGate(repoPath, computeNext(state))),
      );
    } catch (err) {
      console.warn(`[drain] run-picture refresh failed for ${repoPath}:`, err);
    }
  }

  /** Periodic sweep (~30s): catches newly-labeled issues + resumed usage windows. */
  async tick(): Promise<void> {
    this.landingPrs.beginTick();
    // #4025: first, so a claim a killed process stamped is free before this tick's pumps.
    await this.reconcilePendingClaims();
    const epicChildRepos = this.reposWithEpicChildInFlight();
    for (const repoPath of this.deps.repos()) {
      // #1401: backfill missed epic-integration rows BEFORE the pump so a stalled epic
      // completes (and opens its landing PR) in this same tick. UNGATED by the drain toggle,
      // like its neighbors; internally throttled + no-op without an active epic.
      try {
        await this.reconcileEpicIntegrations(repoPath);
      } catch (err) {
        console.warn(`[drain] epic reconcile failed for ${repoPath}:`, err);
      }
      // #3957: land the epic's children that ran on another machine. After reconcile (a child
      // merged there by hand is already recorded), before the cadence rebase, which then finds the
      // epic quiescent and refreshes a stale base in this same tick. Self-guarding, never throws.
      await this.retireRemoteEpicChildrenForRepo(repoPath);
      // #3016: ask the machines that ran integrated children to settle their sessions. Not awaited:
      // a slow machine must not hold up this tick; its answer lands in the next status.
      this.settleRemoteEpicChildrenForRepo(repoPath);
      // #1664: pre-warm the epic landing PR as an early draft (opt-in). Placed AFTER reconcile so a
      // child integrated earlier this tick is already in listEpicIntegratedDetails. Flag-gated +
      // running-only + GitHub-only; its draft read is the landing passes' shared one (#2873), so a
      // settled open draft is re-read only when the PR fingerprint moves or every 15 min, a draft
      // with running CI once per tick. UNGATED by drain, like its neighbors.
      // #2069: link child PRs into the epic's stack. Placed AFTER reconcile (so a child integrated
      // earlier this tick is already out of the live set) and BEFORE the pump, so a stack composed
      // now is visible to this tick's spawn decisions. Flag-gated + running-only + throttled →
      // zero forge calls in steady state; self-guarding like its neighbours.
      // #3102: BEFORE composition, so a child just re-targeted off a landed predecessor's branch
      // can seed/extend a stack this same tick. Store-first → zero forge calls for repos with no
      // candidate; a candidate that cannot move is re-probed at most once a minute.
      await this.retargetDeadStackBasesForRepo(repoPath);
      await this.composeEpicStacksForRepo(repoPath);
      // #1841: rebase a running epic's integration branch onto the default branch in a quiescent
      // window (no child in flight). BEFORE the pump so a child spawned this tick is cut from the
      // rebased head. Throttled + GitHub-only + self-guarding.
      await this.cadenceRebaseEpicBranchForRepo(repoPath);
      await this.ensureDraftLandingPrForRepo(repoPath);
      // UNGATED landing-PR retry: runs for EVERY repo, BEFORE the pump gate, so a completed
      // epic's PR is opened/retried even in a repo with autoDrain off and no running epic.
      // DB-gated internally → zero forge calls in steady state.
      await this.ensureLandingPrsForRepo(repoPath);
      // #1071: rebase stuck (behind/conflicting) landing PRs back to landable BEFORE the
      // auto-land pass so a freshly-rebased PR can be landed in the same tick. Gated
      // internally (automation-engaged check + GitHub-only + DB-gate → zero forge calls in
      // steady state). UNGATED by drain, like its neighbors.
      await this.rebaseStuckLandingPrsForRepo(repoPath);
      // C: auto-rerun a red (flaky) landing PR's failed CI before the auto-land pass sees it —
      // GitHub-only, capped per head, never merges. UNGATED like the passes around it.
      await this.rerunRedLandingCiForRepo(repoPath);
      // #1044: opt-in auto-land of open landing PRs (gated internally on the repo's auto-merge
      // opt-in → zero forge calls when off). UNGATED by drain, like ensureLandingPrsForRepo.
      await this.autoLandLandingPrsForRepo(repoPath);
      // #2858: push landing-gate changes from the reads above (else a current snapshot, else the
      // shared TTL read) — LAST, so it sees every pass's read.
      await this.observeLandingGatesSafely(repoPath);
      const cfg = this.deps.store.getRepoConfig(repoPath);
      const er = this.deps.store.getEpicRun(repoPath);
      if (cfg.autoDrainEnabled || er?.status === "running") await this.pump(repoPath);
      else {
        // Switched off while it waited to start: it no longer holds a place in the queue.
        this.deps.startGate?.forgetStart(drainStartKey(repoPath));
        // #3016: an open remote settle keeps its repo's status current, and its end is published.
        if (
          this.owesRunPicture(repoPath, er, epicChildRepos) ||
          this.owesSettlePicture(repoPath) ||
          this.owesConfigFetchPicture(repoPath)
        )
          await this.refreshRunPicture(repoPath);
      }
      // #4025: after the pump, which recorded this repo's orphan-blocked epic children.
      await this.autoReleaseEpicClaims(repoPath);
    }
  }

  /** {@link observeLandingGatesForRepo}, never throwing. */
  private async observeLandingGatesSafely(repoPath: string): Promise<void> {
    try {
      await this.observeLandingGatesForRepo(repoPath);
    } catch (err) {
      console.warn(`[drain] landing-gate observation failed for ${repoPath}:`, err);
    }
  }

  /** #2858: push each open landing row of `repoPath` whose gate moved since the last push, so
   *  clients need not poll GET /api/epics/completed. Reads via {@link observedLandingPr}; a row
   *  with nothing to read keeps its last pushed state. */
  private async observeLandingGatesForRepo(repoPath: string): Promise<void> {
    if (!this.deps.emitLandingGate) return;
    const open = completedEpicRows(this.deps.store, repoPath).filter(
      (r) => r.landingState === "open",
    );
    const parents = new Set(open.map((r) => r.parentIssueNumber));
    const forge = this.deps.resolveForge(repoPath);
    if (forge && open.length > 0)
      await enrichLandingEpics(
        open,
        storeEnrichDeps(
          this.deps.store,
          () => forge,
          (repo, branch) => this.observedLandingPr(repo, forge, branch),
          this.now(),
        ),
      );
    // A row whose read was missing or failed carries no gate fields: nothing to compare.
    const observed = open.filter((r) => r.landingChecks !== undefined).map(publicCompletedEpic);
    this.landingGates.observe(repoPath, parents, observed);
  }

  /** The landing PR's state as this tick already knows it: the passes' shared read, else the
   *  current open-PR snapshot's row — no forge call. Only a landing neither covers falls back to
   *  the shared TTL read ({@link DrainDeps.landingPrFallback}). Rejects when nothing is available,
   *  or when the PR was opened this tick (every source may predate the open). */
  private observedLandingPr(repoPath: string, forge: GitForge, branch: string): Promise<PrStatus> {
    if (this.landingPrs.openedThisTick(repoPath, branch))
      return Promise.reject(new Error("landing PR opened this tick"));
    const read = this.landingPrs.tickRead(repoPath, branch);
    if (read) return read;
    const snap = forge.isFork
      ? undefined
      : this.deps.openPrSnapshot?.peekCurrent(forge)?.value.statuses.get(branch);
    if (snap) return Promise.resolve(snap);
    return (
      this.deps.landingPrFallback?.(repoPath, forge, branch) ??
      Promise.reject(new Error("no landing PR read this tick"))
    );
  }

  /** #2858: the landing row last pushed as `epic:landing-gate` (what connected clients hold), or
   *  null. GET /api/epics/completed seeds from it so the two never disagree. */
  pushedLandingGate(repoPath: string, parentIssueNumber: number): CompletedEpic | null {
    return this.landingGates.pushed(repoPath, parentIssueNumber) ?? null;
  }

  /** Client bootstrap: a status per drain-enabled, epic-active or winding-down repo, WITHOUT
   *  applying side effects (no spawn/retire). A repo with the drain off and no active epic is
   *  included when claim diagnostics or a winding-down epic needs operator attention. */
  async snapshot(): Promise<DrainStatus[]> {
    const out: DrainStatus[] = [];
    const epicChildRepos = this.reposWithEpicChildInFlight();
    for (const repoPath of this.deps.repos()) {
      const cfg = this.deps.store.getRepoConfig(repoPath);
      const er = this.deps.store.getEpicRun(repoPath);
      if (
        !cfg.autoDrainEnabled &&
        !(er?.status === "running" || er?.status === "paused") &&
        !epicChildRepos.has(repoPath) &&
        !(await this.claimDiagnostics(repoPath)).length &&
        !this.claimListingFailed.has(repoPath) &&
        !this.deps.configFetchFailure?.(repoPath)
      )
        continue;
      const { state } = await this.buildState(repoPath);
      out.push(this.toStatus(repoPath, state, this.presentGate(repoPath, computeNext(state))));
    }
    return out;
  }

  /** Repos where a non-archived auto session is still working for some epic. One `list()` for
   *  all repos: it hydrates every session, so asking per repo is O(repos × sessions) on the
   *  event loop. */
  private reposWithEpicChildInFlight(): Set<string> {
    return new Set(
      this.deps.store
        .list()
        .filter((s) => s.auto && s.status !== "archived" && sessionEpicParent(s) != null)
        .map((s) => s.repoPath),
    );
  }

  /** The actual backlog issues behind {@link DrainStatus.queued}: the not-yet-
   *  mapped candidates, in drain order (priority-first per selectCandidates).
   *  No side effects. Empty for drain-disabled repos (buildState yields no
   *  candidates there; claim diagnosis can still read the forge). */
  async queue(repoPath: string): Promise<QueuedItem[]> {
    const { state } = await this.buildState(repoPath);
    return state.candidates
      .filter((c) => !state.mappedIssueNumbers.has(c.number))
      .map((c) => ({ number: c.number, title: c.title, url: c.url }));
  }
}

/** The execution effort (#3434) a drain spawn carries: the repo override, else the global
 *  default; "default" → null (no switch). create() drops it when the plan gate is off. */
function drainExecutionEffort(repoSetting: string | undefined): string | null {
  return drainSpawnEffort(resolveDefaultEffortSetting(repoSetting, config.defaultExecutionEffort));
}
