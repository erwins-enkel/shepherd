/**
 * Recover old daily stats from backup snapshots, for the UI: when to offer it, and running
 * scripts/import-stats-from-backups.ts for a preview and then, on the operator's word, the import.
 *
 * The script unpacks snapshots synchronously and can take about 1 GB of RAM, so it only ever runs as
 * a child process, one at a time. The import recomputes everything; it is tied to the preview by
 * `expect`, and the script refuses to write when the backups changed in between.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { parseTs } from "../scripts/backup";
import {
  EXIT_CHANGED,
  type ImportReport,
  type JsonRequest,
} from "../scripts/import-stats-from-backups";
import { agentScopeEnabled } from "./agent-scope";
import { DAILY_STATS_SINCE_KEY } from "./daily-stats";
import { dayKey } from "./judge-spend";
import type { SessionStore } from "./store";

const SCRIPT = resolve(import.meta.dir, "..", "scripts", "import-stats-from-backups.ts");
const DAY_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 10 * 60 * 1000;
const DETAIL_MAX = 500;

/** Setting: time of the oldest snapshot already imported, or found to add nothing (epoch ms). */
const CHECKED_FROM_KEY = "statsImportCheckedFrom";

/** A rollup reaches back 90 days at most (the longest source retention). An earlier stored day can
 *  only come from an import. 30 days of slack: on installs that follow `main`, DAILY_STATS_SINCE_KEY
 *  was stamped somewhat after the first rollup. */
const ROLLUP_REACH_MS = 120 * DAY_MS;

export interface StatsImportOffer {
  /** False when only a preview can tell whether the backups hold missing days. */
  certain: boolean;
  /** Day of the oldest snapshot. */
  backupsFrom: string;
  /** First stored day; null when nothing is stored. */
  statsFrom: string | null;
}

/** Whether to offer an import, from file names and three stored values. Opens no snapshot. */
export function statsImportOffer(input: {
  /** File names in the backup dir. */
  files: string[];
  firstDay: string | null;
  /** When this DB started keeping daily stats (epoch ms). */
  since: number;
  checkedFrom: number | null;
}): StatsImportOffer | null {
  const { firstDay, since, checkedFrom } = input;
  const oldest = input.files.reduce(
    (min, f) => Math.min(min, parseTs(f)?.getTime() ?? Infinity),
    Infinity,
  );
  // Snapshots taken since then hold nothing the rollup hasn't counted (also covers "none").
  if (oldest >= since) return null;
  if (checkedFrom !== null && checkedFrom <= oldest) return null;
  const backupsFrom = dayKey(oldest);
  if (firstDay !== null && backupsFrom < firstDay)
    return { certain: true, backupsFrom, statsFrom: firstDay };
  if (firstDay !== null && firstDay < dayKey(since - ROLLUP_REACH_MS)) return null;
  return { certain: false, backupsFrom, statsFrom: firstDay };
}

export type StatsImportKind = "preview" | "import";
/** `killed`: ended by a signal, most likely out of memory. `changed`: not what the preview saw. */
export type StatsImportFailure = "timeout" | "killed" | "changed" | "failed";

export type StatsImportResult = { id: string; kind: StatsImportKind } & (
  | { status: "done"; report: ImportReport }
  | { status: "failed"; reason: StatsImportFailure; detail: string | null }
);

export interface StatsImportSnapshot {
  offer: StatsImportOffer | null;
  running: StatsImportKind | null;
  /** Of the newest finished run since the server started. */
  last: StatsImportResult | null;
}

/** How the child ended. */
export interface ChildResult {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/**
 * The child gets a systemd scope of its own where scopes work: `shepherd.service` has systemd's
 * default `OOMPolicy=stop`, so an OOM kill inside its cgroup would stop the server. Not the agents'
 * slice, whose limits it could push an agent over. The fixed name keeps a child that outlived a
 * server restart from getting company.
 */
export function childArgv(dbPath: string, scoped: boolean): string[] {
  const child = [process.execPath, SCRIPT, "--json"];
  if (!scoped) return child;
  const id = createHash("sha256").update(dbPath).digest("hex").slice(0, 12);
  return [
    "systemd-run",
    "--user",
    "--scope",
    "--quiet",
    "--collect",
    "--expand-environment=no",
    `--unit=shepherd-stats-import-${id}`,
    ...["OOMPolicy=continue", "MemoryMax=4G", "MemorySwapMax=0"].flatMap((p) => ["-p", p]),
    "--",
    ...child,
  ];
}

/** Run `argv` with `input` on stdin. Rejects when it can't be started. */
export function runChild(
  argv: string[],
  input: string,
  timeoutMs = TIMEOUT_MS,
): Promise<ChildResult> {
  return new Promise((done, fail) => {
    const child = spawn(argv[0]!, argv.slice(1), { stdio: "pipe" });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.stdin.on("error", () => {
      // best-effort: a child that died before reading its input reports that through its exit
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const text = (chunks: Buffer[]) => Buffer.concat(chunks).toString();
      done({ code, signal, timedOut, stdout: text(out), stderr: text(err) });
    });
    child.stdin.end(input);
  });
}

export interface StatsImportDeps {
  store: Pick<SessionStore, "getSetting" | "setSetting" | "firstDailyStatsDay">;
  dbPath: string;
  backupDir: string;
  readDir?: (dir: string) => Promise<string[]>;
  run?: (request: JsonRequest) => Promise<ChildResult>;
}

/** Why `startImport` refused. */
export type StatsImportRefusal = "busy" | "stale" | "invalid";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The last line of the child's stderr, without the script's prefix. */
function errorLine(stderr: string): string | null {
  const line = stderr.trim().split("\n").at(-1)?.trim();
  return line ? line.replace(/^\[import-stats\] /, "").slice(0, DETAIL_MAX) : null;
}

type Outcome =
  | { status: "done"; report: ImportReport }
  | { status: "failed"; reason: StatsImportFailure; detail: string | null };

function outcome(child: ChildResult, write: boolean): Outcome {
  const failed = (reason: StatsImportFailure, detail = errorLine(child.stderr)): Outcome => ({
    status: "failed",
    reason,
    detail,
  });
  if (child.timedOut) return failed("timeout");
  if (child.signal) return failed("killed", child.signal);
  if (child.code === EXIT_CHANGED) return failed("changed");
  if (child.code !== 0) return failed("failed");
  let report: ImportReport;
  try {
    report = JSON.parse(child.stdout) as ImportReport;
  } catch {
    return failed("failed", "the import returned no readable report");
  }
  if (!Array.isArray(report?.snapshots) || report.written !== write)
    return failed("failed", "the import returned an unexpected report");
  return { status: "done", report };
}

export class StatsImportService {
  private running: StatsImportKind | null = null;
  private last: StatsImportResult | null = null;
  private readonly readDir: (dir: string) => Promise<string[]>;
  private readonly runScript: (request: JsonRequest) => Promise<ChildResult>;

  constructor(private readonly deps: StatsImportDeps) {
    this.readDir = deps.readDir ?? ((dir) => readdir(dir));
    this.runScript =
      deps.run ??
      ((request) => runChild(childArgv(deps.dbPath, agentScopeEnabled()), JSON.stringify(request)));
  }

  async snapshot(): Promise<StatsImportSnapshot> {
    const offer = await this.offer();
    return { offer, running: this.running, last: this.last };
  }

  /** Throws when the backup dir exists but can't be read: that is not "no backups". */
  private async offer(): Promise<StatsImportOffer | null> {
    const { store, backupDir } = this.deps;
    let files: string[];
    try {
      files = await this.readDir(backupDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    const since = Number(store.getSetting(DAILY_STATS_SINCE_KEY) ?? NaN);
    if (Number.isNaN(since)) throw new Error(`setting ${DAILY_STATS_SINCE_KEY} is missing`);
    const checked = store.getSetting(CHECKED_FROM_KEY);
    return statsImportOffer({
      files,
      firstDay: store.firstDailyStatsDay(),
      since,
      checkedFrom: checked === null ? null : Number(checked),
    });
  }

  /** Start the dry run. False while a run is in flight. */
  startPreview(): boolean {
    if (this.running) return false;
    void this.execute("preview", { repoMap: {}, write: false });
    return true;
  }

  /** Start the import the operator confirmed on the preview `previewId`. `repos` answers every
   *  unknown repo that can still be mapped: its new path, or null for a deleted repo. */
  startImport(previewId: string, repos: Record<string, string | null>): StatsImportRefusal | null {
    if (this.running) return "busy";
    const last = this.last;
    if (last?.id !== previewId || last.kind !== "preview" || last.status !== "done") return "stale";
    const { unknownRepos, knownRepos, snapshots } = last.report;
    const asked = unknownRepos.filter((r) => !r.counted).map((r) => r.repoPath);
    const repoMap = Object.fromEntries(
      Object.entries(repos).filter((e): e is [string, string] => e[1] !== null),
    );
    const valid =
      Object.keys(repos).length === asked.length &&
      asked.every((path) => Object.hasOwn(repos, path)) &&
      Object.values(repoMap).every((to) => knownRepos.includes(to) && !Object.hasOwn(repoMap, to));
    if (!valid) return "invalid";
    void this.execute("import", {
      repoMap,
      write: true,
      expect: {
        snapshots: snapshots
          .filter((s) => Object.values(s.added).some((months) => Object.keys(months).length > 0))
          .map((s) => s.file),
        repos: unknownRepos.map((r) => r.repoPath),
      },
    });
    return null;
  }

  private async execute(
    kind: StatsImportKind,
    request: Pick<JsonRequest, "repoMap" | "write" | "expect">,
  ): Promise<void> {
    this.running = kind;
    const { dbPath, backupDir } = this.deps;
    let result: Outcome;
    try {
      result = outcome(await this.runScript({ dbPath, backupDir, ...request }), request.write);
      if (result.status === "done") this.rememberChecked(result.report);
    } catch (err) {
      result = {
        status: "failed",
        reason: "failed",
        detail: errorText(err).slice(0, DETAIL_MAX),
      };
    }
    if (result.status === "failed")
      console.error(`[stats-import] ${kind} failed (${result.reason}): ${result.detail ?? "-"}`);
    this.last = { id: randomUUID(), kind, ...result };
    this.running = null;
  }

  /** After an import, or a preview with nothing to add, these backups need no further offer. */
  private rememberChecked(report: ImportReport): void {
    const oldest = report.snapshots[0];
    if (!oldest || (!report.written && report.recovered > 0)) return;
    try {
      this.deps.store.setSetting(CHECKED_FROM_KEY, String(oldest.asOf));
    } catch (err) {
      // The run itself succeeded; the worst case is one more offer that finds nothing.
      console.error(`[stats-import] could not store ${CHECKED_FROM_KEY}: ${errorText(err)}`);
    }
  }
}
