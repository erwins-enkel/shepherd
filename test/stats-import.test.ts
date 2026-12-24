import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { gzipSync } from "bun";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatTs } from "../scripts/backup";
import {
  EXIT_CHANGED,
  type ImportReport,
  type JsonRequest,
} from "../scripts/import-stats-from-backups";
import {
  childArgv,
  runChild,
  StatsImportService,
  statsImportOffer,
  type ChildResult,
  type StatsImportSnapshot,
} from "../src/stats-import";
import { SessionStore } from "../src/store";

/** Local noon on a day of 2026 (month from 1), so results don't depend on the host timezone. */
const at = (month: number, day: number) => new Date(2026, month - 1, day, 12).getTime();
const file = (ts: number) => `shepherd-${formatTs(new Date(ts))}.db.gz`;

describe("statsImportOffer", () => {
  const since = at(10, 1);
  const offer = (over: Partial<Parameters<typeof statsImportOffer>[0]>) =>
    statsImportOffer({
      files: [file(at(9, 30)), file(at(5, 31)), "backup.log", ".last-success"],
      firstDay: "2026-07-03",
      since,
      checkedFrom: null,
      ...over,
    });

  test("no snapshots, or only ones taken since daily stats exist (a new install)", () => {
    expect(offer({ files: [] })).toBeNull();
    expect(offer({ files: ["backup.log"] })).toBeNull();
    expect(offer({ files: [file(at(10, 2))], firstDay: "2026-10-01" })).toBeNull();
  });

  test("backups already covered by an import or an empty preview, until older ones turn up", () => {
    expect(offer({ checkedFrom: at(5, 31) })).toBeNull();
    expect(offer({ checkedFrom: at(6, 30) })).not.toBeNull();
  });

  test("a snapshot older than the first stored day is a certain offer", () => {
    expect(offer({})).toEqual({
      certain: true,
      backupsFrom: "2026-05-31",
      statsFrom: "2026-07-03",
    });
  });

  test("a first day no rollup could have reached means an import already ran", () => {
    expect(offer({ firstDay: "2026-04-10" })).toBeNull();
  });

  test("otherwise the names can't tell", () => {
    expect(offer({ files: [file(at(8, 31))] })).toMatchObject({ certain: false });
    expect(offer({ firstDay: null })).toMatchObject({ certain: false, statsFrom: null });
  });
});

const report = (over: Partial<ImportReport> = {}): ImportReport => ({
  snapshots: [
    { file: "old.gz", asOf: at(5, 31), added: { signals: { "2026-05": 2 } }, missingTables: [] },
    { file: "idle.gz", asOf: at(6, 30), added: { signals: {} }, missingTables: [] },
  ],
  months: [],
  recovered: 2,
  raised: 2,
  lateMetrics: [],
  firstDay: "2026-05-01",
  gaps: [],
  unknownRepos: [],
  knownRepos: ["/repos/alpha"],
  written: false,
  ...over,
});
const unknown = (repoPath: string, counted = false) => ({
  repoPath,
  rows: 1,
  from: "2026-05-01",
  to: "2026-05-01",
  configured: false,
  onDisk: false,
  counted,
});
const ended = (over: Partial<ChildResult> = {}): ChildResult => ({
  code: 0,
  signal: null,
  timedOut: false,
  stdout: "",
  stderr: "",
  ...over,
});
const printed = (r: ImportReport) => ended({ stdout: JSON.stringify(r) });

describe("StatsImportService", () => {
  let store: SessionStore;
  let errors: Mock<typeof console.error>;
  beforeEach(() => {
    store = new SessionStore(":memory:");
    errors = spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errors.mockRestore());

  interface Harness {
    requests: JsonRequest[];
    next: () => Promise<ChildResult>;
    service: StatsImportService;
    settled(): Promise<StatsImportSnapshot>;
    preview(r: ImportReport): Promise<string>;
  }
  /** A service whose child ends as `next` says. */
  function harness(readDir: () => Promise<string[]> = async () => [file(at(5, 31))]) {
    const requests: JsonRequest[] = [];
    const h: Harness = {
      requests,
      next: async () => printed(report()),
      service: new StatsImportService({
        store,
        dbPath: "/x/live.db",
        backupDir: "/x/backups",
        readDir,
        run: (request): Promise<ChildResult> => {
          requests.push(request);
          return h.next();
        },
      }),
      async settled() {
        for (;;) {
          const s = await h.service.snapshot();
          if (!s.running) return s;
          await Bun.sleep(1);
        }
      },
      async preview(r: ImportReport) {
        h.next = async () => printed(r);
        expect(h.service.startPreview()).toBe(true);
        return (await h.settled()).last!.id;
      },
    };
    return h;
  }

  test("one run at a time", async () => {
    const h = harness();
    let finish!: (r: ChildResult) => void;
    h.next = () => new Promise((r) => (finish = r));
    expect(h.service.startPreview()).toBe(true);
    expect(h.service.startPreview()).toBe(false);
    expect(h.service.startImport("any", {})).toBe("busy");
    expect((await h.service.snapshot()).running).toBe("preview");
    finish(printed(report()));
    expect(await h.settled()).toMatchObject({ last: { kind: "preview", status: "done" } });
    expect(h.requests).toHaveLength(1);
  });

  test("every way to fail is a failure with its reason", async () => {
    const h = harness();
    const cases: [() => Promise<ChildResult>, object][] = [
      [
        async () =>
          ended({ code: 1, stderr: "noise\n[import-stats] FAILED, nothing written: x\n" }),
        { reason: "failed", detail: "FAILED, nothing written: x" },
      ],
      [async () => ended({ code: EXIT_CHANGED }), { reason: "changed", detail: null }],
      [async () => ended({ code: null, signal: "SIGKILL" }), { reason: "killed" }],
      [async () => ended({ code: null, signal: "SIGKILL", timedOut: true }), { reason: "timeout" }],
      [async () => ended({ stdout: `{"snapsh` }), { reason: "failed" }],
      [async () => ended({ stdout: "null" }), { reason: "failed" }],
      [async () => printed(report({ written: true })), { reason: "failed" }],
      [
        () => Promise.reject(new Error("spawn ENOENT")),
        { reason: "failed", detail: "spawn ENOENT" },
      ],
    ];
    for (const [next, expected] of cases) {
      h.next = next;
      h.service.startPreview();
      const { last, offer } = await h.settled();
      expect(last).toMatchObject({ status: "failed", ...expected });
      expect(offer).not.toBeNull();
    }
  });

  test("the offer ends with an empty preview or an import, not with a preview that found days", async () => {
    const h = harness();
    const id = await h.preview(report());
    expect((await h.service.snapshot()).offer).not.toBeNull();
    h.next = async () => printed(report({ written: true }));
    expect(h.service.startImport(id, {})).toBeNull();
    expect(await h.settled()).toMatchObject({ offer: null, last: { kind: "import" } });

    store = new SessionStore(":memory:");
    const other = harness();
    await other.preview(report({ recovered: 0 }));
    expect((await other.service.snapshot()).offer).toBeNull();
  });

  test("an import needs the current preview and an answer for every repo that can be mapped", async () => {
    const h = harness();
    const seen = report({
      unknownRepos: [unknown("/repos/a"), unknown("/repos/b"), unknown("/repos/c", true)],
      knownRepos: ["/repos/alpha", "/repos/b"],
    });
    const stale = await h.preview(seen);
    const id = await h.preview(seen);
    expect(h.service.startImport(stale, { "/repos/a": null, "/repos/b": null })).toBe("stale");
    const invalid: Record<string, string | null>[] = [
      {},
      { "/repos/a": null },
      { "/repos/a": null, "/repos/b": null, "/repos/c": null },
      { "/repos/a": "/repos/nope", "/repos/b": null },
      { "/repos/a": "/repos/b", "/repos/b": "/repos/alpha" },
    ];
    for (const repos of invalid) expect(h.service.startImport(id, repos)).toBe("invalid");
    expect(h.requests).toHaveLength(2);

    h.next = async () => ended({ code: EXIT_CHANGED });
    expect(h.service.startImport(id, { "/repos/a": "/repos/alpha", "/repos/b": null })).toBeNull();
    await h.settled();
    expect(h.requests[2]).toEqual({
      dbPath: "/x/live.db",
      backupDir: "/x/backups",
      repoMap: { "/repos/a": "/repos/alpha" },
      write: true,
      expect: { snapshots: ["old.gz"], repos: ["/repos/a", "/repos/b", "/repos/c"] },
    });
    // The preview is used up, whatever came of the import.
    expect(h.service.startImport(id, { "/repos/a": null, "/repos/b": null })).toBe("stale");
  });

  test("a missing backup dir means no offer; an unreadable one is an error", async () => {
    const failing = (code: string) =>
      harness(() => Promise.reject(Object.assign(new Error(code), { code })));
    expect((await failing("ENOENT").service.snapshot()).offer).toBeNull();
    expect(failing("EACCES").service.snapshot()).rejects.toThrow("EACCES");
  });
});

test("runChild reports a kill and a timeout; a child that never reads its input is fine", async () => {
  expect(await runChild(["sh", "-c", "kill -9 $$"], "x")).toMatchObject({ signal: "SIGKILL" });
  expect(await runChild(["sleep", "30"], "x", 50)).toMatchObject({ timedOut: true });
  expect(await runChild(["true"], "x".repeat(1 << 20))).toMatchObject({ code: 0 });
  expect(runChild(["/nonexistent"], "")).rejects.toThrow();
});

test("the scope is named after the DB, so two instances don't block each other", () => {
  const unit = (db: string) => childArgv(db, true).find((a) => a.startsWith("--unit="));
  expect(unit("/a.db")).toBe(unit("/a.db"));
  expect(unit("/a.db")).not.toBe(unit("/b.db"));
  expect(childArgv("/a.db", false)[0]).toBe(process.execPath);
});

test("the real script: preview, then import, over made-up snapshots", async () => {
  const dir = mkdtempSync(join(tmpdir(), "stats-import-"));
  try {
    const backupDir = join(dir, "backups");
    mkdirSync(backupDir);
    const dbPath = join(dir, "live.db");
    const store = new SessionStore(dbPath);
    const snap = new SessionStore(join(dir, "snap.db"));
    snap.addSignal({ repoPath: "/repos/alpha", sessionId: null, kind: "reply", payload: "secret" });
    writeFileSync(join(backupDir, file(at(5, 31))), gzipSync(readFileSync(join(dir, "snap.db"))));
    const service = new StatsImportService({
      store,
      dbPath,
      backupDir,
      run: (r) => runChild(childArgv(dbPath, false), JSON.stringify(r)),
    });
    const settled = async () => {
      while ((await service.snapshot()).running) await Bun.sleep(10);
      return service.snapshot();
    };
    expect((await service.snapshot()).offer).toMatchObject({ backupsFrom: "2026-05-31" });
    service.startPreview();
    const { last } = await settled();
    if (last?.status !== "done") throw new Error(JSON.stringify(last));
    expect(last.report.recovered).toBe(1);
    expect(JSON.stringify(last)).not.toContain("secret");
    expect(store.firstDailyStatsDay()).toBeNull();

    expect(service.startImport(last.id, { "/repos/alpha": null })).toBeNull();
    expect(await settled()).toMatchObject({
      offer: null,
      last: { kind: "import", status: "done", report: { written: true, raised: 1 } },
    });
    expect(store.firstDailyStatsDay()).not.toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
