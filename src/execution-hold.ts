import type { ExecutionHold, PlanGate, Session } from "./types";

/**
 * Whether the plan gate still holds a session out of execution, and why (#4311). A steer or resume
 * answers 200 once its text or agent landed; this is the part of the answer that says whether the
 * session may now actually build. Null when the session is not in the planning phase.
 */
export function planExecutionHold(
  session: Pick<Session, "planPhase"> | null | undefined,
  gate: PlanGate | null | undefined,
  reviewing: boolean,
): ExecutionHold | null {
  if (session?.planPhase !== "planning") return null;
  if (reviewing) return { gate: "plan", reason: "reviewing" };
  if (!gate) return { gate: "plan", reason: "not_reviewed" };
  if (gate.approved) return { gate: "plan", reason: "awaiting_go" };
  if (gate.decision === "changes_requested")
    return {
      gate: "plan",
      reason: "changes_requested",
      round: gate.round,
      cap: gate.cap,
      findings: gate.findings.length,
      summary: gate.summary,
    };
  if (gate.decision === "error") return { gate: "plan", reason: "review_error" };
  // An approval withdrawn by a re-gate (#2224): the plan waits for its next review.
  return { gate: "plan", reason: "not_reviewed" };
}
