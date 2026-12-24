import { test, expect, describe, afterEach } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  utimesSync,
  existsSync,
  symlinkSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Dirent } from "node:fs";
import {
  worktreeScratchDir,
  worktreeScratchDirCandidates,
  sweepClaudeTmp,
  removeWorktreeScratch,
  shortScratchDir,
  reapFallowCaches,
  pruneRepoWorktrees,
  reapAbandonedWorktrees,
  reclaimForkedPnpmStore,
  resolveStoreVersionDirs,
  readTmpPressureSignal,
  tmpEntryBands,
  tmpPressure,
  tmpInodeBands,
  TMP_INODE_ERROR_PCT,
  FALLOW_CACHE_PREFIX,
  fallowSnapshotDir,
  agentTmpDir,
  agentClaudeTmpRoot,
  legacyClaudeTmpRoot,
  sessionScratchpadDirCandidates,
  existingScratchpadDir,
  scratchpadHasFiles,
  isPrivateDirStat,
  sessionScratchRootCandidates,
  removeHelperScratch,
  sweepOrphanedScratch,
  readLiveClaudeSessionIds,
  helperTmpRootCandidates,
} from "../src/tmp-sweep";

/** Minimal `Dirent` fake — the reclaimers only read `.name` + `.isDirectory()`. */
const dirent = (name: string, isDir: boolean): Dirent =>
  ({ name, isDirectory: () => isDir }) as unknown as Dirent;

const uid = (): number => process.getuid?.() ?? 1000;
const nested = `claude-${uid()}`;

// Track temp dirs + env mutations so each test self-cleans (no cross-test bleed).
const dirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

function mkTmp(): string {
  const d = mkdtempSync(join(tmpdir(), "tmp-sweep-test-"));
  dirs.push(d);
  return d;
}
function setEnv(key: string, val: string) {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key];
  process.env[key] = val;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(savedEnv)) delete savedEnv[k];
});

// Fake statfs reporting a given inode use ratio. files=total inodes, ffree=free.
function fakeStatfs(files: number, ffree: number) {
  return async () =>
    ({ files, ffree }) as unknown as ReturnType<
      typeof import("node:fs/promises").statfs
    > extends Promise<infer R>
      ? R
      : never;
}

/** A real session id whose short scratch dir was observed on disk: `s/535007066372`. */
const SHORT_SID = "989d0f3a-0e3c-4173-8240-c5f743d5f509";

describe("worktreeScratchDir", () => {
  test("produces the exact dashified path under the doubled claude root", () => {
    const root = "/tmp/claude-1000-fake-root";
    setEnv("SHEPHERD_TMP_SWEEP_DIR", root);
    const wt = "/home/patrick/Work/.shepherd-worktrees/x-review-0a928a8b";
    expect(worktreeScratchDir(wt)).toBe(
      join(root, nested, "-home-patrick-Work--shepherd-worktrees-x-review-0a928a8b"),
    );
  });
});

describe("sweepClaudeTmp", () => {
  test("below threshold: sweeps nothing, leaves node-compile-cache intact", async () => {
    const root = mkTmp();
    const ncc = join(root, "node-compile-cache");
    mkdirSync(ncc);
    writeFileSync(join(ncc, "blob.bin"), "x");

    const res = await sweepClaudeTmp({
      root,
      fsOps: {
        statfs: fakeStatfs(1000, 900), // 10% used
        readdir: () => {
          throw new Error("readdir should not be called below threshold");
        },
        stat: (() => {
          throw new Error("stat should not be called");
        }) as never,
        rm: (() => {
          throw new Error("rm should not be called");
        }) as never,
      } as never,
      log: () => {},
    });

    expect(res.swept).toBe(false);
    expect(res.reason).toContain("below-threshold");
    expect(res.removed).toBe(0);
    expect(existsSync(ncc)).toBe(true);
  });

  test("honors a configured 0 threshold (not coerced to the default 80)", async () => {
    // SHEPHERD_TMP_INODE_PCT=0 means "always sweep". With the old `Number(x)||80`
    // parse this 0 was silently coerced back to 80, so a 10%-used fs would NOT sweep.
    setEnv("SHEPHERD_TMP_INODE_PCT", "0");
    const root = mkTmp();
    const ncc = join(root, "node-compile-cache");
    mkdirSync(ncc);
    writeFileSync(join(ncc, "blob.bin"), "x");

    const fsp = await import("node:fs/promises");
    const res = await sweepClaudeTmp({
      root,
      fsOps: {
        statfs: fakeStatfs(1000, 900), // 10% used — below the default 80, at/over 0
        readdir: fsp.readdir,
        stat: fsp.stat,
        rm: fsp.rm,
      } as never,
      log: () => {},
    });

    expect(res.swept).toBe(true);
    expect(existsSync(ncc)).toBe(false); // dropped because threshold 0 was honored
  });

  test("over threshold: node-compile-cache wholesale + stale caches removed, fresh caches + session scratch kept", async () => {
    const root = mkTmp();
    const ncc = join(root, "node-compile-cache");
    mkdirSync(ncc); // freshly created (recent mtime) yet must still be removed wholesale
    writeFileSync(join(ncc, "blob.bin"), "x");

    const staleCache = join(root, "bunx-1000-typescript"); // known regenerable cache, stale → removed
    mkdirSync(staleCache);
    // The root a KILLED `bun test` run leaves behind (test/setup-test-env.ts drops it in an
    // `afterAll`, which a kill skips). This sweep is the only thing that ever reclaims those, and
    // only because `shepherd-test-run-` is in REGENERABLE_CACHE — so pin that prefix here: edit it
    // out of the regex and a killed run's root becomes permanent litter, silently (#2313).
    const staleTestRun = join(root, "shepherd-test-run-Ab3xQz");
    mkdirSync(staleTestRun);
    const freshCache = join(root, "fallow-audit-base-cache-abc"); // known cache, fresh → kept
    mkdirSync(freshCache);
    // A still-active session's scratch: NOT a cache name, stale top-level mtime → must be KEPT
    // (only `removeWorktreeScratch` on archival may reclaim it, never this sweep).
    const sessionScratch = join(root, "-home-patrick-Work--shepherd-worktrees-x-review-0a928a8b");
    mkdirSync(sessionScratch);

    const now = Date.now();
    const old = new Date(now - 48 * 3600_000); // 48h ago
    utimesSync(staleCache, old, old);
    utimesSync(staleTestRun, old, old);
    utimesSync(sessionScratch, old, old);

    // Fake statfs forces over-threshold deterministically (real tmpfs use varies).
    const fsp = await import("node:fs/promises");
    const res = await sweepClaudeTmp({
      root,
      now,
      fsOps: {
        statfs: fakeStatfs(1000, 100), // 90% used
        readdir: fsp.readdir,
        stat: fsp.stat,
        rm: fsp.rm,
      } as never,
      log: () => {},
    });

    expect(res.swept).toBe(true);
    expect(res.reason).toContain("inode use");
    expect(existsSync(ncc)).toBe(false); // wholesale
    expect(existsSync(staleCache)).toBe(false); // known cache, stale → removed
    expect(existsSync(staleTestRun)).toBe(false); // killed test run's root, stale → removed
    expect(existsSync(freshCache)).toBe(true); // known cache, fresh → kept
    expect(existsSync(sessionScratch)).toBe(true); // non-cache scratch → kept despite being stale
    expect(existsSync(root)).toBe(true); // root itself never removed
    expect(res.removed).toBe(3); // ncc + staleCache + staleTestRun only
  });

  test("over threshold: a stale NON-cache (session) scratch dir is left in place", async () => {
    const root = mkTmp();
    // Mimics a live long-running session whose top-level mtime is stale (writes go to subdirs).
    const sessionScratch = join(root, "-home-fake-session");
    mkdirSync(sessionScratch);
    mkdirSync(join(sessionScratch, "1778cf88-session-id")); // in-use subdir
    const now = Date.now();
    const old = new Date(now - 72 * 3600_000);
    utimesSync(sessionScratch, old, old);

    const fsp = await import("node:fs/promises");
    const res = await sweepClaudeTmp({
      root,
      now,
      fsOps: {
        statfs: fakeStatfs(1000, 50), // 95% used
        readdir: fsp.readdir,
        stat: fsp.stat,
        rm: fsp.rm,
      } as never,
      log: () => {},
    });

    expect(res.swept).toBe(true);
    expect(res.removed).toBe(0); // nothing eligible — session scratch is not a known cache
    expect(existsSync(sessionScratch)).toBe(true);
  });

  test("nested claude-$uid dir is not wholesale-removed; its stale child is swept", async () => {
    const root = mkTmp();
    const nestedDir = join(root, nested);
    mkdirSync(nestedDir);
    // Make the nested dir itself old to prove it is NOT age-gated as a root entry.
    const now = Date.now();
    const old = new Date(now - 72 * 3600_000);

    const staleCacheChild = join(nestedDir, "bunx-1000-old"); // known cache, stale → swept
    mkdirSync(staleCacheChild);
    const freshChild = join(nestedDir, "bunx-1000-live"); // known cache, fresh → kept
    mkdirSync(freshChild);
    const staleSessionChild = join(nestedDir, "-home-old-worktree"); // session scratch, stale → kept
    mkdirSync(staleSessionChild);
    utimesSync(staleCacheChild, old, old);
    utimesSync(staleSessionChild, old, old);
    utimesSync(nestedDir, old, old);

    const fsp = await import("node:fs/promises");
    const res = await sweepClaudeTmp({
      root,
      now,
      fsOps: {
        statfs: fakeStatfs(1000, 50), // 95% used
        readdir: fsp.readdir,
        stat: fsp.stat,
        rm: fsp.rm,
      } as never,
      log: () => {},
    });

    expect(res.swept).toBe(true);
    expect(existsSync(nestedDir)).toBe(true); // never wholesale-removed
    expect(existsSync(staleCacheChild)).toBe(false); // known cache swept as the second root
    expect(existsSync(freshChild)).toBe(true);
    expect(existsSync(staleSessionChild)).toBe(true); // session scratch preserved even when stale
  });

  test("fail-open: statfs not a function → statfs-unavailable, nothing removed", async () => {
    const root = mkTmp();
    const ncc = join(root, "node-compile-cache");
    mkdirSync(ncc);
    const res = await sweepClaudeTmp({
      root,
      fsOps: {
        statfs: undefined,
        readdir: (() => {
          throw new Error("nope");
        }) as never,
        stat: (() => {
          throw new Error("nope");
        }) as never,
        rm: (() => {
          throw new Error("nope");
        }) as never,
      } as never,
      log: () => {},
    });
    expect(res).toEqual({
      swept: false,
      reason: "statfs-unavailable",
      removed: 0,
    });
    expect(existsSync(ncc)).toBe(true);
  });

  test("statfs that throws → root-missing", async () => {
    const root = mkTmp();
    const res = await sweepClaudeTmp({
      root,
      fsOps: {
        statfs: async () => {
          throw new Error("ENOENT");
        },
        readdir: (() => {}) as never,
        stat: (() => {}) as never,
        rm: (() => {}) as never,
      } as never,
      log: () => {},
    });
    expect(res).toEqual({ swept: false, reason: "root-missing", removed: 0 });
  });

  test("never rejects: rm always throwing still resolves with swept:true", async () => {
    const root = mkTmp();
    mkdirSync(join(root, "node-compile-cache"));
    mkdirSync(join(root, "old"));
    const old = new Date(Date.now() - 48 * 3600_000);
    utimesSync(join(root, "old"), old, old);

    const fsp = await import("node:fs/promises");
    const res = await sweepClaudeTmp({
      root,
      fsOps: {
        statfs: fakeStatfs(1000, 50),
        readdir: fsp.readdir,
        stat: fsp.stat,
        rm: async () => {
          throw new Error("EACCES");
        },
      } as never,
      log: () => {},
    });
    expect(res.swept).toBe(true); // resolved, not rejected
  });

  test("statfs reporting non-finite files → statfs-unavailable", async () => {
    const root = mkTmp();
    const res = await sweepClaudeTmp({
      root,
      fsOps: {
        statfs: async () => ({ files: NaN, ffree: 10 }) as never,
        readdir: (() => {}) as never,
        stat: (() => {}) as never,
        rm: (() => {}) as never,
      } as never,
      log: () => {},
    });
    expect(res).toEqual({
      swept: false,
      reason: "statfs-unavailable",
      removed: 0,
    });
  });

  // #1862 REGRESSION. The gate used to be read ONCE, off `claudeTmpRoot()`. In production that is
  // `<agentTmpDir()>/claude-$uid` — session scratch only — while the caches this sweep reclaims
  // pile up in the BARE `agentTmpDir()` beside it. On a filesystem with no inode ceiling the entry
  // count is path-specific, so the single reading said "quiet" and the sweep never ran at all.
  test("per-root gate: a root over the entry limit is swept, a quiet sibling is not", async () => {
    setEnv("SHEPHERD_TMP_ENTRY_LIMIT", "2");
    const root = mkTmp();
    const nestedDir = join(root, nested);
    mkdirSync(nestedDir);

    // Stale regenerable caches in BOTH roots; only the over-limit one may be swept.
    const loud = join(root, "bunx-1000-loud");
    const quiet = join(nestedDir, "bunx-1000-quiet");
    mkdirSync(loud);
    mkdirSync(quiet);
    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);
    utimesSync(loud, old, old);
    utimesSync(quiet, old, old);

    const fsp = await import("node:fs/promises");
    const res = await sweepClaudeTmp({
      root,
      now,
      // files: 0 ⇒ no inode ceiling ⇒ the entry-count fallback, which is the path-specific one.
      fsOps: {
        statfs: fakeStatfs(0, 0),
        readdir: fsp.readdir,
        stat: fsp.stat,
        rm: fsp.rm,
        // `root` holds 2 entries (the cache + the nested dir); the nested dir holds 1.
        opendir: fsp.opendir,
      } as never,
      log: () => {},
    });

    expect(res.swept).toBe(true);
    expect(existsSync(loud)).toBe(false); // over the limit → swept
    expect(existsSync(quiet)).toBe(true); // under it → untouched
    expect(res.reason).toContain("1/2 root(s)");
  });

  test("every root quiet → nothing swept, and the reason names the readings", async () => {
    setEnv("SHEPHERD_TMP_ENTRY_LIMIT", "50");
    const root = mkTmp();
    const stale = join(root, "bunx-1000-x");
    mkdirSync(stale);
    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);
    utimesSync(stale, old, old);

    const fsp = await import("node:fs/promises");
    const res = await sweepClaudeTmp({
      root,
      now,
      fsOps: {
        statfs: fakeStatfs(0, 0),
        readdir: fsp.readdir,
        stat: fsp.stat,
        rm: fsp.rm,
        opendir: fsp.opendir,
      } as never,
      log: () => {},
    });

    expect(res).toMatchObject({ swept: false, removed: 0 });
    expect(res.reason).toContain("below-entry-limit");
    expect(existsSync(stale)).toBe(true);
  });

  // Forced sweep (#1862). The Doctor row's one-click fix passes `thresholdPct: 0` to mean "sweep
  // unconditionally". Both `inodeUsePct` failure reasons return BEFORE the threshold is compared,
  // so without the bypass the fix would silently do nothing on exactly the hosts that hit them —
  // a btrfs tmp (reports files: 0) or a host whose claude root doesn't exist yet.
  describe("thresholdPct <= 0 forces a sweep past the gate", () => {
    async function forcedSweepWith(statfs: unknown) {
      const root = mkTmp();
      const ncc = join(root, "node-compile-cache");
      mkdirSync(ncc);
      writeFileSync(join(ncc, "blob.bin"), "x");

      const fsp = await import("node:fs/promises");
      const res = await sweepClaudeTmp({
        root,
        thresholdPct: 0,
        fsOps: {
          statfs,
          readdir: fsp.readdir,
          stat: fsp.stat,
          rm: fsp.rm,
        } as never,
        log: () => {},
      });
      return { res, ncc };
    }

    test("statfs unavailable (would be statfs-unavailable) still sweeps", async () => {
      const { res, ncc } = await forcedSweepWith(undefined);
      expect(res.swept).toBe(true);
      expect(res.reason).toBe("swept forced (gate bypassed)");
      expect(res.removed).toBe(1);
      expect(existsSync(ncc)).toBe(false);
    });

    test("btrfs-style files: 0 (would be statfs-unavailable) still sweeps", async () => {
      const { res, ncc } = await forcedSweepWith(async () => ({ files: 0, ffree: 0 }) as never);
      expect(res.swept).toBe(true);
      expect(res.reason).toBe("swept forced (gate bypassed)");
      expect(existsSync(ncc)).toBe(false);
    });

    test("statfs throwing (would be root-missing) still sweeps", async () => {
      const { res, ncc } = await forcedSweepWith(async () => {
        throw new Error("ENOENT");
      });
      expect(res.swept).toBe(true);
      expect(res.reason).toBe("swept forced (gate bypassed)");
      expect(existsSync(ncc)).toBe(false);
    });

    test("forced path never calls statfs at all — no use% exists to report", async () => {
      let calls = 0;
      await forcedSweepWith(async () => {
        calls += 1;
        return { files: 1000, ffree: 100 } as never;
      });
      expect(calls).toBe(0);
    });
  });

  // The bypass must be scoped to the explicit force. A normal threshold keeps today's fail-open
  // behavior byte-for-byte, including the reason string that quotes the measured use%.
  test("regression: a normal threshold still fails open and still reports the measured use%", async () => {
    const root = mkTmp();
    const ncc = join(root, "node-compile-cache");
    mkdirSync(ncc);

    const bailed = await sweepClaudeTmp({
      root,
      thresholdPct: 80,
      fsOps: {
        statfs: undefined,
        readdir: (() => {}) as never,
        stat: (() => {}) as never,
        rm: (() => {}) as never,
      } as never,
      log: () => {},
    });
    expect(bailed).toEqual({ swept: false, reason: "statfs-unavailable", removed: 0 });
    expect(existsSync(ncc)).toBe(true); // fail-open: nothing touched

    const fsp = await import("node:fs/promises");
    const swept = await sweepClaudeTmp({
      root,
      thresholdPct: 80,
      fsOps: {
        statfs: fakeStatfs(1000, 100), // 90% used
        readdir: fsp.readdir,
        stat: fsp.stat,
        rm: fsp.rm,
      } as never,
      log: () => {},
    });
    expect(swept.swept).toBe(true);
    // Per-root gating (#1862) added the root tally; the MEASUREMENT this test exists for must
    // still be in the line, otherwise the operator log loses the only fact worth reading.
    expect(swept.reason).toContain("90.0% inode use");
  });
});

// ── tmpPressure (#1862) ─────────────────────────────────────────────────────────
// The gate every consumer here reads. Its whole reason to exist is that `statfs` reporting
// `files: 0` is an ANSWER (btrfs/XFS/ZFS allocate inodes dynamically), not a read failure — the
// old code conflated the two and every gate fell through to "do nothing" on a disk-backed root.
describe("tmpPressure", () => {
  const statfsOf = (files: number, ffree: number) => (async () => ({ files, ffree })) as never;
  /** An opendir stub yielding `n` entries, counting how many were actually consumed. */
  const opendirOf = (n: number, consumed?: { count: number }) =>
    (async () => ({
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < n; i++) {
          if (consumed) consumed.count++;
          yield { name: `e${i}` };
        }
      },
    })) as never;

  test("a real inode ceiling bands on the percentage", async () => {
    const ops = { statfs: statfsOf(1000, 100), opendir: opendirOf(0) };
    expect(await tmpPressure("/r", { thresholdPct: 80, ops })).toMatchObject({
      act: true,
      signal: { kind: "inode-pct", usePct: 90 },
    });
    expect(await tmpPressure("/r", { thresholdPct: 95, ops })).toMatchObject({
      act: false,
      signal: { kind: "inode-pct" },
    });
  });

  test("files: 0 falls back to an entry count instead of giving up", async () => {
    const ops = { statfs: statfsOf(0, 0), opendir: opendirOf(1500) };
    const r = await tmpPressure("/r", { entryLimit: 1000, ops });
    expect(r.act).toBe(true);
    expect(r.signal).toMatchObject({ kind: "entry-count", entries: 1500, limit: 1000 });
  });

  test("below the entry limit does not act", async () => {
    const ops = { statfs: statfsOf(0, 0), opendir: opendirOf(12) };
    const r = await tmpPressure("/r", { entryLimit: 1000, ops });
    expect(r.act).toBe(false);
    expect(r.reason).toContain("below-entry-limit");
  });

  test("the entry walk stops at the cap rather than counting a 100k-entry root", async () => {
    const consumed = { count: 0 };
    const ops = { statfs: statfsOf(0, 0), opendir: opendirOf(1_000_000, consumed) };
    const r = await tmpPressure("/r", { entryLimit: 10, ops });
    expect(r.act).toBe(true);
    expect(r.signal).toMatchObject({ kind: "entry-count", atCap: true });
    // 10 * ENTRY_COUNT_CAP_FACTOR — bounded work, never the whole directory.
    expect(consumed.count).toBe(100);
  });

  test("an unreadable root never acts", async () => {
    for (const ops of [
      { statfs: undefined as never, opendir: opendirOf(0) },
      {
        statfs: (async () => {
          throw new Error("ENOENT");
        }) as never,
        opendir: opendirOf(0),
      },
      {
        statfs: statfsOf(0, 0),
        opendir: (async () => {
          throw new Error("EACCES");
        }) as never,
      },
    ]) {
      const r = await tmpPressure("/r", { ops });
      expect(r.act).toBe(false);
      expect(r.signal.kind).toBe("uninspectable");
    }
  });
});

// readTmpPressureSignal (#1862) — the value behind the tmp_inodes Diagnose row.
describe("readTmpPressureSignal", () => {
  const opendirOf = (n: number) =>
    (async () => ({
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < n; i++) yield { name: `e${i}` };
      },
    })) as never;

  test("reports the WORST root, not the first", async () => {
    // The whole point post-#1875: the tmpfs can be quiet while the disk root agents actually
    // write to is filling. Reading only one of them reports a healthy filesystem.
    const signal = await readTmpPressureSignal({
      roots: ["/quiet", "/loud"],
      ops: {
        statfs: (async (p: string) =>
          p === "/quiet" ? { files: 1000, ffree: 900 } : { files: 1000, ffree: 1 }) as never,
        opendir: opendirOf(0),
      },
    });
    expect(signal).toMatchObject({ kind: "inode-pct" });
    expect((signal as { usePct: number }).usePct).toBeCloseTo(99.9);
  });

  // The critic's finding on #2305: ranking by a ratio normalised to each signal's ERROR band
  // alone does not preserve STATE order across kinds, because warn sits at a different fraction
  // of error in each (80/95 = 0.84 vs 1000/10000 = 0.10).
  test("a warning root outranks a healthier root of the other kind", async () => {
    // /tmp at 70% classifies `ok` but scored 0.737; the agent root at 1,500 entries classifies
    // `warning` — 50% past the band where the sweeper acts — but scored only 0.15. The row used
    // to report the healthy one.
    const signal = await readTmpPressureSignal({
      roots: ["/tmpfs", "/agent"],
      ops: {
        statfs: (async (p: string) =>
          p === "/tmpfs" ? { files: 1000, ffree: 300 } : { files: 0, ffree: 0 }) as never,
        opendir: opendirOf(1500),
      },
    });
    expect(signal).toMatchObject({ kind: "entry-count", entries: 1500 });
  });

  test("within one state, the deeper reading still wins", async () => {
    const signal = await readTmpPressureSignal({
      roots: ["/a", "/b"],
      ops: {
        statfs: (async (p: string) =>
          p === "/a" ? { files: 1000, ffree: 150 } : { files: 1000, ffree: 120 }) as never,
        opendir: opendirOf(0),
      },
    });
    // Both are `warning` (85% and 88%); the ratio breaks the tie toward the worse one.
    expect((signal as { usePct: number }).usePct).toBeCloseTo(88);
  });

  test("an ok root of one kind still wins over an ok root of the other", async () => {
    // Nothing is in a warning state, so the tie-break ratio decides and the row reports a real
    // reading rather than falling through to uninspectable.
    const signal = await readTmpPressureSignal({
      roots: ["/tmpfs", "/agent"],
      ops: {
        statfs: (async (p: string) =>
          p === "/tmpfs" ? { files: 1000, ffree: 300 } : { files: 0, ffree: 0 }) as never,
        opendir: opendirOf(10),
      },
    });
    expect(signal).toMatchObject({ kind: "inode-pct" });
  });

  // The row's Fix runs a forced sweep, which only removes ALLOWLISTED names. Session scratch
  // matches none of them by design, so counting those roots would pin the row at `warning` on a
  // healthy host with a button that cannot clear it.
  test("the default roots exclude session scratch, whose contents no Fix can reclaim", async () => {
    setEnv("SHEPHERD_AGENT_TMPDIR", "/fake/agent");
    setEnv("SHEPHERD_TMP_SWEEP_DIR", "/fake/agent/claude-9999");

    const seen: string[] = [];
    await readTmpPressureSignal({
      ops: {
        statfs: (async (p: string) => {
          seen.push(p);
          return { files: 1000, ffree: 900 };
        }) as never,
        opendir: opendirOf(0),
      },
    });

    expect(seen).toContain("/fake/agent");
    expect(seen).toContain(tmpdir());
    // The scratch roots the SWEEP visits must not be measured by the ROW.
    expect(seen).not.toContain("/fake/agent/claude-9999");
    expect(seen.some((p) => p.includes("claude-9999"))).toBe(false);
  });

  test("an unreadable root never masks a measurable one", async () => {
    const signal = await readTmpPressureSignal({
      roots: ["/gone", "/real"],
      ops: {
        statfs: (async (p: string) => {
          if (p === "/gone") throw new Error("ENOENT");
          return { files: 1000, ffree: 100 };
        }) as never,
        opendir: opendirOf(0),
      },
    });
    expect(signal).toMatchObject({ kind: "inode-pct" });
  });

  test("all roots unreadable → uninspectable", async () => {
    const signal = await readTmpPressureSignal({
      roots: ["/a", "/b"],
      ops: {
        statfs: (async () => {
          throw new Error("ENOENT");
        }) as never,
        opendir: opendirOf(0),
      },
    });
    expect(signal.kind).toBe("uninspectable");
  });
});

// tmpEntryBands (#1862) — the display bands for the entry-count signal.
describe("tmpEntryBands", () => {
  test("default: warns at the entry limit, errors an order of magnitude above", () => {
    expect(tmpEntryBands()).toEqual({ warnEntries: 1000, errorEntries: 10000 });
  });

  test("a non-positive knob falls back rather than warning forever", () => {
    const prev = process.env.SHEPHERD_TMP_ENTRY_LIMIT;
    try {
      process.env.SHEPHERD_TMP_ENTRY_LIMIT = "0";
      expect(tmpEntryBands()).toEqual({ warnEntries: 1000, errorEntries: 10000 });
      process.env.SHEPHERD_TMP_ENTRY_LIMIT = "250";
      expect(tmpEntryBands()).toEqual({ warnEntries: 250, errorEntries: 2500 });
    } finally {
      if (prev === undefined) delete process.env.SHEPHERD_TMP_ENTRY_LIMIT;
      else process.env.SHEPHERD_TMP_ENTRY_LIMIT = prev;
    }
  });
});

// tmpInodeBands (#1862) — SHEPHERD_TMP_INODE_PCT is a sweep-GATE value being reused as a DISPLAY
// band, and the two disagree at both extremes. Forwarding it raw is a real bug, not a hypothetical.
describe("tmpInodeBands", () => {
  test("default: warns at 80, errors at 95", () => {
    expect(tmpInodeBands()).toEqual({ warnPct: 80, errorPct: TMP_INODE_ERROR_PCT });
  });

  test("an operator-raised threshold moves the warning band", () => {
    setEnv("SHEPHERD_TMP_INODE_PCT", "90");
    expect(tmpInodeBands()).toEqual({ warnPct: 90, errorPct: TMP_INODE_ERROR_PCT });
  });

  test("0 ('always sweep') does NOT become 'always warn'", () => {
    // envNum deliberately honours a configured 0 — it means "always sweep" for the GATE. Forwarded
    // raw as a display band it means usePct >= 0, i.e. a permanent warning on a healthy host that
    // no fix can clear. There is no useful band derivable from it, so fall back to the default.
    setEnv("SHEPHERD_TMP_INODE_PCT", "0");
    expect(tmpInodeBands().warnPct).toBe(80);
  });

  test("a negative threshold likewise falls back", () => {
    setEnv("SHEPHERD_TMP_INODE_PCT", "-5");
    expect(tmpInodeBands().warnPct).toBe(80);
  });

  test("a threshold above the error band raises the error band with it", () => {
    // Otherwise the warning range [warn, error) is empty AND error fires at 95 — below the line the
    // operator explicitly set — alarming about a state they told Shepherd to leave alone.
    setEnv("SHEPHERD_TMP_INODE_PCT", "98");
    expect(tmpInodeBands()).toEqual({ warnPct: 98, errorPct: 98 });
  });

  test("a non-percentage threshold (>100) is misconfiguration, not a disabled row", () => {
    setEnv("SHEPHERD_TMP_INODE_PCT", "150");
    expect(tmpInodeBands()).toEqual({ warnPct: 80, errorPct: TMP_INODE_ERROR_PCT });
  });

  test("the sweep gate starts acting exactly where the row warns", async () => {
    // The row's entire premise. Both consumers now read one shared default, so this can only fail
    // if someone re-hardcodes a literal in either place — which is exactly the drift being guarded.
    const { warnPct } = tmpInodeBands();
    const fsp = await import("node:fs/promises");
    const at = async (usePct: number) => {
      const root = mkTmp();
      const ncc = join(root, "node-compile-cache");
      mkdirSync(ncc);
      // files=10000 so a whole-percent usePct is exact (no rounding at the boundary).
      const res = await sweepClaudeTmp({
        root,
        fsOps: {
          statfs: fakeStatfs(10_000, 10_000 - usePct * 100),
          readdir: fsp.readdir,
          stat: fsp.stat,
          rm: fsp.rm,
        } as never,
        log: () => {},
      });
      return res.swept;
    };
    expect(await at(warnPct - 1)).toBe(false); // below the row's warn band → sweeper idle
    expect(await at(warnPct)).toBe(true); // at the row's warn band → sweeper acts
  });

  test("bands are always ordered and in range — the postcondition classifyTmpInodes relies on", () => {
    for (const v of ["0", "-1", "1", "50", "80", "95", "96", "100", "150", "abc", ""]) {
      setEnv("SHEPHERD_TMP_INODE_PCT", v);
      const { warnPct, errorPct } = tmpInodeBands();
      expect(warnPct).toBeGreaterThan(0);
      expect(warnPct).toBeLessThanOrEqual(100);
      expect(errorPct).toBeGreaterThanOrEqual(warnPct);
    }
  });
});

describe("removeWorktreeScratch", () => {
  test("removes an existing target dir", async () => {
    const dir = mkTmp();
    expect(existsSync(dir)).toBe(true);
    await removeWorktreeScratch("/whatever", { dir });
    expect(existsSync(dir)).toBe(false);
  });

  test("no-op (no throw) when the dir is absent", async () => {
    const dir = join(tmpdir(), "tmp-sweep-absent-" + Math.random());
    await expect(removeWorktreeScratch("/whatever", { dir })).resolves.toBeUndefined();
  });

  test("swallows a throwing rm (resolves)", async () => {
    await expect(
      removeWorktreeScratch("/whatever", {
        dir: "/x",
        rm: async () => {
          throw new Error("EACCES");
        },
      }),
    ).resolves.toBeUndefined();
  });

  test("dual-cleans BOTH the disk and legacy roots (#1875)", async () => {
    setEnv("SHEPHERD_TMP_SWEEP_DIR", "/disk/root"); // claudeTmpRoot() → disk
    setEnv("TMPDIR", "/legacy/base"); // legacyClaudeTmpRoot() → /legacy/base/claude-$uid
    const wt = "/home/u/Work/proj";
    const calls: string[] = [];
    await removeWorktreeScratch(wt, {
      rm: (async (p: string) => {
        calls.push(String(p));
      }) as never,
    });
    // rm is called once per DEDUPED candidate, in order (disk primary, then legacy tmpfs).
    expect(calls).toEqual(worktreeScratchDirCandidates(wt));
    expect(calls.length).toBe(2);
  });

  test("no-override collapses the two roots to a single rm call", async () => {
    setEnv("SHEPHERD_TMP_SWEEP_DIR", legacyClaudeTmpRoot()); // claudeTmpRoot() === legacy
    const calls: string[] = [];
    await removeWorktreeScratch("/home/u/Work/proj", {
      rm: (async (p: string) => {
        calls.push(String(p));
      }) as never,
    });
    expect(calls.length).toBe(1);
  });
});

// ── #1875: disk-backed agent TMPDIR geometry + migration helpers ────────────────
describe("agent tmp dir geometry (#1875)", () => {
  test("agentTmpDir(): default is ~/.cache/shepherd/tmp", () => {
    expect(agentTmpDir()).toBe(join(homedir(), ".cache", "shepherd", "tmp"));
  });

  test("agentTmpDir(): honors an explicit override", () => {
    setEnv("SHEPHERD_AGENT_TMPDIR", "/custom/disk");
    expect(agentTmpDir()).toBe("/custom/disk");
  });

  test("agentTmpDir(): an empty string disables the redirect (null)", () => {
    setEnv("SHEPHERD_AGENT_TMPDIR", "");
    expect(agentTmpDir()).toBeNull();
  });

  test("agentClaudeTmpRoot(): agentTmpDir + claude-$uid, null when disabled", () => {
    setEnv("SHEPHERD_AGENT_TMPDIR", "/custom/disk");
    expect(agentClaudeTmpRoot()).toBe(join("/custom/disk", nested));
    setEnv("SHEPHERD_AGENT_TMPDIR", "");
    expect(agentClaudeTmpRoot()).toBeNull();
  });

  test("legacyClaudeTmpRoot(): <tmpdir>/claude-$uid", () => {
    expect(legacyClaudeTmpRoot()).toBe(join(tmpdir(), nested));
  });

  test("sessionScratchpadDirCandidates: long before short, roots collapse with no override", () => {
    setEnv("SHEPHERD_TMP_SWEEP_DIR", legacyClaudeTmpRoot()); // primary === legacy
    expect(sessionScratchpadDirCandidates("/home/u/Work/proj", "sid").length).toBe(2);
    setEnv("SHEPHERD_TMP_SWEEP_DIR", "/disk/root"); // primary !== legacy
    const legacy = legacyClaudeTmpRoot();
    expect(sessionScratchpadDirCandidates("/home/u/Work/proj", SHORT_SID)).toEqual([
      `/disk/root/-home-u-Work-proj/${SHORT_SID}/scratchpad`,
      "/disk/root/s/535007066372/scratchpad",
      `${legacy}/-home-u-Work-proj/${SHORT_SID}/scratchpad`,
      `${legacy}/s/535007066372/scratchpad`,
    ]);
  });

  test("existingScratchpadDir + scratchpadHasFiles: short form, unless the long form exists", async () => {
    const root = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", root);
    setEnv("TMPDIR", mkTmp());
    const wt = "/home/u/Work/proj";
    const short = join(root, "s", "535007066372", "scratchpad");
    const long = join(root, "-home-u-Work-proj", SHORT_SID, "scratchpad");
    expect(await existingScratchpadDir(wt, SHORT_SID)).toBe(long);
    mkdirSync(short, { recursive: true });
    expect(await scratchpadHasFiles(wt, SHORT_SID)).toBe(false);
    writeFileSync(join(short, "r.md"), "x");
    expect(await existingScratchpadDir(wt, SHORT_SID)).toBe(short);
    expect(await scratchpadHasFiles(wt, SHORT_SID)).toBe(true);
    mkdirSync(long, { recursive: true });
    expect(await existingScratchpadDir(wt, SHORT_SID)).toBe(long);
  });

  test("a legacy short-form dir counts only when its tree is private to this uid", async () => {
    setEnv("SHEPHERD_TMP_SWEEP_DIR", mkTmp());
    const legacyBase = mkTmp();
    setEnv("TMPDIR", legacyBase);
    const short = join(legacyBase, nested, "s", "535007066372", "scratchpad");
    mkdirSync(join(legacyBase, nested), { mode: 0o700 });
    mkdirSync(short, { recursive: true });
    writeFileSync(join(short, "r.md"), "x");
    expect(await existingScratchpadDir("/w", SHORT_SID)).toBe(short);
    chmodSync(join(legacyBase, nested), 0o755);
    expect(await existingScratchpadDir("/w", SHORT_SID)).not.toBe(short);
    expect(await scratchpadHasFiles("/w", SHORT_SID)).toBe(false);
  });

  test("existingScratchpadDir + scratchpadHasFiles: fall back to the legacy tmpfs root", async () => {
    const diskRoot = mkTmp();
    const legacyBase = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", diskRoot); // claudeTmpRoot() → disk (primary, absent)
    setEnv("TMPDIR", legacyBase); // legacyClaudeTmpRoot() → legacyBase/claude-$uid
    const wt = "/home/u/Work/proj";
    const sid = "sess-legacy";
    const dash = wt.replace(/[/.]/g, "-");
    const legacyDir = join(legacyBase, nested, dash, sid, "scratchpad");
    mkdirSync(join(legacyBase, nested), { mode: 0o700 }); // private, as claude creates it (N11)
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "note.txt"), "x");
    // Only the legacy dir exists → resolver falls back to it, and the Files-tab gate lights.
    expect(await existingScratchpadDir(wt, sid)).toBe(legacyDir);
    expect(await scratchpadHasFiles(wt, sid)).toBe(true);
  });

  test("isPrivateDirStat: real dir owned by this uid, optional exact mode", () => {
    const st = (o: { dir?: boolean; link?: boolean; uid?: number; mode?: number }) => ({
      isDirectory: () => o.dir ?? true,
      isSymbolicLink: () => o.link ?? false,
      uid: o.uid ?? 1000,
      mode: o.mode ?? 0o40700,
    });
    expect(isPrivateDirStat(st({}), 1000, 0o700)).toBe(true);
    expect(isPrivateDirStat(st({ mode: 0o40755 }), 1000)).toBe(true);
    expect(isPrivateDirStat(st({ mode: 0o40755 }), 1000, 0o700)).toBe(false);
    expect(isPrivateDirStat(st({ uid: 1001 }), 1000, 0o700)).toBe(false);
    expect(isPrivateDirStat(st({ link: true }), 1000)).toBe(false);
    expect(isPrivateDirStat(st({ dir: false }), 1000)).toBe(false);
  });

  test("existingScratchpadDir: a legacy tree that is not private to this uid → primary", async () => {
    const diskRoot = mkTmp();
    const legacyBase = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", diskRoot);
    setEnv("TMPDIR", legacyBase);
    const wt = "/home/u/Work/proj";
    const sid = "sess-open";
    const dash = wt.replace(/[/.]/g, "-");
    mkdirSync(join(legacyBase, nested), { mode: 0o700 });
    chmodSync(join(legacyBase, nested), 0o755); // e.g. pre-created by another local user
    const legacyDir = join(legacyBase, nested, dash, sid, "scratchpad");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "planted"), "x");
    expect(await existingScratchpadDir(wt, sid)).toBe(join(diskRoot, dash, sid, "scratchpad"));
    expect(await scratchpadHasFiles(wt, sid)).toBe(false);
  });

  test("existingScratchpadDir: prefers the disk root when BOTH exist", async () => {
    const diskRoot = mkTmp();
    const legacyBase = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", diskRoot);
    setEnv("TMPDIR", legacyBase);
    const wt = "/home/u/Work/proj";
    const sid = "sess-both";
    const dash = wt.replace(/[/.]/g, "-");
    const primaryDir = join(diskRoot, dash, sid, "scratchpad");
    const legacyDir = join(legacyBase, nested, dash, sid, "scratchpad");
    mkdirSync(primaryDir, { recursive: true });
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(primaryDir, "b"), "y");
    writeFileSync(join(legacyDir, "a"), "x");
    expect(await existingScratchpadDir(wt, sid)).toBe(primaryDir);
  });

  test("reapFallowCaches: default set reaps a stale fallow cache at the bare agentTmpDir() root", async () => {
    const agentRoot = mkTmp();
    const claudeRootDir = mkTmp();
    const tmpBase = mkTmp(); // empty — keeps the other default roots (+bare /tmp) out of play
    setEnv("SHEPHERD_AGENT_TMPDIR", agentRoot);
    setEnv("SHEPHERD_TMP_SWEEP_DIR", claudeRootDir);
    setEnv("TMPDIR", tmpBase);
    const dir = join(agentRoot, `${FALLOW_CACHE_PREFIX}bare`);
    mkdirSync(dir);
    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);
    utimesSync(dir, old, old);
    // NO `roots` override → exercises the DEFAULT computed set, which must include agentTmpDir().
    await reapFallowCaches({ now, staleMs: 24 * 3600_000, fsOps: fsp, log: () => {} });
    expect(existsSync(dir)).toBe(false);
  });

  test("reapFallowCaches: a DISABLED agent tmp dir is not scanned", async () => {
    const agentRoot = mkTmp();
    const claudeRootDir = mkTmp();
    const tmpBase = mkTmp();
    setEnv("SHEPHERD_AGENT_TMPDIR", ""); // disabled
    setEnv("SHEPHERD_TMP_SWEEP_DIR", claudeRootDir);
    setEnv("TMPDIR", tmpBase);
    const dir = join(agentRoot, `${FALLOW_CACHE_PREFIX}x`);
    mkdirSync(dir);
    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);
    utimesSync(dir, old, old);
    await reapFallowCaches({ now, staleMs: 24 * 3600_000, fsOps: fsp, log: () => {} });
    expect(existsSync(dir)).toBe(true); // survives — bare agent root not in the default set
  });

  test("sweepClaudeTmp: the default (forced) path also sweeps the bare agentTmpDir() root", async () => {
    const agentRoot = mkTmp();
    const claudeRootDir = mkTmp();
    const tmpBase = mkTmp();
    setEnv("SHEPHERD_AGENT_TMPDIR", agentRoot);
    setEnv("SHEPHERD_TMP_SWEEP_DIR", claudeRootDir);
    setEnv("TMPDIR", tmpBase);
    const ncc = join(agentRoot, "node-compile-cache");
    mkdirSync(ncc);
    const staleBunx = join(agentRoot, "bunx-1000-x");
    mkdirSync(staleBunx);
    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);
    utimesSync(staleBunx, old, old);
    // thresholdPct: 0 forces the sweep (gate bypassed); NO `root` override → default sweepRoots.
    const res = await sweepClaudeTmp({ thresholdPct: 0, now, fsOps: fsp, log: () => {} });
    expect(res.swept).toBe(true);
    expect(existsSync(ncc)).toBe(false); // wholesale, at the bare agent root
    expect(existsSync(staleBunx)).toBe(false); // stale regenerable cache, at the bare agent root
  });
});

describe("reapFallowCaches", () => {
  test("reaps stale caches inside fallow 3's per-user snapshot dir, keeping fresh ones", async () => {
    const root = mkTmp();
    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);
    const stale = join(fallowSnapshotDir(root), `${FALLOW_CACHE_PREFIX}stale`);
    const fresh = join(fallowSnapshotDir(root), `${FALLOW_CACHE_PREFIX}fresh`);
    mkdirSync(stale, { recursive: true });
    mkdirSync(fresh);
    utimesSync(stale, old, old);

    const res = await reapFallowCaches({
      now,
      staleMs: 24 * 3600_000,
      fsOps: fsp,
      log: () => {},
      roots: [root],
    });
    expect(res.removed).toBe(1);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  // #1862: 157 orphaned sidecars were found on one host. The reaper only ever removed sidecars
  // ALONGSIDE a surviving dir, so once the dir went (interrupted run, external cleanup) its
  // sidecars became permanently unreachable — they never match the dir path the pass stats.
  test("an orphaned sidecar (its cache dir already gone) is age-gate-removed on its own", async () => {
    const root = mkTmp();
    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);

    const orphan = join(root, `${FALLOW_CACHE_PREFIX}deadbeef.lock`);
    const orphanSha = join(root, `${FALLOW_CACHE_PREFIX}deadbeef.sha`);
    writeFileSync(orphan, "");
    writeFileSync(orphanSha, "");
    utimesSync(orphan, old, old);
    utimesSync(orphanSha, old, old);

    // A sidecar whose dir is STILL THERE must be left to the dir pass, not reaped here.
    const liveDir = join(root, `${FALLOW_CACHE_PREFIX}cafe`);
    mkdirSync(liveDir); // fresh mtime → the dir itself is kept
    const liveLock = `${liveDir}.lock`;
    writeFileSync(liveLock, "");
    utimesSync(liveLock, old, old);

    const res = await reapFallowCaches({
      now,
      staleMs: 24 * 3600_000,
      fsOps: fsp,
      log: () => {},
      roots: [root],
    });

    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(orphanSha)).toBe(false);
    expect(existsSync(liveLock)).toBe(true);
    expect(existsSync(liveDir)).toBe(true);
    expect(res.removed).toBe(2);
  });

  test("a FRESH orphaned sidecar is kept — the age gate still applies", async () => {
    const root = mkTmp();
    const orphan = join(root, `${FALLOW_CACHE_PREFIX}fresh.lock`);
    writeFileSync(orphan, "");

    const res = await reapFallowCaches({
      now: Date.now(),
      staleMs: 24 * 3600_000,
      fsOps: fsp,
      log: () => {},
      roots: [root],
    });

    expect(existsSync(orphan)).toBe(true);
    expect(res.removed).toBe(0);
  });

  test("removes a stale fallow dir and its .lock / .last-used sidecars", async () => {
    const root = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", root);

    const name = `${FALLOW_CACHE_PREFIX}abc123`;
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(`${dir}.lock`, "");
    writeFileSync(`${dir}.last-used`, "");

    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);
    utimesSync(dir, old, old);

    // Injecting the scanned root makes `removed === 1` deterministic regardless of bare-`/tmp`
    // contents or a concurrent test process — env-independent isolation (#817).
    const res = await reapFallowCaches({
      now,
      staleMs: 24 * 3600_000,
      fsOps: fsp,
      log: () => {},
      roots: [root],
    });

    expect(res.removed).toBe(1);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(`${dir}.lock`)).toBe(false);
    expect(existsSync(`${dir}.last-used`)).toBe(false);
  });

  test("keeps a fresh fallow dir", async () => {
    const root = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", root);

    const name = `${FALLOW_CACHE_PREFIX}fresh`;
    const dir = join(root, name);
    mkdirSync(dir);

    // roots: [root] isolates this assertion from foreign fallow-audit-base-cache-* dirs
    // the real fallow tool / a concurrent test process leaves in the system tmpdir (#817).
    const res = await reapFallowCaches({
      now: Date.now(),
      staleMs: 24 * 3600_000,
      fsOps: fsp,
      log: () => {},
      roots: [root],
    });

    expect(res.removed).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  test("ignores non-fallow dirs", async () => {
    const root = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", root);

    const otherDir = join(root, "bunx-1000-something");
    mkdirSync(otherDir);
    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);
    utimesSync(otherDir, old, old);

    // roots: [root] isolates this assertion from foreign fallow-audit-base-cache-* dirs
    // the real fallow tool / a concurrent test process leaves in the system tmpdir (#817).
    const res = await reapFallowCaches({
      now,
      staleMs: 24 * 3600_000,
      fsOps: fsp,
      log: () => {},
      roots: [root],
    });

    expect(res.removed).toBe(0);
    expect(existsSync(otherDir)).toBe(true);
  });

  test("ignores .lock and .last-used sidecar entries in the scan", async () => {
    // Even if a .lock / .last-used entry matches the prefix after stripping, they must not
    // be treated as primary cache dirs — the reaper skips them; they're removed alongside
    // their parent, not independently.
    const root = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", root);

    // Create only sidecars, no parent dir (orphaned sidecars).
    writeFileSync(join(root, `${FALLOW_CACHE_PREFIX}orphan.lock`), "");
    writeFileSync(join(root, `${FALLOW_CACHE_PREFIX}orphan.last-used`), "");

    // roots: [root] isolates this assertion from foreign fallow-audit-base-cache-* dirs
    // the real fallow tool / a concurrent test process leaves in the system tmpdir (#817).
    const res = await reapFallowCaches({
      now: Date.now(),
      staleMs: 24 * 3600_000,
      fsOps: fsp,
      log: () => {},
      roots: [root],
    });

    // sidecars are skipped, so removed count stays 0; the sidecar files themselves stay
    expect(res.removed).toBe(0);
  });

  test("scans the bare tmpdir() root", async () => {
    // Simulate a stale fallow cache landing in the system tmpdir (TMPDIR was system default
    // during the push). We create it under a test-controlled root set as SHEPHERD_TMP_SWEEP_DIR
    // but also verify tmpdir() is in the scan roots by using the real tmpdir.
    const sysTmp = tmpdir();
    const name = `${FALLOW_CACHE_PREFIX}systmp-test-${Math.random().toString(36).slice(2)}`;
    const dir = join(sysTmp, name);
    mkdirSync(dir);
    dirs.push(dir); // cleaned up in afterEach

    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);
    utimesSync(dir, old, old);

    // Point SHEPHERD_TMP_SWEEP_DIR to a fresh temp dir that has NO fallow caches,
    // so only the systmp root can supply the removed count.
    const cleanRoot = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", cleanRoot);

    await reapFallowCaches({
      now,
      staleMs: 24 * 3600_000,
      fsOps: fsp,
      log: () => {},
    });

    // Count not asserted: under concurrency a different process's reaper may sweep the dir
    // first, leaving removed: 0. The dir's removal proves tmpdir() is in the default scan
    // set (#817) — SHEPHERD_TMP_SWEEP_DIR points to an empty cleanRoot so only the bare
    // tmpdir() root could have removed it.
    expect(existsSync(dir)).toBe(false);
  });

  test("runs without a statfs/inode gate", async () => {
    // reapFallowCaches must work even when statfs would be unavailable (no fsOps.statfs).
    const root = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", root);

    const name = `${FALLOW_CACHE_PREFIX}ungated`;
    const dir = join(root, name);
    mkdirSync(dir);
    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);
    utimesSync(dir, old, old);

    // Only provide readdir/stat/rm — no statfs property at all.
    // roots: [root] isolates this assertion from foreign fallow-audit-base-cache-* dirs
    // the real fallow tool / a concurrent test process leaves in the system tmpdir (#817).
    const res = await reapFallowCaches({
      now,
      staleMs: 24 * 3600_000,
      fsOps: { readdir: fsp.readdir, stat: fsp.stat, rm: fsp.rm },
      log: () => {},
      roots: [root],
    });

    expect(res.removed).toBe(1);
    expect(existsSync(dir)).toBe(false);
  });

  test("never rejects; per-entry errors are swallowed", async () => {
    const root = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", root);

    const name = `${FALLOW_CACHE_PREFIX}bad`;
    const dir = join(root, name);
    mkdirSync(dir);
    const now = Date.now();
    const old = new Date(now - 48 * 3600_000);
    utimesSync(dir, old, old);

    // roots: [root] isolates this assertion from foreign fallow-audit-base-cache-* dirs
    // the real fallow tool / a concurrent test process leaves in the system tmpdir (#817).
    const res = await reapFallowCaches({
      now,
      staleMs: 24 * 3600_000,
      fsOps: {
        readdir: fsp.readdir,
        stat: fsp.stat,
        rm: async () => {
          throw new Error("EACCES");
        },
      },
      log: () => {},
      roots: [root],
    });

    // rm threw, so nothing removed — but we did not reject
    expect(res.removed).toBe(0);
  });
});

describe("pruneRepoWorktrees", () => {
  test("invokes git -C <repo> worktree prune once per repo", async () => {
    const calls: Array<{ repo: string; args: string[] }> = [];
    const fakeExecGit = async (repo: string, args: string[]) => {
      calls.push({ repo, args });
    };

    const res = await pruneRepoWorktrees(["/repo/a", "/repo/b"], {
      execGit: fakeExecGit,
      isGitRepo: async () => true,
      log: () => {},
    });

    expect(res.pruned).toBe(2);
    expect(res.failed).toBe(0);
    expect(calls).toHaveLength(2);
    expect(calls.at(0)?.args).toEqual(["-C", "/repo/a", "worktree", "prune", "--expire=now"]);
    expect(calls.at(1)?.args).toEqual(["-C", "/repo/b", "worktree", "prune", "--expire=now"]);
  });

  test("a failing repo does not abort the others", async () => {
    const calls: string[] = [];
    const fakeExecGit = async (repo: string) => {
      if (repo === "/repo/bad") throw new Error("not a git repo");
      calls.push(repo);
    };

    const res = await pruneRepoWorktrees(["/repo/bad", "/repo/good"], {
      execGit: fakeExecGit,
      isGitRepo: async () => true,
      log: () => {},
    });

    expect(res.pruned).toBe(1);
    expect(res.failed).toBe(1);
    expect(calls).toEqual(["/repo/good"]);
  });

  test("skips non-git folders silently — no prune, no failure, no log", async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    const res = await pruneRepoWorktrees(["/work/gdpr", "/work/repo"], {
      execGit: async (repo) => {
        calls.push(repo);
      },
      isGitRepo: async (repo) => repo === "/work/repo",
      log: (msg) => logs.push(msg),
    });

    expect(res).toEqual({ pruned: 1, failed: 0 });
    expect(calls).toEqual(["/work/repo"]);
    expect(logs).toEqual([]);
  });

  test("never rejects; empty list returns zeroes", async () => {
    const res = await pruneRepoWorktrees([], { execGit: async () => {}, log: () => {} });
    expect(res).toEqual({ pruned: 0, failed: 0 });
  });
});

// ── reapAbandonedWorktrees ───────────────────────────────────────────────────

describe("reapAbandonedWorktrees", () => {
  const NOW = 1_700_000_000_000;
  // one worktree block; `extra` carries porcelain annotation lines.
  const porc = (path: string, extra: string[] = []) =>
    ["worktree " + path, "HEAD abcdef", "branch refs/heads/feat", ...extra, ""].join("\n");

  // Default: a single stale, clean worktree at /tmp/wt-a, high inode pressure, modern git.
  function reaperOpts(over: Record<string, unknown> = {}) {
    const removed: string[] = [];
    const opts = {
      repoPaths: ["/repo"],
      liveWorktreePaths: [] as string[],
      liveCwds: [] as string[],
      tmpRoots: ["/tmp"],
      now: NOW,
      statfs: fakeStatfs(1000, 100), // 90% used ≥ default 80
      realpath: async (p: string) => p,
      execGit: async (_cwd: string, args: string[]) => {
        if (args[0] === "--version") return "git version 2.54.0";
        if (args[0] === "worktree" && args[1] === "list") return porc("/tmp/wt-a");
        if (args[0] === "status") return ""; // clean
        return "";
      },
      fsOps: {
        readdir: async () => [] as Dirent[], // empty tree → freshness walk finds nothing
        stat: async () => ({ mtimeMs: 0 }) as unknown as Awaited<ReturnType<typeof fsp.stat>>,
      },
      removeWorktree: async (_repo: string, wt: string) => {
        removed.push(wt);
      },
      log: () => {},
      ...over,
    };
    return { opts, removed };
  }

  test("stale + clean + high pressure + modern git → reaped, retained 0", async () => {
    const { opts, removed } = reaperOpts();
    const r = await reapAbandonedWorktrees(opts as never);
    expect(r).toEqual({ reaped: 1, retained: 0 });
    expect(removed).toEqual(["/tmp/wt-a"]);
  });

  // #1862: pressure used to be read once off `tmpdir()`, so a quiet tmpfs vetoed reclaim on the
  // disk root agents actually write to post-#1875 (and vice versa). It is now per root.
  test("per-root pressure: only the candidate under the pressured root is reaped", async () => {
    const { opts, removed } = reaperOpts({
      tmpRoots: ["/quiet", "/loud"],
      statfs: (async (p: string) =>
        p === "/quiet" ? { files: 1000, ffree: 900 } : { files: 1000, ffree: 100 }) as never,
      execGit: async (_c: string, args: string[]) => {
        if (args[0] === "--version") return "git version 2.54.0";
        if (args[0] === "worktree" && args[1] === "list")
          return porc("/quiet/wt-a") + porc("/loud/wt-b");
        if (args[0] === "status") return "";
        return "";
      },
    });
    const r = await reapAbandonedWorktrees(opts as never);
    expect(removed).toEqual(["/loud/wt-b"]);
    expect(r).toEqual({ reaped: 1, retained: 1 });
  });

  test("a candidate is gated by its MOST SPECIFIC root, not its parent", async () => {
    // The roots nest. A worktree inside the quiet nested root must not inherit the loud parent's
    // justification — the pressure that licenses a destructive removal has to be the directory
    // the worktree is actually piling up in.
    const { opts, removed } = reaperOpts({
      tmpRoots: ["/t", "/t/nested"],
      statfs: (async (p: string) =>
        p === "/t/nested" ? { files: 1000, ffree: 900 } : { files: 1000, ffree: 100 }) as never,
      execGit: async (_c: string, args: string[]) => {
        if (args[0] === "--version") return "git version 2.54.0";
        if (args[0] === "worktree" && args[1] === "list") return porc("/t/nested/wt-a");
        if (args[0] === "status") return "";
        return "";
      },
    });
    const r = await reapAbandonedWorktrees(opts as never);
    expect(removed).toEqual([]);
    expect(r).toEqual({ reaped: 0, retained: 1 });
  });

  test("dirty (git status non-empty) → kept, retained 1", async () => {
    const { opts, removed } = reaperOpts({
      execGit: async (_c: string, args: string[]) => {
        if (args[0] === "--version") return "git version 2.54.0";
        if (args[0] === "worktree" && args[1] === "list") return porc("/tmp/wt-a");
        if (args[0] === "status") return " M file.ts\n"; // dirty
        return "";
      },
    });
    const r = await reapAbandonedWorktrees(opts as never);
    expect(r).toEqual({ reaped: 0, retained: 1 });
    expect(removed).toEqual([]);
  });

  test("git status THROWS → treated as dirty → kept", async () => {
    const { opts } = reaperOpts({
      execGit: async (_c: string, args: string[]) => {
        if (args[0] === "--version") return "git version 2.54.0";
        if (args[0] === "worktree" && args[1] === "list") return porc("/tmp/wt-a");
        if (args[0] === "status") throw new Error("git blew up");
        return "";
      },
    });
    expect(await reapAbandonedWorktrees(opts as never)).toEqual({ reaped: 0, retained: 1 });
  });

  for (const ann of ["locked", "bare", "prunable"]) {
    test(`porcelain '${ann}' annotation → kept`, async () => {
      const { opts, removed } = reaperOpts({
        execGit: async (_c: string, args: string[]) => {
          if (args[0] === "--version") return "git version 2.54.0";
          if (args[0] === "worktree" && args[1] === "list")
            return porc("/tmp/wt-a", [ann === "bare" ? "bare" : `${ann} some reason here`]);
          if (args[0] === "status") return "";
          return "";
        },
      });
      const r = await reapAbandonedWorktrees(opts as never);
      expect(r).toEqual({ reaped: 0, retained: 1 });
      expect(removed).toEqual([]);
    });
  }

  test("Shepherd session worktree marker → kept", async () => {
    const marked = "/tmp/x/.shepherd-worktrees/sess-1";
    const { opts } = reaperOpts({
      execGit: async (_c: string, args: string[]) => {
        if (args[0] === "--version") return "git version 2.54.0";
        if (args[0] === "worktree" && args[1] === "list") return porc(marked);
        if (args[0] === "status") return "";
        return "";
      },
    });
    expect(await reapAbandonedWorktrees(opts as never)).toEqual({ reaped: 0, retained: 1 });
  });

  test("live-session worktreePath → kept", async () => {
    const { opts } = reaperOpts({ liveWorktreePaths: ["/tmp/wt-a"] });
    expect(await reapAbandonedWorktrees(opts as never)).toEqual({ reaped: 0, retained: 1 });
  });

  test("live /proc cwd under the candidate → kept", async () => {
    const { opts } = reaperOpts({ liveCwds: ["/tmp/wt-a/packages/x"] });
    expect(await reapAbandonedWorktrees(opts as never)).toEqual({ reaped: 0, retained: 1 });
  });

  test("fresh (recent mtime) → kept", async () => {
    const { opts } = reaperOpts({
      fsOps: {
        readdir: async () => [] as Dirent[],
        stat: async () => ({ mtimeMs: NOW }) as unknown as Awaited<ReturnType<typeof fsp.stat>>,
      },
    });
    expect(await reapAbandonedWorktrees(opts as never)).toEqual({ reaped: 0, retained: 1 });
  });

  test("below inode threshold → discovered but NOT removed; retained reflects it", async () => {
    const { opts, removed } = reaperOpts({ statfs: fakeStatfs(1000, 900) }); // 10% < 80
    const r = await reapAbandonedWorktrees(opts as never);
    expect(r).toEqual({ reaped: 0, retained: 1 });
    expect(removed).toEqual([]);
  });

  test("git below the 2.38 floor → discovered but NOT removed", async () => {
    const { opts, removed } = reaperOpts({
      execGit: async (_c: string, args: string[]) => {
        if (args[0] === "--version") return "git version 2.35.0";
        if (args[0] === "worktree" && args[1] === "list") return porc("/tmp/wt-a");
        if (args[0] === "status") return "";
        return "";
      },
    });
    expect(await reapAbandonedWorktrees(opts as never)).toEqual({ reaped: 0, retained: 1 });
    expect(removed).toEqual([]);
  });

  test("candidate NOT under any tmp root → not a candidate", async () => {
    const { opts } = reaperOpts({
      execGit: async (_c: string, args: string[]) => {
        if (args[0] === "--version") return "git version 2.54.0";
        if (args[0] === "worktree" && args[1] === "list") return porc("/home/me/work/wt");
        if (args[0] === "status") return "";
        return "";
      },
    });
    expect(await reapAbandonedWorktrees(opts as never)).toEqual({ reaped: 0, retained: 0 });
  });

  test("symlinked tmp root: resolved candidate still segment-aligns and is refused", async () => {
    // Porcelain emits /tmp/wt-a; realpath resolves /tmp → /private/tmp (macOS-style), while
    // tmpRoots + liveCwds arrive in the /private/tmp form. The resolved candidate must still
    // match a tmp root AND the live-cwd, and be kept — a non-match would read as "not protected".
    const realpath = async (p: string) => p.replace(/^\/tmp(\/|$)/, "/private/tmp$1");
    const { opts, removed } = reaperOpts({
      realpath,
      tmpRoots: ["/private/tmp"],
      liveCwds: ["/private/tmp/wt-a/sub"],
    });
    const r = await reapAbandonedWorktrees(opts as never);
    expect(r).toEqual({ reaped: 0, retained: 1 }); // under tmp (so a candidate) AND live-cwd (so kept)
    expect(removed).toEqual([]);
  });
});

// ── resolveStoreVersionDirs ──────────────────────────────────────────────────

describe("resolveStoreVersionDirs", () => {
  test("keeps only /^v\\d+$/ directories", () => {
    const entries = [
      dirent("v10", true),
      dirent("v9", true),
      dirent("v10", false), // a FILE named v10 — excluded (not a dir)
      dirent("index", true),
      dirent("version", true), // not v<digits>
      dirent(".lock", false),
    ];
    expect(resolveStoreVersionDirs(entries)).toEqual(["v10", "v9"]);
  });

  test("empty when nothing matches", () => {
    expect(resolveStoreVersionDirs([dirent("garbage", true)])).toEqual([]);
  });
});

// ── reclaimForkedPnpmStore ───────────────────────────────────────────────────

describe("reclaimForkedPnpmStore", () => {
  const NOW = 1_700_000_000_000;
  const ROOT = "/tmp/.pnpm-store";

  // A reclaimable store: v10 with files/ (one bucket, one content file) + index/, all stale,
  // every content file nlink 1. The harness fakes fs entirely in memory — `unlink`/`rmdir`
  // just record paths; emptiness is derived by reclaimContentDir from the per-entry pass, so
  // the recorded paths (not a mutated tree) are what the assertions read.
  function storeHarness() {
    const R: Record<string, Dirent[]> = {
      [ROOT]: [dirent("v10", true)],
      [`${ROOT}/v10`]: [dirent("files", true), dirent("index", true)],
      [`${ROOT}/v10/files`]: [dirent("9f", true)],
      [`${ROOT}/v10/files/9f`]: [dirent("abc", false)],
      [`${ROOT}/v10/index`]: [dirent("meta", false)],
    };
    const mtimes: Record<string, number> = {};
    const nlinks: Record<string, number> = {};
    const unlinked: string[] = [];
    const rmdirs: string[] = [];
    const unlinkErrors = new Set<string>();
    const opts = {
      storeRoots: [ROOT],
      now: NOW,
      statfs: fakeStatfs(1000, 100), // 90% ≥ 80
      fsOps: {
        readdir: async (p: string) => {
          const e = R[String(p)];
          if (!e) throw new Error("ENOENT " + p);
          return e;
        },
        stat: async (p: string) =>
          ({
            mtimeMs: mtimes[String(p)] ?? 0,
            nlink: nlinks[String(p)] ?? 1,
          }) as unknown as Awaited<ReturnType<typeof fsp.stat>>,
        unlink: async (p: string) => {
          if (unlinkErrors.has(String(p))) throw new Error("EACCES " + p);
          unlinked.push(String(p));
        },
        rmdir: async (p: string) => {
          rmdirs.push(String(p));
        },
      },
      log: () => {},
    };
    return { opts, R, mtimes, nlinks, unlinked, rmdirs, unlinkErrors };
  }

  test("fully idle + unlinked → frees every file, prunes the bucket, leaves index/", async () => {
    const { opts, unlinked, rmdirs } = storeHarness();
    const r = await reclaimForkedPnpmStore(opts as never);
    expect(r.reason).toBe("reclaimed");
    expect(r.freedFiles).toBe(1);
    expect(r.freedDirs).toBe(1);
    expect(unlinked).toEqual([`${ROOT}/v10/files/9f/abc`]);
    expect(rmdirs).toEqual([`${ROOT}/v10/files/9f`]); // emptied bucket pruned
    // index/ metadata and the files/ dir itself are never touched.
    expect(unlinked).not.toContain(`${ROOT}/v10/index/meta`);
    expect(rmdirs).not.toContain(`${ROOT}/v10/files`);
  });

  // #1862: pnpm forks its store BESIDE the install to stay same-filesystem, so post-#1875 a
  // trusted agent's install forks it on disk. Defaulting to `<tmpdir>/.pnpm-store` alone meant
  // that store was never reclaimed by anything.
  test("reclaims a store under every configured root, gated on that root's own pressure", async () => {
    const { opts, R, unlinked } = storeHarness();
    const DISK = "/disk/.pnpm-store";
    R[DISK] = [dirent("v10", true)];
    R[`${DISK}/v10`] = [dirent("files", true), dirent("index", true)];
    R[`${DISK}/v10/files`] = [dirent("aa", true)];
    R[`${DISK}/v10/files/aa`] = [dirent("blob", false)];
    R[`${DISK}/v10/index`] = [dirent("meta", false)];

    const r = await reclaimForkedPnpmStore({
      ...opts,
      storeRoots: [ROOT, DISK],
    } as never);

    expect(r.freedFiles).toBe(2);
    expect(unlinked).toContain(`${DISK}/v10/files/aa/blob`);
  });

  test("a quiet root's store is skipped without vetoing a pressured root's", async () => {
    const { opts, R, unlinked } = storeHarness();
    const QUIET = "/quiet/.pnpm-store";
    R[QUIET] = [dirent("v10", true)];
    R[`${QUIET}/v10`] = [dirent("files", true)];
    R[`${QUIET}/v10/files`] = [dirent("aa", true)];
    R[`${QUIET}/v10/files/aa`] = [dirent("blob", false)];

    const r = await reclaimForkedPnpmStore({
      ...opts,
      storeRoots: [ROOT, QUIET],
      // Gate reads the store's PARENT dir, so key on that.
      statfs: (async (p: string) =>
        p === "/quiet" ? { files: 1000, ffree: 900 } : { files: 1000, ffree: 100 }) as never,
    } as never);

    expect(unlinked).toEqual([`${ROOT}/v10/files/9f/abc`]);
    expect(r.reason).toContain("below-threshold");
  });

  test("retained worktrees no longer gate: the pass still frees the unlinked fraction", async () => {
    // #1880 relaxed the retained skip — a linked (nlink>1) file is kept, an unlinked sibling freed.
    const { opts, R, nlinks, unlinked, rmdirs } = storeHarness();
    R[`${ROOT}/v10/files/9f`] = [dirent("abc", false), dirent("def", false)];
    nlinks[`${ROOT}/v10/files/9f/abc`] = 2; // still linked by a surviving worktree → keep
    const r = await reclaimForkedPnpmStore(opts as never);
    expect(r.reason).toBe("reclaimed");
    expect(r.freedFiles).toBe(1);
    expect(unlinked).toEqual([`${ROOT}/v10/files/9f/def`]); // only the nlink===1 file
    expect(r.freedDirs).toBe(0);
    expect(rmdirs).toEqual([]); // bucket still holds the linked file → not pruned
  });

  test("inode pressure below threshold → skip, nothing freed", async () => {
    const { opts, unlinked } = storeHarness();
    opts.statfs = fakeStatfs(1000, 900); // 10%
    const r = await reclaimForkedPnpmStore(opts as never);
    expect(r.reason).toContain("below-threshold");
    expect(r.freedFiles).toBe(0);
    expect(unlinked).toEqual([]);
  });

  test("missing store dir → no-store", async () => {
    const { opts } = storeHarness();
    opts.fsOps.readdir = async () => {
      throw new Error("ENOENT");
    };
    const r = await reclaimForkedPnpmStore(opts as never);
    expect(r.reason).toBe("no-store");
    expect(r.freedFiles).toBe(0);
  });

  test("no v* dir → no-version-dir", async () => {
    const { opts, R } = storeHarness();
    R[ROOT] = [dirent("garbage", true)];
    expect((await reclaimForkedPnpmStore(opts as never)).reason).toBe("no-version-dir");
  });

  test("fresh non-v* sibling → whole-store skip", async () => {
    const { opts, R, mtimes, unlinked } = storeHarness();
    R[ROOT] = [dirent("v10", true), dirent("staging.lock", false)];
    mtimes[`${ROOT}/staging.lock`] = NOW; // fresh
    const r = await reclaimForkedPnpmStore(opts as never);
    expect(r.reason).toContain("sibling-fresh");
    expect(unlinked).toEqual([]);
  });

  test("stale but unrecognized non-v* directory sibling → whole-store skip", async () => {
    const { opts, R, unlinked } = storeHarness();
    R[ROOT] = [dirent("v10", true), dirent("staging", true)]; // stale dir, unknown
    const r = await reclaimForkedPnpmStore(opts as never);
    expect(r.reason).toContain("sibling-unrecognized");
    expect(unlinked).toEqual([]);
  });

  test("a busy version dir (recent depth-2 mtime) is skipped per-dir, nothing freed", async () => {
    const { opts, mtimes, unlinked } = storeHarness();
    mtimes[`${ROOT}/v10/files/9f`] = NOW; // a bucket (depth 2) touched recently
    const r = await reclaimForkedPnpmStore(opts as never);
    expect(r.reason).toBe("reclaimed"); // pass ran; the busy dir was just skipped
    expect(r.freedFiles).toBe(0);
    expect(unlinked).toEqual([]);
  });

  test("busy version dir skipped, idle sibling version dir still reclaimed", async () => {
    const { opts, R, mtimes, unlinked } = storeHarness();
    R[ROOT] = [dirent("v10", true), dirent("v11", true)];
    R[`${ROOT}/v11`] = [dirent("files", true), dirent("index", true)];
    R[`${ROOT}/v11/files`] = [dirent("aa", true)];
    R[`${ROOT}/v11/files/aa`] = [dirent("xyz", false)];
    R[`${ROOT}/v11/index`] = [dirent("meta", false)];
    mtimes[`${ROOT}/v10/files/9f`] = NOW; // v10 busy → skipped
    const r = await reclaimForkedPnpmStore(opts as never);
    expect(r.freedFiles).toBe(1);
    expect(unlinked).toEqual([`${ROOT}/v11/files/aa/xyz`]); // only the idle dir reclaimed
  });

  test("a bucket unreadable during the walk → kept (not provably unlinked), no throw", async () => {
    // Idleness passes (depth-2 only stats the bucket dir), but the reclaim walk must descend
    // into it — a readdir error there leaves the bucket standing, never an unlink/prune.
    const { opts, R, unlinked, rmdirs } = storeHarness();
    delete R[`${ROOT}/v10/files/9f`]; // readdir(bucket) throws inside reclaimContentDir
    const r = await reclaimForkedPnpmStore(opts as never);
    expect(r.reason).toBe("reclaimed");
    expect(r.freedFiles).toBe(0);
    expect(unlinked).toEqual([]);
    expect(rmdirs).toEqual([]); // bucket not pruned
  });

  test("an unlink error leaves that file and its bucket in place, others still freed", async () => {
    const { opts, R, unlinked, rmdirs, unlinkErrors } = storeHarness();
    R[`${ROOT}/v10/files/9f`] = [dirent("abc", false), dirent("def", false)];
    unlinkErrors.add(`${ROOT}/v10/files/9f/def`); // unlink throws for def
    const r = await reclaimForkedPnpmStore(opts as never);
    expect(r.reason).toBe("reclaimed");
    expect(r.freedFiles).toBe(1);
    expect(unlinked).toEqual([`${ROOT}/v10/files/9f/abc`]); // abc freed, def kept
    expect(r.freedDirs).toBe(0);
    expect(rmdirs).toEqual([]); // def remains → bucket not pruned
  });
});

// ── #2304: single-base (own-session) scratch + the orphan reconcile ─────────────
describe("sessionScratchRootCandidates (#2304)", () => {
  test("disk + legacy twin, in order", () => {
    setEnv("SHEPHERD_TMP_SWEEP_DIR", "/disk/root");
    setEnv("TMPDIR", "/legacy/base");
    expect(sessionScratchRootCandidates("/home/u/Work/proj")).toEqual([
      "/disk/root/-home-u-Work-proj",
      `/legacy/base/claude-${process.getuid?.() ?? 1000}/-home-u-Work-proj`,
    ]);
  });

  test("no override collapses to one candidate", () => {
    setEnv("SHEPHERD_TMP_SWEEP_DIR", legacyClaudeTmpRoot());
    expect(sessionScratchRootCandidates("/home/u/Work/proj").length).toBe(1);
  });

  test("is a DIFFERENT base from the doubled sub-agent one", () => {
    setEnv("SHEPHERD_TMP_SWEEP_DIR", "/disk/root");
    const wt = "/home/u/Work/proj";
    expect(sessionScratchRootCandidates(wt)[0]).not.toBe(worktreeScratchDir(wt));
  });
});

describe("removeWorktreeScratch: single-base gate (#2304)", () => {
  const collect = async (wt: string): Promise<string[]> => {
    const calls: string[] = [];
    await removeWorktreeScratch(wt, {
      rm: (async (p: string) => {
        calls.push(String(p));
      }) as never,
    });
    return calls;
  };

  test("a real worktree path also clears the single base (both roots)", async () => {
    setEnv("SHEPHERD_TMP_SWEEP_DIR", "/disk/root");
    setEnv("TMPDIR", "/legacy/base");
    const wt = "/home/u/Work/.shepherd-worktrees/proj-slug";
    const calls = await collect(wt);
    expect(calls).toEqual([
      ...worktreeScratchDirCandidates(wt),
      ...sessionScratchRootCandidates(wt),
    ]);
    expect(calls.length).toBe(4);
  });

  test("archive removes the worktree's short-form dirs and no other session's", async () => {
    const root = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", root);
    setEnv("TMPDIR", mkTmp());
    const wt = "/home/u/Work/.shepherd-worktrees/proj-slug";
    const main = "/home/u/Work/proj";
    const otherSid = "cf6fda6e-9320-4925-8435-0e8091485089";
    const own = shortScratchDir(root, SHORT_SID);
    const other = shortScratchDir(root, otherSid);
    for (const d of [own, other]) mkdirSync(join(d, "scratchpad"), { recursive: true });
    mkdirSync(join(root, wt.replace(/[/.]/g, "-"), SHORT_SID, "tasks"), { recursive: true });
    mkdirSync(join(root, main.replace(/[/.]/g, "-"), otherSid, "tasks"), { recursive: true });
    await removeWorktreeScratch(wt);
    await removeWorktreeScratch(main);
    expect(existsSync(own)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  test("a MAIN CHECKOUT path clears only the doubled base — never the operator's own scratch", async () => {
    setEnv("SHEPHERD_TMP_SWEEP_DIR", "/disk/root");
    setEnv("TMPDIR", "/legacy/base");
    const main = "/home/u/Work/proj";
    const calls = await collect(main);
    expect(calls).toEqual(worktreeScratchDirCandidates(main));
    // The single base under a main checkout is where the OPERATOR's interactive claude
    // sessions write; it must not be touched.
    expect(calls).not.toContain("/disk/root/-home-u-Work-proj");
  });

  test("an explicit opts.dir still targets exactly that dir", async () => {
    const calls = await (async () => {
      const out: string[] = [];
      await removeWorktreeScratch("/home/u/Work/.shepherd-worktrees/x", {
        dir: "/only/this",
        rm: (async (p: string) => {
          out.push(String(p));
        }) as never,
      });
      return out;
    })();
    expect(calls).toEqual(["/only/this"]);
  });
});

describe("removeHelperScratch (#2304)", () => {
  test("clears the dashified cwd under both roots", async () => {
    setEnv("SHEPHERD_TMP_SWEEP_DIR", "/disk/root");
    setEnv("TMPDIR", "/legacy/base");
    const calls: string[] = [];
    await removeHelperScratch("/tmp/shepherd-namer-Ab3xZ9", {
      rm: (async (p: string) => {
        calls.push(String(p));
      }) as never,
    });
    expect(calls).toEqual([
      "/disk/root/-tmp-shepherd-namer-Ab3xZ9",
      `/legacy/base/claude-${process.getuid?.() ?? 1000}/-tmp-shepherd-namer-Ab3xZ9`,
    ]);
  });

  test("clears the short-form dirs of the helper's sessions, and no other session's (#4683)", async () => {
    const [disk, legacyBase, transcriptDir] = [mkTmp(), mkTmp(), mkTmp()];
    setEnv("SHEPHERD_TMP_SWEEP_DIR", disk);
    setEnv("TMPDIR", legacyBase);
    const otherSid = "cf6fda6e-9320-4925-8435-0e8091485089";
    writeFileSync(join(transcriptDir, `${SHORT_SID}.jsonl`), "");
    writeFileSync(join(transcriptDir, "notes.jsonl"), "");
    const roots = [disk, legacyClaudeTmpRoot()];
    for (const root of roots)
      for (const sid of [SHORT_SID, otherSid])
        mkdirSync(join(shortScratchDir(root, sid), "scratchpad"), { recursive: true });

    await removeHelperScratch("/tmp/shepherd-namer-Ab3xZ9", { transcriptDir });

    expect(roots.map((r) => existsSync(shortScratchDir(r, SHORT_SID)))).toEqual([false, false]);
    expect(roots.map((r) => existsSync(shortScratchDir(r, otherSid)))).toEqual([true, true]);
  });

  test("a missing transcript dir still clears the long-form dir", async () => {
    const disk = mkTmp();
    setEnv("SHEPHERD_TMP_SWEEP_DIR", disk);
    const long = join(disk, "-tmp-shepherd-namer-Ab3xZ9");
    mkdirSync(long);
    await removeHelperScratch("/tmp/shepherd-namer-Ab3xZ9", { transcriptDir: join(disk, "none") });
    expect(existsSync(long)).toBe(false);
  });

  test("swallows a throwing rm (resolves)", async () => {
    await expect(
      removeHelperScratch("/tmp/shepherd-namer-Ab3xZ9", {
        rm: async () => {
          throw new Error("EACCES");
        },
      }),
    ).resolves.toBeUndefined();
  });
});

describe("sweepOrphanedScratch (#2304)", () => {
  const WT_ROOT = "/home/u/Work/.shepherd-worktrees";
  const HELPER_ROOT = "/tmp";
  const HOUR = 3600_000;
  const NOW = 10_000_000_000;

  /** An ENOENT the reconcile's `.git` probe recognises as "not a worktree". */
  const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });

  /**
   * Build a fake fs over one scratch root and one helper tmp root: `names` are the scratch root's
   * top-level dirs, `helperNames` (dirs unless listed in `helperFiles`) the helper root's.
   */
  const makeOps = (
    names: string[],
    opts?: {
      liveChildren?: string[];
      rootThrows?: boolean;
      mtimeMs?: number;
      helperNames?: string[];
      helperFiles?: string[];
      helperRootThrows?: boolean;
      /** Entry names the `.git` probe finds (i.e. that are git worktrees). */
      gitDirs?: string[];
    },
  ) => {
    const removed: string[] = [];
    const ops = {
      readdir: (async (p: string, o?: { withFileTypes?: boolean }) => {
        if (p === WT_ROOT) {
          if (opts?.rootThrows) throw new Error("EACCES");
          return opts?.liveChildren ?? [];
        }
        if (p === "/scratch") {
          if (o?.withFileTypes) return names.map((n) => dirent(n, true));
          return names;
        }
        if (p === HELPER_ROOT) {
          if (opts?.helperRootThrows) throw new Error("EACCES");
          const helpers = opts?.helperNames ?? [];
          if (o?.withFileTypes)
            return helpers.map((n) => dirent(n, !(opts?.helperFiles ?? []).includes(n)));
          return helpers;
        }
        throw new Error("ENOENT");
      }) as never,
      stat: (async (p: string) => {
        if (String(p).endsWith("/.git")) {
          const owner = String(p).slice(0, -"/.git".length);
          if (!(opts?.gitDirs ?? []).some((n) => owner === `${HELPER_ROOT}/${n}`)) throw enoent();
        }
        return { mtimeMs: opts?.mtimeMs ?? NOW - 48 * HOUR };
      }) as never,
      rm: (async (p: string) => {
        removed.push(String(p));
      }) as never,
    };
    return { ops, removed };
  };

  const run = (
    names: string[],
    over?: Partial<Parameters<typeof sweepOrphanedScratch>[0]>,
    fsOpts?: Parameters<typeof makeOps>[1],
  ) => {
    const { ops, removed } = makeOps(names, fsOpts);
    return sweepOrphanedScratch({
      roots: ["/scratch"],
      worktreesRoots: [WT_ROOT],
      helperTmpRoots: [HELPER_ROOT],
      liveWorktreePaths: [],
      liveCwds: [],
      liveSessionIds: async () => [],
      now: NOW,
      staleMs: 24 * HOUR,
      fsOps: ops,
      log: () => {},
      ...over,
    }).then((r) => ({ r, removed }));
  };

  test("removes an orphaned worktree scratch dir", async () => {
    const { r, removed } = await run(["-home-u-Work--shepherd-worktrees-gone-slug"]);
    expect(r.worktrees).toBe(1);
    expect(removed).toEqual(["/scratch/-home-u-Work--shepherd-worktrees-gone-slug"]);
  });

  test("KEEPS a live worktree's scratch dir", async () => {
    const { r, removed } = await run(["-home-u-Work--shepherd-worktrees-alive"], undefined, {
      liveChildren: ["alive"],
    });
    expect(r.worktrees).toBe(0);
    expect(removed).toEqual([]);
  });

  test("KEEPS a live worktree known only via liveWorktreePaths", async () => {
    const { r } = await run(["-home-u-Work--shepherd-worktrees-alive"], {
      liveWorktreePaths: [`${WT_ROOT}/alive`],
    });
    expect(r.worktrees).toBe(0);
  });

  test("fail-closed: an unreadable worktrees root disqualifies ALL of its entries", async () => {
    const { r, removed } = await run(["-home-u-Work--shepherd-worktrees-gone-slug"], undefined, {
      rootThrows: true,
    });
    expect(r.worktrees).toBe(0);
    expect(removed).toEqual([]);
  });

  test("KEEPS unrecognised entries (operator scratch, tool caches, nested root)", async () => {
    const { r, removed } = await run([
      "-home-u",
      "-home-u-Work",
      "bundled-skills",
      "fallow-base-path",
      `claude-${process.getuid?.() ?? 1000}`,
    ]);
    expect(r.worktrees).toBe(0);
    expect(r.helpers).toBe(0);
    expect(removed).toEqual([]);
  });

  test("removes a stale orphaned helper scratch dir", async () => {
    const { r, removed } = await run(["-tmp-shepherd-namer-Ab3xZ9"]);
    expect(r.helpers).toBe(1);
    expect(removed).toEqual(["/scratch/-tmp-shepherd-namer-Ab3xZ9"]);
  });

  test("removes a RETIRED helper prefix no live code still produces", async () => {
    const { r } = await run(["-tmp-shepherd-rundown-QQ11zz", "-tmp-shepherd-skills-aB9x0Z"]);
    expect(r.helpers).toBe(2);
  });

  test("KEEPS a helper dir whose cwd is a live process cwd", async () => {
    const { r, removed } = await run(["-tmp-shepherd-namer-Ab3xZ9"], {
      liveCwds: ["/tmp/shepherd-namer-Ab3xZ9"],
    });
    expect(r.helpers).toBe(0);
    expect(removed).toEqual([]);
  });

  test("KEEPS a fresh (non-stale) helper dir", async () => {
    const { r, removed } = await run(["-tmp-shepherd-namer-Ab3xZ9"], undefined, {
      mtimeMs: NOW - 60_000,
    });
    expect(r.helpers).toBe(0);
    expect(removed).toEqual([]);
  });

  test("liveCwds === null SKIPS the helper half entirely", async () => {
    const { r, removed } = await run(["-tmp-shepherd-namer-Ab3xZ9"], { liveCwds: null });
    expect(r.helpers).toBe(0);
    expect(r.helpersSkipped).toBe(true);
    expect(removed).toEqual([]);
  });

  test("a worktree slug that merely LOOKS mktemp-shaped is not treated as a helper dir", async () => {
    // Lives under the worktrees root, not directly under a helper tmp root — and that root
    // reports it as live, so it must survive.
    const { r, removed } = await run(
      ["-home-u-Work--shepherd-worktrees-shepherd-fix-abc123"],
      {
        liveCwds: [],
      },
      { liveChildren: ["shepherd-fix-abc123"] },
    );
    expect(r.worktrees).toBe(0);
    expect(r.helpers).toBe(0);
    expect(removed).toEqual([]);
  });

  test("never rejects on an unexpected error", async () => {
    await expect(
      sweepOrphanedScratch({
        roots: ["/scratch"],
        worktreesRoots: [WT_ROOT],
        helperTmpRoots: [HELPER_ROOT],
        liveWorktreePaths: [],
        liveCwds: [],
        liveSessionIds: async () => [],
        fsOps: {
          readdir: (async () => {
            throw new Error("boom");
          }) as never,
          stat: (async () => {
            throw new Error("boom");
          }) as never,
          rm: (async () => {
            throw new Error("boom");
          }) as never,
        },
        log: () => {},
      }),
    ).resolves.toEqual({
      worktrees: 0,
      helpers: 0,
      helperCwds: 0,
      helpersSkipped: false,
      shorts: 0,
      shortsSkipped: false,
    });
  });

  // ── rule 3: the helper's own mktemp cwd, directly under a helper tmp root (#2310) ──

  test("removes a stale orphaned helper mktemp cwd under the helper tmp root", async () => {
    const { r, removed } = await run([], undefined, { helperNames: ["shepherd-namer-Ab3xZ9"] });
    expect(r.helperCwds).toBe(1);
    expect(removed).toEqual([`${HELPER_ROOT}/shepherd-namer-Ab3xZ9`]);
  });

  test("removes a dashed-middle sibling mkdtemp dir (the real-world majority)", async () => {
    const { r, removed } = await run([], undefined, {
      helperNames: ["shepherd-update-test-0hynsL", "shepherd-egress-probe-QQ11zz"],
    });
    expect(r.helperCwds).toBe(2);
    expect(removed.length).toBe(2);
  });

  test("KEEPS a helper cwd whose BASENAME is a live process cwd, under any resolved parent", async () => {
    // The live cwd is reported under a symlink-RESOLVED parent that differs from the tmp root we
    // scanned — matching on the full path would miss it and delete a live helper's cwd.
    const { r, removed } = await run(
      [],
      { liveCwds: ["/private/tmp/shepherd-namer-Ab3xZ9"] },
      { helperNames: ["shepherd-namer-Ab3xZ9"] },
    );
    expect(r.helperCwds).toBe(0);
    expect(removed).toEqual([]);
  });

  test("KEEPS a fresh (non-stale) helper cwd", async () => {
    const { r, removed } = await run([], undefined, {
      helperNames: ["shepherd-namer-Ab3xZ9"],
      mtimeMs: NOW - 60_000,
    });
    expect(r.helperCwds).toBe(0);
    expect(removed).toEqual([]);
  });

  test("KEEPS a shape-matching entry that is a git worktree", async () => {
    // A shepherd worktree slug legitimately has the mktemp shape (`…-helper-mktemp`), and an agent
    // can `git worktree add "$TMPDIR/…"` — removing one would destroy uncommitted work.
    const { r, removed } = await run([], undefined, {
      helperNames: ["shepherd-orphaned-transient-helper-mktemp"],
      gitDirs: ["shepherd-orphaned-transient-helper-mktemp"],
    });
    expect(r.helperCwds).toBe(0);
    expect(removed).toEqual([]);
  });

  test("KEEPS foreign tmp entries, non-shepherd names and non-directories", async () => {
    const { r, removed } = await run([], undefined, {
      helperNames: [
        `claude-${process.getuid?.() ?? 1000}`,
        "aufl-16XPu9",
        "attach-probe-Uss0CF",
        "shepherd-namer-Ab3xZ9",
      ],
      helperFiles: ["shepherd-namer-Ab3xZ9"], // a FILE of that name is not a cwd
    });
    expect(r.helperCwds).toBe(0);
    expect(removed).toEqual([]);
  });

  test("liveCwds === null SKIPS the helper-cwd rule too", async () => {
    const { r, removed } = await run(
      [],
      { liveCwds: null },
      {
        helperNames: ["shepherd-namer-Ab3xZ9"],
      },
    );
    expect(r.helperCwds).toBe(0);
    expect(r.helpersSkipped).toBe(true);
    expect(removed).toEqual([]);
  });

  test("an unreadable helper tmp root is skipped without aborting the pass", async () => {
    const { r, removed } = await run(["-tmp-shepherd-namer-Ab3xZ9"], undefined, {
      helperRootThrows: true,
    });
    expect(r.helperCwds).toBe(0);
    expect(r.helpers).toBe(1); // the claude-side half still ran
    expect(removed).toEqual(["/scratch/-tmp-shepherd-namer-Ab3xZ9"]);
  });
});

describe("helperTmpRootCandidates (#2304)", () => {
  test("covers the live tmpdir, the agent tmp dir and the platform /tmp default", () => {
    setEnv("TMPDIR", "/custom/tmp");
    setEnv("SHEPHERD_AGENT_TMPDIR", "/disk/agent");
    expect(helperTmpRootCandidates()).toEqual(["/custom/tmp", "/disk/agent", "/tmp"]);
  });

  test("dedupes when TMPDIR already is /tmp", () => {
    setEnv("TMPDIR", "/tmp");
    setEnv("SHEPHERD_AGENT_TMPDIR", "");
    expect(helperTmpRootCandidates()).toEqual(["/tmp"]);
  });

  test("a helper dir written under a NON-current TMPDIR is still reclaimable", async () => {
    // The dev-host regression: the server has run under different TMPDIRs, so scratch named from
    // `/tmp` must stay reclaimable even while TMPDIR points at the disk root (and vice versa).
    setEnv("TMPDIR", "/disk/agent");
    setEnv("SHEPHERD_AGENT_TMPDIR", "/disk/agent");
    const removed: string[] = [];
    const r = await sweepOrphanedScratch({
      roots: ["/scratch"],
      worktreesRoots: [],
      liveWorktreePaths: [],
      liveCwds: [],
      liveSessionIds: async () => [],
      now: 10_000_000_000,
      staleMs: 3600_000,
      fsOps: {
        readdir: (async (p: string, o?: { withFileTypes?: boolean }) => {
          if (p !== "/scratch") throw new Error("ENOENT");
          const names = ["-tmp-shepherd-recap-Ab3xZ9", "-disk-agent-shepherd-namer-Zz9Yy8"];
          return o?.withFileTypes ? names.map((n) => dirent(n, true)) : names;
        }) as never,
        stat: (async () => ({ mtimeMs: 0 })) as never,
        rm: (async (p: string) => {
          removed.push(String(p));
        }) as never,
      },
      log: () => {},
    });
    expect(r.helpers).toBe(2);
    expect(removed.sort()).toEqual([
      "/scratch/-disk-agent-shepherd-namer-Zz9Yy8",
      "/scratch/-tmp-shepherd-recap-Ab3xZ9",
    ]);
  });
});

describe("bare agent tmp root: orphan catch-all + node-gyp shims (#2582)", () => {
  const DAY = 24 * 3600_000;

  /** Point every default sweep root at throwaway dirs; returns the bare agent root. */
  function agentEnv(): string {
    const agentRoot = mkTmp();
    setEnv("SHEPHERD_AGENT_TMPDIR", agentRoot);
    setEnv("SHEPHERD_TMP_SWEEP_DIR", mkTmp());
    setEnv("TMPDIR", mkTmp());
    return agentRoot;
  }
  function ageTo(p: string, when: number) {
    const d = new Date(when);
    utimesSync(p, d, d);
  }
  /** A dir with one file, both aged to `when`. */
  function staleDir(parent: string, name: string, when: number): string {
    const p = join(parent, name);
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "f"), "x");
    ageTo(join(p, "f"), when);
    ageTo(p, when);
    return p;
  }
  const forced = (now: number) =>
    sweepClaudeTmp({ thresholdPct: 0, now, fsOps: fsp, log: () => {} });

  test("an unknown entry stale past the orphan window is removed; a younger one is kept", async () => {
    const root = agentEnv();
    const now = Date.now();
    const old = staleDir(root, "shep-plugins-abc123", now - 8 * DAY);
    const young = staleDir(root, "shep-plugins-def456", now - 6 * DAY);
    const oldFile = join(root, "x.txt");
    writeFileSync(oldFile, "x");
    ageTo(oldFile, now - 8 * DAY);
    await forced(now);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(young)).toBe(true);
  });

  test("a stale top-level dir with a FRESH descendant is kept", async () => {
    const root = agentEnv();
    const now = Date.now();
    const p = staleDir(root, "liBDJ7f5gCZxksKVsnp0S", now - 30 * DAY);
    mkdirSync(join(p, "ssr"));
    writeFileSync(join(p, "ssr", "live"), "x"); // fresh mtime
    ageTo(join(p, "ssr"), now - 30 * DAY);
    ageTo(p, now - 30 * DAY);
    await forced(now);
    expect(existsSync(p)).toBe(true);
  });

  test("protected names and git worktrees are never caught", async () => {
    const root = agentEnv();
    const now = Date.now();
    const old = now - 30 * DAY;
    const kept = [nested, "spawn", ".pnpm-store"].map((n) => staleDir(root, n, old));
    const wt = staleDir(root, "some-worktree", old);
    writeFileSync(join(wt, ".git"), "gitdir: /nowhere");
    ageTo(join(wt, ".git"), old);
    ageTo(wt, old);
    await forced(now);
    for (const p of [...kept, wt]) expect(existsSync(p)).toBe(true);
  });

  test("the catch-all never applies outside the bare agent root", async () => {
    agentEnv();
    const claudeRoot = process.env.SHEPHERD_TMP_SWEEP_DIR as string;
    const now = Date.now();
    const inClaude = staleDir(claudeRoot, "-home-x-worktree", now - 30 * DAY);
    const inNested = staleDir(join(claudeRoot, nested), "-home-y", now - 30 * DAY);
    const explicit = mkTmp();
    const inExplicit = staleDir(explicit, "unknown-thing", now - 30 * DAY);
    await forced(now);
    await sweepClaudeTmp({ root: explicit, thresholdPct: 0, now, fsOps: fsp, log: () => {} });
    for (const p of [inClaude, inNested, inExplicit]) expect(existsSync(p)).toBe(true);
  });

  test("the catch-all is off when the agent tmp dir IS a shared temp dir (TMPDIR / claude root)", async () => {
    const now = Date.now();
    const shared = mkTmp();
    setEnv("SHEPHERD_AGENT_TMPDIR", `${shared}/`); // trailing slash must not defeat the check
    setEnv("TMPDIR", shared);
    setEnv("SHEPHERD_TMP_SWEEP_DIR", mkTmp());
    const socketDir = staleDir(shared, "tmux-1000", now - 30 * DAY);
    await forced(now);
    expect(existsSync(socketDir)).toBe(true);

    const claudeRoot = mkTmp();
    setEnv("SHEPHERD_AGENT_TMPDIR", claudeRoot);
    setEnv("SHEPHERD_TMP_SWEEP_DIR", claudeRoot);
    setEnv("TMPDIR", mkTmp());
    const inClaude = staleDir(claudeRoot, "ssh-XXXX", now - 30 * DAY);
    await forced(now);
    expect(existsSync(inClaude)).toBe(true);
  });

  test("bun node-gyp shims are reclaimed past the 24h cache window", async () => {
    const root = agentEnv();
    const now = Date.now();
    const old = staleDir(root, ".102d0c49e7a67d96-1.node-gyp", now - 2 * DAY);
    const fresh = staleDir(root, ".103620cd1852ba6-1.node-gyp", now - 3600_000);
    await forced(now);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test("SHEPHERD_TMP_ORPHAN_DAYS moves the window; non-positive/garbage falls back to 7", async () => {
    const now = Date.now();
    let root = agentEnv();
    setEnv("SHEPHERD_TMP_ORPHAN_DAYS", "2");
    const p = staleDir(root, "a-thing", now - 3 * DAY);
    await forced(now);
    expect(existsSync(p)).toBe(false);

    for (const v of ["0", "-1", "abc"]) {
      root = agentEnv();
      setEnv("SHEPHERD_TMP_ORPHAN_DAYS", v);
      const q = staleDir(root, "b-thing", now - 3 * DAY);
      await forced(now);
      expect(existsSync(q)).toBe(true);
    }
  });

  test("warning → forced sweep → below the entry-count warning band", async () => {
    const root = agentEnv();
    const now = Date.now();
    const { warnEntries } = tmpEntryBands();
    for (let i = 0; i < warnEntries + 5; i++) staleDir(root, `leak-${i}`, now - 30 * DAY);
    const noCeiling = { statfs: async () => ({ files: 0, ffree: 0 }) } as never;
    const before = await readTmpPressureSignal({ roots: [root], ops: noCeiling });
    expect(before).toMatchObject({ kind: "entry-count" });
    expect((before as { entries: number }).entries).toBeGreaterThanOrEqual(warnEntries);
    await forced(now);
    const after = await readTmpPressureSignal({ roots: [root], ops: noCeiling });
    expect(after).toMatchObject({ kind: "entry-count", entries: 0 });
  });
});

describe("sweepOrphanedScratch: short-form dirs (#4683)", () => {
  const HOUR = 3600_000;
  const NOW = Date.now();
  const STALE = new Date(NOW - 48 * HOUR);

  /** Set every path under `dir`, itself included, to the stale mtime (symlinks can't be, and stay). */
  async function age(dir: string) {
    for (const rel of await fsp.readdir(dir, { recursive: true }))
      await fsp.lutimes(join(dir, String(rel)), STALE, STALE);
    utimesSync(dir, STALE, STALE);
  }
  /** `<root>/s/<name>/scratchpad` holding `files`, all of it stale. */
  async function mkShort(root: string, name: string, files: string[] = []): Promise<string> {
    const dir = join(root, "s", name);
    mkdirSync(join(dir, "scratchpad"), { recursive: true });
    for (const f of files) {
      mkdirSync(join(dir, "scratchpad", f, ".."), { recursive: true });
      writeFileSync(join(dir, "scratchpad", f), "x");
    }
    await age(dir);
    return dir;
  }
  const run = (root: string, over?: Partial<Parameters<typeof sweepOrphanedScratch>[0]>) =>
    sweepOrphanedScratch({
      roots: [root],
      worktreesRoots: [],
      helperTmpRoots: [],
      liveWorktreePaths: [],
      liveCwds: [],
      liveSessionIds: async () => [],
      now: NOW,
      staleMs: 24 * HOUR,
      log: () => {},
      ...over,
    });

  test("removes stale dirs: empty, with files, with a .git, with a dangling symlink", async () => {
    const root = mkTmp();
    const linked = await mkShort(root, "000000000004", ["a.txt"]);
    symlinkSync("/nonexistent/target", join(linked, "scratchpad", "dangling"));
    await age(linked);
    const all = [
      await mkShort(root, "000000000001"),
      await mkShort(root, "000000000002", ["sub/note.md"]),
      await mkShort(root, "000000000003", ["repo/.git/HEAD"]),
      linked,
    ];
    const r = await run(root);
    expect(r.shorts).toBe(4);
    expect(r.shortsSkipped).toBe(false);
    expect(all.map((d) => existsSync(d))).toEqual([false, false, false, false]);
  });

  test("removes a stale dir with more entries than the default walk budget", async () => {
    const removed: string[] = [];
    const big = Array.from({ length: 10_001 }, (_, i) => dirent(`f${i}`, false));
    const tree: Record<string, Dirent[]> = {
      "/r": [dirent("s", true)],
      "/r/s": [dirent("000000000001", true)],
      "/r/s/000000000001": [dirent("scratchpad", true)],
      "/r/s/000000000001/scratchpad": big,
    };
    const r = await run("/r", {
      fsOps: {
        readdir: (async (p: string) => tree[p] ?? []) as never,
        stat: (async () => ({ mtimeMs: STALE.getTime() })) as never,
        rm: (async (p: string) => {
          removed.push(p);
        }) as never,
      },
    });
    expect(r.shorts).toBe(1);
    expect(removed).toEqual(["/r/s/000000000001"]);
  });

  test("KEEPS a live session's dir, however stale", async () => {
    const root = mkTmp();
    const live = await mkShort(root, "535007066372"); // SHORT_SID's dir
    const dead = await mkShort(root, "000000000001");
    const r = await run(root, { liveSessionIds: async () => [SHORT_SID] });
    expect(r.shorts).toBe(1);
    expect([existsSync(live), existsSync(dead)]).toEqual([true, false]);
  });

  test("KEEPS a dir whose session goes live between the first check and the removal", async () => {
    const root = mkTmp();
    const dir = await mkShort(root, "535007066372");
    let calls = 0;
    const r = await run(root, { liveSessionIds: async () => (calls++ === 0 ? [] : [SHORT_SID]) });
    expect(calls).toBe(2);
    expect(r.shorts).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  test("KEEPS a dir a live process works in, also under a differently spelled root", async () => {
    const root = mkTmp();
    const at = await mkShort(root, "000000000001");
    const below = await mkShort(root, "000000000002");
    const r = await run(root, {
      liveCwds: ["/real/s/000000000001", "/real/s/000000000002/scratchpad/app"],
    });
    expect(r.shorts).toBe(0);
    expect([existsSync(at), existsSync(below)]).toEqual([true, true]);
  });

  test("KEEPS a dir with one fresh file deep inside", async () => {
    const root = mkTmp();
    const dir = await mkShort(root, "000000000001", ["a/b/c.txt"]);
    utimesSync(join(dir, "scratchpad/a/b/c.txt"), new Date(NOW), new Date(NOW));
    expect((await run(root)).shorts).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  test("KEEPS names that are not 12 digits, and everything behind a symlinked `s`", async () => {
    const root = mkTmp();
    const kept = [
      await mkShort(root, "12345"),
      await mkShort(root, "0000000000012"),
      await mkShort(root, "notes"),
    ];
    const linkedRoot = mkTmp();
    const target = mkTmp();
    const victim = await mkShort(target, "000000000001");
    symlinkSync(join(target, "s"), join(linkedRoot, "s"));
    expect((await run(root, { roots: [root, linkedRoot] })).shorts).toBe(0);
    expect([...kept, victim].map((d) => existsSync(d))).toEqual([true, true, true, true]);
  });

  test("fail-closed: unknown live cwds or session ids remove nothing", async () => {
    const root = mkTmp();
    const dir = await mkShort(root, "000000000001");
    for (const over of [{ liveCwds: null }, { liveSessionIds: async () => null }]) {
      const r = await run(root, over);
      expect(r.shorts).toBe(0);
      expect(r.shortsSkipped).toBe(true);
    }
    expect(existsSync(dir)).toBe(true);
  });

  test("fail-closed: ids that become unknown mid-pass stop the rule", async () => {
    const root = mkTmp();
    const dir = await mkShort(root, "000000000001");
    let calls = 0;
    const r = await run(root, { liveSessionIds: async () => (calls++ === 0 ? [] : null) });
    expect(r).toMatchObject({ shorts: 0, shortsSkipped: true });
    expect(existsSync(dir)).toBe(true);
  });

  test("a failed removal is logged and not counted", async () => {
    const root = mkTmp();
    await mkShort(root, "000000000001");
    const logs: string[] = [];
    const r = await run(root, {
      log: (m) => logs.push(m),
      fsOps: {
        ...fsp,
        rm: (async () => {
          throw new Error("EACCES");
        }) as never,
      },
    });
    expect(r.shorts).toBe(0);
    expect(logs.join()).toContain("000000000001: Error: EACCES");
  });
});

describe("readLiveClaudeSessionIds (#4683)", () => {
  /** A config dir whose registry holds `entries` (file name → content). */
  function mkConfigDir(entries: Record<string, string>): string {
    const dir = mkTmp();
    mkdirSync(join(dir, "sessions"));
    for (const [name, text] of Object.entries(entries))
      writeFileSync(join(dir, "sessions", name), text);
    return dir;
  }
  const entry = (sessionId: unknown) => JSON.stringify({ pid: 1, sessionId });

  test("merges the ids of several config dirs, reading only the .json entries", async () => {
    const a = mkConfigDir({ "1.json": entry("a1"), "2.json": entry("a2"), "1.abc.key": "secret" });
    const b = mkConfigDir({ "3.json": entry("b1") });
    expect((await readLiveClaudeSessionIds([a, b]))?.sort()).toEqual(["a1", "a2", "b1"]);
  });

  test("an entry that vanished since the listing is skipped", async () => {
    const dir = mkConfigDir({ "1.json": entry("a1") });
    symlinkSync("/nonexistent/entry", join(dir, "sessions", "2.json"));
    expect(await readLiveClaudeSessionIds([dir])).toEqual(["a1"]);
  });

  test("unknown (null, logged) on a missing registry or an unusable entry", async () => {
    const good = mkConfigDir({ "1.json": entry("a1") });
    const bad = [
      mkTmp(),
      mkConfigDir({ "1.json": '{"pid":1,"sess' }),
      mkConfigDir({ "1.json": "null" }),
      mkConfigDir({ "1.json": entry(7) }),
    ];
    for (const dir of bad) {
      const logs: string[] = [];
      expect(await readLiveClaudeSessionIds([good, dir], (m) => logs.push(m))).toBeNull();
      expect(logs).toHaveLength(1);
    }
  });
});
