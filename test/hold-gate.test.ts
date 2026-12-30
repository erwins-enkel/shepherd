import { test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { launchTask, makeApp, type AppDeps } from "../src/server";
import { SessionStore } from "../src/store";
import { EventHub } from "../src/events";
import { config } from "../src/config";
import type { UsageLimits } from "../src/usage-limits";
import { DISABLED_HEAVY_SLOT } from "../src/heavy-slot-snapshot";
import type { StartEntry } from "../src/start-queue-core";

let tmpRoot: string;
let repoDir: string;
// save/restore config fields modified in tests
let savedEnabled: boolean;
let savedPct: number;
let savedDefaultAgentProvider: typeof config.defaultAgentProvider;

beforeEach(() => {
  tmpRoot = mkdtempSync(join(config.repoRoot, "shepherd-hold-gate-test-"));
  repoDir = join(tmpRoot, "repo");
  mkdirSync(repoDir);
  savedEnabled = config.usageHoldEnabled;
  savedPct = config.usageHoldPct;
  savedDefaultAgentProvider = config.defaultAgentProvider;
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
  config.usageHoldEnabled = savedEnabled;
  config.usageHoldPct = savedPct;
  config.defaultAgentProvider = savedDefaultAgentProvider;
});

interface FakeSession {
  id: string;
  status: string;
  [k: string]: unknown;
}

/** A stand-in for the heavy slot's start gate: `blocked` is the pressure brake. */
function pressureGate(blocked: boolean) {
  const asked: StartEntry[] = [];
  const forgot: string[] = [];
  const gate = {
    snapshot: () => DISABLED_HEAVY_SLOT,
    release: () => false,
    admitStart: async (entry: StartEntry) => {
      asked.push(entry);
      return !blocked;
    },
    forgetStart: (key: string) => void forgot.push(key),
  };
  return { gate, asked, forgot };
}

function harness(
  limitsOverride?: Partial<UsageLimits>,
  heavySlot?: AppDeps["heavySlot"],
): {
  app: ReturnType<typeof makeApp>;
  store: SessionStore;
  emitted: { event: string; data: unknown }[];
  creates: unknown[];
  labeled: number[];
} {
  const store = new SessionStore(":memory:");
  const emitted: { event: string; data: unknown }[] = [];
  const creates: unknown[] = [];
  const labeled: number[] = [];

  const hub = new EventHub();
  hub.subscribe((event, data) => emitted.push({ event, data }));

  const defaultLimits: UsageLimits = {
    session5h: null,
    week: null,
    perModelWeek: [],
    credits: null,
    stale: false,
    calibratedAt: null,
    subscriptionOnly: false,
    ...limitsOverride,
  };

  let createCount = 0;
  const fakeService = {
    async create(input: unknown): Promise<FakeSession> {
      creates.push(input);
      return {
        id: `fake-session-${++createCount}`,
        status: "running",
        repoPath: (input as { repoPath: string }).repoPath,
      };
    },
  };

  const deps: AppDeps = {
    store,
    service: fakeService as any,
    events: hub,
    usageLimits: { limits: () => defaultLimits } as any,
    heavySlot,
    resolveForge: () =>
      ({
        async addIssueLabel(n: number) {
          labeled.push(n);
        },
      }) as any,
  };
  return { app: makeApp(deps), store, emitted, creates, labeled };
}

function postSession(app: ReturnType<typeof makeApp>, extra?: Record<string, unknown>) {
  return app.fetch(
    new Request("http://x/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repoPath: repoDir,
        baseBranch: "main",
        prompt: "do something",
        model: null,
        images: [],
        ...extra,
      }),
    }),
  );
}

// ── hold gate tests ──────────────────────────────────────────────────────────

test("high usage + enabled → held:true, service not called", async () => {
  config.usageHoldEnabled = true;
  config.usageHoldPct = 80;

  const { app, store, emitted, creates } = harness({
    session5h: { pct: 85, resetAt: 0 },
    week: { pct: 0, resetAt: 0 },
  });

  const res = await postSession(app);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.held).toBe(true);
  expect(typeof body.id).toBe("string");
  expect(body.count).toBe(1);

  // store recorded it
  expect(store.countHeldTasks()).toBe(1);

  // service.create NOT called
  expect(creates).toHaveLength(0);

  // no session:new emitted
  expect(emitted.some((e) => e.event === "session:new")).toBe(false);

  // held:changed emitted
  expect(emitted.some((e) => e.event === "held:changed")).toBe(true);
});

test("high usage + force:true → spawns (not held)", async () => {
  config.usageHoldEnabled = true;
  config.usageHoldPct = 80;

  const { app, store, creates } = harness({
    session5h: { pct: 85, resetAt: 0 },
    week: { pct: 0, resetAt: 0 },
  });

  const res = await postSession(app, { force: true });
  expect(res.status).toBe(201);
  expect(creates).toHaveLength(1);
  expect(store.countHeldTasks()).toBe(0);
});

test("high usage + codex provider → spawns (not held by Claude usage)", async () => {
  config.usageHoldEnabled = true;
  config.usageHoldPct = 80;

  const { app, store, creates } = harness({
    session5h: { pct: 85, resetAt: 0 },
    week: { pct: 0, resetAt: 0 },
  });

  const res = await postSession(app, { agentProvider: "codex" });
  expect(res.status).toBe(201);
  expect(creates).toHaveLength(1);
  expect((creates[0] as { agentProvider?: string }).agentProvider).toBe("codex");
  expect(store.countHeldTasks()).toBe(0);
});

test("high usage + default codex provider → spawns (not held by Claude usage)", async () => {
  config.usageHoldEnabled = true;
  config.usageHoldPct = 80;
  config.defaultAgentProvider = "codex";

  const { app, store, creates } = harness({
    session5h: { pct: 85, resetAt: 0 },
    week: { pct: 0, resetAt: 0 },
  });

  const res = await postSession(app);
  expect(res.status).toBe(201);
  expect(creates).toHaveLength(1);
  expect(store.countHeldTasks()).toBe(0);
});

test("high usage + 0 running sessions (idle herd) → still held", async () => {
  config.usageHoldEnabled = true;
  config.usageHoldPct = 80;

  // no running sessions planted — the idle-herd carve-out was removed, so a high
  // usage submit holds on usage alone (matching release sweeper + drain).
  const { app, store, creates } = harness({
    session5h: { pct: 85, resetAt: 0 },
    week: { pct: 0, resetAt: 0 },
  });

  const res = await postSession(app);
  expect(res.status).toBe(200);
  expect((await res.json()).held).toBe(true);
  expect(creates).toHaveLength(0);
  expect(store.countHeldTasks()).toBe(1);
});

test("below threshold (50%) → spawns", async () => {
  config.usageHoldEnabled = true;
  config.usageHoldPct = 80;

  const { app, creates } = harness({
    session5h: { pct: 50, resetAt: 0 },
    week: { pct: 50, resetAt: 0 },
  });

  const res = await postSession(app);
  expect(res.status).toBe(201);
  expect(creates).toHaveLength(1);
});

// ── /api/held endpoints ───────────────────────────────────────────────────────

test("GET /api/held returns FIFO held tasks", async () => {
  const { app, store } = harness();

  store.addHeldTask({
    id: "held-1",
    repoPath: repoDir,
    input: {
      repoPath: repoDir,
      baseBranch: "main",
      prompt: "task 1",
      model: null,
      images: [],
    },
    createdAt: 1000,
    reason: "usage",
  });
  store.addHeldTask({
    id: "held-2",
    repoPath: repoDir,
    input: {
      repoPath: repoDir,
      baseBranch: "main",
      prompt: "task 2",
      model: null,
      images: [],
    },
    createdAt: 2000,
    reason: "usage",
  });

  const res = await app.fetch(new Request("http://x/api/held"));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(Array.isArray(body)).toBe(true);
  expect(body).toHaveLength(2);
  expect(body[0].id).toBe("held-1");
  expect(body[1].id).toBe("held-2");
});

test("POST /api/held/:id/spawn → calls service.create, removes row, returns 201", async () => {
  const { app, store, creates, emitted } = harness();

  const input = {
    repoPath: repoDir,
    baseBranch: "main",
    prompt: "task to spawn",
    model: null,
    images: [],
  };
  store.addHeldTask({ id: "held-1", repoPath: repoDir, input, createdAt: 1000, reason: "usage" });

  const res = await app.fetch(new Request("http://x/api/held/held-1/spawn", { method: "POST" }));
  expect(res.status).toBe(201);

  expect(creates).toHaveLength(1);
  expect((creates[0] as typeof input).prompt).toBe("task to spawn");
  expect(store.countHeldTasks()).toBe(0);
  expect(emitted.some((e) => e.event === "held:changed")).toBe(true);
  // the spawned session must surface in the Herd live via session:new (the bug: it didn't)
  const spawned = emitted.find((e) => e.event === "session:new");
  expect(spawned).toBeDefined();
  expect((spawned!.data as { id: string }).id).toBe((await res.json()).id);
});

test("POST /api/held/:id/spawn accepts an agent provider override", async () => {
  const { app, store, creates } = harness();

  const input = {
    repoPath: repoDir,
    baseBranch: "main",
    prompt: "task to hand off",
    agentProvider: "claude" as const,
    model: null,
    images: [],
  };
  store.addHeldTask({ id: "held-1", repoPath: repoDir, input, createdAt: 1000, reason: "usage" });

  const res = await app.fetch(
    new Request("http://x/api/held/held-1/spawn", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentProvider: "codex" }),
    }),
  );
  expect(res.status).toBe(201);

  expect(creates).toHaveLength(1);
  expect((creates[0] as { agentProvider?: string }).agentProvider).toBe("codex");
  expect(store.countHeldTasks()).toBe(0);
});

test("POST /api/held/:id/spawn with linked issue → re-stamps the drain claim", async () => {
  const { app, store, labeled } = harness();

  store.addHeldTask({
    id: "held-1",
    repoPath: repoDir,
    input: {
      repoPath: repoDir,
      baseBranch: "main",
      prompt: "linked task",
      model: null,
      images: [],
      issueRef: { number: 99, url: "http://x/i/99", title: "t", body: "" },
    },
    createdAt: 1000,
    reason: "usage",
  });

  const res = await app.fetch(new Request("http://x/api/held/held-1/spawn", { method: "POST" }));
  expect(res.status).toBe(201);
  // claim stamp is deferred onto setTimeout(0) — flush the macrotask before asserting
  await new Promise((r) => setTimeout(r, 0));
  expect(labeled).toEqual([99]);
});

test("POST /api/held/:id/spawn with unknown id → 404", async () => {
  const { app } = harness();
  const res = await app.fetch(
    new Request("http://x/api/held/no-such-id/spawn", { method: "POST" }),
  );
  expect(res.status).toBe(404);
});

test("DELETE /api/held/:id → removes row, returns {ok:true}", async () => {
  const { app, store, emitted } = harness();

  store.addHeldTask({
    id: "held-1",
    repoPath: repoDir,
    input: {
      repoPath: repoDir,
      baseBranch: "main",
      prompt: "task 1",
      model: null,
      images: [],
    },
    createdAt: 1000,
    reason: "usage",
  });

  const res = await app.fetch(new Request("http://x/api/held/held-1", { method: "DELETE" }));
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.ok).toBe(true);
  expect(store.countHeldTasks()).toBe(0);
  expect(emitted.some((e) => e.event === "held:changed")).toBe(true);
});

// ── memory-pressure start gate ───────────────────────────────────────────────

test("brake engaged → held with reason memory under the id the start queue knows", async () => {
  const { gate, asked } = pressureGate(true);
  const { app, store, creates } = harness(undefined, gate);
  const res = await postSession(app, { prompt: "\n  Fix   the login\nmore" });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({ held: true, reason: "memory", count: 1 });
  expect(creates).toHaveLength(0);
  expect(store.getHeldTask(body.id)?.reason).toBe("memory");
  expect(asked).toEqual([
    {
      key: `task:${body.id}`,
      kind: "task",
      repoPath: repoDir,
      issueNumber: null,
      label: "Fix the login",
    },
  ]);
});

test("brake engaged + force:true → spawns without asking the gate", async () => {
  const { gate, asked } = pressureGate(true);
  const { app, creates } = harness(undefined, gate);
  const res = await postSession(app, { force: true });
  expect(res.status).toBe(201);
  expect(creates).toHaveLength(1);
  expect(asked).toHaveLength(0);
});

test("brake off → spawns after one ask; a usage hold wins without asking", async () => {
  const off = pressureGate(false);
  const a = harness(undefined, off.gate);
  expect((await postSession(a.app)).status).toBe(201);
  expect(off.asked).toHaveLength(1);

  config.usageHoldEnabled = true;
  config.usageHoldPct = 80;
  const on = pressureGate(true);
  const b = harness({ session5h: { pct: 85, resetAt: 0 } } as Partial<UsageLimits>, on.gate);
  expect(await (await postSession(b.app)).json()).toMatchObject({ held: true, reason: "usage" });
  expect(on.asked).toHaveLength(0);
});

test("starting or discarding a held task by hand withdraws its waiting start", async () => {
  const { gate, forgot } = pressureGate(true);
  const { app, store } = harness(undefined, gate);
  for (const id of ["m1", "m2"])
    store.addHeldTask({
      id,
      repoPath: repoDir,
      input: { repoPath: repoDir, baseBranch: "main", prompt: id, model: null, images: [] },
      createdAt: 1000,
      reason: "memory",
    });
  expect(
    (await app.fetch(new Request("http://x/api/held/m1/spawn", { method: "POST" }))).status,
  ).toBe(201);
  expect((await app.fetch(new Request("http://x/api/held/m2", { method: "DELETE" }))).status).toBe(
    200,
  );
  expect(forgot).toEqual(["task:m1", "task:m2"]);
});

function patchHeld(
  app: ReturnType<typeof makeApp>,
  id: string,
  input: Record<string, unknown>,
): Promise<Response> {
  return app.fetch(
    new Request(`http://x/api/held/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }),
  );
}

test("PATCH /api/held/:id → replaces input, stays held, emits held:changed", async () => {
  const { app, store, creates, emitted } = harness();

  store.addHeldTask({
    id: "held-1",
    repoPath: repoDir,
    input: { repoPath: repoDir, baseBranch: "main", prompt: "old prompt", model: null, images: [] },
    createdAt: 1000,
    reason: "usage",
  });

  const res = await patchHeld(app, "held-1", {
    repoPath: repoDir,
    baseBranch: "dev",
    prompt: "new prompt",
    model: "fable",
    images: [],
  });
  expect(res.status).toBe(200);

  // edit never spawns; the task remains in the queue with the new input
  expect(creates).toHaveLength(0);
  expect(store.countHeldTasks()).toBe(1);
  const updated = store.getHeldTask("held-1");
  expect(updated?.input.prompt).toBe("new prompt");
  expect(updated?.input.baseBranch).toBe("dev");
  expect(updated?.input.model).toBe("fable");
  expect(emitted.some((e) => e.event === "held:changed")).toBe(true);
});

test("PATCH /api/held/:id keeps the machine choice's record and ignores one sent (#2772)", async () => {
  const { app, store } = harness();
  const placement = {
    mode: "auto" as const,
    target: { instanceId: "i-linux", name: "moes-tavern", platform: "linux" },
    requirements: [],
    basis: "preference" as const,
    preferred: "linux",
    by: { instanceId: "i-linux", name: "moes-tavern" },
    decidedAt: 1,
  };
  store.addHeldTask({
    id: "held-1",
    repoPath: repoDir,
    input: {
      repoPath: repoDir,
      baseBranch: "main",
      prompt: "p",
      model: null,
      images: [],
      placement,
    },
    createdAt: 1000,
    reason: "usage",
  });
  const res = await patchHeld(app, "held-1", {
    repoPath: repoDir,
    baseBranch: "main",
    prompt: "p (edited)",
    model: null,
    images: [],
    placement: { ...placement, basis: "manual", mode: "manual" },
  });
  expect(res.status).toBe(200);
  expect(store.getHeldTask("held-1")?.input.placement).toEqual(placement);
});

test("PATCH /api/held/:id preserves merge-train membership the composer can't edit", async () => {
  const { app, store } = harness();

  store.addHeldTask({
    id: "held-1",
    repoPath: repoDir,
    input: {
      repoPath: repoDir,
      baseBranch: "main",
      prompt: "merge train",
      model: null,
      images: [],
      mergeTrainPrs: [11, 22],
    },
    createdAt: 1000,
    reason: "usage",
  });

  // The edit composer never sends mergeTrainPrs; the held row's value must survive.
  const res = await patchHeld(app, "held-1", {
    repoPath: repoDir,
    baseBranch: "main",
    prompt: "merge train (edited)",
    model: null,
    images: [],
  });
  expect(res.status).toBe(200);

  const updated = store.getHeldTask("held-1");
  expect(updated?.input.prompt).toBe("merge train (edited)");
  expect(updated?.input.mergeTrainPrs).toEqual([11, 22]);
});

test("PATCH /api/held/:id keeps the schedule a held run fired for (#3469)", async () => {
  const { app, store } = harness();
  store.addHeldTask({
    id: "held-1",
    repoPath: repoDir,
    input: {
      repoPath: repoDir,
      baseBranch: "main",
      prompt: "/triage-feedback",
      model: null,
      images: [],
      scheduleId: "sched-1",
    },
    createdAt: 1000,
    reason: "usage",
  });
  const res = await patchHeld(app, "held-1", {
    repoPath: repoDir,
    baseBranch: "main",
    prompt: "/triage-feedback (edited)",
    model: null,
    images: [],
  });
  expect(res.status).toBe(200);
  expect(store.getHeldTask("held-1")?.input.scheduleId).toBe("sched-1");
});

test("PATCH /api/held/:id with unknown id → 404", async () => {
  const { app } = harness();
  const res = await patchHeld(app, "no-such-id", {
    repoPath: repoDir,
    baseBranch: "main",
    prompt: "x",
    model: null,
    images: [],
  });
  expect(res.status).toBe(404);
});

test("PATCH /api/held/:id with invalid input → 400, row unchanged", async () => {
  const { app, store } = harness();

  store.addHeldTask({
    id: "held-1",
    repoPath: repoDir,
    input: { repoPath: repoDir, baseBranch: "main", prompt: "keep me", model: null, images: [] },
    createdAt: 1000,
    reason: "usage",
  });

  // empty prompt fails validateCreate
  const res = await patchHeld(app, "held-1", {
    repoPath: repoDir,
    baseBranch: "main",
    prompt: "",
    model: null,
    images: [],
  });
  expect(res.status).toBe(400);
  expect(store.getHeldTask("held-1")?.input.prompt).toBe("keep me");
});

// ── --after dependency gate (#2589) ──────────────────────────────────────────

function predecessor(store: SessionStore) {
  return store.create({
    name: "pred",
    prompt: "first",
    repoPath: repoDir,
    baseBranch: "main",
    branch: "shepherd/pred",
    worktreePath: repoDir,
    isolated: false,
    herdrSession: "sess-p",
    herdrAgentId: "agent-p",
    claudeSessionId: "claude-p",
    model: null,
  });
}

test("afterSession (desig) with an unlanded predecessor → held reason after, resolved id", async () => {
  config.usageHoldEnabled = false;
  const { app, store, creates } = harness();
  const pred = predecessor(store);
  const res = await postSession(app, { afterSession: pred.desig });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body).toMatchObject({ held: true, reason: "after" });
  expect(creates).toHaveLength(0);
  const row = store.getHeldTask(body.id);
  expect(row?.reason).toBe("after");
  expect(row?.input.afterSessionId).toBe(pred.id);
});

test("afterSession with a landed predecessor → spawns now, without the field", async () => {
  config.usageHoldEnabled = false;
  const { app, store, creates } = harness();
  const pred = predecessor(store);
  store.archive(pred.id, "merged");
  const res = await postSession(app, { afterSession: pred.id });
  expect(res.status).toBe(201);
  expect(creates).toHaveLength(1);
  expect((creates[0] as { afterSessionId?: string }).afterSessionId).toBeUndefined();
});

test("afterSession unknown → 404; archived without landing → 409", async () => {
  const { app, store } = harness();
  const missing = await postSession(app, { afterSession: "TASK-999" });
  expect(missing.status).toBe(404);
  expect((await missing.json()).code).toBe("after_not_found");
  const pred = predecessor(store);
  store.archive(pred.id, "operator");
  const dead = await postSession(app, { afterSession: pred.desig });
  expect(dead.status).toBe(409);
  expect((await dead.json()).code).toBe("after_not_landed");
  expect(store.countHeldTasks()).toBe(0);
});

test("afterSession malformed → 400", async () => {
  const { app } = harness();
  const res = await postSession(app, { afterSession: "../x" });
  expect(res.status).toBe(400);
});

test("PATCH /api/held/:id keeps the predecessor an edit can't name", async () => {
  const { app, store } = harness();
  store.addHeldTask({
    id: "held-after",
    repoPath: repoDir,
    input: {
      repoPath: repoDir,
      baseBranch: "main",
      prompt: "dependent",
      model: null,
      images: [],
      afterSessionId: "pred-id",
    },
    createdAt: 1000,
    reason: "after",
  });
  const res = await patchHeld(app, "held-after", {
    repoPath: repoDir,
    baseBranch: "main",
    prompt: "dependent (edited)",
    model: null,
    images: [],
    afterSession: "other",
  });
  expect(res.status).toBe(200);
  expect(store.getHeldTask("held-after")?.input.afterSessionId).toBe("pred-id");
});

test("GET /api/held names an after hold's predecessor by designation", async () => {
  config.usageHoldEnabled = false;
  const { app, store } = harness();
  const pred = predecessor(store);
  await postSession(app, { afterSession: pred.id });
  const res = await app.fetch(new Request("http://x/api/held"));
  const rows = (await res.json()) as { reason: string; afterDesig?: string | null }[];
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ reason: "after", afterDesig: pred.desig });
});

test("schedule bypass skips only Claude usage, preserving memory and Codex gates", async () => {
  config.usageHoldEnabled = true;
  config.usageHoldPct = 80;
  for (const [provider, memory, capacity, expected] of [
    ["claude", false, true, "spawned"],
    ["claude", true, true, "held"],
    ["codex", false, false, "held"],
  ] as const) {
    const store = new SessionStore(":memory:");
    const deps = {
      store,
      events: new EventHub(),
      heavySlot: pressureGate(memory).gate,
      usageLimits: { limits: () => ({ week: { pct: 90 }, session5h: null }) },
      codexCapacity: async () => capacity,
      service: { create: async () => ({ id: "s", repoPath: repoDir }) },
    } as unknown as AppDeps;
    const input = {
      repoPath: repoDir,
      baseBranch: "main",
      prompt: "test",
      agentProvider: provider,
    } as any;
    const result = await launchTask(input, deps, { skipUsageHold: true });
    expect(result.kind).toBe(expected);
    if (result.kind === "held")
      expect(result.held.reason).toBe(provider === "codex" ? "capacity" : "memory");
    if (provider === "claude" && !memory) {
      const normal = await launchTask(input, deps);
      expect(normal.kind).toBe("held");
      if (normal.kind === "held") expect(normal.held.reason).toBe("usage");
    }
  }
});

// ── queued starts (src/start-room.ts) ─────────────────────────────────────────

/** Report `n` running sessions, with the limit set to `limit`. */
function busyHost(store: SessionStore, n: number, limit: number) {
  config.usageHoldEnabled = false;
  config.queueMaxWorking = limit;
  store.list = () =>
    Array.from({ length: n }, (_, i) => ({
      id: `r${i}`,
      status: "running",
      prompt: "x",
      repoPath: repoDir,
    })) as ReturnType<SessionStore["list"]>;
}

afterEach(() => {
  config.queueMaxWorking = null;
});

test("queue starts now while there is room", async () => {
  const { app, store, creates } = harness();
  busyHost(store, 1, 2);
  expect((await postSession(app, { queue: true })).status).toBe(201);
  expect(creates).toHaveLength(1);
});

test("queue holds at the limit; a plain or forced start doesn't", async () => {
  const { app, store, creates } = harness();
  busyHost(store, 2, 2);
  const res = await postSession(app, { queue: true });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ held: true, reason: "queued" });
  expect(store.listHeldTasks()[0]!.input.queue).toBe(true);
  expect((await postSession(app)).status).toBe(201);
  expect((await postSession(app, { queue: true, force: true })).status).toBe(201);
  expect(creates).toHaveLength(2);
});

test("queue waits behind an older queued task even with room", async () => {
  const { app, store } = harness();
  busyHost(store, 1, 1);
  await postSession(app, { queue: true });
  config.queueMaxWorking = 5;
  expect((await postSession(app, { queue: true })).status).toBe(200);
  expect(store.countHeldTasks()).toBe(2);
});

test("queue refuses a predecessor and a non-boolean; the claim record can't be sent", async () => {
  const { app } = harness();
  for (const bad of [
    { queue: true, afterSession: "TASK-1" },
    { queue: "yes" },
    { heldClaim: { repoPath: repoDir, number: 1 } },
  ])
    expect((await postSession(app, bad)).status).toBe(400);
});

test("editing a queued task keeps the queue flag", async () => {
  const { app, store } = harness();
  const base = { repoPath: repoDir, baseBranch: "main", prompt: "old", model: null, images: [] };
  const input = { ...base, queue: true };
  store.addHeldTask({ id: "q", repoPath: repoDir, input, createdAt: 1, reason: "queued" });
  expect((await patchHeld(app, "q", { ...base, prompt: "new" })).status).toBe(200);
  expect(store.getHeldTask("q")!.input).toMatchObject({ prompt: "new", queue: true });
});

test("queueMaxWorking: settings round-trip, null resets, out of range is refused", async () => {
  const { app, store } = harness();
  const put = (queueMaxWorking: unknown) =>
    app.fetch(
      new Request("http://x/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ queueMaxWorking }),
      }),
    );
  expect(await (await put(7)).json()).toMatchObject({ queueMaxWorking: 7 });
  expect(store.getSetting("queueMaxWorking")).toBe("7");
  for (const bad of [0, 65, 1.5, "3"]) expect((await put(bad)).status).toBe(400);
  expect(config.queueMaxWorking).toBe(7);
  expect(await (await put(null)).json()).toMatchObject({ queueMaxWorking: null });
});
