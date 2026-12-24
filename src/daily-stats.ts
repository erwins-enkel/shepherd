/**
 * Permanent daily statistics: small per-day counts taken from tables the daily sweep prunes, so
 * year-scale totals outlive the 60/90-day retention windows. `daily_stats` is never pruned.
 *
 * Aggregates only. Payloads, prompts, reply text, session names and hostnames never get in here.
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

const MINUTE_MS = 60_000;

/** Lower edges, in minutes, of the created→merged histogram; the last bucket is open-ended.
 *  NEVER change these: stored buckets can't be re-cut, so a year would mix two histograms. */
const MERGE_BUCKET_MINUTES = [
  0, 5, 10, 15, 20, 25, 30, 40, 50, 60, 75, 90, 120, 180, 240, 360, 480, 720, 1440, 2880, 10080,
];

/** Merges this long after session creation are not counted. Facts are pruned by `createdAt` but
 *  counted by `mergedAt`; staying two days inside the window means a merge day is over before any
 *  fact counted on it can be pruned. It also ignores a pruned fact that a still-live session
 *  re-creates with a fresh `mergedAt`, which would otherwise be a second merge. */
const MERGE_AGE_LIMIT_MS = DELIVERY_FACT_RETENTION_MS - 2 * 24 * 60 * MINUTE_MS;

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
    const day = dayKey(ts);
    let repos = this.days.get(day);
    if (!repos) this.days.set(day, (repos = new Map()));
    let metrics = repos.get(repoPath);
    if (!metrics) repos.set(repoPath, (metrics = new Map()));
    metrics.set(metric, (metrics.get(metric) ?? 0) + 1);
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

/** Count every live source row and raise the stored counts to match, atomically. One pass over the
 *  three tables, which retention keeps bounded; the bulky text columns are never read. */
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
