/**
 * Shepherd Wrapped: one calendar year of aggregates for the yearly recap (`GET /api/wrapped`).
 *
 * Sources are the tables that are never pruned: `session_usage`, `epic_completed` and the
 * `daily_stats` rollup. `session_usage` has one row per ARCHIVED Claude task with a transcript: an
 * open task is not counted yet, and a Codex task never is. The cards built on it say so.
 *
 * Honest by construction: a section whose data is missing or too thin is null, never a zero, and
 * every other section carries the {@link WrappedPeriod} its number covers. No repo paths, session
 * names or reply text leave here; the only strings are a fixed-vocabulary word and a designation.
 */

import type { Database } from "bun:sqlite";
import { MERGE_BUCKET_MINUTES } from "./daily-stats";
import { dayKey } from "./judge-spend";

const DAY_MS = 24 * 60 * 60_000;

/** Inclusive local calendar days. `full` when they are the whole year. */
export interface WrappedPeriod {
  from: string;
  to: string;
  full: boolean;
}

export type ShepherdType =
  "insomram" | "marathon" | "critic" | "sprinter" | "stampede" | "shepherd";

export interface Wrapped {
  year: number;
  /** `byMonth` has 12 entries, January first; `repos` and `activeDays` had at least one task. */
  tasks: {
    period: WrappedPeriod;
    total: number;
    byMonth: number[];
    repos: number;
    activeDays: number;
  } | null;
  tokens: { period: WrappedPeriod; total: number; cacheReadShare: number } | null;
  /** `merged` is null when the merge rollup doesn't cover that day. */
  busiest: { period: WrappedPeriod; day: string; sessions: number; merged: number | null } | null;
  /** Sessions started 00:00–04:59; `byHour` has 24 entries over all sessions. */
  night: {
    period: WrappedPeriod;
    sessions: number;
    byHour: number[];
    peakHour: number;
  } | null;
  /** `sentBack` is over runs that reached a verdict (errored runs have none), null when too few. */
  reviews: {
    period: WrappedPeriod;
    pr: number;
    plan: number;
    sentBack: { period: WrappedPeriod; share: number } | null;
  } | null;
  /** The median is only known as a histogram bucket; `toMinutes` is null in the open-ended last. */
  speed: {
    period: WrappedPeriod;
    merged: number;
    median: { fromMinutes: number; toMinutes: number | null };
    firstTry: { period: WrappedPeriod; share: number } | null;
  } | null;
  /** `thanks` is counted from the same replies as the words, so a zero is a measured one. */
  bleat: {
    period: WrappedPeriod;
    top: { word: string; count: number };
    runnersUp: { word: string; count: number }[];
    thanks: number;
  } | null;
  blackSheep: { period: WrappedPeriod; desig: string; reviews: number } | null;
  streak: { period: WrappedPeriod; days: number; from: string; to: string } | null;
  epics: { period: WrappedPeriod; landed: number } | null;
  type: ShepherdType | null;
}

/** Below these a number is too thin to joke about, and its section is null. */
const MIN_TASKS = 10;
const MIN_BUSIEST_SESSIONS = 3;
const MIN_NIGHT_SESSIONS = 5;
const MIN_REVIEWS = 10;
const MIN_VERDICTS = 10;
const MIN_MERGES = 5;
const MIN_CI_CONCLUSIONS = 5;
const MIN_TOP_WORD = 3;
const MIN_TASK_REVIEWS = 5;
const MIN_STREAK_DAYS = 3;

const NIGHT_END_HOUR = 5;
const RUNNERS_UP = 3;

interface YearRange {
  /** First and last day key. */
  first: string;
  last: string;
  /** Local-midnight bounds, end exclusive. */
  startMs: number;
  endMs: number;
}

function yearRange(year: number): YearRange {
  return {
    first: `${year}-01-01`,
    last: `${year}-12-31`,
    startMs: new Date(year, 0, 1).getTime(),
    endMs: new Date(year + 1, 0, 1).getTime(),
  };
}

function period(range: YearRange, from: string, to: string): WrappedPeriod {
  return { from, to, full: from === range.first && to === range.last };
}

const earlier = (a: string, b: string) => (a < b ? a : b);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

// ── sessions ─────────────────────────────────────────────────────────────────────────────────────

interface Sessions {
  period: WrappedPeriod;
  total: number;
  tokens: number;
  cacheRead: number;
  byMonth: number[];
  byHour: number[];
  byDay: Map<string, number>;
  repos: number;
}

function readSessions(db: Database, range: YearRange, today: string): Sessions | null {
  const rows = db
    .query<
      { createdAt: number; repoPath: string; total: number; cacheRead: number },
      [number, number]
    >(
      `SELECT createdAt, repoPath, total, cacheRead FROM session_usage WHERE createdAt >= ? AND createdAt < ?`,
    )
    .all(range.startMs, range.endMs);
  if (rows.length === 0) return null;
  const byMonth = new Array<number>(12).fill(0);
  const byHour = new Array<number>(24).fill(0);
  const byDay = new Map<string, number>();
  const repos = new Set<string>();
  let tokens = 0;
  let cacheRead = 0;
  let firstDay = range.last;
  for (const r of rows) {
    const at = new Date(r.createdAt);
    const day = dayKey(r.createdAt);
    byMonth[at.getMonth()]!++;
    byHour[at.getHours()]!++;
    byDay.set(day, (byDay.get(day) ?? 0) + 1);
    repos.add(r.repoPath);
    tokens += r.total;
    cacheRead += r.cacheRead;
    firstDay = earlier(firstDay, day);
  }
  const older = db.query(`SELECT 1 FROM session_usage WHERE createdAt < ? LIMIT 1`);
  const from = older.get(range.startMs) ? range.first : firstDay;
  return {
    period: period(range, from, earlier(today, range.last)),
    total: rows.length,
    tokens,
    cacheRead,
    byMonth,
    byHour,
    byDay,
    repos: repos.size,
  };
}

function tasksOf(s: Sessions): Wrapped["tasks"] {
  if (s.total < MIN_TASKS) return null;
  const { period, total, byMonth, repos, byDay } = s;
  return { period, total, byMonth, repos, activeDays: byDay.size };
}

function tokensOf(s: Sessions): Wrapped["tokens"] {
  if (s.total < MIN_TASKS || s.tokens === 0) return null;
  return { period: s.period, total: s.tokens, cacheReadShare: s.cacheRead / s.tokens };
}

function nightOf(s: Sessions): Wrapped["night"] {
  const sessions = sum(s.byHour.slice(0, NIGHT_END_HOUR));
  if (sessions < MIN_NIGHT_SESSIONS) return null;
  const peakHour = s.byHour.indexOf(Math.max(...s.byHour));
  return { period: s.period, sessions, byHour: s.byHour, peakHour };
}

function busiestOf(s: Sessions, rollup: Rollup): Wrapped["busiest"] {
  let day = "";
  let sessions = 0;
  for (const [d, n] of s.byDay)
    if (n > sessions || (n === sessions && d < day)) [day, sessions] = [d, n];
  if (sessions < MIN_BUSIEST_SESSIONS) return null;
  return { period: s.period, day, sessions, merged: rollup.mergedOn(day) };
}

/** Longest run of consecutive calendar days with a new session; the earliest run wins a tie. */
function streakOf(s: Sessions): Wrapped["streak"] {
  // Day numbers in UTC, so a daylight-saving change can't stretch or shrink a day.
  const days = [...s.byDay.keys()].sort();
  const dayNumber = (day: string) => Date.parse(`${day}T00:00:00Z`) / DAY_MS;
  let best = { days: 0, from: "", to: "" };
  let start = 0;
  days.forEach((day, i) => {
    if (i > 0 && dayNumber(day) - dayNumber(days[i - 1]!) !== 1) start = i;
    if (i - start + 1 > best.days) best = { days: i - start + 1, from: days[start]!, to: day };
  });
  return best.days < MIN_STREAK_DAYS ? null : { period: s.period, ...best };
}

// ── rollup ───────────────────────────────────────────────────────────────────────────────────────

/** One year of `daily_stats`, summed over repos and days. */
class Rollup {
  private readonly totals: Map<string, { total: number; firstDay: string }>;
  private readonly olderMetrics: string[];
  /** The last day the rollup has seen anything on: a rollup that stopped running ends here. */
  private readonly lastDay: string;

  constructor(
    private readonly db: Database,
    private readonly range: YearRange,
  ) {
    const rows = db
      .query<{ metric: string; total: number; firstDay: string }, [string, string]>(
        `SELECT metric, SUM(value) AS total, MIN(day) AS firstDay FROM daily_stats
         WHERE day BETWEEN ? AND ? AND metric NOT LIKE 'signal:%' GROUP BY metric`,
      )
      .all(range.first, range.last);
    this.totals = new Map(rows.map((r) => [r.metric, r]));
    this.olderMetrics = db
      .query<{ metric: string }, [string]>(
        `SELECT DISTINCT metric FROM daily_stats WHERE day < ? AND metric NOT LIKE 'signal:%'`,
      )
      .all(range.first)
      .map((r) => r.metric);
    const last = db.query<{ day: string | null }, []>(`SELECT MAX(day) AS day FROM daily_stats`);
    this.lastDay = earlier(last.get()?.day ?? "", range.last);
  }

  total(metric: string): number {
    return this.totals.get(metric)?.total ?? 0;
  }

  /** `[suffix, total]` of every metric that starts with `prefix`, largest first. */
  ranked(prefix: string): [string, number][] {
    return [...this.totals]
      .filter(([metric]) => metric.startsWith(prefix))
      .map(([metric, { total }]): [string, number] => [metric.slice(prefix.length), total])
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b, "en", { numeric: true }));
  }

  /** What the metrics starting with any of `prefixes` cover, or null when the year has none. */
  period(...prefixes: string[]): WrappedPeriod | null {
    const matches = (metric: string) => prefixes.some((p) => metric.startsWith(p));
    const firstDays = [...this.totals].filter(([m]) => matches(m)).map(([, t]) => t.firstDay);
    if (firstDays.length === 0) return null;
    const from = this.olderMetrics.some(matches) ? this.range.first : firstDays.reduce(earlier);
    return period(this.range, from, this.lastDay);
  }

  /** PRs merged on `day`, or null when the rollup doesn't cover it. */
  mergedOn(day: string): number | null {
    const covered = this.period("merged");
    if (!covered || day < covered.from || day > covered.to) return null;
    return this.db
      .query<{ n: number }, [string]>(
        `SELECT COALESCE(SUM(value), 0) AS n FROM daily_stats WHERE day = ? AND metric = 'merged'`,
      )
      .get(day)!.n;
  }
}

function sentBackOf(r: Rollup): { period: WrappedPeriod; share: number } | null {
  const covered = r.period("reviewer_outcome:review:", "reviewer_outcome:plan_gate:");
  const sentBack =
    r.total("reviewer_outcome:review:changes_requested") +
    r.total("reviewer_outcome:plan_gate:rework");
  const verdicts =
    sentBack +
    r.total("reviewer_outcome:review:clean") +
    r.total("reviewer_outcome:plan_gate:approved");
  if (!covered || verdicts < MIN_VERDICTS) return null;
  return { period: covered, share: sentBack / verdicts };
}

function reviewsOf(r: Rollup): Wrapped["reviews"] {
  const covered = r.period("reviewer_spawn:review", "reviewer_spawn:plan_gate");
  const pr = r.total("reviewer_spawn:review");
  const plan = r.total("reviewer_spawn:plan_gate");
  if (!covered || pr + plan < MIN_REVIEWS) return null;
  return { period: covered, pr, plan, sentBack: sentBackOf(r) };
}

function medianBucket(r: Rollup): { fromMinutes: number; toMinutes: number | null } {
  const counts = MERGE_BUCKET_MINUTES.map((edge) => r.total(`merge_minutes:${edge}`));
  const middle = sum(counts) / 2;
  let seen = 0;
  const i = counts.findIndex((n) => (seen += n) >= middle);
  return {
    fromMinutes: MERGE_BUCKET_MINUTES[i]!,
    toMinutes: MERGE_BUCKET_MINUTES[i + 1] ?? null,
  };
}

function firstTryOf(r: Rollup): { period: WrappedPeriod; share: number } | null {
  const covered = r.period("first_ci:");
  const passed = r.total("first_ci:success");
  const all = passed + r.total("first_ci:failure");
  return covered && all >= MIN_CI_CONCLUSIONS ? { period: covered, share: passed / all } : null;
}

function speedOf(r: Rollup): Wrapped["speed"] {
  const covered = r.period("merged");
  const merged = r.total("merged");
  if (!covered || merged < MIN_MERGES) return null;
  return { period: covered, merged, median: medianBucket(r), firstTry: firstTryOf(r) };
}

function bleatOf(r: Rollup): Wrapped["bleat"] {
  const covered = r.period("reply_word:", "reply_thanks");
  const [top, ...rest] = r.ranked("reply_word:").map(([word, count]) => ({ word, count }));
  if (!covered || !top || top.count < MIN_TOP_WORD) return null;
  return {
    period: covered,
    top,
    runnersUp: rest.slice(0, RUNNERS_UP),
    thanks: r.total("reply_thanks"),
  };
}

function blackSheepOf(r: Rollup): Wrapped["blackSheep"] {
  const covered = r.period("task_reviews:");
  const [top] = r.ranked("task_reviews:");
  if (!covered || !top || top[1] < MIN_TASK_REVIEWS) return null;
  return { period: covered, desig: top[0], reviews: top[1] };
}

// ── epics ────────────────────────────────────────────────────────────────────────────────────────

function epicsOf(db: Database, range: YearRange, today: string): Wrapped["epics"] {
  const { landed, first, older } = db
    .query<
      { landed: number; first: number | null; older: number },
      { $start: number; $end: number }
    >(
      `SELECT COUNT(*) FILTER (WHERE succeededAt >= $start) AS landed,
              MIN(succeededAt) FILTER (WHERE succeededAt >= $start) AS first,
              COUNT(*) FILTER (WHERE succeededAt < $start) AS older
       FROM epic_completed WHERE succeededAt < $end`,
    )
    .get({ $start: range.startMs, $end: range.endMs })!;
  if (first === null) return null;
  const from = older > 0 ? range.first : dayKey(first);
  return { period: period(range, from, earlier(today, range.last)), landed };
}

// ── shepherd type ────────────────────────────────────────────────────────────────────────────────

export interface ShepherdTypeInput {
  /** Share of sessions started at night. */
  nightShare: number;
  /** Sessions on the busiest day over the average day that had any. */
  peakRatio: number;
  streakDays: number;
  sentBackShare: number | null;
  /** Upper edge of the median session-to-merge bucket. */
  medianMergeMinutes: number | null;
}

/** The first rule that matches names the year, so the order is the priority. */
export function shepherdType(i: ShepherdTypeInput): ShepherdType {
  if (i.nightShare >= 0.15) return "insomram";
  if (i.streakDays >= 30) return "marathon";
  if (i.sentBackShare !== null && i.sentBackShare >= 0.25) return "critic";
  if (i.medianMergeMinutes !== null && i.medianMergeMinutes <= 60) return "sprinter";
  if (i.peakRatio >= 5) return "stampede";
  return "shepherd";
}

function typeOf(s: Sessions, w: Omit<Wrapped, "type">): ShepherdType {
  return shepherdType({
    // From the guarded section, like the others: too few nights for a card are too few for a type.
    nightShare: (w.night?.sessions ?? 0) / s.total,
    peakRatio: Math.max(...s.byDay.values()) / (s.total / s.byDay.size),
    streakDays: w.streak?.days ?? 0,
    sentBackShare: w.reviews?.sentBack?.share ?? null,
    medianMergeMinutes: w.speed?.median.toMinutes ?? null,
  });
}

/** `year` is a calendar year in the server's timezone, like every `daily_stats` day. */
export function buildWrapped(db: Database, year: number, now: number): Wrapped {
  const range = yearRange(year);
  const today = dayKey(now);
  const rollup = new Rollup(db, range);
  const s = readSessions(db, range, today);
  const wrapped = {
    year,
    tasks: s && tasksOf(s),
    tokens: s && tokensOf(s),
    busiest: s && busiestOf(s, rollup),
    night: s && nightOf(s),
    reviews: reviewsOf(rollup),
    speed: speedOf(rollup),
    bleat: bleatOf(rollup),
    blackSheep: blackSheepOf(rollup),
    streak: s && streakOf(s),
    epics: epicsOf(db, range, today),
  };
  return { ...wrapped, type: s && wrapped.tasks ? typeOf(s, wrapped) : null };
}
