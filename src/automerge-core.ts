import type { ChecksState, MergeStateStatus, PrStatus } from "./forge/types";
import type { ReviewDecision } from "./types";
import type { ManualStep } from "./manual-steps";
import { signedOff, type SignoffAuthority } from "./signoff";
import { checksCleared } from "./checks-gate";
import {
  approvalsHolding,
  codeReviewHolding,
  criticBlocksRebaseUnderCodeReview,
  criticBlocksUnderCodeReview,
} from "./forge/claude-ship";
import { isDefiniteConflict } from "./pr-conflict";

/** How long a conflict-path rebase steer suppresses a re-steer for the SAME head. A conflicting
 *  head never moves, so a permanent per-head dedup would wedge the PR below rebaseCap forever
 *  (the cap check lives behind needsRebase). Expiring it is what lets the cap be reached. */
export const REBASE_DEDUP_TTL_MS = 10 * 60_000;

/** How long that same steer marks the session as train-owned, so autopilot's CI-fix loop stands
 *  down. 2x the dedup TTL so a train re-steering exactly on the dedup boundary always refreshes
 *  ownership BEFORE it lapses — at 1x the two windows race and a spurious CI_FIX_STEER fires. */
export const OWNERSHIP_TTL_MS = 2 * REBASE_DEDUP_TTL_MS;

/** #3221: how long a CI repo's PR may sit at `checks:"none"` on one head, while GitHub already
 *  calls it mergeable (`clean`), before the train stops reading it as "CI not started yet" and
 *  reports `checks_absent` — a path/branch filter evidently skipped CI for this PR. */
export const CHECKS_ABSENT_MS = 10 * 60_000;

/** Why the merge train is holding — surfaced on automerge:status. */
export interface MergeHoldReason {
  code:
    | "disabled"
    | "rebase_cap"
    | "idle"
    | "manual_steps"
    | "stacked"
    | "migrations"
    | "protected_paths";
  /** A desig (rebase_cap / manual_steps / stacked / migrations / protected_paths) for the
   *  operator banner. */
  detail?: string;
  /** The affected session's id, so the push deep-link selects it (rebase_cap / manual_steps /
   *  stacked / migrations). */
  sessionId?: string;
}

export type MergeDecision =
  | { kind: "merge"; sessionId: string; prNumber: number; headSha: string | null }
  | { kind: "rebase"; sessionId: string; headSha: string | null; conflict: boolean }
  | { kind: "hold"; reason: MergeHoldReason };

/** The slice of one full-auto session the merge core reasons over. */
export interface MergeSessionView {
  id: string;
  desig: string;
  state: PrStatus["state"];
  checks: ChecksState;
  /** True when the repo has no CI to wait on (GitHub + no PR-triggered workflow): a terminal checks:"none"
   *  counts as cleared for merge. Projected from the cached GitState's noCi. */
  noCi: boolean;
  /** True when the repo has no CI AND the operator has not opted in to merging without it
   *  (`mergeWithoutCi`, #3104): a cleared checks:"none" PR is otherwise ready but held as `no_ci`. */
  noCiHold: boolean;
  /** A CI repo's PR has reported no checks on its current head for {@link CHECKS_ABSENT_MS} while
   *  GitHub calls it `clean` (#3221): held as `checks_absent` rather than `checks_pending`. Absent = false. */
  checksAbsent?: boolean;
  /** #4653: set only alongside `checksAbsent`, once the workflow `paths`/`branches` filters prove
   *  no workflow runs for this head (see `prCiMayRun`). Clears the CI gate for its `checks:"none"`.
   *  Absent = false. */
  checksSkipped?: boolean;
  /** #4653: the critic starts only once CI clears (`claudeReviewSkipsCritic` with no Claude Code
   *  Review check on the head — review.ts `reviewable`), so it never starts for a `checksSkipped`
   *  head. Absent = false. */
  criticNeedsCi?: boolean;
  /** The Claude Approvals check on the head (#4145), kept out of `checks`. Pending/failure holds
   *  the merge as `approval_pending`. Absent = no such check. */
  claudeApprovals?: ChecksState;
  /** #4147: the Claude Code Review check standing in for the critic on this head (see
   *  `codeReviewGate`). Present ⇒ it replaces the critic-verdict gate: pending holds as
   *  `code_review_pending`, failure as `code_review_failed`. Absent = the critic gates. */
  codeReviewGate?: ChecksState;
  /** The repo defers to Claude Ship's PR Steward and Steward watches this PR (#4146,
   *  `stewardDefers`): the train never rebases it. A conflict / red-CI gate reads
   *  `steward_watching` (Steward fixes those itself); behind-only reads `steward_behind`. Absent =
   *  false. */
  stewardDefers?: boolean;
  /** null = host still computing; treat as not-yet-mergeable. */
  mergeable: boolean | null;
  /** GitHub branch-protection merge state; absent on forges that do not supply it. */
  mergeStateStatus?: MergeStateStatus;
  /** The critic's own "changes requested" review stands on the PR (`PrStatus.criticBlock`), which
   *  by itself makes GitHub report `blocked`. Absent = false. */
  criticBlock?: boolean;
  number: number | null;
  headSha: string | null;
  /** false = up-to-date; true = behind main (rebase); null = unknown (never merge). */
  behind: boolean | null;
  reviewDecision: ReviewDecision | null;
  reviewHeadSha: string | null;
  /** The verdict records a pre-spawn abort (the critic never ran, e.g. no usable account), not a
   *  review. Absent = false. */
  reviewSpawnAborted?: boolean;
  /** The PR is a draft (not ready-for-review). false when unknown/no PR. */
  isDraft: boolean;
  /** The PR sits in its base's merge queue, or the train just enqueued it (#3223). The queue owns
   *  it now: never merged again, never rebased — the train moves on to the next ready PR. Absent =
   *  false. */
  queued?: boolean;
  /** A human submitted an APPROVED review on the PR (forge data). */
  humanApproved: boolean;
  /** The latest critic verdict's discrete findings ([] = clean / none). */
  findings: string[];
  /** Consecutive auto-rebase attempts already spent on this session. */
  rebaseCount: number;
  /** The head SHA a rebase was last steered for; when it equals headSha a rebase is
   *  already outstanding/in-progress, so the core must not re-steer or re-bump. */
  rebaseSteeredHead: string | null;
  /** Epoch ms of that steer; null when never steered. On the CONFLICT path the dedup above
   *  expires after REBASE_DEDUP_TTL_MS so the cap becomes reachable on a head that never moves. */
  rebaseSteeredAt: number | null;
  /** True while the agent is working (status running|blocked). The train has no tick-level
   *  idleness filter of its own — buildState filters only archived+fullAuto — unlike
   *  autopilot.tick(), so without this the conflict path would re-steer mid-resolution. */
  busy: boolean;
  /** True when this PR's merge is backed off (CAP rapid failures on the current head,
   *  inside the backoff window) → the core skips it so siblings can still merge. */
  mergeBlocked: boolean;
  /** True when this PR belongs to a GitHub stack on its CURRENT head (#2059). The train never
   *  lands one: merging a layer also lands every unmerged layer below it, and those layers were
   *  never gated by our CI check or the critic. Surfaced as a named `stacked` hold, NOT as a
   *  merge error — so it costs the session none of its MERGE_ERROR_CAP budget. The operator
   *  lands it from the Backlog, where the stack is visible. */
  stacked: boolean;
  /** True when this PR is a child of an incremental-landing epic (it targets the default branch
   *  directly) AND touches database-migration paths on its CURRENT head — or that could not be
   *  determined (fail closed). The train never lands it: a migration needs a human to run and
   *  verify it, and an incremental child ships straight to the default branch. Surfaced as a named
   *  `migrations` hold. Unlike `stacked` it does NOT stop the rebase path: the PR is still kept
   *  current with its base (a plain rebase is correct for it), it is just never merged. */
  migrations: boolean;
  /** #4587: the protected files this PR touches on its CURRENT head ([] = none, or the repo's
   *  hold is off). Absent = []. */
  protectedFiles?: string[];
  /** #4587: the changed-path list could not be read (or may be truncated) — fail closed, held
   *  like a match. Absent = false. */
  protectedUnknown?: boolean;
  /** #4587: the head the operator signed the protected-path changes off for; null = none. Only
   *  that exact head clears the hold. Absent = null. */
  protectedSignoffHead?: string | null;
  /** Manual operator steps detected in the PR body (#1059); [] when none. A non-`POST-MERGE`
   *  step that is still un-acked (`manualStepsAckedAt == null`) holds auto-merge (#1060). */
  manualSteps: ManualStep[];
  /** Epoch ms the operator acknowledged the manual steps; null until acked. */
  manualStepsAckedAt: number | null;
}

export interface MergeRepoState {
  enabled: boolean;
  /** When on, a clean critic verdict for the CURRENT head gates the merge. */
  criticEnabled: boolean;
  /** Per-repo draft mode — merges are gated on sign-off (defense-in-depth, see readyToMerge). */
  draftMode: boolean;
  /** Who can sign off a draft-mode PR ("human"|"critic"|"either"). */
  signoffAuthority: SignoffAuthority;
  rebaseCap: number;
  /** Wall clock for the expiring conflict dedup, stamped by buildState so the core stays pure. */
  now: number;
  /** Non-archived full-auto sessions for this repo. */
  sessions: MergeSessionView[];
}

/** Sign-off view for a draft-mode merge gate, projected off the flat MergeSessionView. */
function signoffView(s: MergeSessionView) {
  return {
    humanApproved: s.humanApproved,
    reviewDecision: s.reviewDecision,
    findings: s.findings,
    reviewHeadSha: s.reviewHeadSha,
    headSha: s.headSha,
  };
}

/** True when an un-acked, non-`POST-MERGE` manual operator step holds this PR (#1060). A
 *  `POST-MERGE`-only PR never qualifies (those never gate — they only inform + carry forward).
 *  Used as the `readyToMerge` disqualifier, and re-checked against the live PR body right before the
 *  merge (AutoMergeService.doMerge) — NOT as the
 *  hold/push trigger (that additionally needs readyExceptManualSteps; see computeMerge). */
export function hasBlockingManualSteps(
  s: Pick<MergeSessionView, "manualSteps" | "manualStepsAckedAt">,
): boolean {
  return s.manualStepsAckedAt == null && s.manualSteps.some((st) => !st.postMerge);
}

/** True when this PR is clean enough to land RIGHT NOW *ignoring* the manual-steps gate: open,
 *  green, host-mergeable, up-to-date with main, and (critic on) a clean verdict for the current
 *  head. Split out from readyToMerge so computeMerge can tell "otherwise-ready, held only on
 *  un-acked steps" (→ a manual_steps hold) apart from a PR that is red/draft/stale on its own
 *  merits (which must NOT surface as a manual-steps hold or fire its push).
 *
 *  In draftMode it ALSO requires the configured `authority`'s sign-off. draftMode repos force
 *  auto-merge OFF (Task 1), so the merge train normally has NO sessions for them — this gate is
 *  defense-in-depth for config drift (a stray full-auto session in a draft repo), NOT dead code:
 *  it's exercised by tests. */
function readyExceptManualSteps(
  s: MergeSessionView,
  criticEnabled: boolean,
  draftMode: boolean,
  authority: SignoffAuthority,
): boolean {
  return readyGateFailure(s, criticEnabled, draftMode, authority) === null;
}

/** Why the merge train is not landing this full-auto PR right now — surfaced per session on
 *  `automerge:status` so the UI can say what the train waits for. Codes, by owner:
 *  - Shepherd resolves it on its own: `critic_pending` (a verdict for the current head is still
 *    due), `checks_pending`/`checks_failed` (CI running / autopilot steers the fix), `behind`/
 *    `conflict` (the train steers a rebase), `not_mergeable` (forge still computing mergeability),
 *    `steward_watching` (Claude's PR Steward fixes the conflict / red CI itself, #4146),
 *    `queued` (in the base's merge queue; GitHub lands it once the queue's CI passes),
 *    `changes_requested` (auto-address — or the operator — answers the critic),
 *    `code_review_pending`/`code_review_failed` (#4147: Claude Code Review stands in for the
 *    critic; it finishes, or Steward / the review-comment steer answers it with a push).
 *  - Needs the operator: `critic_error`, `rebase_cap`, `merge_backoff`, `manual_steps`,
 *    `stacked`, `migrations`, `protected_paths`, `signoff`, `checks_absent` (a CI repo's PR has had no checks for
 *    10 minutes while mergeable, yet its workflow filters may run for it — #3221; a PR the filters
 *    provably skip clears instead, #4653), `protection_blocked` (branch protection holds a green PR — typically a
 *    required human approval, which Shepherd never gives), `approval_pending` (the Claude
 *    Approvals check waits on a human, #4145), `steward_behind` (behind its base while PR Steward
 *    owns it — Shepherd won't rebase it and Steward doesn't, #4146), `no_ci` (a GitHub repo with zero
 *    workflows and no `mergeWithoutCi` opt-in, #3104). */
export type MergeWaitCode =
  | "merge_backoff"
  | "conflict"
  | "checks_pending"
  | "checks_failed"
  | "not_mergeable"
  | "protection_blocked"
  | "approval_pending"
  | "code_review_pending"
  | "code_review_failed"
  | "steward_watching"
  | "steward_behind"
  | "behind"
  | "rebase_cap"
  | "signoff"
  | "changes_requested"
  | "critic_error"
  | "critic_pending"
  | "stacked"
  | "manual_steps"
  | "migrations"
  | "protected_paths"
  | "no_ci"
  | "checks_absent"
  | "queued";

/** Operator-owned wait codes that park an idle/done full-auto session as an `automerge-held` hold
 *  with a push (#3832). The operator codes of the UI's auto-merge strip, minus those another hold
 *  already reports: `manual_steps` (manual-steps hold) and `rebase_cap` (train-error hold).
 *  `changes_requested` stays with the critic-rework hold. Drift-locked against the UI's
 *  OPERATOR_CODES (ui/src/lib/auto-merge-banner.ts) by test/hold-automerge-held.test.ts. */
export const OPERATOR_HOLD_WAIT_CODES: ReadonlySet<MergeWaitCode> = new Set<MergeWaitCode>([
  "checks_absent",
  "no_ci",
  "protection_blocked",
  "approval_pending",
  "critic_error",
  "merge_backoff",
  "stacked",
  "migrations",
  "protected_paths",
  "signoff",
  "steward_behind",
]);

/** The first readiness gate this PR fails, as a wait code — or null when it passes every gate of
 *  readyExceptManualSteps (which is literally `readyGateFailure(...) === null`, so the reported
 *  reason can never drift from the merge decision). `not_open` (no PR / closed / merged) is
 *  internal: nothing to wait for, so {@link mergeWaitReason} reports it as null.
 *
 *  The labels only REFINE a failing gate; they never add one. A stale `changes_requested`/
 *  `error` verdict (for an older head) still blocks, exactly as before, but reads as
 *  `critic_pending` because the re-review of the new head is what will clear it. */
function readyGateFailure(
  s: MergeSessionView,
  criticEnabled: boolean,
  draftMode: boolean,
  authority: SignoffAuthority,
): MergeWaitCode | "not_open" | null {
  if (s.mergeBlocked) return "merge_backoff"; // backed off after repeated merge failures → skip, try siblings
  if (s.state !== "open" || !s.number) return "not_open";
  if (s.queued) return "queued"; // in flight in the merge queue — nothing to land (#3223)
  const forge = forgeGateFailure(s, criticEnabled);
  if (forge) return forge;
  if (s.behind !== false) return "behind"; // true=stale, null=unknown → not now
  if (draftMode && !signedOff(authority, signoffView(s))) return "signoff"; // backstop: never merge an unsigned draft
  const verdict = verdictGateFailure(s, criticEnabled);
  if (verdict) return criticStuckOnSkippedChecks(s, verdict) ? "checks_absent" : verdict;
  // #3104: a no-CI repo's checks:"none" clears every gate above, but nothing verified the PR —
  // hold it until the operator adds CI or opts in. Last, so more actionable gates read first.
  if (s.noCiHold && s.checks === "none") return "no_ci";
  return null;
}

/** The forge half of the gate: green CI, host-mergeable, not branch-protection blocked. */
function forgeGateFailure(s: MergeSessionView, criticEnabled: boolean): MergeWaitCode | null {
  const cleared = prChecksCleared(s);
  const approval = approvalsHolding(s.claudeApprovals) ? "approval_pending" : null;
  if (cleared && s.mergeable === true && s.mergeStateStatus !== "blocked") return approval;
  if (isDefiniteConflict(s)) return "conflict";
  if (!cleared && s.checks === "none" && s.checksAbsent) return "checks_absent";
  if (!cleared) return s.checks === "failure" ? "checks_failed" : "checks_pending";
  if (s.mergeStateStatus === "blocked") return approval ?? blockedReason(s, criticEnabled);
  return "not_mergeable";
}

/** Green CI yet blocked. While the critic's own change request stands, the open verdict is what
 *  holds the PR. Otherwise branch protection wants something only a human gives — an approval, or
 *  dismissing a critic review Shepherd failed to dismiss after a clean verdict. */
function blockedReason(s: MergeSessionView, criticEnabled: boolean): MergeWaitCode {
  return (s.criticBlock ? verdictGateFailure(s, criticEnabled) : null) ?? "protection_blocked";
}

/** #4653: a filter-skipped head clears the forge gate, but a critic that waits for cleared CI
 *  never starts for it — report the operator hold `checks_absent` rather than `critic_pending`. */
function criticStuckOnSkippedChecks(s: MergeSessionView, verdict: MergeWaitCode): boolean {
  return verdict === "critic_pending" && s.checksSkipped === true && s.criticNeedsCi === true;
}

/** {@link checksCleared}, plus #4653: a `checks:"none"` head whose workflow filters provably skip it. */
function prChecksCleared(s: MergeSessionView): boolean {
  return checksCleared(s.checks, s.noCi) || (s.checks === "none" && s.checksSkipped === true);
}

/** The verdict half of the gate. A stale `changes_requested`/`error` (older head) still blocks,
 *  but reads as `critic_pending`: the re-review of the new head is what clears it. */
export function verdictGateFailure(
  s: Pick<MergeSessionView, "reviewDecision" | "reviewHeadSha" | "headSha" | "codeReviewGate">,
  criticEnabled: boolean,
): MergeWaitCode | null {
  if (s.codeReviewGate !== undefined) return codeReviewGateFailure(s, s.codeReviewGate);
  const staleVerdict = criticEnabled && s.reviewHeadSha !== s.headSha;
  if (s.reviewDecision === "changes_requested")
    return staleVerdict ? "critic_pending" : "changes_requested";
  if (s.reviewDecision === "error") return staleVerdict ? "critic_pending" : "critic_error";
  if (criticEnabled && (s.reviewDecision === null || staleVerdict)) return "critic_pending";
  return null;
}

/** #4147: the verdict gate while Claude Code Review stands in for the critic. */
function codeReviewGateFailure(
  s: Pick<MergeSessionView, "reviewDecision" | "reviewHeadSha" | "headSha">,
  gate: ChecksState,
): MergeWaitCode | null {
  if (criticBlocksUnderCodeReview(s)) return "changes_requested";
  if (!codeReviewHolding(gate)) return null;
  return gate === "pending" ? "code_review_pending" : "code_review_failed";
}

/** Gate codes the train answers with a rebase steer (see rebaseEligible's final clause). */
const REBASE_PATH_CODES: ReadonlySet<MergeWaitCode> = new Set([
  "behind",
  "conflict",
  "not_mergeable",
]);

/** Gate codes Shepherd answers with no steer under `stewardDefers` (#4146): the rebase path plus
 *  red CI. */
const STEWARD_CODES: ReadonlySet<MergeWaitCode> = new Set([...REBASE_PATH_CODES, "checks_failed"]);

/** A behind or conflicting PR is rebased before anything else, whatever CI says (rebaseUrgent):
 *  report that rebase — or what blocks it — rather than the CI it is about to re-run. */
function reportedGate(s: MergeSessionView, gate: MergeWaitCode | null): MergeWaitCode | null {
  if (gate === "merge_backoff" || !rebaseUrgent(s)) return gate;
  return isDefiniteConflict(s) ? "conflict" : "behind";
}

/** #4146: the wait while PR Steward owns this PR and the train won't rebase it. A conflict or
 *  red CI is Steward's to fix (`steward_watching`); a PR that is only behind is fixed by no one,
 *  so it is the operator's move (`steward_behind`). Null when the gate is none of these. */
function stewardWait(
  s: MergeSessionView,
  gate: MergeWaitCode | null,
): "steward_watching" | "steward_behind" | null {
  if (!s.stewardDefers || gate === null || !STEWARD_CODES.has(gate)) return null;
  if (s.checks === "failure" || s.mergeable === false || isDefiniteConflict(s))
    return "steward_watching";
  return gate === "behind" ? "steward_behind" : null;
}

/** Why the train will NOT rebase a PR whose gate asks for one, or null when it will. Mirrors
 *  rebaseEligible's refusals in its own order (its open/checks clauses are already settled for a
 *  rebase-path gate): a stack layer is restacked, never rebased; an unsigned draft is left alone;
 *  a blocking verdict must change first. */
function rebaseBlocker(
  s: MergeSessionView,
  criticEnabled: boolean,
  draftMode: boolean,
  authority: SignoffAuthority,
): MergeWaitCode | null {
  if (s.stacked) return "stacked";
  if (draftMode && !signedOff(authority, signoffView(s))) return "signoff";
  // A verdict that blocks the rebase: an error / changes_requested, a re-review still due, or
  // findings on the current head ("fix first, then rebase" — verdictGateFailure passes those).
  if (!rebaseVerdictAllows(s, criticEnabled))
    // #4147: under a Code Review stand-in only a current-head critic verdict blocks a rebase.
    return s.codeReviewGate === undefined
      ? (verdictGateFailure(s, criticEnabled) ?? "changes_requested")
      : "changes_requested";
  return null;
}

/** Why the train is holding this session's PR, or null when there is nothing to wait for (no
 *  open PR, or it is ready and lands on this pump). Pure; the precedence mirrors computeMerge: an
 *  exhausted rebase budget first (that hold is terminal until the operator acts), then the first
 *  failing readiness gate, then the two "otherwise ready" holds.
 *
 *  A rebase-path gate is reported only while the train will actually rebase. When rebaseEligible
 *  refuses (see {@link rebaseBlocker}) nothing ever steers that rebase — autopilot leaves
 *  full-auto rebases to the train — so the refusal is what has to change first and is what gets
 *  reported instead. */
export function mergeWaitReason(
  s: MergeSessionView,
  state: Pick<MergeRepoState, "criticEnabled" | "draftMode" | "signoffAuthority" | "rebaseCap">,
): MergeWaitCode | null {
  const { criticEnabled, draftMode, signoffAuthority } = state;
  if (
    rebaseEligible(s, criticEnabled, draftMode, signoffAuthority) &&
    s.rebaseCount >= state.rebaseCap
  )
    return "rebase_cap";
  const gate = readyGateFailure(s, criticEnabled, draftMode, signoffAuthority);
  if (gate === "not_open") return null;
  const rebaseGate = reportedGate(s, gate);
  const steward = stewardWait(s, rebaseGate);
  if (steward) return steward;
  if (rebaseGate && REBASE_PATH_CODES.has(rebaseGate))
    return rebaseBlocker(s, criticEnabled, draftMode, signoffAuthority) ?? rebaseGate;
  if (gate) return gate;
  if (s.stacked) return "stacked";
  if (s.migrations) return "migrations";
  if (protectedHeld(s)) return "protected_paths";
  if (hasBlockingManualSteps(s)) return "manual_steps";
  return null;
}

/** True when this PR is clean enough to land RIGHT NOW: readyExceptManualSteps AND not held by an
 *  un-acked non-`POST-MERGE` manual step (#1060). */
function readyToMerge(
  s: MergeSessionView,
  criticEnabled: boolean,
  draftMode: boolean,
  authority: SignoffAuthority,
): boolean {
  return (
    readyExceptManualSteps(s, criticEnabled, draftMode, authority) &&
    !hasBlockingManualSteps(s) &&
    !s.stacked && // #2059 — the train never lands a stack; see MergeSessionView.stacked
    !s.migrations && // incremental epic child touching migrations; see MergeSessionView.migrations
    !protectedHeld(s) // #4587: touches protected paths, not signed off for this head
  );
}

/** #4587: the PR touches protected paths (or that could not be determined) and the operator has
 *  not signed off on exactly its current head. Like `migrations` it never stops the rebase path —
 *  the PR is kept current, just never merged — and is never a merge attempt, so it spends none of
 *  the session's merge-error budget. */
function protectedHeld(
  s: Pick<
    MergeSessionView,
    "protectedFiles" | "protectedUnknown" | "protectedSignoffHead" | "headSha"
  >,
): boolean {
  const touches = s.protectedUnknown === true || (s.protectedFiles?.length ?? 0) > 0;
  if (!touches) return false;
  return s.headSha === null || (s.protectedSignoffHead ?? null) !== s.headSha;
}

/** ELIGIBILITY — does this PR WARRANT a rebase, ignoring whether now is a good moment?
 *
 *  Split from availability so the two questions cannot drift: `needsRebase` is literally
 *  `rebaseEligible && rebaseAvailable`. Kept module-private — autopilot deliberately does NOT
 *  re-derive this to decide whether the train owns a session; it reads the recorded
 *  `autoMergeRebaseSteeredAt` stamp instead, so there is no cross-module predicate to keep in step.
 *
 *  DEFECT A: a conflicting PR can never satisfy `checksCleared`. GitHub cannot build
 *  `refs/pull/N/merge`, so no `pull_request` workflow runs, so `checks` stays "none" — which
 *  simultaneously shuts the critic (review.ts's consider), this predicate, and autopilot's
 *  rebaseCandidate. A rebase would require green CI, and green CI would require a rebase. So the
 *  CI-green gate is waived for a DEFINITE conflict, where it is unsatisfiable by construction —
 *  and for a `behind` PR, where CI and review would only be spent on a base the rebase replaces
 *  (rebase as soon as behind shows). For both, a verdict on an older head can never be refreshed
 *  (no CI / critic held), so it is treated as no verdict; see {@link rebaseVerdictAllows}.
 */
function rebaseEligible(
  s: MergeSessionView,
  criticEnabled: boolean,
  draftMode: boolean,
  authority: SignoffAuthority,
): boolean {
  if (s.state !== "open" || !s.number) return false;
  // #3223: a queued PR is the queue's — GitHub retests it against the latest base itself.
  if (s.queued) return false;
  // #4146: PR Steward fixes conflicts itself; a rebase + force-push would discard its commits.
  if (s.stewardDefers) return false;
  // #2059: a stack layer is RESTACKED (its base is the layer below), never rebased onto the
  // default branch. Steering the agent to `git rebase origin/main` would be actively wrong, and
  // the train can't land it anyway — so it warrants no rebase either.
  if (s.stacked) return false;
  // Behind waives it too: CI on a stale base is wasted — rebase first, then CI runs once.
  if (!rebaseUrgent(s) && !prChecksCleared(s)) return false;
  // draftMode: never rebase an unsigned PR (don't churn CI on a draft awaiting sign-off).
  if (draftMode && !signedOff(authority, signoffView(s))) return false;
  if (!rebaseVerdictAllows(s, criticEnabled)) return false;
  // `|| isDefiniteConflict` is load-bearing: a `dirty` PR whose `mergeable` is still null would
  // otherwise clear every gate above and then decline here, contradicting the predicate itself.
  return s.behind === true || s.mergeable === false || isDefiniteConflict(s);
}

/** Behind or definitely conflicting: rebase as soon as possible, without waiting for CI or the
 *  critic. A conflicting PR can't run CI at all, and CI/review on a behind PR is spent on a base
 *  the rebase is about to replace (review.ts holds the critic while the PR is behind). */
function rebaseUrgent(s: MergeSessionView): boolean {
  if (s.queued) return false; // #3223: the merge queue owns it — nothing to rebase
  return s.behind === true || isDefiniteConflict(s);
}

/** The critic-verdict leg of {@link rebaseEligible}. When the rebase is urgent (behind or a
 *  definite conflict) a verdict on an OLDER head counts as none: the critic is held (behind) or
 *  can't run (conflict), so it can never refresh. A CURRENT-head verdict still gates — and with
 *  findings it gates too ("fix first, then rebase"), so the critic's auto-address steer and the
 *  rebase steer never land on the same idle pane. */
function rebaseVerdictAllows(s: MergeSessionView, criticEnabled: boolean): boolean {
  // #4147: Code Review stands in — a rebase replaces the head, so its state never gates one.
  if (s.codeReviewGate !== undefined) return !criticBlocksRebaseUnderCodeReview(s);
  // A spawn-aborted error is no verdict on an urgent PR: review.ts holds the critic while behind,
  // so it can't retry, and blocking on it would wedge the PR until an operator forces a review.
  if (s.reviewSpawnAborted && rebaseUrgent(s)) return true;
  const stale = s.reviewDecision !== null && s.reviewHeadSha !== s.headSha;
  if (stale && rebaseUrgent(s)) return true;
  if (s.reviewDecision === "changes_requested" || s.reviewDecision === "error") return false;
  if (s.reviewDecision !== null && !stale && s.findings.length > 0) return false;
  // a re-review is already pending for a newer head → let the critic settle first
  return !(criticEnabled && stale);
}

/** AVAILABILITY — is NOW the moment to act on an eligible PR? */
function rebaseAvailable(s: MergeSessionView, now: number): boolean {
  // The train has no tick-level idleness filter (unlike autopilot.tick()), so without this it
  // would steer an agent mid-work — mid-conflict-resolution, or (now that behind no longer waits
  // for green CI) while it is still pushing.
  if (s.busy) return false;
  if (s.headSha === null || s.rebaseSteeredHead !== s.headSha) return true;
  // Same head already steered. behind-only keeps today's permanent dedup — its head DOES move
  // once the agent rebases. A conflicting head may never move, so that dedup EXPIRES (Defect D):
  // otherwise needsRebase stays false forever and computeMerge's cap check, which sits behind it,
  // is never evaluated — wedging the PR below the cap with no hand-back.
  if (!isDefiniteConflict(s)) return false;
  // Branch null explicitly rather than relying on `now - null`: a behind-path steer whose PR
  // later goes dirty has a head recorded but no timestamp. Fail open toward acting.
  if (s.rebaseSteeredAt === null) return true;
  return now - s.rebaseSteeredAt >= REBASE_DEDUP_TTL_MS;
}

/** True when the PR warrants a rebase AND now is the moment. Composed from the two halves above
 *  so they cannot diverge. */
function needsRebase(
  s: MergeSessionView,
  criticEnabled: boolean,
  draftMode: boolean,
  authority: SignoffAuthority,
  now: number,
): boolean {
  return rebaseEligible(s, criticEnabled, draftMode, authority) && rebaseAvailable(s, now);
}

/**
 * Pure decision core for the merge train. One action per call; the harness applies
 * it, re-reads, and calls again. Merges take priority over rebases (land what's ready
 * before disturbing siblings), and within each, NEXT-IN-LINE wins (first actionable),
 * not oldest-first — see the spec's throughput decision.
 */
export function computeMerge(state: MergeRepoState): MergeDecision {
  if (!state.enabled) return { kind: "hold", reason: { code: "disabled" } };

  const ready = state.sessions.find((s) =>
    readyToMerge(s, state.criticEnabled, state.draftMode, state.signoffAuthority),
  );
  if (ready)
    return { kind: "merge", sessionId: ready.id, prNumber: ready.number!, headSha: ready.headSha };

  // Scan rebase-eligible sessions BEFORE capped ones. A permanently-conflicting session at the
  // cap never refreshes rebaseSteeredAt (it gets a hold, not a rebase), so its dedup stays expired
  // and needsRebase stays true forever — a single find() would return it on every pump and starve
  // every sibling of a rebase decision. Landing progress beats reporting an exhausted budget.
  //
  // The two scans ask DIFFERENT questions, so they use different predicates. The `stale` scan is
  // about to ACT, so it needs full availability (needsRebase = eligibility AND "now is the
  // moment"). The `capped` scan only REPORTS an exhausted budget — a fact that is already true
  // and does not become truer by waiting. Gating it on availability too would suppress the
  // rebase_cap hold (and with it the train-error signal and the merge_attention push) for a whole
  // REBASE_DEDUP_TTL_MS after the cap-reaching rebase, while the train reported `idle` — and
  // would hide it indefinitely for a session stuck busy behind rebaseAvailable's busy gate.
  const eligible = (s: MergeSessionView) =>
    rebaseEligible(s, state.criticEnabled, state.draftMode, state.signoffAuthority);

  const stale = state.sessions.find(
    (s) =>
      needsRebase(s, state.criticEnabled, state.draftMode, state.signoffAuthority, state.now) &&
      s.rebaseCount < state.rebaseCap,
  );
  if (stale) {
    return {
      kind: "rebase",
      sessionId: stale.id,
      headSha: stale.headSha,
      conflict: isDefiniteConflict(stale),
    };
  }

  const capped = state.sessions.find((s) => eligible(s) && s.rebaseCount >= state.rebaseCap);
  if (capped) {
    return {
      kind: "hold",
      reason: { code: "rebase_cap", detail: capped.desig, sessionId: capped.id },
    };
  }

  // A PR that is otherwise ready to land but belongs to a GitHub stack (#2059). Scanned BEFORE
  // the manual-steps hold because stacking is the terminal blocker — the train will never clear
  // it on its own, whereas manual steps are one operator ack away. This reads
  // `readyExceptManualSteps && stacked` rather than a dedicated predicate precisely because the
  // `stacked` guard lives in readyToMerge (not in readyExceptManualSteps, where its sibling
  // `mergeBlocked` sits): that placement keeps this PR "ready" from readyExceptManualSteps' point
  // of view, which is exactly the question this hold needs answered.
  const heldStacked = state.sessions.find(
    (s) =>
      readyExceptManualSteps(s, state.criticEnabled, state.draftMode, state.signoffAuthority) &&
      s.stacked,
  );
  if (heldStacked) {
    return {
      kind: "hold",
      reason: { code: "stacked", detail: heldStacked.desig, sessionId: heldStacked.id },
    };
  }

  // An otherwise-ready incremental-epic child that touches migrations. Terminal like `stacked`
  // (the train never clears it; a human merges), so it is scanned before the manual-steps hold.
  const heldMigrations = state.sessions.find(
    (s) =>
      readyExceptManualSteps(s, state.criticEnabled, state.draftMode, state.signoffAuthority) &&
      s.migrations,
  );
  if (heldMigrations) {
    return {
      kind: "hold",
      reason: { code: "migrations", detail: heldMigrations.desig, sessionId: heldMigrations.id },
    };
  }

  // #4587: an otherwise-ready PR touching protected paths without a sign-off on this head.
  // Terminal until the operator signs off, so scanned before the manual-steps hold too.
  const heldProtected = state.sessions.find(
    (s) =>
      readyExceptManualSteps(s, state.criticEnabled, state.draftMode, state.signoffAuthority) &&
      protectedHeld(s),
  );
  if (heldProtected) {
    return {
      kind: "hold",
      reason: { code: "protected_paths", detail: heldProtected.desig, sessionId: heldProtected.id },
    };
  }

  // A PR that is otherwise ready to land but held ONLY on un-acked non-POST-MERGE manual steps
  // (#1060). Reported as a distinct hold (not idle) so the operator learns which PR is held and
  // why; gated on readyExceptManualSteps so a red/draft/stale PR that merely declares steps never
  // surfaces here (and never fires the manual_steps push, which rides this hold's status event).
  const heldManual = state.sessions.find(
    (s) =>
      readyExceptManualSteps(s, state.criticEnabled, state.draftMode, state.signoffAuthority) &&
      hasBlockingManualSteps(s),
  );
  if (heldManual) {
    return {
      kind: "hold",
      reason: { code: "manual_steps", detail: heldManual.desig, sessionId: heldManual.id },
    };
  }

  return { kind: "hold", reason: { code: "idle" } };
}
