import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { gzipSync } from "bun";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EXIT_CHANGED,
  formatReport,
  importStats,
  parseRepoMap,
  type ImportOptions,
  type JsonRequest,
} from "../scripts/import-stats-from-backups";
import { formatTs } from "../scripts/backup";
import { rollupDailyStats, type DailyStat } from "../src/daily-stats";
import { SessionStore } from "../src/store";

const MIN = 60_000;
/** Local noon on a day of 2026 (month from 1), so results don't depend on the host timezone. */
const at = (month: number, day: number) => new Date(2026, month - 1, day, 12).getTime();
const REPO = "/repos/alpha";

let dir: string;
let backupDir: string;
let livePath: string;
let live: Database;
let dbs: Database[];
let seq = 0;

/** A DB file with the current schema. */
function createDb(name: string): Database {
  const path = join(dir, name);
  new SessionStore(path);
  const db = new Database(path);
  dbs.push(db);
  return db;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "import-stats-"));
  backupDir = join(dir, "backups");
  mkdirSync(backupDir);
  dbs = [];
  livePath = join(dir, "live.db");
  live = createDb("live.db");
});
afterEach(() => {
  for (const db of dbs) db.close();
  rmSync(dir, { recursive: true, force: true });
});

const signal = (db: Database, id: string, ts: number, repoPath = REPO) =>
  db.run(
    `INSERT INTO signals (id, repoPath, kind, payload, ts) VALUES (?,?,'reply','secret text',?)`,
    [id, repoPath, ts],
  );
const spawn = (db: Database, id: string, spawnedAt: number) =>
  db.run(
    `INSERT INTO reviewer_spawns (reviewerSessionId, taskSessionId, kind, worktreePath, spawnedAt)
     VALUES (?,'t','review','/wt',?)`,
    [id, spawnedAt],
  );
const fact = (db: Database, id: string, createdAt: number, mergedAt: number | null = null) =>
  db.run(
    `INSERT INTO delivery_facts (sessionId, repoPath, createdAt, mergedAt, updatedAt)
     VALUES (?,?,?,?,?)`,
    [id, REPO, createdAt, mergedAt, mergedAt ?? createdAt],
  );

/** Gzip a DB seeded by `seed` into the backup dir, as scripts/backup.ts would have at `ts`. */
function snapshot(ts: number, seed: (db: Database) => void): string {
  const name = `snap${seq++}.db`;
  seed(createDb(name));
  const file = join(backupDir, `shepherd-${formatTs(new Date(ts))}.db.gz`);
  writeFileSync(file, gzipSync(readFileSync(join(dir, name))));
  return file;
}

const run = (over: Partial<ImportOptions> = {}) =>
  importStats({ dbPath: livePath, backupDir, ...over });
const stats = (db: Database = live) =>
  db
    .query<DailyStat, []>(`SELECT * FROM daily_stats ORDER BY day, repoPath, metric`)
    .all()
    .map((s) => `${s.day} ${s.repoPath} ${s.metric} ${s.value}`);

test("overlapping snapshots and live rows are counted once", () => {
  snapshot(at(6, 30), (db) => {
    signal(db, "a", at(6, 10));
    signal(db, "b", at(6, 10));
  });
  snapshot(at(7, 31), (db) => {
    signal(db, "b", at(6, 10));
    signal(db, "c", at(6, 10));
    signal(db, "d", at(7, 5));
  });
  signal(live, "d", at(7, 5));
  signal(live, "e", at(7, 5));

  const report = run({ write: true });
  expect(stats()).toEqual([
    `2026-06-10 ${REPO} signal:reply 3`,
    `2026-07-05 ${REPO} signal:reply 2`,
  ]);
  // Each row is credited to the newest snapshot holding it, and to none when live holds it.
  expect(report.snapshots.map((s) => s.added.signals)).toEqual([
    { "2026-06": 1 },
    { "2026-06": 2 },
  ]);
});

test("the newest version of a row wins, so late-filled values count once", () => {
  snapshot(at(9, 30), (db) => {
    fact(db, "s1", at(9, 20));
    spawn(db, "r1", at(9, 20));
  });
  snapshot(at(10, 31), (db) => {
    fact(db, "s1", at(9, 20), at(9, 20) + 7 * MIN);
    spawn(db, "r1", at(9, 20));
    db.run(`UPDATE reviewer_spawns SET outcome = 'approved'`);
  });
  run({ write: true });
  expect(stats()).toEqual([
    "2026-09-20  reviewer_outcome:review:approved 1",
    "2026-09-20  reviewer_spawn:review 1",
    `2026-09-20 ${REPO} merge_minutes:5 1`,
    `2026-09-20 ${REPO} merged 1`,
  ]);
});

test("the imported counts equal the rollup's own over the complete rows", () => {
  const seedOld = (db: Database) => {
    signal(db, "a", at(8, 1));
    spawn(db, "r1", at(8, 2));
    fact(db, "s1", at(8, 3), at(8, 4));
  };
  const seedNew = (db: Database) => {
    signal(db, "b", at(9, 1));
    spawn(db, "r2", at(9, 2));
    fact(db, "s2", at(9, 3), at(9, 4));
  };
  snapshot(at(8, 31), seedOld);
  seedNew(live);
  const complete = createDb("complete.db");
  seedOld(complete);
  seedNew(complete);
  rollupDailyStats(complete);

  run({ write: true });
  expect(stats()).toEqual(stats(complete));
});

test("reviews and replies are counted for tasks only a snapshot still knows", () => {
  snapshot(at(6, 30), (db) => {
    spawn(db, "r1", at(6, 10));
    spawn(db, "r2", at(6, 10));
    db.run(
      `INSERT INTO session_usage (sessionId, desig, repoPath, model, input, output, cacheRead,
         cacheWrite, total, weightedUnits, cacheReadUnits, messageCount, createdAt, archivedAt,
         snapshotAt) VALUES ('t', 'TASK-7', ?, 'm', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)`,
      [REPO],
    );
    signal(db, "a", at(6, 10));
    db.run(`UPDATE signals SET payload = 'yes'`);
  });
  // Older than the usage table: no designations, but no failure either.
  snapshot(at(5, 31), (db) => {
    db.run(`DROP TABLE session_usage_bucket`);
    db.run(`DROP TABLE session_usage`);
    spawn(db, "r0", at(5, 10));
  });
  run({ write: true });
  expect(stats()).toEqual([
    "2026-05-10  reviewer_spawn:review 1",
    "2026-05-10  task_reviews:TASK-7 1",
    "2026-06-10  reviewer_spawn:review 2",
    "2026-06-10  task_reviews:TASK-7 2",
    `2026-06-10 ${REPO} reply_word:yes 1`,
    `2026-06-10 ${REPO} signal:reply 1`,
  ]);
});

test("a renamed repo: rows held under the new path count there, others only when mapped", () => {
  const OLD = "/repos/old-name";
  snapshot(at(6, 30), (db) => {
    signal(db, "gone", at(6, 10), OLD);
    signal(db, "kept", at(6, 20), OLD);
  });
  signal(live, "kept", at(6, 20));
  // A stale config row must not hide the old path.
  live.run(`INSERT INTO repo_config (repoPath, updatedAt) VALUES (?, 0)`, [OLD]);

  const unmapped = run();
  expect(unmapped.unknownRepos).toEqual([
    {
      repoPath: OLD,
      rows: 1,
      from: "2026-06-10",
      to: "2026-06-10",
      configured: true,
      onDisk: false,
      counted: false,
    },
  ]);
  expect(formatReport(unmapped)).toContain(OLD);

  const mapped = run({ repoMap: new Map([[OLD, REPO]]), write: true });
  expect(mapped.unknownRepos).toEqual([]);
  expect(stats()).toEqual([
    `2026-06-10 ${REPO} signal:reply 1`,
    `2026-06-20 ${REPO} signal:reply 1`,
  ]);
});

test("without a mapping an old path keeps its own counts", () => {
  snapshot(at(6, 30), (db) => signal(db, "gone", at(6, 10), "/repos/old-name"));
  run({ write: true });
  expect(stats()).toEqual(["2026-06-10 /repos/old-name signal:reply 1"]);
  // Those counts can't be lowered, so mapping the path afterwards would count them twice.
  signal(live, "x", at(7, 1));
  expect(() => run({ repoMap: new Map([["/repos/old-name", REPO]]), write: true })).toThrow(
    "count twice",
  );
});

test("mappings that can't be right are refused", () => {
  snapshot(at(6, 30), (db) => signal(db, "a", at(6, 10), "/repos/old"));
  signal(live, "x", at(7, 1));
  const map = (...pairs: [string, string][]) => run({ repoMap: new Map(pairs), write: true });
  expect(() => map(["/repos/old", "/repos/typo"])).toThrow("does not know /repos/typo");
  expect(() => map(["/repos/typo", REPO])).toThrow("no row in any snapshot uses /repos/typo");
  expect(() => map(["/repos/old", "/repos/mid"], ["/repos/mid", REPO])).toThrow("is itself mapped");
  expect(() => map([REPO, "/repos/old"])).toThrow();
  expect(() => parseRepoMap(["nope"])).toThrow("expected old=new");
  expect(() => parseRepoMap(["a=b", "a=c"])).toThrow("mapped twice");
  expect(stats()).toEqual([]);
});

test("a missing table or column is reported, never written as zero", () => {
  snapshot(at(6, 30), (db) => {
    db.run(`DROP TABLE delivery_facts`);
    db.run(`ALTER TABLE reviewer_spawns DROP COLUMN outcome`);
    signal(db, "a", at(6, 10));
    spawn(db, "r1", at(6, 10));
  });
  spawn(live, "r2", at(9, 1));
  live.run(`UPDATE reviewer_spawns SET outcome = 'approved'`);
  fact(live, "s1", at(9, 1), at(9, 2));

  const report = run({ write: true });
  expect(stats().filter((s) => s.startsWith("2026-06"))).toEqual([
    "2026-06-10  reviewer_spawn:review 1",
    `2026-06-10 ${REPO} signal:reply 1`,
  ]);
  expect(report.snapshots[0]?.missingTables).toEqual(["delivery_facts"]);
  expect(report.firstDay).toBe("2026-06-10");
  expect(report.lateMetrics).toEqual([
    { family: "reviewer_outcome", from: "2026-09-01" },
    { family: "merge_minutes", from: "2026-09-02" },
    { family: "merged", from: "2026-09-02" },
  ]);
});

test("a stretch no snapshot covers is reported", () => {
  snapshot(at(3, 31), (db) => signal(db, "a", at(3, 10)));
  snapshot(at(8, 31), (db) => signal(db, "b", at(7, 2)));
  signal(live, "c", at(8, 20));
  expect(run().gaps).toEqual([{ table: "signals", from: "2026-03-31", to: "2026-07-02" }]);
});

test("a second run changes nothing, and a higher stored count is kept", () => {
  snapshot(at(6, 30), (db) => {
    signal(db, "a", at(6, 10));
    signal(db, "b", at(6, 11));
  });
  live.run(`INSERT INTO daily_stats VALUES ('2026-06-10', ?, 'signal:reply', 5)`, [REPO]);
  const planned = run();
  expect(planned.raised).toBe(1);
  expect(run({ write: true }).raised).toBe(1);
  const after = stats();
  expect(after).toEqual([`2026-06-10 ${REPO} signal:reply 5`, `2026-06-11 ${REPO} signal:reply 1`]);
  expect(run({ write: true })).toMatchObject({ raised: 0, months: [] });
  expect(stats()).toEqual(after);
});

test("only what the snapshots add counts as recovered", () => {
  // Stored earlier and pruned from the live tables since, but still in the snapshot.
  live.run(`INSERT INTO daily_stats VALUES ('2026-06-10', ?, 'signal:reply', 1)`, [REPO]);
  snapshot(at(6, 30), (db) => signal(db, "a", at(6, 10)));
  // Live, but not rolled up yet.
  signal(live, "today", at(9, 1));
  expect(run()).toMatchObject({ recovered: 0, months: [], raised: 1 });

  snapshot(at(7, 31), (db) => signal(db, "b", at(7, 10)));
  expect(run()).toMatchObject({
    recovered: 1,
    months: [{ month: "2026-07", metric: "signal:reply", before: 0, after: 1, entries: 1 }],
  });
});

test("an import that differs from its preview writes nothing", () => {
  const old = snapshot(at(6, 30), (db) => signal(db, "a", at(6, 10), "/repos/gone"));
  const idle = snapshot(at(7, 31), () => {});
  signal(live, "x", at(8, 1));
  const name = (file: string) => file.slice(backupDir.length + 1);
  const expected = { snapshots: [name(old)], repos: ["/repos/gone"] };

  expect(() => run({ write: true, expect: { ...expected, repos: [] } })).toThrow(
    "/repos/gone was not in the preview",
  );
  const bytes = readFileSync(old);
  rmSync(old);
  expect(() => run({ write: true, expect: expected })).toThrow("is gone");
  expect(stats()).toEqual([]);

  // Losing a snapshot that contributed nothing doesn't matter.
  writeFileSync(old, bytes);
  rmSync(idle);
  expect(run({ write: true, expect: expected }).written).toBe(true);
});

test("a repo can be mapped to a path that only repo_config knows", () => {
  const file = snapshot(at(6, 30), (db) => signal(db, "a", at(6, 10), "/repos/old"));
  live.run(`INSERT INTO repo_config (repoPath, updatedAt) VALUES (?, 0)`, [REPO]);
  const preview = run();
  expect(preview.knownRepos).toEqual([REPO]);
  run({
    write: true,
    repoMap: new Map([["/repos/old", REPO]]),
    expect: {
      snapshots: [file.slice(backupDir.length + 1)],
      repos: preview.unknownRepos.map((r) => r.repoPath),
    },
  });
  expect(stats()).toEqual([`2026-06-10 ${REPO} signal:reply 1`]);
});

test("a path with stored counts is marked as no longer mappable", () => {
  live.run(`INSERT INTO daily_stats VALUES ('2026-06-10', '/repos/old', 'signal:reply', 1)`);
  signal(live, "x", at(8, 1));
  snapshot(at(6, 30), (db) => signal(db, "a", at(6, 10), "/repos/old"));
  expect(run()).toMatchObject({
    unknownRepos: [{ repoPath: "/repos/old", counted: true }],
    knownRepos: [REPO],
  });
});

test("--json: request on stdin, report on stdout, any repo path, own exit code when changed", () => {
  const OLD = "/repos/a=b";
  const file = snapshot(at(6, 30), (db) => signal(db, "a", at(6, 10), OLD));
  signal(live, "x", at(8, 1));
  const json = (over: Partial<JsonRequest>) => {
    const p = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "../scripts/import-stats-from-backups.ts"),
        "--json",
      ],
      {
        stdin: Buffer.from(
          JSON.stringify({ dbPath: livePath, backupDir, repoMap: {}, write: false, ...over }),
        ),
      },
    );
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };
  const preview = json({});
  expect(preview.code).toBe(0);
  expect(preview.out).not.toContain("secret text");
  expect(JSON.parse(preview.out)).toMatchObject({
    written: false,
    snapshots: [{ file: file.slice(backupDir.length + 1) }],
    unknownRepos: [{ repoPath: OLD }],
  });
  const changed = json({ write: true, expect: { snapshots: ["other"], repos: [OLD] } });
  expect(changed).toMatchObject({ code: EXIT_CHANGED, out: "" });
  expect(stats()).toEqual([]);
  expect(json({ write: true, repoMap: { [OLD]: REPO } }).code).toBe(0);
  expect(stats()).toContain(`2026-06-10 ${REPO} signal:reply 1`);
});

test("an extra plain .db without a timestamped name is ordered by its content", () => {
  const extra = createDb("copy.db");
  fact(extra, "s1", at(9, 20), at(9, 21));
  snapshot(at(9, 20), (db) => fact(db, "s1", at(9, 20)));
  const report = run({ files: [join(dir, "copy.db")], write: true });
  expect(report.snapshots.map((s) => s.asOf)).toEqual([
    Math.floor(at(9, 20) / 1000) * 1000,
    at(9, 21),
  ]);
  expect(stats()).toContain(`2026-09-21 ${REPO} merged 1`);
});

test("an unusable snapshot aborts before anything is written and names the file", () => {
  const good = snapshot(at(6, 30), (db) => signal(db, "a", at(6, 10)));
  const whole = readFileSync(good);
  const attempt = (name: string, bytes: Uint8Array, sidecar = false) => {
    const file = join(dir, name);
    writeFileSync(file, bytes);
    if (sidecar) writeFileSync(`${file}-wal`, "x");
    expect(() => run({ files: [file], write: true })).toThrow(file);
    expect(stats()).toEqual([]);
  };
  attempt("truncated.db.gz", whole.subarray(0, whole.length / 2));
  attempt("empty.db", new Uint8Array());
  attempt("garbage.db", new Uint8Array(8192).fill(7));

  // Valid header, damaged page: opens fine, only the integrity check notices.
  const damaged = Buffer.from(Bun.gunzipSync(whole));
  damaged.fill(0xff, 4096, damaged.length);
  attempt("damaged.db", damaged);

  const other = new Database(join(dir, "other.db"));
  other.run(`CREATE TABLE t (a)`);
  other.close();
  attempt("foreign.db", readFileSync(join(dir, "other.db")));
  attempt("sidecar.db", Bun.gunzipSync(whole), true);
});

test("a live DB without daily_stats, or no snapshots at all, is an error", () => {
  expect(() => run()).toThrow("no snapshots");
  snapshot(at(6, 30), (db) => signal(db, "a", at(6, 10)));
  live.run(`DROP TABLE daily_stats`);
  expect(() => run()).toThrow("update and start Shepherd first");
  expect(() => run({ dbPath: join(dir, "none.db") })).toThrow("no live DB");
});

test("CLI: dry run by default, no payloads, no files left behind, exit 1 on failure", () => {
  const file = snapshot(at(6, 30), (db) => signal(db, "a", at(6, 10)));
  const before = readFileSync(file);
  const tmp = join(dir, "tmp");
  mkdirSync(tmp);
  const cli = (...args: string[]) => {
    const p = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "../scripts/import-stats-from-backups.ts"), ...args],
      {
        env: {
          ...process.env,
          SHEPHERD_DB: livePath,
          SHEPHERD_BACKUP_DIR: backupDir,
          TMPDIR: tmp,
        },
      },
    );
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  };

  const dry = cli();
  expect(dry.code).toBe(0);
  expect(dry.out).toContain("Dry run, nothing written. --write would raise 1 daily_stats entries.");
  expect(dry.out).not.toContain("secret text");
  expect(stats()).toEqual([]);

  const bad = join(dir, "bad.db.gz");
  writeFileSync(bad, before.subarray(0, 100));
  const failed = cli("--write", bad);
  expect(failed.code).toBe(1);
  expect(failed.err).toContain(bad);
  expect(stats()).toEqual([]);
  expect(cli("--wirte").code).toBe(1);

  expect(cli("--write").out).toContain("Raised 1 daily_stats entries.");
  expect(stats()).toEqual([`2026-06-10 ${REPO} signal:reply 1`]);
  expect(readdirSync(tmp)).toEqual([]);
  expect(readdirSync(backupDir)).toHaveLength(1);
  expect(readFileSync(file).equals(before)).toBe(true);
});
