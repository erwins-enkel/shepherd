import { test, expect } from "bun:test";
import { SessionStore } from "../src/store";
import { buildDeliveryMetrics, repoLeadTimes } from "../src/delivery-metrics";
import type { CiConclusion, PlanDrift, ReviewerSpawnOutcome } from "../src/types";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

function mk(): SessionStore {
  return new SessionStore(":memory:");
}

/** Seed one merged task: its fact row plus `outcomes` in spawn order. */
function seedTask(
  store: SessionStore,
  opts: {
    id: string;
    repoPath?: string;
    createdAt: number;
    prOpenedAt?: number | null;
    mergedAt: number;
    reviews?: { outcome: ReviewerSpawnOutcome | null; spawnedAt: number; planDrift?: PlanDrift }[];
    planRounds?: (ReviewerSpawnOutcome | null)[];
    firstCiConclusion?: CiConclusion;
  },
): void {
  store.upsertDeliveryFact({
    sessionId: opts.id,
    repoPath: opts.repoPath ?? "/repos/alpha",
    desig: opts.id.toUpperCase(),
    issueNumber: null,
    prNumber: 7,
    createdAt: opts.createdAt,
    prOpenedAt: opts.prOpenedAt ?? null,
    mergedAt: opts.mergedAt,
    firstCiHeadSha: opts.firstCiConclusion ? `${opts.id}-head` : null,
    firstCiConclusion: opts.firstCiConclusion ?? null,
    now: opts.mergedAt,
  });
  (opts.reviews ?? []).forEach((r, i) => {
    const rid = `${opts.id}-rev-${i}`;
    store.recordReviewerSpawn({
      reviewerSessionId: rid,
      taskSessionId: opts.id,
      kind: "review",
      worktreePath: "/wt",
      model: null,
      spawnedAt: r.spawnedAt,
    });
    if (r.outcome) store.setReviewerSpawnOutcome(rid, r.outcome, r.planDrift ?? null);
  });
  (opts.planRounds ?? []).forEach((outcome, i) => {
    const rid = `${opts.id}-plan-${i}`;
    store.recordReviewerSpawn({
      reviewerSessionId: rid,
      taskSessionId: opts.id,
      kind: "plan_gate",
      worktreePath: "/wt",
      model: null,
      spawnedAt: opts.createdAt + i,
    });
    if (outcome) store.setReviewerSpawnOutcome(rid, outcome);
  });
}

function build(store: SessionStore, range: "24h" | "7d" | "30d" | "all" = "7d") {
  return buildDeliveryMetrics({ store, range, now: NOW });
}

test("empty store yields null metrics, not zeros", () => {
  const m = build(mk());
  expect(m.totals.planDriftRate.value).toBeNull();
  expect(m.totals.planDriftMajor).toBe(0);
  expect(m.totals.firstPushGreenRate).toEqual({ value: null, n: 0 });
  expect(m.totals.mergedTasks).toBe(0);
  expect(m.totals.firstPassRate.value).toBeNull();
  expect(m.totals.firstPassRate.n).toBe(0);
  expect(m.totals.leadTimeMs.value).toBeNull();
  expect(m.totals.reworkCyclesMedian.value).toBeNull();
  expect(m.measuringSince).toBeNull();
  expect(m.repos).toEqual([]);
  expect(m.tasks).toEqual([]);
});

test("one clean review round = first pass; rework requested = not first pass", () => {
  const s = mk();
  seedTask(s, {
    id: "clean",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [{ outcome: "clean", spawnedAt: NOW - DAY + 1000 }],
  });
  seedTask(s, {
    id: "rework",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [
      { outcome: "changes_requested", spawnedAt: NOW - DAY + 1000 },
      { outcome: "changes_requested", spawnedAt: NOW - DAY + 2000 },
      { outcome: "clean", spawnedAt: NOW - DAY + 3000 },
    ],
  });
  const m = build(s);
  expect(m.totals.mergedTasks).toBe(2);
  expect(m.totals.firstPassRate).toEqual({ value: 0.5, n: 2 });
  expect(m.totals.reworkCyclesMedian).toEqual({ value: 2, n: 2 });
  expect(m.totals.reworkCyclesMean).toEqual({ value: 2, n: 2 });
  const rework = m.tasks.find((t) => t.sessionId === "rework")!;
  expect(rework.firstPass).toBe(false);
  expect(rework.reviewRounds).toBe(3);
});

test("clean re-reviews of later heads stay first pass (#3594)", () => {
  const s = mk();
  // A critic spawn fires per pushed head: a CI-fix push after a clean verdict adds a 2nd clean round.
  seedTask(s, {
    id: "reclean",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [
      { outcome: "clean", spawnedAt: NOW - DAY + 1000 },
      { outcome: "clean", spawnedAt: NOW - DAY + 2000 },
    ],
  });
  seedTask(s, {
    id: "fixed",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [
      { outcome: "changes_requested", spawnedAt: NOW - DAY + 1000 },
      { outcome: "clean", spawnedAt: NOW - DAY + 2000 },
    ],
  });
  const m = build(s);
  expect(m.totals.firstPassRate).toEqual({ value: 0.5, n: 2 });
  const reclean = m.tasks.find((t) => t.sessionId === "reclean")!;
  expect(reclean.firstPass).toBe(true);
  expect(reclean.reviewRounds).toBe(2);
  expect(m.tasks.find((t) => t.sessionId === "fixed")!.firstPass).toBe(false);
});

test("a crashed critic spawn is NOT a rework cycle", () => {
  const s = mk();
  seedTask(s, {
    id: "crashy",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [
      { outcome: "error", spawnedAt: NOW - DAY + 500 },
      { outcome: "clean", spawnedAt: NOW - DAY + 1000 },
    ],
  });
  const m = build(s);
  // Two spawn rows, but only ONE verdict — a raw spawn tally would have read this as rework.
  expect(m.totals.reworkCyclesMedian.value).toBe(1);
  expect(m.totals.firstPassRate.value).toBe(1);
  expect(m.totals.criticErrors).toBe(1);
});

test("a spawn that never finalized (NULL outcome) is unknown, not clean", () => {
  const s = mk();
  seedTask(s, {
    id: "orphan",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [{ outcome: null, spawnedAt: NOW - DAY + 500 }],
  });
  const m = build(s);
  expect(m.totals.unreviewed).toBe(1);
  expect(m.totals.firstPassRate).toEqual({ value: null, n: 0 });
  expect(m.tasks[0]!.firstPass).toBeNull();
});

test("unreviewed merged tasks stay out of the first-pass denominator", () => {
  const s = mk();
  seedTask(s, { id: "bare", createdAt: NOW - DAY, mergedAt: NOW - DAY / 2 });
  seedTask(s, {
    id: "reviewed",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [{ outcome: "clean", spawnedAt: NOW - DAY + 10 }],
  });
  const m = build(s);
  expect(m.totals.mergedTasks).toBe(2);
  expect(m.totals.unreviewed).toBe(1);
  expect(m.totals.firstPassRate).toEqual({ value: 1, n: 1 });
});

test("plan rework counts only verdict-bearing gate rounds", () => {
  const s = mk();
  seedTask(s, {
    id: "gated",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    planRounds: ["rework", "approved", "error", null],
  });
  seedTask(s, { id: "ungated", createdAt: NOW - DAY, mergedAt: NOW - DAY / 2 });
  const m = build(s);
  expect(m.totals.planRoundsMedian).toEqual({ value: 2, n: 1 });
  expect(m.totals.planReworkRate).toEqual({ value: 1, n: 1 });
});

test("lead time and time-to-first-review are measured; inverted pairs are dropped", () => {
  const s = mk();
  seedTask(s, {
    id: "ok",
    createdAt: NOW - 4 * 3_600_000,
    prOpenedAt: NOW - 3 * 3_600_000,
    mergedAt: NOW - 3_600_000,
    reviews: [{ outcome: "clean", spawnedAt: NOW - 3 * 3_600_000 + 600_000 }],
  });
  seedTask(s, {
    id: "inverted",
    createdAt: NOW - 4 * 3_600_000,
    // PR-open observed AFTER the critic spawned — bad data, must be dropped rather than clamped.
    prOpenedAt: NOW - 3_600_000,
    mergedAt: NOW - 1_800_000,
    reviews: [{ outcome: "clean", spawnedAt: NOW - 3 * 3_600_000 }],
  });
  const m = build(s);
  expect(m.totals.timeToFirstReviewMs).toEqual({ value: 600_000, n: 1 });
  expect(m.totals.leadTimeMs.n).toBe(2);
  // median of 3h ('ok') and 3.5h ('inverted') — the inverted PAIR only drops the ttfr sample
  expect(m.totals.leadTimeMs.value).toBe(3.25 * 3_600_000);
});

test("window filters on the exact cutoff and 'all' includes everything", () => {
  const s = mk();
  seedTask(s, { id: "old", createdAt: NOW - 40 * DAY, mergedAt: NOW - 40 * DAY });
  seedTask(s, { id: "recent", createdAt: NOW - 2 * DAY, mergedAt: NOW - 2 * DAY });
  // exactly ON the 7d boundary → included (>= cutoff)
  seedTask(s, { id: "edge", createdAt: NOW - 7 * DAY, mergedAt: NOW - 7 * DAY });
  expect(build(s, "24h").totals.mergedTasks).toBe(0);
  expect(build(s, "7d").totals.mergedTasks).toBe(2);
  expect(build(s, "30d").totals.mergedTasks).toBe(2);
  const all = build(s, "all");
  expect(all.totals.mergedTasks).toBe(3);
  expect(all.since).toBe(0);
});

test("unmerged tasks are excluded entirely", () => {
  const s = mk();
  s.upsertDeliveryFact({
    sessionId: "open",
    repoPath: "/repos/alpha",
    desig: "TASK-99",
    issueNumber: null,
    prNumber: 3,
    createdAt: NOW - DAY,
    prOpenedAt: NOW - DAY,
    now: NOW,
  });
  const m = build(s);
  expect(m.totals.mergedTasks).toBe(0);
  // ...but it still counts as instrumented, so the "measuring since" note is honest.
  expect(m.measuringSince).toBe(NOW - DAY);
});

test("repoLeadTimes: one repo's 30-day lead times, the tasks behind the lens's median", () => {
  const s = mk();
  const task = (id: string, repoPath: string, hours: number, mergedDaysAgo: number) =>
    seedTask(s, {
      id,
      repoPath,
      createdAt: NOW - mergedDaysAgo * DAY - hours * 3_600_000,
      mergedAt: NOW - mergedDaysAgo * DAY,
    });
  task("a1", "/repos/alpha", 1, 1);
  task("a2", "/repos/alpha", 3, 20);
  task("old", "/repos/alpha", 10, 40);
  task("b1", "/repos/beta", 7, 1);
  expect(repoLeadTimes(s, "/repos/alpha", NOW).sort((a, b) => a - b)).toEqual([
    3_600_000,
    3 * 3_600_000,
  ]);
  expect(build(s, "30d").repos.find((r) => r.repoPath === "/repos/alpha")!.leadTimeMs).toEqual({
    value: 2 * 3_600_000,
    n: 2,
  });
  expect(repoLeadTimes(s, "/repos/gamma", NOW)).toEqual([]);
});

test("repos are split, named by basename, and sorted by merged volume", () => {
  const s = mk();
  seedTask(s, { id: "a1", repoPath: "/repos/alpha", createdAt: NOW - DAY, mergedAt: NOW - DAY });
  seedTask(s, { id: "a2", repoPath: "/repos/alpha", createdAt: NOW - DAY, mergedAt: NOW - DAY });
  seedTask(s, { id: "b1", repoPath: "/repos/beta", createdAt: NOW - DAY, mergedAt: NOW - DAY });
  const m = build(s);
  expect(m.repos.map((r) => r.repo)).toEqual(["alpha", "beta"]);
  expect(m.repos[0]!.mergedTasks).toBe(2);
  expect(m.repos[1]!.repoPath).toBe("/repos/beta");
});

test("trend buckets by UTC day, oldest first", () => {
  const s = mk();
  seedTask(s, { id: "d1", createdAt: NOW - 3 * DAY, mergedAt: NOW - 3 * DAY });
  seedTask(s, { id: "d2a", createdAt: NOW - DAY, mergedAt: NOW - DAY });
  seedTask(s, { id: "d2b", createdAt: NOW - DAY, mergedAt: NOW - DAY + 1000 });
  const m = build(s);
  expect(m.trend.length).toBe(2);
  expect(m.trend[0]!.dayKey < m.trend[1]!.dayKey).toBe(true);
  expect(m.trend[1]!.mergedTasks).toBe(2);
});

test("repeat incidents group signals by kind with distinct sessions", () => {
  const s = mk();
  seedTask(s, { id: "t1", createdAt: NOW - DAY, mergedAt: NOW - DAY });
  for (const sessionId of ["t1", "t1", "t2"])
    s.addSignal({ repoPath: "/repos/alpha", sessionId, kind: "stall", payload: "x" });
  s.addSignal({ repoPath: "/repos/beta", sessionId: null, kind: "critic", payload: "y" });
  const m = build(s, "all");
  const stall = m.incidents.find((i) => i.kind === "stall")!;
  expect(stall.occurrences).toBe(3);
  expect(stall.sessions).toBe(2);
  expect(m.incidents.find((i) => i.kind === "critic")!.sessions).toBe(0);
});

test("agent problem reports never count as incidents", () => {
  const s = mk();
  seedTask(s, { id: "t1", createdAt: NOW - DAY, mergedAt: NOW - DAY });
  s.addSignal({ repoPath: "/repos/alpha", sessionId: "t1", kind: "agent_report", payload: "{}" });
  s.addSignal({ repoPath: "/repos/alpha", sessionId: "t1", kind: "stall", payload: "x" });
  const m = build(s, "all");
  expect(m.incidents.map((i) => i.kind)).toEqual(["stall"]);
});

test("only this task's spawns count toward its rounds", () => {
  const s = mk();
  seedTask(s, {
    id: "mine",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [{ outcome: "clean", spawnedAt: NOW - DAY }],
  });
  // A spawn belonging to a session with no fact row must not leak into anyone's tally.
  s.recordReviewerSpawn({
    reviewerSessionId: "stray",
    taskSessionId: "someone-else",
    kind: "review",
    worktreePath: "/wt",
    model: null,
    spawnedAt: NOW - DAY,
  });
  s.setReviewerSpawnOutcome("stray", "changes_requested");
  const m = build(s);
  expect(m.totals.reworkCyclesMedian).toEqual({ value: 1, n: 1 });
  expect(m.totals.firstPassRate.value).toBe(1);
});

// ── #2155 plan drift ────────────────────────────────────────────────────────────────────────────

test("plan drift: the LAST measured round wins, and a later unmeasured round does not erase it", () => {
  const s = mk();
  seedTask(s, {
    id: "drifted",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [
      { outcome: "changes_requested", spawnedAt: NOW - DAY + 1000, planDrift: "major" },
      { outcome: "clean", spawnedAt: NOW - DAY + 2000, planDrift: "minor" },
      // A crashed final round measures nothing; the "minor" above still stands.
      { outcome: "error", spawnedAt: NOW - DAY + 3000 },
    ],
  });
  const m = build(s);
  expect(m.totals.planDriftRate.value).toBe(1); // minor counts as drift
  expect(m.totals.planDriftRate.n).toBe(1);
  expect(m.totals.planDriftMajor).toBe(0); // the final measurement was minor, not major
});

test("plan drift: unmeasured tasks stay out of the denominator, never counted as `none`", () => {
  const s = mk();
  seedTask(s, {
    id: "measured-none",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [{ outcome: "clean", spawnedAt: NOW - DAY + 1000, planDrift: "none" }],
  });
  seedTask(s, {
    id: "measured-major",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [{ outcome: "clean", spawnedAt: NOW - DAY + 1000, planDrift: "major" }],
  });
  // Plan-less (or pre-instrumentation) task: reviewed, but never measured.
  seedTask(s, {
    id: "unmeasured",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [{ outcome: "clean", spawnedAt: NOW - DAY + 1000 }],
  });
  const m = build(s);
  expect(m.totals.mergedTasks).toBe(3);
  expect(m.totals.planDriftRate.value).toBe(0.5); // 1 of the 2 measured tasks drifted
  expect(m.totals.planDriftRate.n).toBe(2);
  expect(m.totals.planDriftMajor).toBe(1);
});

test("plan drift is reported per repo as well as in the totals", () => {
  const s = mk();
  seedTask(s, {
    id: "a",
    repoPath: "/repos/alpha",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [{ outcome: "clean", spawnedAt: NOW - DAY + 1000, planDrift: "major" }],
  });
  seedTask(s, {
    id: "b",
    repoPath: "/repos/beta",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    reviews: [{ outcome: "clean", spawnedAt: NOW - DAY + 1000, planDrift: "none" }],
  });
  const m = build(s);
  const byRepo = Object.fromEntries(m.repos.map((r) => [r.repo, r]));
  expect(byRepo["alpha"]!.planDriftRate.value).toBe(1);
  expect(byRepo["beta"]!.planDriftRate.value).toBe(0);
  expect(m.totals.planDriftRate.value).toBe(0.5);
});

// ── first-push CI green rate (#2159) ────────────────────────────────────────

test("first-push green rate counts the retained conclusion per merged task", () => {
  const store = mk();
  seedTask(store, {
    id: "a",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    firstCiConclusion: "success",
  });
  seedTask(store, {
    id: "b",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    firstCiConclusion: "failure",
  });
  const m = build(store);
  expect(m.totals.firstPushGreenRate).toEqual({ value: 0.5, n: 2 });
});

test("a task whose CI was never observed is excluded, not scored red", () => {
  const store = mk();
  seedTask(store, {
    id: "a",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    firstCiConclusion: "success",
  });
  seedTask(store, { id: "b", createdAt: NOW - DAY, mergedAt: NOW - DAY / 2 }); // no CI observed
  const m = build(store);
  expect(m.totals.firstPushGreenRate).toEqual({ value: 1, n: 1 });
  expect(m.totals.mergedTasks).toBe(2); // still a merged task for every other indicator
});

test("first-push green rate splits per repo from the same fold as the totals", () => {
  const store = mk();
  seedTask(store, {
    id: "a",
    repoPath: "/repos/alpha",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    firstCiConclusion: "success",
  });
  seedTask(store, {
    id: "b",
    repoPath: "/repos/beta",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    firstCiConclusion: "failure",
  });
  const m = build(store);
  const byRepo = Object.fromEntries(m.repos.map((r) => [r.repo, r]));
  expect(byRepo["alpha"]!.firstPushGreenRate.value).toBe(1);
  expect(byRepo["beta"]!.firstPushGreenRate.value).toBe(0);
  expect(m.totals.firstPushGreenRate.value).toBe(0.5);
});

test("a conclusion outside the window does not leak into the rate", () => {
  const store = mk();
  seedTask(store, {
    id: "old",
    createdAt: NOW - 30 * DAY,
    mergedAt: NOW - 20 * DAY,
    firstCiConclusion: "failure",
  });
  seedTask(store, {
    id: "new",
    createdAt: NOW - DAY,
    mergedAt: NOW - DAY / 2,
    firstCiConclusion: "success",
  });
  expect(build(store, "7d").totals.firstPushGreenRate).toEqual({ value: 1, n: 1 });
  expect(build(store, "all").totals.firstPushGreenRate).toEqual({ value: 0.5, n: 2 });
});
