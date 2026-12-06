import { describe, expect, it } from "bun:test";
import { planExecutionHold } from "../src/execution-hold";
import type { PlanGate } from "../src/types";

function gate(overrides: Partial<PlanGate> = {}): PlanGate {
  return {
    sessionId: "s1",
    planHash: "h1",
    decision: "changes_requested",
    summary: "missing tests",
    body: "body",
    findings: ["a", "b"],
    round: 2,
    cap: 5,
    approved: false,
    plan: "plan",
    updatedAt: 0,
    ...overrides,
  };
}

const planning = { planPhase: "planning" as const };

describe("planExecutionHold", () => {
  it("is null outside the planning phase", () => {
    expect(planExecutionHold({ planPhase: "executing" }, gate(), true)).toBeNull();
    expect(planExecutionHold({ planPhase: null }, gate(), false)).toBeNull();
    expect(planExecutionHold(null, gate(), false)).toBeNull();
  });

  it("reports a running review first", () => {
    expect(planExecutionHold(planning, gate(), true)).toEqual({
      gate: "plan",
      reason: "reviewing",
    });
  });

  it("reports a plan never reviewed", () => {
    expect(planExecutionHold(planning, null, false)).toEqual({
      gate: "plan",
      reason: "not_reviewed",
    });
  });

  it("carries round, cap, findings count and summary for requested changes", () => {
    expect(planExecutionHold(planning, gate(), false)).toEqual({
      gate: "plan",
      reason: "changes_requested",
      round: 2,
      cap: 5,
      findings: 2,
      summary: "missing tests",
    });
  });

  it("reports an approved plan still waiting for Go", () => {
    expect(
      planExecutionHold(planning, gate({ decision: "approved", approved: true }), false),
    ).toEqual({ gate: "plan", reason: "awaiting_go" });
  });

  it("reports a review without a verdict", () => {
    expect(planExecutionHold(planning, gate({ decision: "error" }), false)).toEqual({
      gate: "plan",
      reason: "review_error",
    });
  });

  it("treats a withdrawn approval as awaiting its next review", () => {
    expect(
      planExecutionHold(planning, gate({ decision: "approved", approved: false }), false),
    ).toEqual({ gate: "plan", reason: "not_reviewed" });
  });
});
