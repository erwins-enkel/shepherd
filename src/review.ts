import { isAutomationQuiet } from "./schedule-pause";
import { admitRoleCapacity } from "./codex-capacity";
import { existsSync, readFileSync } from "node:fs";
import { prepareReviewerTaskPrompt } from "./task-prompt-file";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { SessionStore } from "./store";
import { agentsHoldingName, withLazyTabLabels, type HerdrDriver, type HerdrAgent } from "./herdr";
import type { WorktreeMgr } from "./worktree";
import type { GitForge, GitState, PrStatus } from "./forge/types";
import { CRITIC_REVIEW_MARKER, AUTHOR_RESPONSE_MARKER } from "./forge/types";
import type {
  ReviewVerdict,
  ReviewSummaryCode,
  ReviewerEnv,
  Session,
  ReviewerSpawnRow,
  SpawnNoticeReason,
  AgentProvider,
} from "./types";
import type { RoleEnvironment } from "./default-model";
import { buildTransientAgentArgv } from "./transient-agent-argv";
import { CODEX_ROLE_OUTPUT_SCHEMAS } from "./codex-role-output-schema";
import { apiKeyFailClosed } from "./spawn-auth";
import { type SessionUsage } from "./usage";
import {
  createCodexRolloutResolver,
  reviewerActivitySummary,
  reviewerUsage,
  type CodexRolloutResolver,
} from "./codex-activity";
import { checksCleared } from "./checks-gate";
import { failingChecks } from "./ci-steer";
import { stewardDefers } from "./forge/claude-ship";
import { isRateLimitError } from "./forge/rate-limit";
import { isDefiniteConflict } from "./pr-conflict";
import { stuckOnPrompt } from "./critic-stuck";
import type { BlockShape } from "./blocked";
import { isSpawnAlive, decideVerdictAction, STARTUP_GRACE_MS } from "./json-tolerant";
import type { VerdictAction, VerdictRead } from "./json-tolerant";
import {
  reviewPrompt,
  defaultReadVerdict,
  defaultComputePatchId,
  defaultCollectBaseDelta,
  defaultReadReviewPolicy,
  defaultHasCommit,
  scopeFindings,
  effectiveRound,
  isLateRound,
  buildVerdictCore,
  normalizePlanDrift,
  normalizePlanDriftNote,
  shouldSkipForPatchId,
  headSuperseded,
  captureUsage,
  reapRun,
  VERDICT_FILE,
  VERDICT_BODY_FILE,
  type RawVerdict,
  type EpicBaseDelta,
  type EpicContext,
} from "./critic-core";
import { ReviewerRuns } from "./reviewer-runs";
import type { TaskAmendment } from "./task-amendments";
import { planProvenance, type PlanProvenance } from "./plan-provenance";
import { scrubStaleVerdictArtifacts } from "./codex-last-message";
// Generic secret-redactor for a bounded diagnostic string, despite the recap-flavoured name — the
// critic's pane tail gets the same treatment before it reaches the log.
import { sanitizeRecapFailureDetail } from "./recap";
import { isEpicChild } from "./epic-branch";
import {
  resolveAuxPatch,
  assembleAuxSpawn,
  type MembraneSeams,
  type SpawnRefusal,
  type AuxPatch,
} from "./spawn-membrane";
import type { PluginSpawnAborted } from "./plugins/types";
import { spawnBudget, type SpawnAssembler } from "./spawn-budget";
import { redactSecretText } from "./redact";
import { OversizedArgvError } from "./argv-limit";
import {
  fitAssembledPrompt,
  planUsefulFloor,
  describeClamps,
  type ClampRecord,
  type ClampSpec,
  type FitResult,
} from "./prompt-fit";
import { sessionIssue } from "./target-repo";
import { backoffDelay } from "./async";

// Session-agnostic critic helpers live in ./critic-core (the standalone PR critic reuses
// them). Re-exported here so existing importers (and tests) keep their paths.
export { reviewPrompt, defaultComputePatchId, scopeFindings };

/** Outcome of a consider()/forceReview() call: a critic was spawned, the run was declined
 *  (preconditions unmet / dedup / ceiling / race guard), or begin() bailed before spawning. */
export type ReviewOutcome = "started" | "skipped" | "error";

/** #1763: the base the critic reviews against is the PR's REAL target (the poller's `baseRefName`),
 *  matching the UI diff endpoints + recap (resolveDiffBase), so it sees what the PR's "Files
 *  changed" shows; `session.baseBranch` only when the GitState lacks it (old cached payload / forge
 *  without it). The epic block's base is set only when the PR actually targets the session's epic
 *  base: a child whose PR targets another branch (ignored epicBaseDirective) gets a plain review vs
 *  that branch — block and diff stay consistent; the drain's base-mismatch gate parks it. */
function reviewBases(
  session: Session,
  git: GitState,
): { reviewBase: string; epicBase: string | null } {
  const reviewBase = git.baseRefName || session.baseBranch;
  const epicBase =
    isEpicChild(session) && reviewBase === session.baseBranch ? session.baseBranch : null;
  return { reviewBase, epicBase };
}

/** Agent-facing steer that carries critic findings into the task PTY. NOT i18n'd.
 *
 *  `epicBase` (issue #1757): epic children are deliberately never rebased onto their moving
 *  integration branch, so the CHILD's own worktree is missing the sibling work that has merged into
 *  the base — exactly like the critic's was. The critic can now ground a finding in that base code;
 *  without this note the agent receiving the finding would be unable to SEE the code it names (and
 *  would "fix" it against a tree that lacks it). So tell it where the base is. */
function steerText(
  findings: string[],
  prNumber: number,
  epicBase: string | null,
  ciFailure: string | null = null,
): string {
  const lines = [
    "The PR critic reviewed your latest push. These are the BLOCKING points — address each in this PR:",
    "",
    ...findings.map((f, i) => `${i + 1}. ${f}`),
    "",
    // #1948/#2165: the critic declares non-blocking points as `nit`-severity findings, which the
    // server renders into the posted review's `Nits (non-blocking):` section — they are NOT in the
    // list above. Say so, or an agent that reads the posted review will treat those as required
    // work and re-push for them, reintroducing through the body the churn severity exists to stop.
    "The `Nits (non-blocking):` section of the posted review is OPTIONAL — it is not part of this list and does not need a fix or a reply.",
    "",
  ];
  // #3426: CI failed on the same head the critic reviewed — one steer carries both, so the agent
  // fixes them in a single push instead of a CI round and a review round.
  if (ciFailure) {
    lines.push(
      `CI is ALSO failing on this head: ${ciFailure}. Read the logs with \`gh run view <run-id> --log-failed\` and fix that root cause in the same push.`,
      "Don't watch the new run — Shepherd steers you when it finishes.",
      "",
    );
  }
  if (epicBase) {
    lines.push(
      `NOTE: this PR is an epic child based on \`${epicBase}\`, and your branch has NOT been rebased onto it.`,
      "Sibling work already merged into that base is NOT in your worktree, so a finding may refer to code you cannot see locally. Inspect the base with:",
      `  git fetch origin ${epicBase} && git diff --name-only HEAD...FETCH_HEAD   # what merged since you forked`,
      "  git show FETCH_HEAD:<path>                                              # read a file as it exists on the base",
      "",
    );
  }
  lines.push(
    "Fix what's valid. If you genuinely disagree with a point, don't silently skip it —",
    `post a brief note on the PR explaining your reasoning so the critic can weigh it, e.g.:`,
    `  gh pr comment ${prNumber} --body "${AUTHOR_RESPONSE_MARKER} <which finding + why it shouldn't change>"`,
    "Then commit & push so CI and the critic re-run.",
  );
  return lines.join("\n");
}

// Max auto-address steers per outstanding-findings streak, and the same ceiling for the
// consecutive-error counter. Surfaced on every verdict as `addressCap`, so the UI badge
// reads it off the payload instead of mirroring this number (which would silently drift
// if `deps.cap` ever varies per deployment).
const DEFAULT_CAP = 3;
// How long a delivered final round may run before the badge escalates from dimmed
// FINAL to orange STALLED on its own (covers an agent that abandons the last round
// without re-pushing). Surfaced per-verdict as `finalRoundTimeoutMs` so the UI reads
// the live value instead of mirroring this number.
const DEFAULT_FINAL_ROUND_TIMEOUT_MS = 15 * 60_000;
// How long the auto path waits before re-running a critic that failed TECHNICALLY (timeout,
// unparseable, exited, wedged, a start that never happened) on an unchanged head. Doubles per
// failure on that head: 2 min, then 4 min, … until the error budget (the live cap) is spent.
const ERROR_RETRY_BASE_MS = 2 * 60_000;

/** Failed dismissals of the critic's own GitHub block per head before Shepherd leaves it to the
 *  operator. */
const MAX_BLOCK_DISMISSALS = 3;

/** The verdict leaves the author nothing to fix, so the critic's earlier change request is resolved.
 *  A `commented` verdict can still carry findings that go back to the agent; that one doesn't. */
function resolvesCriticBlock(v: ReviewVerdict | null): boolean {
  return v?.decision === "commented" && v.findings.length === 0;
}

/**
 * THE retry rule for a technical critic failure — the only place that decides both whether the auto
 * path re-runs the critic on this head AND whether the operator is escalated to, from ONE live cap,
 * so the schedule and the stall signal can never disagree. Stamps `addressCap` and `autoRetryAt` on
 * `v` (whose `errorRound` the caller has already advanced) and returns whether this failure is the
 * one that spent the budget (crossing guard: a cap lowered between runs still fires once, a failure
 * past the cap does not re-fire). Substantive verdicts never reach here — only `error` rows are
 * scheduled, so critic findings are never released by a retry.
 */
function scheduleErrorRetry(
  v: ReviewVerdict,
  priorErrorRound: number,
  cap: number,
  now: number,
): boolean {
  v.addressCap = cap;
  v.autoRetryAt =
    v.errorRound < cap ? now + backoffDelay(v.errorRound, { baseMs: ERROR_RETRY_BASE_MS }) : null;
  return v.errorRound >= cap && priorErrorRound < cap;
}

/** Is `v` a technical critic failure whose scheduled same-head retry is due? A pre-spawn abort keeps
 *  its own re-attempt path (never settled at all) and a dismissed row is the operator's — neither is
 *  ever due here. */
function errorRetryDue(v: ReviewVerdict | null, now: number): boolean {
  return (
    v?.decision === "error" &&
    !v.spawnAborted &&
    !v.dismissed &&
    v.autoRetryAt != null &&
    now >= v.autoRetryAt
  );
}

export interface NoVerdictCause {
  code: ReviewSummaryCode;
  detail: string;
}

/** The spawn never started — a plugin `abortSpawn`, or a membrane that cannot launch the agent
 *  binary (#2111). A type predicate rather than an inline `||` so the caller narrows to `AuxPatch`
 *  on the other side of the guard. */
function unstarted(
  patch: AuxPatch | { aborted: PluginSpawnAborted } | { refused: SpawnRefusal },
): patch is { aborted: PluginSpawnAborted } | { refused: SpawnRefusal } {
  return "aborted" in patch || "refused" in patch;
}

/** Is this exact spawn-abort/refusal already on file for this head? Same decision, head, summary AND
 *  reason code ⇒ re-publishing would only churn the row and re-broadcast. */
function alreadySurfaced(
  prior: ReviewVerdict | null,
  headSha: string,
  summary: string,
  summaryCode: ReviewSummaryCode | null,
): boolean {
  return (
    prior?.decision === "error" &&
    prior.headSha === headSha &&
    prior.summary === summary &&
    (prior.summaryCode ?? null) === summaryCode
  );
}

/**
 * Classify WHY a run is finishing with no usable verdict. PURE — the single source of truth for
 * both halves of the diagnosis: the `detail` prose goes to the server log, the `code` rides on the
 * verdict as `summaryCode` and is rendered per-locale in the badge. Deriving both here is what
 * stops the log and the operator-facing reason from drifting apart.
 *
 * Order matters: an unparseable verdict wins outright — the critic DID write something, and that is
 * the more specific fact. Below it, a wedged pane outranks the deadline, because it is the only
 * cause that names something the operator can act on and would otherwise be reported as a plain
 * timeout (it is one, but "stuck on a dialog nobody can answer" is the useful half of that sentence).
 */
export function noVerdictCause(
  read: VerdictRead<RawVerdict>,
  elapsedMs: number,
  timeoutMs: number,
  stuck: BlockShape | null,
): NoVerdictCause {
  if (read.status === "unparseable")
    return {
      code: "no-verdict-unparseable",
      detail: "verdict file present but unparseable even after jsonrepair",
    };
  if (stuck)
    return {
      code: "no-verdict-blocked",
      detail: `critic wedged on an interactive ${stuck} prompt it cannot answer`,
    };
  if (Math.round(elapsedMs / 1000) >= Math.round(timeoutMs / 1000))
    return {
      code: "no-verdict-timeout",
      detail: "hard timeout — critic still had no verdict file at the deadline",
    };
  return { code: "no-verdict-exited", detail: "spawn exited without writing a verdict file" };
}

interface InFlight {
  sessionId: string;
  headSha: string;
  patchId: string; // fingerprint of this run's reviewed diff; persisted on the verdict for rebase-skip
  baseSha: string | null; // the concrete base the critic diffs against (== the fingerprint's base); null = total git failure
  files: string[]; // repo-relative paths in `git diff baseSha...HEAD`; drives the buildVerdict scope backstop
  epicBase: string | null; // the epic integration branch when this session is an epic child (#1757); else null — carried so the auto-address steer can point the agent at the base its worktree lacks
  prNumber: number;
  branch: string; // head branch, for the at-finalize live PR-state recheck (prStatus keys on it)
  repoPath: string;
  worktreePath: string;
  terminalId: string;
  criticSessionId: string; // the critic's claude session id → locates its transcript for live activity
  reviewerProvider: ReviewerEnv["provider"];
  reviewerModel: string | null;
  reviewerEffort: string | null;
  startedAt: number;
  priorRound: number; // auto-address steers already spent on this findings streak
  priorErrorRound: number; // consecutive critic error/timeout verdicts before this run (on priorHeadSha)
  priorHeadSha: string | null; // head the prior verdict was for — the error budget is per head
  priorStreakReviews: number; // critic reviews finalized on this streak before this run (bounds spawns at 2*cap)
  priorReviewedPatchIds: string[]; // patch-ids reviewed on this streak before this run (churn/revert dedup set)
  priorSeenNoteIds: string[]; // seen-note set carried in (before this run's fetch)
  seenNoteIds: string[]; // priorSeen + notes fed to THIS run's critic; only "consumed" on a real verdict
  /** The operator forced this run (forceReview), which bypasses the behind hold — so a later
   *  auto consider() on the still-behind PR must not tear it down either. */
  forced: boolean;
  /** #2155: an APPROVED PLAN block was in this run's prompt, so a plan-drift answer is meaningful.
   *  False ⇒ the critic had nothing to measure against and any drift it reports is discarded. */
  planShown: boolean;
  /** A late rework round with a usable baseline (see ReviewService.resolveBaselineHead): this run's
   *  NEW findings are demoted to nits at finalize. Fixed at begin() so the prompt the critic read
   *  and the rule applied to its verdict can never disagree. */
  demotionActive: boolean;
  /** RAW `readAsync(terminalId, "visible")` buffer from the previous tick — NOT the collapsed
   *  single-line `readPaneTail()` shape. Backs the unchanged-buffer half of the stuck-pane test,
   *  so it must be the same shape the detector classifies. */
  lastVisible?: string | null;
  /** #3426: set once finalize() has settled this run, BEFORE `onReviewing(false)` (which precedes
   *  the entry's drop) — from then on the run no longer holds the head's CI-fix steer. */
  ciReleased?: boolean;
  /** Set once the pane is confirmed wedged on an interactive prompt; drives the `blocked` cause. */
  stuckShape?: BlockShape | null;
  /** Raw bytes of the verdict file from the previous tick, recorded ONLY while it is unparseable.
   *  Two consecutive identical reads mean the critic has stopped writing (see resolveWait). */
  lastUnparseableRaw?: string;
  finalizing?: boolean;
  heldSince?: number | null; // operator hold (ReviewerRuns.setHeld)
}

/** The prior verdict's streak-accountability state, carried into a fresh run's InFlight (no
 *  prior → fresh defaults). Extracted from begin() so its per-field `??` defaults don't inflate
 *  that method's branch count past the complexity budget. */
type PriorStreakState = Pick<
  InFlight,
  | "priorRound"
  | "priorErrorRound"
  | "priorHeadSha"
  | "priorStreakReviews"
  | "priorReviewedPatchIds"
  | "priorSeenNoteIds"
>;
function priorStreakState(prior: ReviewVerdict | null): PriorStreakState {
  return {
    priorRound: prior?.addressRound ?? 0,
    priorErrorRound: prior?.errorRound ?? 0,
    priorHeadSha: prior?.headSha ?? null,
    priorStreakReviews: prior?.streakReviews ?? 0,
    priorReviewedPatchIds: prior?.reviewedPatchIds ?? [],
    priorSeenNoteIds: prior?.seenNoteIds ?? [],
  };
}

/** The plan text(s) one review shows the critic — see {@link ReviewService.resolvePlanContext}. */
interface PlanContext {
  /** What the review MEASURES against: the approved snapshot when a gate cleared one, else the
   *  working plan file. null when the session has no plan at all. */
  plan: string | null;
  /** The working file, set ONLY when it has been edited since approval (so it differs from `plan`).
   *  Shown as a second, separately labelled block — context for intent, never authorization. */
  current: string | null;
  /** Whether `plan` is the text a plan reviewer actually approved. */
  approved: boolean;
  /** Mirrors `reviewPrompt`'s own `planShown` gate: the prompt asks for a plan-drift measurement
   *  only when an APPROVED plan is in it. Resolved here rather than at the spawn site so the two
   *  can't drift — finalize reads `planDrift` off this same flag. */
  planShown: boolean;
  /** #3518: who wrote what in `plan`, from the server-written revisions. Null without operator edits. */
  provenance: PlanProvenance | null;
}

/** The blocks the argv-budget ladder varies between compositions of the critic prompt. An object
 *  rather than positional parameters: five of them now vary, and two are boolean flags that would
 *  be trivially transposable at a call site. */
interface ComposeVars {
  plan: string | null;
  planClamped: boolean;
  planCurrent: string | null;
  planCurrentClamped: boolean;
  reviewPolicy: string | null;
}

export interface ReviewServiceDeps extends MembraneSeams {
  /** #4172: the server runs {@link ReviewService.recoverAtBoot} later in boot. True ⇒ the service
   *  starts with that recovery pending, so every `consider()` before it finishes is deferred. */
  bootRecovery?: boolean;
  store: Pick<
    SessionStore,
    | "getRepoConfig"
    | "getPlanGate"
    | "listPlanRevisions"
    | "listActiveTaskAmendments"
    | "getReview"
    | "putReview"
    | "bumpReviewHead"
    | "dropReview"
    | "snapshotReviews"
    | "addSignal"
    | "recordReviewerSpawn"
    | "completeReviewerSpawn"
    | "setReviewerSpawnOutcome"
    | "setReviewerSpawnProviderSessionId"
    | "listReviewerSpawns"
    | "putSpawnNotice"
    | "getSpawnNotice"
    | "clearSpawnNotice"
    | "get"
  >;
  // `readAsync` now serves TWO callers: the diagnostics-only no-verdict pane tail, and detectStuck,
  // which drives a CONTROL-FLOW decision (finalize a wedged pane early instead of waiting out the
  // deadline). Both reads are guarded, so an injected fake may still omit it — but be aware that
  // omitting it silently disables the stuck-pane fail-fast, which then only degrades to today's
  // wait-for-the-deadline behavior. Tests exercising that layer MUST provide it.
  herdr: Pick<
    HerdrDriver,
    "start" | "stop" | "listAsync" | "tabsAsync" | "closeTab" | "paneForegroundProcs" | "readAsync"
  >;
  worktree: Pick<WorktreeMgr, "createDetached" | "remove" | "gitCommonDir">;
  resolveForge: (repoPath: string) => GitForge | null;
  /** Broadcast a session's review state. `null` means the verdict row was DELETED (#1790: an
   *  error verdict that a merged/closed PR made moot) — the client store treats a null review as
   *  a removal, and every server-side `session:review` consumer re-reads the store from the id. */
  onChange: (id: string, verdict: ReviewVerdict | null) => void;
  /** #1944: broadcast a spawn-notice change. Separate from `onChange`, which carries a verdict — a
   *  clamp or refusal must never synthesize one (it would wipe in-flight findings). */
  onSpawnNotice?: (id: string) => void;
  /** Whether a rebase actor (autopilot / the merge train) will steer this session's PR once it
   *  shows behind. Only then is the critic held while the PR is behind; absent = never hold. */
  rebasesWhenBehind?: (s: Session) => boolean;
  /** Fired when a critic run starts (true) and when it ends (false) for a session. The start
   *  transition carries the exact environment captured for that spawn; end omits it. */
  onReviewing?: (id: string, reviewing: boolean, env?: ReviewerEnv) => void;
  /** Fired when the operator holds (true) or releases (false) an in-flight critic run. */
  onHeld?: (id: string, held: boolean) => void;
  /** True while the session's agent still runs a background shell (e.g. `git push` running
   *  pre-push gates) although it reads idle — its turn isn't really over, so a pending-CI head
   *  isn't reviewed yet. Omitted → never busy. */
  isBackgroundBusy?: (id: string) => boolean;
  /** #3426: a findings steer just carried this head's CI failure too (one combined steer), so
   *  the CI-fix steerers must treat that head's red CI as delivered. */
  onCiSteered?: (sessionId: string, headSha: string) => void;
  /** Re-read the session's PR now: the critic's old change request was just dismissed, so the
   *  cached merge state is out of date. */
  refreshPr?: (sessionId: string) => Promise<void>;
  /**
   * Fired each tick a critic is still running, with its latest *meaningful* tool-use
   * summary (e.g. "$ git diff", "read review.ts") — surfaced live in the UI badge
   * tooltip so the operator can see what the critic is doing, not just that it's busy.
   * Only fired when a summary is available; the run-ended (onReviewing false) signal
   * clears it client-side.
   */
  onActivity?: (id: string, summary: string) => void;
  /**
   * Steer critic findings into a session's live PTY (typically SessionService.reply).
   * Returns false (or throws — both treated as not-delivered) when the steer can't
   * land; only a true return advances the round. Absent → the auto-address loop is
   * disabled regardless of per-repo config.
   */
  autoAddress?: (sessionId: string, text: string) => Promise<boolean>;
  /**
   * Max auto-address rounds before escalating to the human (default 3). Pass a thunk to
   * read a live, UI-configurable value per-use — the cap is resolved on every read so a
   * settings change takes effect on the next critic run without a restart.
   */
  cap?: number | (() => number);
  // optional environment thunk for the critic (CLI + model, read per spawn → live settings)
  env?: () => RoleEnvironment;
  now?: () => number;
  timeoutMs?: number; // give up waiting on the verdict file
  /** default: `existsSync` — whether a reviewer's disposable worktree is still on disk.
   *  reapOrphans() uses it to tell a true restart-orphan (worktree survives) from an
   *  already-finalized review (finalize reaps the worktree). */
  worktreeExists?: (p: string) => boolean;
  /** Injectable verdict reader (default: read VERDICT_FILE from the worktree). 3-way result so
   *  tick() can fail fast on a present-but-unparseable verdict and gate a repaired parse on the
   *  critic spawn having finished. */
  readVerdict?: (worktreePath: string, spawnSessionId?: string) => VerdictRead<RawVerdict>;
  /** Injectable content fingerprint of `git diff base...HEAD` in the worktree (default:
   *  real `git patch-id`). Returns the patch-id (null when there's no diff or git fails →
   *  never skips), the concrete base SHA it fetched-and-diffed (null on a total git failure →
   *  prompt falls back to the local base, backstop is skipped), and the changed-file set (the
   *  same fresh base feeds the buildVerdict scope backstop). */
  computePatchId?: (
    worktreePath: string,
    base: string,
    repoPath?: string,
  ) => Promise<{ patchId: string | null; baseSha: string | null; files: string[] }>;
  /** Injectable collector of the sibling work an epic child's tree is missing (default: real
   *  read-only git). Called ONLY for an epic child with a resolved baseSha; null on any git
   *  failure → the epic block degrades to telling the critic to run the commands itself. */
  collectBaseDelta?: (
    worktreePath: string,
    baseSha: string,
    repoPath?: string,
  ) => Promise<EpicBaseDelta | null>;
  /** Injectable reader for the critic's latest tool-use summary (default: parse its JSONL transcript
   *  via readActivitySignal for claude, or resolve its Codex rollout for codex). null = no parseable
   *  activity yet. */
  readActivity?: (
    worktreePath: string,
    criticSessionId: string,
    provider: AgentProvider | null,
  ) => string | null;
  /** Injectable per-service Codex rollout resolver (backoff + positive cache, keyed by critic
   *  session id). Default: a fresh {@link createCodexRolloutResolver}. */
  codexResolver?: CodexRolloutResolver;
  /** Injectable reader of a finished reviewer's token totals from its transcript (default:
   *  readSessionUsage for claude, or parse the resolved Codex rollout for codex). null = transcript
   *  unresolved/unreadable → the row's token totals stay NULL (unknown), NOT zero. */
  readUsage?: (
    worktreePath: string,
    criticSessionId: string,
    provider: AgentProvider | null,
    model: string | null,
  ) => Promise<SessionUsage | null>;
  /** Injectable reader for the session's WORKING `.shepherd-plan.md` (#1812 finding A; default
   *  reads it from the LIVE session worktree). null when no plan was written. Fed to the critic as
   *  UNTRUSTED intent-context. Whether that text was ever APPROVED is decided from `plan_gates`,
   *  not from this file — see {@link ReviewService.resolvePlanContext}. MUST read from
   *  `session.worktreePath`, NOT the critic's detached worktree — the plan file is git-excluded,
   *  so it can never exist in a fresh head checkout. */
  readPlan?: (worktreePath: string) => string | null;
  /** Injectable reader for the repo's `REVIEW.md` review policy (#2154; default reads it from the
   *  BASE COMMIT via read-only git). null when the repo has no policy on that base. MUST read the
   *  base object, NOT the worktree — the worktree is the UNTRUSTED PR head, and the policy rides the
   *  prompt unfenced (see defaultReadReviewPolicy). */
  readReviewPolicy?: (
    worktreePath: string,
    baseSha: string,
    repoPath?: string,
  ) => Promise<string | null>;
  /** Injectable "does `sha` resolve to a commit in the critic worktree?" check (default: read-only
   *  `git cat-file -e`). Gates the late-round demotion: a baseline head the critic cannot diff
   *  against is no baseline. False on any failure. */
  hasCommit?: (worktreePath: string, sha: string, repoPath?: string) => Promise<boolean>;
}

/** A PR no critic can act on any more: it merged, or it was closed unmerged. Either way the
 *  code under review either landed or never will, so there is no review left to run and no
 *  merge left to gate (#1790). */
export function isTerminalPr(git: GitState): boolean {
  return git.state === "merged" || git.state === "closed";
}

/** Why consider() must not run a critic on this PR — and stop one already running.
 *  - "terminal" (#1790): the PR merged/closed → retire the critic. Checked BEFORE consider()'s
 *    open gate so every caller — the `session:git` subscription, the boot reconcile,
 *    forceReview — reaches the cleanup by this one path.
 *  - "behind": the PR is about to be rebased (autopilot / the merge train steer it as soon as it
 *    shows behind, or as soon as it has a definite conflict), so reviewing this head is wasted
 *    spend. The head is never marked reviewed, so the rebased head is considered normally. Only
 *    when a rebase actor exists (rebaseActor) — otherwise nothing would rebase it and the critic
 *    keeps reviewing. `force` (the operator's re-review) bypasses it. The conflict arm (#3426) used
 *    to come free with the CI-green gate: no CI runs on a conflicting PR. */
function holdReason(
  git: GitState,
  force: boolean,
  rebaseActor: () => boolean,
): "terminal" | "behind" | null {
  if (isTerminalPr(git)) return "terminal";
  const stale = git.mergeStateStatus === "behind" || isDefiniteConflict(git);
  return !force && stale && rebaseActor() ? "behind" : null;
}

export class ReviewService extends ReviewerRuns<InFlight> {
  // `inflight` / `starting` live on ReviewerRuns. `starting` matters here because begin() awaits a
  // gh fetch on the re-review path: it claims the slot across that await — without it, a second
  // session:git event would pass the inflight guard and double-spawn, orphaning the first run's
  // worktree + terminal.
  // Head SHA of the run the operator cancelled, per session: a non-force consider() at the SAME head
  // stays skipped (headAlreadySettled) so the cancelled review doesn't auto-restart; a new head or a
  // force re-runs it.
  private cancelledHeads = new Map<string, string>();
  // Dismissal attempts for the critic's own GitHub block, per session and head. In memory only: a
  // restart grants a fresh budget.
  private blockDismissals = new Map<string, { head: string; failures: number; done: boolean }>();
  // Sessions whose `starting` claim belongs to an operator-forced run (see operatorForced).
  private forcedStarting = new Set<string>();
  // retryErroredReviews() re-entrancy guard: a slow begin() must not let the next minute's sweep
  // overlap it.
  private sweeping = false;
  // #4172: boot recovery (reapOrphans) is pending or running. A critic started in that window can be
  // resolved by reapOrphans' name-first squatter lookup ("review TASK-<n>") and closed, so consider()
  // defers instead: session id → latest deferred GitState + whether any deferred call was forced.
  // recoverAtBoot() replays each once recovery ends.
  private recovering: boolean;
  private bootDeferred = new Map<string, { git: GitState; force: boolean }>();
  private now: () => number;
  private timeoutMs: number;
  // Resolve the cap on every read so a live config thunk (UI setting) takes effect on the
  // next critic run. A plain number or absent dep collapses to a constant thunk.
  private capFn: () => number;
  private get cap(): number {
    return this.capFn();
  }
  private readVerdict: (worktreePath: string, spawnSessionId?: string) => VerdictRead<RawVerdict>;
  private computePatchId: (
    worktreePath: string,
    base: string,
    repoPath?: string,
  ) => Promise<{ patchId: string | null; baseSha: string | null; files: string[] }>;
  private collectBaseDelta: (
    worktreePath: string,
    baseSha: string,
    repoPath?: string,
  ) => Promise<EpicBaseDelta | null>;
  private readActivity: (
    worktreePath: string,
    criticSessionId: string,
    provider: AgentProvider | null,
  ) => string | null;
  private codexResolver: CodexRolloutResolver;
  private readUsage: (
    worktreePath: string,
    criticSessionId: string,
    provider: AgentProvider | null,
    model: string | null,
  ) => Promise<SessionUsage | null>;
  private readPlan: (worktreePath: string) => string | null;
  private readReviewPolicy: (
    worktreePath: string,
    baseSha: string,
    repoPath?: string,
  ) => Promise<string | null>;
  private worktreeExists: (p: string) => boolean;
  private hasCommit: (worktreePath: string, sha: string, repoPath?: string) => Promise<boolean>;

  constructor(private deps: ReviewServiceDeps) {
    super();
    this.recovering = deps.bootRecovery === true;
    this.now = deps.now ?? Date.now;
    this.timeoutMs = deps.timeoutMs ?? 10 * 60 * 1000;
    // capture into a const so the constant-thunk closure keeps the narrowed type.
    const cap = deps.cap;
    this.capFn = typeof cap === "function" ? cap : () => cap ?? DEFAULT_CAP;
    this.readVerdict = deps.readVerdict ?? defaultReadVerdict;
    this.computePatchId = deps.computePatchId ?? defaultComputePatchId;
    this.collectBaseDelta = deps.collectBaseDelta ?? defaultCollectBaseDelta;
    this.codexResolver =
      deps.codexResolver ??
      createCodexRolloutResolver((id, rid) =>
        deps.store.setReviewerSpawnProviderSessionId(id, rid),
      );
    this.readActivity =
      deps.readActivity ??
      ((wt, id, provider) => reviewerActivitySummary(wt, id, provider, this.codexResolver));
    this.readUsage =
      deps.readUsage ??
      ((wt, id, provider, model) => reviewerUsage(wt, id, provider, model, this.codexResolver));
    this.readPlan = deps.readPlan ?? defaultReadPlan;
    this.readReviewPolicy = deps.readReviewPolicy ?? defaultReadReviewPolicy;
    this.worktreeExists = deps.worktreeExists ?? existsSync;
    this.hasCommit = deps.hasCommit ?? defaultHasCommit;
  }

  /** Decide whether `git` warrants a fresh critic run for `session`, and start one. With
   *  `opts.force` (the operator's manual re-review via forceReview) the same-head dedup,
   *  the spawn ceiling, the patch-id churn-skip and the push debounce are bypassed — but the hard
   *  preconditions (PR open + critic enabled + not already running) still gate.
   *
   *  #3426: the critic reviews a new head in parallel with CI rather than after it goes green.
   *  The debounce CI-green used to give for free (a second push mid-review discards the verdict
   *  as superseded) is now the agent coming to rest: a head is reviewed once the task agent has
   *  finished its turn — or, as the backstop for an agent that never rests, once CI clears. */
  async consider(
    session: Session,
    git: GitState,
    opts?: { force?: boolean },
  ): Promise<ReviewOutcome> {
    if (this.deferDuringRecovery(session.id, git, opts?.force === true)) return "skipped"; // replayed after boot recovery
    return this.considerNow(session, git, opts);
  }

  /** {@link consider} once boot recovery is over. */
  private async considerNow(
    session: Session,
    git: GitState,
    opts?: { force?: boolean },
  ): Promise<ReviewOutcome> {
    const force = opts?.force === true;
    if (!force && isAutomationQuiet(session)) return "skipped"; // shelved: no auto critic
    // Synchronous predicate: the common (no-hold) path must reach the `starting` claim below
    // without yielding, or a concurrent forget() would land before it.
    const hold = holdReason(git, force, () => this.deps.rebasesWhenBehind?.(session) ?? false);
    if (hold) return this.applyHold(session, hold);
    if (!this.reviewable(session, git, force)) return "skipped";
    if (this.inflight.has(session.id) || this.starting.has(session.id)) return "skipped"; // in flight / mid-spawn
    const prior = this.deps.store.getReview(session.id);
    // Head already reviewed → skip. EXCEPT a spawn-abort row: the critic never ran (e.g. the pool
    // had no usable account), so the head is NOT reviewed — re-attempt it every poll (cheap: a
    // still-cold pool aborts again pre-spawn) so the review self-heals once the pool warms.
    if (!force && this.headAlreadySettled(session.id, prior, git.headSha)) return "skipped";
    // Per-streak spawn ceiling: review token spend is unbounded otherwise (consider() would
    // spawn a critic on every new head forever). Cap *findings-bearing* reviews per
    // outstanding-findings streak at 2*cap (the live cap, derived inline — a persisted
    // spawnCap field would be dead weight nothing reads). Bail BEFORE allocating the probe
    // worktree so even that is saved.
    //
    // STRICT for findings reviews, APPROXIMATE for total spawns. streakReviews increments
    // only on a findings verdict and an error/timeout verdict preserves it while carrying
    // findings=[] (it earns no progress) — so an error verdict can never itself reach the
    // ceiling (reaching it needs a findings verdict, which then blocks the next spawn), and
    // it never trips this gate's findings>0 leg. Net: findings-bearing reviews are hard-capped
    // at 2*cap, but a critic flapping on *timeouts* keeps re-spawning on each new head. That
    // error churn is deliberately governed by the separate PER-HEAD errorRound budget
    // (scheduleErrorRetry: at most cap attempts per head, then a stall signal), NOT this ceiling:
    // a transient timeout must neither be charged against the findings budget nor permanently halt
    // review. So total critic spawns can exceed 2*cap while errors interleave — bounded per head by
    // errorRound + the human it escalates to, not by this gate.
    //
    // RE-ENGAGEMENT CLIFF: a PR paused one round short of clean stays paused on the AUTO path.
    // Crossing the ceiling halts only auto re-spawns; once paused, the only resume paths are a
    // human archiving the session (forget() → dropReview clears the row, resetting the streak)
    // or an operator manually re-engaging via forceReview (which resets the streak as hygiene so
    // the next auto consider() re-engages too). `force` here is that manual path bypassing the
    // ceiling for one run.
    if (!force && prior && prior.findings.length > 0 && prior.streakReviews >= 2 * this.cap)
      return "skipped";
    // Claim the slot synchronously, BEFORE begin()'s await, so a concurrent consider bails.
    this.claimStart(session.id, force);
    try {
      // #2175: `git` is the poller's CACHED snapshot (up to a full idle sweep old), so a push can
      // have landed since it was taken — the critic would then review superseded code and steer a
      // findings round the author has already fixed. Re-read the live head and decline; the next
      // poll picks the new head up normally. Deliberately INSIDE the claim: this
      // await must not open a window for a second consider()/forceReview() to reach begin().
      if (!(await this.beginCurrentReview(session, git, force))) return "skipped";
    } finally {
      this.releaseStart(session.id);
    }
    // begin() populates `inflight` only when it actually spawned a critic; its silent early
    // returns (worktree/spawn fail, api-key-mode-without-key, post-await `starting` tombstone,
    // or a non-force rebaseSkip churn-skip) leave it unset → "error". The auto caller ignores
    // this return, so the non-force churn-skip "error" is irrelevant there; it's authoritative
    // only for the manual/force path.
    return this.inflight.has(session.id) ? "started" : "error";
  }

  /** #4172: while boot recovery is pending, record the call for {@link recoverAtBoot} to replay and
   *  tell the caller to stop. The latest GitState wins; a forced call keeps the replay forced. */
  private deferDuringRecovery(sessionId: string, git: GitState, force: boolean): boolean {
    if (!this.recovering) return false;
    this.bootDeferred.set(sessionId, {
      git,
      force: force || this.bootDeferred.get(sessionId)?.force === true,
    });
    return true;
  }

  /** Hard preconditions + the push debounce: an open PR with a head and number, a branch, the
   *  critic on, and — unless forced — CI cleared or the agent at rest.
   *
   *  #4147 `claudeReviewSkipsCritic`: a Claude Code Review check on the head (any state) stands in
   *  for the critic, so no auto run. Without one yet, wait for CI to clear rather than for the
   *  agent to rest — that gives Code Review time to post its check before we spend a critic run. */
  private reviewable(
    session: Session,
    git: GitState,
    force: boolean,
  ): git is GitState & { headSha: string; number: number } {
    if (git.state !== "open" || !git.headSha || !git.number || !session.branch) return false;
    const cfg = this.deps.store.getRepoConfig(session.repoPath);
    if (!cfg.criticEnabled) return false;
    if (force) return true;
    const cleared = checksCleared(git.checks, git.noCi ?? false);
    if (cfg.claudeReviewSkipsCritic) return cleared && git.claudeShip?.codeReview === undefined;
    return cleared || this.resting(session);
  }

  /** The task agent has finished its turn: idle/done, with no background shell still running.
   *  `blocked` is not rest — an answer can resume it into another push. */
  private resting(s: Session): boolean {
    return (
      (s.status === "idle" || s.status === "done") && !(this.deps.isBackgroundBusy?.(s.id) ?? false)
    );
  }

  private async applyHold(session: Session, hold: "terminal" | "behind"): Promise<ReviewOutcome> {
    if (hold === "terminal") await this.settleTerminalPr(session);
    else if (!this.operatorForced(session.id)) await this.cancelRun(session.id);
    return "skipped";
  }

  private claimStart(sessionId: string, force: boolean): void {
    this.starting.add(sessionId);
    if (force) this.forcedStarting.add(sessionId);
  }

  private releaseStart(sessionId: string): void {
    this.starting.delete(sessionId);
    this.forcedStarting.delete(sessionId);
  }

  /** An operator-forced run (mid-startup or in flight) bypasses the behind hold for its lifetime —
   *  without this the next auto consider() on the still-behind PR would reap it mid-review. */
  private operatorForced(sessionId: string): boolean {
    return this.forcedStarting.has(sessionId) || this.inflight.get(sessionId)?.forced === true;
  }

  private async beginCurrentReview(
    session: Session,
    git: GitState,
    force: boolean,
  ): Promise<boolean> {
    if (await this.headMoved(session, git.headSha!)) return false;
    if (
      !(await admitRoleCapacity(this.deps, {
        owner: "review",
        key: `review:${session.id}`,
        target: session.id,
        fingerprint: git.headSha ?? undefined,
      }))
    )
      return false;
    await this.begin(session, git, force);
    return true;
  }

  protected captureRunUsage(f: InFlight): Promise<void> {
    return captureUsage(
      (wt, id) => this.readUsage(wt, id, f.reviewerProvider, f.reviewerModel),
      this.deps.store.completeReviewerSpawn.bind(this.deps.store),
      f.worktreePath,
      f.criticSessionId,
      this.now(),
      f.sessionId,
    );
  }

  /**
   * Retire the PR critic for a session whose PR reached a TERMINAL state (merged or closed).
   *
   * `consider()` used to just return "skipped" off the open/green gate, which left three things
   * behind: a critic mid-async-startup that still spawned after the merge, a running critic that
   * kept burning tokens on code that had already landed (the reported `REVIEWING 8/8`), and a
   * persisted verdict that only made sense while the PR was open (the reported sticky
   * `REVIEW ERR 5/5`). Nothing else cleared them before `forget()` at archive, so a finished task
   * could not read as complete.
   *
   * Idempotent — the boot reconcile and the live `session:git` edge both land here, and a second
   * observation emits nothing.
   */
  async settleTerminalPr(session: Session): Promise<void> {
    await this.cancelRun(session.id);
    this.retireTerminalVerdict(session.id);
  }

  /** Stop any critic for `sessionId` without touching its verdict — shared by a terminal PR
   *  (settleTerminalPr) and a behind PR (consider()'s behind hold). Idempotent. */
  private async cancelRun(sessionId: string): Promise<void> {
    // 1. Clear a mid-spawn claim. A begin() suspended in one of its gh fetches re-checks
    //    `starting` on resume and aborts at that tombstone — the same mechanism forget() uses —
    //    so a merge observed mid-startup can't still be followed by a fresh critic.
    this.starting.delete(sessionId);

    // 2. Cancel a live run, but NEVER steal one tick() already owns (`finalizing`): that single
    //    owner completes its own teardown, and finalizeErrorVerdict() already suppresses the
    //    now-moot error verdict it would otherwise persist. The claim + drop below are
    //    SYNCHRONOUS, before any await, so an overlapping tick() cannot pass its own `finalizing`
    //    guard and double-reap the same run.
    const f = this.inflight.get(sessionId);
    if (f && !f.finalizing) {
      f.finalizing = true;
      this.dropInflight(sessionId, f);
      this.deps.onReviewing?.(sessionId, false);
      // Best-effort cost attribution — mirrors finalize(). It also closes the reviewer_spawns row;
      // if the transcript is unreadable the row stays open and the boot sweep closes it with NULL
      // totals, exactly as it does for a finalize that raced the same way.
      await this.captureRunUsage(f);
      await reapRun(this.deps.herdr, this.deps.worktree, f.terminalId, f.worktreePath);
    }
  }

  /** Verdict hygiene for a terminal PR.
   *  - `error`: MOOT — there is no merge left to gate and no head left to re-review — so the row
   *    is DELETED and `onChange` carries `null` (the client store reads a null review as a
   *    removal). Without this a REVIEW ERR persisted while the PR was still open sticks until
   *    archive; finalizeErrorVerdict() only covers a verdict written after the PR went terminal.
   *  - `changes_requested`: real history, so it is KEPT — but marked `dismissed`, because
   *    `criticReworkActive` (attention-core) has no PR-state gate and `verdictStale` only demotes
   *    a verdict while the PR is OPEN. Left alone it would pin a merged session at Tier 1 forever.
   *    `dismissed` is the established lever for exactly this (it also stops attachReviewPush
   *    re-notifying); the decision, body, findings and round counters survive untouched.
   *  - clean / `commented`: nothing to retire.
   *  Both mutating branches are guarded, so re-entry is silent. */
  private retireTerminalVerdict(sessionId: string): void {
    const prior = this.deps.store.getReview(sessionId);
    if (!prior) return;
    if (prior.decision === "error") {
      this.deps.store.dropReview(sessionId);
      this.deps.onChange(sessionId, null);
      return;
    }
    if (prior.decision !== "changes_requested" || prior.dismissed) return;
    const dismissed = { ...prior, dismissed: true };
    this.deps.store.putReview(dismissed);
    this.deps.onChange(sessionId, dismissed);
  }

  /** Is the head we are about to review already superseded on the forge? One `prStatus` round-trip,
   *  trivial next to the critic run it guards, and only reached once every cheap gate has passed.
   *  Fails OPEN (see {@link headSuperseded}): no forge, or a forge that throws, spawns as before. */
  private async headMoved(session: Session, headSha: string): Promise<boolean> {
    const forge = this.deps.resolveForge(session.repoPath);
    if (!forge) return false;
    let live: PrStatus | undefined;
    try {
      live = await forge.prStatus(session.branch!);
    } catch (err) {
      console.warn(`[review] pre-spawn head recheck failed for ${session.id}:`, err);
      return false;
    }
    if (!headSuperseded(headSha, live)) return false;
    console.warn(
      `[review] skipping ${session.id}: head moved ${headSha} → ${live!.headSha} before the spawn`,
    );
    return true;
  }

  private async begin(session: Session, git: GitState, force: boolean): Promise<void> {
    // The prior verdict (an earlier head — consider() never re-reviews the same head)
    // carries this streak's accountability state: its findings get fed to the critic
    // to verify they were addressed, and its addressRound bounds the auto-address loop.
    const prior = this.deps.store.getReview(session.id);

    // Mint the per-spawn critic session id BEFORE createDetached so it can key the worktree path
    // (A0, issue #1816): passing it as the `slug` makes the critic's cwd unique per spawn, which is
    // the invariant the Codex rollout resolver relies on (`session_meta.cwd` → exactly one rollout).
    // Without it, two reviews at the same head SHA would share `…-review-<sha>` and the resolver
    // couldn't tell their rollouts apart. criticArgvFor takes the pre-minted id and pins the same
    // `--session-id`, so the path/transcript wiring is unchanged.
    const criticSessionId = randomUUID();

    // Allocate the disposable worktree at the PR head first: it's the cheap, reliable way
    // to resolve both head + base locally (a force-pushed SHA may not be in the repo until
    // it's checked out), and it's exactly the tree the critic would review.
    let wt;
    try {
      wt = await this.deps.worktree.createDetached(
        session.repoPath,
        session.branch!,
        git.headSha!,
        criticSessionId,
      );
    } catch (err) {
      console.warn(`[review] worktree failed for ${session.id}:`, err);
      return;
    }

    const { reviewBase, epicBase } = reviewBases(session, git);
    const { patchId, baseSha, files, skipped } = await this.rebaseSkip(
      session,
      git,
      prior,
      wt.worktreePath,
      reviewBase,
      force,
    );
    if (skipped) return;
    // The base the critic diffs against == the base the fingerprint (and file set) used —
    // a concrete SHA captured from the fresh fetch, so already-merged main commits never fold
    // into the review. `?? reviewBase` is the ONLY genuine fallback: a total git failure left
    // baseSha null, so we degrade to the local base ref.
    const diffBase = baseSha ?? reviewBase;

    // Notes are fetched lazily (only a re-review under auto-address needs them) so a first
    // review / critic-only repo stays fully synchronous up to the spawn — the await below is
    // never reached when `wantNotes` is false, so it doesn't suspend.
    const wantNotes =
      !!prior?.findings?.length &&
      this.deps.store.getRepoConfig(session.repoPath).autoAddressEnabled;
    const { seenNoteIds, authorNotes } = wantNotes
      ? await this.gatherAuthorNotes(session, git, prior)
      : { seenNoteIds: prior?.seenNoteIds ?? [], authorNotes: [] as string[] };

    // Pre-inject the originating issue's body as UNTRUSTED critic context (the critic has no
    // gh/network — the sandbox stays airtight). Best-effort: a missing issue / forge / getIssue
    // must never block or throw the review, so any failure degrades to no issue context. This
    // sits BEFORE the `starting` re-check so that re-check stays the LAST await-gated step before
    // the spawn and covers this getIssue suspension too (matches plan-gate.ts's ordering).
    const issueBody = await this.fetchIssueBody(session);

    // Epic child (#1757): the base is the epic INTEGRATION branch, and this branch was never
    // rebased onto it — so the checked-out tree is missing every sibling that merged since the
    // fork, and the critic's "grep the tree to confirm it exists" rule would report merged sibling
    // work as absent. Collect the base delta so the epic block can hand it the exact missing
    // surface (best-effort; null ⇒ the block tells it to run the commands itself).
    //
    // Placed HERE deliberately: after rebaseSkip (which resolves baseSha) and BESIDE fetchIssueBody
    // — i.e. still BEFORE the `starting` re-check below, so that re-check remains the LAST
    // await-gated step before the spawn and covers this suspension too (same reasoning as the
    // issue-body fetch above).
    const epic = await this.resolveEpicContext(
      epicBase,
      wt.worktreePath,
      baseSha,
      session.repoPath,
    );

    // #2154 slice 1: the repo's own `REVIEW.md`, read from the BASE COMMIT — never from
    // `wt.worktreePath`'s tree, which is the UNTRUSTED PR head (see defaultReadReviewPolicy for why
    // that distinction is the whole security argument). No resolved baseSha ⇒ no policy, rather than
    // a guess. Awaited, so it sits HERE with the issue-body / epic-delta fetches and BEFORE the
    // `starting` re-check below, which must remain the LAST await-gated step before the spawn.
    const reviewPolicy = await this.resolveReviewPolicy(wt.worktreePath, baseSha, session.repoPath);

    // #1948: the rework round the critic is briefed with — resolved HERE (it is synchronous) because
    // the late-round baseline below needs it, and that check awaits git, so it must stay ahead of
    // the `starting` re-check that has to remain the LAST await-gated step before the spawn.
    const round = this.briefedRound(prior);
    const baselineHead = await this.resolveBaselineHead(prior, round, wt.worktreePath, session);

    // forget() (session archived) may have fired during any await above (author-notes, issue-body
    // fetch, or the epic base-delta collection); it clears our `starting` claim as a tombstone.
    // Abort (reaping the worktree we allocated) before spawning so we don't run for — and re-post a
    // review + re-insert a verdict row for — a gone session.
    if (!this.starting.has(session.id)) {
      this.deps.worktree.remove(wt.worktreePath);
      return;
    }

    // Fail closed: api-key mode without a configured key must NOT bill the subscription.
    // Checked AFTER the worktree allocation + the post-await re-check so the worktree cleanup
    // here has wt.worktreePath — but BEFORE membrane/backend construction so we skip that work.
    const reviewerEnv = this.reviewerEnv();
    if (apiKeyFailClosed(reviewerEnv.provider)) {
      console.warn(
        "[review] api-key mode enabled but no API key configured — skipping (fail closed, not billing subscription)",
      );
      this.deps.worktree.remove(wt.worktreePath);
      return;
    }
    // Read the plan LAST — a synchronous local-file read plus a synchronous store read (no await,
    // so it does NOT touch the "last await-gated step before spawn" invariant that fixes the
    // issue-body / epic-delta fetches above). Placed AFTER the rebaseSkip churn-skip, the tombstone
    // re-check, and the api-key fail-closed early returns, so none of those common/early exits
    // wastes a read. Best-effort: no plan ⇒ no plan context.
    const planCtx = this.resolvePlanContext(session);
    // #1824 finding C: per-repo POSSIBLE-SMELLS lens flag (default OFF). Read here (not cached from
    // the criticEnabled gate above) so a toggle mid-session takes effect on the next review round.
    const smellLens = this.deps.store.getRepoConfig(session.repoPath).criticSmellLensEnabled;
    // #2225: the operator's standing amendments to the task. Synchronous store read, resolved here
    // with the rest of the per-run context; retracted ones are already excluded at the source.
    const amendments = this.deps.store.listActiveTaskAmendments(session.id);
    const taskPrompt = prepareReviewerTaskPrompt(session.prompt, wt.worktreePath, (path) =>
      this.deps.worktree.remove(path),
    );
    const composePrompt = this.criticPromptComposer(
      taskPrompt,
      diffBase,
      prior?.findings ?? [],
      authorNotes,
      issueBody,
      epic,
      smellLens,
      round,
      planCtx.approved,
      amendments,
      planCtx.provenance,
      baselineHead,
    );
    const argvFor = (p: string): string[] =>
      this.criticArgvFor(p, reviewerEnv, criticSessionId, planCtx.planShown);
    const argv = argvFor(
      composePrompt({
        plan: planCtx.plan,
        planClamped: false,
        planCurrent: planCtx.current,
        planCurrentClamped: false,
        reviewPolicy,
      }),
    );
    // Fire plugin onSpawn hooks for this reviewer-style spawn (issue #1205) and bind any patched
    // env THROUGH the membrane (apiKeyPassthroughEnv handled inside). A hook that calls abortSpawn
    // cleanly skips the review (worktree reaped), mirroring the spawn-failure path below.
    const auxArgs = {
      argv,
      worktreePath: wt.worktreePath,
      repoPath: session.repoPath,
      worktree: this.deps.worktree,
      seams: this.deps,
    };
    const patch = await resolveAuxPatch({
      ...auxArgs,
      descriptor: {
        sessionId: criticSessionId,
        kind: "review",
        parentSessionId: session.id,
        model: reviewerEnv.model,
      },
    });
    if (unstarted(patch)) {
      this.publishUnstarted(patch, session, git, wt.worktreePath, prior);
      return;
    }

    // #1944: fit the prompt to the argv budget, then launch. Null ⇒ the critic is NOT running and
    // the worktree is already reaped — whether it was refused pre-emptively or the spawn failed.
    const terminalId = await this.fitAndSpawn(session, git.headSha!, wt.worktreePath, {
      plan: planCtx.plan,
      planCurrent: planCtx.current,
      reviewPolicy,
      composePrompt,
      assemble: (p) => assembleAuxSpawn(patch, auxArgs, argvFor(p)),
    });
    if (terminalId == null) return;
    this.inflight.set(session.id, {
      sessionId: session.id,
      forced: force,
      headSha: git.headSha!,
      patchId,
      baseSha,
      files,
      epicBase,
      prNumber: git.number!,
      branch: session.branch!,
      repoPath: session.repoPath,
      worktreePath: wt.worktreePath,
      terminalId,
      criticSessionId,
      reviewerProvider: reviewerEnv.provider,
      reviewerModel: reviewerEnv.model,
      reviewerEffort: reviewerEnv.effort ?? null,
      startedAt: this.now(),
      ...priorStreakState(prior),
      seenNoteIds,
      planShown: planCtx.planShown,
      demotionActive: baselineHead !== null,
    });
    // Persist the spawn row now (totals NULL until finalize) so review burn is attributable
    // even if the run crashes/times out before producing a verdict (issue #502).
    this.deps.store.recordReviewerSpawn({
      reviewerSessionId: criticSessionId,
      taskSessionId: session.id,
      kind: "review",
      worktreePath: wt.worktreePath,
      reviewerProvider: reviewerEnv.provider,
      model: reviewerEnv.model,
      reviewerEffort: reviewerEnv.effort ?? null,
      spawnedAt: this.now(),
    });
    this.deps.onReviewing?.(session.id, true, this.runEnv(this.inflight.get(session.id)!));
  }

  /**
   * Reset the prior review verdict's escalation counters WITHOUT re-triggering a review.
   * Used by the "dismiss" quota action so the block clears on the next poll tick without
   * spawning a new critic run. Only acts when a prior verdict row exists.
   */
  clearStallState(session: Session): void {
    const prior = this.deps.store.getReview(session.id);
    if (!prior) return;
    const reset: typeof prior = {
      ...prior,
      addressRound: 0,
      finalRoundPending: false,
      streakReviews: 0,
      errorRound: 0,
      autoRetryAt: null, // the operator owns it now — no automatic critic retry
      reviewedPatchIds: [],
      // Operator took over: the rework classification (REWORK RUNNING / banner) stops
      // counting this verdict as active rework even though decision stays changes_requested, and
      // attachReviewPush skips the emit below so the takeover doesn't re-notify.
      dismissed: true,
    };
    this.deps.store.putReview(reset);
    this.deps.onChange(session.id, reset);
  }

  /** Operator-initiated (re)start of a critic review for `session`, bypassing the auto path's
   *  same-head dedup, spawn ceiling, patch-id churn-skip and push debounce (CI state / agent at
   *  rest, #3426). Aborts a hung in-flight run first. */
  async forceReview(session: Session, git: GitState): Promise<ReviewOutcome> {
    // 1. mid-spawn window: can't safely abort begin()'s async fetch; operator retries.
    if (this.starting.has(session.id)) return "skipped";
    // 2. in-flight: abort it, but NOT if tick()'s finalize() already owns the teardown+verdict.
    const f = this.inflight.get(session.id);
    if (f) {
      if (f.finalizing) return "skipped";
      await reapRun(this.deps.herdr, this.deps.worktree, f.terminalId, f.worktreePath);
      // Drop BEFORE signalling the end, like every other teardown: a CI steer held for this run
      // re-evaluates on onReviewing(false) and must see the hold gone (#3426).
      this.dropInflight(session.id, f);
      this.deps.onReviewing?.(session.id, false);
    }
    // 3. escalation/streak HYGIENE on the prior verdict (NOT the re-trigger lever — rebaseSkip's
    //    force bypass is): reset errorRound so finalize() doesn't immediately re-fire the
    //    consecutive-error stall signal, reset the streak so the next AUTO consider() re-engages
    //    instead of re-hitting the ceiling, and reset the auto-address streak (addressRound /
    //    finalRoundPending) so a session stalled at the address cap gets a fresh budget — forcing a
    //    review implies "try again". Preserve outstanding-work state the critic must re-verify
    //    (findings, body, headSha, etc.).
    //
    //    Deliberately NO onChange here — the reset is hygiene before the real re-review; emitting
    //    a zeroed-counter row now would flicker the badge to "clean" before the verdict lands.
    //    onChange fires once when finalize() persists the real verdict via consider().
    const priorForReset = this.deps.store.getReview(session.id);
    if (priorForReset) {
      this.deps.store.putReview({
        ...priorForReset,
        errorRound: 0,
        autoRetryAt: null, // the forced run's own verdict schedules any retry afresh
        streakReviews: 0,
        reviewedPatchIds: [],
        addressRound: 0,
        finalRoundPending: false,
        // Forcing a fresh review re-engages active rework — clear any prior dismiss so the
        // re-reviewed verdict classifies normally.
        dismissed: false,
      });
    }
    // 4. one code path:
    return this.consider(session, git, { force: true });
  }

  /**
   * Rebase-skip: dedup on WHAT the critic reviews (the branch diff `base...HEAD`), not on
   * the head SHA. A rebase/force-push moves the SHA but leaves the branch's own diff
   * identical, so its patch-id is stable (patch-id ignores line numbers — robust to the new
   * base shifting hunks). Skip when the incoming fingerprint is a member of the streak's
   * reviewed-patch-id SET — the prior verdict's own patchId OR any earlier id in
   * `reviewedPatchIds` (churn/revert: a diff bounced back to a state already reviewed this
   * streak must not be re-reviewed). On a match the prior verdict still holds: re-point it at
   * the new head (so consider()'s SHA guard short-circuits next poll), reap the probe
   * worktree, and skip the run — deliberately preserving findings/decision/rounds (those
   * still apply, and we must not double-post). Empty/failed fingerprint ('' or null) → never
   * skip; review. Returns the fingerprint (persisted on the verdict) + whether we skipped.
   *
   * Keep the `prior.patchId === patchId` OR-branch alongside set-membership: a clean verdict
   * resets `reviewedPatchIds` to [] (but keeps its patchId), and every migrated DB row
   * backfills the set to '[]' — set-membership alone would lose the rebase-skip for both on a
   * same-diff force-push. The clean-reset also means a diff that was clean then reverted to an
   * earlier buggy state IS reviewed again (its id is no longer in the now-empty set).
   *
   * Never skip past an `error` verdict: a timeout/unparseable run produced no real verdict,
   * so its decision is a transient failure to RETRY, not a result to preserve — inheriting it
   * across an identical-diff rebase would freeze the PR on a stale error. (Defensive:
   * buildVerdict does not fingerprint error verdicts, but older persisted rows may carry one.)
   */
  private async rebaseSkip(
    session: Session,
    git: GitState,
    prior: ReviewVerdict | null,
    worktreePath: string,
    base: string,
    force: boolean,
  ): Promise<{ patchId: string; baseSha: string | null; files: string[]; skipped: boolean }> {
    // Threads the fresh base SHA + changed-file set through alongside the fingerprint (all from
    // ONE computePatchId resolution) so the critic prompt and the buildVerdict backstop key off
    // the same base the skip decision did. The fingerprint is always computed; only the skip
    // short-circuit is suppressed under `force` — this is the lever that makes an operator's
    // manual re-review of an unchanged head actually RUN. `shouldSkipForPatchId` matches via its
    // `prior.patchId === patchId` OR-branch for any non-error prior, so clearing reviewedPatchIds
    // alone would not prevent the skip; bypassing the decision under force is what works.
    const res = await this.computePatchId(worktreePath, base, session.repoPath);
    const { baseSha, files } = res;
    const patchId = res.patchId ?? "";
    if (!force && shouldSkipForPatchId(prior, patchId)) {
      this.deps.store.bumpReviewHead(session.id, git.headSha!, this.now());
      this.deps.worktree.remove(worktreePath);
      return { patchId, baseSha, files, skipped: true };
    }
    return { patchId, baseSha, files, skipped: false };
  }

  /**
   * Pull the author's PR notes for a re-review so a justified decline isn't blindly
   * re-raised (caller gates this on a prior-with-findings under auto-address).
   *
   * Inject only notes NOT already shown to the critic on an earlier round (tracked by comment
   * id, carried on the prior verdict): each note responded to one round's findings, so
   * re-feeding every marked comment every round would grow the prompt unboundedly and
   * resurrect stale justifications. Id-based — never timestamp-based: the host clock and
   * GitHub's comment clock can skew and drop a valid decline. Returns the per-round seen-note
   * set to carry forward plus the note bodies for the critic prompt.
   */
  private async gatherAuthorNotes(
    session: Session,
    git: GitState,
    prior: ReviewVerdict | null,
  ): Promise<{ seenNoteIds: string[]; authorNotes: string[] }> {
    const priorSeenNoteIds = prior?.seenNoteIds ?? [];
    const fresh = await this.fetchAuthorNotes(session.repoPath, git.number!, priorSeenNoteIds);
    return { seenNoteIds: [...priorSeenNoteIds, ...fresh.ids], authorNotes: fresh.notes };
  }

  /** The EFFECTIVE round this run briefs the critic with (#1948 — see {@link effectiveRound}).
   *  `prior.addressRound` is the delivered-steer count, which runAutoAddress HOLDS at the cap, so
   *  the raw `+1` would overshoot into "round 4 of at most 3" on a stalled PR.
   *
   *  The floor is `streakReviews` — findings-bearing reviews on the CURRENT outstanding-findings
   *  streak. It must NOT be a lifetime spawn count: a critic spawn fires per pushed head, not per
   *  rework round, so on a healthy session that never entered a rework loop a lifetime count would
   *  climb with ordinary pushes and (at the default cap of 3) brief the 2nd review as "past the
   *  halfway point" and the 3rd as "budget spent" — muzzling contract, locale-parity and
   *  task-satisfaction findings on a PR that was never in rework at all. `streakReviews` resets to 0
   *  on every clean verdict alongside `addressRound`, so a healthy session always reads as round 1,
   *  while a genuine rework streak still floors the round even though error verdicts leave
   *  `addressRound` untouched (finalizeErrorVerdict preserves the streak).
   *
   *  `forceReview` zeroes both, so an explicit operator re-review restores full latitude. That is
   *  deliberate and differs from the plan gate, where Resume is the ONLY escape at the cap and must
   *  therefore NOT hand back latitude.
   *
   *  A method rather than an inline expression in begin(): its optional-chain + nullish branches
   *  would otherwise count against that method's already-tight complexity budget (fallow health). */
  private briefedRound(prior: ReviewVerdict | null): number {
    return effectiveRound(prior?.addressRound ?? 0, prior?.streakReviews ?? 0, this.cap);
  }

  /** The late-round demotion BASELINE: the head of the previous review, or null ⇒ demotion is
   *  suspended for this run and it behaves exactly as before. All three must hold:
   *   - a late round (see {@link isLateRound}) — early rounds keep full latitude;
   *   - the stored prior is a real `changes_requested` WITH findings. An `error` verdict carries
   *     `findings: []` and the errored head, so after A changes_requested → error on B → retry on B
   *     the priors and the last genuinely reviewed revision are both gone — no baseline;
   *   - that head resolves in the critic worktree. `createDetached` only guarantees the current
   *     head; a force-pushed-away one may be missing, and the critic could not diff against it. */
  private async resolveBaselineHead(
    prior: ReviewVerdict | null,
    round: number,
    worktreePath: string,
    session: Session,
  ): Promise<string | null> {
    if (!isLateRound(round, this.cap)) return null;
    if (prior?.decision !== "changes_requested" || !prior.findings.length) return null;
    if (await this.hasCommit(worktreePath, prior.headSha, session.repoPath)) return prior.headSha;
    console.warn(
      `[review] late-round demotion suspended for ${session.id}: baseline ${prior.headSha} not in the critic worktree`,
    );
    return null;
  }

  /** Build the read-only critic's argv — deliberately NOT --dangerously-skip-permissions. It
   *  inspects an UNTRUSTED PR diff, so a prompt-injection hidden in that diff must not be able
   *  to run commands or escape its worktree. `dontAsk` auto-denies anything off the allowlist
   *  (an unattended PTY would otherwise hang on a permission prompt); the allowlist is
   *  read-only inspection + read-only git + writing files in its own disposable worktree.
   *
   *  #1944: build the argv for an ALREADY-composed prompt under a PINNED session id. `criticArgv`
   *  used to mint the id itself (`buildTransientAgentArgv` falls back to `randomUUID()`), which is
   *  fine when the argv is built once — but the clamp ladder rebuilds it for the budget probe and
   *  again for the clamped prompt, and three unpinned builds would mint three different ids. The
   *  recorded `criticSessionId` keys `inflight`, `recordReviewerSpawn`, `readVerdict`, `readUsage`
   *  and the codex last-message file, so a disagreeing `--session-id` means the verdict is written
   *  where nothing ever looks. */
  private criticArgvFor(
    prompt: string,
    env: RoleEnvironment,
    sessionId: string,
    planShown: boolean,
  ): string[] {
    return buildTransientAgentArgv("reviewer", {
      provider: env.provider,
      model: env.model,
      effort: env.effort,
      prompt,
      // The critic READS the `-o` last-message fallback (per-spawn name for its untrusted checkout).
      captureLastMessage: true,
      outputSchemaFile: planShown
        ? CODEX_ROLE_OUTPUT_SCHEMAS.criticWithPlan
        : CODEX_ROLE_OUTPUT_SCHEMAS.critic,
      sessionId,
    }).argv;
  }

  /** WHICH plan text(s) this review shows the critic, and what each one IS.
   *
   *  The critic used to be handed the LIVE `.shepherd-plan.md` under a label asserting it had been
   *  "adversarially reviewed and approved BEFORE it wrote code". Nothing keeps that true: the plan
   *  gate stores the text it approved (`plan_gates.plan`) and then refuses to look again —
   *  `PlanGateService.consider` short-circuits on `approved`, and `force` does NOT bypass it — so an
   *  agent that rewrites its plan after approval had the reviewer told the rewrite was pre-approved,
   *  and `reviews.planDrift` measured the diff against that rewrite. Provenance is therefore taken
   *  from PERSISTED state (which the agent cannot reach) and the working file is shown as what it
   *  is, not as what the label claimed.
   *
   *  Both reads are synchronous by design — see the call site's "last await-gated step" invariant. */
  private resolvePlanContext(session: Session): PlanContext {
    // Read from session.worktreePath (the LIVE tree) — NOT the critic's detached head checkout,
    // where the git-excluded plan file can never exist.
    const live = this.readPlan(session.worktreePath)?.trim() || null;
    const gate = this.deps.store.getPlanGate(session.id);
    // `plan_gates.plan` is stored already-trimmed; the trim here is belt-and-braces so an empty
    // approved plan can never present as a text block.
    const approved = gate?.approved ? gate.plan.trim() || null : null;
    const provenanceOf = (plan: string | null): PlanProvenance | null =>
      plan
        ? planProvenance(
            this.deps.store.listPlanRevisions(session.id),
            plan,
            gate?.operatorRelease?.revision ?? null,
          )
        : null;
    if (!approved)
      return {
        plan: live,
        current: null,
        approved: false,
        planShown: false,
        provenance: provenanceOf(live),
      };
    // Equal texts are the normal case and must collapse to ONE block: a second, identical block
    // would cost budget and imply an edit that never happened.
    return {
      plan: approved,
      current: live && live !== approved ? live : null,
      approved: true,
      planShown: true,
      provenance: provenanceOf(approved),
    };
  }

  /** Resolve everything the critic prompt needs ONCE and return a pure composer over the blocks the
   *  clamp ladder varies. `planApproved` is captured, not varied: provenance is a fact about the
   *  session, and no amount of clamping can turn an unapproved plan into an approved one. */
  private criticPromptComposer(
    taskPrompt: string,
    diffBase: string,
    priorFindings: string[],
    authorNotes: string[],
    issueBody: string | null,
    epic: EpicContext | null,
    smellLens: boolean,
    round: number,
    planApproved: boolean,
    amendments: readonly TaskAmendment[],
    planProvenance: PlanProvenance | null,
    baselineHead: string | null,
  ): (v: ComposeVars) => string {
    // Shared with the plan reviewer: same read-only injection-contained sandbox (the PR diff is
    // UNTRUSTED). The prompt is the only critic-specific part. `diffBase` is the resolved base
    // commit (SHA) threaded from rebaseSkip, NOT a branch name — so the review diffs the
    // identical fresh base the fingerprint used (no stale-local-main fold-in). `issueBody` is the
    // originating issue's body, fetched in begin() and injected as UNTRUSTED context. `epic` is
    // non-null only for an epic child (#1757) — it adds the EPIC CONTEXT block; a non-epic review's
    // prompt is byte-identical to before.
    // #1812 finding A: the approved plan rides as UNTRUSTED intent-context (augmenting the task).
    // The SCOPE-CREEP lens (finding B) is emitted by reviewPrompt itself (the session critic always
    // has a task); prReviewPrompt omits it, so the standalone-critic prompt stays byte-identical.
    // #1824 finding C: `smellLens` (per-repo flag, default OFF) appends the POSSIBLE-SMELLS lens.
    // Absent plan + no epic + smellLens off ⇒ the non-epic session-critic prompt is unchanged.
    // #2154: `reviewPolicy` is a ladder-varied argument (it is clampable).
    // #2225: `amendments` is captured for the same reason — operator ground truth, NOT clampable,
    // and already bounded by AMENDMENT_MAX_CHARS × the block's own item cap. See fitCriticPrompt.
    return (v) =>
      reviewPrompt(diffBase, taskPrompt, priorFindings, authorNotes, issueBody, epic, {
        plan: v.plan,
        smellLens,
        round,
        cap: this.cap,
        planClamped: v.planClamped,
        planApproved,
        planCurrent: v.planCurrent,
        planCurrentClamped: v.planCurrentClamped,
        reviewPolicy: v.reviewPolicy,
        amendments,
        planProvenance,
        baselineHead,
      });
  }

  /** The repo's `REVIEW.md` as committed on `baseSha`, or null when git could not resolve a base
   *  (#2154 slice 1). A method rather than an inline ternary in `begin()`: that method sits at its
   *  cognitive-complexity bar (fallow health), and one more branch there costs more than it saves. */
  private async resolveReviewPolicy(
    worktreePath: string,
    baseSha: string | null,
    repoPath: string,
  ): Promise<string | null> {
    return baseSha ? await this.readReviewPolicy(worktreePath, baseSha, repoPath) : null;
  }

  private reviewerEnv(): RoleEnvironment {
    return this.deps.env?.() ?? { provider: "claude", model: null, effort: null };
  }

  /** Epic-child critic context (#1757), or null for an ordinary session. Collects the sibling work
   *  the child's tree is missing so the epic block can hand the critic the exact missing surface
   *  rather than relying on it to enumerate that itself. Best-effort: a null `baseSha` (the base
   *  fetch failed — an epic branch usually has no local ref) means no base command could work, so
   *  we don't shell out at all and the block degrades to its no-base mode. */
  private async resolveEpicContext(
    epicBase: string | null,
    worktreePath: string,
    baseSha: string | null,
    repoPath: string,
  ): Promise<EpicContext | null> {
    if (!epicBase) return null;
    return {
      base: epicBase,
      baseSha,
      delta: baseSha ? await this.collectBaseDelta(worktreePath, baseSha, repoPath) : null,
    };
  }

  /** Best-effort fetch of the originating issue's body for UNTRUSTED reviewer context.
   *  Never throws/blocks the review: missing issue / no forge / fetch error ⇒ null. */
  private async fetchIssueBody(session: Session): Promise<string | null> {
    const issue = sessionIssue(session); // #3245: a routed session's issue is in its home repo
    if (!issue) return null;
    try {
      return (await this.deps.resolveForge(issue.repoPath)?.getIssue?.(issue.number))?.body ?? null;
    } catch (err) {
      // Log only the message, not the raw error: getIssue shells `gh`, whose error object
      // can carry request/response detail we don't want in logs.
      console.warn(
        `[review] getIssue failed for ${session.id}: ${(err as Error)?.message ?? String(err)}`,
      );
      return null;
    }
  }

  /** Read the author's marked decline notes back off the PR, restricted to comments not
   *  already fed to the critic on an earlier round (`seenIds`). Returns the stripped note
   *  bodies and the ids that backed them (so the caller can mark them seen). Best-effort:
   *  empty on any failure, on a host without a comments API, or when nothing new is marked.
   *  The marker is stripped so only the author's reasoning reaches the critic prompt. */
  private async fetchAuthorNotes(
    repoPath: string,
    prNumber: number,
    seenIds: string[],
  ): Promise<{ notes: string[]; ids: string[] }> {
    const forge = this.deps.resolveForge(repoPath);
    if (!forge?.listPrComments) return { notes: [], ids: [] };
    try {
      const seen = new Set(seenIds);
      const comments = await forge.listPrComments(prNumber);
      const notes: string[] = [];
      const ids: string[] = [];
      for (const c of comments) {
        if (!c.body.includes(AUTHOR_RESPONSE_MARKER)) continue;
        if (c.id && seen.has(c.id)) continue; // already shown on an earlier round
        const note = c.body.split(AUTHOR_RESPONSE_MARKER).join("").trim();
        if (!note) continue;
        notes.push(note);
        if (c.id) ids.push(c.id); // id-less hosts: note still injected, just not deduped
      }
      return { notes, ids };
    } catch (err) {
      console.warn(`[review] listPrComments failed for ${repoPath}#${prNumber}:`, err);
      return { notes: [], ids: [] };
    }
  }

  /** Finalize any in-flight review whose verdict file is ready or that timed out. */
  async tick(): Promise<void> {
    for (const f of [...this.inflight.values()]) {
      if (f.finalizing) continue; // already being finalized by an overlapping tick
      f.finalizing = true; // claim BEFORE the first await — prevents a second overlapping tick
      // from passing the guard above while we await isSpawnAlive below and both ticks racing
      // to finalize the same entry (double-reap / double-putReview).
      let action: VerdictAction;
      let read: VerdictRead<RawVerdict>;
      // Hoisted (no initializer — the catch below `continue`s, so every reaching path assigns it):
      // the wedged-pane re-decision needs it after the try.
      let timedOut: boolean;
      try {
        // Pass the critic's per-spawn session id so the read reconstructs the unguessable `-o`
        // fallback name for THIS run — a PR can't pre-commit a matching file (see codex-last-message).
        read = this.readVerdict(f.worktreePath, f.criticSessionId);
        const elapsed = this.now() - f.startedAt;
        timedOut = elapsed > this.timeoutMs;
        // Use ground-truth process liveness (paneForegroundProcs) rather than the transient
        // agentStatus field: a live critic between API turns reads "idle"/"done" but still has
        // claude/node-MainThread in its foreground — isSpawnAlive catches that and returns true
        // (alive → finished=false → wait), preventing premature finalize-null + reap.
        // isSpawnAlive never throws; any herdr error is caught internally → fail-closed alive.
        const finished = !(await isSpawnAlive(this.deps.herdr, f.worktreePath));
        // Same gate as RecapService.tick (shared decideVerdictAction): repaired verdict trusted
        // only once finished; unparseable fails fast; absent fails fast past boot grace.
        action = decideVerdictAction(read, finished, timedOut, elapsed > STARTUP_GRACE_MS);
      } catch (err) {
        // readVerdict or decideVerdictAction threw (isSpawnAlive itself never throws).
        // Release the flag so the next tick retries — otherwise f.finalizing stays true forever,
        // wedging the session's critic and leaking its worktree/terminal.
        f.finalizing = false;
        console.warn(`[review] liveness/read failed for ${f.sessionId}, retrying next tick:`, err);
        continue;
      }
      // `wait` normally releases the claim and re-checks next tick — unless the pane is wedged, in
      // which case resolveWait() re-decides and we finalize now rather than burning the deadline.
      if (action === "wait") action = await this.resolveWait(f, read, timedOut);
      if (action === "wait") continue;
      if (f.heldSince != null) {
        f.finalizing = false; // held: leave the run unsettled until the operator releases it
        continue;
      }
      const raw: RawVerdict | null =
        action === "finalize-value" && read.status === "parsed" ? read.value : null;
      // Awaited before finalize() because finalize's `finally` reaps the terminal, after which the
      // pane tail the diagnostic reads is gone.
      const cause = await this.diagnoseNoVerdict(f, read, raw);
      // f.finalizing stays true; always drop the entry, even if finalize throws — otherwise it
      // stays `finalizing=true` and every later tick `continue`s past it, wedging the session's
      // critic forever (and leaking its worktree/terminal).
      try {
        await this.finalize(f, raw, cause);
      } finally {
        this.dropInflight(f.sessionId, f);
      }
    }
  }

  /**
   * Classify and log a no-verdict run, returning the cause the verdict will carry (null when the
   * critic DID produce something). Classified ONCE here and shared by the log and the badge — two
   * separate calls could straddle the deadline boundary and disagree.
   *
   * Gated on `raw === null` (nothing was produced), NOT on the resolved decision: buildVerdictCore
   * also yields `error` for a verdict the critic DID write with an unrecognized `decision` field,
   * and that one carries the critic's own summary, which must not be blanked and relabelled as a
   * spawn failure.
   */
  private async diagnoseNoVerdict(
    f: InFlight,
    read: VerdictRead<RawVerdict>,
    raw: RawVerdict | null,
  ): Promise<NoVerdictCause | null> {
    if (raw !== null) return null;
    const cause = noVerdictCause(
      read,
      this.now() - f.startedAt,
      this.timeoutMs,
      f.stuckShape ?? null,
    );
    await this.logNoVerdict(f, read, cause.detail);
    return cause;
  }

  /** Record WHY a run is about to finalize as an `error` verdict. Logs the environment, the
   *  elapsed-vs-deadline that decided it, and (best-effort) the spawn's terminal tail, which is
   *  where a CLI-level failure (expired login, weekly-limit refusal, a model the account can't use)
   *  prints before exiting. The cause itself comes from the SHARED noVerdictCause() that also sets
   *  the verdict's `summaryCode`, so the log and the operator-facing badge can never disagree.
   *  Never throws: diagnostics must not strand a finalize. */
  private async logNoVerdict(
    f: InFlight,
    read: VerdictRead<RawVerdict>,
    cause: string,
  ): Promise<void> {
    try {
      const elapsed = Math.round((this.now() - f.startedAt) / 1000);
      const deadline = Math.round(this.timeoutMs / 1000);
      const tail = await this.readPaneTail(f.terminalId);
      console.warn(
        `[review] ${f.sessionId}: no usable verdict (${cause}). ` +
          `spawn=${f.criticSessionId || "<none>"} pr=#${f.prNumber} cwd=${f.worktreePath} ` +
          `provider=${f.reviewerProvider} model=${f.reviewerModel ?? "<default>"} ` +
          `effort=${f.reviewerEffort ?? "<default>"} elapsed=${elapsed}s deadline=${deadline}s` +
          (read.status === "unparseable" && read.raw
            ? ` snippet: ${sanitizeRecapFailureDetail(read.raw)}`
            : "") +
          (tail ? ` pane-tail: ${tail}` : ""),
      );
    } catch (err) {
      console.warn(`[review] no-verdict diagnostic failed for ${f.sessionId}:`, err);
    }
  }

  /**
   * Resolve a `wait` decision. Returns "wait" to keep waiting (the normal path: releases the
   * finalize claim and surfaces live activity), or a terminal action when the pane is WEDGED on a
   * prompt nobody can answer — which `wait` alone would hold until the hard deadline, tens of
   * minutes later, and then report as a bare timeout. On a terminal action the claim stays held and
   * the caller finalizes.
   *
   * A wedged pane is RE-DECIDED through decideVerdictAction with spawnFinished=true rather than
   * being forced to a no-verdict error, because `wait` covers more than "nothing was written":
   * a REPAIRED-but-complete verdict is held in `wait` only until the spawn finishes (json-tolerant),
   * and a wedged spawn never will. Forcing an error there would discard a perfectly good verdict —
   * losing its findings, incrementing errorRound and rolling back seenNoteIds. Re-deciding preserves
   * it (finalize-value) while still failing fast on the unparseable/absent cases.
   * `graceElapsed` is true by construction: detectStuck only fires past STARTUP_GRACE_MS.
   */
  private async resolveWait(
    f: InFlight,
    read: VerdictRead<RawVerdict>,
    timedOut: boolean,
  ): Promise<VerdictAction> {
    const stuck = await this.detectStuck(f);
    if (stuck) {
      f.stuckShape = stuck;
      const action = decideVerdictAction(read, true, timedOut, true);
      console.warn(
        `[review] ${f.sessionId}: critic pane wedged on an interactive ${stuck} prompt — ` +
          `resolving as ${action} instead of waiting out the deadline.`,
      );
      return action;
    }
    // #2042: a STABLE unparseable verdict means a finished-but-broken critic — finalize now.
    //
    // The prompt makes the verdict JSON the critic's LAST action ("then stop"), so once those bytes
    // stop changing there is nothing left to wait for. Without this the run sits in `wait` until the
    // hard deadline, because the pane stays alive-but-idle after the write and `isSpawnAlive` (rightly)
    // reports alive. A real critic lost 23 of its 30 minutes to exactly that, then reported a bare
    // timeout. Requiring two consecutive IDENTICAL reads keeps a genuine partial write waiting — that
    // one is still growing between ticks.
    if (read.status === "unparseable" && read.raw !== undefined) {
      if (f.lastUnparseableRaw === read.raw) return "finalize-null"; // claim stays held; caller finalizes
      f.lastUnparseableRaw = read.raw; // first sighting — re-check next tick
    }
    f.finalizing = false; // release: not finalizing this tick
    // still running (or gated, awaiting completion) — surface what the critic is doing right now.
    // Emit every tick (not only on change) so a reloaded client repopulates within one tick; the
    // client dedups identical summaries to stay quiet.
    const summary = this.readActivity(f.worktreePath, f.criticSessionId, f.reviewerProvider);
    if (summary) this.deps.onActivity?.(f.sessionId, summary);
    return "wait";
  }

  /**
   * Is this run's pane wedged on an interactive prompt? Reads the RAW visible buffer —
   * `readAsync(terminalId, "visible")`, matching what src/poller.ts feeds classifyBlocked — and
   * compares it against the previous tick's. NOT readPaneTail(): that collapses whitespace and
   * truncates, which would defeat the line-anchored option regex and silently disable this.
   *
   * Requires two consecutive identical reads, so at the 15s tick cadence a wedge is caught in ~30s
   * against the 30-minute deadline. Gated on STARTUP_GRACE_MS so a slow boot (empty or half-painted
   * pane) is never mistaken for a wedge. Never throws — a failed read just defers to the next tick.
   */
  private async detectStuck(f: InFlight): Promise<BlockShape | null> {
    if (this.now() - f.startedAt <= STARTUP_GRACE_MS) return null;
    let visible: string;
    try {
      visible = await this.deps.herdr.readAsync(f.terminalId, "visible");
    } catch {
      return null;
    }
    const stuck = stuckOnPrompt(visible, f.lastVisible ?? null);
    f.lastVisible = visible;
    return stuck;
  }

  /** Best-effort, bounded tail of the critic's terminal for the diagnostic above. Takes the LAST
   *  ~300 chars, where a CLI error surfaces. "" when the pane is already gone or herdr errors —
   *  and when the injected herdr fake has no `readAsync` at all (tests). Never throws. */
  private async readPaneTail(terminalId: string): Promise<string> {
    try {
      const buf = await this.deps.herdr.readAsync(terminalId, "recent", 20);
      const oneLine = buf.replace(/\s+/g, " ").trim();
      return (
        sanitizeRecapFailureDetail(oneLine.length > 300 ? `…${oneLine.slice(-300)}` : oneLine) ?? ""
      );
    } catch {
      return "";
    }
  }

  private async finalize(
    f: InFlight,
    raw: RawVerdict | null,
    cause?: NoVerdictCause | null,
  ): Promise<void> {
    // Reap the critic terminal + disposable worktree no matter what happens above
    // (a forge/store/steer failure must not strand them).
    try {
      if (
        !raw &&
        (await this.deps.capacityInterrupted?.(
          {
            owner: "review",
            key: `review:${f.sessionId}`,
            target: f.sessionId,
            provider: f.reviewerProvider ?? "claude",
            model: f.reviewerModel,
            fingerprint: f.headSha,
          },
          f.worktreePath,
          f.criticSessionId,
        ))
      ) {
        await this.captureRunUsage(f);
        return;
      }
      const verdict = this.buildVerdict(f, raw, cause ?? null);
      // ONE live PR read for this finalize, shared by the supersession check below and by the
      // publish/error arms (which each used to fetch their own — mutually exclusive, so this is
      // still a single round-trip). One snapshot ⇒ head and state can never disagree.
      const live = await this.livePr(f);
      // #2175: a push landed while the critic ran, so this verdict was computed against superseded
      // code. Drop it whole — persisting it would post a review and steer a findings round the
      // author has already fixed, and charge that round against the cap. Nothing is written (not
      // even the spawn's outcome, which would otherwise count as rework in the delivery metrics):
      // the prior verdict row still stands, and the next poll reviews the new head normally.
      // captureUsage + the finally-reap below still run, so the spawn's cost is attributed and its
      // terminal/worktree reaped.
      if (headSuperseded(f.headSha, live)) {
        console.warn(
          `[review] verdict discarded for ${f.sessionId}: head moved ${f.headSha} → ${live!.headSha} during the review (superseded)`,
        );
      } else {
        await this.settleVerdict(f, verdict, live);
      }
      // Persist the critic's token total for exact cost attribution (issue #502). Best-effort:
      // a missing/half-written transcript leaves the spawn row's totals null rather than
      // stranding finalize. The reviewer transcript lives under ~/.claude/projects (keyed by
      // worktree path) and survives the worktree removal in the `finally`, so reading it here
      // is safe. Individually guarded — a transcript-read failure must never strand finalize.
      await this.captureRunUsage(f);
      // NOTE: the resolver entry is released by dropInflight() in tick()'s finally — the single
      // place every in-flight drop goes through, so no completion path can leak it.
    } finally {
      // Before onReviewing(false): that event lands while the entry is still in `inflight` (tick()
      // drops it after this returns), and the CI steer re-evaluates its held head on it.
      f.ciReleased = true;
      // Skip when a newer run owns the slot (this one was reaped mid-finalize): its run-ended
      // signal would clear the new run's reviewing state (#4163).
      if ((this.inflight.get(f.sessionId) ?? f) === f) this.deps.onReviewing?.(f.sessionId, false);
      await reapRun(this.deps.herdr, this.deps.worktree, f.terminalId, f.worktreePath);
    }
  }

  /**
   * Everything a NON-superseded verdict does: stamp the spawn outcome, run the streak/error
   * accounting, publish (or suppress) its outward effects, and persist it as the session's review
   * state. `live` is finalize()'s single PR-state read, threaded in so both arms see one snapshot.
   */
  private async settleVerdict(
    f: InFlight,
    verdict: ReviewVerdict,
    live: PrStatus | undefined,
  ): Promise<void> {
    // Stamp the spawn's terminal outcome for the delivery metrics (#2151 R1). Deliberately
    // BEFORE the moot-verdict branch below: the critic did run and did conclude, so the spawn
    // row must say so even when the verdict isn't persisted as session state. (A SUPERSEDED run
    // never reaches here at all — finalize() drops it before this, so it stays out of the metrics.)
    // `findings` — not `decision` — is what drives rework here, mirroring the auto-address loop, so
    // a findings-free "comment" verdict is a clean first pass. Best-effort: an accounting write
    // must never strand finalize.
    try {
      this.deps.store.setReviewerSpawnOutcome(
        f.criticSessionId,
        verdict.decision === "error"
          ? "error"
          : verdict.findings.length === 0
            ? "clean"
            : "changes_requested",
        // #2155: the durable copy. The `reviews` row this verdict also lands on is deleted by
        // archive(), and every task the delivery metrics count is an archived one.
        verdict.planDrift,
      );
    } catch (err) {
      console.warn(`[review] outcome accounting failed for ${f.sessionId}:`, err);
    }
    // A verdict for a PR that's no longer open is moot. The real branch handles that inside
    // publishVerdict(); the error branch needs its own gate (finalizeErrorVerdict) since it
    // never reaches publishVerdict. When persist is false we skip persisting the verdict as
    // session review state — see below.
    let persist = true;
    if (verdict.decision === "error") {
      persist = await this.finalizeErrorVerdict(f, verdict, live);
    } else {
      // Per-streak review accounting — independent of publish/steer outcome and of
      // autoAddressEnabled (review token spend happens whether or not findings are steered).
      // A clean verdict (findings:[]) resets the streak; any findings-bearing verdict
      // increments it and appends this run's patch-id (deduped) to the churn-skip set.
      if (verdict.findings.length === 0) {
        verdict.streakReviews = 0;
        verdict.reviewedPatchIds = [];
      } else {
        verdict.streakReviews = f.priorStreakReviews + 1;
        verdict.reviewedPatchIds = [...new Set([...f.priorReviewedPatchIds, f.patchId])];
        // Escalate once, when the streak first reaches the ceiling (2*cap). `>=` with a
        // crossing guard (priorStreakReviews < ceiling) so a cap lowered between runs still
        // fires rather than being stepped over, while reviews past the ceiling don't
        // re-signal every tick (consider() bails before re-spawning anyway). Mirrors the
        // errorRound crossing-guard pattern below in the error path.
        const ceiling = 2 * this.cap;
        if (verdict.streakReviews >= ceiling && f.priorStreakReviews < ceiling) {
          this.deps.store.addSignal({
            repoPath: f.repoPath,
            sessionId: f.sessionId,
            kind: "stall",
            payload: `critic reviewed this PR ${verdict.streakReviews} times without reaching clean — auto-review paused; needs human attention`,
          });
        }
      }
      await this.publishVerdict(f, verdict, live);
    }
    // Skipped only for a moot post-merge error verdict (persist=false above): it must not
    // become the session's review state. captureUsage + the finally-reap below still run, so
    // the critic spawn's token cost is attributed and its terminal/worktree are reaped.
    if (persist) {
      this.deps.store.putReview(verdict);
      this.deps.onChange(f.sessionId, verdict);
    }
  }

  /**
   * Bookkeeping for a transient critic *error* verdict (timeout / unparseable). Returns whether
   * the verdict should be persisted as session review state.
   *
   * A critic run (started on push, #3426) can still be in flight when the PR merges, so the
   * critic can finish AFTER the merge is observable. An error on a PR that already merged/closed
   * is moot — persisting it would flip a not-yet-decommissioned session to a stale REVIEW ERR
   * badge until archive, and escalating it is noise (no merge left to gate). So suppress (return
   * false) on a CONFIRMED terminal state only; fail OPEN on an unconfirmable state (no forge /
   * fetch threw) so a genuine error on a still-open PR is never hidden by a failed recheck — at
   * the cost of a residual transient REVIEW ERR if the PR did merge but the recheck couldn't see
   * it (logged so the field cause is distinguishable; self-clears at archive).
   */
  private async finalizeErrorVerdict(
    f: InFlight,
    verdict: ReviewVerdict,
    live: PrStatus | undefined,
  ): Promise<boolean> {
    const state = live?.state;
    if (state === "merged" || state === "closed") {
      console.warn(
        `[review] error verdict suppressed for ${f.sessionId}: PR ${state} before finalize (moot)`,
      );
      return false;
    }
    if (state === undefined)
      console.warn(
        `[review] error verdict kept for ${f.sessionId}: live PR state unconfirmable (fail-open) — may surface a transient REVIEW ERR if the PR already merged`,
      );
    // A transient critic failure posts nothing and has no findings to steer. Don't let it pose as
    // "clean": count it on a separate no-progress streak so a flapping critic still escalates
    // instead of looping forever, and preserve the findings round (those findings are still
    // outstanding, just un-reverified this push).
    // The error budget is PER HEAD: a new head starts fresh rather than inheriting a spent budget.
    const priorErrorRound = f.priorHeadSha === f.headSha ? f.priorErrorRound : 0;
    verdict.errorRound = priorErrorRound + 1;
    verdict.addressRound = f.priorRound;
    // Error verdicts deliberately do NOT increment streakReviews: error-spawn token cost is
    // bounded by the separate errorRound counter + its own cap escalation, not by the spawn
    // ceiling. Preserve the streak's review count + reviewed-patch-id set so the ceiling math and
    // churn dedup stay correct across a transient failure (and the errored patch-id is NOT added —
    // mirrors patchId:"" so the same diff re-reviews).
    verdict.streakReviews = f.priorStreakReviews;
    verdict.reviewedPatchIds = f.priorReviewedPatchIds;
    // The critic never produced a verdict, so it didn't actually consider this run's freshly-
    // fetched notes — roll the seen set back so they re-inject next round instead of being
    // silently swallowed by an error pass.
    verdict.seenNoteIds = f.priorSeenNoteIds;
    // Schedule the same-head retry, or escalate once the budget is spent — one rule, one cap.
    if (scheduleErrorRetry(verdict, priorErrorRound, this.cap, this.now()))
      this.signalErrorBudgetSpent(f.repoPath, f.sessionId, verdict.errorRound);
    return true;
  }

  private signalErrorBudgetSpent(repoPath: string, sessionId: string, errorRound: number): void {
    this.deps.store.addSignal({
      repoPath,
      sessionId,
      kind: "stall",
      payload: `critic failed technically ${errorRound} times on this head — automatic retries are spent; re-run the review ("Erneut prüfen") once the cause is fixed`,
    });
  }

  /**
   * Charge a critic attempt that produced NO verdict against the head's error budget: a due retry
   * that never started (worktree / herdr / api-key failure in begin()), or a run a restart cut off
   * (reapOneOrphanRow). Without this the old `autoRetryAt` would stay due and the sweep would retry
   * the start every minute without ever reaching the escalation. Acts only while the stored row is
   * still exactly `expected` — a verdict that landed meanwhile, an archive (row dropped) or a
   * pre-spawn-abort row written by the failed start all supersede it. Publishes the updated row so
   * the open PR row shows the new retry time or the spent budget.
   */
  private chargeFailedAttempt(
    repoPath: string,
    sessionId: string,
    expected: ReviewVerdict,
    why: string,
  ): void {
    const row = this.deps.store.getReview(sessionId);
    if (
      row?.decision !== "error" ||
      row.headSha !== expected.headSha ||
      row.updatedAt !== expected.updatedAt ||
      row.errorRound !== expected.errorRound ||
      !!row.spawnAborted !== !!expected.spawnAborted
    )
      return;
    const now = this.now();
    const next: ReviewVerdict = { ...row, errorRound: row.errorRound + 1, updatedAt: now };
    const spent = scheduleErrorRetry(next, row.errorRound, this.cap, now);
    console.warn(
      `[review] auto-retry for ${sessionId} ${why} — attempt ${next.errorRound}/${this.cap} charged` +
        (next.autoRetryAt != null
          ? `, next at ${new Date(next.autoRetryAt).toISOString()}`
          : ", budget spent"),
    );
    this.deps.store.putReview(next);
    this.deps.onChange(sessionId, next);
    if (spent) this.signalErrorBudgetSpent(repoPath, sessionId, next.errorRound);
  }

  /**
   * Re-run every critic whose technical failure on the CURRENT head is due for its scheduled retry
   * (driven every minute from index.ts — `session:git` only fires on a change, so nothing else would
   * re-consider a quiet PR). Goes through the ordinary non-force consider(), so every gate still
   * applies. Its outcome decides the bookkeeping: `started` → the run's own finalize schedules the
   * next step; `skipped` → a deferral (CI/rest, hold, capacity, in flight, head moved) that costs
   * nothing and is re-evaluated next sweep; `error` → the start failed and is charged.
   */
  async retryErroredReviews(candidates: { session: Session; git: GitState }[]): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      for (const { session, git } of candidates) {
        const prior = this.deps.store.getReview(session.id);
        if (!git.headSha || prior?.headSha !== git.headSha || !errorRetryDue(prior, this.now()))
          continue;
        const outcome = await this.consider(session, git);
        if (outcome === "started")
          console.warn(
            `[review] auto-retry started for ${session.id} (${session.desig}) after a technical critic error ` +
              `(attempt ${prior.errorRound + 1}/${this.cap}, ${prior.summaryCode ?? "error"})`,
          );
        else if (outcome === "error")
          this.chargeFailedAttempt(session.repoPath, session.id, prior, "did not start");
      }
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Live PR status for the at-finalize rechecks — both the state (merged/closed ⇒ the verdict is
   * moot) and the head (moved ⇒ the verdict is superseded, #2175). `undefined` when it can't be
   * confirmed (no forge, or the forge throws) — callers treat that as "unconfirmable" and decide
   * their own fail mode. Fetched ONCE per finalize and threaded into both arms, so the state and
   * the head a single verdict is judged against always come from the same snapshot.
   */
  private async livePr(f: InFlight): Promise<PrStatus | undefined> {
    const forge = this.deps.resolveForge(f.repoPath);
    if (!forge) return undefined;
    try {
      return await forge.prStatus(f.branch);
    } catch (err) {
      console.warn(`[review] PR-state recheck failed for ${f.sessionId}:`, err);
      return undefined;
    }
  }

  /**
   * Emit a real verdict's outward effects, branching on the PR's LIVE state. A critic run can
   * still be in flight when the PR merges (the CI-green backstop trigger even coincides with the
   * merge gate), so the critic can finish AFTER the PR merged/closed. `live` is finalize()'s live
   * read (not the poller's cached snapshot, which can lag the merge by a full sweep).
   *  - open   → full effects: post the review, dismiss the critic's earlier change request when
   *             the verdict is clean, steer findings to the agent, record the critic
   *             signal, set finalRoundPending. (Unchanged.)
   *  - merged → the critic lost the race. We can't request-changes on a merged PR, so when there
   *             are findings we record them as a best-effort post-merge ISSUE COMMENT (for a
   *             human follow-up), then RETURN — no auto-address / signal (the merge is done;
   *             steering findings about merged code is noise). A clean verdict stays silent.
   *  - closed (unmerged) → moot (the code won't land) → stay silent.
   * Fail-closed: if we can't confirm the state (no forge / forge throws / unexpected state) we
   * emit nothing. The verdict row itself is still persisted by the caller.
   */
  private async publishVerdict(
    f: InFlight,
    verdict: ReviewVerdict,
    live: PrStatus | undefined,
  ): Promise<void> {
    const forge = this.deps.resolveForge(f.repoPath);
    const state = live?.state;
    if (!forge) return; // no forge → can't confirm anything, emit nothing
    if (state === "merged") {
      // Critic finished after the PR merged: record findings (if any) as a post-merge comment so
      // they aren't silently dropped, then stop — there's no merge left to gate (#596 gap a).
      if (verdict.findings.length > 0 && forge.comment) {
        try {
          await forge.comment(
            f.prNumber,
            `_Critic review completed after this PR merged — recording the findings here for a follow-up._\n\n${redactSecretText(verdict.body)}\n\n${CRITIC_REVIEW_MARKER}`,
          );
        } catch (err) {
          console.warn(`[review] post-merge comment failed for ${f.sessionId}:`, err);
        }
      }
      return; // no auto-address / signal: the PR is gone, addressRound/finalRoundPending keep their buildVerdict defaults
    }
    if (state !== "open") return; // closed-unmerged (or unconfirmable) → moot, emit nothing
    try {
      const event = verdict.decision === "changes_requested" ? "REQUEST_CHANGES" : "COMMENT";
      const { url } = await forge.postReview(f.prNumber, {
        event,
        body: `${redactSecretText(verdict.body)}\n\n${CRITIC_REVIEW_MARKER}`,
      });
      verdict.url = url;
    } catch (err) {
      console.warn(`[review] postReview failed for ${f.sessionId}:`, err);
    }
    if (live?.criticBlock && resolvesCriticBlock(verdict))
      await this.dismissCriticBlock(f.sessionId, f.repoPath, f.prNumber, f.headSha);
    verdict.addressRound = await this.runAutoAddress(f, verdict, live); // reached only when the PR is open
    // The cap-th steer was just delivered when the round ADVANCES into the cap
    // (priorRound < cap → addressRound === cap). The agent is now addressing that
    // final round → dimmed FINAL badge, not orange. A round HELD at the cap
    // (addressRound === priorRound) means that final round already failed re-review
    // → confirmed stall. A moot/closed PR returns above before this, leaving the
    // buildVerdict default false. Error verdicts hold the round, so they stay false too.
    verdict.finalRoundPending =
      verdict.findings.length > 0 &&
      verdict.addressRound >= this.cap &&
      verdict.addressRound > f.priorRound;
    if (verdict.decision === "changes_requested") {
      this.deps.store.addSignal({
        repoPath: f.repoPath,
        sessionId: f.sessionId,
        kind: "critic",
        payload: `${verdict.summary}\n\n${verdict.body}`,
      });
    }
  }

  /** Dismiss the critic's earlier "changes requested" reviews after a clean verdict for
   *  `headSha`: a later comment doesn't clear them, so GitHub would block the merge for good. Never
   *  throws. A failure is counted per head (rate limits aren't) and left to
   *  {@link clearStaleCriticBlocks}. */
  private async dismissCriticBlock(
    sessionId: string,
    repoPath: string,
    prNumber: number,
    headSha: string,
  ): Promise<void> {
    const forge = this.deps.resolveForge(repoPath);
    if (!forge?.dismissCriticReviews) return;
    const prior = this.blockDismissals.get(sessionId);
    const failures = prior?.head === headSha ? prior.failures : 0;
    try {
      await forge.dismissCriticReviews(
        prNumber,
        `Resolved: the critic's re-review of ${headSha.slice(0, 7)} found nothing blocking.`,
      );
    } catch (err) {
      const spent = isRateLimitError(err) ? failures : failures + 1;
      this.blockDismissals.set(sessionId, { head: headSha, failures: spent, done: false });
      console.warn(
        `[review] dismissing the critic's change request failed for ${sessionId} PR #${prNumber} (${spent}/${MAX_BLOCK_DISMISSALS})` +
          (spent >= MAX_BLOCK_DISMISSALS ? " — giving up on this head; dismiss it by hand:" : ":"),
        err,
      );
      return;
    }
    this.blockDismissals.set(sessionId, { head: headSha, failures, done: true });
    try {
      await this.deps.refreshPr?.(sessionId);
    } catch (err) {
      console.warn(`[review] PR refresh after dismissal failed for ${sessionId}:`, err);
    }
  }

  /** Dismiss critic change requests still standing although the stored verdict for the current head
   *  is clean: an earlier dismissal failed, or a restart cut it off (driven every minute
   *  from index.ts). */
  async clearStaleCriticBlocks(candidates: { session: Session; git: GitState }[]): Promise<void> {
    for (const { session, git } of candidates) {
      if (git.state !== "open" || !git.criticBlock || !git.number || !git.headSha) continue;
      if (this.inflight.has(session.id) || this.starting.has(session.id)) continue;
      const verdict = this.deps.store.getReview(session.id);
      if (verdict?.headSha !== git.headSha || !resolvesCriticBlock(verdict)) continue;
      const tried = this.blockDismissals.get(session.id);
      if (tried?.head === git.headSha && (tried.done || tried.failures >= MAX_BLOCK_DISMISSALS))
        continue;
      await this.dismissCriticBlock(session.id, session.repoPath, git.number, git.headSha);
    }
  }

  async resumeCapacity(session: Session, git: GitState, fingerprint?: string): Promise<void> {
    const verdict = this.deps.store.getReview(session.id);
    if (
      !verdict ||
      session.status === "archived" ||
      session.autopilotPaused ||
      verdict.dismissed ||
      fingerprint !== `${verdict.headSha}:${verdict.addressRound}` ||
      verdict.addressRound >= this.cap ||
      !verdict.findings.length ||
      !this.deps.store.getRepoConfig(session.repoPath).autoAddressEnabled ||
      !this.deps.autoAddress ||
      git.state !== "open" ||
      git.headSha !== verdict.headSha
    )
      return;
    const live = await this.deps.resolveForge(session.repoPath)?.prStatus(session.branch ?? "");
    if (!live || live.state !== "open" || live.headSha !== verdict.headSha) return;
    if (!(await this.findingsCapacity(session, verdict.headSha, verdict.addressRound))) return;
    if (
      await this.deps.autoAddress(
        session.id,
        steerText(verdict.findings, git.number!, session.epicParent ? session.baseBranch : null),
      )
    ) {
      verdict.addressRound++;
      verdict.finalRoundPending = verdict.addressRound >= this.cap;
      this.deps.store.putReview(verdict);
      this.deps.onChange(session.id, verdict);
    }
  }

  private findingsCapacity(s: Session, head: string, round: number): Promise<boolean> {
    return (
      this.deps.capacity?.({
        owner: "reviewFindings",
        key: `reviewFindings:${s.id}`,
        target: s.id,
        provider: s.agentProvider ?? "claude",
        model: s.model,
        fingerprint: `${head}:${round}`,
      }) ?? Promise.resolve(true)
    );
  }

  /**
   * Close the loop: feed the verdict's findings back to the task agent and return the
   * new streak round. Only real (non-error) verdicts reach here — error verdicts are
   * counted on the separate no-progress streak in finalize(). Empty findings = clean
   * (e.g. a "comment" verdict with nothing left to fix) → reset to 0. Otherwise, if auto-address
   * is enabled and the prior round is under the cap, steer once and advance — but only
   * if the steer actually reached the agent (a dead/unreachable pane holds the round).
   * At/over the cap we stop steering and leave the round in place; the posted review,
   * the stalled badge, and (for blocking verdicts) the critic signal escalate it.
   */
  private async runAutoAddress(
    f: InFlight,
    verdict: ReviewVerdict,
    live: PrStatus | undefined,
  ): Promise<number> {
    if (verdict.findings.length === 0) return 0; // clean → streak resets
    const enabled =
      !!this.deps.autoAddress && this.deps.store.getRepoConfig(f.repoPath).autoAddressEnabled;
    // Loop off (never on, or toggled off mid-streak) → clear the streak so the badge
    // doesn't keep showing a stale "round N/3" for a loop that's no longer running.
    if (!enabled) return 0;
    // Note: a fresh, unrelated finding introduced on a later push still counts toward
    // this streak rather than resetting — the cap bounds total agent churn per PR, which
    // is fine for the prototype. Revisit if per-issue rounds become the intended model.
    if (f.priorRound >= this.cap) return f.priorRound; // gave up → hold (stalled badge persists)
    // The PR's still-open check lives in publishVerdict() (it also gates postReview + the
    // critic signal), so reaching here already means the PR is open — just steer.
    // autoAddress (SessionService.reply) liveness-checks the pane and resolves false for a
    // dead one, so a steer that can't land normally reports false. A rejection is now only a
    // narrow race — the pane dies between the liveness check and herdr.send — and still
    // counts as not-delivered: the round must not advance on a steer that never landed,
    // and the rejection must not strand finalize().
    if (this.deps.capacity) {
      const task = this.deps.store.get(f.sessionId);
      if (!task || !(await this.findingsCapacity(task, verdict.headSha, f.priorRound)))
        return f.priorRound;
    }
    // #3426: CI red on the head this critic reviewed (finalize's live read) → the CI steerers held
    // it for us; carry it in this one steer — unless PR Steward owns this PR's CI (#4146).
    const ciRed =
      live?.headSha === f.headSha &&
      live.checks === "failure" &&
      !stewardDefers(this.deps.store.getRepoConfig(f.repoPath), live);
    let delivered = false;
    try {
      delivered = await this.deps.autoAddress!(
        f.sessionId,
        steerText(verdict.findings, f.prNumber, f.epicBase, ciRed ? failingChecks(live!) : null),
      );
    } catch (err) {
      console.warn(`[review] auto-address steer failed for ${f.sessionId}:`, err);
    }
    if (delivered && ciRed) {
      console.log(
        `[review] combined CI+findings steer ${f.sessionId} head=${f.headSha.slice(0, 7)}`,
      );
      this.deps.onCiSteered?.(f.sessionId, f.headSha);
    }
    return delivered ? f.priorRound + 1 : f.priorRound; // no progress if it didn't land
  }

  /** Assemble the full session verdict from buildVerdictCore (the pure normalize + scope
   *  backstop + summary-fallback, now shared with the standalone PR critic in ./critic-core)
   *  plus the session-specific streak/note fields. The core decides decision/summary/body/
   *  findings/patchId byte-identically to before; this method only stamps on the per-session
   *  bookkeeping (finalize() overwrites the streak/error/round fields for the non-clean paths). */
  /** `cause` is non-null ONLY for a genuine no-verdict run, classified once by tick(). Callers that
   *  can't produce one pass null and the critic's own summary prose stands. */
  private buildVerdict(
    f: InFlight,
    raw: RawVerdict | null,
    cause: NoVerdictCause | null = null,
  ): ReviewVerdict {
    const core = buildVerdictCore(raw, f.baseSha, f.files, f.patchId, f.sessionId, {
      late: f.demotionActive,
    });
    const drift =
      f.planShown && core.decision !== "error" ? normalizePlanDrift(raw?.planDrift) : null;
    return {
      sessionId: f.sessionId,
      headSha: f.headSha,
      // Fingerprint of this run's diff; a later identical head skips re-review. NOT recorded
      // for an error verdict (timeout/unparseable): that's a transient failure to retry, so a
      // content-identical rebase must re-review rather than inherit the stale error.
      patchId: core.patchId,
      decision: core.decision,
      // When a code is set the summary is "" and the UI renders the code per-locale (mirrors
      // PlanGate.summaryCode); otherwise the critic's own prose stands.
      summary: cause ? "" : core.summary,
      summaryCode: cause?.code ?? null,
      body: core.body,
      findings: core.findings,
      // #2165 — the full declared list (important + capped nits). `findings` above stays the
      // blocking projection of it, which is what every consumer in this loop gates on.
      findingsMeta: core.findingsMeta,
      addressRound: 0, // publishVerdict() overwrites with the streak round (finalize()'s error path holds priorRound)
      addressCap: this.cap, // surface the live cap so the UI badge need not mirror it
      // streakReviews increments on ANY finalized verdict with findings (regardless of
      // publish/steer outcome) and resets on clean — finalize() overwrites for findings/error;
      // a clean (findings:[]) verdict keeps this 0 reset. reviewedPatchIds tracks the churn/
      // revert dedup set: clean → [] (set above), findings → dedup append, error → preserve;
      // finalize() overwrites for the non-clean branches.
      streakReviews: 0,
      reviewedPatchIds: [],
      errorRound: 0, // finalize() overwrites on an error verdict
      autoRetryAt: null, // finalize() schedules it on an error verdict (scheduleErrorRetry)
      finalRoundPending: false, // finalize() sets this on a real verdict
      finalRoundTimeoutMs: DEFAULT_FINAL_ROUND_TIMEOUT_MS, // live escalation timeout
      seenNoteIds: f.seenNoteIds, // carry the per-round note dedup set forward
      // #2155 — non-blocking measurement, read by nothing in this loop. Two guards: a run that was
      // shown no plan had nothing to compare against, and an `error` verdict measured nothing at
      // all (there is no reviewed diff behind it), so both record null = not measured.
      planDrift: drift,
      planDriftNote: drift ? normalizePlanDriftNote(raw?.planDriftNote) : null,
      updatedAt: this.now(),
    };
  }

  /** Nothing more to do for this head — the two ways that can be true, so `consider` carries one
   *  branch instead of five. Both are bypassed by `force`, which the caller applies.
   *
   *  1. Already REVIEWED it. Except a spawn-abort row: the critic never ran (e.g. the pool had no
   *     usable account), so the head is NOT reviewed — re-attempt every poll (cheap: a still-cold
   *     pool aborts again pre-spawn) so the review self-heals once the pool warms.
   *  2. Already REFUSED it (#1944). The composition is deterministic, so re-attempting just
   *     re-allocates a probe worktree to reach the same verdict. Only a `failed` notice carries an
   *     inputKey; a `clamped` one never suppresses anything. NOTE this does not self-clear the way
   *     (1) does: once the plan is clamped the residual overage is
   *     priorFindings/authorNotes/task/issueBody, none of which a new head changes — so it refuses
   *     on every push until an operator clears the notice (see refuseOversizedSpawn). */
  private headAlreadySettled(
    sessionId: string,
    prior: ReviewVerdict | null,
    headSha: string,
  ): boolean {
    if (this.cancelledHeads.get(sessionId) === headSha) return true; // operator cancelled this head
    // A technical failure on this head is settled only until its scheduled retry is due.
    if (prior?.headSha === headSha && !prior.spawnAborted && !errorRetryDue(prior, this.now()))
      return true;
    return this.deps.store.getSpawnNotice(sessionId, "review")?.inputKey === headSha;
  }

  /** Fit the critic prompt to the OS argv budget (#1944), record whatever that cost, and launch —
   *  returning the terminal id, or null when the critic did not start. Both null paths leave the
   *  worktree reaped, so the caller only has to stop.
   *
   *  Split out of `begin`, which is already a long orchestration sitting at its complexity bar; the
   *  unit is cohesive on its own terms ("produce a running critic, or don't"). */
  private async fitAndSpawn(
    session: Session,
    headSha: string,
    worktreePath: string,
    prompt: {
      plan: string | null;
      planCurrent: string | null;
      reviewPolicy: string | null;
      composePrompt: (v: ComposeVars) => string;
      assemble: SpawnAssembler;
    },
  ): Promise<string | null> {
    const fitted = fitCriticPrompt(
      prompt.plan,
      prompt.planCurrent,
      prompt.reviewPolicy,
      prompt.composePrompt,
      prompt.assemble,
    );
    if (!fitted.ok) {
      this.refuseOversizedSpawn(session, headSha, worktreePath, fitted);
      return null;
    }
    if (fitted.clamps.length) this.recordClamp(session, fitted.clamps);
    // A spawn that needed NO clamp is the all-clear: drop any stale notice so the badge stops
    // adorning. A clamped spawn keeps the fresh `clamped` row written just above.
    else if (this.deps.store.clearSpawnNotice(session.id, "review")) {
      this.deps.onSpawnNotice?.(session.id);
    }

    // The worktree is checked out at the UNTRUSTED PR head; a malicious PR could commit a
    // strict-JSON verdict / `-o` fallback to short-circuit the real critic (see
    // scrubStaleVerdictArtifacts). Scrub HERE — after rebaseSkip, which can re-materialize a
    // committed artifact — right before spawn.
    scrubStaleVerdictArtifacts(worktreePath, VERDICT_FILE, VERDICT_BODY_FILE);
    const aux = prompt.assemble(fitted.prompt);
    try {
      const started = await this.deps.herdr.start(
        `review ${session.desig}`,
        worktreePath,
        aux.wrapped,
        aux.spawnEnv,
      );
      return started.terminalId;
    } catch (err) {
      console.warn(`[review] spawn failed for ${session.id}:`, err);
      // #1944 backstop. The ladder above should make this unreachable on Linux — it clamps against
      // a page size pinned to the SMALLEST supported value, so it can only ever refuse early. But
      // the per-element cap is not the only way an exec can be too big: the WHOLE-argv limits
      // (`ARG_MAX`, macOS `kern.argmax`) are not modelled at all. If the kernel says the argv was
      // the problem, that must reach the operator like any other refusal rather than dying in this
      // console.warn — the whole point of the issue.
      if (err instanceof OversizedArgvError) {
        this.refuseOversizedSpawn(session, headSha, worktreePath, {
          reason: "over-budget",
          detail: err.message,
        });
        return null;
      }
      this.deps.worktree.remove(worktreePath);
      return null;
    }
  }

  /** #1944: a clamp is never silent — a structured log line plus a `clamped` sidecar row, which the
   *  badge renders in its own tone so a verdict formed on a truncated plan is visibly distinct from
   *  a clean one. NEVER writes `reviews`: a synthetic row there carries `findings: []`. */
  private recordClamp(session: Session, clamps: ClampRecord[]): void {
    const detail = describeClamps(clamps);
    console.warn(
      `[review] prompt clamped to fit the OS argv limit for ${session.id} (${session.desig}): ${detail}`,
    );
    try {
      if (
        this.deps.store.putSpawnNotice({
          sessionId: session.id,
          kind: "review",
          severity: "clamped",
          detail,
          inputKey: null,
          updatedAt: this.now(),
        })
      ) {
        this.deps.onSpawnNotice?.(session.id);
      }
    } catch (err) {
      console.warn(`[review] clamp notice failed for ${session.id}:`, err);
    }
  }

  /**
   * #1944: the prompt cannot be made to fit, so refuse — visibly, and WITHOUT writing a `reviews`
   * row (`publishSpawnAbort` sets `findings: []`, which would wipe the findings the implementing
   * agent is mid-way through addressing — every round, since the failure is deterministic).
   *
   * NO STEER here, unlike the plan gate. The plan gate steers because the planning agent can
   * shorten a plan; at this site the residual overage after clamping the plan is `priorFindings` /
   * `authorNotes` / `task` / `issueBody`, none of which the implementing agent can shrink, so a
   * message to it would be noise. Note this means a refusal here does NOT self-clear on the next
   * push: `headSha` changes but the composition does not, so it recurs until an operator clears the
   * notice. That permanent-block risk is stated in the plan's Risks; the notice, the badge and the
   * Retry affordance are the whole recourse under clamp-only scope.
   */
  private refuseOversizedSpawn(
    session: Session,
    headSha: string,
    worktreePath: string,
    fitted: { reason: SpawnNoticeReason; detail: string },
  ): void {
    console.warn(
      `[review] refusing to spawn the critic for ${session.id} (${session.desig}): ${fitted.detail}`,
    );
    try {
      if (
        this.deps.store.putSpawnNotice({
          sessionId: session.id,
          kind: "review",
          severity: "failed",
          reason: fitted.reason,
          detail: fitted.detail,
          inputKey: headSha,
          updatedAt: this.now(),
        })
      ) {
        this.deps.onSpawnNotice?.(session.id);
      }
    } catch (err) {
      console.warn(`[review] refusal notice failed for ${session.id}:`, err);
    }
    this.deps.worktree.remove(worktreePath);
  }

  /**
   * A spawn that never started: a plugin `abortSpawn`, or a membrane that cannot launch the agent
   * binary (#2111). Reap the worktree and surface WHY as a visible `error` verdict instead of
   * failing silently — the badge reads "REVIEW ERR: <reason>" rather than a generic failure or a
   * misleading "critic did not produce a verdict". Self-heals: the next consider() that lands a
   * real verdict overwrites it.
   *
   * The two differ only in who authored the reason. A plugin's is plugin DATA and rides through as
   * prose; a refusal's is Shepherd's own, so it travels as a sentinel CODE the UI localizes, and its
   * `reason` (the launcher's output, host paths and all) is logged rather than stored.
   */
  private publishUnstarted(
    patch: { aborted: PluginSpawnAborted } | { refused: SpawnRefusal },
    session: Session,
    git: GitState,
    worktreePath: string,
    prior: ReviewVerdict | null,
  ): void {
    const refused = "refused" in patch;
    const reason = refused ? patch.refused.reason : patch.aborted.reason;
    console.warn(
      `[review] ${refused ? "spawn refused" : "onSpawn aborted"} for ${session.id}: ${reason}`,
    );
    this.deps.worktree.remove(worktreePath);
    if (refused) this.publishSpawnAbort(session, git, "", prior, patch.refused.summaryCode);
    else this.publishSpawnAbort(session, git, reason, prior);
  }

  /**
   * Persist an onSpawn-abort (the critic never spawned — e.g. the claude-swap pool had no usable
   * account) as a visible `error` verdict carrying the abort reason. The row is flagged
   * `spawnAborted` so consider()'s same-head dedup re-attempts it (the head was never reviewed) —
   * which means consider() reaches here again every poll while the pool stays cold; the (headSha,
   * reason) dedup below keeps that from churning putReview/onChange every tick. The verdict is
   * intentionally NOT findings-bearing (findings:[]) and preserves the prior streak/error counters,
   * so an abort neither trips the spawn ceiling nor escalates the consecutive-error stall — it is a
   * pre-spawn refusal, not a finished critic run.
   */
  private publishSpawnAbort(
    session: Session,
    git: GitState,
    reason: string,
    prior: ReviewVerdict | null,
    summaryCode: ReviewSummaryCode | null = null,
  ): void {
    // A plugin abort's `reason` is plugin-authored DATA and passes through verbatim; a
    // Shepherd-authored refusal (#2111) instead carries a sentinel and an EMPTY summary, per the
    // `summary`/`summaryCode` contract on ReviewVerdict.
    const summary = reason.slice(0, 100);
    if (alreadySurfaced(prior, git.headSha!, summary, summaryCode)) return; // no churn
    const verdict: ReviewVerdict = {
      sessionId: session.id,
      headSha: git.headSha!,
      patchId: "", // transient: a later identical head must re-attempt, not inherit this abort
      decision: "error",
      summary,
      summaryCode,
      body: "",
      findings: [],
      addressRound: prior?.addressRound ?? 0,
      addressCap: this.cap,
      streakReviews: prior?.streakReviews ?? 0,
      reviewedPatchIds: prior?.reviewedPatchIds ?? [],
      errorRound: prior?.errorRound ?? 0,
      finalRoundPending: prior?.finalRoundPending ?? false,
      finalRoundTimeoutMs: prior?.finalRoundTimeoutMs ?? DEFAULT_FINAL_ROUND_TIMEOUT_MS,
      seenNoteIds: prior?.seenNoteIds ?? [],
      spawnAborted: true, // exempt from the same-head dedup → auto path re-attempts when the pool warms
      updatedAt: this.now(),
    };
    this.deps.store.putReview(verdict);
    this.deps.onChange(session.id, verdict);
  }

  /** Find a live herdr agent that was spawned for a review run, resolved by NAME first
   *  ("review TASK-<n>"), falling back to the worktree cwd. An empty/falsy `label` (session gone)
   *  skips the name match entirely — it would otherwise match every gone-session lookup and close
   *  an unrelated agent. The name match runs through `agentsHoldingName`, so on a herdr that sends
   *  no `agent.name` the reviewer is still found by its TAB label instead of silently degrading to
   *  the cwd fallback (#2033). Tab labels are read best-effort and only when there is a label to
   *  match. Returns undefined when no live agent matches. */
  private async findSquatter(label: string, cwd: string): Promise<HerdrAgent | undefined> {
    const agents = await this.deps.herdr.listAsync();
    const byName = label
      ? (
          await withLazyTabLabels(this.deps.herdr, (labels) =>
            agentsHoldingName(agents, label, labels),
          )
        )[0]
      : undefined;
    return byName ?? agents.find((a) => a.cwd === cwd);
  }

  /** Boot recovery, called once at boot: {@link reapOrphans}. No critic starts until it ends (#4172):
   *  `consider()` defers meanwhile, and each deferred session is re-considered afterwards against its
   *  fresh store row, where the normal guards apply (a re-kick that already claimed the slot makes
   *  the replay skip). The gate opens even if the reap throws, so a failed recovery can't disable the
   *  critic; the error still propagates. Returns reapOrphans' re-kick ids. */
  async recoverAtBoot(): Promise<string[]> {
    this.recovering = true;
    try {
      return await this.reapOrphans();
    } finally {
      this.recovering = false;
      this.replayBootDeferred();
    }
  }

  private replayBootDeferred(): void {
    const deferred = [...this.bootDeferred];
    this.bootDeferred.clear();
    for (const [id, { git, force }] of deferred) {
      const s = this.deps.store.get(id);
      if (!s) continue; // session gone
      void this.consider(s, git, { force }).catch((err) =>
        console.warn(`[review] deferred consider failed for ${id}:`, err),
      );
    }
  }

  /** Boot reconcile: close dangling `reviewer_spawns` rows from the last run and kill
   *  any still-alive orphaned critic processes.
   *
   *  An "orphan" is a review that was in flight when the server last restarted. Because
   *  `inflight` is in-memory only, tick() never finalizes it; the still-alive `claude`
   *  holds the stable herdr name "review TASK-<n>", and the next consider() for that
   *  session collides with `agent_name_taken`. This sweep detects and reaps them.
   *
   *  The orphan SIGNAL is the surviving disposable worktree — finalize() always removes
   *  it, so a present worktree means finalize() NEVER ran (i.e., a true restart-orphan).
   *  A row whose worktree is already gone (finalize ran but the row was left uncompleted,
   *  e.g. captureUsage threw) is NOT an orphan: it's a completed-but-unclosed row.
   *  We close those too (step a), but we do NOT reap/drop/re-kick them — preserving any
   *  genuine-timeout `error` verdict's errorRound/streak escalation accounting.
   *
   *  Returns the taskSessionIds that should be re-kicked by the caller (index.ts wiring
   *  in a separate task). Logs a one-line summary of what was reaped. */
  async reapOrphans(): Promise<string[]> {
    const reKick: string[] = [];
    let danglingClosed = 0;
    let orphansReaped = 0;

    for (const row of this.deps.store.listReviewerSpawns()) {
      // Only handle uncompleted review rows; plan_gate/recap are handled elsewhere.
      if (row.kind !== "review" || row.completedAt != null) continue;
      // Defensive: if already tracked in-memory (shouldn't be at boot, but guard anyway).
      if (this.inflight.has(row.taskSessionId) || this.starting.has(row.taskSessionId)) continue;

      // Wrap the entire row body so one bad row cannot abort the sweep.
      try {
        const result = await this.reapOneOrphanRow(row);
        if (result.kind === "dangling") {
          danglingClosed++;
        } else if (result.kind === "orphan") {
          orphansReaped++;
          if (result.reKickId) reKick.push(result.reKickId);
        }
      } catch (err) {
        console.warn(`[review] reapOrphans: error processing row ${row.reviewerSessionId}:`, err);
      }
    }

    console.warn(
      `[review] reapOrphans: ${orphansReaped} orphan(s) reaped, ${danglingClosed} dangling row(s) closed`,
    );
    return reKick;
  }

  /** Process a single uncompleted reviewer_spawns row during the boot orphan sweep.
   *  Returns `{ kind: "dangling" }` for rows whose worktree is already gone (finalize ran),
   *  or `{ kind: "orphan", reKickId }` for true restart-orphans (worktree still present).
   *  Always closes the DB row first. Never throws — caller's try/catch scopes the error. */
  private async reapOneOrphanRow(
    row: ReviewerSpawnRow,
  ): Promise<{ kind: "dangling" } | { kind: "orphan"; reKickId: string | null }> {
    // a. Always close the dangling row first — read real usage when available, else NULL (so the
    //    row is never re-listed every boot). null (an unresolved Codex rollout) books
    //    NULL token columns (unknown, backfillable), NOT 0 — 0 is reserved for a resolved-but-empty
    //    transcript (issue #1816).
    const usage = await this.readUsage(
      row.worktreePath,
      row.reviewerSessionId,
      row.reviewerProvider,
      row.model,
    ).catch(() => null); // best-effort: unreadable usage records NULL tokens (backfillable)
    this.deps.store.completeReviewerSpawn(row.reviewerSessionId, usage, this.now());
    this.codexResolver.reset(row.reviewerSessionId); // row closed → drop its resolver entry

    // b. Worktree gone → finalize already ran; just a dangling completion row.
    //    Do NOT reap/drop/re-kick — preserves genuine-timeout error verdict accounting.
    if (!this.worktreeExists(row.worktreePath)) {
      return { kind: "dangling" };
    }

    // c. True orphan: the disposable worktree still exists → finalize never ran.
    const s = this.deps.store.get(row.taskSessionId);
    // Free the name AND kill the still-alive claude process by closing its herdr tab.
    // Resolve by NAME first ("review TASK-<n>"), fall back to cwd only as a safety net
    // (avoids a second list() call for the name-absent case when the session is gone).
    const squatter = await this.findSquatter(s ? `review ${s.desig}` : "", row.worktreePath);
    if (squatter) await this.deps.herdr.closeTab(squatter.tabId, { allowLastTab: true });
    // Remove the worktree AFTER freeing the name so the herdr slot is open before
    // the worktree is gone (mirrors plan-gate's ordering invariant).
    this.deps.worktree.remove(row.worktreePath);

    // Re-engage only when the session is still present — a gone session needs no kick.
    if (!s) return { kind: "orphan", reKickId: null };

    // An error verdict here usually means a scheduled same-head retry was cut off by the restart.
    // Keep the row and charge the interrupted attempt to its head's budget (rather than dropping it,
    // which reset the counter and backoff — a crash loop could retry forever): the re-kick's plain
    // consider() then stays head-deduped until the retry is due again, and the sweep re-runs it.
    // Non-error verdicts are left intact: the re-kick re-reviews them under normal rules (on a moved
    // head, within the spawn ceiling), which preserves their streak accounting — no dropReview reset.
    const prior = this.deps.store.getReview(row.taskSessionId);
    if (prior?.decision === "error")
      this.chargeFailedAttempt(s.repoPath, s.id, prior, "interrupted by a restart");
    return { kind: "orphan", reKickId: row.taskSessionId };
  }

  snapshot(): Record<string, ReviewVerdict> {
    return this.deps.store.snapshotReviews();
  }

  /** Session ids with a critic run currently in flight (for client bootstrap). */
  reviewingIds(): string[] {
    return [...this.inflight.keys()];
  }

  /** #3426: a critic run on exactly this head is in flight and not yet settled, so the CI-fix
   *  steerers hold that head's red CI — finalize() folds it into the findings steer, or releases
   *  it (clean / error) for the normal CI steer. The pre-spawn `starting` window is not held. */
  ciSteerHeld(sessionId: string, headSha: string): boolean {
    const f = this.inflight.get(sessionId);
    return !!f && !f.ciReleased && f.headSha === headSha;
  }

  protected runDeps() {
    return this.deps;
  }
  protected nowMs() {
    return this.now();
  }
  protected runTimeoutMs() {
    return this.timeoutMs;
  }
  protected markCancelled(f: InFlight) {
    this.cancelledHeads.set(f.sessionId, f.headSha);
  }

  forget(sessionId: string): void {
    // Clear any mid-spawn claim: a begin() suspended in either gh fetch (author-notes or
    // issue-body) checks this on resume and aborts, so an archived session can't get a critic
    // run after forget().
    this.starting.delete(sessionId);
    this.bootDeferred.delete(sessionId); // a forgotten session must not be re-considered after boot
    const f = this.inflight.get(sessionId);
    if (f) {
      void this.deps.herdr.stop(f.terminalId).catch(() => {}); // best-effort: teardown; pane may already be gone
      this.deps.worktree.remove(f.worktreePath);
      this.dropInflight(sessionId, f);
      this.deps.onReviewing?.(sessionId, false);
    }
    this.deps.store.dropReview(sessionId);
    this.cancelledHeads.delete(sessionId);
    this.blockDismissals.delete(sessionId);
  }

  /** Drop an in-flight critic AND release its resolver entry. The two must stay coupled: the
   *  resolver's cache + backoff are keyed per spawn and never reused, so a run dropped without a
   *  reset (force-re-review, archive, finalize) is retained for the server's lifetime. Every
   *  `inflight.delete` goes through here so a future early-abort path can't forget it. Deletes
   *  only if `f` still owns the slot: a finalize reaped mid-await must not remove a newer run that
   *  claimed it (#4163). */
  protected dropInflight(sessionId: string, f: InFlight): void {
    if (this.inflight.get(sessionId) === f) this.inflight.delete(sessionId);
    this.codexResolver.reset(f.criticSessionId);
  }
}

/** #1812 finding A: read the session's WORKING `.shepherd-plan.md` from the LIVE session worktree.
 *  null when absent/unreadable. Mirrors plan-gate.ts's reader — the plan file is git-excluded, so
 *  this MUST be passed `session.worktreePath` (never the critic's detached head checkout, where it
 *  can never exist). */
const PLAN_FILE = ".shepherd-plan.md";
function defaultReadPlan(worktreePath: string): string | null {
  const p = join(worktreePath, PLAN_FILE);
  if (!existsSync(p)) return null;
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

/** Fit the critic prompt inside the OS argv budget, or report a refusal (#1944).
 *
 *  THE PLAN AND THE REVIEW POLICY ARE THE ONLY CLAMPABLE BLOCKS here, in that order. `task` and
 *  `issueBody` are human-authored ground truth — `stripPlanLineRefs`' doc exempts exactly those two
 *  from mutation for the same reason — and `priorFindings`/`authorNotes` are CONSUMED-ONCE: the next
 *  row is built only from this round's output, and `seenNoteIds` is derived before assembly and
 *  already marks those notes delivered, so a dropped one could never be re-raised or re-fed. Nor
 *  are the operator's task amendments (#2225) — those ARE the third piece of
 *  human-authored ground truth alongside `task` and `issueBody`, so truncating one would silently
 *  narrow an authorization the operator gave; they are bounded at the point of entry instead
 *  (AMENDMENT_MAX_CHARS, times the block's own item cap). `diffBase` is a SHA, not the diff.
 *
 *  ORDER IS THE POLICY DECISION: the plan blocks give way first, the edited working file before the
 *  approved snapshot. They are the larger and more redundant blocks (the critic can re-derive intent
 *  from the task + issue body), whereas the review policy is short, already hard-capped on read, and
 *  states rules that exist nowhere else in the prompt.
 *
 *  NEITHER BLOCK PRESENT — still measured. A plan-less, policy-less session (the common case) has
 *  nothing CLAMPABLE, but its prompt is not thereby bounded: `session.prompt`, `issueBody`,
 *  `priorFindings` and `authorNotes` can exceed the argv limit between them. Skipping the budget
 *  would let the spawn die on E2BIG and land in begin's bare `catch` — no spawn_notices row, no
 *  badge, no suppression: a silent failure on the branch most sessions take. An empty `specs`
 *  list still enforces the terminal guarantee: it fits, or it refuses `over-budget` and the
 *  operator sees it.
 *
 *  Both clamp flags are DERIVED, never passed in: each is true exactly when the composed text
 *  differs from what the agent wrote, so an un-clamped prompt stays byte-identical. */
function fitCriticPrompt(
  plan: string | null,
  planCurrent: string | null,
  reviewPolicy: string | null,
  compose: (v: ComposeVars) => string,
  assemble: SpawnAssembler,
): FitResult {
  const specs: ClampSpec[] = [];
  // The edited working file gives way FIRST — it is the redundant block. The review measures
  // against the APPROVED snapshot, and this one exists only to show THAT the plan was rewritten
  // after approval, so a stub of it still does its job. Hence no `minUseful` either: the
  // "plan-unreviewable" refusal must stay keyed to the plan the verdict is actually formed against.
  if (planCurrent) {
    specs.push({ id: "planCurrent", kind: "text", text: planCurrent, mode: "head-tail" });
  }
  if (plan) {
    specs.push({
      id: "plan",
      kind: "text",
      text: plan,
      mode: "head-tail",
      minUseful: planUsefulFloor(Buffer.byteLength(plan, "utf8")),
    });
  }
  // `head` (not `head-tail`): a policy is read top-down, so its opening rules are the ones worth
  // keeping, and it carries no trailing section the prompt tells the critic to look for.
  if (reviewPolicy) {
    specs.push({ id: "reviewPolicy", kind: "text", text: reviewPolicy, mode: "head" });
  }
  return fitAssembledPrompt({
    ...spawnBudget(assemble),
    specs,
    compose: (v) =>
      compose({
        plan: plan ? (v.plan as string) : null,
        planClamped: plan ? v.plan !== plan : false,
        planCurrent: planCurrent ? (v.planCurrent as string) : null,
        planCurrentClamped: planCurrent ? v.planCurrent !== planCurrent : false,
        reviewPolicy: reviewPolicy ? (v.reviewPolicy as string) : null,
      }),
  });
}
