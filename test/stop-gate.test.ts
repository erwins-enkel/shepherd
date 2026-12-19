import { describe, expect, test } from "bun:test";
import {
  capTail,
  resolveCheckCommand,
  STOP_GATE_TAIL_MAX,
  StopGateService,
  stopGateEligible,
} from "../src/stop-gate";
import type { HeavySlotRevision } from "../src/heavy-slot-revision";
import type { CheckPass } from "../src/store";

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

/** SHA-1 of empty input — captureRevision's treeHash for a clean tree. */
const CLEAN = "da39a3ee5e6b4b0d3255bfef95601890afd80709";

function harness(opts: { checkCommand?: string | null; checkScript?: boolean } = {}) {
  const s = session();
  const cfg = {
    autopilotEnabled: false,
    checkCommand: "checkCommand" in opts ? opts.checkCommand : "bun run check",
  };
  let rev: HeavySlotRevision = { head: "h1", treeHash: "t1" };
  const logs: string[] = [];
  let captures = 0;
  const passes = new Map<string, CheckPass>();
  let currentHead = "h1";
  let headError = false;
  let passStoreError = false;
  const svc = new StopGateService({
    store: {
      get: (id) => (id === s.id ? s : null),
      getRepoConfig: () => cfg,
      recordCheckPass: (id, p) => passes.set(id, p),
      getCheckPass: (id) => {
        if (passStoreError) throw new Error("db gone");
        return passes.get(id) ?? null;
      },
    },
    head: async () => {
      if (headError) throw new Error("not a git repository");
      return currentHead;
    },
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
    setRev: (r: HeavySlotRevision) => (rev = r),
    passes,
    setHead: (h: string) => (currentHead = h),
    failHead: () => (headError = true),
    failStore: () => (passStoreError = true),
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

describe("recorded passes + completion check (#4584)", () => {
  test("a pass is stored with begin's head, clean flag and command; a failure is not", async () => {
    const h = harness();
    h.setRev({ head: "h1", treeHash: CLEAN });
    await h.svc.begin("s1");
    h.svc.report("s1", fail);
    expect(h.passes.get("s1")).toBeUndefined();
    h.setRev({ head: "h2", treeHash: CLEAN });
    await h.svc.begin("s1");
    h.svc.report("s1", pass);
    expect(h.passes.get("s1")).toEqual({ head: "h2", clean: true, command: "bun run check" });
    h.setRev({ head: "h3", treeHash: "dirty" });
    await h.svc.begin("s1");
    h.svc.report("s1", pass);
    expect(h.passes.get("s1")).toEqual({ head: "h3", clean: false, command: "bun run check" });
    // a later failure leaves the earlier pass in place
    h.setRev({ head: "h4", treeHash: CLEAN });
    await h.svc.begin("s1");
    h.svc.report("s1", fail);
    expect(h.passes.get("s1")?.head).toBe("h3");
  });

  test("a pass on an unknown head is not stored", async () => {
    const h = harness();
    h.setRev({ head: null, treeHash: CLEAN });
    await h.svc.begin("s1");
    h.svc.report("s1", pass);
    expect(h.passes.size).toBe(0);
  });

  test("pass only on the current head, clean, with the current command", async () => {
    const h = harness();
    expect(await h.svc.completionCheck("s1")).toBe("missing"); // nothing recorded
    h.passes.set("s1", { head: "h1", clean: true, command: "bun run check" });
    expect(await h.svc.completionCheck("s1")).toBe("pass");
    h.setHead("h2");
    expect(await h.svc.completionCheck("s1")).toBe("missing"); // older head
    h.passes.set("s1", { head: "h2", clean: false, command: "bun run check" });
    expect(await h.svc.completionCheck("s1")).toBe("missing"); // dirty tree
    h.passes.set("s1", { head: "h2", clean: true, command: "make check" });
    expect(await h.svc.completionCheck("s1")).toBe("missing"); // other command
  });

  test("none without a check, for sessions without the Stop hook, and for unknown sessions", async () => {
    expect(await harness({ checkCommand: null }).svc.completionCheck("s1")).toBe("none");
    expect(await harness({ checkCommand: null, checkScript: true }).svc.completionCheck("s1")).toBe(
      "missing",
    );
    for (const over of [
      { agentProvider: "codex" },
      { plain: true },
      { mergeTrainPrs: [1] },
      { operatorAssistant: true },
    ]) {
      const h = harness();
      Object.assign(h.s, over);
      expect(await h.svc.completionCheck("s1")).toBe("none");
    }
    expect(await harness().svc.completionCheck("nope")).toBe("none");
  });

  test("a failed lookup is logged and fails open", async () => {
    const h = harness();
    h.failHead();
    expect(await h.svc.completionCheck("s1")).toBe("missing"); // no pass → no head read needed
    h.passes.set("s1", { head: "h1", clean: true, command: "bun run check" });
    expect(await h.svc.completionCheck("s1")).toBe("pass");
    expect(h.logs.at(-1)).toContain("completion check lookup failed for TASK-1");
    expect(h.logs.at(-1)).toContain("failing open");
    const g = harness();
    g.failStore();
    expect(await g.svc.completionCheck("s1")).toBe("pass");
    expect(g.logs.at(-1)).toContain("failing open");
  });
});
