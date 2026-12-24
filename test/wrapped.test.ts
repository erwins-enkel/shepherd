import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/store";
import { shepherdType, type ShepherdTypeInput } from "../src/wrapped";

const YEAR = 2025;
/** Well after the year ended. */
const LATER = new Date(2026, 1, 1, 12).getTime();
const at = (month: number, day: number, hour = 12, year = YEAR) =>
  new Date(year, month - 1, day, hour).getTime();

let dir: string;
let store: SessionStore;
let db: Database;
let seq = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wrapped-"));
  const path = join(dir, "s.db");
  store = new SessionStore(path);
  db = new Database(path);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function session(createdAt: number, tokens = { total: 100, cacheRead: 90 }): void {
  const id = `s${seq++}`;
  store.upsertSessionUsage({
    sessionId: id,
    desig: `TASK-${seq}`,
    name: "secret session name",
    claudeSessionId: "",
    repoPath: "/repos/secret",
    model: "m",
    input: tokens.total - tokens.cacheRead,
    output: 0,
    cacheRead: tokens.cacheRead,
    cacheWrite: 0,
    total: tokens.total,
    weightedUnits: 0,
    cacheReadUnits: 0,
    messageCount: 1,
    byModel: {},
    rawByModel: {},
    createdAt,
    archivedAt: createdAt,
    snapshotAt: createdAt,
  });
}
const sessions = (n: number, createdAt: number) => {
  for (let i = 0; i < n; i++) session(createdAt);
};
const stat = (day: string, metric: string, value: number, repoPath = "") =>
  db.run(`INSERT INTO daily_stats (day, repoPath, metric, value) VALUES (?,?,?,?)`, [
    day,
    repoPath,
    metric,
    value,
  ]);
const epic = (n: number, succeededAt: number | null) =>
  db.run(
    `INSERT INTO epic_completed (repoPath, parentIssueNumber, parentTitle, completedAt, childrenJson, succeededAt)
     VALUES ('/repos/secret', ?, 'secret title', 1, '[]', ?)`,
    [n, succeededAt],
  );
const build = (now = LATER) => store.wrapped(YEAR, now);

test("an empty database yields no section at all", () => {
  expect(build()).toEqual({
    year: YEAR,
    tasks: null,
    tokens: null,
    busiest: null,
    night: null,
    reviews: null,
    speed: null,
    bleat: null,
    blackSheep: null,
    streak: null,
    epics: null,
    type: null,
  });
});

test("tasks and tokens count only the year's sessions", () => {
  sessions(6, at(3, 1));
  sessions(4, at(7, 1));
  sessions(9, at(12, 31, 23, YEAR - 1));
  sessions(9, at(1, 1, 0, YEAR + 1));
  const { tasks, tokens } = build();
  expect(tasks).toMatchObject({ repos: 1, activeDays: 2 });
  expect(tasks?.total).toBe(10);
  expect(tasks?.byMonth).toEqual([0, 0, 6, 0, 0, 0, 4, 0, 0, 0, 0, 0]);
  expect(tokens).toMatchObject({ total: 1000, cacheReadShare: 0.9 });
});

describe("coverage", () => {
  test("history that starts mid-year is stated", () => {
    sessions(10, at(6, 13));
    expect(build().tasks?.period).toEqual({ from: "2025-06-13", to: "2025-12-31", full: false });
  });
  test("older history means the year is covered from January 1", () => {
    session(at(5, 1, 12, YEAR - 1));
    sessions(10, at(6, 13));
    expect(build().tasks?.period).toEqual({ from: "2025-01-01", to: "2025-12-31", full: true });
  });
  test("a year still running ends today", () => {
    session(at(5, 1, 12, YEAR - 1));
    sessions(10, at(6, 13));
    expect(build(at(12, 24)).tasks?.period).toEqual({
      from: "2025-01-01",
      to: "2025-12-24",
      full: false,
    });
  });
  test("rollup sections start at their own first day, not another metric's", () => {
    stat("2025-02-01", "reviewer_spawn:review", 1);
    stat("2025-10-05", "merged", 6);
    stat("2025-10-05", "merge_minutes:0", 6);
    stat("2025-12-31", "signal:reply", 1);
    expect(build().speed?.period).toEqual({ from: "2025-10-05", to: "2025-12-31", full: false });
  });
  test("a rollup that stopped running ends on its last day", () => {
    stat("2024-10-05", "merged", 6);
    stat("2025-11-02", "merged", 6);
    stat("2025-11-02", "merge_minutes:0", 6);
    expect(build().speed?.period).toEqual({ from: "2025-01-01", to: "2025-11-02", full: false });
  });
});

describe("busiest day", () => {
  test("takes the first of the busiest days and its merges over all repos", () => {
    sessions(3, at(5, 2));
    sessions(3, at(5, 1));
    stat("2025-04-01", "merged", 1, "/a");
    stat("2025-05-01", "merged", 2, "/a");
    stat("2025-05-01", "merged", 3, "/b");
    stat("2025-06-01", "merged", 1, "/a");
    expect(build().busiest).toMatchObject({ day: "2025-05-01", sessions: 3, merged: 5 });
  });
  test("a covered day without merges is a real zero, an uncovered one is unknown", () => {
    sessions(3, at(5, 1));
    stat("2025-05-02", "merged", 4);
    expect(build().busiest?.merged).toBeNull();
    stat("2025-04-30", "merged", 4);
    expect(build().busiest?.merged).toBe(0);
  });
  test("two sessions are not a stampede", () => {
    sessions(2, at(5, 1));
    expect(build().busiest).toBeNull();
  });
});

test("night counts 00:00 to 04:59 and needs five sessions", () => {
  sessions(2, at(5, 1, 0));
  sessions(2, new Date(YEAR, 4, 1, 4, 59).getTime());
  sessions(7, at(5, 1, 5));
  expect(build().night).toBeNull();
  session(at(5, 1, 3));
  expect(build().night).toMatchObject({ sessions: 5, peakHour: 5 });
  expect(build().night?.byHour).toHaveLength(24);
});

test("nine reviews are too few", () => {
  stat("2025-05-01", "reviewer_spawn:review", 9);
  expect(build().reviews).toBeNull();
});

test("verdicts carry their own coverage", () => {
  stat("2025-05-01", "reviewer_spawn:review", 20);
  stat("2025-09-01", "reviewer_outcome:review:clean", 10);
  expect(build().reviews).toMatchObject({
    period: { from: "2025-05-01" },
    sentBack: { share: 0, period: { from: "2025-09-01" } },
  });
});

test("reviews: share sent back ignores errored and unfinished runs", () => {
  stat("2025-05-01", "reviewer_spawn:review", 9);
  stat("2025-05-01", "reviewer_spawn:plan_gate", 6);
  stat("2025-05-01", "reviewer_outcome:review:clean", 4);
  stat("2025-05-01", "reviewer_outcome:review:changes_requested", 2);
  stat("2025-05-01", "reviewer_outcome:review:error", 3);
  stat("2025-05-01", "reviewer_outcome:plan_gate:approved", 2);
  expect(build().reviews).toMatchObject({ pr: 9, plan: 6, sentBack: null }); // 8 verdicts
  stat("2025-05-02", "reviewer_outcome:plan_gate:rework", 2);
  expect(build().reviews?.sentBack).toMatchObject({ share: 0.4 });
});

describe("speed", () => {
  const merges = (bucket: number, n: number, day = "2025-05-01") => {
    stat(day, `merge_minutes:${bucket}`, n);
    db.run(
      `INSERT INTO daily_stats VALUES (?, '', 'merged', ?)
       ON CONFLICT DO UPDATE SET value = value + excluded.value`,
      [day, n],
    );
  };
  test("the median is the bucket that holds the middle merge", () => {
    merges(0, 2);
    merges(30, 3);
    merges(10080, 1);
    expect(build().speed).toMatchObject({
      merged: 6,
      median: { fromMinutes: 30, toMinutes: 40 },
      firstTry: null,
    });
  });
  test("the last bucket is open-ended", () => {
    merges(10080, 5);
    expect(build().speed?.median).toEqual({ fromMinutes: 10080, toMinutes: null });
  });
  test("first-try share carries its own coverage", () => {
    merges(0, 5);
    stat("2025-06-01", "first_ci:success", 4);
    expect(build().speed?.firstTry).toBeNull();
    stat("2025-06-02", "first_ci:failure", 1);
    expect(build().speed?.firstTry).toMatchObject({ share: 0.8, period: { from: "2025-06-01" } });
  });
  test("four merges are too few", () => {
    merges(0, 4);
    expect(build().speed).toBeNull();
  });
});

test("favourite bleat ranks words and counts thank-yous, zero included", () => {
  stat("2025-05-01", "reply_word:go", 2);
  expect(build().bleat).toBeNull();
  stat("2025-05-02", "reply_word:go", 2);
  ["yes", "ja", "ok", "done"].forEach((w, i) => stat("2025-05-02", `reply_word:${w}`, 3 - (i % 3)));
  expect(build().bleat).toMatchObject({
    top: { word: "go", count: 4 },
    runnersUp: [
      { word: "done", count: 3 },
      { word: "yes", count: 3 },
      { word: "ja", count: 2 },
    ],
    thanks: 0,
  });
  stat("2025-05-03", "reply_thanks", 7);
  expect(build().bleat?.thanks).toBe(7);
});

test("the black sheep is the task with the highest total over several days", () => {
  stat("2025-05-01", "task_reviews:TASK-9", 4);
  expect(build().blackSheep).toBeNull();
  stat("2025-05-02", "task_reviews:TASK-10", 3);
  stat("2025-05-03", "task_reviews:TASK-10", 3);
  expect(build().blackSheep).toMatchObject({ desig: "TASK-10", reviews: 6 });
});

test("streak finds the longest run, across a daylight-saving change", () => {
  for (const d of [28, 29, 30, 31]) session(at(3, d));
  for (const d of [2, 3, 5, 6]) session(at(4, d));
  expect(build().streak).toMatchObject({ days: 4, from: "2025-03-28", to: "2025-03-31" });
});

test("two days in a row are no streak", () => {
  session(at(3, 1));
  session(at(3, 2));
  expect(build().streak).toBeNull();
});

test("epics count by success time", () => {
  epic(1, null);
  epic(2, at(1, 1, 0, YEAR + 1));
  expect(build().epics).toBeNull();
  epic(3, at(4, 1));
  epic(4, at(5, 1));
  expect(build().epics).toMatchObject({ landed: 2, period: { from: "2025-04-01" } });
});

test("nine tasks get neither a total nor a type", () => {
  sessions(9, at(5, 1));
  expect(build()).toMatchObject({ tasks: null, tokens: null, type: null });
  session(at(5, 1));
  expect(build().type).toBe("shepherd");
});

test("the type uses the year's own numbers", () => {
  sessions(20, at(5, 1));
  sessions(5, at(5, 2, 2));
  expect(build().type).toBe("insomram");
});

test("nights too few for the card don't decide the type either", () => {
  sessions(8, at(5, 1));
  sessions(2, at(5, 2, 2));
  expect(build()).toMatchObject({ night: null, type: "shepherd" });
});

test("no repo path, session name or title leaves the builder", () => {
  sessions(10, at(5, 1));
  epic(1, at(5, 1));
  stat("2025-05-01", "merged", 5, "/repos/secret");
  expect(JSON.stringify(build())).not.toContain("secret");
});

describe("shepherdType", () => {
  const calm: ShepherdTypeInput = {
    nightShare: 0,
    peakRatio: 1,
    streakDays: 0,
    sentBackShare: null,
    medianMergeMinutes: null,
  };
  test("each rule at its threshold and just below", () => {
    expect(shepherdType(calm)).toBe("shepherd");
    const cases: [Partial<ShepherdTypeInput>, Partial<ShepherdTypeInput>, string][] = [
      [{ nightShare: 0.15 }, { nightShare: 0.149 }, "insomram"],
      [{ streakDays: 30 }, { streakDays: 29 }, "marathon"],
      [{ sentBackShare: 0.25 }, { sentBackShare: 0.249 }, "critic"],
      [{ medianMergeMinutes: 60 }, { medianMergeMinutes: 75 }, "sprinter"],
      [{ peakRatio: 5 }, { peakRatio: 4.9 }, "stampede"],
    ];
    for (const [hit, miss, type] of cases) {
      expect(shepherdType({ ...calm, ...hit }) as string).toBe(type);
      expect(shepherdType({ ...calm, ...miss })).toBe("shepherd");
    }
  });
  test("the first matching rule wins", () => {
    const all = {
      nightShare: 1,
      streakDays: 99,
      sentBackShare: 1,
      medianMergeMinutes: 5,
      peakRatio: 9,
    };
    expect(shepherdType(all)).toBe("insomram");
    expect(shepherdType({ ...all, nightShare: 0 })).toBe("marathon");
    expect(shepherdType({ ...all, nightShare: 0, streakDays: 0 })).toBe("critic");
    expect(shepherdType({ ...calm, medianMergeMinutes: 5, peakRatio: 9 })).toBe("sprinter");
  });
});
