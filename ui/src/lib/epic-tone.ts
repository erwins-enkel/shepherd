import type { EpicChild, EpicChildState, Session, SessionStatus } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";

// How an epic child's standing reads everywhere it is shown (list row, flow graph, task list,
// progress bar, context menu): one tone per child, one hue per tone. The hues are the Herd flow's
// (herd-flow/labels.ts STAGE_HUE) through the shared --status-* tokens, so a merged or in-review
// child has the same color in both views.

export type EpicTone = "merged" | "running" | "review" | "stuck" | "ready" | "next" | "waiting";

/** Every tone, in the order the flow graph's legend and progress bar show them. */
export const EPIC_TONES: readonly EpicTone[] = [
  "merged",
  "running",
  "review",
  "stuck",
  "ready",
  "next",
  "waiting",
];

/** Each tone's hue for fills and edges. `next` shares amber with the running task it hangs on and
 *  is told apart by its outline. */
export const EPIC_TONE_HUE: Record<EpicTone, string> = {
  merged: "var(--status-merged)",
  running: "var(--status-running)",
  review: "var(--status-review)",
  stuck: "var(--status-blocked)",
  ready: "var(--color-green)",
  next: "var(--status-running)",
  waiting: "var(--color-line-bright)",
};

/** Each tone's hue for glyphs and small text: the two quiet fills need a more legible one. */
export const EPIC_TONE_INK: Record<EpicTone, string> = {
  ...EPIC_TONE_HUE,
  merged: "var(--status-merged-ink)",
  waiting: "var(--color-muted)",
};

/** A session from the store, by id. `displayStatus` is the status the herd renders it with. */
export type EpicSessionLookup = (
  id: string,
) => { session: Pick<Session, "status">; displayStatus?: SessionStatus } | null;

type ToneChild = Pick<EpicChild, "state" | "blockedBy" | "sessionId" | "elsewhere">;
type ToneSibling = Pick<EpicChild, "number" | "state">;

/** The session working the child: here, or its mirrored session on the machine the drain sent it
 *  to once that machine confirmed the start; null otherwise. */
export function childSessionId(child: Pick<EpicChild, "sessionId" | "elsewhere">): string | null {
  return child.sessionId ?? child.elsewhere?.sessionId ?? null;
}

/** The child's blockers that aren't merged yet. A blocker outside the epic (not a sibling)
 *  counts as open — the record carries no state for it. */
export function openBlockers(
  child: Pick<EpicChild, "blockedBy">,
  siblings: readonly ToneSibling[],
): number[] {
  return child.blockedBy.filter((b) => siblings.find((s) => s.number === b)?.state !== "merged");
}

function inFlight(state: EpicChildState | undefined): boolean {
  return state === "running" || state === "in-review";
}

/** Blocked, but every open blocker is already being worked on. */
function isNext(child: ToneChild, siblings: readonly ToneSibling[]): boolean {
  const open = openBlockers(child, siblings);
  return (
    open.length > 0 && open.every((b) => inFlight(siblings.find((s) => s.number === b)?.state))
  );
}

export function epicTone(
  child: ToneChild,
  siblings: readonly ToneSibling[],
  sessionInfo?: EpicSessionLookup,
): EpicTone {
  if (inFlight(child.state)) {
    const id = childSessionId(child);
    const info = id ? sessionInfo?.(id) : null;
    if (info && (info.displayStatus ?? info.session.status) === "blocked") return "stuck";
    return child.state === "running" ? "running" : "review";
  }
  if (child.state === "blocked") return isNext(child, siblings) ? "next" : "waiting";
  return child.state === "merged" ? "merged" : "ready";
}

/** What the child's row says: its state, except that a stopped session names the operator and a
 *  blocked child names the blockers it still waits on. */
export function epicToneLabel(
  child: ToneChild,
  siblings: readonly ToneSibling[],
  sessionInfo?: EpicSessionLookup,
): string {
  switch (epicTone(child, siblings, sessionInfo)) {
    case "merged":
      return m.epic_state_merged();
    case "running":
      return m.epic_state_running();
    case "review":
      return m.epic_state_in_review();
    case "stuck":
      return m.epic_state_needs_you();
    case "ready":
      return m.epic_state_ready();
    default: {
      const open = openBlockers(child, siblings);
      return open.length
        ? m.epic_state_waits_on({ deps: open.map((n) => `#${n}`).join(", ") })
        : m.epic_state_blocked();
    }
  }
}
