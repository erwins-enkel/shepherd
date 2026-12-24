#!/usr/bin/env bun
/**
 * Fill the permanent `daily_stats` rollup from Shepherd's own backup snapshots, recovering daily
 * counts whose source rows were pruned before the rollup existed. Runs only when an operator asks:
 * by hand, or from the UI, which starts it as a child process (src/stats-import.ts). See
 * docs/backups.md ("Recover old daily stats").
 *
 *   bun scripts/import-stats-from-backups.ts [--write] [--map-repo old=new]... [file...]
 *   bun scripts/import-stats-from-backups.ts --json    # JsonRequest on stdin, ImportReport on stdout
 *
 * The source rows of the live DB and every snapshot are unioned by primary key, newest version
 * first, in an in-memory DB; the rollup's own code then counts that union. Merging per-snapshot
 * counts instead would count overlapping rows wrongly.
 *
 * Snapshots hold secrets, so they are unpacked and opened in memory only: nothing but the final
 * write to the live DB ever reaches the disk. Never print row contents.
 */
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { gunzipSync } from "bun";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { resolveBackupDir, resolveDbPath } from "../src/backup-paths";
import { raiseDailyStats, rollupDailyStats, type DailyStat } from "../src/daily-stats";
import { dayKey } from "../src/judge-spend";
import { BUSY_TIMEOUT_MS, parseTs } from "./backup";

const DAY_MS = 24 * 60 * 60 * 1000;

/** The tables the rollup counts. `at` dates a row; `changed` are the times it was last touched.
 *  If the rollup ever reads another table, it fails on the union ("no such table") until that
 *  table is listed here, or in LOOKUPS. */
const SOURCES = [
  { table: "signals", at: "ts", changed: ["ts"] },
  { table: "reviewer_spawns", at: "spawnedAt", changed: ["spawnedAt", "completedAt"] },
  { table: "delivery_facts", at: "createdAt", changed: ["createdAt", "updatedAt"] },
] as const;
type Source = (typeof SOURCES)[number];

/** Where the rollup looks up a task's designation. Only these columns are copied; the rows are not
 *  counted themselves, so they are no part of the report. */
const LOOKUPS = [
  { table: "sessions", key: "id" },
  { table: "session_usage", key: "sessionId" },
] as const;

export interface ImportOptions {
  dbPath: string;
  backupDir: string;
  /** Extra snapshots, plain `.db` or gzipped. */
  files?: string[];
  /** Old repo path → current repo path. */
  repoMap?: Map<string, string>;
  write?: boolean;
  /** What the operator saw in the preview; a run that differs is refused before it writes. */
  expect?: {
    /** File names of the snapshots that contributed rows. */
    snapshots: string[];
    /** The preview's `unknownRepos` paths. */
    repos: string[];
  };
}

/** Stdin of `--json`. */
export interface JsonRequest {
  dbPath: string;
  backupDir: string;
  /** Old repo path → current repo path. */
  repoMap: Record<string, string>;
  write: boolean;
  expect?: ImportOptions["expect"];
}

/** Exit code of `--json` when the backups no longer match `expect`. */
export const EXIT_CHANGED = 3;

class BackupsChangedError extends Error {}

export interface SnapshotReport {
  file: string;
  asOf: number;
  /** Rows no newer snapshot and not the live DB hold: table → month → count. */
  added: Record<string, Record<string, number>>;
  missingTables: string[];
}

export interface ImportReport {
  /** Oldest first. */
  snapshots: SnapshotReport[];
  /** Month and metric totals the snapshots raise. `before` already includes live rows that the next
   *  rollup would count anyway, so those never look recovered. */
  months: { month: string; metric: string; before: number; after: number; entries: number }[];
  /** Entries the snapshots raise or add: the sum over `months`. */
  recovered: number;
  /** Entries `--write` raises or adds; with `write`, the number it did. */
  raised: number;
  /** Metric families first recorded after `firstDay`; what came before is unknown. */
  lateMetrics: { family: string; from: string }[];
  firstDay: string | null;
  /** Stretches of over a day that no snapshot is known to cover. */
  gaps: { table: string; from: string; to: string }[];
  unknownRepos: {
    repoPath: string;
    rows: number;
    from: string;
    to: string;
    configured: boolean;
    onDisk: boolean;
    /** The live DB already counts this path, so it can no longer be mapped. */
    counted: boolean;
  }[];
  /** Paths a renamed repo can be mapped to. */
  knownRepos: string[];
  written: boolean;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

function columns(db: Database, table: string): string[] {
  return db
    .query<{ name: string }, []>(`PRAGMA table_info(${table})`)
    .all()
    .map((c) => c.name);
}

/** Open a snapshot from memory after checking that it is an intact Shepherd DB. */
function openSnapshot(file: string): Database {
  for (const suffix of ["-wal", "-journal"]) {
    const sidecar = file + suffix;
    if (existsSync(sidecar) && statSync(sidecar).size > 0)
      throw new Error(`has unmerged changes in ${basename(sidecar)}`);
  }
  const raw = readFileSync(file);
  const gzipped = raw[0] === 0x1f && raw[1] === 0x8b;
  const db = Database.deserialize(gzipped ? gunzipSync(raw) : raw, true);
  try {
    const check = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
    if (check.length !== 1 || check[0]?.integrity_check !== "ok")
      throw new Error("integrity_check failed");
    if (SOURCES.every((s) => columns(db, s.table).length === 0))
      throw new Error("not a Shepherd database");
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Run `fn` on an opened snapshot, naming the file in any error. */
function withSnapshot<T>(file: string, fn: (db: Database) => T): T {
  try {
    const db = openSnapshot(file);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  } catch (err) {
    throw new Error(`${file}: ${message(err)}`, { cause: err });
  }
}

/** When a snapshot was taken: from its name, else the newest time any source row carries. */
function snapshotTime(file: string): number {
  const named = parseTs(basename(file));
  if (named) return named.getTime();
  return withSnapshot(file, (db) => {
    let newest = 0;
    for (const s of SOURCES) {
      const have = columns(db, s.table);
      for (const col of s.changed.filter((c) => have.includes(c))) {
        const row = db.query<{ t: number | null }, []>(`SELECT MAX(${col}) AS t FROM ${s.table}`);
        newest = Math.max(newest, row.get()?.t ?? 0);
      }
    }
    return newest;
  });
}

/** The in-memory union of source rows. Sources must be added newest first. */
class Union {
  readonly db = new Database(":memory:");
  /** table → covered stretches: oldest row → time of the snapshot. */
  readonly covered: { table: string; from: number; to: number }[] = [];
  readonly mapped = new Set<string>();
  private readonly keys = new Map<string, string>();

  constructor(
    live: Database,
    private readonly repoMap: Map<string, string>,
  ) {
    for (const table of [...SOURCES.map((s) => s.table), "daily_stats"]) {
      const ddl = live
        .query<{ sql: string }, [string]>(
          `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
        )
        .get(table)?.sql;
      if (!ddl)
        throw new Error(`the live DB has no ${table} table; update and start Shepherd first`);
      this.db.run(ddl);
    }
    for (const { table } of SOURCES) {
      const pk = this.db
        .query<{ name: string; pk: number }, []>(`PRAGMA table_info(${table})`)
        .all()
        .filter((c) => c.pk > 0)
        .map((c) => c.name);
      this.keys.set(table, pk.join(", "));
    }
    for (const { table, key } of LOOKUPS)
      this.db.run(`CREATE TABLE ${table} (${key} TEXT PRIMARY KEY, desig TEXT NOT NULL)`);
  }

  /** Add the rows not held yet; returns them counted by table and month, and absent tables. */
  add(from: Database, asOf: number): Pick<SnapshotReport, "added" | "missingTables"> {
    const added: SnapshotReport["added"] = {};
    const missingTables: string[] = [];
    this.db.transaction(() => {
      for (const source of SOURCES) {
        const have = columns(from, source.table);
        if (have.length === 0) missingTables.push(source.table);
        else added[source.table] = this.addTable(from, source, have, asOf);
      }
      for (const lookup of LOOKUPS) this.addDesignations(from, lookup);
    })();
    return { added, missingTables };
  }

  /** Snapshots older than a lookup table just don't know those designations. */
  private addDesignations(from: Database, { table, key }: (typeof LOOKUPS)[number]): void {
    if (!columns(from, table).includes("desig")) return;
    const insert = this.db.query<unknown, [string, string]>(
      `INSERT INTO ${table} VALUES (?, ?) ON CONFLICT(${key}) DO NOTHING`,
    );
    const rows = from.query<{ id: string; desig: string }, []>(
      `SELECT ${key} AS id, desig FROM ${table} WHERE desig IS NOT NULL`,
    );
    for (const r of rows.iterate()) insert.run(r.id, r.desig);
  }

  private addTable(
    from: Database,
    { table, at }: Source,
    have: string[],
    asOf: number,
  ): Record<string, number> {
    const cols = columns(this.db, table).filter((c) => have.includes(c));
    // DO NOTHING on the key only: any other violated constraint must throw, not drop the row.
    const insert = this.db.query<unknown, SQLQueryBindings[]>(
      `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
       ON CONFLICT(${this.keys.get(table)}) DO NOTHING`,
    );
    const months: Record<string, number> = {};
    let oldest = Infinity;
    const rows = from.query<Record<string, SQLQueryBindings>, []>(
      `SELECT ${cols.join(", ")} FROM ${table}`,
    );
    for (const row of rows.iterate()) {
      const ts = Number(row[at]);
      oldest = Math.min(oldest, ts);
      this.mapRepo(row);
      if (insert.run(...cols.map((c) => row[c] ?? null)).changes === 0) continue;
      const month = dayKey(ts).slice(0, 7);
      months[month] = (months[month] ?? 0) + 1;
    }
    if (oldest !== Infinity) this.covered.push({ table, from: oldest, to: asOf });
    return months;
  }

  private mapRepo(row: Record<string, SQLQueryBindings>): void {
    const target = this.repoMap.get(String(row.repoPath));
    if (target === undefined) return;
    this.mapped.add(String(row.repoPath));
    row.repoPath = target;
  }
}

function repoPaths(db: Database, tables: string[]): Set<string> {
  const sql = tables.map((t) => `SELECT repoPath FROM ${t}`).join(" UNION ");
  return new Set(
    db
      .query<{ repoPath: string }, []>(sql)
      .all()
      .map((r) => r.repoPath),
  );
}

/** Paths the live DB knows, and paths it already has counts or countable rows for. */
const knownPaths = (live: Database) =>
  repoPaths(live, ["signals", "delivery_facts", "sessions", "repo_config"]);
const countedPaths = (live: Database) =>
  repoPaths(live, ["daily_stats", "signals", "delivery_facts"]);

/** Counts are never lowered, so a mapping that would count a row under both paths, or under a
 *  mistyped one, could not be undone. Refuse it up front. */
function checkRepoMap(live: Database, repoMap: Map<string, string>): void {
  const known = knownPaths(live);
  const counted = countedPaths(live);
  for (const [from, to] of repoMap) {
    const fail = (why: string) => {
      throw new Error(`--map-repo ${from}=${to}: ${why}`);
    };
    if (repoMap.has(to)) fail(`${to} is itself mapped`);
    if (!known.has(to)) fail(`the live DB does not know ${to}`);
    if (counted.has(from)) fail(`the live DB already counts ${from}; mapping it would count twice`);
  }
}

function findGaps(covered: Union["covered"]): ImportReport["gaps"] {
  const gaps: ImportReport["gaps"] = [];
  for (const { table } of SOURCES) {
    let end: number | null = null;
    for (const c of covered.filter((c) => c.table === table).sort((a, b) => a.to - b.to)) {
      if (end !== null && c.from - end > DAY_MS)
        gaps.push({ table, from: dayKey(end), to: dayKey(c.from) });
      end = c.to;
    }
  }
  return gaps;
}

function findUnknownRepos(live: Database, union: Database): ImportReport["unknownRepos"] {
  const active = repoPaths(live, ["signals", "delivery_facts", "sessions"]);
  const configured = repoPaths(live, ["repo_config"]);
  const counted = countedPaths(live);
  return union
    .query<{ repoPath: string; n: number; a: number; b: number }, []>(
      `SELECT repoPath, COUNT(*) AS n, MIN(t) AS a, MAX(t) AS b FROM (
         SELECT repoPath, ts AS t FROM signals
         UNION ALL SELECT repoPath, createdAt FROM delivery_facts)
       GROUP BY repoPath ORDER BY repoPath`,
    )
    .all()
    .filter((r) => !active.has(r.repoPath))
    .map((r) => ({
      repoPath: r.repoPath,
      rows: r.n,
      from: dayKey(r.a),
      to: dayKey(r.b),
      configured: configured.has(r.repoPath),
      onDisk: existsSync(r.repoPath),
      counted: counted.has(r.repoPath),
    }));
}

const readStats = (db: Database) =>
  db
    .query<DailyStat, []>(`SELECT day, repoPath, metric, value FROM daily_stats ORDER BY day`)
    .all();

const statKey = (s: DailyStat) => JSON.stringify([s.day, s.repoPath, s.metric]);

/** The stored counts, raised by a rollup of the live rows the union holds so far. */
function readBaseline(live: Database, union: Database): DailyStat[] {
  rollupDailyStats(union);
  const best = new Map(readStats(live).map((s) => [statKey(s), s]));
  for (const s of readStats(union))
    if (s.value > (best.get(statKey(s))?.value ?? 0)) best.set(statKey(s), s);
  union.run(`DELETE FROM daily_stats`);
  return [...best.values()];
}

const countEntries = (months: ImportReport["months"]) => months.reduce((n, m) => n + m.entries, 0);

/** Refuse to write anything the operator did not see in the preview. */
function checkExpected(
  expect: NonNullable<ImportOptions["expect"]>,
  repoMap: Map<string, string>,
  report: ImportReport,
): void {
  const present = new Set(report.snapshots.map((s) => basename(s.file)));
  const gone = expect.snapshots.find((f) => !present.has(f));
  if (gone) throw new BackupsChangedError(`${gone} was in the preview and is gone`);
  // A chosen new path can be unknown itself, when only repo_config lists it.
  const asked = new Set([...expect.repos, ...repoMap.values()]);
  const extra = report.unknownRepos.find((r) => !asked.has(r.repoPath));
  if (extra) throw new BackupsChangedError(`${extra.repoPath} was not in the preview`);
}

/** What raising `stored` to `counted` changes, by month and metric. */
function compare(stored: DailyStat[], counted: DailyStat[]): ImportReport["months"] {
  const months = new Map<string, ImportReport["months"][number]>();
  const bucket = (s: DailyStat) => {
    const month = s.day.slice(0, 7);
    const key = `${month} ${s.metric}`;
    let m = months.get(key);
    if (!m) months.set(key, (m = { month, metric: s.metric, before: 0, after: 0, entries: 0 }));
    return m;
  };
  const values = new Map<string, number>();
  for (const s of stored) {
    values.set(statKey(s), s.value);
    const m = bucket(s);
    m.before += s.value;
    m.after += s.value;
  }
  for (const s of counted) {
    const gain = s.value - (values.get(statKey(s)) ?? 0);
    if (gain <= 0) continue;
    const m = bucket(s);
    m.after += gain;
    m.entries++;
  }
  return [...months.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([, m]) => m)
    .filter((m) => m.entries > 0);
}

/** `counted` is ordered by day, so the first sighting of a family is its first day. */
function findLateMetrics(counted: DailyStat[]): Pick<ImportReport, "firstDay" | "lateMetrics"> {
  const firstDay = counted[0]?.day ?? null;
  const first = new Map<string, string>();
  for (const s of counted) {
    const family = s.metric.split(":", 1)[0] ?? s.metric;
    if (!first.has(family)) first.set(family, s.day);
  }
  const lateMetrics = [...first]
    .filter(([, from]) => from !== firstDay)
    .map(([family, from]) => ({ family, from }));
  return { firstDay, lateMetrics };
}

function listSnapshots(opts: ImportOptions): { file: string; asOf: number }[] {
  const inDir = existsSync(opts.backupDir)
    ? readdirSync(opts.backupDir)
        .filter((f) => parseTs(f) !== null)
        .map((f) => join(opts.backupDir, f))
    : [];
  const files = [...inDir, ...(opts.files ?? [])];
  if (files.length === 0) throw new Error(`no snapshots in ${opts.backupDir} and no files given`);
  return files.map((file) => ({ file, asOf: snapshotTime(file) })).sort((a, b) => b.asOf - a.asOf);
}

function writeStats(dbPath: string, stats: DailyStat[]): number {
  const db = new Database(dbPath, { readwrite: true, create: false });
  try {
    db.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    return db.transaction(() => raiseDailyStats(db, stats)).immediate();
  } finally {
    db.close();
  }
}

export function importStats(opts: ImportOptions): ImportReport {
  if (!existsSync(opts.dbPath)) throw new Error(`no live DB at ${opts.dbPath}`);
  const repoMap = opts.repoMap ?? new Map<string, string>();
  const live = new Database(opts.dbPath, { readonly: true });
  let union: Union | undefined;
  try {
    live.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    union = new Union(live, repoMap);
    const { db, covered, mapped } = union;
    checkRepoMap(live, repoMap);
    const files = listSnapshots(opts);

    union.add(live, Date.now());
    const baseline = readBaseline(live, db);
    const snapshots = files.map(({ file, asOf }) => ({
      file,
      asOf,
      ...withSnapshot(file, (snap) => union!.add(snap, asOf)),
    }));
    for (const from of repoMap.keys())
      if (!mapped.has(from)) throw new Error(`--map-repo: no row in any snapshot uses ${from}`);

    rollupDailyStats(db);
    const counted = readStats(db);
    const months = compare(baseline, counted);
    const report: ImportReport = {
      snapshots: snapshots.reverse(),
      months,
      recovered: countEntries(months),
      raised: countEntries(compare(readStats(live), counted)),
      ...findLateMetrics(counted),
      gaps: findGaps(covered),
      unknownRepos: findUnknownRepos(live, db),
      knownRepos: [...knownPaths(live)].sort(),
      written: false,
    };
    if (opts.expect) checkExpected(opts.expect, repoMap, report);
    // Last step: any failure above leaves the live DB untouched.
    if (!opts.write) return report;
    return { ...report, raised: writeStats(opts.dbPath, counted), written: true };
  } finally {
    union?.db.close();
    live.close();
  }
}

function formatSnapshot(s: SnapshotReport): string[] {
  const lines = Object.entries(s.added).flatMap(([table, months]) =>
    Object.entries(months)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([month, n]) => `    ${month}  ${table}  +${n}`),
  );
  const missing = s.missingTables.map((t) => `    no ${t} table: its counts are unknown here`);
  const body = [...lines, ...missing];
  return [`  ${basename(s.file)}`, ...(body.length > 0 ? body : ["    nothing new"])];
}

function formatUnknownRepos(repos: ImportReport["unknownRepos"]): string[] {
  if (repos.length === 0) return [];
  return [
    "",
    "Repos without activity in the live DB (deleted, or renamed since):",
    ...repos.map(
      (r) =>
        `  ${r.repoPath}  ${r.rows} rows, ${r.from} to ${r.to}` +
        `${r.configured ? ", still configured" : ""}${r.onDisk ? "" : ", not on disk"}` +
        `${r.counted ? ", already counted (can't be mapped)" : ""}`,
    ),
    "  Pass --map-repo old=new for each renamed one BEFORE using --write: counts stored under an",
    "  old path stay there for good.",
  ];
}

export function formatReport(r: ImportReport): string {
  const coverage = [
    ...r.lateMetrics.map(
      (m) => `  ${m.family}: first recorded ${m.from}; earlier days unknown, nothing written`,
    ),
    ...r.gaps.map((g) => `  ${g.table}: possible gap ${g.from} to ${g.to}, no snapshot covers it`),
  ];
  return [
    "Rows only this snapshot contributes:",
    ...r.snapshots.flatMap(formatSnapshot),
    "",
    "Totals the snapshots raise, by month (now -> after import, day entries raised):",
    ...(r.months.length > 0
      ? r.months.map((m) => `  ${m.month}  ${m.metric}  ${m.before} -> ${m.after}  (${m.entries})`)
      : ["  none"]),
    "",
    `Coverage (counts start ${r.firstDay ?? "nowhere: no source rows found"}):`,
    ...(coverage.length > 0 ? coverage : ["  no known gaps"]),
    ...formatUnknownRepos(r.unknownRepos),
    "",
    r.written
      ? `Raised ${r.raised} daily_stats entries.`
      : `Dry run, nothing written. --write would raise ${r.raised} daily_stats entries.`,
  ].join("\n");
}

export function parseRepoMap(specs: string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const spec of specs) {
    const [from, to, ...rest] = spec.split("=");
    if (!from || !to || rest.length > 0) throw new Error(`--map-repo ${spec}: expected old=new`);
    if (map.has(from)) throw new Error(`--map-repo: ${from} is mapped twice`);
    map.set(from, to);
  }
  return map;
}

/** The UI's mode. Snapshot paths are cut to file names; the caller never needs more. */
async function mainJson(): Promise<void> {
  // Under memory pressure the kernel should pick this process, not the server or an agent.
  if (process.platform === "linux") writeFileSync("/proc/self/oom_score_adj", "1000");
  const { repoMap, ...req } = (await Bun.stdin.json()) as JsonRequest;
  const report = importStats({ ...req, repoMap: new Map(Object.entries(repoMap)) });
  const snapshots = report.snapshots.map((s) => ({ ...s, file: basename(s.file) }));
  await Bun.write(Bun.stdout, JSON.stringify({ ...report, snapshots }));
}

async function main(): Promise<void> {
  if (process.argv.slice(2).join() === "--json") return mainJson();
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      write: { type: "boolean", default: false },
      "map-repo": { type: "string", multiple: true, default: [] },
    },
  });
  const opts: ImportOptions = {
    dbPath: resolveDbPath(),
    backupDir: resolveBackupDir(),
    files: positionals,
    repoMap: parseRepoMap(values["map-repo"]),
    write: values.write,
  };
  console.log(`Live DB:   ${opts.dbPath}`);
  console.log(`Backups:   ${opts.backupDir}`);
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  console.log(`Timezone:  ${zone} (must be the server's: days are local)\n`);
  console.log(formatReport(importStats(opts)));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`[import-stats] FAILED, nothing written: ${message(err)}`);
    process.exit(err instanceof BackupsChangedError ? EXIT_CHANGED : 1);
  });
}
