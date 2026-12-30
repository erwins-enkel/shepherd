import { CodexCapacityWait } from "./codex-capacity";
import type { SessionStore } from "./store";
import type { Session, AutopilotVerdict, ReviewVerdict } from "./types";
import { looksLikeDemotedMenu, type BlockReason } from "./blocked";
import type { ForgeKind, GitState } from "./forge/types";
import type { SessionStateChange } from "./session-snapshot";
import { effectiveAutopilot, hasTaskConversation } from "./effective-autopilot";
import { signedOff } from "./signoff";
import { codeReviewGate, criticBlocksRebaseUnderCodeReview } from "./forge/claude-ship";
import { checksCleared } from "./checks-gate";
import { isConflicting, isDefiniteConflict } from "./pr-conflict";
import { OWNERSHIP_TTL_MS } from "./automerge-core";
import { stewardDefers } from "./forge/claude-ship";
import { ciStartupSteer } from "./ci-startup-failure";
import { checksInFlight } from "./ci-steer";
import { DRAFT_PR_NOTE, entireForgeNote } from "./service";
import { resumeThenSteer } from "./resume-then-steer";
import { isOperatorAssistant } from "./operator-assistant-core";
import { isShelved } from "./shelve";
import { isUsagePaused } from "./schedule-pause";
import { withTimeout } from "./async";
import type { CompletionCheck } from "./stop-gate";

/**
 * Agent-facing steer templates. NOT UI chrome — never i18n'd (they are typed into the
 * agent's PTY, which is an English Claude Code session). Shepherd owns this text; the
 * classifier never authors pane input, so an untrusted tail can't inject a steer.
 */
export const PROCEED_STEER = [
  "You're in autopilot. Don't stop to ask whether to write specs, plans, or to start",
  "implementing — make a reasonable decision yourself and keep going. Drive the work all",
  "the way to an open pull request. Only stop to ask if you hit a genuine product or",
  "requirements decision that only the user can make.",
].join("\n");

/** Continue steer for a progress-only stop while an approved build queue still has work (#4563):
 *  the agent ended its turn to report a step, not to ask anything. */
export const QUEUE_CONTINUE_STEER = [
  "You're in autopilot and your build queue is already approved. Don't stop between steps to",
  "report progress or ask for a go-ahead — keep the step statuses current (`active` / `done`)",
  "and continue with the next step, all the way to an open pull request. Only stop to ask if",
  "you hit a genuine product or requirements decision that only the user can make.",
].join("\n");

/**
 * Label prefix for the transient stop-classifier spawn (`autopilot <id>`).
 *
 * The trailing SPACE is load-bearing: prompt-derived session slugs are `[a-z0-9-]` only, so no
 * real session can collide with a space-prefixed label — which is what makes the boot label-reap
 * in index.ts safe with an EMPTY owned set (every match at boot is a prior-lifetime orphan). An
 * `autopilot <id>` pane is ONLY ever this classifier, never a live/re-adoptable session (#1147).
 *
 * Exported (rather than inlined at the spawn sites) so the producer here, the boot reap in
 * index.ts and the husk-sweep filter in tab-reaper.ts all bind to ONE constant — renaming the
 * label can no longer silently desync the reap from the spawn. Same rationale as the sibling
 * helper labels, each declared in its own producer.
 */
export const AUTOPILOT_LABEL = "autopilot ";

/** Proceed steer for a RESEARCH session in autopilot — like PROCEED_STEER but with NO
 *  pull-request framing; research delivers a report PR or a GitHub issue, never a code PR. */
export const RESEARCH_PROCEED_STEER = [
  "You're in autopilot on a research task. Don't stop to ask whether to proceed —",
  "make a reasonable decision yourself and keep going. Finish by delivering your research",
  "report PR or a GitHub issue. Only stop to ask if you hit a genuine product or",
  "requirements decision that only the user can make.",
].join("\n");

/** Agent-facing directive injected into an epic child's spawn prompt: its PR must target the
 *  epic integration branch, not the default branch. Shepherd owns this text (never i18n'd). */
export function epicBaseDirective(baseBranch: string): string {
  return [
    `This task is part of an epic. When you open the pull request, it MUST target the epic`,
    `integration branch \`${baseBranch}\` as its base — open it with`,
    `\`gh pr create --base ${baseBranch} ...\`. Do NOT open it against the default branch.`,
  ].join(" ");
}

/** Agent-facing directive for a STACKED epic child (#2069): its work sits on top of a sibling's
 *  still-open pull request, so its PR must target that sibling's branch — not the epic integration
 *  branch, and not the default branch. Naming the stack's trunk — the integration branch, or the
 *  default branch for an incremental epic (#3197) — as its eventual destination is what stops an
 *  agent from "correcting" the base to the branch it can see every sibling using. Shepherd owns
 *  this text (never i18n'd). */
export function epicStackedBaseDirective(stackBase: string, trunk: string): string {
  return [
    `This task is part of an epic and builds directly on a sibling task whose pull request is`,
    `still open. Your branch is based on that sibling's branch \`${stackBase}\`, so your pull`,
    `request MUST target it as its base — open it with \`gh pr create --base ${stackBase} ...\`.`,
    `Do NOT re-target it at \`${trunk}\` or at any other branch: the pull requests are linked`,
    `into a stack that lands on \`${trunk}\` one layer at a time, bottom first.`,
  ].join(" ");
}

/** Returns the open-PR steer for a session whose PR base is `baseBranch`, appending the
 *  draft-mode note when `draftMode` is true. The explicit `--base` keeps a session that opens
 *  its PR from the steer (rather than proactively) targeting the right branch — load-bearing for
 *  epic children whose base is the integration branch, harmless/correct for regular sessions
 *  (base = default branch). `entire` (#4758) appends how to open the change there. */
export function openPrSteer(
  draftMode: boolean,
  baseBranch: string,
  entire?: { agentProvider: Session["agentProvider"] },
): string {
  const steer = [
    "You're in autopilot and you've stopped, but there's no pull request yet. Commit your",
    `work, push the branch, and open a PR (gh pr create --base ${baseBranch}). Before committing,`,
    "pushing, or opening the PR, run the relevant local lint/check/test commands from the repository",
    "instructions for the files you touched, and fix failures before proceeding. Right before pushing,",
    `fetch origin and rebase onto origin/${baseBranch} (never merge it in). If something`,
    "genuinely blocks that, say specifically what you need.",
  ].join("\n");
  const notes = [
    ...(draftMode ? [DRAFT_PR_NOTE] : []),
    ...(entire ? [entireForgeNote(entire.agentProvider)] : []),
  ];
  return [steer, ...notes].join(" ");
}

/** Why an open+red PR was not steered this time — the `reason=` in a `ci-red skip` log line. */
type CiSkipReason =
  | "merging"
  | "auth"
  | "paused"
  | "complete"
  | "pending-classify"
  | "owned-by-rebaser"
  | "rebase-cap"
  | "behind-defer"
  | "no-head"
  | "step-cap"
  | "not-delivered"
  | "no-capacity"
  | "working"
  | "background-busy"
  | "critic-reviewing"
  | "operator-ci-restart"
  | "steward-watching"
  | "ci-running";

export const CI_FIX_STEER = [
  "You're in autopilot and CI is failing on your open pull request. Fix it: find the failing",
  "checks (`gh pr checks <n>` once, never `--watch`), read their logs",
  "(`gh run view <run-id> --log-failed`), fix the root cause, then fetch origin,",
  "rebase onto your PR's base branch (never merge it in) and push with --force-with-lease. Don't",
  "watch the new run — Shepherd tells you when CI finishes. Don't stop to ask — only surface if",
  "it's a genuine blocker you can't resolve, and then say exactly what you need.",
  "If the failure is unrelated to your change (a flaky test, a lost runner), re-run the failed",
  "jobs instead of pushing: the `ci_rerun` tool if you have it, else `gh run rerun <id> --failed`.",
].join("\n");

/** Appended to CI_FIX_STEER while other checks still run on the red head: GitHub re-runs only
 *  finished runs, so the agent fixes a real failure now or waits for the next steer. */
export const CI_RUNNING_NOTE =
  "Some checks are still running, so GitHub can't re-run anything yet: fix a real failure now; " +
  "if it's a flake, just wait — Shepherd steers you again once CI finishes.";

/** The CI-fix steer for a red head: a run that failed before creating any job has no checks or
 *  logs to read, so it gets its own text (#3831, src/ci-startup-failure.ts). */
function ciFixSteer(git: GitState): string {
  const startup = ciStartupSteer(git);
  if (startup) return startup;
  return checksInFlight(git) ? `${CI_FIX_STEER}\n${CI_RUNNING_NOTE}` : CI_FIX_STEER;
}

/** Agent-facing steer when an idle, review-passed PR can't merge because it's behind its base
 *  (or conflicting) and the session is in autopilot but NOT full-auto — so the merge train isn't
 *  driving the rebase. NOT UI chrome — typed into the PTY, never i18n'd (Shepherd owns this
 *  text; the classifier never authors pane input). Names the session's real base branch so a
 *  non-`main` base rebases against the right ref. Mirrors AutoMergeService's rebaseSteer with an
 *  "autopilot" framing. */
export function rebaseSteer(baseBranch: string): string {
  return [
    "You're in autopilot and your PR is behind its base branch (or has conflicts). Rebase it now,",
    "before CI and review spend time on the stale version: fetch origin, rebase your branch onto",
    `origin/${baseBranch}, resolve any conflicts, and force-push with --force-with-lease. Do NOT`,
    "merge the base branch into yours (it breaks the linear-history gate). If something genuinely",
    "blocks this, say specifically what you need.",
  ].join("\n");
}

/** Behind (GitHub mergeStateStatus) or a definite conflict: rebase now, without waiting for CI or
 *  the critic — both would only be spent on a base the rebase replaces. */
function rebaseUrgent(git: GitState): boolean {
  return git.mergeStateStatus === "behind" || isDefiniteConflict(git);
}

/** The merge train's recorded rebase steer is for the PR's CURRENT head (it hasn't rebased yet). */
function trainSteeredThisHead(s: Session, git: GitState): boolean {
  return git.headSha != null && s.autoMergeRebaseHead === git.headSha;
}

/** A full-auto rebase is in play for this red PR: it is conflicting or behind, or the train has
 *  steered a rebase for its current head (its `behind` may be a git fetch GitHub doesn't show). */
function trainRebaseInPlay(s: Session, git: GitState): boolean {
  return rebaseUrgent(git) || trainSteeredThisHead(s, git);
}

/** Conflict-path steer. Unlike `rebaseSteer` above it names the real blocker: on the conflict
 *  path CI can't run at all (GitHub can't build the merge ref). Agent-facing English typed
 *  into the PTY — never i18n'd, same as its sibling. */
function conflictRebaseSteer(baseBranch: string): string {
  return [
    "You're in autopilot and your PR has merge conflicts with its base branch, so CI can't run on",
    `it at all. Fetch origin, rebase your branch onto origin/${baseBranch}, resolve the conflicts,`,
    "and force-push with --force-with-lease. Do NOT merge the base branch into yours (it breaks",
    "the linear-history gate). Once the rebase lands CI runs and review follows. If something",
    "genuinely blocks this, say specifically what you need.",
  ].join("\n");
}

/** Hand-back when the rebase loop can't get the PR mergeable after repeated attempts (e.g. a
 *  genuine conflict the agent can't resolve). Plain English, mirrors CI_CAP_MESSAGE — stored as
 *  the autopilotQuestion hand-back summary, never i18n'd. */
export const REBASE_CAP_MESSAGE =
  "Autopilot couldn't get the PR into a mergeable state after repeated rebases — over to you.";

/** Agent-facing steer when a drain session reports complete but produced NO diff and NO PR. NOT UI
 *  chrome — typed into the agent PTY, never i18n'd (Shepherd owns this text). */
export const EMPTY_COMPLETION_STEER = [
  "You're in autopilot and you reported the task complete, but there's no committed diff against the",
  "base branch and no pull request — nothing was actually produced. Either do the work and commit it",
  "(then open a PR if the task calls for one), or if the task genuinely required no code change, say",
  "precisely why so a human can confirm.",
].join("\n");

/** Hand-back text when the empty-completion gate gives up after its one re-prompt and routes the
 *  session to a human. Plain English, mirrors CAP_MESSAGE/COMPLETE_MESSAGE (stored as the
 *  autopilotQuestion hand-back summary). */
export const EMPTY_COMPLETION_MESSAGE =
  "Autopilot reported the task complete but produced no changes and no PR — over to you.";

/** Agent-facing steer when a drain session reports complete but no stop-gate pass is recorded on its
 *  current head (#4584). Typed into the agent PTY, never i18n'd. */
export const CHECK_PASS_MISSING_STEER = [
  "You're in autopilot and you reported the task complete, but the repo's check has no recorded pass",
  "on your current commit. Commit all your work so the working tree is clean, then end your turn:",
  "Shepherd's stop gate runs the check then. Fix whatever it reports until it passes.",
].join("\n");

/** Hand-back text when the completion gate finds no check pass on the current head after its one
 *  re-prompt (#4584). Plain English, like EMPTY_COMPLETION_MESSAGE. */
export const CHECK_PASS_MISSING_MESSAGE =
  "Autopilot reported the task complete, but no passing check is recorded on the current head — over to you.";

/** Steers autopilot will only consider for these block shapes. menu/stall always surface. */
const STEERABLE_SHAPES = new Set(["awaiting-input", "yes-no"]);

export interface AutopilotDeps {
  /** Checks both the task and its classifier before consuming a workflow budget. */
  capacity?: (session: Session) => Promise<boolean>;
  /** Resolve launch provenance before unattended action (including exited planners). */
  hasConversation?: (s: Session) => boolean;
  store: Pick<
    SessionStore,
    "get" | "list" | "getRepoConfig" | "setAutopilotState" | "setAutoMergeState" | "getBuildQueue"
  >;
  /** The kind of a repo's git host; absent ⇒ unknown. */
  forgeKind?: (repoPath: string) => ForgeKind | null;
  /** Classify why an agent stopped (src/autopilot-llm.classifyStop, pre-bound to herdr+model). */
  classify: (
    tail: string[],
    taskPrompt: string,
    label: string,
    taskSessionId: string,
  ) => Promise<AutopilotVerdict>;
  /** Steer text into the session's live PTY (SessionService.reply). false = didn't land. */
  steer: (id: string, text: string) => Promise<boolean>;
  /** Resume an exited session so it can be steered (SessionService.resume, async — the
   *  awaited result decides). truthy resolved value = ok. */
  resume: (id: string) => unknown;
  /** Whether the session's herdr pane is currently live. */
  paneAlive: (id: string) => Promise<boolean>;
  /** Defer steering while a herdr-restored account pane still needs a re-drive (SessionService.shouldDeferSteer). */
  deferSteer?: (id: string) => Promise<boolean>;
  /** #3181: the session waits for the host-wide heavy-check slot (HeavySlotService.waiting). Its
   *  agent was told to keep working or end its turn, and Shepherd steers it when the slot frees —
   *  so a turn end meanwhile is not a stall to classify. Omitted → never waiting. */
  heavySlotWaiting?: (id: string) => boolean;
  /** Visible terminal tail for a session (herdr.readAsync → tailLines). */
  readTail: (id: string) => Promise<string[]>;
  /** The pending MCP OAuth authorize URL for a session (freshness-gated transcript read), or
   *  null. An OAuth flow is human-only — autopilot cannot paste the callback — so a non-null
   *  result stands autopilot down until the operator completes it (the poller surfaces the
   *  banner). Reads fresh (not off an event) so `onDone` can short-circuit deterministically. */
  pendingAuthUrl: (id: string) => Promise<string | null>;
  /** Native questions require operator answers even while the agent is working. */
  pendingQuestions?: (id: string) => Promise<boolean>;
  /** Whether the session already has a PR in any state (open/merged/closed). True → autopilot
   *  stands down (open = critic territory; merged/closed = pre-PR mission over). */
  hasPr: (id: string) => boolean;
  /** Deterministic completion verifier: true when the session's branch has a committed diff vs its
   *  base (no LLM, no fetch). Paired with hasPr to answer "did anything happen" before autopilot
   *  accepts a `complete` verdict for a drain session. */
  hasDiff: (id: string) => Promise<boolean>;
  /** #4584: whether the session's check has a recorded pass on its current head
   *  (StopGateService.completionCheck). `none` = no check applies. Omitted → `none`. */
  checkPass?: (id: string) => Promise<CompletionCheck>;
  /** Register a lightweight (local) session's pseudo-PR server-side. Replaces the forge-mode
   *  open-a-PR steer for a `lightweight` repo: the agent has no `gh`, so the deliberate
   *  completion barrier runs here instead of being typed into the PTY. Best-effort — the
   *  wiring guards a rejection so a failure never crashes the autopilot tick. */
  openLocalPr: (id: string) => Promise<void>;
  /** The cached PR snapshot for a session (the PR poller's last poll), or null when there is
   *  none. The recurring tick reads this directly — NOT off a `session:git` emit — so it can
   *  re-engage an idle agent stuck on an UNCHANGED open+red head, the case the event-driven
   *  `onGit`/`considerCi` path structurally cannot reach (the poller only emits on a state change). */
  prGit: (id: string) => GitState | null;
  /** Whether this session is in full-auto (autopilot ∧ auto-merge). When true, autopilot does
   *  NOT stand down at PR-open — it keeps unblocking procedural gates so a rebase can finish. */
  fullAuto: (id: string) => boolean;
  /** The latest critic verdict for a session, or null (store.getReview). Read by the post-PR
   *  rebase re-engagement to gate on a clean critic sign-off before steering a rebase. */
  getReview: (id: string) => ReviewVerdict | null;
  /** True while the session rests (idle/done) but its claude still runs a non-server background
   *  shell (e.g. `git push` running pre-push gates) — StatusPoller.isBackgroundBusy. Every steer
   *  path treats it like running: the agent will resume on its own when the shell exits.
   *  Omitted → never busy. */
  isBackgroundBusy?: (id: string) => boolean;
  /** An API-error auto-retry is armed for this session (ApiErrorRetry.pending): the stop was a
   *  transient API error, not a real turn end — stand down; ApiErrorRetry hands back via onDone
   *  if the retry ends without steering. */
  apiRetryPending?: (id: string) => boolean;
  /** The session's last turn died on a Claude authentication failure (ApiErrorRetry.authHalted,
   *  #4260): every steer would fail the same way — hand back with AUTH_FAIL_MESSAGE instead. */
  authHalted?: (id: string) => boolean;
  /** #3426: a critic run on this head is in flight (ReviewService.ciSteerHeld). Its red CI is
   *  held — the critic's findings steer carries it, or its settle releases it to the tick. Omitted
   *  → never held. */
  criticReviewing?: (id: string, headSha: string) => boolean;
  /** #2863: the operator is restarting this session's CI (CiRestartHolds.held). The cancelled run
   *  reads red but is not the agent's to fix: no CI-fix steer until the hold lifts, after which the
   *  tick re-engages a head that is still red. Omitted → never held. */
  ciRestartHeld?: (id: string) => boolean;
  /** Kick a fresh PR-status poll (best-effort, fire-and-forget). Called when a session settles
   *  so the `hasPr` snapshot — which otherwise lags on a ~120s cadence — catches a PR the
   *  agent just opened before autopilot redundantly steers it to open one. */
  refreshPr?: (id: string) => void;
  /** Awaited, undebounced PR poll (PrPoller.pollNow). handleFinished runs it right before the
   *  open-a-PR steer and re-checks `hasPr`, so an agent that just ran `gh pr create` is never told
   *  to open one. Omitted → the steer trusts the cached snapshot (legacy behavior). */
  pollPrNow?: (id: string) => Promise<void>;
  /** Cap on the pollPrNow wait (defaults to PR_RECHECK_TIMEOUT_MS). Injectable for tests. */
  prRecheckTimeoutMs?: number;
  /** Fired when autopilot hands a session back for a genuine question / step-cap. */
  onPause: (id: string, question: string) => void;
  /** Fired when autopilot marks a session complete (non-PR deliverable done). */
  onComplete?: (id: string, summary: string) => void;
  /** Fired after any autopilot-field mutation (pause / clear) so the wiring can emit a live event. */
  onState?: (id: string) => void;
  stepCap?: number;
  /** Did the agent use a tool after `since` (ms)? true / false when a push hook arrived from the
   *  session since then, null when none did — no evidence either way (Codex, hook ingest off).
   *  Feeds the fruitless-nudge backoff; omitted → the backoff never trips. */
  toolUseSince?: (id: string, since: number) => boolean | null;
  /** Consecutive fruitless nudges before handing back (defaults to DEFAULT_NUDGE_STALL_CAP). */
  nudgeStallCap?: number;
  /** Max consecutive rebase steers (on a single behind-streak) before handing back — defaults to
   *  DEFAULT_REBASE_CAP. Wired from config.autoMergeRebaseCap so it tracks the merge train's cap. */
  rebaseCap?: number;
  /** Injectable clock (defaults to Date.now). Needed so the conflict-ownership window can be
   *  driven deterministically in tests — autopilot had no clock seam, unlike AutoMergeService. */
  now?: () => number;
}

const DEFAULT_STEP_CAP = 10;
/** Nudge, retry once (a swallowed paste), then hand back — see AutopilotService.nudge. */
const DEFAULT_NUDGE_STALL_CAP = 2;
/** Fallback when no rebaseCap dep is supplied (mirrors config.autoMergeRebaseCap's default). */
const DEFAULT_REBASE_CAP = 5;
/** Cap on the fresh-PR re-check before an open-a-PR steer. `gh` calls carry no timeout of their
 *  own and queue behind every other poll, so this is what bounds the wait; on expiry the steer
 *  falls back to the cached snapshot. */
const PR_RECHECK_TIMEOUT_MS = 30_000;
/** Shown when the pre-PR runaway guard trips rather than a classifier question. */
const CAP_MESSAGE = "Autopilot reached its step limit without opening a PR — over to you.";
/** Hand-back when the post-PR CI-fix loop exhausts its step budget. Distinct from CAP_MESSAGE:
 *  on the CI path a PR is already open, so "without opening a PR" would be wrong. */
export const CI_CAP_MESSAGE =
  "Autopilot couldn't get CI green after repeated attempts — over to you.";
/** Hand-back when consecutive nudges each ended without the agent using a single tool — it is
 *  answering the steer instead of acting on it (TASK-2614), so more nudges only burn turns. */
export const NUDGE_STALL_MESSAGE =
  "Autopilot's nudges aren't moving the agent — it keeps replying without doing any work. Over to you.";
/** Hand-back when the agent's Claude login failed (#4260): steering it (CI fixes included) only
 *  produces more auth errors, and "couldn't get CI green" would misname the cause. */
export const AUTH_FAIL_MESSAGE =
  "Claude's login failed in this session (OAuth token revoked or expired) — re-login on the host if needed, then resume. Over to you.";
/** Generic hand-back text when a question/unknown verdict carries no summary of its own. */
const SURFACE_MESSAGE = "Autopilot paused for your input.";
/** Non-alarming hand-back text when a `complete` verdict carries no summary of its own. */
const COMPLETE_MESSAGE = "Autopilot finished — task complete, nothing to open as a PR.";
/** Hand-backs from a runaway guard rather than the stop classifier. They stay with the operator
 *  when CI goes red: steering past one would refresh the budget that tripped it. */
const GUARD_PAUSE_MESSAGES: ReadonlySet<string> = new Set([
  CAP_MESSAGE,
  CI_CAP_MESSAGE,
  REBASE_CAP_MESSAGE,
  NUDGE_STALL_MESSAGE,
  EMPTY_COMPLETION_MESSAGE,
  CHECK_PASS_MISSING_MESSAGE,
  AUTH_FAIL_MESSAGE,
]);

/** A classifier pause or `complete` that red CI re-engages: it was judged from a stop's tail, often
 *  a mere status report, before that red result existed. Never a landing repair: steering one sets
 *  it running, and isLiveRepairSession then re-holds the branch fence its completion released. */
function ciReclaimable(
  s: Pick<Session, "landingRepair" | "autopilotPaused" | "autopilotComplete" | "autopilotQuestion">,
): boolean {
  if (s.landingRepair) return false;
  if (s.autopilotPaused) return !GUARD_PAUSE_MESSAGES.has(s.autopilotQuestion ?? "");
  return s.autopilotComplete;
}

/** Handed back in a way red CI must not disturb: the CI-fix loop stands down. */
function ciHandedBack(s: Session): boolean {
  return (s.autopilotPaused || s.autopilotComplete) && !ciReclaimable(s);
}

/** The `ci-red skip` reason for a session parked on a pause or completion. */
function parkedReason(s: Session): CiSkipReason {
  return s.autopilotPaused ? "paused" : "complete";
}

/** #4147: the rebase review gate while Claude Code Review stands in for the critic — only a
 *  current-head critic verdict (changes_requested, or findings still to address) holds it. */
function codeReviewRebasePasses(review: ReviewVerdict | null, git: GitState): boolean {
  return !criticBlocksRebaseUnderCodeReview({
    reviewDecision: review?.decision ?? null,
    reviewHeadSha: review?.headSha ?? null,
    headSha: git.headSha ?? null,
    findings: review?.findings ?? [],
  });
}

export class AutopilotService {
  // Re-entrancy guard: classify() is async, so a second event for the same session must
  // not start a second spawn (mirrors ReviewService.starting).
  private pending = new Set<string>();
  // Post-PR CI-red recovery state (onGit). `openSeen` fires the critic handoff (pause-clear +
  // budget reset) exactly once per PR-open, so the 120s git poll doesn't keep zeroing the
  // step budget the CI-fix loop is spending. `ciNudged` maps a session to the head SHA we last
  // steered for a red CI: onGit/considerCi handles only red-CI STATE CHANGES (none→red, and a
  // new-but-still-red head after a push), so a still-failing UNCHANGED head isn't re-nudged on
  // every poll. Sustained idle re-engagement on that unchanged red head — which onGit cannot
  // deliver (the poller emits no `session:git` without a state change) — is owned by tick().
  private openSeen = new Set<string>();
  private ciNudged = new Map<string, string>();
  // Last `head:reason` logged by skipCi per session, so each CI-red stand-down logs once per head.
  private ciSkipLogged = new Map<string, string>();
  // Head of the last CI-fix steer sent (and not known to have failed), on any path. While checks still run on that head
  // it holds further CI-fix steers (ciRunningHold): GitHub can't re-run an unfinished run, so a
  // re-steer every idle tick only burns the step budget into a cap pause.
  private ciSteeredHead = new Map<string, string>();
  // Conflict fast path (onGit → nudgeConflict): the head SHA we last steered a rebase for on the
  // git EDGE, so a later `session:git` for the same still-dirty head (e.g. a checks flip) doesn't
  // re-steer. The sustained re-steer on an unchanged conflicting head stays tick()'s job.
  private conflictNudged = new Map<string, string>();
  // Sessions sitting on a pending MCP OAuth prompt (human-only). Stands autopilot down across
  // every steer path until the operator completes it: set from onBlock(authUrl) / a pendingAuthUrl
  // re-check, cleared on a null block, on `running` (operator resumed), and on archive (forget).
  private authPending = new Set<string>();
  // Fruitless-nudge backoff (#2608): when the last classify-driven nudge landed, and how many in
  // a row ended without any tool use. In-memory only — a restart just re-arms it, and the
  // persisted step cap still bounds the loop.
  private nudges = new Map<string, { at: number; fruitless: number }>();
  private stepCap: number;
  private nudgeStallCap: number;
  private rebaseCap: number;
  private prRecheckTimeoutMs: number;
  private now: () => number;
  private isBackgroundBusy: (id: string) => boolean;

  constructor(private deps: AutopilotDeps) {
    this.stepCap = deps.stepCap ?? DEFAULT_STEP_CAP;
    this.nudgeStallCap = deps.nudgeStallCap ?? DEFAULT_NUDGE_STALL_CAP;
    this.rebaseCap = deps.rebaseCap ?? DEFAULT_REBASE_CAP;
    this.prRecheckTimeoutMs = deps.prRecheckTimeoutMs ?? PR_RECHECK_TIMEOUT_MS;
    this.now = deps.now ?? Date.now;
    this.isBackgroundBusy = deps.isBackgroundBusy ?? (() => false);
  }

  /** The agent is working — never steer it: running/blocked, or resting with a background shell
   *  still running (it re-engages itself when the shell exits). */
  private working(s: Pick<Session, "id" | "status">): boolean {
    return s.status === "running" || s.status === "blocked" || this.isBackgroundBusy(s.id);
  }

  /** Resolve a session's effective autopilot opt-in: override wins; null inherits the repo. Never
   *  for the Operator Assistant, whose turns only the operator drives (#1446) — this one gate
   *  stands down every steer, classify and re-engage path. */
  private enabled(s: Session): boolean {
    if (isOperatorAssistant(s) || isUsagePaused(s) || isShelved(s)) return false;
    return effectiveAutopilot(s, this.deps.store.getRepoConfig(s.repoPath).autopilotEnabled);
  }

  /** Shared eligibility gate. Returns the session when autopilot should act, else null. A
   *  session still in its pre-execution planning phase is suppressed: the plan gate owns it
   *  (grill/plan), and autopilot must not classify its stop or drive it to a PR until the gate
   *  releases it into execution. */
  private eligible(id: string): Session | null {
    const s = this.deps.store.get(id);
    if (!s || s.status === "archived") return null;
    if (s.planPhase === "planning") return null; // plan gate owns a planning session; autopilot stands down until it's released into execution
    if (!this.enabled(s)) return null;
    if (!(this.deps.hasConversation ?? hasTaskConversation)(s)) return null;
    if (this.authPending.has(id)) return null; // human-only MCP OAuth pending — never steer/complete
    if (s.autopilotPaused) return null; // already handed back; waits for operator
    if (s.autopilotComplete) return null; // terminal: task delivered (non-PR), nothing to drive
    // A PR exists → autopilot normally stands down (critic territory). EXCEPTION: a full-auto
    // session keeps going past the PR so the merge train's rebase steers get unblocked. The
    // open-a-PR steer is still suppressed for any PR (see dispatch), so we never double-open.
    if (this.deps.hasPr(id) && !this.deps.fullAuto(id)) return null;
    if (this.pending.has(id)) return null; // a classify is already in flight
    if (this.deps.heavySlotWaiting?.(id)) return null; // queued for the heavy-check slot (#3181)
    return s;
  }

  /** Hand the session back. `question` is the already-resolved text (caller picks the
   *  right fallback — CAP_MESSAGE for the runaway guard, SURFACE_MESSAGE for a summary-less
   *  classifier verdict). */
  private pause(s: Session, question: string): void {
    // complete: false — a guard pause can overtake a reclaimable completion, and it needs a human.
    this.deps.store.setAutopilotState(s.id, { paused: true, complete: false, question });
    this.deps.onPause(s.id, question);
    this.deps.onState?.(s.id);
  }

  /** reEngageCi's hand-back stand-downs (null → neither applies). A session whose Claude login
   *  failed is handed back now: a CI-fix steer would only fail on auth again (#4260). One already
   *  handed back waits for the operator. */
  private parkedForCi(s: Session, git: GitState | null): boolean | null {
    if (this.deps.authHalted?.(s.id) && !s.autopilotPaused) {
      this.pauseOnAuthFailure(s.id);
      return this.skipCi(s, git, "auth", true);
    }
    if (ciHandedBack(s)) return this.skipCi(s, git, parkedReason(s), false);
    return null;
  }

  /** Hand an autopilot session whose Claude login failed back to the operator (once). */
  private pauseOnAuthFailure(id: string): void {
    const s = this.deps.store.get(id);
    if (!s || s.status === "archived" || !this.enabled(s) || s.autopilotPaused) return;
    this.pause(s, AUTH_FAIL_MESSAGE);
  }

  /** Mark the session complete — a clean terminal state for a non-PR deliverable. `summary`
   *  is the resolved hand-back text (caller supplies COMPLETE_MESSAGE when the verdict has
   *  none). Distinct from pause: it reads as "done", not "needs a decision". */
  private markComplete(s: Session, summary: string): void {
    this.deps.store.setAutopilotState(s.id, { complete: true, question: summary });
    this.deps.onComplete?.(s.id, summary);
    this.deps.onState?.(s.id);
  }

  private bump(s: Session): void {
    this.deps.store.setAutopilotState(s.id, { stepCount: s.autopilotStepCount + 1 });
  }

  /** Accept (or gate) a `complete` verdict. Pre-completion verification gate (#1009): for a
   *  DRAIN/auto session with no PR, verify deterministically (no LLM) that something happened — a
   *  committed diff — and (#4584) that the repo's check has a recorded pass on the current head,
   *  before marking done; on a miss, re-prompt once then route to needs-human.
   *  Attended sessions are exempt: a non-code `complete` (issue creation / one-off answer) is
   *  legitimate there and must not be false-flagged, so they complete unconditionally. So do
   *  landingRepair sessions (as in handleFinished): they push straight to their base (the PR's
   *  head branch), so diff-vs-base is empty by design and they never open a PR. */
  private async verifyAndComplete(s: Session, summary: string): Promise<void> {
    if (s.auto && !s.landingRepair && !this.deps.hasPr(s.id)) {
      const gate = await this.completionGate(s.id);
      // The gate awaits — re-read the session and PR state after it (it may have been archived /
      // toggled off, or a PR may have appeared during the await).
      const cur = this.deps.store.get(s.id);
      if (!cur || cur.status === "archived") return;
      // Re-derive PR on the fresh row rather than reusing eligible(): a full-auto session stays
      // eligible past PR-open, so eligible() would not stand it down here — we want a PR that
      // appeared during the await to fall through to markComplete. Don't "simplify" this to
      // eligible() without accounting for that fullAuto interaction (it would change behavior).
      if (gate && !this.deps.hasPr(cur.id)) {
        await this.repromptOrHandBack(cur, gate.steer, gate.message);
        return;
      }
      this.markComplete(cur, summary);
      return;
    }
    this.markComplete(s, summary);
  }

  /** What blocks an auto session's no-PR completion, or null: no committed diff (#1009), else no
   *  recorded check pass on the current head (#4584). */
  private async completionGate(id: string): Promise<{ steer: string; message: string } | null> {
    if (!(await this.deps.hasDiff(id)))
      return { steer: EMPTY_COMPLETION_STEER, message: EMPTY_COMPLETION_MESSAGE };
    if ((await this.deps.checkPass?.(id)) === "missing")
      return { steer: CHECK_PASS_MISSING_STEER, message: CHECK_PASS_MISSING_MESSAGE };
    return null;
  }

  /** Blocked-completion handler (#1009, #4584): the session reported complete but a completion gate
   *  failed. Re-prompt the agent exactly once (bounded by the persisted completionRepromptCount,
   *  shared by both gates), then hand it to a human rather than silently filing it as done. */
  private async repromptOrHandBack(s: Session, steer: string, message: string): Promise<void> {
    if (this.deps.capacity && !(await this.deps.capacity(s))) return;
    if (s.completionRepromptCount >= 1) {
      this.pause(s, message); // re-prompt already spent → needs-human
      return;
    }
    this.deps.store.setAutopilotState(s.id, { completionReprompt: s.completionRepromptCount + 1 });
    await this.driveSteer(s, steer);
  }

  /** Send `text` into the session, resuming an exited pane first (shared with the plan gate via
   *  resumeThenSteer). Returns whether the steer landed; does NOT bump the step (the caller decides
   *  whether the attempt counts). */
  private async sendSteer(s: Session, text: string): Promise<boolean> {
    if (this.deps.capacity && !(await this.deps.capacity(s))) return false;
    if (await this.deps.pendingQuestions?.(s.id)) return false;
    return resumeThenSteer(s.id, text, {
      ...this.deps,
      steer: async (id, message) => {
        // Resume/pane discovery can await long enough for a new question to arrive.
        if (await this.deps.pendingQuestions?.(id)) return false;
        if (isUsagePaused(this.deps.store.get(id))) return false;
        return this.deps.steer(id, message);
      },
    });
  }

  /** Steer `text` into the session and bump the step on a landed steer. Best-effort —
   *  a dead/unreachable pane just doesn't count. */
  private async driveSteer(s: Session, text: string): Promise<boolean> {
    const landed = await this.sendSteer(s, text);
    if (landed) this.bump(s);
    return landed;
  }

  /** A classify-driven pre-PR nudge (proceed / open-a-PR) with a backoff: the judge classifies a
   *  stop in under a second, so an agent that answers every nudge without acting (TASK-2614: it
   *  read the pasted steer as untrusted) is re-nudged seconds apart until the step cap. When
   *  `nudgeStallCap` nudges in a row each produced no tool use, hand back instead. No evidence
   *  (`null`) neither counts nor clears, so a session the hooks don't reach keeps the step cap as
   *  its only bound. */
  private async nudge(s: Session, text: string): Promise<void> {
    const prev = this.nudges.get(s.id);
    const used = prev ? (this.deps.toolUseSince?.(s.id, prev.at) ?? null) : null;
    let fruitless = prev?.fruitless ?? 0;
    if (used === true) fruitless = 0;
    else if (used === false) fruitless++;
    if (fruitless >= this.nudgeStallCap) {
      this.nudges.delete(s.id);
      this.pause(s, NUDGE_STALL_MESSAGE);
      return;
    }
    if (!(await this.sendSteer(s, text))) return;
    this.bump(s);
    this.nudges.set(s.id, { at: this.now(), fruitless });
  }

  private async handleFinished(s: Session, summary: string): Promise<void> {
    if (s.landingRepair) {
      // Repair sessions push directly to the epic integration branch and never open a PR.
      // Always mark complete (even if a PR slipped out) so the drain's branch fence releases.
      this.markComplete(s, summary || COMPLETE_MESSAGE);
      return;
    }
    if (this.deps.hasPr(s.id)) return; // PR already open → nothing to do (full-auto rebase is steered by the merge train)
    if (s.research) {
      // Research sessions never open a code PR — mark complete instead of steering open-a-PR.
      this.markComplete(s, summary || COMPLETE_MESSAGE);
      return;
    }
    if (this.deps.store.getRepoConfig(s.repoPath).repoMode === "lightweight") {
      // Lightweight repo: the agent has no `gh`, so register the pseudo-PR server-side
      // (the deliberate completion barrier) instead of steering `gh pr create`.
      await this.deps.openLocalPr(s.id);
      return;
    }
    const cur = await this.recheckNoPr(s);
    if (!cur) return;
    await this.nudge(
      cur,
      openPrSteer(
        this.deps.store.getRepoConfig(cur.repoPath).draftMode,
        cur.baseBranch,
        this.deps.forgeKind?.(cur.repoPath) === "entire"
          ? { agentProvider: cur.agentProvider }
          : undefined,
      ),
    );
    return;
  }

  /** Fresh-PR re-check before the open-a-PR steer. The cached `hasPr` snapshot lags an agent's
   *  just-run `gh pr create` (the judge classifier answers in under a second, well before the
   *  debounced turn-end poll lands), so await a bounded fresh poll first. Holds `pending` across
   *  the await so a second turn-end edge can't classify and steer in parallel. Returns the
   *  re-read session when the steer should still go out, else null. Fails open: a rejected or
   *  timed-out poll falls back to the cached snapshot, as before. */
  private async recheckNoPr(s: Session): Promise<Session | null> {
    const poll = this.deps.pollPrNow;
    if (!poll) return s;
    this.pending.add(s.id);
    try {
      await withTimeout(poll(s.id), this.prRecheckTimeoutMs, () => undefined);
    } catch (err) {
      console.warn("[autopilot] pollPrNow:", err);
    } finally {
      this.pending.delete(s.id);
    }
    const cur = this.eligible(s.id);
    return cur && !this.deps.hasPr(cur.id) ? cur : null;
  }

  private async dispatch(s: Session, v: AutopilotVerdict): Promise<void> {
    if (this.deps.capacity && !(await this.deps.capacity(s))) return;
    switch (v.kind) {
      case "gate":
        await this.nudge(s, s.research ? RESEARCH_PROCEED_STEER : PROCEED_STEER);
        return;
      case "finished":
        await this.handleFinished(s, v.summary);
        return;
      case "complete":
        // An open PR is the deliverable and CI, the critic and the train are still driving it.
        if (this.prOpen(s.id) && !s.landingRepair) return;
        await this.verifyAndComplete(s, v.summary || COMPLETE_MESSAGE);
        return;
      default: // "question" | "unknown" → bias to surface
        await this.surface(s, v);
    }
  }

  /** "question" / "unknown" verdicts: hand back, except where "can't tell" is a status report. */
  private async surface(s: Session, v: AutopilotVerdict): Promise<void> {
    if (v.kind === "unknown") {
      // Past the PR only full-auto gets here, and "can't tell" is mostly a status report.
      if (this.prOpen(s.id)) return;
      // Pre-PR with an approved queue still in flight, it is a mid-queue status report (#4563).
      if (this.queueInFlight(s.id)) {
        console.log(`[autopilot] queue-continue ${s.desig}`);
        await this.nudge(s, QUEUE_CONTINUE_STEER);
        return;
      }
    }
    this.pause(s, v.summary || SURFACE_MESSAGE);
  }

  /** The session's build queue is approved and still has a pending or active step. */
  private queueInFlight(id: string): boolean {
    const q = this.deps.store.getBuildQueue(id);
    return q.approved && q.steps.some((st) => st.status === "pending" || st.status === "active");
  }

  private prOpen(id: string): boolean {
    return this.deps.prGit(id)?.state === "open";
  }

  /** Core: classify a settled session's tail and act. `tail` is the terminal context. */
  private async consider(id: string, tail: string[], label: string): Promise<void> {
    const s = this.eligible(id);
    if (!s) return;
    if (this.deps.capacity && !(await this.deps.capacity(s))) return;
    if (s.autopilotStepCount >= this.stepCap) {
      this.pause(s, CAP_MESSAGE); // runaway guard
      return;
    }
    this.pending.add(id);
    let v: AutopilotVerdict;
    try {
      v = await this.deps.classify(tail, s.prompt, label, s.id);
    } catch (error) {
      if (error instanceof CodexCapacityWait) return;
      throw error;
    } finally {
      this.pending.delete(id);
    }
    // Re-check: the session may have changed (archived / toggled off / paused / PR opened)
    // during the classify await.
    const cur = this.eligible(id);
    if (!cur) return;
    console.log(
      `[autopilot] verdict ${cur.desig} kind=${v.kind} pr=${this.deps.prGit(id)?.state ?? "none"}`,
    );
    if (await this.deps.pendingQuestions?.(id)) return;
    // A done-edge auth URL may have been unflushed when onDone read it; by now (post-classify)
    // it has landed. Re-read fresh and stand down before applying any terminal verdict, so a
    // mid-OAuth session is never markComplete'd — deterministic, not reliant on onBlock's timing.
    if (await this.deps.pendingAuthUrl(cur.id)) {
      this.authPending.add(cur.id);
      return;
    }
    await this.dispatch(cur, v);
  }

  /** SessionConsumer entry (#1094 seam). Delegates to the existing handlers by id —
   *  autopilot MUST re-read the live row (its eligible() rechecks at entry + post-classify
   *  are the correctness guard), so it deliberately does NOT consume snapshot.session.
   *  Ordering note: the seam runs drain before this. onDone kicks refreshPr immediately
   *  before its classify (see onDone below); drain-first shifts BOTH together, so the
   *  PR-poll↔classify overlap is preserved — no separate up-front prewarm is needed (#1094). */
  async handle(change: SessionStateChange): Promise<void> {
    // The Operator Assistant: skip the done-edge PR poll and tail read too, not just the steer.
    if (
      isOperatorAssistant(change.snapshot.session) ||
      isUsagePaused(change.snapshot.session) ||
      isShelved(change.snapshot.session)
    )
      return;
    const { id } = change.snapshot;
    if (change.kind === "status") {
      this.onStatus(id, change.status); // clears a pause on operator reply
      if (change.status === "done") await this.onDone(id);
      return;
    }
    this.onGit(id, change.git); // sync; PR-open handoff + red-CI recovery
  }

  /** session:block handler. Only steerable shapes are eligible; menu/stall surface as-is.
   *  The auth set/clear runs BEFORE the shape guard so a null block from the poller's clearBlock
   *  actually reaches `authPending.delete` (a null would otherwise early-return).
   *
   *  A DEMOTED menu is surfaced too (#2281): `classifyBlocked` shapes a numbered run without
   *  dialog chrome as `awaiting-input`, which is steerable — and steering types text + Enter into
   *  the pane. If that buffer is a real dialog caught mid-paint, the Enter answers its highlighted
   *  option; `consider()` cannot catch it either, since it never re-reads the shape after its
   *  (multi-second) classify spawn. So these stand down and wait for a human, exactly as the
   *  `menu` shape they came from does. Only this edge is guarded — `onDone` classifies a tail
   *  regardless of shape and is unchanged. */
  async onBlock(id: string, block: BlockReason | null): Promise<void> {
    if (block?.authUrl) {
      this.authPending.add(id); // human-only MCP OAuth prompt — stand down, never steer it
      return;
    }
    this.authPending.delete(id); // null / non-auth block ⇒ no OAuth pending
    if (block?.ask || block?.asks?.length || (await this.deps.pendingQuestions?.(id))) return;
    if (!block || !STEERABLE_SHAPES.has(block.shape)) return;
    // Only the demoted shape: a genuine `yes-no` carries its own evidence, and its tail may hold
    // an unrelated numbered list.
    if (block.shape === "awaiting-input" && looksLikeDemotedMenu(block.tail)) return;
    await this.consider(id, block.tail, `${AUTOPILOT_LABEL}${id}`);
  }

  /** session:status "done" handler — agent exited / idled. Read its tail and classify;
   *  a `finished` verdict drives it to a PR (resuming the pane if needed). */
  async onDone(id: string): Promise<void> {
    if (await this.deps.pendingQuestions?.(id)) return;
    // Human-only MCP OAuth prompt: the agent relayed an authorize URL and idled. Stand down
    // BEFORE classify so a mid-OAuth session is never filed complete/paused (the poller surfaces
    // the banner). Cheap early-out; a done-edge read that misses an as-yet-unflushed URL is
    // caught by consider()'s post-classify re-check.
    if (await this.deps.pendingAuthUrl(id)) {
      this.authPending.add(id);
      return;
    }
    if (this.deps.apiRetryPending?.(id)) return;
    if (this.deps.authHalted?.(id)) return this.pauseOnAuthFailure(id);
    // Kick a PR refresh up front: an agent that just ran `gh pr create` then idled may not
    // be in the cached PR snapshot yet. Firing it here puts the poll in flight during classify,
    // so the post-classify eligible()/hasPr re-check in consider() usually sees the fresh PR.
    // Not load-bearing: the judge classifier can beat this debounced poll, so the open-a-PR
    // steer itself awaits a fresh poll first (handleFinished → recheckNoPr).
    this.deps.refreshPr?.(id);
    // A background shell (e.g. `git push` running pre-push gates) is still running: the turn
    // isn't really over — claude re-engages when it exits, producing a fresh done edge. Don't
    // classify or steer a stop that hasn't happened. After the refreshPr kick (harmless, and a PR
    // opened earlier in the turn should still land in the snapshot).
    if (this.isBackgroundBusy(id)) return;
    // Stuck-red PR: re-engage the CI-fix loop and stand down BEFORE classifying. The LLM
    // classifier could otherwise mark this idle red session complete/finished (silencing it, and
    // making the tick skip it if that is a guard hand-back or a landing repair). Lower latency than
    // waiting for the next tick. reEngageCi returns true when it owned the session (steered/paused).
    const candidate = this.deps.store.get(id);
    if (
      candidate &&
      this.hasReengagementWork(candidate) &&
      this.deps.capacity &&
      !(await this.deps.capacity(candidate))
    )
      return;
    if (this.reEngageCi(id)) return;
    // Same idea for a non-full-auto session idling on a review-passed PR that's behind its base:
    // steer a rebase BEFORE classifying (the classifier would otherwise mark this idle session
    // finished/unknown, and eligible() stands it down post-PR so consider() is a no-op anyway).
    if (this.reEngageRebase(id)) return;
    let tail: string[] = [];
    try {
      tail = await this.deps.readTail(id);
    } catch {
      // best-effort: empty tail still classifies (→ likely "unknown" → surface), which is safe
    }
    await this.consider(id, tail, `${AUTOPILOT_LABEL}${id}`);
  }

  /** session:status "running" handler. A paused→running or complete→running transition is the
   *  operator re-engaging the session: clear the hand-back and refresh the step budget. Running
   *  while neither paused nor complete is a no-op (autopilot's OWN gate-steers resume the agent —
   *  those must not reset the cap).
   *  Known limitation: a manual operator steer while the loop is active-but-NOT-paused also
   *  produces "running" and is indistinguishable from autopilot's own steer here, so it does
   *  NOT refresh the budget — a slight deviation from the design's "reset on manual intervene".
   *  The cap still resets on PR-open (onPrOpen) and on answering a pause, which covers the
   *  cases that matter; conflating the two would let the cap never bite. */
  onStatus(id: string, status: string): void {
    if (status !== "running") return;
    // Clear an MCP-OAuth stand-down the moment the operator resumes — BEFORE the paused/complete
    // guard below, since an authPending stand-down set neither flag and would otherwise never clear.
    this.authPending.delete(id);
    const s = this.deps.store.get(id);
    if (!s || (!s.autopilotPaused && !s.autopilotComplete)) return;
    this.nudges.delete(id);
    this.deps.store.setAutopilotState(id, {
      paused: false,
      complete: false,
      question: null,
      stepCount: 0,
      completionReprompt: 0,
    });
    this.deps.store.setAutoMergeState(id, {
      rebaseCount: 0,
      rebaseHead: null,
      rebaseSteeredAt: null,
    });
    this.deps.onState?.(id);
  }

  /** Drop all per-session tracking for a session that's gone (session:archived). Mirrors the
   *  poller's pruneInactive so archived sessions don't leak map entries. `openSeen`/`ciNudged`
   *  otherwise self-clean on PR-gone and `pending` is transient, but clearing them here too is
   *  harmless and keeps the teardown in one place. */
  forget(id: string): void {
    this.authPending.delete(id);
    this.nudges.delete(id);
    this.openSeen.delete(id);
    this.ciNudged.delete(id);
    this.ciSteeredHead.delete(id);
    this.ciSkipLogged.delete(id);
    this.conflictNudged.delete(id);
    this.pending.delete(id);
  }

  /** The critic handoff: clear pause + complete + reset the step budget. Invoked once per PR-open
   *  by onGit (for a non-red PR) — the single place this transition is applied. */
  onPrOpen(id: string): void {
    const s = this.deps.store.get(id);
    if (!s) return;
    this.nudges.delete(id);
    this.deps.store.setAutopilotState(id, {
      paused: false,
      complete: false,
      question: null,
      stepCount: 0,
      completionReprompt: 0,
    });
    this.deps.onState?.(id);
  }

  /** session:git handler. Three jobs, all keyed off the PR's live state:
   *  1. PR-open transition (none/closed → open): hand off to the critic loop once (onPrOpen).
   *  2. Open PR with a DEFINITE CONFLICT on a resting non-full-auto session: steer the rebase now
   *     (nudgeConflict) instead of waiting for the next tick().
   *  3. Open PR with FAILING CI: pre-PR autopilot has stood down (a PR exists), so drive the task
   *     agent to fix its own CI — unless the critic is reviewing that head (#3426): its findings
   *     steer carries the failure, or its settle hands it back to tick(). Replaces the old
   *     `if (open) onPrOpen` wiring in index.ts. */
  onGit(id: string, git: GitState): void {
    if (git.state !== "open") {
      // PR gone (none/merged/closed): drop the per-PR dedup so a future PR-open re-arms both
      // the handoff reset and the CI-fix nudge.
      this.openSeen.delete(id);
      this.ciNudged.delete(id);
      this.ciSteeredHead.delete(id);
      this.ciSkipLogged.delete(id);
      this.conflictNudged.delete(id);
      return;
    }
    this.rearmCiNudge(id, git);
    const s = this.deps.store.get(id);
    if (!s || s.status === "archived" || !this.enabled(s)) return;
    if (!this.openSeen.has(id)) {
      this.openSeen.add(id);
      // Critic handoff (the single handoff path: onPrOpen), once per PR-open — clear pause + reset
      // the step budget for the post-PR phase. Gated on NOT being paused: openSeen is in-memory,
      // so after a restart the first poll of an already-open PR re-enters here; a deliberate pause
      // (operator hand-back or a CI-fix cap pause, on a PR whose CI may since have gone green) must
      // survive that, not be silently cleared. A red PR is skipped for the same reason and keeps
      // its persisted CI-fix budget below.
      if (git.checks !== "failure" && !s.autopilotPaused) this.onPrOpen(id);
    }
    this.nudgeConflict(s, git);
    if (git.checks === "failure") this.edgeCiFix(s, git);
  }

  /** onGit's red-CI edge: the cheap stand-downs, then (capacity permitting) considerCi. */
  private edgeCiFix(s: Session, git: GitState): void {
    if (
      s.mergingSince !== null ||
      ciHandedBack(s) ||
      this.pending.has(s.id) ||
      !git.headSha ||
      this.ciNudged.get(s.id) === git.headSha ||
      this.ownedByRebaser(s, git)
    )
      return;
    // Before the capacity call: a held head must not record codex capacity demand.
    if (this.stewardOwns(s, git)) return void this.skipCi(s, git, "steward-watching", false);
    if (this.criticHolds(s, git)) return void this.skipCi(s, git, "critic-reviewing", false);
    if (this.ciRunningHold(s, git)) return void this.skipCi(s, git, "ci-running", false);
    // Likewise a reclaimable session that isn't resting: tick() steers once it is.
    if (ciReclaimable(s) && this.working(s)) return void this.skipWorking(s, git);
    if (!this.deps.capacity) this.considerCi(s, git);
    else
      void this.deps
        .capacity(s)
        .then((ready) => {
          if (ready) this.considerCi(this.deps.store.get(s.id) ?? s, git);
          else this.skipCi(s, git, "no-capacity", false);
        })
        .catch((err) => console.warn("[autopilot] capacity:", err));
  }

  /** A non-red sample on the head we last steered (a rerun of the failed jobs) re-arms the edge,
   *  so a rerun that fails again is steered too. Headless samples (REST fallback) prove nothing. */
  private rearmCiNudge(id: string, git: GitState): void {
    if (git.checks !== "failure" && git.headSha && this.ciNudged.get(id) === git.headSha)
      this.ciNudged.delete(id);
  }

  /** Conflict fast path: the git-EDGE counterpart of tick()'s reEngageRebase. The PR poller emits
   *  `session:git` the moment a PR turns dirty, while the tick samples every 30s and onDone usually
   *  runs before a fresh PR is even cached — so without this an idle agent sat on a conflicting PR
   *  until the operator nudged it (TASK-2491). Conflict-only (a `behind` PR stays tick-driven),
   *  resting sessions only (never mid-work), non-full-auto only (the merge train owns full-auto),
   *  and deduped per head: a later `session:git` for the same dirty head (a checks flip) is
   *  skipped. reEngageRebase owns every other gate (review, cap, pause) and the attempt count; the
   *  head stays recorded only when it actually acted, so a declined head can still steer later. */
  private nudgeConflict(s: Session, git: GitState): void {
    if (!isDefiniteConflict(git) || !git.headSha) return;
    if (this.working(s)) return;
    if (this.conflictNudged.get(s.id) === git.headSha) return;
    // Eligibility BEFORE capacity, like tick()'s hasReengagementWork: the codex capacity gate
    // records demand + a resumable intent, so a paused / complete / full-auto / declined session
    // must never reach it. rebaseCandidate is the same gate reEngageRebase re-runs.
    if (!this.rebaseCandidate(s)) return;
    // Claim the head BEFORE the (possibly async) capacity wait so a second `session:git` inside it
    // can't steer too; released again if reEngageRebase declines.
    const head = git.headSha;
    this.conflictNudged.set(s.id, head);
    const act = () => {
      const cur = this.deps.store.get(s.id);
      const busy = !cur || this.working(cur);
      if (busy || !this.reEngageRebase(s.id)) this.conflictNudged.delete(s.id);
    };
    if (!this.deps.capacity) act();
    else
      void this.deps
        .capacity(s)
        .then((ready) => {
          if (ready) act();
          else this.conflictNudged.delete(s.id);
        })
        .catch((err) => {
          this.conflictNudged.delete(s.id);
          console.warn("[autopilot] capacity:", err);
        });
  }

  /** Open PR + red CI → steer the task agent to fix it. The responsive FIRST-RESPONSE to a
   *  red-CI STATE CHANGE only (none→red, or a new-but-still-red head after a push): it's reachable
   *  solely via onGit, which the poller fires only on a state change, so it cannot re-fire on an
   *  unchanged red head — sustained idle re-engagement on that is owned by tick(). Synchronous (no
   *  classify needed: a red rollup is already an actionable verdict). The caller (onGit) has already
   *  checked existence / archive / enablement; here we gate on pause + per-head dedup and bound it
   *  by the same step cap as the gate loop.
   *  Merge-train stand-down: while the session is merge-train-marked (`mergingSince !== null`) the
   *  train owns it and is steering its own rebase — the CI-fix loop must not double-steer, so this
   *  returns immediately. The gate/classify path stays alive (so a procedural prompt won't stall
   *  the rebase); only this CI-fix entry point stands down. The mark is kept fresh by the 60s
   *  sweepStaleMerging. */
  private considerCi(s: Session, git: GitState): void {
    const skip = (reason: CiSkipReason) => void this.skipCi(s, git, reason, false);
    if (s.mergingSince !== null) return skip("merging"); // merge train owns this session; don't double-steer its rebase
    if (this.stewardOwns(s, git)) return skip("steward-watching"); // #4146: Steward fixes CI; ciNudged stays unset so label removal re-steers
    if (ciHandedBack(s)) return skip(parkedReason(s)); // already handed back; waits for operator
    if (this.pending.has(s.id)) return skip("pending-classify"); // a classify (gate/done path) is mid-flight
    if (this.deps.ciRestartHeld?.(s.id)) return skip("operator-ci-restart"); // ciNudged stays unset: the tick re-engages after the hold
    // Cap gate FIRST, matching reEngageCi where that order is load-bearing (there the stand-down
    // claims-without-acting, so evaluating it first would make the pause unreachable). Here both
    // arms are plain returns, but keep the mirrored order so this stays correct if either arm
    // gains a side effect. It also skips the stand-down's rebaseCandidate call for an
    // already-capped full-auto session.
    //
    // Once the train caps a conflicting session it stops refreshing rebaseSteeredAt, so ownership
    // lapses after OWNERSHIP_TTL_MS and the stand-down below stops firing — without this, an
    // already-exhausted session takes a spurious CI-fix steer. Unlike reEngageCi this only stands
    // down, it does NOT pause: considerCi is a sync event handler and must not write terminal
    // state mid-work; the pause is the idle sweep's job.
    //
    // fullAuto-gated, matching the branch it mirrors (reEngageCi reaches its cap check only after
    // its own fullAuto gate). Without that term this orphans a NON-full-auto conflicting session
    // at the cap whose rebaseCandidate declines — e.g. a changes_requested verdict, where
    // rebaseReviewPassed's conflict branch returns false: reEngageRebase then bails at
    // `if (!git) return false` BEFORE its pause, and ownedByRebaser's non-full-auto arm is false
    // too, so suppressing here would leave only the idle backstop — the same orphan risk the
    // stand-down below guards against, reached through the cap gate instead. For non-full-auto
    // the CI-fix loop stays the backstop.
    if (
      this.deps.fullAuto(s.id) &&
      trainRebaseInPlay(s, git) &&
      s.autoMergeRebaseCount >= this.rebaseCap
    )
      return skip("rebase-cap");
    // A red PR that is ALSO conflicting or behind failed CI against a STALE base — fixing that CI
    // is wasted work, and the rebase re-runs it anyway. Stand down only where a rebase actor has
    // actually taken the session; a declined one must keep its CI-fix loop or it is left with no
    // actor at all. After the cheap guards above because the non-full-auto arm re-runs
    // rebaseCandidate.
    if (this.ownedByRebaser(s, git)) return skip("owned-by-rebaser");
    // Edge deferral: a full-auto PR GitHub reports behind, not (yet) taken by the train. The
    // train pumps on this same `session:git` edge and decides first; ciNudged stays unset so
    // reEngageCi's idle tick backstops with the CI-fix steer if the train declined (no stamp).
    if (this.deps.fullAuto(s.id) && git.mergeStateStatus === "behind") return skip("behind-defer");
    if (!git.headSha) return skip("no-head"); // can't dedup a headless rollup → skip rather than spam
    if (this.ciNudged.get(s.id) === git.headSha) return; // already nudged this exact red head
    // Re-checked here: a critic may have started on this head, or a tick steered it, during
    // onGit's capacity wait. ciNudged stays unset so the head is still steerable once it lifts.
    const held = this.edgeHold(s, git);
    if (held) return skip(held);
    if (s.autopilotStepCount >= this.stepCap) {
      skip("step-cap");
      this.pause(s, CI_CAP_MESSAGE); // runaway guard — stop thrashing CI, surface to operator
      return;
    }
    if (ciReclaimable(s)) return this.startReclaim(s, git);
    this.ciNudged.set(s.id, git.headSha);
    // Fire-and-forget (the caller chain onGit→considerCi is sync). driveSteer's best-effort
    // only covers falsy returns, not throws — resume() can reject (herdr down on the
    // dead-pane path) and onGit's chain has no catch, so net rejections here.
    this.noteCiFixSent(s.id, git);
    void this.driveSteer(s, ciFixSteer(git))
      .then((landed) => {
        if (landed) return;
        this.dropCiFixSent(s.id, git);
        skip("not-delivered");
      })
      .catch((err) => console.warn("[autopilot] ci-fix steer:", err));
  }

  /** Re-engage an idle autopilot session stuck on an open+red PR, or hand it back at the cap.
   *  This is the event-INDEPENDENT recovery: it reads the cached PR snapshot directly (prGit),
   *  so it works even when no `session:git` re-emits (unchanged red head). Returns true when it
   *  OWNED the session (re-engaged or paused), so onDone can short-circuit before classifying.
   *  Returns false for any ineligible session (no PR / green / pending / handed back /
   *  autopilot-off, or non-full-auto with a rebase actor owning it), leaving it untouched. A
   *  reclaimable pause or completion with a red PR is re-engaged via steerCiFix.
   *  Merge-train stand-down: while the session is merge-train-marked (`mergingSince !== null`) the
   *  train owns it and steers its own rebase. We CLAIM ownership (return true) so onDone
   *  short-circuits BEFORE classify — but we do NOT steer/bump/pause. Returning true (not false) is
   *  load-bearing: a false return would let the LLM classifier run on a marked, stuck-red full-auto
   *  session and possibly mark it complete/paused, state that would SURVIVE the mark clearing. On a
   *  landing repair that wedges the CI-fix loop shut (reEngageCi/considerCi reject guard hand-backs
   *  and landing repairs). Claiming-but-not-acting leaves no state that outlives the mark, so the loop auto-resumes
   *  once the train clears it. The guard sits before the step-cap branch (which calls pause()) so a
   *  marked session is never paused either. The mark is kept fresh by the 60s sweepStaleMerging. */
  private reEngageCi(id: string): boolean {
    const s = this.deps.store.get(id);
    if (!s || s.status === "archived") return false;
    const git = this.redPr(id);
    if (s.mergingSince !== null) return this.skipCi(s, git, "merging", true); // merge train owns this session: claim it so onDone short-circuits BEFORE classify, but don't steer/bump/pause — that state must not survive mark-clear
    if (this.authPending.has(id)) return this.skipCi(s, git, "auth", false); // human-only MCP OAuth pending — don't steer even an open+red PR
    if (!this.enabled(s)) return false;
    const parked = this.parkedForCi(s, git);
    if (parked !== null) return parked;
    if (this.pending.has(id)) return this.skipCi(s, git, "pending-classify", false); // a classify (onDone/onBlock) is mid-flight — its dispatch will act; don't race it
    if (!git) return false;
    const held = this.claimedRedHold(s, git);
    if (held) return this.skipCi(s, git, held, true);
    // Non-full-auto: the merge train never touches it, so this idle backstop is the only actor
    // left once considerCi's one-shot edge steer is spent. A rebase actor that takes it
    // (reEngageRebase, red+behind) goes first: return false so tick() falls through to it.
    if (!this.deps.fullAuto(id)) {
      if (this.ownedByRebaser(s, git)) return this.skipCi(s, git, "owned-by-rebaser", false);
      return this.steerCiFix(s, git);
    }
    // The budget is SHARED with the `behind` path, deliberately, and does NOT reset when a PR
    // transitions behind→dirty. So a PR that already spent all `rebaseCap` attempts on behind
    // rebases and then goes conflicting is handed back immediately, with zero attempts spent on
    // the conflict itself. That is a continuation, not a regression: resetClearedCounters
    // (automerge.ts) zeroes the counter the moment a PR reaches clean, so reaching the cap means
    // `rebaseCap` rebases that each failed to leave it clean — the merge train is already
    // emitting the rebase_cap hold for that session before the conflict appears. The alternative
    // (a separate conflict budget, or resetting on the behind→dirty edge) would hand a session
    // that has already exhausted its budget a second full one, doubling worst-case CI churn on
    // exactly the sessions the cap exists to stop. If a reviewer prefers that trade it is a small
    // change; it is a judgement call, not an oversight.
    //
    // Rebase cap hand-back (conflict, behind, or a train-steered head), BEFORE the ownership
    // stand-down below. Not because the pause would
    // otherwise be unreachable — a capped session never refreshes its steer stamp, so ownership
    // does eventually lapse — but because that lapse takes OWNERSHIP_TTL_MS, and in the meantime
    // an already-exhausted session would take spurious CI-fix steers. Sits after the mergingSince
    // guard above: a LIVE train member must never have terminal state written under the mark
    // (it would survive mark-clear); its hand-back is the train's own rebase_cap hold + push.
    if (trainRebaseInPlay(s, git) && s.autoMergeRebaseCount >= this.rebaseCap) {
      this.skipCi(s, git, "rebase-cap", true);
      this.pause(s, REBASE_CAP_MESSAGE);
      return true;
    }
    // A rebase actor already owns this conflicting session → claim it (so onDone short-circuits
    // before classify) but don't steer, exactly like the mergingSince guard above.
    if (this.ownedByRebaser(s, git)) return this.skipCi(s, git, "owned-by-rebaser", true);
    return this.steerCiFix(s, git);
  }

  /** A red PR reEngageCi claims (no classify) without steering, bumping or pausing: PR Steward
   *  fixes its CI (#4146), or the operator's CI-restart cancel reads red (#2863). */
  private claimedRedHold(s: Session, git: GitState): CiSkipReason | null {
    if (this.stewardOwns(s, git)) return "steward-watching";
    if (this.deps.ciRestartHeld?.(s.id)) return "operator-ci-restart";
    return null;
  }

  /** A CI-fix steer already landed on this red head while checks still run on it: nothing can be
   *  re-run until they finish, so hold until the head settles (or a new head arrives). Without
   *  per-job data (REST fallback, Gitea) nothing reads as running, so it never holds. */
  private ciRunningHold(s: Session, git: GitState): boolean {
    return !!git.headSha && this.ciSteeredHead.get(s.id) === git.headSha && checksInFlight(git);
  }

  /** considerCi's post-capacity re-check of the holds edgeCiFix checked before the wait. */
  private edgeHold(s: Session, git: GitState): CiSkipReason | null {
    if (this.criticHolds(s, git)) return "critic-reviewing";
    return this.ciRunningHold(s, git) ? "ci-running" : null;
  }

  /** Recorded at send time so a tick or done edge racing the in-flight steer can't double it;
   *  dropped again when the steer doesn't land. */
  private noteCiFixSent(id: string, git: GitState): void {
    if (git.headSha) this.ciSteeredHead.set(id, git.headSha);
  }

  private dropCiFixSent(id: string, git: GitState): void {
    if (this.ciSteeredHead.get(id) === git.headSha) this.ciSteeredHead.delete(id);
  }

  /** The shared tail of reEngageCi: hand back at the step cap, else count the attempt and steer
   *  CI_FIX_STEER. Always owns the session (returns true). While the critic reviews this head
   *  (#3426) it claims without acting — no steer, bump or pause — so onDone still skips classify;
   *  the first tick after the critic settles steers normally. */
  private steerCiFix(s: Session, git: GitState): boolean {
    if (this.criticHolds(s, git)) return this.skipCi(s, git, "critic-reviewing", true);
    // After reEngageCi's rebaser stand-downs, so a red head that falls behind still gets its
    // rebase steer while checks run.
    if (this.ciRunningHold(s, git)) return this.skipCi(s, git, "ci-running", true);
    // Cap check BEFORE any bump/steer: at the budget, hand back instead of thrashing CI.
    if (s.autopilotStepCount >= this.stepCap) {
      this.skipCi(s, git, "step-cap", true);
      this.pause(s, CI_CAP_MESSAGE);
      return true;
    }
    if (ciReclaimable(s)) {
      this.startReclaim(s, git);
      return true;
    }
    // Count the attempt toward the cap regardless of whether the steer lands, so a
    // dead/unresumable pane still marches to the cap → guaranteed clean hand-back.
    // The only "agent is working" guard is the caller's status filter (tick's working()
    // skip). A steer takes a moment to flip the agent to "running", so a tick (or an onDone
    // racing a just-fired considerCi steer) inside that gap can re-bump the same idle head: the
    // step budget can burn slightly faster than one attempt per idle episode. That's harmless
    // (the steer coalesces at the PTY) and bounded by the cap — it only ever hastens the clean
    // hand-back, never a silent hang.
    this.bump(s);
    this.noteCiFixSent(s.id, git);
    void this.sendSteer(s, ciFixSteer(git))
      .then((landed) => {
        if (landed) return;
        this.dropCiFixSent(s.id, git);
        this.skipCi(s, git, "not-delivered", true);
      })
      .catch((err) => console.warn("[autopilot] ci re-engage steer:", err));
    return true;
  }

  /** Fire-and-forget entry to reclaimAndSteer for the sync CI paths. */
  private startReclaim(s: Session, git: GitState): void {
    void this.reclaimAndSteer(s, git).catch((err) =>
      console.warn("[autopilot] ci reclaim steer:", err),
    );
  }

  /** Re-engage a classifier hand-back on red CI. A landed steer is what spends the head: anything
   *  else leaves it for a later tick. `pending` is held throughout, so nothing double-steers while
   *  the pause is cleared. */
  private async reclaimAndSteer(s: Session, git: GitState): Promise<void> {
    // A pause is otherwise what protects a session blocked on a yes-no prompt: a steer's CR would
    // answer its highlighted option (#2281).
    if (this.working(s)) return void this.skipWorking(s, git);
    if (!git.headSha) return void this.skipCi(s, git, "no-head", false);
    if (this.ciNudged.get(s.id) === git.headSha) {
      return void this.skipCi(s, git, parkedReason(s), false);
    }
    this.pending.add(s.id);
    try {
      if (await this.deps.pendingQuestions?.(s.id)) {
        return void this.skipCi(s, git, "not-delivered", false);
      }
      const cur = this.deps.store.get(s.id);
      if (!cur || cur.status === "archived" || !ciReclaimable(cur)) return;
      if (this.working(cur)) return void this.skipWorking(cur, git);
      const live = this.deps.prGit(s.id);
      if (this.stewardOwns(cur, live)) return void this.skipCi(cur, git, "steward-watching", false);
      await this.steerReclaimed(cur, git);
    } finally {
      this.pending.delete(s.id);
    }
  }

  /** Clear the hand-back, then steer. Clearing FIRST is load-bearing: otherwise the steer's
   *  `running` edge hits onStatus, which zeroes the step budget, and the CI loop never caps. A
   *  failed steer restores the hand-back and, like steerCiFix, counts toward the cap, so a dead
   *  pane ends in CI_CAP_MESSAGE rather than silence. */
  private async steerReclaimed(s: Session, git: GitState): Promise<void> {
    const prior = {
      paused: s.autopilotPaused,
      complete: s.autopilotComplete,
      question: s.autopilotQuestion,
    };
    this.deps.store.setAutopilotState(s.id, { paused: false, complete: false, question: null });
    this.deps.onState?.(s.id);
    const landed = await this.sendSteer(s, ciFixSteer(git)).catch((err) => {
      console.warn("[autopilot] ci reclaim steer:", err);
      return false;
    });
    const cur = this.deps.store.get(s.id);
    if (!cur || cur.status === "archived") return;
    if (landed) {
      this.ciNudged.set(s.id, git.headSha!);
      this.noteCiFixSent(s.id, git);
      this.bump(cur);
      return;
    }
    if (this.working(cur)) return; // the operator re-engaged it meanwhile: no longer handed back
    this.deps.store.setAutopilotState(s.id, prior);
    this.deps.onState?.(s.id);
    this.skipCi(cur, git, "not-delivered", false);
    // A native question blocked the steer: waiting on it is not a failed attempt.
    // best-effort: unreadable questions ⇒ not asked ⇒ counts as a failed attempt
    const asked = await this.deps.pendingQuestions?.(s.id)?.catch(() => false);
    if (!asked) this.bump(this.deps.store.get(s.id) ?? cur);
  }

  /** Log a red PR the tick skipped because its agent is working — a lingering background shell
   *  would otherwise hold it silently forever. */
  private skipWorkingCi(s: Session): void {
    if (!this.enabled(s)) return;
    this.skipWorking(s, this.redPr(s.id));
  }

  private skipWorking(s: Session, git: GitState | null): void {
    const reason = this.isBackgroundBusy(s.id) ? "background-busy" : "working";
    this.skipCi(s, git, reason, false);
  }

  /** The cached PR when it is open and red, else null. */
  private redPr(id: string): GitState | null {
    const git = this.deps.prGit(id);
    return git?.state === "open" && git.checks === "failure" ? git : null;
  }

  /** #3426: a critic run on this exact head is in flight, so its red CI is the critic's to carry. */
  private criticHolds(s: Session, git: GitState): boolean {
    return !!git.headSha && (this.deps.criticReviewing?.(s.id, git.headSha) ?? false);
  }

  /** #3426: the critic's findings steer carried this head's CI failure. Count it as this head's
   *  CI-fix steer: the onGit edge won't repeat it, and it spends one attempt of the step budget. */
  noteCiSteered(id: string, headSha: string): void {
    const s = this.deps.store.get(id);
    if (!s || !this.enabled(s) || ciHandedBack(s)) return;
    this.ciNudged.set(id, headSha);
    this.ciSteeredHead.set(id, headSha);
    if (!ciReclaimable(s)) this.bump(s);
  }

  /** Log why an open+red PR was NOT steered — once per (session, head, reason), so a session left
   *  idling on red is diagnosable from shepherd.log. A no-op without a red PR. Returns `owned` so a
   *  stand-down can log and return in one expression. */
  private skipCi(s: Session, git: GitState | null, reason: CiSkipReason, owned: boolean): boolean {
    if (!git) return owned;
    const key = `${git.headSha ?? ""}:${reason}`;
    if (this.ciSkipLogged.get(s.id) === key) return owned;
    this.ciSkipLogged.set(s.id, key);
    const head = git.headSha?.slice(0, 7) ?? "none";
    console.log(`[autopilot] ci-red skip ${s.desig} head=${head} reason=${reason}`);
    return owned;
  }

  /** Re-engage an idle NON-full-auto session whose open PR is behind its base (or conflicting)
   *  by steering a rebase — the autopilot counterpart to the merge train, which only carries
   *  full-auto sessions all the way to a merge. A non-full-auto session stands down at PR-open
   *  (see eligible()), and the train never looks at it, so without this nobody steers a rebase
   *  when its PR falls behind. Reads the cached PR snapshot (prGit) directly so it re-fires on an
   *  UNCHANGED behind head. Returns true when it OWNED the session (steered or paused) so onDone
   *  can short-circuit before classifying.
   *
   *  Fires AS SOON AS the PR is behind or conflicting — it does NOT wait for green CI or a critic
   *  verdict, both of which would only be spent on a base the rebase replaces (review.ts holds
   *  the critic while the PR is behind). What still gates it (see rebaseCandidate +
   *  rebaseReviewPassed):
   *    • a CURRENT-head critic verdict that is changes_requested / error / carries findings —
   *      fix first, then rebase. Zero findings is what keeps review.ts's auto-address loop (which
   *      only fires on findings) off this same idle pane — no double-steer.
   *    • drafts, unless conflicting: a rebase alone can't make a draft mergeable, and DRAFT masks
   *      BEHIND (not DIRTY, so a conflicting draft does surface — and a rebase unblocks its CI).
   *
   *  "Behind" is read from the cached GitState's mergeStateStatus rather than a git fetch (the
   *  merge train uses worktree.behindBase); on forges that don't supply mergeStateStatus (Gitea /
   *  local) only the conflict signal (mergeable === false) fires.
   *
   *  Bound by rebaseCap on autoMergeRebaseCount, NOT a per-head dedup: we re-steer on every idle
   *  episode and count each attempt regardless of whether the steer lands (a dead/unresumable pane
   *  still marches to the cap → guaranteed clean hand-back, mirroring reEngageCi). A per-head guard
   *  would steer once then wedge BELOW the cap when the agent idles on a still-behind head it can't
   *  unstick — so the cap (the operator's chosen genuine-conflict escape hatch) would never fire.
   *  The counter is reset once the PR is current+conflict-free again (a fresh cap per behind-streak,
   *  mirroring the train's resetClearedCounters), and on operator re-engage / PR-open (onStatus /
   *  onPrOpen). For non-full-auto sessions the merge train never touches autoMergeRebaseCount, so
   *  the two paths don't collide on it. */
  private reEngageRebase(id: string): boolean {
    const s = this.deps.store.get(id);
    if (!s || s.status === "archived") return false;
    const git = this.rebaseCandidate(s);
    if (!git) return false;
    // `!isConflicting` rather than `mergeable !== false`: a `dirty` PR whose `mergeable` is still
    // null would otherwise clear the waived rebaseCandidate above and then be treated as
    // conflict-free HERE — counter cleared, no steer, every tick.
    if (git.mergeStateStatus !== "behind" && !isConflicting(git)) {
      // PR is current + conflict-free again → clear any spent rebase budget so a future re-behind
      // gets a fresh cap (mirrors the merge train's resetClearedCounters).
      if (
        s.autoMergeRebaseCount > 0 ||
        s.autoMergeRebaseHead !== null ||
        s.autoMergeRebaseSteeredAt != null
      )
        this.deps.store.setAutoMergeState(id, {
          rebaseCount: 0,
          rebaseHead: null,
          rebaseSteeredAt: null,
        });
      return false;
    }
    // Cap BEFORE any bump/steer: hand back rather than thrash on a PR the agent can't unstick.
    if (s.autoMergeRebaseCount >= this.rebaseCap) {
      console.log(`[autopilot] rebase cap hand-back ${s.desig} after ${s.autoMergeRebaseCount}`);
      this.pause(s, REBASE_CAP_MESSAGE);
      return true;
    }
    // Count the attempt regardless of whether the steer lands (see the no-dedup note above).
    //
    // rebaseSteeredAt is written CONFLICT-ONLY on THIS (non-full-auto) path, unlike the merge
    // train's doRebase, which stamps both paths. Nothing reads the stamp for a non-full-auto
    // session: buildState filters to full-auto so rebaseAvailable never sees it, and
    // ownedByRebaser's non-full-auto arm returns rebaseCandidate(s) !== null without consulting
    // it. The sole observer is the reset branch's `!= null` check above, so the conditional only
    // keeps the column from accumulating values no reader needs.
    const conflict = isDefiniteConflict(git);
    this.deps.store.setAutoMergeState(id, {
      rebaseCount: s.autoMergeRebaseCount + 1,
      ...(conflict ? { rebaseSteeredAt: this.now() } : {}),
    });
    console.log(
      `[autopilot] rebase steer ${s.desig} ${conflict ? "conflict" : "behind"} ` +
        `head=${(git.headSha ?? "?").slice(0, 7)} attempt=${s.autoMergeRebaseCount + 1}/${this.rebaseCap}`,
    );
    const steer = conflict ? conflictRebaseSteer(s.baseBranch) : rebaseSteer(s.baseBranch);
    void this.sendSteer(s, steer).catch((err) =>
      console.warn("[autopilot] rebase re-engage steer:", err),
    );
    return true;
  }

  /** True when a rebase actor will steer this session's PR once it shows behind: the merge train
   *  (full-auto) or reEngageRebase (non-full-auto with autopilot on and not handed back — the
   *  session-level gates of rebaseCandidate). review.ts holds the critic on a behind PR only then;
   *  without an actor nothing rebases it, so the critic must keep reviewing. */
  rebasesWhenBehind(s: Session): boolean {
    if (this.deps.fullAuto(s.id)) return true;
    return this.enabled(s) && !s.autopilotPaused && !s.autopilotComplete;
  }

  /** review.ts's behind hold: {@link rebasesWhenBehind}, except while PR Steward owns the PR
   *  (#4146) — no Shepherd rebase comes then, so the critic must keep reviewing. Kept apart from
   *  rebasesWhenBehind, which also tells base-drift a rebase actor owns the PR. */
  holdsCriticWhenBehind(s: Session): boolean {
    return this.rebasesWhenBehind(s) && !this.stewardOwns(s, this.deps.prGit(s.id));
  }

  /** #4146: the repo defers to Claude Ship's PR Steward and Steward watches this PR, so Shepherd
   *  sends it no CI-fix or rebase steer — two agents pushing to one branch would clobber. */
  private stewardOwns(s: Session, git: GitState | null | undefined): boolean {
    return stewardDefers(this.deps.store.getRepoConfig(s.repoPath), git);
  }

  /** True when a rebase actor has ALREADY taken this red session (conflicting or behind), so the
   *  CI-fix loop must stand down rather than double-steer it: a red run on a stale base is wasted
   *  work, and the rebase re-runs CI anyway.
   *
   *  Full-auto reads the train's own record, NOT `mergeStateStatus`: the train's `behind` is a git
   *  fetch (behindBase), and a repo without an up-to-date branch rule never reports BEHIND. A
   *  behind steer only counts while its recorded head is still the PR's head — once the agent
   *  rebases, a red run on the new head is real and goes straight to the CI-fix loop. Non-full-auto
   *  uses the same predicate reEngageRebase acts on, gated on the signal it steers from.
   *
   *  Read from `autoMergeRebaseSteeredAt`, NOT from the rebase counter. A count records that the
   *  train once rebased; it is not evidence the train is STILL willing — rebaseEligible can go
   *  false after a counted rebase (changes_requested / error / a verdict on a newer head), and a
   *  count-based stand-down would then claim the session while nothing acted on it: no train
   *  rebase, no CI-fix steer, no critic run (held while a rebase actor owns the PR) and no cap
   *  march. The timestamp self-releases instead — the train refreshes it on every re-steer while
   *  it stays eligible, and it goes stale the moment the train stops.
   *
   *  The working arm (running/blocked/background-busy) covers the gap in between: the train's own
   *  busy gate silences it for the whole resolution, which can outlast OWNERSHIP_TTL_MS, and considerCi (event-driven) has no busy
   *  gate of its own. Without it a long resolution takes a CI_FIX_STEER mid-work. */
  private ownedByRebaser(s: Session, git: GitState): boolean {
    const conflict = isDefiniteConflict(git);
    if (!this.deps.fullAuto(s.id)) return rebaseUrgent(git) && this.rebaseCandidate(s) !== null;
    const at = s.autoMergeRebaseSteeredAt;
    const trainSteeredHead = trainSteeredThisHead(s, git) && at != null;
    if (!conflict && !trainSteeredHead) return false;
    if (this.working(s)) return true;
    return at != null && this.now() - at < OWNERSHIP_TTL_MS;
  }

  /** Eligibility half of reEngageRebase: returns the open PR's snapshot when the session is a
   *  rebase candidate (idle territory, NOT full-auto, open, review-passed, and — unless the PR is
   *  a DEFINITE CONFLICT — non-draft; unless it is behind or conflicting — green), else null. See
   *  the inline notes below for each waiver. The behind/conflict + cap + steer decision stays in the caller. Split out to keep
   *  each piece simple. */
  private rebaseCandidate(s: Session): GitState | null {
    if (s.mergingSince !== null) return null; // merge-train-marked → the train owns its rebase
    if (this.authPending.has(s.id)) return null; // human-only MCP OAuth pending — don't steer a rebase
    if (!this.enabled(s)) return null;
    if (s.autopilotPaused || s.autopilotComplete) return null; // handed back / terminal
    if (this.pending.has(s.id)) return null; // a classify (onDone/onBlock) is mid-flight — don't race it
    if (this.deps.fullAuto(s.id)) return null; // full-auto is the merge train's job, not autopilot's
    const git = this.openPrForRebase(s);
    if (!git) return null;
    const conflict = isDefiniteConflict(git);
    // Draft waiver (Defect B): a rebase alone can't make a BEHIND draft mergeable, but it does
    // unblock a CONFLICTING one — GitHub reports DIRTY for those (DRAFT masks BEHIND, not DIRTY).
    if (git.isDraft && !conflict) return null;
    // CI-green waiver (Defect A): a conflicting PR's CI can never go green, because GitHub can't
    // build the merge ref. Requiring it here is a guaranteed deadlock.
    // Behind waives it too: rebase as soon as the PR falls behind — CI on the stale base is
    // wasted, and the rebase re-runs it.
    if (!checksCleared(git.checks, git.noCi ?? false) && !rebaseUrgent(git)) return null;
    return this.rebaseReviewPassed(s, git) ? git : null;
  }

  /** The cached open PR a rebase may target — null without one, or while PR Steward owns it
   *  (#4146): Steward resolves conflicts itself, and a rebase + force-push would race its push. */
  private openPrForRebase(s: Session): GitState | null {
    const git = this.deps.prGit(s.id);
    if (!git || git.state !== "open") return null;
    return this.stewardOwns(s, git) ? null : git;
  }

  /** Review gate for a rebase steer. Critic off → nothing to wait for.
   *
   *  BEHIND or a DEFINITE CONFLICT (rebaseUrgent): "a verdict must exist" is waived, and a verdict
   *  on an OLDER head counts as no verdict — the critic is held while the PR is behind or
   *  conflicting (review.ts), so waiting for one only delays the rebase or wedges it.
   *  For a CURRENT-head verdict changes_requested / error / zero-findings all still apply: fix
   *  first, then rebase. Zero-findings in particular keeps runAutoAddress off the same idle pane.
   *
   *  Otherwise (neither — only the counter-reset path reaches here) require a CLEAN head-matched
   *  critic sign-off via the tested signedOff predicate. */
  private rebaseReviewPassed(s: Session, git: GitState): boolean {
    const cfg = this.deps.store.getRepoConfig(s.repoPath);
    if (!cfg.criticEnabled) return true;
    const review = this.deps.getReview(s.id);
    if (codeReviewGate(cfg, git.claudeShip) !== undefined)
      return codeReviewRebasePasses(review, git);
    if (rebaseUrgent(git)) {
      // Waive "a verdict must exist" — on a behind or conflicting PR review.ts holds the critic,
      // so one can never arrive. For the same reason a verdict on an OLDER head counts as none:
      // it can never be refreshed, and its findings were already steered once at publish (runAutoAddress
      // fires per verdict), which is why the head moved. Without this, changes_requested → fix
      // push → base moves wedged the session forever (TASK-2435).
      // A spawn-aborted error is no verdict either: the critic never ran, and while the PR is
      // behind review.ts holds it, so it can't retry — blocking on it would wedge the PR.
      if (review?.decision == null || review.spawnAborted || review.headSha !== git.headSha)
        return true;
      if (review.decision === "changes_requested" || review.decision === "error") return false;
      // Zero-findings is KEPT and is NOT redundant with the check above: review.ts's
      // runAutoAddress bails only on findings.length === 0 and steers regardless of `decision`,
      // so admitting a findings-bearing "commented" verdict would put the auto-address loop and
      // the rebase loop on the same idle pane.
      return (review.findings ?? []).length === 0;
    }
    return signedOff("critic", {
      humanApproved: git.latestReview?.state === "approved",
      reviewDecision: review?.decision ?? null,
      findings: review?.findings ?? [],
      reviewHeadSha: review?.headSha ?? null,
      headSha: git.headSha ?? null,
    });
  }

  /** Recurring re-engagement sweep (driven by a ~30s setInterval in index.ts). Iterates all
   *  sessions and re-engages the idle ones stuck on a red PR (reEngageCi) or behind-base
   *  non-mergeable PR (reEngageRebase). A timer fires regardless of events, so it is the one
   *  trigger that reliably re-fires while an agent idles on an UNCHANGED head — the case
   *  onGit/considerCi provably cannot reach. Only the idle filter lives here (status done/idle,
   *  i.e. NOT working() — mirrors the active grouping at poller.ts:314); all
   *  eligibility/red/full-auto checks live inside the re-engage helpers. reEngageCi runs first;
   *  for a non-full-auto red PR a rebase actor owns (red+behind) it returns false so
   *  reEngageRebase acts instead — the two never both steer one session in a tick. */
  private hasReengagementWork(s: Session): boolean {
    if (
      s.mergingSince !== null ||
      this.authPending.has(s.id) ||
      !this.enabled(s) ||
      ciHandedBack(s) ||
      this.pending.has(s.id)
    )
      return false;
    // A reclaim already landed on this head: nothing will steer, so don't record capacity demand.
    if (ciReclaimable(s) && this.ciNudged.get(s.id) === this.redPr(s.id)?.headSha) return false;
    if (this.deps.fullAuto(s.id)) {
      const git = this.deps.prGit(s.id);
      return !!git && git.state === "open" && git.checks === "failure" && !this.redHeld(s, git);
    }
    const red = this.redPr(s.id);
    if (red && !this.redHeld(s, red)) return true;
    const git = this.rebaseCandidate(s);
    return !!git && (git.mergeStateStatus === "behind" || isDefiniteConflict(git));
  }

  /** A red PR nothing will CI-fix right now — a rebase actor, the critic (#3426) or PR Steward
   *  (#4146) holds it — so tick() must not record capacity demand for it. */
  private redHeld(s: Session, git: GitState): boolean {
    return (
      this.ownedByRebaser(s, git) ||
      this.criticHolds(s, git) ||
      this.stewardOwns(s, git) ||
      this.ciRunningHold(s, git)
    );
  }

  async tick(): Promise<void> {
    for (const s of this.deps.store.list()) {
      if (s.status === "archived") continue;
      if (this.working(s)) {
        this.skipWorkingCi(s); // working (incl. a background shell) — don't interrupt
        continue;
      }
      if (this.deps.capacity && this.hasReengagementWork(s) && !(await this.deps.capacity(s))) {
        this.skipCi(s, this.redPr(s.id), "no-capacity", false);
        continue;
      }
      if (!this.reEngageCi(s.id)) this.reEngageRebase(s.id);
    }
  }
}
