// DRIFT: keep in sync with ui/src/lib/components/herd-partition.ts (stageOf/shownSessions ready filter)
// + ui/src/lib/display-status.ts (backgroundBusy: server-side first; the UI port follows)
// Intentional delta vs the UI: `merged` is also excluded from isReadyForNotify (terminal ≠ your turn).
// Second delta: the UI's Ready lens always lists a clean terminal (`s.terminal`), but it never
// notifies — ReadyNotifier filters clean terminals out before this predicate runs.
// Third delta: the UI's Ready lens and displayStatus treat a running session with an open operator
// request (login, gh permission, shared repo) as the operator's turn; here it stays "running".
import type { Session, SessionStatus } from "./types";
import type { GitState } from "./forge/types";
import { inMergeQueue, isMerging } from "./attention-core";
import { checksCleared } from "./checks-gate";

/** Display-side session status — port of ui/src/lib/display-status.ts.
 *  Two ephemeral server flags upgrade a session to the full working treatment ("running"):
 *  - workingBlocked: herdr reports "blocked" but the agent is still working — upgrades
 *    blocked only.
 *  - backgroundBusy: the session rests (idle/done) while its claude still runs a non-server
 *    background shell (e.g. `git push` running pre-push gates) — upgrades idle/done only.
 *  Each flag is inert on any other status, so a stale entry never mis-renders. */
function displayStatus(
  s: Pick<Session, "id" | "status">,
  workingBlocked: Record<string, boolean>,
  backgroundBusy: Record<string, boolean>,
): SessionStatus {
  if (s.status === "blocked" && workingBlocked[s.id]) return "running";
  const resting = s.status === "idle" || s.status === "done";
  return resting && backgroundBusy[s.id] ? "running" : s.status;
}

/** Lifecycle stage of a session — mirrors herd-partition.ts's Stage type. */
type Stage =
  | "merged"
  | "merging"
  | "ready"
  | "reviewerRunning"
  | "ciRunning"
  | "ciFailed"
  | "draftAwaitingSignoff"
  | "waitingOnReviewer"
  | "waitingOnMerger"
  | "awaitingMerge"
  | "active";

/** Terminal / in-flight stages that win before the green-idle handoff decision, or null
 *  when none apply. Port of herd-partition.ts's terminalStage. */
function terminalStage(
  s: Session,
  g: GitState | undefined,
  isReviewing: (id: string) => boolean,
  now: number,
): Stage | null {
  if (g?.state === "merged") return "merged";
  if (isMerging(s, now) || inMergeQueue(g)) return "merging";
  if (s.readyToMerge) return "ready";
  if (isReviewing(s.id)) return "reviewerRunning";
  if (g?.state === "open" && g.checks === "pending") return "ciRunning";
  if (g?.state === "open" && g.checks === "failure") return "ciFailed";
  return null;
}

/** Bucket a green, idle (handed-off) PR. Port of herd-partition.ts's handoffStage. */
function handoffStage(g: GitState): Stage {
  if (g.isDraft) return "draftAwaitingSignoff";
  if (g.handoff === "reviewer") return "waitingOnReviewer";
  if (g.handoff === "merger") return "waitingOnMerger";
  return "awaitingMerge";
}

/** Classify one session into its lifecycle stage (first-match precedence).
 *  Port of herd-partition.ts's stageOf.
 *  Precedence: merged > merging > ready > reviewerRunning > ciRunning > ciFailed >
 *  (greenIdle → draftAwaitingSignoff | waitingOnReviewer | waitingOnMerger | awaitingMerge) > active. */
function stageOf(
  s: Session,
  g: GitState | undefined,
  isReviewing: (id: string) => boolean,
  now: number,
): Stage {
  const terminal = terminalStage(s, g, isReviewing, now);
  if (terminal) return terminal;
  // Raw status by design: a working-while-blocked session (display "running") is raw
  // "blocked" — both are excluded from greenIdle, so that flag can't change the partition.
  // A background-busy session is raw idle/done and CAN land in a handoff stage here, but
  // every consumer rejects display-"running" before the stage matters (isReadyForNotify
  // below), so neither flag needs threading through.
  const greenIdle =
    g?.state === "open" &&
    checksCleared(g.checks, g.noCi ?? false) &&
    s.status !== "running" &&
    s.status !== "blocked";
  return greenIdle ? handoffStage(g) : "active";
}

/** Stages the "ready" lens hides — the session is NOT awaiting the operator.
 *  Delta from NOT_YOUR_TURN in herd-partition.ts: also excludes `merged`
 *  (terminal ≠ your turn) for the push-notification evaluator. */
const NOT_NOTIFY: ReadonlySet<Stage> = new Set([
  "ciRunning",
  "waitingOnReviewer",
  "waitingOnMerger",
  "merging",
  "merged", // intentional delta: terminal stage excluded from push notify
]);

/** Ready-for-notify predicate. Equivalent to the UI's shownSessions(filter="ready") filter:
 *  displayStatus !== "running" && !isReviewing(s.id) && !slotWaiting(s.id) && stage ∉ NOT_NOTIFY.
 *  slotWaiting = queued or offered a heavy-check slot (HeavySlotService.waiting): Shepherd steers
 *  the session when its turn comes, so it is not the operator's turn.
 *  displayStatus folds in both workingBlocked and backgroundBusy (see displayStatus).
 *  Intentional delta vs the UI's NOT_YOUR_TURN: also excludes `merged`. */
export function isReadyForNotify(
  s: Session,
  git: GitState | undefined,
  isReviewing: (id: string) => boolean,
  workingBlocked: Record<string, boolean>,
  backgroundBusy: Record<string, boolean>,
  now: number,
  slotWaiting: (id: string) => boolean = () => false,
): boolean {
  if (displayStatus(s, workingBlocked, backgroundBusy) === "running") return false;
  if (isReviewing(s.id)) return false;
  if (slotWaiting(s.id)) return false;
  const stage = stageOf(s, git, isReviewing, now);
  return !NOT_NOTIFY.has(stage);
}
