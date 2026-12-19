import { describe, expect, it } from "vitest";
import type { StuckCategory } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { candidateText, categoryLabel, duration, errorDetail, sortCategories } from "./stuck";

const cat = (key: string, over: Partial<StuckCategory> = {}): StuckCategory => ({
  key,
  source: "block",
  label: null,
  automation: null,
  count: 1,
  sessions: 1,
  waitMeasured: 0,
  waitTotalMs: null,
  waitMedianMs: null,
  examples: [],
  ...over,
});

describe("stuck lens helpers", () => {
  it("localizes fixed keys and passes helper labels and candidates through", () => {
    expect(categoryLabel(cat("permission"))).toBe(m.usage_stuck_cat_permission());
    expect(categoryLabel(cat("steer:other"))).toBe(m.usage_stuck_cat_steer_other());
    expect(categoryLabel(cat("steer:0", { label: "Nudges" }))).toBe("Nudges");
    expect(candidateText(cat("plan"))).toBe(m.usage_stuck_candidate_plan());
    expect(candidateText(cat("steer:0", { automation: "Autopilot" }))).toBe("Autopilot");
    // A steer group the helper gave no candidate falls back to the generic steer one.
    expect(candidateText(cat("steer:1"))).toBe(m.usage_stuck_candidate_steer());
  });

  it("formats waits compactly, em dash when unmeasured", () => {
    expect(duration(null)).toBe("—");
    expect(duration(10_000)).toBe("<1m");
    expect(duration(42 * 60_000)).toBe("42m");
    expect(duration(185 * 60_000)).toBe("3h 05m");
    expect(duration(52 * 3_600_000)).toBe("2d 4h");
  });

  it("sorts by wait with unmeasured categories last; count order is the server's", () => {
    const cats = [
      cat("a", { count: 5 }),
      cat("b", { count: 3, waitTotalMs: 1000 }),
      cat("c", { count: 2, waitTotalMs: 9000 }),
    ];
    expect(sortCategories(cats, "count")).toBe(cats);
    expect(sortCategories(cats, "wait").map((c) => c.key)).toEqual(["c", "b", "a"]);
  });

  it("strips the spawn-failed prefix from error details", () => {
    expect(errorDetail("spawn-failed: ENOENT")).toBe("ENOENT");
    expect(errorDetail("timeout")).toBe("timeout");
    expect(errorDetail(null)).toBeNull();
  });
});
