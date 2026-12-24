import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPLY_WORDS, rollupThenPrune } from "../src/daily-stats";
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

const signal = (kind: string, ts: number, repoPath = REPO, payload = "secret text") =>
  db.run(`INSERT INTO signals (id, repoPath, kind, payload, ts) VALUES (?,?,?,?,?)`, [
    `sig${seq++}`,
    repoPath,
    kind,
    payload,
    ts,
  ]);

function spawn(
  kind: "review" | "plan_gate" | "recap",
  spawnedAt: number,
  taskSessionId = "t",
): string {
  const id = `spawn${seq++}`;
  store.recordReviewerSpawn({
    reviewerSessionId: id,
    taskSessionId,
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
  over: { mergedAt?: number; firstCiConclusion?: "success" | "failure"; desig?: string } = {},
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

/** Stored cells of one metric family, as `day metric` → value. */
const family = (prefix: string) =>
  Object.fromEntries(
    Object.entries(cells())
      .filter(([k]) => k.includes(` ${prefix}`))
      .map(([k, v]) => [k.replace(/ .* /, " ").replace(/ {2}/, " "), v]),
  );
const reply = (payload: string, ts = NOW - DAY) => signal("reply", ts, REPO, payload);

test("one-word replies count only as an exact vocabulary word", () => {
  for (const text of ["yes", " YES\n", "\tYes ", "ja", "yes please", "yes!", "maybe", ""])
    reply(text);
  signal("block", NOW - DAY, REPO, "yes");
  rollupThenPrune(store, NOW);
  const d = dayKey(NOW - DAY);
  expect(family("reply_word:")).toEqual({ [`${d} reply_word:yes`]: 3, [`${d} reply_word:ja`]: 1 });
  expect(REPLY_WORDS.every((w) => /^[a-z]+$/.test(w))).toBe(true);
});

test("thank-yous count in short operator replies, not in Shepherd's own steers", () => {
  for (const text of ["thanks, ship it", "Thank you!", "thx", "Danke dir"]) reply(text);
  reply("ein Gedanke dazu");
  reply("thankless work");
  reply(`${"x".repeat(500)} thanks`);
  reply("The PR critic reviewed your latest push: thanks for the fix");
  reply("Shepherd: egress to danke.example.com was blocked");
  rollupThenPrune(store, NOW);
  expect(family("reply_thanks")).toEqual({ [`${dayKey(NOW - DAY)} reply_thanks`]: 4 });
});

test("no reply text reaches daily_stats", () => {
  reply("zebra-secret");
  reply("thanks zebra-secret");
  rollupThenPrune(store, NOW);
  expect(JSON.stringify(cells())).not.toContain("zebra");
});

test("reply and review counts survive reruns and a partly pruned day", () => {
  const morning = NOW - 3 * 60 * MIN;
  const evening = NOW + 3 * 60 * MIN;
  fact("s1", NOW);
  for (const ts of [morning, evening]) {
    reply("go", ts);
    reply("danke", ts);
    spawn("review", ts, "s1");
  }
  rollupThenPrune(store, NOW + DAY);
  const full = cells();
  const d = dayKey(NOW);
  expect(full[`${d} ${REPO} reply_word:go`]).toBe(2);
  expect(full[`${d} ${REPO} reply_thanks`]).toBe(2);
  expect(full[`${d}  task_reviews:TASK-1`]).toBe(2);
  for (const days of [1, 60, 60, 90, 90, 200]) rollupThenPrune(store, NOW + days * DAY);
  expect(cells()).toEqual(full);
});

test("a task's reviews add up across days, also after its rows are pruned day by day", () => {
  fact("s1", NOW, { desig: "TASK-7" });
  for (let i = 0; i < 4; i++) {
    spawn("plan_gate", NOW + i * DAY, "s1");
    spawn("review", NOW + i * DAY, "s1");
    spawn("recap", NOW + i * DAY, "s1");
  }
  spawn("review", NOW, "pr:/repos/alpha#12"); // standalone critic: no task
  for (const days of [4, 91, 92, 93, 120]) rollupThenPrune(store, NOW + days * DAY);
  const stored = family("task_reviews:");
  expect(Object.keys(stored)).toHaveLength(4);
  expect(Object.values(stored)).toEqual([2, 2, 2, 2]);
  expect(Object.keys(stored).every((k) => k.endsWith("TASK-7"))).toBe(true);
});

test("only the ten most-reviewed tasks of each year are stored", () => {
  const newYear = new Date(2027, 0, 1).getTime();
  const now = newYear + 10 * DAY;
  for (let i = 1; i <= 12; i++) {
    fact(`s${i}`, newYear - DAY, { desig: `TASK-${i}` });
    // TASK-12 leads; 1 and 2 tie for the last place and the lower number wins.
    for (let n = 0; n < Math.max(i, 2) - (i === 3 ? 1 : 0); n++)
      spawn("review", newYear - 1, `s${i}`);
  }
  spawn("review", newYear, "s1");
  rollupThenPrune(store, now);
  const stored = Object.keys(family("task_reviews:"));
  const of = (year: string) =>
    stored.filter((k) => k.startsWith(year)).map((k) => k.split(":")[1]!);
  expect(of("2026")).toHaveLength(10);
  expect(of("2026")).toContain("TASK-12");
  expect(of("2026")).toContain("TASK-1");
  expect(of("2026")).not.toContain("TASK-2");
  expect(of("2026")).not.toContain("TASK-3");
  expect(of("2027")).toEqual(["TASK-1"]);
});
