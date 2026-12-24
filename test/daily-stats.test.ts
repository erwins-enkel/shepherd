import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rollupThenPrune } from "../src/daily-stats";
import { dayKey } from "../src/judge-spend";
import { SessionStore } from "../src/store";

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** Local noon, so ± a few hours stays on one local day whatever the host timezone. */
const NOW = new Date(2026, 5, 15, 12).getTime();
const REPO = "/repos/alpha";

let dir: string;
let store: SessionStore;
/** Second handle on the same file: seeds explicit timestamps and reads the rollup back. */
let db: Database;
let seq = 0;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "daily-stats-"));
  const path = join(dir, "s.db");
  store = new SessionStore(path);
  db = new Database(path);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const signal = (kind: string, ts: number, repoPath = REPO) =>
  db.run(`INSERT INTO signals (id, repoPath, kind, payload, ts) VALUES (?,?,?,'secret text',?)`, [
    `sig${seq++}`,
    repoPath,
    kind,
    ts,
  ]);

function spawn(kind: "review" | "plan_gate" | "recap", spawnedAt: number): string {
  const id = `spawn${seq++}`;
  store.recordReviewerSpawn({
    reviewerSessionId: id,
    taskSessionId: "t",
    kind,
    worktreePath: "/wt",
    model: null,
    spawnedAt,
  });
  return id;
}

const fact = (
  sessionId: string,
  createdAt: number,
  over: { mergedAt?: number; firstCiConclusion?: "success" | "failure" } = {},
) =>
  store.upsertDeliveryFact({
    sessionId,
    repoPath: REPO,
    desig: "TASK-1",
    issueNumber: null,
    createdAt,
    now: createdAt,
    ...over,
  });

/** Every stored cell as `day repoPath metric` → value. */
function cells(): Record<string, number> {
  const rows = db.query(`SELECT * FROM daily_stats`).all() as {
    day: string;
    repoPath: string;
    metric: string;
    value: number;
  }[];
  return Object.fromEntries(rows.map((r) => [`${r.day} ${r.repoPath} ${r.metric}`, r.value]));
}
const count = (table: string) =>
  (db.query(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;

test("first run backfills every live row, including rows already past the cutoff", () => {
  const recent = NOW - DAY;
  const old = NOW - 100 * DAY;
  signal("reply", recent);
  signal("reply", recent);
  signal("block", recent, "/repos/beta");
  signal("reply", old);
  store.setReviewerSpawnOutcome(spawn("review", recent), "clean");
  spawn("review", recent); // no outcome yet
  spawn("recap", old);
  fact("s1", recent, { mergedAt: recent + 33 * MIN, firstCiConclusion: "success" });
  fact("s2", old, { mergedAt: old + 5 * MIN, firstCiConclusion: "failure" });
  fact("s3", recent);

  rollupThenPrune(store, NOW);

  const r = dayKey(recent);
  const o = dayKey(old);
  expect(cells()).toEqual({
    [`${r} ${REPO} signal:reply`]: 2,
    [`${r} /repos/beta signal:block`]: 1,
    [`${o} ${REPO} signal:reply`]: 1,
    [`${r}  reviewer_spawn:review`]: 2,
    [`${r}  reviewer_outcome:review:clean`]: 1,
    [`${o}  reviewer_spawn:recap`]: 1,
    [`${r} ${REPO} merged`]: 1,
    [`${r} ${REPO} merge_minutes:30`]: 1,
    [`${r} ${REPO} first_ci:success`]: 1,
    [`${o} ${REPO} merged`]: 1,
    [`${o} ${REPO} merge_minutes:5`]: 1,
    [`${o} ${REPO} first_ci:failure`]: 1,
  });
  // The old rows were pruned on their existing windows, after being counted.
  expect([count("signals"), count("reviewer_spawns"), count("delivery_facts")]).toEqual([3, 2, 2]);
});

test("a rerun does not double count", () => {
  signal("reply", NOW - DAY);
  spawn("review", NOW - DAY);
  fact("s1", NOW - DAY, { mergedAt: NOW - DAY + MIN });
  rollupThenPrune(store, NOW);
  const first = cells();
  expect(Object.keys(first)).toHaveLength(4);
  rollupThenPrune(store, NOW);
  expect(cells()).toEqual(first);
});

test("new rows and late-filled outcome, mergedAt and CI conclusion are picked up", () => {
  const ts = NOW - 2 * DAY;
  const d = dayKey(ts);
  signal("reply", ts);
  const id = spawn("plan_gate", ts);
  fact("s1", ts);
  rollupThenPrune(store, NOW);
  expect(cells()).toEqual({
    [`${d} ${REPO} signal:reply`]: 1,
    [`${d}  reviewer_spawn:plan_gate`]: 1,
  });

  signal("reply", ts);
  store.setReviewerSpawnOutcome(id, "rework");
  fact("s1", ts, { mergedAt: NOW, firstCiConclusion: "failure" });
  rollupThenPrune(store, NOW + DAY);
  expect(cells()).toEqual({
    [`${d} ${REPO} signal:reply`]: 2,
    [`${d}  reviewer_spawn:plan_gate`]: 1,
    [`${d}  reviewer_outcome:plan_gate:rework`]: 1,
    [`${dayKey(NOW)} ${REPO} merged`]: 1,
    [`${dayKey(NOW)} ${REPO} merge_minutes:2880`]: 1,
    [`${d} ${REPO} first_ci:failure`]: 1,
  });
});

test("values survive a cutoff that splits their day, then a full prune", () => {
  const morning = NOW - 3 * 60 * MIN;
  const evening = NOW + 3 * 60 * MIN;
  for (const [i, ts] of [morning, evening].entries()) {
    signal("reply", ts);
    store.setReviewerSpawnOutcome(spawn("review", ts), "clean");
    fact(`s${i}`, ts, { mergedAt: ts + 10 * MIN, firstCiConclusion: "success" });
  }
  rollupThenPrune(store, NOW + DAY);
  const full = cells();
  expect(full[`${dayKey(NOW)} ${REPO} merged`]).toBe(2);

  rollupThenPrune(store, NOW + 60 * DAY); // signals cutoff at NOW: morning gone, evening live
  expect(count("signals")).toBe(1);
  rollupThenPrune(store, NOW + 90 * DAY); // same split for the 90-day tables
  expect([count("reviewer_spawns"), count("delivery_facts")]).toEqual([1, 1]);
  rollupThenPrune(store, NOW + 90 * DAY);
  expect(cells()).toEqual(full);

  rollupThenPrune(store, NOW + 200 * DAY);
  rollupThenPrune(store, NOW + 200 * DAY);
  expect([count("signals"), count("reviewer_spawns"), count("delivery_facts")]).toEqual([0, 0, 0]);
  expect(cells()).toEqual(full);
});

test("a merge day keeps its count when one of its facts is pruned by createdAt", () => {
  const merged = NOW + 80 * DAY;
  fact("old", NOW, { mergedAt: merged });
  fact("new", merged - 10 * MIN, { mergedAt: merged });
  rollupThenPrune(store, merged + DAY);
  rollupThenPrune(store, NOW + 91 * DAY);
  expect(count("delivery_facts")).toBe(1);
  rollupThenPrune(store, NOW + 92 * DAY);
  expect(cells()[`${dayKey(merged)} ${REPO} merged`]).toBe(2);
});

test("a pruned fact re-created with a fresh mergedAt is not a second merge", () => {
  fact("s1", NOW, { mergedAt: NOW + 10 * MIN });
  rollupThenPrune(store, NOW + DAY);
  rollupThenPrune(store, NOW + 91 * DAY);
  const before = cells();
  fact("s1", NOW, { mergedAt: NOW + 91 * DAY });
  rollupThenPrune(store, NOW + 91 * DAY);
  expect(cells()).toEqual(before);
});

test("merges count up to, but not at, 88 days after creation", () => {
  fact("in", NOW, { mergedAt: NOW + 88 * DAY - 1 });
  fact("out", NOW, { mergedAt: NOW + 88 * DAY });
  rollupThenPrune(store, NOW + 89 * DAY);
  const merged = Object.entries(cells()).filter(([k]) => k.endsWith(" merged"));
  expect(merged).toEqual([[`${dayKey(NOW + 88 * DAY - 1)} ${REPO} merged`, 1]]);
});

test("days split at local midnight", () => {
  const midnight = new Date(2026, 5, 15).getTime();
  signal("reply", midnight - 1);
  signal("reply", midnight);
  rollupThenPrune(store, NOW);
  expect(cells()).toEqual({
    [`2026-06-14 ${REPO} signal:reply`]: 1,
    [`2026-06-15 ${REPO} signal:reply`]: 1,
  });
});

test("merge durations fall into the bucket named by its lower edge in minutes", () => {
  const created = NOW - 20 * DAY;
  const durations = [0, 5 * MIN - 1, 5 * MIN, 1440 * MIN - 1, 1440 * MIN, 15 * DAY];
  durations.forEach((ms, i) => fact(`s${i}`, created, { mergedAt: created + ms }));
  rollupThenPrune(store, NOW);
  const byBucket: Record<string, number> = {};
  for (const [key, value] of Object.entries(cells())) {
    const bucket = key.split("merge_minutes:")[1];
    if (bucket) byBucket[bucket] = (byBucket[bucket] ?? 0) + value;
  }
  expect(byBucket).toEqual({ "0": 2, "5": 1, "720": 1, "1440": 1, "10080": 1 });
});

test("a failing rollup logs, writes nothing and prunes none of its sources", () => {
  const old = NOW - 100 * DAY;
  signal("reply", old);
  spawn("review", old);
  fact("s1", old, { mergedAt: old + MIN });
  // Real failure after the signal cells were written: proves the transaction rolls back too.
  db.run(`CREATE TRIGGER boom BEFORE INSERT ON daily_stats WHEN NEW.metric = 'merged'
          BEGIN SELECT RAISE(ABORT, 'boom'); END`);
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    rollupThenPrune(store, NOW);
    expect(error).toHaveBeenCalledTimes(1);
  } finally {
    error.mockRestore();
  }
  expect(cells()).toEqual({});
  expect([count("signals"), count("reviewer_spawns"), count("delivery_facts")]).toEqual([1, 1, 1]);

  db.run(`DROP TRIGGER boom`);
  rollupThenPrune(store, NOW);
  expect(Object.keys(cells())).toHaveLength(4);
  expect([count("signals"), count("reviewer_spawns"), count("delivery_facts")]).toEqual([0, 0, 0]);
});
