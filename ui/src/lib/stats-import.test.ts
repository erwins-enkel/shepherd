import { describe, expect, it } from "vitest";
import { gainsByMonth, metricLabel, offerText } from "./stats-import";
import type { StatsImportReport } from "./types";

const row = (month: string, metric: string, before: number, after: number) => ({
  month,
  metric,
  before,
  after,
  entries: 1,
});

describe("stats import copy", () => {
  it("adds up what each month gains per metric family", () => {
    const months = [
      row("2026-05", "reviewer_spawn:review", 1, 4),
      row("2026-05", "reviewer_spawn:plan_gate", 0, 2),
      row("2026-06", "merged", 5, 6),
    ];
    expect(gainsByMonth({ months } as StatsImportReport)).toEqual([
      { month: "2026-05", gains: [{ family: "reviewer_spawn", added: 5 }] },
      { month: "2026-06", gains: [{ family: "merged", added: 1 }] },
    ]);
  });

  it("shows a metric it doesn't know under its own name", () => {
    expect(metricLabel("brand_new")).toBe("brand_new");
  });

  it("only promises missing days when they are certain", () => {
    const offer = { backupsFrom: "2026-05-31", statsFrom: "2026-07-03" };
    expect(offerText({ ...offer, certain: true })).toContain("Add the missing days?");
    expect(offerText({ ...offer, certain: false })).toContain("may hold");
  });
});
