import { test, expect } from "bun:test";
import { releaseHeldTasks, type HeldReleaseDeps } from "../src/held-release";
import type { HeldReason, StandardCreateInput, Session } from "../src/types";
import type { UsageLimits } from "../src/usage-limits";
import { SandboxAutoRefused } from "../src/sandbox";

// Minimal Session stub — these tests only ever read `.id` off the created session
// (it's the session:new payload), so a full literal would be noise.
const fakeSession = (id: string) => ({ id }) as unknown as Session;

function makeInput(prompt: string, issueNumber?: number): StandardCreateInput {
  return {
    repoPath: "/tmp/repo",
    baseBranch: "main",
    prompt,
    model: null,
    images: [],
    ...(issueNumber
      ? { issueRef: { number: issueNumber, url: "http://x/i", title: "t", body: "" } }
      : {}),
  };
}

function makeDeps(
  tasks: { id: string; input: StandardCreateInput; reason?: HeldReason }[],
  limits: Partial<UsageLimits> = {},
  createFn?: (input: StandardCreateInput) => Promise<Session>,
): HeldReleaseDeps & {
  emitted: { event: string; data: unknown }[];
  creates: StandardCreateInput[];
  labeled: number[];
} {
  const rows = tasks.map((t, i) => ({
    reason: "usage" as HeldReason,
    ...t,
    repoPath: "/tmp/repo",
    createdAt: i + 1,
  }));
  const emitted: { event: string; data: unknown }[] = [];
  const creates: StandardCreateInput[] = [];
  const labeled: number[] = [];

  const defaultLimits: UsageLimits = {
    session5h: null,
    week: null,
    perModelWeek: [],
    credits: null,
    stale: false,
    calibratedAt: null,
    subscriptionOnly: false,
    ...limits,
  };

  return {
    store: {
      listHeldTasks: () => [...rows],
      removeHeldTask: (id: string) => {
        const i = rows.findIndex((r) => r.id === id);
        if (i !== -1) rows.splice(i, 1);
      },
      countHeldTasks: () => rows.length,
      markHeldDispatchStarted: () => {},
    },
    service: {
      async create(input: StandardCreateInput): Promise<Session> {
        if (createFn) return createFn(input);
        creates.push(input);
        return fakeSession("fake-session");
      },
    },
    usageLimits: { limits: () => defaultLimits },
    events: { emit: (event: string, data: unknown) => emitted.push({ event, data }) },
    resolveForge: () =>
      ({
        async addIssueLabel(n: number) {
          labeled.push(n);
        },
      }) as unknown as import("../src/forge/types").GitForge,
    emitted,
    creates,
    labeled,
  };
}

// Flush the setTimeout(0) macrotask the claim-stamp is deferred onto.
const flush = () => new Promise((r) => setTimeout(r, 0));

// ── held-release tests ────────────────────────────────────────────────────────

test("usage high (>=holdPct) + enabled → released:0, service not called", async () => {
  const deps = makeDeps([{ id: "t1", input: makeInput("task 1") }], {
    session5h: { pct: 85, resetAt: 0 },
    week: null,
  });

  const result = await releaseHeldTasks(
    deps,
    { enabled: true, holdPct: 80, autoRelease: true },
    Date.now(),
  );
  expect(result.released).toBe(0);
  expect(deps.creates).toHaveLength(0);
  expect(deps.emitted).toHaveLength(0);
});

test("usage low + 3 held → releases all 3 FIFO", async () => {
  const creates: StandardCreateInput[] = [];
  const tasks = [
    { id: "t1", input: makeInput("task 1") },
    { id: "t2", input: makeInput("task 2") },
    { id: "t3", input: makeInput("task 3") },
  ];

  const deps = makeDeps(
    tasks,
    { session5h: { pct: 30, resetAt: 0 }, week: null },
    async (input) => {
      creates.push(input);
      return fakeSession("fake");
    },
  );

  const result = await releaseHeldTasks(
    deps,
    { enabled: true, holdPct: 80, autoRelease: true },
    Date.now(),
    10,
  );
  expect(result.released).toBe(3);
  expect(creates).toHaveLength(3);
  expect(creates[0]!.prompt).toBe("task 1");
  expect(creates[1]!.prompt).toBe("task 2");
  expect(creates[2]!.prompt).toBe("task 3");
  expect(deps.store.countHeldTasks()).toBe(0);
  expect(deps.emitted.some((e) => e.event === "held:changed")).toBe(true);
  // each released task surfaces in the Herd via session:new (one per release)
  expect(deps.emitted.filter((e) => e.event === "session:new")).toHaveLength(3);
});

test("5 held, maxPerTick=2 → only 2 released, 3 remain", async () => {
  const tasks = [
    { id: "t1", input: makeInput("task 1") },
    { id: "t2", input: makeInput("task 2") },
    { id: "t3", input: makeInput("task 3") },
    { id: "t4", input: makeInput("task 4") },
    { id: "t5", input: makeInput("task 5") },
  ];

  const deps = makeDeps(tasks, {
    session5h: { pct: 20, resetAt: 0 },
    week: null,
  });

  const result = await releaseHeldTasks(
    deps,
    { enabled: true, holdPct: 80, autoRelease: true },
    Date.now(),
    2,
  );
  expect(result.released).toBe(2);
  expect(deps.store.countHeldTasks()).toBe(3);
});

test("service.create throws on 2nd → 1 released, loop stops, rows intact", async () => {
  let callCount = 0;
  const tasks = [
    { id: "t1", input: makeInput("task 1") },
    { id: "t2", input: makeInput("task 2") },
    { id: "t3", input: makeInput("task 3") },
  ];
  const deps = makeDeps(tasks, { session5h: { pct: 20, resetAt: 0 }, week: null }, async () => {
    callCount++;
    if (callCount === 2) throw new Error("spawn failed");
    return fakeSession("fake");
  });

  const result = await releaseHeldTasks(
    deps,
    { enabled: true, holdPct: 80, autoRelease: true },
    Date.now(),
    10,
  );
  expect(result.released).toBe(1);
  // row for t1 removed, t2 and t3 still in the list (t2 failed → loop breaks; t3 untouched)
  expect(deps.store.countHeldTasks()).toBe(2);
  // held:changed emitted for the 1 successful release
  expect(deps.emitted.some((e) => e.event === "held:changed")).toBe(true);
});

test("usage low + enabled but autoRelease off → released:0, nothing spawned", async () => {
  const tasks = [
    { id: "t1", input: makeInput("task 1") },
    { id: "t2", input: makeInput("task 2") },
  ];
  const deps = makeDeps(tasks, { session5h: { pct: 20, resetAt: 0 }, week: null });

  // usage is below threshold but auto-release is off → tasks stay queued for manual start
  const result = await releaseHeldTasks(
    deps,
    { enabled: true, holdPct: 80, autoRelease: false },
    Date.now(),
    10,
  );
  expect(result.released).toBe(0);
  expect(deps.creates).toHaveLength(0);
  expect(deps.store.countHeldTasks()).toBe(2);
  expect(deps.emitted).toHaveLength(0);
});

test("disabled + autoRelease off → still flushes (gate off overrides)", async () => {
  const tasks = [{ id: "t1", input: makeInput("task 1") }];
  const deps = makeDeps(tasks, { session5h: { pct: 95, resetAt: 0 }, week: null });

  const result = await releaseHeldTasks(
    deps,
    { enabled: false, holdPct: 80, autoRelease: false },
    Date.now(),
    10,
  );
  expect(result.released).toBe(1);
  expect(deps.store.countHeldTasks()).toBe(0);
});

test("disabled + tasks present → releases them (below-threshold behavior)", async () => {
  const tasks = [
    { id: "t1", input: makeInput("task 1") },
    { id: "t2", input: makeInput("task 2") },
  ];
  const deps = makeDeps(tasks, {
    session5h: { pct: 95, resetAt: 0 },
    week: null,
  });

  // disabled: ignore usage, release anyway
  const result = await releaseHeldTasks(
    deps,
    { enabled: false, holdPct: 80, autoRelease: true },
    Date.now(),
    10,
  );
  expect(result.released).toBe(2);
  expect(deps.store.countHeldTasks()).toBe(0);
});

test("released task routed from another repo's issue claims it in that issue's repo", async () => {
  const deps = makeDeps([
    { id: "t1", input: { ...makeInput("routed", 42), issueRepoPath: "/tmp/home" } },
  ]);
  const claimed: string[] = [];
  deps.resolveForge = (repoPath) =>
    ({
      addIssueLabel: async (n: number) => void claimed.push(`${repoPath}#${n}`),
    }) as unknown as import("../src/forge/types").GitForge;
  await releaseHeldTasks(deps, { enabled: true, holdPct: 80, autoRelease: true }, Date.now());
  await flush();
  expect(claimed).toEqual(["/tmp/home#42"]);
});

test("released task with linked issue → re-stamps the drain claim", async () => {
  const deps = makeDeps(
    [
      { id: "t1", input: makeInput("linked", 42) },
      { id: "t2", input: makeInput("unlinked") },
    ],
    { session5h: { pct: 20, resetAt: 0 }, week: null },
  );

  const result = await releaseHeldTasks(
    deps,
    { enabled: true, holdPct: 80, autoRelease: true },
    Date.now(),
    10,
  );
  await flush();
  expect(result.released).toBe(2);
  // only the issue-linked task stamps ACTIVE_LABEL (one claim, for #42)
  expect(deps.labeled).toEqual([42]);
});

// ── capacity-last ordering ────────────────────────────────────────────────────
// These tests simulate what the store's capacity-last ORDER BY produces:
// listHeldTasks() returns usage-held tasks first, capacity-held tasks last.

function makeRowsWithReason(
  tasks: { id: string; input: StandardCreateInput; reason: "usage" | "capacity" }[],
) {
  return tasks.map((t, i) => ({ ...t, repoPath: "/tmp/repo", createdAt: i + 1 }));
}

test("capacity-last: usage-held task released before capacity-held (store ordering honored)", async () => {
  // Store returns usage-held first, capacity-held last — simulate real listHeldTasks ordering.
  const usageTask = { id: "u1", input: makeInput("usage task"), reason: "usage" as const };
  const capTask = { id: "c1", input: makeInput("cap task"), reason: "capacity" as const };
  const rows = makeRowsWithReason([usageTask, capTask]);

  const creates: StandardCreateInput[] = [];
  const deps = makeDeps([], {}, async (input) => {
    creates.push(input);
    return fakeSession("fake");
  });
  // Override the store to return capacity-last list
  deps.store.listHeldTasks = () => [...rows] as import("../src/types").HeldTask[];
  let rowsCopy = [...rows];
  deps.store.removeHeldTask = (id: string) => {
    rowsCopy = rowsCopy.filter((r) => r.id !== id);
  };
  deps.store.countHeldTasks = () => rowsCopy.length;

  const result = await releaseHeldTasks(
    deps,
    { enabled: false, holdPct: 80, autoRelease: true },
    Date.now(),
    10,
  );
  expect(result.released).toBe(2);
  expect(creates[0]!.prompt).toBe("usage task"); // usage released first
  expect(creates[1]!.prompt).toBe("cap task");
});

test("capacity-last: failing capacity task does not block releasable usage task ahead of it", async () => {
  // List: usage (u1) first, capacity (c1) last — capacity-last ordering from store.
  const usageTask = { id: "u1", input: makeInput("usage task"), reason: "usage" as const };
  const capTask = { id: "c1", input: makeInput("cap task"), reason: "capacity" as const };
  const rows = makeRowsWithReason([usageTask, capTask]);

  const creates: StandardCreateInput[] = [];
  const deps = makeDeps([], {}, async (input) => {
    if (input.prompt === "cap task") throw new SandboxAutoRefused("no accounts");
    creates.push(input);
    return fakeSession("fake");
  });
  let rowsCopy = [...rows];
  deps.store.listHeldTasks = () => [...rowsCopy] as import("../src/types").HeldTask[];
  deps.store.removeHeldTask = (id: string) => {
    rowsCopy = rowsCopy.filter((r) => r.id !== id);
  };
  deps.store.countHeldTasks = () => rowsCopy.length;

  const result = await releaseHeldTasks(
    deps,
    { enabled: false, holdPct: 80, autoRelease: true },
    Date.now(),
    10,
  );
  // u1 succeeds (released=1), c1 fails (break) — usage not blocked by capacity at end
  expect(result.released).toBe(1);
  expect(creates).toHaveLength(1);
  expect(creates[0]!.prompt).toBe("usage task");
  // c1 still queued
  expect(rowsCopy.some((r) => r.id === "c1")).toBe(true);
});

test("Codex capacity: held Codex work does not block a free Claude task", async () => {
  const deps = makeDeps([
    { id: "cx", input: { ...makeInput("codex"), agentProvider: "codex" } },
    { id: "cl", input: { ...makeInput("claude"), agentProvider: "claude" } },
  ]);
  deps.codexCapacity = async () => false;
  await releaseHeldTasks(deps, { enabled: true, holdPct: 80, autoRelease: true }, 0);
  expect(deps.creates.map((i) => i.prompt)).toEqual(["claude"]);
  expect(deps.store.listHeldTasks().map((t) => t.id)).toEqual(["cx"]);
});

test("#3441: a legacy held row without a CLI follows its repo's coding CLI", async () => {
  const deps = makeDeps([{ id: "legacy", input: makeInput("legacy") }]);
  deps.store.getRepoConfig = (() => ({ agentProvider: "codex" })) as never;
  let asked = 0;
  deps.codexCapacity = async () => (asked++, false);
  await releaseHeldTasks(deps, { enabled: true, holdPct: 80, autoRelease: true }, 0);
  expect(asked).toBe(1);
  expect(deps.creates).toHaveLength(0);
});

test("Codex capacity review: held release preserves the account captured at admission", async () => {
  const { heldCodexCapacity } = await import("../src/codex-capacity");
  const settings = new Map([["codexHeldAccount:cx", "account-a"]]);
  let account = "account-b";
  const expected: (string | null | undefined)[] = [];
  const reset = {
    ensureCapacity: async (_demand: boolean, id?: string | null) => {
      expected.push(id);
    },
    canRun: () => true,
    currentAccountId: () => account,
  };
  const deps = makeDeps([{ id: "cx", input: { ...makeInput("codex"), agentProvider: "codex" } }]);
  deps.codexCapacity = (id) =>
    heldCodexCapacity(
      {
        getSetting: (k) => settings.get(k) ?? null,
        setSetting: (k, v) => {
          settings.set(k, v);
        },
      },
      reset,
      id,
    );
  const cfg = { enabled: false, holdPct: 80, autoRelease: true };
  expect((await releaseHeldTasks(deps, cfg, 0)).released).toBe(0);
  expect(expected).toEqual(["account-a"]);
  account = "account-a";
  expect((await releaseHeldTasks(deps, cfg, 0)).released).toBe(1);
});

// ── --after dependency gate (#2589) ───────────────────────────────────────────

const LOW = { session5h: { pct: 10, resetAt: 0 }, week: null };

function withPredecessor<D extends HeldReleaseDeps>(
  deps: D,
  pred: Partial<Session> | null,
  prState?: "open" | "merged",
): D {
  const row = pred ? ({ id: "pred", repoPath: "/r", status: "idle", ...pred } as Session) : null;
  deps.taskDeps = {
    store: { get: (id) => (row && id === row.id ? row : null), isEpicIntegratedChild: () => false },
    prGit: () => (prState ? { state: prState } : undefined),
  };
  return deps;
}

const afterInput = (prompt: string) => ({ ...makeInput(prompt), afterSessionId: "pred" });

test("after-task waits while the predecessor PR is open, without blocking later tasks", async () => {
  const deps = withPredecessor(
    makeDeps(
      [
        { id: "a", input: afterInput("dependent"), reason: "after" },
        { id: "b", input: makeInput("plain") },
      ],
      LOW,
    ),
    { status: "running" },
    "open",
  );
  const r = await releaseHeldTasks(deps, { enabled: true, holdPct: 80, autoRelease: true }, 0);
  expect(r.released).toBe(1);
  expect(deps.creates.map((c) => c.prompt)).toEqual(["plain"]);
  expect(deps.store.listHeldTasks().map((t) => t.id)).toEqual(["a"]);
});

test("after-task releases once the predecessor PR merged", async () => {
  const deps = withPredecessor(
    makeDeps([{ id: "a", input: afterInput("dependent"), reason: "after" }], LOW),
    { status: "idle" },
    "merged",
  );
  const r = await releaseHeldTasks(deps, { enabled: true, holdPct: 80, autoRelease: true }, 0);
  expect(r.released).toBe(1);
});

test("landed after-task still waits for usage headroom, but not for manual release", async () => {
  const held = () =>
    withPredecessor(
      makeDeps([{ id: "a", input: afterInput("dependent"), reason: "after" }], {
        session5h: { pct: 95, resetAt: 0 },
        week: null,
      }),
      { status: "archived", archiveReason: "merged" },
    );
  const high = held();
  expect(
    (await releaseHeldTasks(high, { enabled: true, holdPct: 80, autoRelease: true }, 0)).released,
  ).toBe(0);
  const manual = withPredecessor(
    makeDeps([{ id: "a", input: afterInput("dependent"), reason: "after" }], LOW),
    { status: "archived", archiveReason: "merged" },
  );
  expect(
    (await releaseHeldTasks(manual, { enabled: true, holdPct: 80, autoRelease: false }, 0))
      .released,
  ).toBe(1);
});

test("after-task with a pruned predecessor releases; without taskDeps it stays", async () => {
  const pruned = withPredecessor(
    makeDeps([{ id: "a", input: afterInput("dependent"), reason: "after" }], LOW),
    null,
  );
  expect(
    (await releaseHeldTasks(pruned, { enabled: true, holdPct: 80, autoRelease: true }, 0)).released,
  ).toBe(1);
  const unwired = makeDeps([{ id: "a", input: afterInput("dependent"), reason: "after" }], LOW);
  expect(
    (await releaseHeldTasks(unwired, { enabled: true, holdPct: 80, autoRelease: true }, 0))
      .released,
  ).toBe(0);
});

test("held release delivers the complete long task to the session creator", async () => {
  const prompt = `START${"x".repeat(150_000)}END`;
  const deps = makeDeps([{ id: "long", input: makeInput(prompt) }]);
  const result = await releaseHeldTasks(
    deps,
    { enabled: true, holdPct: 80, autoRelease: true },
    Date.now(),
    10,
  );
  expect(result.released).toBe(1);
  expect(deps.creates[0]!.prompt).toBe(prompt);
});

// ── memory-pressure start gate ──────────────────────────────────────────────

test("the start gate holds every release while it refuses, asking in held order", async () => {
  const deps = makeDeps([
    { id: "t1", input: makeInput("task 1"), reason: "memory" },
    { id: "t2", input: makeInput("task 2") },
  ]);
  const asked: [string, boolean | undefined][] = [];
  deps.startGate = {
    admitStart: async (entry, queued) => {
      asked.push([entry.key, queued]);
      return false;
    },
  };
  const out = await releaseHeldTasks(deps, { enabled: true, holdPct: 80, autoRelease: true }, 0);
  expect(out.released).toBe(0);
  expect(deps.creates).toHaveLength(0);
  expect(asked).toEqual([
    ["task:t1", true],
    ["task:t2", false],
  ]);
});

test("the gate lets one through per pace: only the head starts this tick", async () => {
  const deps = makeDeps([
    { id: "t1", input: makeInput("task 1"), reason: "memory" },
    { id: "t2", input: makeInput("task 2"), reason: "memory" },
  ]);
  let open = true;
  deps.startGate = {
    admitStart: async () => {
      const ok = open;
      open = false; // the start that got through paces the next one
      return ok;
    },
  };
  const out = await releaseHeldTasks(deps, { enabled: true, holdPct: 80, autoRelease: true }, 0);
  expect(out.released).toBe(1);
  expect(deps.creates.map((c) => c.prompt)).toEqual(["task 1"]);
});

test("a memory hold ignores autoRelease off but still waits for usage headroom", async () => {
  const task = [{ id: "m1", input: makeInput("mem"), reason: "memory" as HeldReason }];
  const manual = { enabled: true, holdPct: 80, autoRelease: false };
  expect((await releaseHeldTasks(makeDeps(task), manual, 0)).released).toBe(1);
  const hot = makeDeps(task, { session5h: { pct: 90, resetAt: 0 } });
  expect((await releaseHeldTasks(hot, manual, 0)).released).toBe(0);
});

// ── queued starts (src/start-room.ts) ─────────────────────────────────────────

const auto = { enabled: true, holdPct: 80, autoRelease: true };
const queuedTask = (id: string) => ({
  id,
  input: { ...makeInput(id), queue: true },
  reason: "queued" as HeldReason,
});

test("queued tasks wait without room, never blocking the tasks behind them", async () => {
  const deps = makeDeps([queuedTask("q1"), { id: "t2", input: makeInput("plain") }]);
  const forgot: string[] = [];
  deps.hasRoom = () => false;
  deps.startGate = { admitStart: async () => true, forgetStart: (key) => void forgot.push(key) };
  expect((await releaseHeldTasks(deps, auto, 0)).released).toBe(1);
  expect(deps.creates.map((c) => c.prompt)).toEqual(["plain"]);
  expect(forgot).toEqual(["task:q1"]); // its place in the start queue is given up
});

test("queued tasks start in order and only as many as there is room for", async () => {
  const deps = makeDeps([queuedTask("q1"), queuedTask("q2"), queuedTask("q3")]);
  deps.hasRoom = () => deps.creates.length < 2;
  expect((await releaseHeldTasks(deps, auto, 0)).released).toBe(2);
  expect(deps.creates.map((c) => c.prompt)).toEqual(["q1", "q2"]);
});

test("a disabled usage gate doesn't flush queued tasks", async () => {
  const deps = makeDeps([queuedTask("q1")]);
  deps.hasRoom = () => false;
  expect((await releaseHeldTasks(deps, { ...auto, enabled: false }, 0)).released).toBe(0);
});

test("the queue flag gates a task that was first held for usage", async () => {
  const deps = makeDeps([{ ...queuedTask("q1"), reason: "usage" }]);
  deps.hasRoom = () => false;
  expect((await releaseHeldTasks(deps, auto, 0)).released).toBe(0);
});

test("queued tasks ignore autoRelease off but still wait for usage headroom", async () => {
  const manual = { ...auto, autoRelease: false };
  const cool = makeDeps([queuedTask("q1")]);
  cool.hasRoom = () => true;
  expect((await releaseHeldTasks(cool, manual, 0)).released).toBe(1);
  const hot = makeDeps([queuedTask("q1")], { session5h: { pct: 90, resetAt: 0 } });
  hot.hasRoom = () => true;
  expect((await releaseHeldTasks(hot, manual, 0)).released).toBe(0);
});
