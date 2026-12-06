import { beforeEach, describe, expect, it } from "vitest";
import { toasts } from "./toasts.svelte";
import { m } from "./paraglide/messages";
import { reportSteerHold, steerHoldMessage } from "./steer-hold";

describe("steerHoldMessage", () => {
  it("names the reason for each plan-gate hold", () => {
    expect(steerHoldMessage({ gate: "plan", reason: "reviewing" })).toBe(m.steer_hold_reviewing());
    expect(steerHoldMessage({ gate: "plan", reason: "review_error" })).toBe(
      m.steer_hold_review_error(),
    );
    expect(steerHoldMessage({ gate: "plan", reason: "awaiting_go" })).toBe(
      m.steer_hold_awaiting_go(),
    );
    expect(steerHoldMessage({ gate: "plan", reason: "not_reviewed" })).toBe(
      m.steer_hold_not_reviewed(),
    );
  });

  it("carries round, cap and findings for requested changes", () => {
    const text = steerHoldMessage({
      gate: "plan",
      reason: "changes_requested",
      round: 2,
      cap: 3,
      findings: 4,
      summary: "add tests",
    });
    expect(text).toBe(m.steer_hold_changes({ round: 2, cap: 3, findings: 4 }));
    expect(text).toContain("2/3");
  });
});

describe("reportSteerHold", () => {
  beforeEach(() => {
    toasts.items = [];
  });

  it("stays silent when nothing holds the session", () => {
    reportSteerHold("s1", null);
    expect(toasts.items).toEqual([]);
  });

  it("toasts the hold once per session", () => {
    reportSteerHold("s1", { gate: "plan", reason: "reviewing" });
    reportSteerHold("s1", { gate: "plan", reason: "awaiting_go" });
    expect(toasts.items).toHaveLength(1);
    expect(toasts.items[0]).toMatchObject({
      key: "steer-hold:s1",
      text: m.steer_hold_awaiting_go(),
    });
  });
});
