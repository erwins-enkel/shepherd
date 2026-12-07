import { describe, it, expect } from "vitest";
import { fuseState, FUSE_MS, QUIET_BELOW, RECENT_MS, SWEEP_BASE_MS } from "./fuse";
import type { SessionActivity } from "./types";

const NOW = 10_000_000;

function act(p: Partial<SessionActivity> = {}): SessionActivity {
  return { lastActivityTs: NOW, summary: null, recentTs: [], recentErrTs: [], ...p };
}

describe("fuseState", () => {
  it("is starting (empty track, level 0) with no activity yet", () => {
    const starting = { tone: "starting", level: 0, intensity: 0, recent: 0, sweepMs: 3_200 };
    expect(fuseState(undefined, NOW)).toEqual(starting);
    expect(fuseState(act({ lastActivityTs: 0 }), NOW)).toEqual(starting);
  });

  it("is full right after activity and drains linearly", () => {
    expect(fuseState(act(), NOW).level).toBe(1);
    expect(fuseState(act({ lastActivityTs: NOW - FUSE_MS / 2 }), NOW).level).toBeCloseTo(0.5);
  });

  it("clamps: a future timestamp reads full, an ancient one empty", () => {
    expect(fuseState(act({ lastActivityTs: NOW + 60_000 }), NOW).level).toBe(1);
    expect(fuseState(act({ lastActivityTs: NOW - FUSE_MS * 3 }), NOW).level).toBe(0);
  });

  it("is empty exactly at the 8-min stall threshold", () => {
    expect(FUSE_MS).toBe(8 * 60_000);
    const s = fuseState(act({ lastActivityTs: NOW - FUSE_MS }), NOW);
    expect(s.tone).toBe("empty");
    expect(s.level).toBe(0);
    expect(fuseState(act({ lastActivityTs: NOW - FUSE_MS + 1_000 }), NOW).tone).not.toBe("empty");
  });

  it("turns quiet below a quarter (≈6 min)", () => {
    const justUnder = NOW - Math.ceil(FUSE_MS * (1 - QUIET_BELOW)) - 1;
    const atQuarter = NOW - FUSE_MS * (1 - QUIET_BELOW);
    expect(fuseState(act({ lastActivityTs: justUnder }), NOW).tone).toBe("quiet");
    expect(fuseState(act({ lastActivityTs: atQuarter }), NOW).tone).toBe("active");
  });

  it("intensity grows with tool-uses in the last minute, capped at 1", () => {
    const t = NOW - 1_000;
    expect(fuseState(act(), NOW).intensity).toBeCloseTo(0.55);
    expect(fuseState(act({ recentTs: [t] }), NOW).intensity).toBeCloseTo(0.7);
    expect(fuseState(act({ recentTs: [t, t] }), NOW).intensity).toBeCloseTo(0.85);
    expect(fuseState(act({ recentTs: [t, t, t] }), NOW).intensity).toBe(1);
    expect(fuseState(act({ recentTs: [t, t, t, t, t] }), NOW).intensity).toBe(1);
  });

  it("intensity ignores tool-uses a minute old or older, zero and future ones", () => {
    const old = NOW - RECENT_MS;
    expect(fuseState(act({ recentTs: [old, 0, NOW + 5_000] }), NOW).intensity).toBeCloseTo(0.55);
  });

  it("is error when the newest tool-use failed under a minute ago", () => {
    const t = NOW - 10_000;
    expect(fuseState(act({ recentTs: [NOW - 30_000, t], recentErrTs: [t] }), NOW).tone).toBe(
      "error",
    );
  });

  it("is not error once that failure is a minute old", () => {
    const t = NOW - RECENT_MS;
    expect(fuseState(act({ recentTs: [t], recentErrTs: [t] }), NOW).tone).toBe("active");
  });

  it("is not error when an older tool-use failed but the newest one succeeded", () => {
    const failed = NOW - 20_000;
    expect(
      fuseState(act({ recentTs: [failed, NOW - 5_000], recentErrTs: [failed] }), NOW).tone,
    ).toBe("active");
  });

  it("sweeps faster with more tool-uses in the last minute", () => {
    const t = NOW - 1_000;
    const sweep = (n: number) => fuseState(act({ recentTs: Array(n).fill(t) }), NOW).sweepMs;
    expect(sweep(0)).toBe(SWEEP_BASE_MS);
    expect(fuseState(act({ recentTs: [t, t] }), NOW).recent).toBe(2);
    expect(sweep(1)).toBeLessThan(sweep(0));
    expect(sweep(2)).toBeLessThan(sweep(1));
    expect(sweep(4)).toBeLessThan(sweep(2));
  });

  it("drifts slowly once quiet and stops (no light) once empty", () => {
    const quiet = fuseState(act({ lastActivityTs: NOW - FUSE_MS * 0.9 }), NOW);
    expect(quiet.tone).toBe("quiet");
    expect(quiet.sweepMs).toBeGreaterThan(SWEEP_BASE_MS);
    expect(fuseState(act({ lastActivityTs: NOW - FUSE_MS }), NOW).sweepMs).toBe(0);
  });
});
