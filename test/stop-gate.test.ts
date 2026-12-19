import { describe, expect, test } from "bun:test";
import {
  capTail,
  resolveCheckCommand,
  STOP_GATE_TAIL_MAX,
  StopGateService,
  stopGateEligible,
} from "../src/stop-gate";
import type { HeavySlotRevision } from "../src/heavy-slot-revision";

type S = Parameters<typeof stopGateEligible>[0];

function session(over: Partial<S> = {}): S {
  return {
    id: "s1",
    status: "idle",
    repoPath: "/repo",
    worktreePath: "/wt",
    desig: "TASK-1",
    plain: false,
    operatorAssistant: false,
    mergeTrainPrs: null,
    planPhase: "executing",
    autopilotPaused: false,
    autopilotEnabled: true,
    ...over,
  } as S;
}

function harness(opts: { checkCommand?: string | null; checkScript?: boolean } = {}) {
  const s = session();
  const cfg = {
    autopilotEnabled: false,
    checkCommand: "checkCommand" in opts ? opts.checkCommand : "bun run check",
  };
  let rev: HeavySlotRevision = { head: "h1", treeHash: "t1" };
  const logs: string[] = [];
  let captures = 0;
  const svc = new StopGateService({
    store: { get: (id) => (id === s.id ? s : null), getRepoConfig: () => cfg },
    capture: async () => {
      captures++;
      return rev;
    },
    exists: async () => opts.checkScript ?? false,
    log: (l) => logs.push(l),
  });
  return {
    s,
    cfg,
    svc,
    logs,
    captures: () => captures,
    change: (treeHash: string) => (rev = { head: "h1", treeHash }),
  };
}

const fail = { passed: false, outcome: "exit 1", tail: "boom\n" };
const pass = { passed: true, outcome: "exit 0", tail: "" };

describe("stop gate eligibility", () => {
  test("attended, planning, paused, plain, assistant and merge-train sessions are not gated", () => {
    expect(stopGateEligible(session(), false)).toBe(true);
    expect(stopGateEligible(session({ autopilotEnabled: null }), true)).toBe(true);
    expect(stopGateEligible(session({ autopilotEnabled: null }), false)).toBe(false);
    expect(stopGateEligible(session({ autopilotEnabled: false }), true)).toBe(false);
    expect(stopGateEligible(session({ planPhase: "planning" }), false)).toBe(false);
    expect(stopGateEligible(session({ autopilotPaused: true }), false)).toBe(false);
    expect(stopGateEligible(session({ plain: true }), false)).toBe(false);
    expect(stopGateEligible(session({ operatorAssistant: true }), false)).toBe(false);
    expect(stopGateEligible(session({ mergeTrainPrs: [1] }), false)).toBe(false);
    expect(stopGateEligible(session({ status: "archived" }), false)).toBe(false);
  });

  test("check source: checkCommand, else scripts/check.sh, else none", async () => {
    expect(await resolveCheckCommand("make check", "/wt", async () => false)).toBe("make check");
    expect(await resolveCheckCommand(null, "/wt", async (p) => p === "/wt/scripts/check.sh")).toBe(
      "bash scripts/check.sh",
    );
    expect(await resolveCheckCommand(null, "/wt", async () => false)).toBeNull();
  });

  test("capTail keeps the end, at most the cap", () => {
    const long = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n");
    const out = capTail(long);
    expect(out.length).toBeLessThanOrEqual(STOP_GATE_TAIL_MAX);
    expect(out.endsWith("line 1999")).toBe(true);
    expect(capTail("short")).toBe("short");
  });
});

describe("StopGateService", () => {
  test("an attended session never runs the check, incl. one switched off autopilot mid-run", async () => {
    const h = harness();
    h.s.autopilotEnabled = false;
    expect(await h.svc.begin("s1")).toEqual({ run: false, reason: "ineligible" });
    h.s.autopilotEnabled = true;
    expect(await h.svc.begin("s1")).toEqual({ run: true, command: "bun run check" });
    h.s.autopilotEnabled = false; // toggled to attended while the check ran
    expect(h.svc.report("s1", fail)).toEqual({ block: false });
    expect(await h.svc.begin("s1")).toEqual({ run: false, reason: "ineligible" });
    expect(h.captures()).toBe(1);
  });

  test("no check source → no run; unknown session → null", async () => {
    const h = harness({ checkCommand: null });
    expect(await h.svc.begin("s1")).toEqual({ run: false, reason: "no-source" });
    expect(await h.svc.begin("nope")).toBeNull();
    const withScript = harness({ checkCommand: null, checkScript: true });
    expect(await withScript.svc.begin("s1")).toEqual({
      run: true,
      command: "bash scripts/check.sh",
    });
  });

  test("a failing check blocks with the capped tail; an unchanged Stop after a pass skips", async () => {
    const h = harness();
    await h.svc.begin("s1");
    const out = h.svc.report("s1", { ...fail, tail: "x".repeat(10_000) + "\nlast line" });
    expect(out?.block).toBe(true);
    expect(out?.message).toContain("Shepherd stop gate: `bun run check` failed (exit 1)");
    expect(out?.message).toContain("last line");
    expect(out!.message!.length).toBeLessThan(STOP_GATE_TAIL_MAX + 200);
    h.change("t2");
    expect(await h.svc.begin("s1")).toMatchObject({ run: true });
    expect(h.svc.report("s1", pass)).toEqual({ block: false });
    expect(await h.svc.begin("s1")).toEqual({ run: false, reason: "unchanged" });
  });

  test("an unchanged Stop after a failure re-blocks from the cache and counts as a try", async () => {
    const h = harness();
    await h.svc.begin("s1");
    h.svc.report("s1", fail);
    const cached = await h.svc.begin("s1");
    expect(cached).toMatchObject({ run: false, reason: "cached-failure", block: true });
    expect((cached as { message: string }).message).toStartWith(
      "No changes since the last failed run.",
    );
    expect((cached as { message: string }).message).toContain("boom");
    // the third consecutive failed try gives up
    expect(await h.svc.begin("s1")).toEqual({ run: false, reason: "cached-failure", block: false });
    expect(h.logs.some((l) => l.includes("TASK-1 gave up after 3"))).toBe(true);
    expect(await h.svc.begin("s1")).toEqual({ run: false, reason: "gave-up" });
  });

  test("a changed revision after a failure re-runs", async () => {
    const h = harness();
    await h.svc.begin("s1");
    h.svc.report("s1", fail);
    h.change("t2");
    expect(await h.svc.begin("s1")).toEqual({ run: true, command: "bun run check" });
  });

  test("3 consecutive failures stop blocking (logged); a pass resets the count", async () => {
    const h = harness();
    const runFail = async (tree: string) => {
      h.change(tree);
      expect(await h.svc.begin("s1")).toMatchObject({ run: true });
      return h.svc.report("s1", fail);
    };
    expect((await runFail("a"))?.block).toBe(true);
    expect((await runFail("b"))?.block).toBe(true);
    h.change("c");
    await h.svc.begin("s1");
    expect(h.svc.report("s1", pass)).toEqual({ block: false });
    expect((await runFail("d"))?.block).toBe(true);
    expect((await runFail("e"))?.block).toBe(true);
    expect(h.logs).toEqual([]);
    expect(await runFail("f")).toEqual({ block: false });
    expect(h.logs).toHaveLength(1);
    h.change("g");
    expect(await h.svc.begin("s1")).toEqual({ run: false, reason: "gave-up" });
  });

  test("a report with no run pending is ignored", async () => {
    const h = harness();
    expect(h.svc.report("s1", pass)).toBeNull();
    await h.svc.begin("s1");
    h.svc.report("s1", fail);
    expect(h.svc.report("s1", pass)).toBeNull();
  });

  test("a changed checkCommand re-runs even on an unchanged worktree", async () => {
    const h = harness();
    await h.svc.begin("s1");
    h.svc.report("s1", pass);
    h.cfg.checkCommand = "make check";
    expect(await h.svc.begin("s1")).toEqual({ run: true, command: "make check" });
  });
});
