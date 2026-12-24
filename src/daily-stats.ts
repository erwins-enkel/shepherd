/**
 * Permanent daily statistics: small per-day counts taken from tables the daily sweep prunes, so
 * year-scale totals outlive the 60/90-day retention windows. `daily_stats` is never pruned.
 *
 * Aggregates only. Payloads, prompts, reply text, session names and hostnames never get in here.
 * The one read of `signals.payload` ({@link tallyReplies}) stores a key from a fixed vocabulary or
 * a bare count.
 *
 * A "day" is a server-local calendar day ({@link dayKey}, same as `judge_spend`). If the host's
 * timezone changes, rows near midnight that are still live can be counted on both days.
 *
 * Metrics (`repoPath` is '' for the reviewer metrics: `reviewer_spawns` carries no repo):
 * - `signal:<kind>`, on the day the signal was recorded
 * - `reviewer_spawn:<kind>`, on the spawn day
 * - `reviewer_outcome:<kind>:<outcome>`, on the spawn day. Spawns with NO outcome are
 *   `reviewer_spawn:<kind>` minus these; they are not stored because that number can shrink.
 * - `merged` and `merge_minutes:<bucket>` (session created → merged), on the merge day
 * - `first_ci:<conclusion>`, on the session's creation day (the conclusion has no timestamp)
 * - `reply_word:<word>`, replies that are exactly one {@link REPLY_WORDS} entry
 * - `reply_thanks`, operator replies of at most {@link REPLY_MAX_CHARS} characters with a thank-you
 * - `task_reviews:<designation>` (`repoPath` ''), PR and plan review spawns of one task on the spawn
 *   day, only for a year's most-reviewed tasks ({@link tallyTaskReviews})
 *
 * Every metric must only ever GROW while its source rows are live: the rollup recounts all live
 * rows and keeps the larger of the stored and live value, which is what makes reruns idempotent
 * and stops a partly pruned day from lowering its stored count.
 */

import type { Database } from "bun:sqlite";
import {
  DELIVERY_FACT_RETENTION_MS,
  REVIEWER_SPAWN_RETENTION_MS,
  SIGNAL_RETENTION_MS,
} from "./config";
import { dayKey } from "./judge-spend";
import type { SessionStore } from "./store";
import { isOperatorSteer } from "./stuck-report-core";

const MINUTE_MS = 60_000;

/** Lower edges, in minutes, of the created→merged histogram; the last bucket is open-ended.
 *  NEVER change these: stored buckets can't be re-cut, so a year would mix two histograms. */
export const MERGE_BUCKET_MINUTES = [
  0, 5, 10, 15, 20, 25, 30, 40, 50, 60, 75, 90, 120, 180, 240, 360, 480, 720, 1440, 2880, 10080,
];

/** Merges this long after session creation are not counted. Facts are pruned by `createdAt` but
 *  counted by `mergedAt`; staying two days inside the window means a merge day is over before any
 *  fact counted on it can be pruned. It also ignores a pruned fact that a still-live session
 *  re-creates with a fresh `mergedAt`, which would otherwise be a second merge. */
const MERGE_AGE_LIMIT_MS = DELIVERY_FACT_RETENTION_MS - 2 * 24 * 60 * MINUTE_MS;

/** Settings key: when this DB started keeping daily stats (epoch ms), stamped once by the store. */
export const DAILY_STATS_SINCE_KEY = "dailyStatsSince";

/** The one-word replies that are counted, as stored in `reply_word:<word>`. Lowercase ASCII only:
 *  SQLite's `lower()` doesn't fold anything else. */
export const REPLY_WORDS: readonly string[] = [
  "yes",
  "ja",
  "no",
  "nein",
  "go",
  "ok",
  "okay",
  "sure",
  "done",
  "erledigt",
  "fertig",
  "retry",
  "weiter",
  "approved",
  "granted",
  "confirmed",
  "merged",
  "ack",
];

/** Longer replies are never read, so a thank-you in one is not counted. */
const REPLY_MAX_CHARS = 500;

const THANKS_RE = /\b(?:thanks|thank\s+you|thx|danke)\b/i;

/** Tasks per calendar year whose review counts are stored. Bounds the rows. */
const TASK_REVIEW_TOP = 10;

function mergeBucket(durationMs: number): number {
  const minutes = durationMs / MINUTE_MS;
  return MERGE_BUCKET_MINUTES.findLast((edge) => edge <= minutes) ?? 0;
}

interface SignalRow {
  ts: number;
  repoPath: string;
  kind: string;
}
interface SpawnRow {
  spawnedAt: number;
  kind: string;
  outcome: string | null;
}
interface FactRow {
  repoPath: string;
  createdAt: number;
  mergedAt: number | null;
  firstCiConclusion: string | null;
}

export interface DailyStat {
  day: string;
  repoPath: string;
  metric: string;
  value: number;
}

/** Counts keyed by day, then repoPath, then metric. */
class Tally {
  readonly days = new Map<string, Map<string, Map<string, number>>>();

  add(ts: number, repoPath: string, metric: string): void {
    this.addDay(dayKey(ts), repoPath, metric, 1);
  }

  addDay(day: string, repoPath: string, metric: string, count: number): void {
    let repos = this.days.get(day);
    if (!repos) this.days.set(day, (repos = new Map()));
    let metrics = repos.get(repoPath);
    if (!metrics) repos.set(repoPath, (metrics = new Map()));
    metrics.set(metric, (metrics.get(metric) ?? 0) + count);
  }

  *stats(): Generator<DailyStat> {
    for (const [day, repos] of this.days)
      for (const [repoPath, metrics] of repos)
        for (const [metric, value] of metrics) yield { day, repoPath, metric, value };
  }
}

function tallyFact(tally: Tally, f: FactRow): void {
  if (f.firstCiConclusion) tally.add(f.createdAt, f.repoPath, `first_ci:${f.firstCiConclusion}`);
  if (f.mergedAt === null || f.mergedAt - f.createdAt >= MERGE_AGE_LIMIT_MS) return;
  tally.add(f.mergedAt, f.repoPath, "merged");
  tally.add(f.mergedAt, f.repoPath, `merge_minutes:${mergeBucket(f.mergedAt - f.createdAt)}`);
}

/** Raise stored counts to the given ones; never lowers one. Returns how many entries it raised or
 *  added. Not atomic by itself: run it in a transaction. */
export function raiseDailyStats(db: Database, stats: Iterable<DailyStat>): number {
  const upsert = db.query(
    `INSERT INTO daily_stats (day, repoPath, metric, value) VALUES (?, ?, ?, ?)
     ON CONFLICT(day, repoPath, metric) DO UPDATE SET value = excluded.value
     WHERE excluded.value > value`,
  );
  let raised = 0;
  for (const s of stats) raised += upsert.run(s.day, s.repoPath, s.metric, s.value).changes;
  return raised;
}

/** Count one-word replies and thank-yous. SQL does the narrowing: a vocabulary hit comes back as its
 *  key, and only a short reply that may hold a thank-you comes back as text. */
function tallyReplies(tally: Tally, db: Database): void {
  const rows = db
    .query<{ ts: number; repoPath: string; word: string | null; text: string | null }, [string]>(
      `WITH replies AS (
         SELECT ts, repoPath, payload, lower(trim(payload, char(9, 10, 13, 32))) AS word
         FROM signals WHERE kind = 'reply' AND length(payload) <= ${REPLY_MAX_CHARS}),
       marked AS (
         SELECT *, word IN (SELECT value FROM json_each(?)) AS known FROM replies)
       SELECT ts, repoPath, iif(known, word, NULL) AS word, iif(known, NULL, payload) AS text
       FROM marked
       WHERE known OR word LIKE '%thank%' OR word LIKE '%thx%' OR word LIKE '%danke%'`,
    )
    .iterate(JSON.stringify(REPLY_WORDS));
  for (const r of rows) {
    if (r.word !== null) tally.add(r.ts, r.repoPath, `reply_word:${r.word}`);
    // Shepherd's own steers are `reply` signals too and can quote someone else's thanks.
    else if (r.text !== null && THANKS_RE.test(r.text) && isOperatorSteer(r.text))
      tally.add(r.ts, r.repoPath, "reply_thanks");
  }
}

const desigNumber = (desig: string) => Number(/\d+$/.exec(desig)?.[0] ?? Infinity);

/** Count reviews per task and day, for the most-reviewed tasks of each year only.
 *
 *  A task's live total only drops when its rows are pruned, so at its peak the year's most-reviewed
 *  task leads the live ranking and all its days are stored. The exception is a task reviewed over
 *  more than the retention window: days pruned before it entered the ranking are missing.
 *  Spawns that belong to no task (a critic on an outside PR) resolve to no designation. */
function tallyTaskReviews(tally: Tally, db: Database): void {
  const years = new Map<string, Map<string, { total: number; days: Map<string, number> }>>();
  const rows = db
    .query<{ spawnedAt: number; desig: string }, []>(
      `SELECT r.spawnedAt, COALESCE(s.desig, u.desig, NULLIF(f.desig, '')) AS desig
       FROM reviewer_spawns r
       LEFT JOIN sessions s ON s.id = r.taskSessionId
       LEFT JOIN session_usage u ON u.sessionId = r.taskSessionId
       LEFT JOIN delivery_facts f ON f.sessionId = r.taskSessionId
       WHERE r.kind IN ('review', 'plan_gate')
         AND COALESCE(s.desig, u.desig, NULLIF(f.desig, '')) IS NOT NULL`,
    )
    .iterate();
  for (const r of rows) {
    const day = dayKey(r.spawnedAt);
    const year = day.slice(0, 4);
    let tasks = years.get(year);
    if (!tasks) years.set(year, (tasks = new Map()));
    let task = tasks.get(r.desig);
    if (!task) tasks.set(r.desig, (task = { total: 0, days: new Map() }));
    task.total++;
    task.days.set(day, (task.days.get(day) ?? 0) + 1);
  }
  for (const tasks of years.values()) {
    const top = [...tasks]
      .sort(([a, x], [b, y]) => y.total - x.total || desigNumber(a) - desigNumber(b))
      .slice(0, TASK_REVIEW_TOP);
    for (const [desig, { days }] of top)
      for (const [day, count] of days) tally.addDay(day, "", `task_reviews:${desig}`, count);
  }
}

/** Count every live source row and raise the stored counts to match, atomically. The scans cover
 *  three tables, which retention keeps bounded. */
export function rollupDailyStats(db: Database): void {
  db.transaction(() => {
    const tally = new Tally();
    for (const s of db.query<SignalRow, []>(`SELECT ts, repoPath, kind FROM signals`).iterate())
      tally.add(s.ts, s.repoPath, `signal:${s.kind}`);
    for (const r of db
      .query<SpawnRow, []>(`SELECT spawnedAt, kind, outcome FROM reviewer_spawns`)
      .iterate()) {
      tally.add(r.spawnedAt, "", `reviewer_spawn:${r.kind}`);
      if (r.outcome) tally.add(r.spawnedAt, "", `reviewer_outcome:${r.kind}:${r.outcome}`);
    }
    for (const f of db
      .query<FactRow, []>(
        `SELECT repoPath, createdAt, mergedAt, firstCiConclusion FROM delivery_facts`,
      )
      .iterate())
      tallyFact(tally, f);
    tallyReplies(tally, db);
    tallyTaskReviews(tally, db);

    raiseDailyStats(db, tally.stats());
  })();
}

/** The daily sweep's step for the three rolled-up tables. Fails closed: when the rollup throws,
 *  none of them is pruned, so the next sweep can still count the rows. */
export function rollupThenPrune(
  store: Pick<
    SessionStore,
    "rollupDailyStats" | "pruneSignals" | "pruneReviewerSpawns" | "pruneDeliveryFacts"
  >,
  now: number,
): void {
  try {
    store.rollupDailyStats();
  } catch (err) {
    console.error(
      "[daily-stats] rollup failed; not pruning signals, reviewer_spawns or delivery_facts:",
      err,
    );
    return;
  }
  store.pruneSignals(now - SIGNAL_RETENTION_MS);
  // Cost-attribution records (issue #502); pruned on their own 90-day window, independent of
  // session housekeeping, so they survive an archived task's removal for later usage reports.
  store.pruneReviewerSpawns(now - REVIEWER_SPAWN_RETENTION_MS);
  // Delivery facts (#2151 R1); same window as reviewer_spawns above — they are read together.
  store.pruneDeliveryFacts(now - DELIVERY_FACT_RETENTION_MS);
}
