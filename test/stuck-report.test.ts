import { describe, expect, it } from "bun:test";
import { config } from "../src/config";
import { SessionStore } from "../src/store";
import { STUCK_REPORT_LABEL, StuckReportService, type StuckReportEvent } from "../src/stuck-report";
import { STUCK_RESULT_FILE } from "../src/stuck-report-core";

const DAY = 24 * 3_600_000;

function seededStore() {
  const store = new SessionStore(":memory:");
  const s = store.create({
    name: "n",
    prompt: "p",
    repoPath: "/r",
    baseBranch: "main",
    branch: "b",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "t1",
  });
  return { store, s };
}

function harness(
  store: SessionStore,
  opts: {
    readResult?: (cwd: string) => Promise<unknown>;
    start?: () => Promise<{ terminalId: string }>;
    usageHeld?: () => boolean;
  } = {},
) {
  const h = {
    started: [] as { label: string; argv: string[] }[],
    stopped: [] as string[],
    cleaned: [] as string[],
    events: [] as StuckReportEvent[],
  };
  let offset = 0;
  const service = new StuckReportService({
    store,
    herdr: {
      start: async (label: string, _cwd: string, argv: string[]) => {
        h.started.push({ label, argv });
        return opts.start ? opts.start() : { terminalId: "term-1" };
      },
      stop: async (id: string) => void h.stopped.push(id),
    } as never,
    env: () => ({ provider: "claude", model: "sonnet", effort: null }),
    intervalDays: () => 7,
    now: () => Date.now() + offset,
    emit: (e) => void h.events.push(e),
    usageHeld: opts.usageHeld,
    makeTmpDir: () => "/tmp/stuck-test",
    cleanup: (cwd) => void h.cleaned.push(cwd),
    readResult:
      opts.readResult ??
      (async () => ({
        categories: [{ label: "Nudges", automation: "Autopilot", steers: [0, 1] }],
      })),
    sleep: async (ms) => {
      offset += ms;
    },
    timeoutMs: 10_000,
    pollMs: 1_000,
  });
  return { service, ...h };
}

function seedSignals(store: SessionStore, sessionId: string) {
  const add = (kind: "block" | "reply" | "stall", payload: string, detail?: string) =>
    store.addSignal({ repoPath: "/r", sessionId, kind, payload, detail });
  const a = add("block", "Do you want to proceed?", "permission");
  store.resolveSignal(a.id, a.ts + 60_000);
  add("block", "Do you want to proceed?", "permission");
  add("block", "Do you want to proceed?", "permission");
  add("reply", "yes");
  add("reply", "go on");
  add("reply", "Shepherd: CI finished on PR #1");
}

describe("StuckReportService", () => {
  it("persists an ok report ranked by count with steers grouped by the helper", async () => {
    const { store, s } = seededStore();
    seedSignals(store, s.id);
    const h = harness(store);
    expect(await h.service.run("manual")).toBe(true);
    const r = store.latestStuckReport()!;
    expect(r).toMatchObject({ status: "ok", trigger: "manual", model: "sonnet", steerError: null });
    expect(r.windowEnd - r.windowStart).toBe(7 * DAY);
    expect(r.body!.categories.map((c) => [c.key, c.count])).toEqual([
      ["permission", 3],
      ["steer:0", 2],
    ]);
    expect(r.body!.categories[0]).toMatchObject({ waitMeasured: 1, waitTotalMs: 60_000 });
    expect(r.body!.categories[0]!.examples).toEqual([{ sessionId: s.id, desig: s.desig }]);
    expect(r.body!.categories[1]).toMatchObject({ label: "Nudges", automation: "Autopilot" });
    expect(h.started[0]!.label.startsWith(STUCK_REPORT_LABEL)).toBe(true);
    expect(h.started[0]!.argv).toContain("Write");
    expect(h.started[0]!.argv).not.toContain("--add-dir");
    expect(h.started[0]!.argv.join(" ")).toContain(STUCK_RESULT_FILE);
    expect(h.stopped).toEqual(["term-1"]);
    expect(h.cleaned).toEqual(["/tmp/stuck-test"]);
    expect(h.events).toEqual([{ running: true }, { running: false, id: r.id, status: "ok" }]);
    expect(h.service.snapshot()).toEqual({ running: false, report: r });
  });

  it("a helper timeout leaves the steers uncategorized, the report still ok", async () => {
    const { store, s } = seededStore();
    seedSignals(store, s.id);
    const h = harness(store, { readResult: async () => null });
    await h.service.run("manual");
    const r = store.latestStuckReport()!;
    expect(r).toMatchObject({ status: "ok", steerError: "timeout", model: null });
    expect(r.body!.categories.map((c) => c.key)).toContain("steer:uncategorized");
    expect(r.body!.steers.categorized).toBe(false);
    expect(h.stopped).toEqual(["term-1"]);
  });

  it("a spawn failure and junk output are recorded as steerError", async () => {
    const { store, s } = seededStore();
    seedSignals(store, s.id);
    const failing = harness(store, {
      start: async () => {
        throw new Error("no herdr");
      },
    });
    await failing.service.run("manual");
    expect(store.latestStuckReport()!.steerError).toBe("spawn-failed: no herdr");
    expect(failing.cleaned).toEqual(["/tmp/stuck-test"]);
    await harness(store, { readResult: async () => ({ junk: true }) }).service.run("manual");
    expect(store.latestStuckReport()!.steerError).toBe("unparseable");
  });

  it("api-key mode without a key never spawns a Claude helper", async () => {
    const { store, s } = seededStore();
    seedSignals(store, s.id);
    const prev = { mode: config.authMode, helper: config.authApiKeyHelperPath };
    config.authMode = "api-key";
    config.authApiKeyHelperPath = null;
    try {
      const h = harness(store);
      await h.service.run("manual");
      expect(h.started).toEqual([]);
      expect(store.latestStuckReport()!.steerError).toBe("unavailable");
    } finally {
      config.authMode = prev.mode;
      config.authApiKeyHelperPath = prev.helper;
    }
  });

  it("never counts Operator Assistant chat as a steer", async () => {
    const { store } = seededStore();
    const assistant = store.create({
      name: "assistant",
      prompt: "p",
      repoPath: "/r",
      baseBranch: "main",
      branch: "b2",
      worktreePath: "/wt2",
      isolated: true,
      herdrSession: "default",
      herdrAgentId: "t2",
      operatorAssistant: true,
    });
    store.addSignal({ repoPath: "/r", sessionId: assistant.id, kind: "reply", payload: "why?" });
    const h = harness(store);
    await h.service.run("manual");
    expect(h.started).toEqual([]);
    expect(store.latestStuckReport()).toMatchObject({ status: "empty" });
  });

  it("spawns nothing when there are no operator steers", async () => {
    const { store, s } = seededStore();
    store.addSignal({ repoPath: "/r", sessionId: s.id, kind: "stall", payload: "q" });
    const h = harness(store);
    await h.service.run("manual");
    expect(h.started).toEqual([]);
    expect(store.latestStuckReport()).toMatchObject({ status: "ok", steerError: null });
  });

  it("persists empty when nothing in the window needed the operator", async () => {
    const { store } = seededStore();
    const h = harness(store);
    await h.service.run("weekly");
    expect(store.latestStuckReport()).toMatchObject({ status: "empty", trigger: "weekly" });
    expect(h.started).toEqual([]);
  });

  it("is single-flight", async () => {
    const { store, s } = seededStore();
    seedSignals(store, s.id);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness(store, {
      readResult: async () => {
        await gate;
        return { categories: [{ label: "x", steers: [0] }] };
      },
    });
    const first = h.service.run("manual");
    expect(h.service.start("manual")).toBe(false);
    expect(await h.service.run("manual")).toBe(false);
    expect(h.service.snapshot().running).toBe(true);
    release();
    expect(await first).toBe(true);
    expect(h.service.start("manual")).toBe(true);
  });

  it("tickWeekly runs when due, then not again until the period has passed; defers when held", async () => {
    const { store } = seededStore();
    expect(await harness(store, { usageHeld: () => true }).service.tickWeekly()).toBe("held");
    const h = harness(store);
    expect(await h.service.tickWeekly()).toBe("ran");
    expect(await h.service.tickWeekly()).toBe("not-due");
    // A manual run does not reset the periodic clock.
    expect(store.latestStuckReport("weekly")?.trigger).toBe("weekly");
  });
});
