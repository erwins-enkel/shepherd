import { describe, expect, test } from "bun:test";
import {
  BRAKE_OFF,
  HeavyLedger,
  LINGER_MAX_MS,
  OFFER_TTL_MS,
  RUNNING_GRACE_MS,
  UNVERIFIED_HOLD_MAX_MS,
  buildSnapshot,
  defaultHeavySlotBudget,
  estimateWaits,
  heavyEtaKey,
  nextBrake,
  normalizeCommand,
  isCompoundCommand,
  offerSteer,
  queuedMessage,
  type HeavyJob,
  type HeavySlotBudget,
  type LedgerContext,
} from "../src/heavy-slot-core";

// The pure core of the host-wide heavy-check slot (#3181): who runs, who waits, when the slot is
// released, when the pressure brake lets go, and what the agent is told.

const GIB = 1024 ** 3;
const BUDGET: HeavySlotBudget = {
  slots: 1,
  minAvailableBytes: 4 * GIB,
  psiFullMax: 20,
  releaseHoldMs: 30_000,
};

function ctx(now: number, over: Partial<LedgerContext> = {}): LedgerContext {
  return { now, budget: BUDGET, brakeEngaged: false, ...over };
}

function req(id: string, sessionId: string, command = "bun run test") {
  return { id, sessionId, command, cwd: "/wt", etaKey: `k:${command}` };
}

describe("defaultHeavySlotBudget", () => {
  test("one slot on a 16-core / 30 GiB host, brake at 4.5 GiB (15 %) / PSI 20 / 30 s", () => {
    expect(defaultHeavySlotBudget({ cpus: 16, memTotalBytes: 30 * GIB })).toEqual({
      slots: 1,
      minAvailableBytes: Math.floor(30 * GIB * 0.15),
      psiFullMax: 20,
      releaseHoldMs: 30_000,
    });
  });

  test("a slot per 6 cores AND 32 GiB, never fewer than one", () => {
    expect(defaultHeavySlotBudget({ cpus: 12, memTotalBytes: 64 * GIB }).slots).toBe(2);
    expect(defaultHeavySlotBudget({ cpus: 16, memTotalBytes: 48 * GIB }).slots).toBe(1);
    expect(defaultHeavySlotBudget({ cpus: 32, memTotalBytes: 64 * GIB }).slots).toBe(2);
    expect(defaultHeavySlotBudget({ cpus: 64, memTotalBytes: 128 * GIB }).slots).toBe(4);
    expect(defaultHeavySlotBudget({ cpus: 8, memTotalBytes: 16 * GIB }).slots).toBe(1);
    expect(defaultHeavySlotBudget({ cpus: 4, memTotalBytes: 8 * GIB }).slots).toBe(1);
  });

  test("the RAM floor is 15 %, capped at 7.5 GiB on a big host", () => {
    expect(defaultHeavySlotBudget({ cpus: 8, memTotalBytes: 16 * GIB }).minAvailableBytes).toBe(
      Math.floor(16 * GIB * 0.15),
    );
    expect(defaultHeavySlotBudget({ cpus: 64, memTotalBytes: 256 * GIB }).minAvailableBytes).toBe(
      7.5 * GIB,
    );
  });

  test("a positive integer override wins; anything else falls back", () => {
    const hw = { cpus: 16, memTotalBytes: 30 * GIB };
    expect(defaultHeavySlotBudget(hw, 3).slots).toBe(3);
    expect(defaultHeavySlotBudget(hw, 0).slots).toBe(1);
    expect(defaultHeavySlotBudget(hw, 1.5).slots).toBe(1);
    expect(defaultHeavySlotBudget(hw, null).slots).toBe(1);
  });
});

describe("nextBrake", () => {
  const ok = { availableBytes: 10 * GIB, psiFullAvg10: 1 };

  test("engages on low MemAvailable or high PSI full, stays off otherwise", () => {
    expect(nextBrake(BRAKE_OFF, ok, BUDGET, 0).engaged).toBe(false);
    const low = nextBrake(BRAKE_OFF, { availableBytes: 2 * GIB, psiFullAvg10: 0 }, BUDGET, 0);
    expect(low).toMatchObject({ engaged: true, reason: "memory_available" });
    const psi = nextBrake(BRAKE_OFF, { availableBytes: 10 * GIB, psiFullAvg10: 41 }, BUDGET, 0);
    expect(psi).toMatchObject({ engaged: true, reason: "memory_pressure" });
  });

  test("lets go only after both values stayed under the limits for the hold", () => {
    let b = nextBrake(BRAKE_OFF, { availableBytes: 2 * GIB, psiFullAvg10: 0 }, BUDGET, 0);
    b = nextBrake(b, ok, BUDGET, 5_000);
    expect(b.engaged).toBe(true);
    b = nextBrake(b, ok, BUDGET, 20_000);
    expect(b.engaged).toBe(true);
    b = nextBrake(b, ok, BUDGET, 35_000);
    expect(b).toMatchObject({ engaged: false, reason: null, clearSince: null });
  });

  test("a single bad sample during the hold restarts it", () => {
    let b = nextBrake(BRAKE_OFF, { availableBytes: 2 * GIB, psiFullAvg10: 0 }, BUDGET, 0);
    b = nextBrake(b, ok, BUDGET, 5_000);
    b = nextBrake(b, { availableBytes: 10 * GIB, psiFullAvg10: 25 }, BUDGET, 20_000);
    b = nextBrake(b, ok, BUDGET, 36_000);
    expect(b.engaged).toBe(true);
    b = nextBrake(b, ok, BUDGET, 66_000);
    expect(b.engaged).toBe(false);
  });

  test("unreadable values never engage it (no PSI on macOS)", () => {
    const none = { availableBytes: null, psiFullAvg10: null };
    expect(nextBrake(BRAKE_OFF, none, BUDGET, 0).engaged).toBe(false);
  });
});

describe("HeavyLedger", () => {
  test("first request runs, a second session's request queues at place 1", () => {
    const l = new HeavyLedger();
    const a = l.acquire(req("j1", "s1"), ctx(1000));
    expect(a.kind).toBe("run");
    const b = l.acquire(req("j2", "s2", "cargo clippy"), ctx(2000));
    expect(b).toMatchObject({
      kind: "queued",
      position: 1,
      total: 1,
      reason: "slot",
      repeat: false,
    });
    expect(l.active().map((j) => j.id)).toEqual(["j1"]);
  });

  test("asking again while queued refreshes the one entry instead of adding another", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.acquire(req("j2", "s2"), ctx(1));
    const again = l.acquire(req("j3", "s2", "bun run check"), ctx(2));
    expect(again).toMatchObject({ kind: "queued", position: 1, repeat: true });
    expect(l.queue().map((j) => [j.id, j.command])).toEqual([["j2", "bun run check"]]);
  });

  test("the brake queues a request even with a free slot, with the pressure reason", () => {
    const l = new HeavyLedger();
    const out = l.acquire(req("j1", "s1"), ctx(0, { brakeEngaged: true }));
    expect(out).toMatchObject({ kind: "queued", reason: "pressure" });
    expect(l.fill(ctx(1, { brakeEngaged: true }))).toEqual([]);
    expect(l.fill(ctx(2)).map((j) => j.id)).toEqual(["j1"]);
  });

  test("no barging: a newcomer queues behind a waiting job even when a slot just freed", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.acquire(req("j2", "s2"), ctx(1));
    l.finish("j1", "s1", 0, false, 2);
    const late = l.acquire(req("j3", "s3"), ctx(3));
    expect(late).toMatchObject({ kind: "queued", position: 2 });
  });

  test("finish without leftovers releases; fill offers the head for the TTL", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.acquire(req("j2", "s2"), ctx(1));
    expect(l.finish("j1", "s1", 0, false, 10)).toBe(true);
    const offered = l.fill(ctx(10));
    expect(offered.map((j) => [j.id, j.state, j.offerExpiresAt])).toEqual([
      ["j2", "offered", 10 + OFFER_TTL_MS],
    ]);
    expect(l.fill(ctx(11))).toEqual([]);
  });

  test("finish with leftovers lingers and keeps the slot; the scan releases it later", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.acquire(req("j2", "s2"), ctx(1));
    l.finish("j1", "s1", 1, true, 10);
    expect(l.get("j1")).toMatchObject({ state: "lingering", exitCode: 1, finishedAt: 10 });
    expect(l.fill(ctx(10))).toEqual([]);
    l.reconcile(
      20,
      () => true,
      () => true,
    );
    expect(l.get("j1")?.state).toBe("lingering");
    l.reconcile(
      30,
      () => false,
      () => true,
    );
    expect(l.get("j1")).toBeNull();
    expect(l.fill(ctx(30)).map((j) => j.id)).toEqual(["j2"]);
  });

  test("a lingering job is released at LINGER_MAX_MS even while its liveness stays unknown", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.acquire(req("j2", "s2"), ctx(1));
    l.finish("j1", "s1", 0, true, 10);
    l.reconcile(
      10 + LINGER_MAX_MS - 1,
      () => null,
      () => true,
    );
    expect(l.get("j1")?.state).toBe("lingering");
    l.reconcile(
      10 + LINGER_MAX_MS,
      () => null,
      () => true,
    );
    expect(l.get("j1")).toBeNull();
    expect(l.fill(ctx(10 + LINGER_MAX_MS)).map((j) => j.id)).toEqual(["j2"]);
  });

  test("the offered session claims its slot with any heavy command", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.acquire(req("j2", "s2"), ctx(1));
    l.finish("j1", "s1", 0, false, 2);
    l.fill(ctx(2));
    expect(l.waiting("s2")).toBe(true);
    const claim = l.acquire(req("j9", "s2", "bun run check"), ctx(3, { brakeEngaged: true }));
    expect(claim.kind).toBe("run");
    expect(l.get("j2")).toMatchObject({ state: "running", command: "bun run check", startedAt: 3 });
    expect(l.waiting("s2")).toBe(false);
  });

  test("an expired offer is dropped and the next session is offered", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.acquire(req("j2", "s2"), ctx(1));
    l.acquire(req("j3", "s3"), ctx(2));
    l.finish("j1", "s1", 0, false, 3);
    l.fill(ctx(3));
    l.takeDirty();
    l.reconcile(
      3 + OFFER_TTL_MS + 1,
      () => null,
      () => true,
    );
    expect(l.takeDirty().map((j) => [j.id, j.state, j.dropReason])).toEqual([
      ["j2", "dropped", "expired"],
    ]);
    expect(l.fill(ctx(3 + OFFER_TTL_MS + 1)).map((j) => j.id)).toEqual(["j3"]);
  });

  test("a running job whose runner died is released after the grace, never before", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.reconcile(
      RUNNING_GRACE_MS - 1,
      () => false,
      () => true,
    );
    expect(l.get("j1")?.state).toBe("running");
    l.reconcile(
      RUNNING_GRACE_MS + 1,
      () => null,
      () => true,
    );
    expect(l.get("j1")?.state).toBe("running");
    l.reconcile(
      RUNNING_GRACE_MS + 1,
      () => true,
      () => true,
    );
    expect(l.get("j1")?.state).toBe("running");
    l.reconcile(
      RUNNING_GRACE_MS + 2,
      () => false,
      () => true,
    );
    expect(l.get("j1")).toBeNull();
  });

  test("a running job of unknown liveness is dropped only after the unverified window (#3631)", () => {
    // Its runner never reported back and no scan can tell: measured from its start.
    const l = new HeavyLedger();
    const unknown = () => null;
    const active = () => true;
    l.acquire(req("j1", "s1"), ctx(0));
    l.reconcile(UNVERIFIED_HOLD_MAX_MS - 1, unknown, active);
    expect(l.get("j1")?.state).toBe("running");
    l.reconcile(UNVERIFIED_HOLD_MAX_MS, unknown, active);
    expect(l.get("j1")).toBeNull();
    expect(l.takeDirty().find((j) => j.id === "j1")).toMatchObject({
      state: "dropped",
      dropReason: "unverified",
    });
  });

  test("positive evidence restarts the unverified window; a false scan still frees at once", () => {
    const l = new HeavyLedger();
    const active = () => true;
    l.acquire(req("j1", "s1"), ctx(0));
    l.reconcile(UNVERIFIED_HOLD_MAX_MS - 1, () => true, active);
    l.reconcile(2 * UNVERIFIED_HOLD_MAX_MS - 2, () => null, active);
    expect(l.get("j1")?.state).toBe("running");
    l.reconcile(2 * UNVERIFIED_HOLD_MAX_MS - 1, () => null, active);
    expect(l.get("j1")).toBeNull();

    l.acquire(req("j2", "s2"), ctx(0));
    l.finish("j2", "s2", 0, true, 0);
    l.reconcile(1, () => false, active);
    expect(l.get("j2")).toBeNull();
  });

  test("an archived session's waiting jobs are dropped; its running job stays bound", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.acquire(req("j2", "s2"), ctx(1));
    l.reconcile(
      2,
      () => true,
      () => false,
    );
    expect(l.get("j1")?.state).toBe("running");
    expect(l.get("j2")).toBeNull();
  });

  test("operator release frees a lingering slot; queued jobs cannot be released", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.acquire(req("j2", "s2"), ctx(1));
    l.finish("j1", "s1", 0, true, 2);
    expect(l.release("j2", 3)).toBeNull();
    expect(l.release("j1", 3)).toMatchObject({ state: "dropped", dropReason: "released" });
    expect(l.fill(ctx(3)).map((j) => j.id)).toEqual(["j2"]);
  });

  test("a session cannot report on another session's job", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    expect(l.finish("j1", "s2", 0, false, 1)).toBe(false);
    expect(l.started("j1", "s2", 42)).toBe(false);
    expect(l.started("j1", "s1", 42)).toBe(true);
    expect(l.get("j1")).toMatchObject({ state: "running", pgid: 42 });
  });

  test("restart: a ledger rebuilt from persisted rows keeps the queue order", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.acquire(req("j2", "s2"), ctx(5));
    l.acquire(req("j3", "s3"), ctx(6));
    const rows = l.takeDirty();
    const again = new HeavyLedger(rows);
    expect(again.queue().map((j) => j.id)).toEqual(["j2", "j3"]);
    expect(again.active().map((j) => j.id)).toEqual(["j1"]);
  });

  test("a session that can't take an offer is passed over and keeps its place", () => {
    const l = new HeavyLedger();
    const blocked = new Set(["s2"]);
    const c = (now: number) => ctx(now, { offerable: (id) => !blocked.has(id) });
    l.acquire(req("j1", "s1"), c(0));
    l.acquire(req("j2", "s2"), c(1));
    l.acquire(req("j3", "s3"), c(2));
    l.finish("j1", "s1", 0, false, 3);
    expect(l.fill(c(3)).map((j) => j.id)).toEqual(["j3"]);
    expect(l.queue().map((j) => j.id)).toEqual(["j2"]);
    l.acquire(req("j3", "s3"), c(4));
    l.finish("j3", "s3", 0, false, 5);
    blocked.clear();
    expect(l.fill(c(5)).map((j) => j.id)).toEqual(["j2"]);
  });

  test("a newcomer runs at once when only sessions that can't take an offer wait", () => {
    const l = new HeavyLedger();
    const c = (now: number) => ctx(now, { offerable: (id) => id !== "s2" });
    l.acquire(req("j1", "s1"), c(0));
    l.acquire(req("j2", "s2"), c(1));
    l.finish("j1", "s1", 0, false, 2);
    expect(l.acquire(req("j3", "s3"), c(3)).kind).toBe("run");
    expect(l.queue().map((j) => j.id)).toEqual(["j2"]);
    // Everyone offerable (the default): no barging past a waiter.
    l.finish("j3", "s3", 0, false, 4);
    expect(l.acquire(req("j4", "s1"), ctx(5)).kind).toBe("queued");
  });

  test("two slots run two jobs at once", () => {
    const l = new HeavyLedger();
    const two = ctx(0, { budget: { ...BUDGET, slots: 2 } });
    expect(l.acquire(req("j1", "s1"), two).kind).toBe("run");
    expect(l.acquire(req("j2", "s2"), two).kind).toBe("run");
    expect(l.acquire(req("j3", "s3"), two).kind).toBe("queued");
  });
});

describe("estimateWaits", () => {
  function job(id: string, over: Partial<HeavyJob>): HeavyJob {
    return {
      id,
      sessionId: id,
      command: "c",
      cwd: null,
      etaKey: "k",
      state: "queued",
      enqueuedAt: 0,
      offerExpiresAt: null,
      startedAt: null,
      finishedAt: null,
      releasedAt: null,
      exitCode: null,
      pgid: null,
      dropReason: null,
      head: null,
      treeHash: null,
      ...over,
    };
  }

  test("each queued job waits for the slot its predecessors leave", () => {
    const hist = new Map([["k", [60_000, 120_000, 180_000]]]);
    const active = [job("a", { state: "running", startedAt: 0 })];
    const queue = [job("b", {}), job("c", {})];
    const waits = estimateWaits(active, queue, hist, 1, false, 30_000);
    expect(waits.get("b")).toBe(90_000);
    expect(waits.get("c")).toBe(210_000);
  });

  test("an overrunning holder reads as finishing now, not in the past", () => {
    const hist = new Map([["k", [60_000]]]);
    const waits = estimateWaits(
      [job("a", { state: "running", startedAt: 0 })],
      [job("b", {})],
      hist,
      1,
      false,
      100_000,
    );
    expect(waits.get("b")).toBe(0);
  });

  test("no history, a lingering holder or the brake make the estimate unknown", () => {
    const hist = new Map([["k", [60_000]]]);
    const running = job("a", { state: "running", startedAt: 0 });
    expect(estimateWaits([running], [job("b", {})], new Map(), 1, false, 0).get("b")).toBeNull();
    expect(
      estimateWaits([job("a", { state: "lingering" })], [job("b", {})], hist, 1, false, 0).get("b"),
    ).toBeNull();
    expect(estimateWaits([running], [job("b", {})], hist, 1, true, 0).get("b")).toBeNull();
  });

  test("an unknown job poisons every estimate after it", () => {
    const hist = new Map([["k", [60_000]]]);
    const waits = estimateWaits(
      [],
      [job("b", { etaKey: "unknown" }), job("c", {})],
      hist,
      1,
      false,
      0,
    );
    expect(waits.get("b")).toBe(0);
    expect(waits.get("c")).toBeNull();
  });
});

describe("text and keys", () => {
  test("the queued message says NOT RUN, place, wait and that the agent reruns it (#3626)", () => {
    const text = queuedMessage("bun run test", {
      position: 2,
      total: 3,
      etaMs: 200_000,
      reason: "pressure",
      repeat: false,
      holders: [],
      now: 0,
    });
    expect(text).toContain("NOT RUN");
    expect(text).toContain(
      "Nothing runs by itself: you hold place 2 of 3 in the heavy-check queue, estimated wait ~4 min",
    );
    expect(text).toContain("memory pressure");
    expect(text).toContain("Do not retry, poll, or skip this check");
    expect(text).toContain("a push whose pre-push hook runs them");
    expect(text).toContain("do not push with `--no-verify`");
    expect(text).toContain("then rerun the command yourself.");
    expect(text).not.toContain("non-heavy parts");
    expect(
      queuedMessage("x", {
        position: 1,
        total: 1,
        etaMs: null,
        reason: "slot",
        repeat: true,
        holders: [],
        now: 0,
      }),
    ).toContain("you still hold place 1 of 1 in the heavy-check queue, wait unknown.\nDo not");
  });

  test("a compound command's message says its light parts did not run either (#3626)", () => {
    const text = queuedMessage("python3 edit.py && bun run check", {
      position: 1,
      total: 1,
      etaMs: null,
      reason: "slot",
      repeat: false,
      holders: [],
      now: 0,
      compound: true,
    });
    expect(text.split("\n")[1]).toBe(
      "None of this command ran, not even its non-heavy parts. Run the ones you need on their own " +
        "now; when it's your turn, rerun just the heavy check (with any `cd` it depends on).",
    );
  });

  test("an operator terminal is told it is not queued and to re-run (#3626)", () => {
    const text = queuedMessage("bun run test", {
      position: 1,
      total: 1,
      etaMs: null,
      reason: "slot",
      repeat: false,
      holders: [],
      now: 0,
      operator: true,
    });
    expect(text).toContain(
      "Not queued (a terminal can't be messaged): place 1 of 1, wait unknown.",
    );
    expect(text).toContain("Re-run the command to try again.");
    expect(text).not.toContain("will message you");
    expect(text).not.toContain("Nothing runs by itself");
  });

  test("the queued message says who holds the slot and for how long (#3631)", () => {
    const now = 12 * 60 * 60_000;
    const text = (holders: Parameters<typeof queuedMessage>[1]["holders"]) =>
      queuedMessage("x", {
        position: 1,
        total: 1,
        etaMs: null,
        reason: "slot",
        repeat: false,
        holders,
        now,
      });
    const cmd = "bun run test";
    expect(
      text([{ state: "running", startedAt: now - 4 * 60_000, finishedAt: null, command: cmd }]),
    ).toContain("wait unknown. Held by: a check running for ~4 min.");
    expect(
      text([
        { state: "lingering", startedAt: 0, finishedAt: now - 11.5 * 60 * 60_000, command: cmd },
      ]),
    ).toContain("Held by: leftover processes of a check that finished ~11 h ago.");
    expect(
      text([
        { state: "offered", startedAt: null, finishedAt: null, command: cmd },
        { state: "running", startedAt: now - 10_000, finishedAt: null, command: cmd },
      ]),
    ).toContain(
      "Held by: a session ahead of you that was just offered the slot; a check running for ~1 min.",
    );
  });

  test("named holders show who and which command (#3626)", () => {
    const now = 12 * 60 * 60_000;
    const text = queuedMessage("x", {
      position: 1,
      total: 1,
      etaMs: null,
      reason: "slot",
      repeat: false,
      now,
      holders: [
        {
          state: "running",
          startedAt: now - 4 * 60_000,
          finishedAt: null,
          command: "bun run test",
          label: "TASK-103 (shepherd fix)",
        },
        {
          state: "lingering",
          startedAt: 0,
          finishedAt: now - 2 * 60_000,
          command: `bun run ${"a".repeat(200)}`,
          label: "this session",
        },
        {
          state: "offered",
          startedAt: null,
          finishedAt: null,
          command: "cargo test",
          label: "TASK-9 (x)",
        },
      ],
    });
    expect(text).toContain(
      "Held by: TASK-103 (shepherd fix): `bun run test`, running ~4 min; this session: leftover " +
        `processes of \`bun run ${"a".repeat(71)}…\`, finished ~2 min ago; TASK-9 (x), just ` +
        "offered the slot.",
    );
  });

  test("isCompoundCommand: more than one command position, quote- and heredoc-aware", () => {
    expect(isCompoundCommand("bun run check")).toBe(false);
    expect(isCompoundCommand("cd ui && bun run check")).toBe(true);
    expect(isCompoundCommand("bun run test | tail -5")).toBe(true);
    expect(isCompoundCommand("bunx prettier --write a; bun run check")).toBe(true);
    expect(isCompoundCommand("bun run test\nbun run check")).toBe(true);
    expect(isCompoundCommand('bun run test -t "a && b"')).toBe(false);
    expect(isCompoundCommand("cat > f <<'EOF'\na; b && c\nEOF")).toBe(false);
    expect(isCompoundCommand("python3 - <<'EOF'\nx = 1\nEOF\nbun run check")).toBe(true);
    expect(isCompoundCommand('bun run test -t "open')).toBe(false);
    expect(isCompoundCommand("bun run test 2>&1")).toBe(false);
    expect(isCompoundCommand("bun run test &> log.txt")).toBe(false);
    expect(isCompoundCommand("bun run test >&2")).toBe(false);
    expect(isCompoundCommand("bun run test 2>&1 | tail -5")).toBe(true);
    expect(isCompoundCommand("bun run test &")).toBe(false);
  });

  test("the offer steer names the command and the deadline", () => {
    const text = offerSteer({ command: "cargo clippy" } as HeavyJob);
    expect(text).toContain("`cargo clippy`");
    expect(text).toContain("within 5 minutes");
    expect(text).not.toContain("heavy part");
    expect(offerSteer({ command: "cd cli && cargo clippy" } as HeavyJob, true)).toContain(
      "(`cd cli && cargo clippy`; just its heavy part if you already ran the rest) within",
    );
  });

  test("eta key: repo, cwd relative to the worktree, normalized command", () => {
    expect(heavyEtaKey("/r", "/wt", "/wt/ui", "bun  run\ntest")).toBe(
      "/r\u0000ui\u0000bun run test",
    );
    expect(heavyEtaKey("/r", "/wt", "/wt", "x")).toBe("/r\u0000.\u0000x");
    expect(heavyEtaKey("/r", "/wt", "/elsewhere", "x")).toBe("/r\u0000?\u0000x");
    expect(normalizeCommand("a".repeat(600))).toHaveLength(500);
  });

  test("snapshot lists holders first, then the queue with places and reasons", () => {
    const l = new HeavyLedger();
    l.acquire(req("j1", "s1"), ctx(0));
    l.acquire(req("j2", "s2"), ctx(1));
    const snap = buildSnapshot(l, {
      enabled: true,
      budget: BUDGET,
      brake: { ...BRAKE_OFF, engaged: true, reason: "memory_pressure" },
      waits: new Map([["j2", null]]),
      procs: new Map([["j1", { count: 3, rssBytes: 1.4 * GIB }]]),
    });
    expect(snap.jobs.map((j) => [j.id, j.state, j.position, j.processCount, j.waitReason])).toEqual(
      [
        ["j1", "running", null, 3, null],
        ["j2", "queued", 1, null, "pressure"],
      ],
    );
    expect(snap.brake).toMatchObject({ engaged: true, reason: "memory_pressure", psiFullMax: 20 });
  });
});
