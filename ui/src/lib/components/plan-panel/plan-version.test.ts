import { describe, expect, it } from "vitest";
import type { PlanGate, Session } from "#lib/types.js";
import { readsLivePlan, shownPlan, type PlanRead } from "./plan-version";

const planning = { id: "s", planPhase: "planning", status: "idle" } as Session;
const approved = {
  sessionId: "s",
  planHash: "approved",
  plan: "# Approved",
  approved: true,
} as PlanGate;
const read = (result: PlanRead["result"], partial: Partial<PlanRead> = {}): PlanRead => ({
  sessionId: "s",
  gateHash: "approved",
  result,
  ...partial,
});
const edited = { plan: "# Edited", planHash: "edited", revision: null };

describe("shownPlan", () => {
  it("shows the live text of an approved plan that was edited", () => {
    const shown = shownPlan(planning, approved, read(edited));
    expect(shown).toMatchObject({ state: "changed", text: "# Edited", hash: "edited" });
    expect(shown.gate?.livePlanHash).toBe("edited");
  });

  it("shows the reviewed text when the file is unchanged, even if the gate still says edited", () => {
    const same = { plan: "# Approved\n", planHash: "approved", revision: 1 };
    const shown = shownPlan(planning, { ...approved, livePlanHash: "old-edit" }, read(same));
    expect(shown).toMatchObject({ state: "reviewed", text: "# Approved", hash: "approved" });
    expect(shown.gate?.livePlanHash).toBe("approved");
  });

  it.each([
    ["missing", read("missing")],
    ["failed", read("failed")],
  ] as const)("falls back to the reviewed text and hash (%s)", (live, last) => {
    expect(shownPlan(planning, approved, last)).toMatchObject({
      state: "reviewed",
      text: "# Approved",
      hash: "approved",
      live,
    });
  });

  it.each([
    ["none yet", null],
    ["an earlier verdict", read(edited, { gateHash: "earlier" })],
    ["no verdict", read(edited, { gateHash: null })],
    ["another session", read(edited, { sessionId: "other" })],
  ] as const)("shows nothing until its own read is in (last read: %s)", (_, last) => {
    expect(shownPlan(planning, approved, last)).toMatchObject({
      state: "none",
      hash: null,
      live: "loading",
    });
  });

  it("keeps the reviewed text once executing and for a plan that isn't approved", () => {
    const executing = { ...planning, planPhase: "executing" } as Session;
    expect(shownPlan(executing, approved, read(edited)).state).toBe("reviewed");
    expect(shownPlan(planning, { ...approved, approved: false }, read(edited)).state).toBe(
      "reviewed",
    );
  });

  it("shows a draft without a gate, and nothing without a plan", () => {
    const draft = read(edited, { gateHash: null });
    expect(shownPlan(planning, undefined, draft)).toMatchObject({ state: "draft", hash: "edited" });
    for (const last of [null, read("missing", { gateHash: null })])
      expect(shownPlan(planning, undefined, last)).toMatchObject({ state: "none", hash: null });
  });
});

describe("readsLivePlan", () => {
  it("reads only what Go would start or nobody has reviewed", () => {
    expect(readsLivePlan(planning, undefined)).toBe(true);
    expect(readsLivePlan(planning, approved)).toBe(true);
    expect(readsLivePlan(planning, { ...approved, approved: false })).toBe(false);
    expect(readsLivePlan({ ...planning, status: "archived" }, approved)).toBe(false);
    expect(readsLivePlan({ ...planning, planPhase: "executing" }, approved)).toBe(false);
  });
});
