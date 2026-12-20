import { describe, expect, it } from "vitest";
import type { HeavySlotSnapshot, HeavySlotStartWaiter, RemoteInstance } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import {
  brakeLine,
  chipModel,
  commandLabel,
  formatBytes,
  formatRuntime,
  holderState,
  orderedWaiters,
  pipKinds,
  psiGauge,
  ramGauge,
  slotCells,
  slotStatus,
  statusShort,
  zones,
  popoverLeft,
  recentResults,
  slotActive,
  needsResultRefresh,
  resultView,
  shortRevision,
  slotEnabled,
  slotLanes,
  hasMachineLanes,
  activeLanes,
  laneTotals,
  slotWaitingIds,
} from "./heavy-slot";

const GIB = 1024 ** 3;
function snap(over: Partial<HeavySlotSnapshot> = {}): HeavySlotSnapshot {
  return {
    enabled: true,
    capacity: 1,
    holders: [],
    waiters: [],
    brake: { active: false, reason: null },
    pressure: {
      ramAvailableBytes: 2 * GIB,
      ramTotalBytes: 30 * GIB,
      swapUsedBytes: null,
      swapTotalBytes: null,
      memFullAvg10: 10,
      memBrakeThreshold: 20,
      cpuSomeAvg10: null,
    },
    memoryBySource: { agentsBytes: null, foreignBytes: null, foreignTop: [] },
    lastResults: [],
    ...over,
  };
}

describe("heavy-slot logic", () => {
  it("is off without the master switch, whatever else is set", () => {
    expect(slotEnabled(null)).toBe(false);
    expect(slotEnabled(snap({ enabled: false }))).toBe(false);
    expect(
      slotActive(
        snap({
          enabled: false,
          holders: [{ sessionId: "a", command: "x", startedAt: 0, rssBytes: null }],
        }),
      ),
    ).toBe(false);
  });

  it("is idle with no holder, waiter or brake", () => {
    expect(slotActive(snap())).toBe(false);
    expect(slotActive(snap({ brake: { active: true, reason: "memory" } }))).toBe(true);
    expect(slotActive(snap({ waiters: [{ sessionId: "a", position: 1, reason: "slot" }] }))).toBe(
      true,
    );
  });

  const start: HeavySlotStartWaiter = {
    kind: "task",
    repoPath: "/r",
    issueNumber: null,
    label: "x",
    since: 0,
    position: 1,
  };

  it("stays active while new sessions wait to start", () => {
    expect(slotActive(snap({ startQueue: [] }))).toBe(false);
    expect(slotActive(snap({ startQueue: [start] }))).toBe(true);
  });

  it("names the brake with how many starts wait, and the waiting starts once it let go", () => {
    const on = { active: true, reason: "memory" } as const;
    expect(brakeLine(snap())).toBeNull();
    expect(brakeLine(snap({ brake: on }))).toBe(m.heavyslot_strip_brake());
    expect(brakeLine(snap({ brake: on, startQueue: [start, start] }))).toBe(
      m.heavyslot_strip_brake_waiting({ n: 2 }),
    );
    expect(brakeLine(snap({ startQueue: [start] }))).toBe(
      m.heavyslot_strip_starts_pacing({ n: 1 }),
    );
  });

  it("derives the chip numbers", () => {
    const c = chipModel(
      snap({
        holders: [{ sessionId: "a", command: "vitest", startedAt: 0, rssBytes: null }],
        waiters: [
          { sessionId: "b", position: 1, reason: "slot" },
          { sessionId: "c", position: 2, reason: "slot" },
        ],
      }),
    );
    expect(c).toEqual({ held: 1, capacity: 1, waiting: 2, free: 0, ramPct: 93, braking: false });
  });

  it("tolerates missing pressure values", () => {
    const s = snap();
    s.pressure.ramTotalBytes = null;
    s.pressure.memFullAvg10 = null;
    expect(chipModel(s).ramPct).toBeNull();
    expect(ramGauge(s)).toBeNull();
    expect(psiGauge(s)).toBeNull();
  });

  it("cuts a bar at the brake line into used, used past it, still free and brake zone", () => {
    expect(zones(0.25, 0.75)).toEqual({ used: 0.25, over: 0, free: 0.5, reserve: 0.25 });
    const past = zones(0.9, 0.75);
    expect(past).toMatchObject({ used: 0.75, free: 0 });
    expect(past.over).toBeCloseTo(0.15);
    expect(past.reserve).toBeCloseTo(0.1);
  });

  const ram = (availableGiB: number, minGiB?: number) =>
    snap({
      pressure: {
        ...snap().pressure,
        ramAvailableBytes: availableGiB * GIB,
        ramMinAvailableBytes: minGiB == null ? undefined : minGiB * GIB,
      },
    });

  it("shows RAM still free before the brake, and the brake zone past it", () => {
    const r = ramGauge(ram(10, 4))!;
    expect(r).toMatchObject({ freeBytes: 10 * GIB, usableBytes: 6 * GIB, short: false });
    expect(r.zones.used).toBeCloseTo(20 / 30);
    expect(r.zones.free).toBeCloseTo(6 / 30);
    expect(r.zones.reserve).toBeCloseTo(4 / 30);
    expect(r.zones.over).toBe(0);
  });

  it("reads RAM under the limit as reaching into the brake zone", () => {
    const r = ramGauge(ram(3, 4))!;
    expect(r).toMatchObject({ usableBytes: 0, short: true });
    expect(r.zones.over).toBeCloseTo(1 / 30);
    expect(r.zones.reserve).toBeCloseTo(3 / 30);
    expect(r.zones.free).toBe(0);
  });

  it("draws no brake zone for RAM when an older server doesn't name the limit", () => {
    const r = ramGauge(ram(2))!;
    expect(r).toMatchObject({ minBytes: null, usableBytes: null, short: false });
    expect(r.zones).toMatchObject({ over: 0, reserve: 0 });
    expect(r.zones.free).toBeCloseTo(2 / 30);
  });

  it("runs the pressure scale half again past its limit", () => {
    const g = psiGauge(snap())!;
    expect(g).toMatchObject({ value: 10, limit: 20, over: false });
    expect(g.zones.used).toBeCloseTo(1 / 3);
    expect(g.zones.free).toBeCloseTo(1 / 3);
    expect(g.zones.reserve).toBeCloseTo(1 / 3);
    const hot = snap({ pressure: { ...snap().pressure, memFullAvg10: 25 } });
    expect(psiGauge(hot)?.over).toBe(true);
  });

  const holder = { sessionId: "a", command: "vitest", startedAt: 0, rssBytes: null };
  const brakeOn = { active: true, reason: "memory" } as const;

  it("lists held slots first, then the free ones, blocked while the brake holds", () => {
    const cells = slotCells(snap({ capacity: 3, holders: [holder] }));
    expect(cells.map((c) => c.kind)).toEqual(["held", "free", "free"]);
    expect(cells.slice(1)).toEqual([
      { kind: "free", n: 2 },
      { kind: "free", n: 3 },
    ]);
    const braked = snap({ capacity: 3, holders: [holder], brake: brakeOn });
    expect(pipKinds(braked)).toEqual(["held", "blocked", "blocked"]);
    expect(pipKinds(snap({ capacity: 9 }))).toBeNull();
  });

  it("says whether a check can start, and why and how long the brake holds", () => {
    expect(slotStatus(snap({ capacity: 2 }), 0)).toEqual({ kind: "free", free: 2 });
    const waiting = [{ sessionId: "b", position: 1, reason: "slot" as const }];
    expect(slotStatus(snap({ holders: [holder], waiters: waiting }), 0)).toEqual({
      kind: "full",
      waiting: 1,
    });
    const brake = (b: Partial<HeavySlotSnapshot["brake"]>) =>
      slotStatus(snap({ brake: { ...brakeOn, ...b } }), 1_000);
    expect(brake({ cause: "memory_available" })).toMatchObject({ cause: "ram", leftMs: null });
    expect(brake({ cause: "memory_pressure" })).toMatchObject({ cause: "pressure" });
    expect(brake({})).toMatchObject({ kind: "brake", cause: null });
    expect(brake({ cause: "memory_available", releaseAt: 18_500, releaseHoldMs: 30_000 })).toEqual({
      kind: "brake",
      cause: "hold",
      leftMs: 17_500,
      holdMs: 30_000,
    });
    expect(brake({ releaseAt: 500 })).toMatchObject({ leftMs: 0 });
  });

  it("puts the status in a few words for the chip", () => {
    expect(statusShort({ kind: "free", free: 2 })).toBe("2 free");
    expect(statusShort({ kind: "full", waiting: 0 })).toBe("full");
    expect(statusShort({ kind: "brake", cause: "ram", leftMs: null, holdMs: null })).toBe(
      "blocked",
    );
    expect(statusShort({ kind: "brake", cause: "hold", leftMs: 17_500, holdMs: 30_000 })).toBe(
      "blocked · 18 s",
    );
  });

  it("formats runtime and bytes", () => {
    expect(formatRuntime(0, 134_000)).toBe("2:14");
    expect(formatRuntime(0, 3_725_000)).toBe("1:02:05");
    expect(formatRuntime(10_000, 0)).toBe("0:00");
    expect(formatBytes(null)).toBe("–");
    expect(formatBytes(2.5 * GIB)).toBe("2.5 GiB");
    expect(formatBytes(512 * 1024 ** 2)).toBe("512 MiB");
  });

  it("orders waiters by position", () => {
    const s = snap({
      waiters: [
        { sessionId: "b", position: 2, reason: "slot" },
        { sessionId: "a", position: 1, reason: "slot" },
      ],
    });
    expect(orderedWaiters(s).map((w) => w.sessionId)).toEqual(["a", "b"]);
  });
});

describe("resultView", () => {
  const base = {
    sessionId: "a",
    command: "vitest run",
    startedAt: 0,
    endedAt: 1,
    exitCode: 0,
    result: "passed" as const,
    head: "abcdef0123",
    treeHash: "t",
    stale: false,
  };
  it("shows a current pass as passed and a pass on a moved-on source as stale, never green", () => {
    expect(resultView(base)).toBe("passed");
    expect(resultView({ ...base, stale: true })).toBe("stale");
  });
  it("keeps failures red even when stale", () => {
    expect(resultView({ ...base, result: "failed", exitCode: 1, stale: true })).toBe("failed");
  });
  it("shortens the commit", () => {
    expect(shortRevision(base)).toBe("abcdef0");
    expect(shortRevision({ ...base, head: null })).toBe("–");
  });
});

describe("needsResultRefresh", () => {
  const r = (stale: boolean) => ({
    sessionId: "a",
    command: "x",
    startedAt: 0,
    endedAt: 1,
    exitCode: 0,
    result: "passed" as const,
    head: "h",
    treeHash: "t",
    stale,
  });
  it("polls only while a still-current result is shown", () => {
    expect(needsResultRefresh(snap({ lastResults: [r(false)] }))).toBe(true);
    expect(needsResultRefresh(snap({ lastResults: [r(true)] }))).toBe(false);
    expect(needsResultRefresh(snap())).toBe(false);
    expect(needsResultRefresh(snap({ enabled: false, lastResults: [r(false)] }))).toBe(false);
    expect(needsResultRefresh(null)).toBe(false);
  });
});

describe("recentResults", () => {
  const r = (sessionId: string, endedAt: number | null) => ({
    sessionId,
    command: "x",
    startedAt: 0,
    endedAt,
    exitCode: 0,
    result: "passed" as const,
    head: "h",
    treeHash: "t",
    stale: false,
  });
  const ids = (rows: { sessionId: string }[]) => rows.map((x) => x.sessionId);
  const s = snap({
    lastResults: [r("a", 1), r("n", null), r("b", 7), r("c", 3), r("d", 5), r("e", 6), r("f", 2)],
  });
  it("lists newest first, unknown end last, cut to five", () => {
    expect(recentResults(s, false)).toEqual({
      rows: expect.any(Array),
      hidden: 2,
    });
    expect(ids(recentResults(s, false).rows)).toEqual(["b", "e", "d", "c", "f"]);
  });
  it("lists everything when asked", () => {
    const all = recentResults(s, true);
    expect(ids(all.rows)).toEqual(["b", "e", "d", "c", "f", "a", "n"]);
    expect(all.hidden).toBe(0);
  });
  it("hides nothing at or under the cap", () => {
    expect(recentResults(snap({ lastResults: [r("a", 1)] }), false).hidden).toBe(0);
  });
});

describe("commandLabel", () => {
  it("drops leading cd hops", () => {
    expect(commandLabel("cd /a; bun test x")).toBe("bun test x");
    expect(commandLabel("cd /a && cd 'b c' && bun run check")).toBe("bun run check");
  });
  it("keeps only the first line and collapses whitespace", () => {
    expect(commandLabel("\n  vitest   run\t a.ts\nmore")).toBe("vitest run a.ts");
  });
  it("leaves a plain command alone", () => {
    expect(commandLabel("bun test ./test/x.test.ts")).toBe("bun test ./test/x.test.ts");
  });
  it("falls back to the command when nothing follows the cd", () => {
    expect(commandLabel("cd /a")).toBe("cd /a");
    expect(commandLabel("cd /a;")).toBe("cd /a;");
  });
  it("shortens a heredoc probe to its first command", () => {
    const cmd =
      "cd /home/p/wt; cat > /home/p/scratch/probe.test.ts <<'EOF'\nimport { it } from 'vitest';\nEOF";
    expect(commandLabel(cmd)).toBe("cat > /home/p/scratch/probe.test.ts <<'EOF'");
  });
});

describe("popoverLeft", () => {
  it("aligns under the chip when the popover fits", () => {
    expect(popoverLeft(300, 380, 100, 1200)).toBe(200);
  });
  it("clamps to the box's right edge", () => {
    expect(popoverLeft(1100, 380, 100, 1200)).toBe(820);
  });
  it("pins to the left when the box is narrower than the popover", () => {
    expect(popoverLeft(150, 380, 100, 300)).toBe(0);
  });
});

function machine(
  id: string,
  createdAt: number,
  heavySlot: RemoteInstance["heavySlot"],
): RemoteInstance {
  return {
    instanceId: id,
    name: `machine-${id}`,
    label: null,
    reportedName: `machine-${id}`,
    url: `https://${id}.example.ts.net`,
    tokenHint: null,
    createdAt,
    status: "connected",
    reason: null,
    checkedAt: 0,
    lastSeenAt: 0,
    info: null,
    projects: null,
    capabilities: null,
    heavySlot,
    released: true,
  };
}
const busy = (n: number) =>
  snap({
    holders: [{ sessionId: "h", command: "bun test", startedAt: 0, rssBytes: null }],
    waiters: Array.from({ length: n }, (_, i) => ({
      sessionId: `w${i}`,
      position: i + 1,
      reason: "slot" as const,
    })),
  });

describe("slotLanes", () => {
  it("is this Shepherd's slot alone while no machine reports one", () => {
    const lanes = slotLanes(busy(1), [machine("a", 1, null)]);
    expect(lanes.map((l) => l.instanceId)).toEqual([null]);
    expect(hasMachineLanes(lanes)).toBe(false);
  });

  it("puts the machines first in their connection order, then this Shepherd", () => {
    const later = machine("b", 2, { snapshot: busy(0), readAt: 5, stale: false });
    const first = machine("a", 1, { snapshot: busy(0), readAt: 5, stale: false });
    const lanes = slotLanes(busy(0), [later, first]);
    expect(lanes.map((l) => l.name)).toEqual(["machine-a", "machine-b", null]);
    expect(lanes[0].color).toBe("var(--color-data-1)");
    expect(lanes[2].color).toBeNull();
    expect(hasMachineLanes(lanes)).toBe(true);
  });

  it("skips switched-off slots, here and on a machine", () => {
    const off = machine("a", 1, { snapshot: snap({ enabled: false }), readAt: 5, stale: false });
    const on = machine("b", 2, { snapshot: busy(2), readAt: 5, stale: false });
    const lanes = slotLanes(snap({ enabled: false }), [off, on]);
    expect(lanes.map((l) => l.instanceId)).toEqual(["b"]);
  });

  it("keeps an unreachable machine's last known state, marked stale with its read time", () => {
    const gone = machine("a", 1, { snapshot: busy(3), readAt: 42, stale: true });
    const [lane] = slotLanes(null, [gone]);
    expect(lane).toMatchObject({ stale: true, readAt: 42 });
    expect(activeLanes([lane])).toHaveLength(1);
  });
});

describe("laneTotals", () => {
  it("sums the reachable lanes and brakes when any of them brakes", () => {
    const braking = snap({ brake: { active: true, reason: "memory" }, capacity: 2 });
    const lanes = slotLanes(busy(2), [
      machine("a", 1, { snapshot: busy(8), readAt: 5, stale: false }),
      machine("b", 2, { snapshot: braking, readAt: 5, stale: false }),
      machine("c", 3, { snapshot: busy(4), readAt: 5, stale: true }),
    ]);
    expect(laneTotals(lanes)).toEqual({
      held: 2,
      capacity: 4,
      waiting: 10,
      free: 2,
      ramPct: null,
      braking: true,
    });
  });
});

describe("holderState", () => {
  const holder = { sessionId: "h", command: "x", startedAt: 0, rssBytes: null };
  it("keeps the reported state and reads an older server's holder as running", () => {
    expect(holderState({ ...holder, state: "lingering" })).toBe("lingering");
    expect(holderState({ ...holder, state: "offered" })).toBe("offered");
    expect(holderState(holder)).toBe("running");
  });
});

describe("slotWaitingIds", () => {
  const holder = (sessionId: string, state?: "offered" | "running" | "lingering") => ({
    sessionId,
    command: "bun test",
    startedAt: 0,
    rssBytes: null,
    ...(state ? { state } : {}),
  });
  it("collects queued and offered sessions, not running or lingering holders", () => {
    const s = snap({
      capacity: 4,
      holders: [
        holder("off", "offered"),
        holder("run", "running"),
        holder("lin", "lingering"),
        holder("old"),
      ],
      waiters: [{ sessionId: "q", position: 1, reason: "pressure" }],
    });
    expect([...slotWaitingIds(s, [])].sort()).toEqual(["off", "q"]);
  });
  it("is empty while the slot is off or unknown", () => {
    expect(slotWaitingIds(snap({ enabled: false, waiters: busy(1).waiters }), []).size).toBe(0);
    expect(slotWaitingIds(null, []).size).toBe(0);
  });
  it("adds each live machine's waiters and skips a stale machine's", () => {
    const live = machine("a", 1, { snapshot: busy(1), readAt: 5, stale: false });
    const stale = machine("b", 2, { snapshot: busy(2), readAt: 5, stale: true });
    expect([...slotWaitingIds(null, [live, stale])]).toEqual(["w0"]);
  });
});
