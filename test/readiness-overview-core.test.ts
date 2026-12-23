import { expect, test } from "bun:test";
import type { GuardrailId, GuardrailSince } from "../src/readiness";
import {
  aggregateChecks,
  becomesCoreNext,
  beforeScore,
  checkTier,
  checksMarker,
  coveredChecks,
  isNewCheck,
  missingByTier,
  newVersions,
  renderReadinessIssue,
  tierChecks,
} from "../src/readiness-overview-core";

const SINCE = new Map<GuardrailId, GuardrailSince>([
  ["linter", "baseline"],
  ["ci", "baseline"],
  ["check_entrypoint", "2.11.0"],
  ["review_md", "2.11.0"],
]);
const check = (id: GuardrailId, weight: number, present: boolean) => ({
  id,
  weight,
  present,
  evidence: [],
});

test("a check stays new through patch releases and counts from the next minor or major", () => {
  for (const v of ["2.10.4", "2.11.0", "2.11.1"]) expect(isNewCheck("2.11.0", v)).toBe(true);
  for (const v of ["2.12.0", "3.0.0"]) expect(isNewCheck("2.11.0", v)).toBe(false);
  expect(isNewCheck("2.9.0", "2.10.0")).toBe(false); // numeric, not lexical
  expect(isNewCheck("baseline", "2.11.0")).toBe(false);
});

test("tiers: weight 8 is core once no longer new", () => {
  expect(checkTier(8, "2.11.0", "2.11.3")).toBe("new");
  expect(checkTier(8, "2.11.0", "2.12.0")).toBe("core");
  expect(checkTier(7, "baseline", "2.12.0")).toBe("smaller");
});

test("only a released new check is announced as core next release", () => {
  expect(becomesCoreNext(8, "2.11.0", "2.11.0")).toBe(true);
  expect(becomesCoreNext(8, "2.12.0", "2.11.0")).toBe(false); // on main, not released yet
  expect(becomesCoreNext(6, "2.11.0", "2.11.0")).toBe(false);
  expect(becomesCoreNext(8, "2.11.0", "2.12.0")).toBe(false);
});

test("before score drops exactly the new checks, and moves with the version", () => {
  const checks = [
    check("linter", 8, true),
    check("ci", 6, true),
    check("check_entrypoint", 8, false),
    check("review_md", 4, false),
  ];
  const now = tierChecks(checks, SINCE, "2.11.0");
  expect(beforeScore(now)).toBe(100);
  expect(missingByTier(now)).toEqual({
    core: [],
    smaller: [],
    new: ["check_entrypoint", "review_md"],
  });
  const next = tierChecks(checks, SINCE, "2.12.0");
  expect(beforeScore(next)).toBe(54); // 14 of 26
  expect(missingByTier(next)).toEqual({
    core: ["check_entrypoint"],
    smaller: ["review_md"],
    new: [],
  });
});

test("a guardrail without an introducing release throws instead of guessing", () => {
  expect(() => tierChecks([check("formatter", 8, false)], SINCE, "2.11.0")).toThrow("formatter");
});

test("aggregation counts applicable and missing repos per check", () => {
  const a = tierChecks([check("linter", 8, false), check("review_md", 4, false)], SINCE, "2.11.0");
  const b = tierChecks([check("linter", 8, true)], SINCE, "2.11.0");
  const rows = aggregateChecks([a, b], "2.11.0");
  expect(rows.find((c) => c.id === "linter")).toMatchObject({
    tier: "core",
    applicable: 2,
    missing: 1,
  });
  expect(rows.find((c) => c.id === "review_md")).toMatchObject({
    tier: "new",
    applicable: 1,
    missing: 1,
  });
  expect(newVersions(rows)).toEqual(["2.11.0"]);
});

test("marker round trip; unknown ids and unmarked bodies are ignored", () => {
  expect(coveredChecks(`x\n${checksMarker(["linter", "ci"])}`)).toEqual(["linter", "ci"]);
  expect(coveredChecks("<!-- shepherd:readiness-checks: linter,nope -->")).toEqual(["linter"]);
  expect(coveredChecks("please add a linter")).toEqual([]);
});

test("issue: one check is named in the title, several are counted", () => {
  const label = (id: GuardrailId) => `The \`${id}\``;
  expect(renderReadinessIssue(["ci"], "- ci", label).title).toBe(
    "Add missing readiness check: The ci",
  );
  const many = renderReadinessIssue(["ci", "linter"], "- text", label);
  expect(many.title).toBe("Add 2 missing readiness checks");
  expect(many.body).toContain("- text");
  expect(coveredChecks(many.body)).toEqual(["ci", "linter"]);
});
