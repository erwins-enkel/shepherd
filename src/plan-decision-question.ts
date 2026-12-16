import type { VisualBlock } from "./visual-blocks";
import { bindPlanForms, type PlanReviewSnapshot } from "./plan-decision-store";
import type { PlanGate, Session } from "./types";

/** A reviewer can refer only to a numbered finding it was actually shown. */
export function repeatedPlanQuestion(
  raw: unknown,
  snapshot: PlanReviewSnapshot | undefined,
  previous: PlanGate | null,
  session: Session | null,
  gate: PlanGate,
): VisualBlock | null {
  if (
    !snapshot ||
    !previous ||
    !session ||
    session.auto ||
    session.planPhase !== "planning" ||
    !snapshot.identity.runId ||
    !snapshot.identity.windowId ||
    !previous.reviewIdentity?.reworkDelivered ||
    previous.reviewIdentity.runId !== snapshot.priorRunId ||
    previous.reviewIdentity.windowId !== snapshot.identity.windowId ||
    previous.decision !== "changes_requested" ||
    previous.round < 1 ||
    previous.round >= gate.cap ||
    previous.planHash === gate.planHash
  )
    return null;
  const choice = questionForFinding(raw, previous.findings, gate.findings);
  if (!choice) return null;
  return bindPlanForms(
    session.id,
    snapshot.identity.windowId,
    gate.planHash,
    [
      {
        id: "review-decision",
        type: "question-form",
        questions: [{ id: "decision", ...choice, kind: "single" }],
      },
    ],
    [],
    snapshot.identity.runId,
  ).blocks[0]!;
}

/** Accept a concrete choice only for a prior finding that still appears in the verdict. */
function questionForFinding(raw: unknown, prior: string[], current: string[]) {
  if (!raw || typeof raw !== "object") return null;
  const { priorFinding, prompt, options } = raw as Record<string, unknown>;
  if (
    typeof priorFinding !== "number" ||
    !Number.isInteger(priorFinding) ||
    priorFinding < 1 ||
    priorFinding > prior.length ||
    !current.includes(prior[priorFinding - 1]!) ||
    typeof prompt !== "string" ||
    !prompt.trim() ||
    !Array.isArray(options) ||
    options.length < 2 ||
    !options.every((o): o is string => typeof o === "string" && !!o.trim()) ||
    new Set(options.map((option) => option.trim())).size < 2
  )
    return null;
  return { prompt, options };
}
