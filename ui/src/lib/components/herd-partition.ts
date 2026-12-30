// DRIFT: keep in sync with src/ready-stage.ts (isReadyForNotify ≙ shownSessions "ready";
// stageOf/terminalStage; both display flags — workingBlocked + backgroundBusy — fold in via
// displayStatus). Intentional delta: the server also excludes `merged` from notify. Second delta:
// the "ready" lens always lists a clean terminal, which the server never notifies about. Third
// delta: the "ready" lens lists a session with an open operator request; the server does not notify.
import type { Session, GitState } from "#lib/types.js";
import { displayStatus } from "#lib/display-status.js";
import { checksCleared } from "#lib/checks-cleared.js";
import { inMergeQueue, isMerging } from "./merge-train";

/** Split sessions into stage groups, preserving input order within each:
 *  - active: still in play, no later stage reached
 *  - ciRunning: open PR with CI checks in flight (`open` + `pending`)
 *  - ciFailed: open PR whose CI checks failed (`open` + `failure`) — done, needs a look
 *  - reviewerRunning: a critic run is in flight for the session
 *  - reworkRunning: the task agent is actively addressing plan-gate or critic requested changes
 *  - needsRework: the configured reviewer has active requested changes on an idle green PR.
 *  - branchProtectionBlocked: the forge reports protected-branch merge blocked after checks clear.
 *  - draftAwaitingSignoff: open DRAFT PR, CI green (`open` + `success` + `isDraft`) AND
 *    the agent is not actively in the loop — parked, awaiting human sign-off before merge.
 *    Never reads as the green "Your turn" state; rendered in slate (parked, not actionable).
 *  - waitingOnReviewer / waitingOnMerger: same open+green+handed-off point as
 *    awaitingMerge, but `.shepherd/roles.json` names someone *other* than the
 *    operator as the reviewer (not yet approved) or merger. The server stamps
 *    `git.handoff` so the herd can say "waiting on scoop" instead of "your turn".
 *  - awaitingMerge: open non-draft PR, CI green (`open` + `success`) AND the agent is not
 *    actively in the loop (status not `running` and not `blocked`) — handed off, waiting on
 *    a human (repo owner) to merge. Distinct from `ready`, which is operator-flagged. An
 *    agent still in the loop is NOT handed off — e.g. mid auto-correct after a critic
 *    steered findings back (with the PR's green CI now stale), or blocked awaiting
 *    operator input — so it stays in `active` rather than flicker into "waiting for
 *    merge" / get buried when it actually needs attention. When `git.handoff` names
 *    a foreign reviewer/merger, the session lands in the waiting-on-* group instead.
 *  - merging: PR-sessions a launched merge train is working through (marked + within TTL), or
 *    whose open PR sits in its base's merge queue (`git.inMergeQueue`)
 *  - ready: operator-parked "ready to merge"
 *  - merged: PR already landed
 *  - shelved: operator-shelved — out of play until unshelved, whatever its PR/agent state
 *
 *  First-match precedence (terminal states win; reviewing/rework beat the CI/merge stages
 *  as the later in-flight stage):
 *    shelved > merged > merging > needsRework > branchProtectionBlocked > ready > reviewerRunning > reworkRunning > ciRunning > ciFailed >
 *    draftAwaitingSignoff > (waitingOnReviewer | waitingOnMerger | awaitingMerge) > active.
 *  A draft outranks the handed-off groups: a green idle DRAFT is awaiting sign-off
 *  regardless of who the roles file names. An open PR with `none` checks (no CI reported
 *  yet) stays in `active` to avoid flicker into the "Your turn" group before CI registers
 *  as pending — UNLESS the repo has no CI at all (`g.noCi`, GitHub + zero workflows), where
 *  `none` is terminal and the PR is handed off like a green one. The groups render top→bottom as
 *  active → reviewerRunning → reworkRunning →
 *  ciRunning → ciFailed → needsRework → branchProtectionBlocked → waitingOnReviewer → waitingOnMerger →
 *  draftAwaitingSignoff → awaitingMerge → ready → merging → merged → shelved (Herd.svelte's template
 *  order, mirrored by herd-keynav's railOrder via flattenByStage), tracking the session
 *  lifecycle. `isReviewing` is injected so this stays a pure function (the caller wires it to
 *  the reviews store). */
type Stage =
  | "shelved"
  | "merged"
  | "merging"
  | "ready"
  | "reviewerRunning"
  | "reworkRunning"
  | "needsRework"
  | "branchProtectionBlocked"
  | "ciRunning"
  | "ciFailed"
  | "draftAwaitingSignoff"
  | "waitingOnReviewer"
  | "waitingOnMerger"
  | "awaitingMerge"
  | "active";

/** The lifecycle stage `stageOf` classifies a session into (exported under a name that can't be
 *  confused with stage.ts's pipeline `Stage`). */
export type LifecycleStage = Stage;

/** The herd rail's list filter: everything, only sessions awaiting the operator, or the
 *  Done lens (archived/finished sessions). "done" is NOT a live-list filter — the page swaps
 *  in a dedicated panel and shownSessions falls through to the live set for it. */
export type HerdFilter = "all" | "ready" | "done" | "owed" | "next";

/** Lifecycle stages the "ready" lens hides: the session is NOT awaiting the operator.
 *  A PR with CI still in flight (`ciRunning`) is awaiting CI, a green PR handed off to a
 *  foreign reviewer/merger (`waitingOnReviewer`/`waitingOnMerger`) is waiting on someone
 *  else, and a PR a launched merge train or the merge queue is carrying (`merging`) is out
 *  of your hands — none is "your turn", so the Ready lens drops them (the All lens still shows them).
 *  `ciFailed` is NOT hidden — a failed CI run is back in your court. Draft-awaiting-signoff
 *  stays too: it awaits the operator's own sign-off. */
const NOT_YOUR_TURN: ReadonlySet<Stage> = new Set([
  "shelved",
  "ciRunning",
  "waitingOnReviewer",
  "waitingOnMerger",
  "merging",
]);

/** The sessions the rail actually lists under `filter` — "ready" keeps only sessions
 *  awaiting the operator (not running, not under review, and not handed off to another
 *  party or mid-merge-train — see NOT_YOUR_TURN). A clean terminal is always kept: it is the
 *  operator's own shell, and a machine on an older build still reports it as running.
 *  Single source of truth shared by Herd.svelte's list and herd-keynav's
 *  rail order, so keyboard navigation can never land on a row the rail isn't showing. Goes
 *  through `displayStatus` (a working-while-blocked session is actually mid-turn, so it is
 *  NOT awaiting the operator), and so is a background-busy one (resting but its claude still
 *  runs a non-server background shell, e.g. a `git push` in its pre-push gates). A session in
 *  `slotWaiting` (queued or offered a heavy-check slot, see `slotWaitingIds`) is dropped too:
 *  Shepherd steers it when its turn comes. A session in `operatorRequests` (its agent waits on
 *  the operator's answer, see store.operatorRequestIds) is kept over all of that unless shelved.
 *  `git`/`now` drive the stage check for the not-your-turn
 *  exclusion; both default empty/now so legacy 4-arg callers keep today's behavior (no git
 *  → no CI checks, no handoff, `mergingSince: null` → no session resolves to an excluded
 *  stage). */
export function shownSessions(
  sessions: Session[],
  filter: HerdFilter,
  inReview: (id: string) => boolean,
  workingBlocked: Record<string, boolean> = {},
  git: Record<string, GitState> = {},
  now: number = Date.now(),
  backgroundBusy: Record<string, boolean> = {},
  slotWaiting: ReadonlySet<string> = new Set(),
  operatorRequests: ReadonlySet<string> = new Set(),
): Session[] {
  if (filter === "ready")
    return sessions.filter(
      (s) =>
        s.terminal === true ||
        (operatorRequests.has(s.id) && !s.shelved) ||
        (displayStatus(s, workingBlocked, backgroundBusy) !== "running" &&
          !inReview(s.id) &&
          !slotWaiting.has(s.id) &&
          !NOT_YOUR_TURN.has(stageOf(s, git[s.id], inReview, () => false, now))),
    );
  // Owed + Up Next are panel-only lenses (a dedicated panel, no session list).
  if (filter === "owed" || filter === "next") return [];
  return sessions;
}

/** Each mirrored session's PR state as its machine reports it (#3055), keyed like the store's
 *  `git` map so the partition reads both alike. View-only: never merged into the store's map. */
export function mirroredGit(mirrored: readonly Session[]): Record<string, GitState> {
  return Object.fromEntries(mirrored.flatMap((s) => (s.git ? [[s.id, s.git]] : [])));
}

/** The mirrored sessions (#3055) the rail lists under `filter` — the same lens as a local
 *  session's, with the PR state their machine reports. The flags the machines do not mirror
 *  (working-while-blocked, background-busy) read as unset. */
export function shownMirrored(
  mirrored: Session[],
  filter: HerdFilter,
  inReview: (id: string) => boolean,
  now: number = Date.now(),
  slotWaiting: ReadonlySet<string> = new Set(),
): Session[] {
  return shownSessions(mirrored, filter, inReview, {}, mirroredGit(mirrored), now, {}, slotWaiting);
}

/** The lifecycle partition's input with mirrored sessions joined in (#3055): the local `rest`
 *  (what epic and experiment grouping left) with the mirrored ones epic grouping left
 *  interleaved by start time, the local order kept; and the PR map extended by theirs. Mirrored
 *  sessions skip experiment grouping (experiments are this Shepherd's own); epic grouping keeps
 *  only those the drain sent for an epic child. Shared by Herd.svelte and herd-keynav so render
 *  and nav cannot drift. */
export function joinMirrored(
  rest: Session[],
  git: Record<string, GitState>,
  mirrored: Session[],
): { sessions: Session[]; git: Record<string, GitState> } {
  if (mirrored.length === 0) return { sessions: rest, git };
  const byStart = [...mirrored].sort((a, b) => a.createdAt - b.createdAt);
  const sessions: Session[] = [];
  let next = 0;
  for (const s of rest) {
    while (next < byStart.length && byStart[next].createdAt < s.createdAt)
      sessions.push(byStart[next++]);
    sessions.push(s);
  }
  sessions.push(...byStart.slice(next));
  return { sessions, git: { ...git, ...mirroredGit(mirrored) } };
}

/** Terminal / in-flight stages that win before the green-idle handoff decision, or null
 *  when none apply (the session is then either active or handed off). Split out of stageOf
 *  to keep each branch-set small. */
function terminalStage(
  s: Session,
  g: GitState | undefined,
  isReviewing: (id: string) => boolean,
  isReworkRunning: (session: Session) => boolean,
  now: number,
): Stage | null {
  if (s.shelved) return "shelved";
  if (g?.state === "merged") return "merged";
  if (isMerging(s, now) || inMergeQueue(g)) return "merging";
  const idleOpenCleared = isIdleOpenCleared(s, g, isReviewing, isReworkRunning);
  if (idleOpenCleared && g.reviewBlock) return "needsRework";
  if (idleOpenCleared && !g.reviewBlock && g.mergeStateStatus === "blocked")
    return "branchProtectionBlocked";
  if (s.readyToMerge) return "ready";
  if (isReviewing(s.id)) return "reviewerRunning";
  if (isReworkRunning(s)) return "reworkRunning";
  if (g?.state === "open" && g.checks === "pending") return "ciRunning";
  if (g?.state === "open" && g.checks === "failure") return "ciFailed";
  return null;
}

function isIdleOpenCleared(
  s: Session,
  g: GitState | undefined,
  isReviewing: (id: string) => boolean,
  isReworkRunning: (session: Session) => boolean,
): g is GitState & { state: "open" } {
  return (
    g?.state === "open" &&
    checksCleared(g.checks, g.noCi) &&
    s.status !== "running" &&
    s.status !== "blocked" &&
    !isReviewing(s.id) &&
    !isReworkRunning(s)
  );
}

/** Bucket a green, idle (handed-off) PR: a draft awaits sign-off; otherwise a foreign
 *  reviewer/merger named in `git.handoff` routes to its waiting group, else it's the
 *  operator's turn (`awaitingMerge`). */
function handoffStage(g: GitState): Stage {
  if (g.isDraft) return "draftAwaitingSignoff";
  if (g.handoff === "reviewer") return "waitingOnReviewer";
  if (g.handoff === "merger") return "waitingOnMerger";
  return "awaitingMerge";
}

/** Classify ONE session into its lifecycle stage (first-match precedence). Pure + flat so
 *  partitionSessions stays a trivial loop. Exported for the Herd flow view (herd-flow.ts), which
 *  maps these stages onto its columns rather than classifying again. */
export function stageOf(
  s: Session,
  g: GitState | undefined,
  isReviewing: (id: string) => boolean,
  isReworkRunning: (session: Session) => boolean,
  now: number,
): Stage {
  const terminal = terminalStage(s, g, isReviewing, isReworkRunning, now);
  if (terminal) return terminal;
  // Raw status by design: a working-while-blocked session (display "running") is raw
  // "blocked" — both are excluded from greenIdle, so that flag can't change the partition.
  // A background-busy session is raw idle/done and CAN land in a handoff stage here; the
  // Ready lens rejects it via displayStatus in shownSessions before the stage matters (same
  // as the server's isReadyForNotify), so neither flag needs threading through.
  const greenIdle =
    g?.state === "open" &&
    checksCleared(g.checks, g.noCi) &&
    s.status !== "running" &&
    s.status !== "blocked";
  return greenIdle ? handoffStage(g) : "active";
}

/** True when the session's stage is a green PR waiting on the operator's merge: auto-detected
 *  (`awaitingMerge`) or operator-flagged (`ready`). The stage half of the global Merge status
 *  (herd-status.ts adds the resting-status half). */
export function isMergeStage(
  s: Session,
  g: GitState | undefined,
  isReviewing: (id: string) => boolean,
  isReworkRunning: (session: Session) => boolean,
  now: number,
): boolean {
  const stage = stageOf(s, g, isReviewing, isReworkRunning, now);
  return stage === "awaitingMerge" || stage === "ready";
}

/** The canonical top→bottom lifecycle stage order of Herd.svelte's template (active
 *  first, merged last). Single source of truth for stage ordering: `flattenByStage`
 *  here (used by both the render and herd-keynav's `railOrder`) derives from it, so the
 *  render and the keyboard-nav rail can never drift on order. Module-local: consumers go
 *  through `flattenByStage` rather than importing the order array directly. */
const STAGE_ORDER = [
  "active",
  "reviewerRunning",
  "reworkRunning",
  "ciRunning",
  "ciFailed",
  "needsRework",
  "branchProtectionBlocked",
  "waitingOnReviewer",
  "waitingOnMerger",
  "draftAwaitingSignoff",
  "awaitingMerge",
  "ready",
  "merging",
  "merged",
  "shelved",
] as const satisfies readonly Stage[];

/** The hyphenated group key each lifecycle stage renders under — the `key` of
 *  Herd.svelte's `partitionGroups` entries and the value the desktop collapse state
 *  (`collapsedStages`) and group-toggle callbacks speak. Single source of truth:
 *  Herd.svelte, `flattenByStage`'s collapse skip, and herd-keynav's locator all read
 *  from here, so a renamed key can never drift between render, state, and keynav. */
export const GROUP_KEY_BY_STAGE = {
  active: "active",
  ciRunning: "ci-running",
  ciFailed: "ci-failed",
  reviewerRunning: "reviewer-running",
  reworkRunning: "rework-running",
  needsRework: "needs-rework",
  branchProtectionBlocked: "branch-protection-blocked",
  waitingOnReviewer: "waiting-reviewer",
  waitingOnMerger: "waiting-merger",
  draftAwaitingSignoff: "draft-signoff",
  awaitingMerge: "awaiting-merge",
  ready: "ready",
  merging: "merging",
  merged: "merged",
  shelved: "shelved",
} as const satisfies Record<Stage, string>;

/** Flatten a partitionSessions result into a single list in STAGE_ORDER. Stages whose
 *  group key (per GROUP_KEY_BY_STAGE) is in `collapsedGroupKeys` contribute nothing —
 *  the desktop lifecycle collapse hides exactly those rows, and keynav's rail order
 *  must skip what the rail doesn't render. Defaults to no skips for existing callers. */
export function flattenByStage(
  p: ReturnType<typeof partitionSessions>,
  collapsedGroupKeys: ReadonlySet<string> = new Set(),
): Session[] {
  return STAGE_ORDER.flatMap((stage) =>
    collapsedGroupKeys.has(GROUP_KEY_BY_STAGE[stage]) ? [] : p[stage],
  );
}

export function partitionSessions(
  sessions: Session[],
  git: Record<string, GitState>,
  isReviewing: (id: string) => boolean,
  isReworkRunning: (session: Session) => boolean,
  now: number = Date.now(),
): {
  active: Session[];
  ciRunning: Session[];
  ciFailed: Session[];
  reviewerRunning: Session[];
  reworkRunning: Session[];
  needsRework: Session[];
  branchProtectionBlocked: Session[];
  draftAwaitingSignoff: Session[];
  waitingOnReviewer: Session[];
  waitingOnMerger: Session[];
  awaitingMerge: Session[];
  merging: Session[];
  ready: Session[];
  merged: Session[];
  shelved: Session[];
} {
  const groups: Record<Stage, Session[]> = {
    active: [],
    ciRunning: [],
    ciFailed: [],
    reviewerRunning: [],
    reworkRunning: [],
    needsRework: [],
    branchProtectionBlocked: [],
    draftAwaitingSignoff: [],
    waitingOnReviewer: [],
    waitingOnMerger: [],
    awaitingMerge: [],
    merging: [],
    ready: [],
    merged: [],
    shelved: [],
  };
  for (const s of sessions) {
    groups[stageOf(s, git[s.id], isReviewing, isReworkRunning, now)].push(s);
  }
  return groups;
}
