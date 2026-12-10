import { expect, test } from "bun:test";
import {
  compareArms,
  pathBreakdown,
  proportionDiff,
  ratioOfGeomeans,
  renderTable,
  summarizeArm,
  welchDiff,
  type ExperimentSessionRow,
} from "../scripts/experiment-report-core";

const row = (over: Partial<ExperimentSessionRow>): ExperimentSessionRow => ({
  sessionId: "s",
  arm: "control",
  path: "plan-gate",
  units: 4,
  execUnits: null,
  reviewerTokens: 1000,
  criticRuns: 1,
  criticErrors: 0,
  planReviewRuns: 1,
  planReviewErrors: 0,
  reviews: 1,
  changesRequested: 0,
  firstVerdict: "clean",
  planGateRounds: 1,
  prOpened: true,
  minutesToPr: 30,
  firstCi: "success",
  merged: true,
  ...over,
});

test("summarizeArm: cost over archived sessions, quality over PR sessions", () => {
  const s = summarizeArm([
    row({ units: 2, reviews: 2, changesRequested: 1, firstVerdict: "changes_requested" }),
    row({ units: 8, firstCi: "failure", merged: false, criticErrors: 1 }),
    row({
      units: null,
      prOpened: false,
      reviews: 0,
      firstVerdict: null,
      firstCi: null,
      criticRuns: 0,
      planReviewRuns: 2,
      planReviewErrors: 1,
    }),
  ]);
  expect(s.n).toBe(3);
  expect(s.withPr).toBe(2);
  expect(s.costN).toBe(2);
  expect(s.unitsGeomean).toBeCloseTo(4);
  expect(s.unitsMean).toBe(5);
  expect(s.criticRounds).toBe(1.5);
  expect(s.firstVerdictChanges).toEqual({ hits: 1, of: 2 });
  expect(s.changesShare).toEqual({ hits: 1, of: 3 });
  expect(s.ciRed).toEqual({ hits: 1, of: 2 });
  expect(s.merged).toEqual({ hits: 1, of: 2 });
  expect(s.minutesToPrMedian).toBe(30);
  expect(s.criticErrors).toEqual({ hits: 1, of: 2 });
  expect(s.planReviewErrors).toEqual({ hits: 1, of: 4 });
});

test("welchDiff and ratioOfGeomeans on fixed samples", () => {
  const d = welchDiff([1, 2, 3], [3, 4, 5])!;
  expect(d.estimate).toBe(2);
  // se = sqrt(1/3 + 1/3)
  expect(d.high - d.estimate).toBeCloseTo(1.96 * Math.sqrt(2 / 3));
  expect(welchDiff([1], [2, 3])).toBeNull();
  const r = ratioOfGeomeans([2, 2, 2.0001], [1, 1, 1.0001])!;
  expect(r.estimate).toBeCloseTo(0.5, 3);
});

test("proportionDiff is a Wald interval and empty arms give null", () => {
  const d = proportionDiff({ hits: 25, of: 100 }, { hits: 35, of: 100 })!;
  expect(d.estimate).toBeCloseTo(0.1);
  const se = Math.sqrt((0.25 * 0.75) / 100 + (0.35 * 0.65) / 100);
  expect(d.low).toBeCloseTo(0.1 - 1.96 * se);
  expect(proportionDiff({ hits: 0, of: 0 }, { hits: 1, of: 2 })).toBeNull();
});

test("compareArms lays out every metric and splits by arm", () => {
  const rows = [
    row({ arm: "control", units: 4 }),
    row({ arm: "control", units: 6 }),
    row({ arm: "treatment", units: 3, firstCi: "failure" }),
    row({ arm: "treatment", units: 3.5 }),
  ];
  const table = compareArms(rows);
  const byMetric = Object.fromEntries(table.map((m) => [m.metric, m]));
  expect(byMetric["sessions enrolled"]).toMatchObject({ control: "2", treatment: "2" });
  expect(byMetric["first CI red"]!.treatment).toBe("50.0% (1/2)");
  expect(table.find((m) => m.metric.startsWith("task cost-units, geomean"))!.diff).toMatch(/^×0\./);
  expect(table.find((m) => m.metric.startsWith("exec-phase"))!.diff).toBe("–");
  expect(pathBreakdown(rows).map((r) => r.slice(0, 3))).toEqual([
    ["plan-gate", "control", "2"],
    ["plan-gate", "treatment", "2"],
  ]);
});

test("compareArms with no rows renders dashes, never NaN", () => {
  const cells = compareArms([]).flatMap((m) => [m.control, m.treatment, m.diff]);
  expect(cells.join(" ")).not.toContain("NaN");
});

test("renderTable: markdown and aligned plain text", () => {
  expect(renderTable(["a", "b"], [["1", "22"]], true)).toBe("| a | b |\n| --- | --- |\n| 1 | 22 |");
  expect(renderTable(["a", "b"], [["1", "22"]], false)).toBe("a  b \n-  --\n1  22");
});
