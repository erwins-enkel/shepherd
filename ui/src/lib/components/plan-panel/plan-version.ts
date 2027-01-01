import type { PlanGate, PlanSnapshot, Session } from "#lib/types.js";

/** One finished read of a session's live plan file, with what it was read for. */
export interface PlanRead {
  sessionId: string;
  /** `planHash` of the gate at that time, null without one: a later verdict makes the read stale. */
  gateHash: string | null;
  result: PlanSnapshot | "missing" | "failed";
}

/** The plan on screen. Go releases exactly the one with this `hash` (#4814). */
export interface ShownPlan {
  /** `reviewed`: what the reviewer read. `changed`: the live file, edited since the approval.
   *  `draft`: the live file before any review. `none`: nothing to show, or not known yet. */
  state: "reviewed" | "changed" | "draft" | "none";
  text: string;
  hash: string | null;
  /** How the read of the live file stands; `unread` when it isn't wanted (`readsLivePlan`). */
  live: "unread" | "loading" | "loaded" | "missing" | "failed";
  /** The gate, with `livePlanHash` as fresh as the read. */
  gate: PlanGate | undefined;
}

/** Whether the live plan is worth reading: Go starts it, or nothing is reviewed yet. */
export function readsLivePlan(
  session: Pick<Session, "planPhase" | "status">,
  gate: PlanGate | undefined,
): boolean {
  return (
    session.planPhase === "planning" && session.status !== "archived" && (!gate || gate.approved)
  );
}

/** Which plan to show. Nothing while the read is pending, so the text can't change under the reader
 *  when it arrives. A missing or failed read falls back to the reviewed text and its hash: a Go sent
 *  from there is refused by the server when the file has changed. */
export function shownPlan(
  session: Pick<Session, "id" | "planPhase" | "status">,
  gate: PlanGate | undefined,
  read: PlanRead | null,
): ShownPlan {
  const result = currentRead(session, gate, read);
  const live = typeof result === "string" ? result : "loaded";
  const file = typeof result === "object" ? result : null;
  if (!gate || live === "loading")
    return file
      ? { state: "draft", text: file.plan, hash: file.planHash, live, gate }
      : { state: "none", text: "", hash: null, live, gate };
  const fresh = file ? { ...gate, livePlanHash: file.planHash } : gate;
  return file && file.planHash !== gate.planHash
    ? { state: "changed", text: file.plan, hash: file.planHash, live, gate: fresh }
    : { state: "reviewed", text: gate.plan, hash: gate.planHash, live, gate: fresh };
}

/** The read's result, `loading` unless it belongs to this session and verdict. */
function currentRead(
  session: Pick<Session, "id" | "planPhase" | "status">,
  gate: PlanGate | undefined,
  read: PlanRead | null,
): PlanRead["result"] | "unread" | "loading" {
  if (!readsLivePlan(session, gate)) return "unread";
  const same = read?.sessionId === session.id && read.gateHash === (gate?.planHash ?? null);
  return same ? read.result : "loading";
}
