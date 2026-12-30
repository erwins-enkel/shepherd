import { describe, test, expect, vi, afterEach } from "vitest";
import { amendments } from "./amendments.svelte";
import { reviewFeedback } from "./review-feedback.svelte";
import { HerdStore, connectTimeout, reconnectDelay } from "./store.svelte";
import { repoBootstrap } from "./repo-bootstrap.svelte";
import { schedules } from "./schedules.svelte";
import { dropKey } from "./safe-keys";
import { toasts } from "./toasts.svelte";
import { repoSettingsWindow } from "./repo-settings-window.svelte";
import { RemotePlan } from "./remote-plan.svelte";
import { repoConfig, planGates } from "./reviews.svelte";
import { m } from "#lib/paraglide/messages.js";
import { motionSettle } from "./motion-settle";
import { isDecommissioning, markDecommissioning } from "./decommissioning.svelte";

test("an older herdr snapshot cannot erase a repair in progress", () => {
  const store = new HerdStore();
  const status = {
    current: "0.9.0",
    latest: "0.9.0",
    updateAvailable: false,
    notes: null,
    checkedAt: 1,
  };
  store.apply({
    event: "herdr-update:status",
    data: { ...status, phase: "restarting", revision: 20 },
  });
  store.apply({
    event: "herdr-update:status",
    data: {
      ...status,
      phase: "idle",
      revision: 19,
      result: { ok: true, from: "0.8.2", to: "0.9.0" },
    },
  });
  expect(store.herdrUpdate?.phase).toBe("restarting");
});

import type {
  AutoMergeStatus,
  BacklogPayload,
  BlockReason,
  BuildQueue,
  CompletedEpic,
  DrainStatus,
  Epic,
  EpicChildState,
  GitState,
  RemoteEpic,
  Session,
  SessionActivity,
  SessionArtifact,
  SubagentEntry,
} from "./types";

const GIT: GitState = {
  kind: "github",
  state: "open",
  number: 4,
  checks: "pending",
  deployConfigured: false,
};

function session(id: string): Session {
  return {
    id,
    desig: "TASK-01",
    name: "n",
    prompt: "p",
    repoPath: "/r",
    baseBranch: "main",
    branch: "b",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "default",
    herdrAgentId: "a",
    claudeSessionId: "c",
    model: null,
    status: "running",
    readyToMerge: false,
    mergingSince: null,
    mergingTrainId: null,
    mergeTrainPrs: null,
    autopilotEnabled: null,
    autopilotStepCount: 0,
    autopilotPaused: false,
    autopilotComplete: false,
    autopilotQuestion: null,
    planGateEnabled: null,
    planPhase: null,
    autoMergeEnabled: null,
    autoMergeRebaseCount: 0,
    auto: false,
    sandboxApplied: null,
    sandboxDegraded: false,
    egressApplied: false,
    egressDegraded: false,
    research: false,
    epicAuthoring: false,
    issueNumber: null,
    lastState: "working",
    createdAt: 0,
    updatedAt: 0,
    archivedAt: null,
    haltReason: null,
    haltedAt: null,
    manualSteps: [],
    manualStepsAckedAt: null,
    experimentId: null,
    experimentRole: null,
  };
}

const DRAIN: DrainStatus = {
  repoPath: "/r",
  enabled: true,
  paused: false,
  reason: null,
  detail: null,
  queued: 2,
  inFlight: 1,
  max: 3,
  epicParent: null,
};

test("setGit hydrates the git map", () => {
  const s = new HerdStore();
  s.setGit({ s1: GIT });
  expect(s.git.s1?.state).toBe("open");
});

test("session:git merges into the git map", () => {
  const s = new HerdStore();
  s.apply({ event: "session:git", data: { id: "s1", git: GIT } });
  expect(s.git.s1?.number).toBe(4);
});

test("session:background-busy sets/drops the flag; bootstrap replaces; archive drops", () => {
  const s = new HerdStore();
  s.setBackgroundBusy({ s0: true });
  s.apply({ event: "session:background-busy", data: { id: "s1", busy: true } });
  expect(s.backgroundBusy).toEqual({ s0: true, s1: true });
  s.apply({ event: "session:background-busy", data: { id: "s1", busy: false } });
  expect(s.backgroundBusy).toEqual({ s0: true });
  s.apply({ event: "session:archived", data: { id: "s0" } });
  expect(s.backgroundBusy).toEqual({});
});

test("sessionsLoaded flips only once a session list lands (even an empty one)", () => {
  const s = new HerdStore();
  expect(s.sessionsLoaded).toBe(false);
  s.setAll([]);
  expect(s.sessionsLoaded).toBe(true);
});

test("session:ready patches the target session's readyToMerge", () => {
  const s = new HerdStore();
  s.setAll([session("s1"), session("s2")]);
  s.apply({ event: "session:ready", data: { id: "s1", ready: true } });
  expect(s.byId("s1")?.readyToMerge).toBe(true);
  expect(s.byId("s2")?.readyToMerge).toBe(false);
  s.apply({ event: "session:ready", data: { id: "s1", ready: false } });
  expect(s.byId("s1")?.readyToMerge).toBe(false);
});

test("session:status with session fields patches the existing row in place", () => {
  const s = new HerdStore();
  const original = session("s1");
  s.setAll([original]);
  s.apply({
    event: "session:status",
    data: {
      ...original,
      herdrAgentId: "term_codex",
      claudeSessionId: "",
      agentProvider: "codex",
      model: "gpt-5.5",
      status: "running",
      worktreePath: "/wt",
    },
  });
  expect(s.sessions).toHaveLength(1);
  expect(s.byId("s1")?.worktreePath).toBe("/wt");
  expect(s.byId("s1")?.herdrAgentId).toBe("term_codex");
  expect(s.byId("s1")?.agentProvider).toBe("codex");
  expect(s.byId("s1")?.model).toBe("gpt-5.5");
});

test("session:experiment links the target into a comparison group live", () => {
  const s = new HerdStore();
  s.setAll([session("s1"), session("s2")]);
  expect(s.byId("s1")?.experimentId).toBe(null);
  // back-fill the original when its first variant spawns
  s.apply({
    event: "session:experiment",
    data: { id: "s1", experimentId: "exp-1", experimentRole: "variant" },
  });
  expect(s.byId("s1")?.experimentId).toBe("exp-1");
  expect(s.byId("s1")?.experimentRole).toBe("variant");
  // unrelated sessions are untouched
  expect(s.byId("s2")?.experimentId).toBe(null);
});

test("plugin:status updates the matching plugin's health + published status in place", () => {
  const s = new HerdStore();
  s.setPlugins([
    {
      id: "p1",
      name: "P1",
      version: "1.0.0",
      health: "ok",
      lastError: null,
      status: null,
      ui: null,
      gearItem: null,
    },
    {
      id: "p2",
      name: "P2",
      version: "2.0.0",
      health: "ok",
      lastError: null,
      status: null,
      ui: null,
      gearItem: null,
    },
  ]);
  s.apply({ event: "plugin:status", data: { id: "p1", health: "errored", status: { n: 7 } } });
  expect(s.plugins.find((p) => p.id === "p1")).toMatchObject({
    health: "errored",
    status: { n: 7 },
  });
  // unrelated plugin untouched; unknown id is ignored (no row added)
  expect(s.plugins.find((p) => p.id === "p2")?.health).toBe("ok");
  s.apply({ event: "plugin:status", data: { id: "ghost", health: "ok", status: null } });
  expect(s.plugins).toHaveLength(2);
});

test("plugin:ui updates the matching plugin's ui descriptor in place", () => {
  const s = new HerdStore();
  s.setPlugins([
    {
      id: "p1",
      name: "P1",
      version: "1.0.0",
      health: "ok",
      lastError: null,
      status: null,
      ui: null,
      gearItem: null,
    },
    {
      id: "p2",
      name: "P2",
      version: "2.0.0",
      health: "ok",
      lastError: null,
      status: null,
      ui: null,
      gearItem: null,
    },
  ]);
  const view = {
    schemaVersion: 1 as const,
    slot: "settings-panel" as const,
    root: { type: "text", props: { value: "hello" } },
  };
  s.apply({ event: "plugin:ui", data: { id: "p1", ui: view } });
  expect(s.plugins.find((p) => p.id === "p1")?.ui).toEqual(view);
  // unrelated plugin untouched
  expect(s.plugins.find((p) => p.id === "p2")?.ui).toBeNull();
  // setting back to null is supported
  s.apply({ event: "plugin:ui", data: { id: "p1", ui: null } });
  expect(s.plugins.find((p) => p.id === "p1")?.ui).toBeNull();
});

test("plugin:ui for an unknown id is a no-op (pre-bootstrap guard)", () => {
  const s = new HerdStore();
  s.setPlugins([
    {
      id: "p1",
      name: "P1",
      version: "1.0.0",
      health: "ok",
      lastError: null,
      status: null,
      ui: null,
      gearItem: null,
    },
  ]);
  s.apply({
    event: "plugin:ui",
    data: {
      id: "ghost",
      ui: {
        schemaVersion: 1,
        slot: "settings-panel",
        root: { type: "text", props: { value: "x" } },
      },
    },
  });
  // no new plugin row added; existing plugin untouched
  expect(s.plugins).toHaveLength(1);
  expect(s.plugins[0].ui).toBeNull();
});

test("plugin:gear updates the matching plugin's gear item in place", () => {
  const s = new HerdStore();
  s.setPlugins([
    {
      id: "p1",
      name: "P1",
      version: "1.0.0",
      health: "ok",
      lastError: null,
      status: null,
      ui: null,
      gearItem: null,
    },
    {
      id: "p2",
      name: "P2",
      version: "2.0.0",
      health: "ok",
      lastError: null,
      status: null,
      ui: null,
      gearItem: null,
    },
  ]);
  const item = { label: "Open settings", icon: "⚙️", action: { kind: "panel" as const } };
  s.apply({ event: "plugin:gear", data: { id: "p1", gearItem: item } });
  expect(s.plugins.find((p) => p.id === "p1")?.gearItem).toEqual(item);
  // unrelated plugin untouched
  expect(s.plugins.find((p) => p.id === "p2")?.gearItem).toBeNull();
  // setting back to null is supported
  s.apply({ event: "plugin:gear", data: { id: "p1", gearItem: null } });
  expect(s.plugins.find((p) => p.id === "p1")?.gearItem).toBeNull();
});

test("plugin:gear for an unknown id is a no-op (pre-bootstrap guard)", () => {
  const s = new HerdStore();
  s.setPlugins([
    {
      id: "p1",
      name: "P1",
      version: "1.0.0",
      health: "ok",
      lastError: null,
      status: null,
      ui: null,
      gearItem: null,
    },
  ]);
  s.apply({
    event: "plugin:gear",
    data: {
      id: "ghost",
      gearItem: { label: "Ghost action", action: { kind: "panel" } },
    },
  });
  // no new plugin row added; existing plugin untouched
  expect(s.plugins).toHaveLength(1);
  expect(s.plugins[0].gearItem).toBeNull();
});

test("backlog:update replaces the backlog snapshot so the overview stays live", () => {
  const s = new HerdStore();
  expect(s.backlog).toBeNull();

  const stale: BacklogPayload = {
    pinnedPath: "/r",
    projects: [],
    totals: { openIssues: 2, openPRs: 0 },
  };
  s.apply({ event: "backlog:update", data: stale });
  expect(s.backlog?.totals.openIssues).toBe(2);

  // a later push (server poller warmed fresher counts) overwrites the snapshot
  const fresh: BacklogPayload = {
    pinnedPath: "/r",
    projects: [],
    totals: { openIssues: 4, openPRs: 1 },
  };
  s.apply({ event: "backlog:update", data: fresh });
  expect(s.backlog?.totals.openIssues).toBe(4);
  expect(s.backlog?.totals.openPRs).toBe(1);
});

test("session:archived drops the git entry", () => {
  const s = new HerdStore();
  s.setAll([session("s1")]);
  s.setGit({ s1: GIT });
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(s.git.s1).toBeUndefined();
});

test("session:autopilot merges autopilot fields into the matching session", () => {
  const s = new HerdStore();
  s.setAll([session("s1"), session("s2")]);
  s.apply({
    event: "session:autopilot",
    data: { id: "s1", paused: true, complete: false, question: "Which provider?", enabled: true },
  });
  const a = s.byId("s1");
  const b = s.byId("s2");
  expect(a?.autopilotPaused).toBe(true);
  expect(a?.autopilotQuestion).toBe("Which provider?");
  expect(a?.autopilotEnabled).toBe(true);
  expect(b?.autopilotPaused).toBe(false); // other sessions untouched
  // complete path
  s.apply({
    event: "session:autopilot",
    data: {
      id: "s1",
      paused: false,
      complete: true,
      question: "Created issue #345.",
      enabled: true,
    },
  });
  expect(s.byId("s1")?.autopilotComplete).toBe(true);
  expect(s.byId("s1")?.autopilotPaused).toBe(false);
  // clear path
  s.apply({
    event: "session:autopilot",
    data: { id: "s1", paused: false, complete: false, question: null, enabled: null },
  });
  expect(s.byId("s1")?.autopilotPaused).toBe(false);
  expect(s.byId("s1")?.autopilotComplete).toBe(false);
  expect(s.byId("s1")?.autopilotQuestion).toBeNull();
  expect(s.byId("s1")?.autopilotEnabled).toBeNull();
});

test("session:goal patches goal fields onto the matching session and clears them", () => {
  const s = new HerdStore();
  s.setAll([session("s1"), session("s2")]);
  s.apply({
    event: "session:goal",
    data: { id: "s1", goalCondition: "all tests pass", goalState: "held" },
  });
  expect(s.byId("s1")?.goalCondition).toBe("all tests pass");
  expect(s.byId("s1")?.goalState).toBe("held");
  expect(s.byId("s2")?.goalState).toBeUndefined(); // other sessions untouched
  s.apply({
    event: "session:goal",
    data: { id: "s1", goalCondition: "all tests pass", goalState: "active" },
  });
  expect(s.byId("s1")?.goalState).toBe("active");
  s.apply({ event: "session:goal", data: { id: "s1", goalCondition: null, goalState: null } });
  expect(s.byId("s1")?.goalCondition).toBeNull();
  expect(s.byId("s1")?.goalState).toBeNull();
});

test("session:renamed patches the name + branch of the matching session", () => {
  const s = new HerdStore();
  s.setAll([session("s1"), session("s2")]);
  s.apply({
    event: "session:renamed",
    data: { id: "s1", name: "fresh", branch: "shepherd/fresh" },
  });
  const a = s.sessions.find((x) => x.id === "s1");
  const b = s.sessions.find((x) => x.id === "s2");
  expect(a?.name).toBe("fresh");
  expect(a?.branch).toBe("shepherd/fresh");
  expect(b?.name).toBe("n"); // other sessions untouched
});

test("session:renamed surfaces a toast naming the new name", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.setAll([session("s1")]);
  s.apply({
    event: "session:renamed",
    data: { id: "s1", name: "fresh", branch: "shepherd/fresh" },
  });
  expect(toasts.items.some((t) => t.text.includes("fresh"))).toBe(true);
});

test("session:ci-restart-failed tells the operator which stage of the restart failed (#2863)", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.setAll([session("s1")]); // name "n"
  s.apply({ event: "session:ci-restart-failed", data: { id: "s1", reason: "rerun" } });
  expect(toasts.items.map((t) => t.text)).toEqual([m.toast_ci_restart_rerun_failed({ name: "n" })]);
  s.apply({ event: "session:ci-restart-failed", data: { id: "s1", reason: "cancel" } });
  expect(toasts.items.at(-1)?.text).toBe(m.toast_ci_restart_cancel_failed({ name: "n" }));
});

test("session:egress-drop offers Review, which opens the repo's blocked hosts (#3922)", () => {
  toasts.items = [];
  repoSettingsWindow.target = null;
  const s = new HerdStore();
  s.setAll([session("s1")]); // name "n", repoPath "/r"
  s.apply({ event: "session:egress-drop", data: { id: "s1", host: "evil.example" } });
  const t = toasts.items.at(-1)!;
  expect(t.text).toBe(m.toast_egress_drop_session({ repo: "r", name: "n", host: "evil.example" }));
  expect(t.actionLabel).toBe(m.toast_egress_drop_review());
  toasts.act(t.id);
  expect(repoSettingsWindow.target).toMatchObject({
    repoPath: "/r",
    section: "agent",
    field: "egressBlockedHosts",
  });

  // an unknown session has no repo to open: the toast stays plain
  s.apply({ event: "session:egress-drop", data: { id: "gone", host: "x.example" } });
  expect(toasts.items.at(-1)?.text).toBe(m.toast_egress_drop({ host: "x.example" }));
  expect(toasts.items.at(-1)?.actionLabel).toBeUndefined();
  repoSettingsWindow.target = null;
});

test("settings:egress refreshes the standard hosts every loaded repo shows", () => {
  repoConfig.egressStandard = { "/a": { defaultOn: false, hosts: [] } };
  const s = new HerdStore();
  s.apply({
    event: "settings:egress",
    data: { egressStandardHosts: ["x.dev"], egressStandardDefault: true, egressMutedHosts: [] },
  });
  expect(repoConfig.egressStandardFor("/a")).toEqual({ defaultOn: true, hosts: ["x.dev"] });
  expect(repoConfig.egressStandardFor("/b")).toBeNull();
  repoConfig.egressStandard = {};
});

test("session:renamed adopts a new branch silently when the display name is unchanged", () => {
  // contingency path (syncWorktreeBranch) re-emits with the same name when only the
  // branch moved — no visible change, so no "Renamed to <same name>" toast noise.
  toasts.items = [];
  const s = new HerdStore();
  s.setAll([session("s1")]); // name "n"
  s.apply({
    event: "session:renamed",
    data: { id: "s1", name: "n", branch: "shepherd/adopted" },
  });
  expect(s.sessions.find((x) => x.id === "s1")?.branch).toBe("shepherd/adopted"); // still adopted
  expect(toasts.items).toHaveLength(0); // but no toast
});

// ---- /events WS reconnect (mobile background-drop / wake recovery) ----
// The live stream is delta-only; a frozen mobile tab drops the socket and the
// onclose backoff timer is frozen with it. connect() must resume the stream on
// tab return without leaving a duplicate socket behind.

class FakeWs {
  readyState = 0; // CONNECTING
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }
  accept() {
    this.readyState = 1; // server accepted the socket → OPEN
    this.onopen?.();
  }
}

function stubDom(state: { visibilityState: "visible" | "hidden" }) {
  const on: Record<string, ((e?: unknown) => void)[]> = {};
  const add = (k: string) => (t: string, h: (e?: unknown) => void) => (on[k + t] ??= []).push(h);
  const rm = (k: string) => (t: string, h: (e?: unknown) => void) =>
    (on[k + t] = (on[k + t] ?? []).filter((x) => x !== h));
  (globalThis as unknown as { document: unknown }).document = {
    get visibilityState() {
      return state.visibilityState;
    },
    hasFocus: () => state.visibilityState === "visible",
    addEventListener: add("d:"),
    removeEventListener: rm("d:"),
  };
  (globalThis as unknown as { window: unknown }).window = {
    addEventListener: add("w:"),
    removeEventListener: rm("w:"),
  };
  return { fire: (k: string, t: string, e?: unknown) => (on[k + t] ?? []).forEach((h) => h(e)) };
}

function connectFake(s: HerdStore) {
  const made: FakeWs[] = [];
  const dispose = s.connect(() => {
    const w = new FakeWs();
    made.push(w);
    return w as unknown as WebSocket;
  });
  return { made, dispose };
}

afterEach(() => {
  delete (globalThis as unknown as { document?: unknown }).document;
  delete (globalThis as unknown as { window?: unknown }).window;
  vi.useRealTimers();
});

test("reconnects after the socket drops while the tab is open", () => {
  vi.useFakeTimers();
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  expect(s.connected).toBe(true);
  made[0].close(); // socket dies → schedules 1s backoff
  expect(s.connected).toBe(false);
  vi.advanceTimersByTime(1000);
  expect(made.length).toBe(2); // backoff reopened
  dispose();
});

test("reconnectDelay: full jitter over a doubling window capped at 30s", () => {
  const max = () => 0.999999;
  expect([0, 1, 2, 3, 4, 5, 6, 10].map((a) => reconnectDelay(a, max))).toEqual([
    1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
  ]);
  expect(reconnectDelay(3, () => 0)).toBe(0);
});

test("repeated failed reconnects back off; only a socket that stayed open resets it", () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.999999);
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].close(); // never opened → attempt 0: ≤1s
  vi.advanceTimersByTime(1_000);
  expect(made.length).toBe(2);
  made[1].accept(); // flapping: opens, then dies at once — must NOT reset
  made[1].close(); // attempt 1: ≤2s — not yet at 1s
  vi.advanceTimersByTime(1_000);
  expect(made.length).toBe(2);
  vi.advanceTimersByTime(1_000);
  expect(made.length).toBe(3);
  made[2].accept();
  vi.advanceTimersByTime(10_000); // stayed open → link recovered
  made[2].close();
  vi.advanceTimersByTime(1_000);
  expect(made.length).toBe(4);
  vi.restoreAllMocks();
  dispose();
});

test("tab return reconnects a dropped socket immediately, cancelling the frozen backoff", () => {
  vi.useFakeTimers();
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].close(); // onclose schedules backoff (frozen on a real device)
  dom.fire("d:", "visibilitychange"); // tab returns → reopen now
  expect(made.length).toBe(2);
  made[1].accept(); // else the 4s connect timeout would legitimately retry it
  vi.advanceTimersByTime(5000); // the cancelled backoff must NOT spawn a 3rd socket
  expect(made.length).toBe(2);
  dispose();
});

test("tab return on a socket still stuck CONNECTING reopens it (frozen handshake)", () => {
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  // never accept() → readyState stays 0 (CONNECTING), as after a mid-handshake freeze
  dom.fire("d:", "visibilitychange");
  expect(made.length).toBe(2); // stale CONNECTING socket is not left alone
  dispose();
});

test("connectionEpoch counts every opened socket — incl. a replacement after a silent kill (no onclose)", () => {
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  expect(s.connectionEpoch).toBe(0);
  made[0].accept();
  expect(s.connectionEpoch).toBe(1); // initial page-load connect
  // Mobile freeze kills the socket WITHOUT firing onclose: `connected` never flips
  // false, so a connected false→true edge-watcher would miss the replacement —
  // this is exactly why the resync trigger anchors on the epoch instead.
  made[0].readyState = 3;
  dom.fire("d:", "visibilitychange"); // tab returns → replacement socket
  expect(made.length).toBe(2);
  expect(s.connected).toBe(true); // never observed the drop
  made[1].accept();
  expect(s.connectionEpoch).toBe(2); // replacement open still advances the epoch
  dispose();
});

test("pageshow(persisted) reconnects a dropped socket (iOS bfcache restore)", () => {
  vi.useFakeTimers();
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].close();
  dom.fire("w:", "pageshow", { persisted: true });
  expect(made.length).toBe(2);
  made[1].accept(); // else the 4s connect timeout would legitimately retry it
  vi.advanceTimersByTime(5000); // cancelled backoff must not spawn a 3rd
  expect(made.length).toBe(2);
  dispose();
});

test("dispose during a pending backoff stops the reconnect", () => {
  vi.useFakeTimers();
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].close(); // schedules the 1s backoff
  dispose(); // must clear the pending timer
  vi.advanceTimersByTime(5000);
  expect(made.length).toBe(1);
});

test("tab return on a live socket reports presence instead of reconnecting", () => {
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].sent.length = 0;
  dom.fire("d:", "visibilitychange");
  expect(made.length).toBe(1); // healthy socket left alone
  expect(made[0].sent.some((m) => m.includes("presence"))).toBe(true);
  dispose();
});

test("dispose stops the reconnect loop", () => {
  vi.useFakeTimers();
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  dispose(); // closes the socket; stopped flag must suppress the reconnect
  vi.advanceTimersByTime(5000);
  expect(made.length).toBe(1);
});

test("tab return resets the backoff: a failed wake attempt retries within 1s, not the grown delay", () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.999999);
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  // Pre-freeze outage: four failed attempts grow the backoff to 16s.
  for (const wait of [1_000, 2_000, 4_000, 8_000]) {
    made[made.length - 1].close();
    vi.advanceTimersByTime(wait);
  }
  expect(made.length).toBe(5);
  dom.fire("d:", "visibilitychange"); // operator returns → reopen now
  expect(made.length).toBe(6);
  made[5].close(); // network not back yet on resume
  vi.advanceTimersByTime(1_000);
  expect(made.length).toBe(7);
  vi.restoreAllMocks();
  dispose();
});

test("a socket stuck CONNECTING past 4s is abandoned and retried; an open one is kept", () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0.999999);
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  vi.advanceTimersByTime(3_999);
  expect(made[0].readyState).toBe(0);
  vi.advanceTimersByTime(1);
  expect(made[0].readyState).toBe(3); // dead handshake given up
  vi.advanceTimersByTime(1_000);
  expect(made.length).toBe(2); // backoff retry
  made[1].accept();
  vi.advanceTimersByTime(10_000);
  expect(made[1].readyState).toBe(1);
  expect(made.length).toBe(2);
  vi.restoreAllMocks();
  dispose();
});

test("connectTimeout doubles per failure from 4s to a 30s cap", () => {
  expect([0, 1, 2, 3, 10].map(connectTimeout)).toEqual([4_000, 8_000, 16_000, 30_000, 30_000]);
});

test("the connect timeout widens after a timed-out attempt, so a slow handshake still lands", () => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(0);
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  vi.advanceTimersByTime(4_000); // attempt 0 times out at 4s
  vi.advanceTimersByTime(1); // backoff (jitter 0) → retry
  expect(made.length).toBe(2);
  vi.advanceTimersByTime(7_998); // attempt 1 gets 8s
  expect(made[1].readyState).toBe(0);
  made[1].accept();
  expect(s.connected).toBe(true);
  vi.restoreAllMocks();
  dispose();
});

test("a superseded socket's connect timeout never closes its replacement", () => {
  vi.useFakeTimers();
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  vi.advanceTimersByTime(2_000);
  dom.fire("d:", "visibilitychange"); // replaces the CONNECTING socket
  expect(made.length).toBe(2);
  vi.advanceTimersByTime(2_500); // past the first socket's 4s deadline
  expect(made[1].readyState).toBe(0);
  expect(made.length).toBe(2);
  dispose();
});

test("focus reconnects a dropped socket at once; on a live socket it only reports presence", () => {
  vi.useFakeTimers();
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].close(); // backoff pending
  dom.fire("w:", "focus"); // focus-only return (no visibilitychange)
  expect(made.length).toBe(2);
  made[1].accept();
  made[1].sent.length = 0;
  dom.fire("w:", "focus");
  expect(made.length).toBe(2);
  expect(made[1].sent.some((m) => m.includes("presence"))).toBe(true);
  dispose();
});

// ---- offline state (grace + browser online/offline) ----

test("offline: a socket that never opens reads offline after the 3s grace", () => {
  vi.useFakeTimers({ now: 1_000 });
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { dispose } = connectFake(s);
  vi.advanceTimersByTime(2_999);
  expect(s.offline).toBe(false);
  vi.advanceTimersByTime(1);
  expect(s.offline).toBe(true);
  expect(s.offlineSince).toBe(1_000); // never live: since connect start
  dispose();
});

test("offline: a drop that reconnects within the grace never shows", () => {
  vi.useFakeTimers();
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].close();
  vi.advanceTimersByTime(1_000); // backoff reopens
  made[1].accept();
  vi.advanceTimersByTime(10_000);
  expect(s.offline).toBe(false);
  dispose();
});

test("offline: a dropped socket reads offline 3s after close, since the close, until onopen", () => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(Math, "random").mockReturnValue(0.999999);
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  vi.advanceTimersByTime(20_000);
  made[0].close(); // at t=20s
  vi.advanceTimersByTime(1_000);
  made[1].close(); // backoff reopen fails too
  expect(s.offline).toBe(false); // still inside the grace
  vi.advanceTimersByTime(2_000);
  expect(s.offline).toBe(true);
  expect(s.offlineSince).toBe(20_000);
  vi.advanceTimersByTime(2_000);
  made[2].accept();
  expect(s.offline).toBe(false);
  expect(s.offlineSince).toBeNull();
  vi.restoreAllMocks();
  dispose();
});

test("offline: the browser offline event shows at once; online clears it on a surviving socket", () => {
  vi.useFakeTimers({ now: 5_000 });
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  dom.fire("w:", "offline");
  expect(s.offline).toBe(true);
  expect(s.offlineSince).toBe(5_000);
  dom.fire("w:", "online"); // socket survived the blip: no new onopen
  expect(s.offline).toBe(false);
  expect(s.offlineSince).toBeNull();
  expect(made.length).toBe(1); // live socket left alone
  dispose();
});

test("offline: the browser online event reconnects a dropped socket at once", () => {
  vi.useFakeTimers();
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].close(); // backoff pending
  dom.fire("w:", "online");
  expect(made.length).toBe(2);
  dispose();
});

test("reconnectNow replaces even an open socket (browser offline, socket not yet dead)", () => {
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  dom.fire("w:", "offline");
  s.reconnectNow();
  expect(made.length).toBe(2);
  made[1].close(); // the attempt fails
  expect(s.offline).toBe(true);
  dispose();
});

// ---- reconnecting → unreachable ----

test("unreachable: 15s of reconnecting after the grace, cleared by onopen", () => {
  vi.useFakeTimers();
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].close();
  vi.advanceTimersByTime(3_000);
  expect(s.offline).toBe(true);
  expect(s.unreachable).toBe(false); // reconnecting
  vi.advanceTimersByTime(14_999);
  expect(s.unreachable).toBe(false);
  vi.advanceTimersByTime(1);
  expect(s.unreachable).toBe(true);
  made.at(-1)!.close(); // whatever attempt is in flight fails; backoff opens the next
  vi.advanceTimersByTime(30_000);
  made.at(-1)!.accept();
  expect(s.offline).toBe(false);
  expect(s.unreachable).toBe(false);
  dispose();
});

test("unreachable: the browser offline event starts the 15s window at once", () => {
  vi.useFakeTimers();
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  dom.fire("w:", "offline");
  expect(s.offline).toBe(true);
  vi.advanceTimersByTime(14_999);
  expect(s.unreachable).toBe(false);
  vi.advanceTimersByTime(1);
  expect(s.unreachable).toBe(true);
  dispose();
});

test("unreachable: a wake on a dead socket goes back to reconnecting with a full window", () => {
  vi.useFakeTimers();
  const dom = stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].close();
  vi.advanceTimersByTime(18_000);
  expect(s.unreachable).toBe(true);
  dom.fire("w:", "focus");
  expect(s.offline).toBe(true);
  expect(s.unreachable).toBe(false);
  vi.advanceTimersByTime(14_999);
  expect(s.unreachable).toBe(false);
  vi.advanceTimersByTime(1);
  expect(s.unreachable).toBe(true);
  dispose();
});

test("unreachable: reconnectNow goes back to reconnecting and retries on the fast timeout", () => {
  vi.useFakeTimers();
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].close();
  vi.advanceTimersByTime(60_000); // long outage: backoff and connect timeout grew
  expect(s.unreachable).toBe(true);
  s.reconnectNow();
  expect(s.unreachable).toBe(false);
  const attempt = made.at(-1)!;
  vi.advanceTimersByTime(connectTimeout(0) - 1);
  expect(attempt.readyState).toBe(0);
  vi.advanceTimersByTime(1);
  expect(attempt.readyState).toBe(3); // given up after 4s, not the grown timeout
  dispose();
});

test("unreachable: after recovery the next outage starts reconnecting again", () => {
  vi.useFakeTimers();
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].close();
  vi.advanceTimersByTime(18_000);
  expect(s.unreachable).toBe(true);
  s.reconnectNow();
  made.at(-1)!.accept();
  vi.advanceTimersByTime(20_000);
  made.at(-1)!.close();
  vi.advanceTimersByTime(3_000);
  expect(s.offline).toBe(true);
  expect(s.unreachable).toBe(false);
  dispose();
});

test("reconnectNow reopens a closed socket and is a no-op after dispose", () => {
  vi.useFakeTimers();
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  made[0].close();
  s.reconnectNow();
  expect(made.length).toBe(2);
  dispose();
  s.reconnectNow();
  expect(made.length).toBe(2);
});

test("dispose clears the grace timer", () => {
  vi.useFakeTimers();
  stubDom({ visibilityState: "visible" });
  const s = new HerdStore();
  const { dispose } = connectFake(s);
  dispose();
  vi.advanceTimersByTime(5_000);
  expect(s.offline).toBe(false);
});

// ── drain state ────────────────────────────────────────────────────────────

test("setDrain hydrates the drain map from a list", () => {
  const s = new HerdStore();
  s.setDrain([DRAIN]);
  expect(s.drain["/r"]?.queued).toBe(2);
});

test("repo-bootstrap:update re-reads that repo's bootstrap view (#3112)", () => {
  const refresh = vi.spyOn(repoBootstrap, "refresh").mockImplementation(() => {});
  new HerdStore().apply({ event: "repo-bootstrap:update", data: { repoPath: "/r" } });
  expect(refresh).toHaveBeenCalledWith("/r");
  refresh.mockRestore();
});

test("schedules:changed re-reads that repo's schedules (#3469)", () => {
  const refresh = vi.spyOn(schedules, "refresh").mockImplementation(() => {});
  new HerdStore().apply({ event: "schedules:changed", data: { repoPath: "/r" } });
  expect(refresh).toHaveBeenCalledWith("/r");
  refresh.mockRestore();
});

test("drain:status merges into the drain map", () => {
  const s = new HerdStore();
  s.apply({ event: "drain:status", data: DRAIN });
  expect(s.drain["/r"]?.inFlight).toBe(1);
});

test("drain:status overwrites a previous entry for the same repoPath", () => {
  const s = new HerdStore();
  s.setDrain([DRAIN]);
  s.apply({ event: "drain:status", data: { ...DRAIN, queued: 0, inFlight: 0 } });
  expect(s.drain["/r"]?.queued).toBe(0);
});

// ── session:activity ───────────────────────────────────────────────────────

const ACTIVITY: SessionActivity = {
  lastActivityTs: 1000,
  summary: "edited poller.ts",
  recentTs: [1000],
  recentErrTs: [],
};

test("status events wake rested animations; high-frequency activity does not (#3035)", () => {
  const wake = vi.spyOn(motionSettle, "wake");
  try {
    const s = new HerdStore();
    s.apply({ event: "session:activity", data: { id: "s1", activity: ACTIVITY } });
    expect(wake).not.toHaveBeenCalled();
    s.setAll([session("s1")]);
    s.apply({ event: "session:status", data: { id: "s1", status: "running" } });
    expect(wake).toHaveBeenCalledTimes(1);
  } finally {
    wake.mockRestore();
  }
});

test("session:activity populates the activity map for that session", () => {
  const s = new HerdStore();
  s.apply({ event: "session:activity", data: { id: "s1", activity: ACTIVITY } });
  expect(s.activity["s1"]?.lastActivityTs).toBe(1000);
  expect(s.activity["s1"]?.summary).toBe("edited poller.ts");
});

test("session:activity replaces an existing entry (latest wins)", () => {
  const s = new HerdStore();
  s.apply({ event: "session:activity", data: { id: "s1", activity: ACTIVITY } });
  const updated: SessionActivity = {
    lastActivityTs: 2000,
    summary: "$ bun test",
    recentTs: [2000],
    recentErrTs: [],
  };
  s.apply({ event: "session:activity", data: { id: "s1", activity: updated } });
  expect(s.activity["s1"]?.lastActivityTs).toBe(2000);
  expect(s.activity["s1"]?.summary).toBe("$ bun test");
});

test("session:critic-activity routes to the reviews store", async () => {
  const { reviews } = await import("./reviews.svelte");
  reviews.activity = {};
  const s = new HerdStore();
  s.apply({ event: "session:critic-activity", data: { id: "s1", summary: "$ git diff" } });
  expect(reviews.activityFor("s1")).toBe("$ git diff");
});

test("session:plangate-activity routes to the plan-gates store feed", async () => {
  const { planGates } = await import("./reviews.svelte");
  planGates.activity = {};
  planGates.reviewing = {};
  const s = new HerdStore();
  s.apply({ event: "session:plangate-activity", data: { id: "s1", summary: "read plan" } });
  expect(planGates.activityFeed("s1")).toEqual(["read plan"]);
});

test("session:plangate-reviewing false clears the plan-gate activity feed", async () => {
  const { planGates } = await import("./reviews.svelte");
  planGates.activity = {};
  planGates.reviewing = {};
  const s = new HerdStore();
  s.apply({ event: "session:plangate-reviewing", data: { id: "s1", reviewing: true } });
  s.apply({ event: "session:plangate-activity", data: { id: "s1", summary: "read plan" } });
  expect(planGates.activityFeed("s1")).toEqual(["read plan"]);
  s.apply({ event: "session:plangate-reviewing", data: { id: "s1", reviewing: false } });
  expect(planGates.activityFeed("s1")).toEqual([]);
});

test("session:reviewing false clears the critic activity feed", async () => {
  const { reviews } = await import("./reviews.svelte");
  reviews.activity = {};
  reviews.reviewing = {};
  reviews.reviewerEnv = {};
  const s = new HerdStore();
  s.apply({
    event: "session:reviewing",
    data: {
      id: "s1",
      reviewing: true,
      env: { provider: "codex", model: "gpt-5.5", effort: "high" },
    },
  });
  expect(reviews.reviewerEnvFor("s1")).toEqual({
    provider: "codex",
    model: "gpt-5.5",
    effort: "high",
  });
  s.apply({ event: "session:critic-activity", data: { id: "s1", summary: "$ git diff" } });
  expect(reviews.activityFeed("s1")).toEqual(["$ git diff"]);
  s.apply({ event: "session:reviewing", data: { id: "s1", reviewing: false } });
  expect(reviews.activityFeed("s1")).toEqual([]);
  expect(reviews.reviewerEnvFor("s1")).toBeNull();
});

// ── session:subagents ──────────────────────────────────────────────────────

const SUBAGENTS: SubagentEntry[] = [{ agentId: "a1", agentType: "Explore", startedAt: 1000 }];

test("setSubagents seeds the roster map for bootstrap", () => {
  const s = new HerdStore();
  s.setSubagents({ s1: SUBAGENTS });
  expect(s.subagents["s1"]?.[0]?.agentId).toBe("a1");
  expect(s.subagents["s2"]).toBeUndefined();
});

test("session:subagents upserts a session's roster (latest wins)", () => {
  const s = new HerdStore();
  s.apply({ event: "session:subagents", data: { id: "s1", subagents: SUBAGENTS } });
  expect(s.subagents["s1"]).toHaveLength(1);
  expect(s.subagents["s1"]?.[0]?.agentType).toBe("Explore");
  const updated: SubagentEntry[] = [
    { agentId: "a1", agentType: "Explore", startedAt: 1000, endedAt: 2000 },
    { agentId: "a2", agentType: "Plan", startedAt: 2500 },
  ];
  s.apply({ event: "session:subagents", data: { id: "s1", subagents: updated } });
  expect(s.subagents["s1"]).toHaveLength(2);
  expect(s.subagents["s1"]?.[0]?.endedAt).toBe(2000);
  expect(s.subagents["s1"]?.[1]?.agentId).toBe("a2");
});

test("session:archived drops the subagents entry for that session", () => {
  const s = new HerdStore();
  s.setAll([session("s1")]);
  s.apply({ event: "session:subagents", data: { id: "s1", subagents: SUBAGENTS } });
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(s.subagents["s1"]).toBeUndefined();
});

// ── session:artifacts (#3875) ──────────────────────────────────────────────

test("session:artifacts replaces the session's list and leaves other fields alone", () => {
  const s = new HerdStore();
  s.setAll([session("s1")]);
  const artifacts: SessionArtifact[] = [
    {
      url: "https://claude.ai/artifact/GEQx5QVP82WzdTBfcxx313",
      title: "Canvas",
      versions: 2,
      firstSeenAt: 1,
      updatedAt: 2,
      toolUseId: null,
    },
  ];
  s.apply({ event: "session:artifacts", data: { id: "s1", artifacts } });
  expect(s.byId("s1")?.artifacts).toEqual(artifacts);
  expect(s.byId("s1")?.name).toBe(session("s1").name);
  s.apply({ event: "session:artifacts", data: { id: "s1", artifacts: [] } });
  expect(s.byId("s1")?.artifacts).toEqual([]);
  s.apply({ event: "session:artifacts", data: { id: "nope", artifacts } });
  expect(s.byId("nope")).toBeUndefined();
});

// ── session:claude-alive ───────────────────────────────────────────────────

test("setClaudeAlive folds the boolean bootstrap into the 3-state liveness map", () => {
  const s = new HerdStore();
  s.setClaudeAlive({ s1: true, s2: false });
  expect(s.claudeAlive["s1"]).toBe("alive");
  expect(s.claudeAlive["s2"]).toBe("husk");
});

test("setClaudeAlive upgrades bootstrapped stranded ids so a reloading client keeps the banner", () => {
  const s = new HerdStore();
  // s2/s3 are husks on the boolean snapshot; /api/stranded says s3 is actually a restart-strand
  s.setClaudeAlive({ s1: true, s2: false, s3: false }, ["s3"]);
  expect(s.claudeAlive["s1"]).toBe("alive");
  expect(s.claudeAlive["s2"]).toBe("husk");
  expect(s.claudeAlive["s3"]).toBe("stranded");
  expect(s.strandedCount).toBe(1); // banner/framing reconstructed without waiting for a flip
});

test("session:claude-alive prefers `liveness`, falling back to the boolean", () => {
  const s = new HerdStore();
  s.apply({
    event: "session:claude-alive",
    data: { id: "s1", claudeAlive: true, liveness: "alive" },
  });
  expect(s.claudeAlive["s1"]).toBe("alive");
  s.apply({
    event: "session:claude-alive",
    data: { id: "s1", claudeAlive: false, liveness: "stranded" },
  });
  expect(s.claudeAlive["s1"]).toBe("stranded");
  // old server (no `liveness`) → derive from the boolean
  s.apply({ event: "session:claude-alive", data: { id: "s1", claudeAlive: false } });
  expect(s.claudeAlive["s1"]).toBe("husk");
});

test("the sticky mass-strand toast is dismissed once the stranded set drains (auto-revive heal)", () => {
  const s = new HerdStore();
  toasts.items = [];
  // two sessions strand → the server raises the sticky banner toast
  s.apply({
    event: "session:claude-alive",
    data: { id: "x1", claudeAlive: false, liveness: "stranded" },
  });
  s.apply({
    event: "session:claude-alive",
    data: { id: "x2", claudeAlive: false, liveness: "stranded" },
  });
  s.apply({ event: "app:sessions-stranded", data: { count: 2 } });
  expect(toasts.items.some((t) => t.key === "sessions-stranded")).toBe(true);
  // one heals — still stranded, banner stays
  s.apply({
    event: "session:claude-alive",
    data: { id: "x1", claudeAlive: true, liveness: "alive" },
  });
  expect(toasts.items.some((t) => t.key === "sessions-stranded")).toBe(true);
  // last one heals → set empty → banner dismissed
  s.apply({
    event: "session:claude-alive",
    data: { id: "x2", claudeAlive: true, liveness: "alive" },
  });
  expect(toasts.items.some((t) => t.key === "sessions-stranded")).toBe(false);
  toasts.items = [];
});

test("session:archived drops the claude-alive entry for that session", () => {
  const s = new HerdStore();
  s.setAll([session("s1")]);
  s.apply({
    event: "session:claude-alive",
    data: { id: "s1", claudeAlive: true, liveness: "alive" },
  });
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(s.claudeAlive["s1"]).toBeUndefined();
});

// ── session:working-blocked ────────────────────────────────────────────────

test("setWorkingBlocked seeds the flag map for bootstrap", () => {
  const s = new HerdStore();
  s.setWorkingBlocked({ s1: true });
  expect(s.workingBlocked["s1"]).toBe(true);
  expect(s.workingBlocked["s2"]).toBeUndefined();
});

test("session:working-blocked sets the flag; working=false drops the key", () => {
  const s = new HerdStore();
  s.apply({ event: "session:working-blocked", data: { id: "s1", working: true } });
  expect(s.workingBlocked["s1"]).toBe(true);
  s.apply({ event: "session:working-blocked", data: { id: "s1", working: false } });
  // false DROPS the entry (keeps the map small) — absent, not stored-false
  expect("s1" in s.workingBlocked).toBe(false);
});

test("session:archived drops the working-blocked entry for that session", () => {
  const s = new HerdStore();
  s.setAll([session("s1")]);
  s.apply({ event: "session:working-blocked", data: { id: "s1", working: true } });
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(s.workingBlocked["s1"]).toBeUndefined();
});

// ── session:preview ────────────────────────────────────────────────────────

test("setPreview seeds the preview map for bootstrap", () => {
  const s = new HerdStore();
  s.setPreview({ s1: 8001, s2: null });
  expect(s.preview["s1"]).toBe(8001);
  expect(s.preview["s2"]).toBeNull();
});

test("session:preview sets the port for that session", () => {
  const s = new HerdStore();
  s.apply({ event: "session:preview", data: { id: "s1", previewPort: 8002 } });
  expect(s.preview["s1"]).toBe(8002);
});

test("session:preview replaces an existing port (latest wins)", () => {
  const s = new HerdStore();
  s.apply({ event: "session:preview", data: { id: "s1", previewPort: 8001 } });
  s.apply({ event: "session:preview", data: { id: "s1", previewPort: 8005 } });
  expect(s.preview["s1"]).toBe(8005);
});

test("session:preview with a null port drops the entry (listener torn down)", () => {
  const s = new HerdStore();
  s.apply({ event: "session:preview", data: { id: "s1", previewPort: 8001 } });
  expect(s.preview["s1"]).toBe(8001);
  s.apply({ event: "session:preview", data: { id: "s1", previewPort: null } });
  expect(s.preview["s1"]).toBeUndefined();
});

test("session:archived drops the preview entry for that session", () => {
  const s = new HerdStore();
  s.setAll([session("s1")]);
  s.apply({ event: "session:preview", data: { id: "s1", previewPort: 8001 } });
  expect(s.preview["s1"]).toBe(8001);
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(s.preview["s1"]).toBeUndefined();
});

// ── session:preview-serve ──────────────────────────────────────────────────

test("setPreviewServe seeds the previewServe map for bootstrap", () => {
  const s = new HerdStore();
  s.setPreviewServe({ s1: "ok", s2: "failed" });
  expect(s.previewServe["s1"]).toBe("ok");
  expect(s.previewServe["s2"]).toBe("failed");
});

test("session:preview-serve with 'failed' sets the entry", () => {
  const s = new HerdStore();
  s.apply({ event: "session:preview-serve", data: { id: "s1", serve: "failed" } });
  expect(s.previewServe["s1"]).toBe("failed");
});

test("session:preview-serve with 'ok' sets the entry", () => {
  const s = new HerdStore();
  s.apply({ event: "session:preview-serve", data: { id: "s1", serve: "ok" } });
  expect(s.previewServe["s1"]).toBe("ok");
});

test("session:preview-serve with null drops the entry", () => {
  const s = new HerdStore();
  s.apply({ event: "session:preview-serve", data: { id: "s1", serve: "failed" } });
  expect(s.previewServe["s1"]).toBe("failed");
  s.apply({ event: "session:preview-serve", data: { id: "s1", serve: null } });
  expect(s.previewServe["s1"]).toBeUndefined();
});

test("session:archived drops the previewServe entry for that session", () => {
  const s = new HerdStore();
  s.setAll([session("s1")]);
  s.apply({ event: "session:preview-serve", data: { id: "s1", serve: "failed" } });
  expect(s.previewServe["s1"]).toBe("failed");
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(s.previewServe["s1"]).toBeUndefined();
});

test("session:merging sets and clears the mark", () => {
  const s = new HerdStore();
  s.setAll([session("s1"), session("s2")]);
  s.apply({ event: "session:merging", data: { id: "s1", since: 111, trainId: "train-1" } });
  expect(s.byId("s1")?.mergingSince).toBe(111);
  expect(s.byId("s1")?.mergingTrainId).toBe("train-1"); // trainId carried live, not left null
  expect(s.byId("s2")?.mergingSince).toBeNull(); // other sessions untouched
  s.apply({ event: "session:merging", data: { id: "s1", since: null, trainId: null } });
  expect(s.byId("s1")?.mergingSince).toBeNull();
  expect(s.byId("s1")?.mergingTrainId).toBeNull();
});

test("session:archived drops the activity entry for that session", () => {
  const s = new HerdStore();
  s.setAll([session("s1")]);
  s.apply({ event: "session:activity", data: { id: "s1", activity: ACTIVITY } });
  expect(s.activity["s1"]).toBeDefined();
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(s.activity["s1"]).toBeUndefined();
});

// ── automerge state ────────────────────────────────────────────────────────

const AUTOMERGE_STATUS: AutoMergeStatus = {
  repoPath: "/r",
  enabled: true,
  state: "merging",
  detail: "TASK-01",
  sessionId: "s1",
};

test("setAutoMerge hydrates the automerge map from a list", () => {
  const s = new HerdStore();
  s.setAutoMerge([AUTOMERGE_STATUS]);
  expect(s.autoMerge["/r"]?.state).toBe("merging");
  expect(s.autoMerge["/r"]?.detail).toBe("TASK-01");
});

test("automerge:status merges into the automerge map", () => {
  const s = new HerdStore();
  s.apply({ event: "automerge:status", data: AUTOMERGE_STATUS });
  expect(s.autoMerge["/r"]?.enabled).toBe(true);
  expect(s.autoMerge["/r"]?.state).toBe("merging");
});

test("automerge:status overwrites a previous entry for the same repoPath", () => {
  const s = new HerdStore();
  s.setAutoMerge([AUTOMERGE_STATUS]);
  s.apply({ event: "automerge:status", data: { ...AUTOMERGE_STATUS, state: null, detail: null } });
  expect(s.autoMerge["/r"]?.state).toBeNull();
});

test("session:automerge updates the matching session's autoMergeEnabled", () => {
  const s = new HerdStore();
  s.setAll([session("s1"), session("s2")]);
  s.apply({ event: "session:automerge", data: { id: "s1", enabled: true } });
  expect(s.byId("s1")?.autoMergeEnabled).toBe(true);
  expect(s.byId("s2")?.autoMergeEnabled).toBeNull(); // other sessions untouched
  // null = inherit repo default
  s.apply({ event: "session:automerge", data: { id: "s1", enabled: null } });
  expect(s.byId("s1")?.autoMergeEnabled).toBeNull();
});

// ---- build queue ----

const QUEUE: BuildQueue = {
  sessionId: "s1",
  approved: false,
  steps: [
    { id: "step-1", title: "Install deps", status: "pending", position: 0 },
    { id: "step-2", title: "Run tests", status: "pending", position: 1 },
  ],
};

test("queue:update event populates buildQueues by sessionId", () => {
  const s = new HerdStore();
  s.apply({ event: "queue:update", data: QUEUE });
  expect(s.buildQueues["s1"]).toEqual(QUEUE);
});

test("queue:update replaces an existing entry immutably", () => {
  const s = new HerdStore();
  s.apply({ event: "queue:update", data: QUEUE });
  const updated: BuildQueue = { ...QUEUE, approved: true };
  s.apply({ event: "queue:update", data: updated });
  expect(s.buildQueues["s1"]?.approved).toBe(true);
});

test("setBuildQueue seeds the store for bootstrap", () => {
  const s = new HerdStore();
  s.setBuildQueue(QUEUE);
  expect(s.buildQueues["s1"]).toEqual(QUEUE);
});

test("setBuildQueue does not clobber other sessions", () => {
  const s = new HerdStore();
  const other: BuildQueue = { sessionId: "s2", approved: false, steps: [] };
  s.setBuildQueue(QUEUE);
  s.setBuildQueue(other);
  expect(s.buildQueues["s1"]).toEqual(QUEUE);
  expect(s.buildQueues["s2"]).toEqual(other);
});

// ── mergetrain:landed ──────────────────────────────────────────────────────

test("mergetrain:landed enqueues a repo-keyed landed confirmation toast", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.apply({ event: "mergetrain:landed", data: { repoPath: "/repos/my-project" } });
  const t = toasts.items.find((x) => x.key === "mergetrain-landed:/repos/my-project");
  expect(t).toBeDefined();
  expect(t!.text).toContain("my-project"); // repo basename interpolated, no Update action
  expect(t!.actionLabel).toBeUndefined();
});

// ── auto-drain skip toasts ─────────────────────────────────────────────────

test("repo:untrusted-author toast names the repo", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.apply({ event: "repo:untrusted-author", data: { repoPath: "/repos/my-project", issue: 42 } });
  const t = toasts.items.find((x) => x.key === "untrusted-author-/repos/my-project-42");
  expect(t!.text).toContain("my-project#42");
});

test("repo:target-repo-unregistered toast names the repo", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.apply({
    event: "repo:target-repo-unregistered",
    data: { repoPath: "/repos/my-project", issue: 42, slug: "acme/other" },
  });
  const t = toasts.items.find((x) => x.key === "target-repo-unregistered-/repos/my-project-42");
  expect(t!.text).toContain("my-project#42");
});

// ── draftreconcile:status ──────────────────────────────────────────────────

test("draftreconcile:status promote_error raises a persistent assertive keyed toast", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.apply({
    event: "draftreconcile:status",
    data: { repoPath: "/r", sessionId: "dr-promote-1", state: "promote_error", detail: "TASK-01" },
  });
  const t = toasts.items.find((x) => x.key === "draft-reconcile:dr-promote-1");
  expect(t).toBeDefined();
  expect(t?.alert).toBe(true);
  // persistent: no auto-dismiss timer; item must still be present
  expect(toasts.items.some((x) => x.key === "draft-reconcile:dr-promote-1")).toBe(true);
});

test("draftreconcile:status enforce_error raises a persistent assertive keyed toast", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.apply({
    event: "draftreconcile:status",
    data: { repoPath: "/r", sessionId: "dr-enforce-1", state: "enforce_error", detail: "TASK-02" },
  });
  expect(toasts.items.some((x) => x.key === "draft-reconcile:dr-enforce-1" && x.alert)).toBe(true);
});

test("draftreconcile:status null clears a prior error toast for that session", () => {
  toasts.items = [];
  const s = new HerdStore();
  // first raise an error
  s.apply({
    event: "draftreconcile:status",
    data: { repoPath: "/r", sessionId: "dr-clear-1", state: "promote_error", detail: "TASK-01" },
  });
  expect(toasts.items.some((x) => x.key === "draft-reconcile:dr-clear-1")).toBe(true);
  // then clear it with success (state=null)
  s.apply({
    event: "draftreconcile:status",
    data: { repoPath: "/r", sessionId: "dr-clear-1", state: null, detail: null },
  });
  expect(toasts.items.some((x) => x.key === "draft-reconcile:dr-clear-1")).toBe(false);
});

test("session:archived clears a session's lingering draft-reconcile error toast", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.apply({
    event: "draftreconcile:status",
    data: { repoPath: "/r", sessionId: "dr-arch-1", state: "promote_error", detail: "TASK-01" },
  });
  expect(toasts.items.some((x) => x.key === "draft-reconcile:dr-arch-1")).toBe(true);
  s.apply({ event: "session:archived", data: { id: "dr-arch-1" } });
  expect(toasts.items.some((x) => x.key === "draft-reconcile:dr-arch-1")).toBe(false);
});

test("draftreconcile:status null with no prior error toast is a no-op", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.apply({
    event: "draftreconcile:status",
    data: { repoPath: "/r", sessionId: "dr-noop-1", state: null, detail: null },
  });
  expect(toasts.items.filter((x) => x.key?.startsWith("draft-reconcile:"))).toHaveLength(0);
});

// ── completed epics ───────────────────────────────────────────────────────────

function completedEpic(repoPath: string, parentIssueNumber: number): CompletedEpic {
  return {
    repoPath,
    parentIssueNumber,
    parentTitle: `Epic #${parentIssueNumber}`,
    completedAt: Date.now(),
    children: [
      {
        number: 1,
        title: "sub-issue",
        url: "https://github.com/x/y/issues/1",
        prNumber: 2,
        prUrl: "https://github.com/x/y/pull/2",
        mergedAt: Date.now(),
        integrated: true,
      },
    ],
    landingPrNumber: null,
    landingPrUrl: null,
    landingState: "pending",
    migrationPaths: [],
    migrationsAckedAt: null,
    landingConflictReworkCount: 0,
  };
}

test("epic:completed adds to completedEpics and enqueues a toast", () => {
  toasts.items = [];
  const s = new HerdStore();
  const epic = completedEpic("/r", 42);
  s.apply({ event: "epic:completed", data: epic });
  expect(s.completedEpics).toHaveLength(1);
  expect(s.completedEpics[0].parentIssueNumber).toBe(42);
  expect(toasts.items.some((t) => t.key === "epic-complete:/r#42")).toBe(true);
});

test("epic:completed with landingState=merged enqueues a landed toast (not completion)", () => {
  toasts.items = [];
  const s = new HerdStore();
  const epic = { ...completedEpic("/r", 42), landingState: "merged" as const };
  s.apply({ event: "epic:completed", data: epic });
  expect(toasts.items.some((t) => t.key === "epic-landed:/r#42")).toBe(true);
  expect(toasts.items.some((t) => t.key === "epic-complete:/r#42")).toBe(false);
});

test("epic:completed with same key replaces (no duplicates)", () => {
  const s = new HerdStore();
  const v1 = completedEpic("/r", 42);
  const v2 = { ...completedEpic("/r", 42), parentTitle: "Updated title" };
  s.apply({ event: "epic:completed", data: v1 });
  s.apply({ event: "epic:completed", data: v2 });
  expect(s.completedEpics).toHaveLength(1);
  expect(s.completedEpics[0].parentTitle).toBe("Updated title");
});

test("epic:completed for different repos/parents appends", () => {
  const s = new HerdStore();
  s.apply({ event: "epic:completed", data: completedEpic("/r", 42) });
  s.apply({ event: "epic:completed", data: completedEpic("/r", 99) });
  expect(s.completedEpics).toHaveLength(2);
});

// ── live-epic pruning ─────────────────────────────────────────────────────────
// `epics` would otherwise be append-only while +page's resync() re-fetches every
// key on each wake/socket-reopen — a long-lived tab would GET /api/epic once per
// epic EVER seen, forever. Finished epics must therefore leave the map.

function liveEpic(
  repoPath: string,
  parentIssueNumber: number,
  status: "running" | "idle",
  childStates: EpicChildState[],
): Epic {
  return {
    repoPath,
    parentIssueNumber,
    parentTitle: `Epic #${parentIssueNumber}`,
    source: "native",
    children: childStates.map((state, i) => ({
      number: 100 + i,
      title: `child ${i}`,
      url: `https://github.com/x/y/issues/${100 + i}`,
      order: i,
      body: "",
      blockedBy: [],
      state,
      sessionId: null,
      prNumber: null,
      issueClosed: state === "merged",
      claimed: false,
    })),
    warnings: [],
    run: { repoPath, parentIssueNumber, mode: "auto", status },
  };
}

test("setEpic prunes a finished epic (idle + all children merged) instead of upserting", () => {
  const s = new HerdStore();
  s.setEpic(liveEpic("/r", 42, "running", ["merged", "running"]));
  expect(s.epics["/r#42"]).toBeDefined();
  // The drain's final post-completion emit: idle run, every child merged → key drops.
  s.setEpic(liveEpic("/r", 42, "idle", ["merged", "merged"]));
  expect(s.epics["/r#42"]).toBeUndefined();
});

test("setEpic keeps an idle epic that still has unmerged children (stopped mid-run)", () => {
  const s = new HerdStore();
  s.setEpic(liveEpic("/r", 42, "idle", ["merged", "ready"]));
  expect(s.epics["/r#42"]).toBeDefined();
});

test("epic:completed drops the live epic record", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.setEpic(liveEpic("/r", 42, "running", ["merged", "running"]));
  s.setEpic(liveEpic("/other", 7, "running", ["ready"]));
  s.apply({ event: "epic:completed", data: completedEpic("/r", 42) });
  expect(s.epics["/r#42"]).toBeUndefined();
  expect(s.epics["/other#7"]).toBeDefined(); // untouched
});

test("epic:completed-cleared removes matching entry and leaves others", () => {
  const s = new HerdStore();
  s.apply({ event: "epic:completed", data: completedEpic("/r", 42) });
  s.apply({ event: "epic:completed", data: completedEpic("/r", 99) });
  s.apply({ event: "epic:completed-cleared", data: { repoPath: "/r", parentIssueNumber: 42 } });
  expect(s.completedEpics).toHaveLength(1);
  expect(s.completedEpics[0].parentIssueNumber).toBe(99);
});

test("seedCompletedEpics replaces the array", () => {
  const s = new HerdStore();
  s.apply({ event: "epic:completed", data: completedEpic("/r", 1) });
  const fresh = [completedEpic("/r", 7), completedEpic("/r", 8)];
  s.seedCompletedEpics(fresh);
  expect(s.completedEpics).toHaveLength(2);
  expect(s.completedEpics[0].parentIssueNumber).toBe(7);
});

// ── epic:landing-gate (#2858) ─────────────────────────────────────────────────

function openLanding(
  repoPath: string,
  parent: number,
  over: Partial<CompletedEpic> = {},
): CompletedEpic {
  return {
    ...completedEpic(repoPath, parent),
    landingState: "open",
    landingPrNumber: 55,
    landingPrUrl: "https://github.com/x/y/pull/55",
    ...over,
  };
}

test("epic:landing-gate replaces the row in place, keeps order, no toast", () => {
  const s = new HerdStore();
  s.seedCompletedEpics([openLanding("/g", 1), openLanding("/g", 2)]);
  toasts.items = [];
  s.apply({
    event: "epic:landing-gate",
    data: openLanding("/g", 2, { landingChecks: "success", landingReady: true }),
  });
  expect(s.completedEpics.map((e) => e.parentIssueNumber)).toEqual([1, 2]);
  expect(s.completedEpics[1].landingReady).toBe(true);
  expect(toasts.items).toHaveLength(0);
});

test("epic:landing-gate never inserts a row (a dismissed row stays gone)", () => {
  const s = new HerdStore();
  s.seedCompletedEpics([openLanding("/g", 1)]);
  s.apply({ event: "epic:landing-gate", data: openLanding("/g", 9, { landingReady: true }) });
  expect(s.completedEpics.map((e) => e.parentIssueNumber)).toEqual([1]);
});

test("epic:completed keeps the live gate of an open landing on the same PR", () => {
  const s = new HerdStore();
  s.seedCompletedEpics([
    openLanding("/g2", 3, { landingReady: true, landingChecks: "success", landingStrandedAt: 5 }),
  ]);
  s.apply({
    event: "epic:completed",
    data: openLanding("/g2", 3, { landingRebasePauseReason: "cap" }),
  });
  const row = s.completedEpics[0];
  expect(row.landingReady).toBe(true);
  expect(row.landingChecks).toBe("success");
  expect(row.landingStrandedAt).toBe(5);
  expect(row.landingRebasePauseReason).toBe("cap");
});

test("epic:completed drops the live gate when the landing PR or state changes", () => {
  const s = new HerdStore();
  s.seedCompletedEpics([openLanding("/g3", 4, { landingReady: true })]);
  s.apply({ event: "epic:completed", data: openLanding("/g3", 4, { landingPrNumber: 56 }) });
  expect(s.completedEpics[0].landingReady).toBeUndefined();
  s.seedCompletedEpics([openLanding("/g3", 4, { landingReady: true })]);
  s.apply({ event: "epic:completed", data: openLanding("/g3", 4, { landingState: "merged" }) });
  expect(s.completedEpics[0].landingReady).toBeUndefined();
});

// ── doc-agent:done ────────────────────────────────────────────────────────────
// Each test uses a unique repoPath to avoid key-dedup collisions on the shared
// toasts singleton (resetting toasts.items doesn't clear its #keyed Map).

test("doc-agent:done sets docAgentDone but fires no toast when docAgentEnabled=false", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.docAgentEnabled = false;
  s.apply({
    event: "doc-agent:done",
    data: { repoPath: "/repos/da-disabled", url: null, outcome: "nochange" },
  });
  expect(s.docAgentDone?.repoPath).toBe("/repos/da-disabled");
  expect(s.docAgentDone?.outcome).toBe("nochange");
  expect(toasts.items).toHaveLength(0);
});

test("doc-agent:done outcome=pr fires a toast with view-PR action when url present", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.docAgentEnabled = true;
  s.apply({
    event: "doc-agent:done",
    data: { repoPath: "/repos/da-pr-url", url: "https://github.com/x/y/pull/1", outcome: "pr" },
  });
  const t = toasts.items.find((x) => x.key === "doc-agent-done:/repos/da-pr-url");
  expect(t).toBeDefined();
  expect(t?.text).toContain("da-pr-url");
  expect(t?.actionLabel).toBeDefined();
});

test("doc-agent:done outcome=pr with null url fires toast without action", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.docAgentEnabled = true;
  s.apply({
    event: "doc-agent:done",
    data: { repoPath: "/repos/da-pr-nourl", url: null, outcome: "pr" },
  });
  const t = toasts.items.find((x) => x.key === "doc-agent-done:/repos/da-pr-nourl");
  expect(t).toBeDefined();
  expect(t?.actionLabel).toBeUndefined();
});

test("doc-agent:done outcome=pr with a non-http(s) url fires toast without action (CodeQL #3)", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.docAgentEnabled = true;
  s.apply({
    event: "doc-agent:done",
    // A dangerous scheme must never be wired into window.open.
    data: { repoPath: "/repos/da-pr-evil", url: "javascript:alert(1)", outcome: "pr" },
  });
  const t = toasts.items.find((x) => x.key === "doc-agent-done:/repos/da-pr-evil");
  expect(t).toBeDefined();
  expect(t?.actionLabel).toBeUndefined();
});

test("doc-agent:done outcome=observe fires keyed toast", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.docAgentEnabled = true;
  s.apply({
    event: "doc-agent:done",
    data: { repoPath: "/repos/da-observe", url: null, outcome: "observe" },
  });
  expect(toasts.items.some((x) => x.key === "doc-agent-done:/repos/da-observe")).toBe(true);
});

test("doc-agent:done outcome=nochange fires keyed toast", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.docAgentEnabled = true;
  s.apply({
    event: "doc-agent:done",
    data: { repoPath: "/repos/da-nochange", url: null, outcome: "nochange" },
  });
  expect(toasts.items.some((x) => x.key === "doc-agent-done:/repos/da-nochange")).toBe(true);
});

test("doc-agent:done outcome=error fires a 12s assertive toast keyed doc-agent-error:", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.docAgentEnabled = true;
  s.apply({
    event: "doc-agent:done",
    data: { repoPath: "/repos/da-error", url: null, outcome: "error" },
  });
  const t = toasts.items.find((x) => x.key === "doc-agent-error:/repos/da-error");
  expect(t).toBeDefined();
  expect(t?.alert).toBe(true);
  // dead-end failure → 12s auto-dismiss (durationMs drives the countdown bar)
  expect(t?.durationMs).toBe(12000);
  expect(t?.text).toContain("da-error");
});

test("doc-agent:done dedupes repeated events for the same repo (same key)", () => {
  toasts.items = [];
  const s = new HerdStore();
  s.docAgentEnabled = true;
  s.apply({
    event: "doc-agent:done",
    data: { repoPath: "/repos/da-dedup", url: null, outcome: "nochange" },
  });
  s.apply({
    event: "doc-agent:done",
    data: { repoPath: "/repos/da-dedup", url: null, outcome: "nochange" },
  });
  expect(toasts.items.filter((x) => x.key === "doc-agent-done:/repos/da-dedup")).toHaveLength(1);
});

test("setBlocks seeds the block map (incl. authUrl) for bootstrap", () => {
  const s = new HerdStore();
  const reason = {
    shape: "awaiting-input" as const,
    options: [],
    tail: ["paste callback"],
    authUrl: "https://mcp.notion.com/authorize?response_type=code&client_id=abc",
  };
  s.setBlocks({ s1: reason });
  expect(s.blocks.s1?.reason.authUrl).toBe(reason.authUrl);
  expect(s.blocks.s1?.reason.shape).toBe("awaiting-input");
});

test("session:block carries the authUrl through to the block map", () => {
  const s = new HerdStore();
  const reason = {
    shape: "awaiting-input" as const,
    options: [],
    tail: [],
    authUrl: "https://vercel.com/oauth/authorize?response_type=code&client_id=x",
  };
  s.apply({ event: "session:block", data: { id: "s1", block: reason } });
  expect(s.blocks.s1?.reason.authUrl).toBe(reason.authUrl);
  // clearing drops the entry
  s.apply({ event: "session:block", data: { id: "s1", block: null } });
  expect(s.blocks.s1).toBeUndefined();
});

// ── prototype-pollution guards (CodeQL js/remote-property-injection) ────────

test("session:status payload carrying __proto__ cannot set a Session's prototype", () => {
  const s = new HerdStore();
  s.setAll([session("s1")]);
  // A decoded WS payload CAN carry an own `__proto__` key (JSON.parse creates one), and
  // patchSession merges with Object.assign, which uses [[Set]] — so without the guard this
  // reaches the prototype setter. Driven through the WS dispatch seam, not patchSession directly.
  const evil = JSON.parse('{"id":"s1","status":"running","__proto__":{"polluted":"yes"}}');
  s.apply({ event: "session:status", data: evil });

  const target = s.sessions.find((x) => x.id === "s1")!;
  expect(Object.getPrototypeOf(target)).toBe(Object.prototype);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  expect(target.status).toBe("running"); // the legitimate part of the patch still applied
});

test("setClaudeAlive drops a hostile stranded id instead of touching the prototype", () => {
  const s = new HerdStore();
  s.setClaudeAlive({ s1: false }, ["__proto__", "constructor", "s1"]);
  expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  expect(Object.getPrototypeOf(s.claudeAlive)).toBe(Object.prototype);
  // `__proto__` is rejected outright (underscores fail the charset) — the case that matters,
  // since it is the only one of the three that can reach a prototype setter.
  expect(Object.hasOwn(s.claudeAlive, "__proto__")).toBe(false);
  // `constructor` passes the charset (pure letters) and lands as an ordinary OWN property,
  // shadowing the inherited one on this record. Harmless: the write is a plain assignment of a
  // string, no setter runs, and reads of other keys are unaffected.
  expect(Object.hasOwn(s.claudeAlive, "constructor")).toBe(true);
  expect(Object.getPrototypeOf({})).toBe(Object.prototype);
  // the legitimate id still upgrades to `stranded`
  expect(s.claudeAlive["s1"]).toBe("stranded");
});

test("drain/automerge still round-trip a real repoPath through the path-shaped guard", () => {
  // Regression: the UUID charset used for session-id maps REJECTS a filesystem path, so routing
  // these through it would silently no-op and freeze both maps in the UI with no error.
  const s = new HerdStore();
  const repoPath = "/home/u/Work/my-repo.git";
  s.apply({ event: "drain:status", data: { ...DRAIN, repoPath } });
  s.apply({ event: "automerge:status", data: { ...AUTOMERGE_STATUS, repoPath } });
  expect(s.drain[repoPath]?.inFlight).toBe(1);
  expect(s.autoMerge[repoPath]).toBeDefined();
});

test("queue:update and the bootstrap setBuildQueue are both guarded", () => {
  const s = new HerdStore();
  s.apply({ event: "queue:update", data: { ...QUEUE, sessionId: "__proto__" } });
  s.setBuildQueue({ ...QUEUE, sessionId: "__proto__" });
  expect(Object.hasOwn(s.buildQueues, "__proto__")).toBe(false);
  expect(Object.getPrototypeOf(s.buildQueues)).toBe(Object.prototype);
  // a legitimate id still lands on both paths
  s.setBuildQueue({ ...QUEUE, sessionId: "sess-1" });
  expect(s.buildQueues["sess-1"]).toBeDefined();
});

test("dropKey stays unguarded so deletion never silently fails", () => {
  // Guarding a delete could only break it: a rejected key would leave a stale entry pinned.
  const s = new HerdStore();
  s.apply({ event: "session:git", data: { id: "s1", git: GIT } });
  expect(s.git["s1"]).toBeDefined();
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(s.git["s1"]).toBeUndefined();
  // even a dangerous own key is removable, and removal touches no prototype
  const rec = JSON.parse('{"__proto__":1,"a":2}') as Record<string, number>;
  const out = dropKey(rec, "__proto__");
  expect(Object.keys(out)).toEqual(["a"]);
  expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
});

test("path-keyed writes stay enumerable, spreadable and serialisable", () => {
  // The drain/automerge maps are read by key, by spread and via JSON throughout the UI, and their
  // keys go through a different guard than the session-id maps. Pin all three access shapes so a
  // future change to setPathKey's write form can't quietly break one of them.
  const s = new HerdStore();
  const a = "/home/u/repo-one";
  const b = "/home/u/repo-two.git";
  s.apply({ event: "drain:status", data: { ...DRAIN, repoPath: a } });
  s.apply({ event: "drain:status", data: { ...DRAIN, repoPath: b } });
  expect(Object.keys(s.drain)).toEqual([a, b]);
  expect({ ...s.drain }[b]?.repoPath).toBe(b);
  expect(JSON.parse(JSON.stringify(s.drain))[a].repoPath).toBe(a);
  // and the guard still rejects the dangerous names on this path
  s.apply({ event: "drain:status", data: { ...DRAIN, repoPath: "__proto__" } });
  expect(Object.hasOwn(s.drain, "__proto__")).toBe(false);
  expect(Object.getPrototypeOf({})).toBe(Object.prototype);
});

test("SAFE_ID's allowance of constructor/prototype rests on real descriptor facts", () => {
  // safe-keys.ts documents WHY letting `constructor`/`prototype` through the charset is safe even
  // for the one [[Set]] consumer (setClaudeAlive's `folded[id] = …`). Pin those facts rather than
  // the prose: __proto__ is the only Object.prototype name backed by an accessor.
  const ctor = Object.getOwnPropertyDescriptor(Object.prototype, "constructor")!;
  expect(ctor.get).toBeUndefined();
  expect(ctor.writable).toBe(true);
  expect(Object.getOwnPropertyDescriptor(Object.prototype, "prototype")).toBeUndefined();
  expect(Object.getOwnPropertyDescriptor(Object.prototype, "__proto__")?.set).toBeTypeOf(
    "function",
  );

  // and end-to-end: a stranded id of `constructor` lands as an own prop, pollutes nothing
  const s = new HerdStore();
  s.setClaudeAlive({ s1: false }, ["constructor"]);
  expect(Object.hasOwn(s.claudeAlive, "constructor")).toBe(true);
  expect(Object.getPrototypeOf(s.claudeAlive)).toBe(Object.prototype);
  expect(Object.getPrototypeOf({})).toBe(Object.prototype);
});

test("spawn:progress lands as transient state for the New Task dialog", () => {
  const s = new HerdStore();
  expect(s.spawnProgress).toBeNull();

  s.apply({
    event: "spawn:progress",
    data: {
      spawnId: "11111111-2222-3333-4444-555555555555",
      phase: "agent",
      startedAt: 1000,
      completed: [{ phase: "base", ms: 1200 }],
    },
  });

  expect(s.spawnProgress?.phase).toBe("agent");
  expect(s.spawnProgress?.completed).toEqual([{ phase: "base", ms: 1200 }]);

  // Last one wins — there is no history to keep, only the phase now running.
  s.apply({
    event: "spawn:progress",
    data: {
      spawnId: "11111111-2222-3333-4444-555555555555",
      phase: "agent",
      startedAt: 2000,
      completed: [
        { phase: "base", ms: 1200 },
        { phase: "worktree", ms: 400 },
      ],
    },
  });
  expect(s.spawnProgress?.completed).toHaveLength(2);
});

test("session:amendments routes to the amendments store", async () => {
  const s = new HerdStore();
  s.apply({
    event: "session:amendments",
    data: {
      id: "s1",
      amendments: [
        { id: "a1", sessionId: "s1", text: "widen it", createdAt: 1000, retractedAt: null },
      ],
    },
  });
  expect(amendments.forSession("s1").map((a) => a.text)).toEqual(["widen it"]);
});

test("amendments arriving BEFORE session:new survive — relaunch emits in that order", () => {
  // `relaunch` broadcasts the copied amendments from the service; the route emits `session:new`
  // afterwards. The amendments cache is keyed by id and independent of the sessions array, so the
  // earlier event must not be lost.
  const s = new HerdStore();
  s.apply({
    event: "session:amendments",
    data: {
      id: "fresh",
      amendments: [
        { id: "a1", sessionId: "fresh", text: "carried over", createdAt: 1000, retractedAt: null },
      ],
    },
  });
  s.apply({
    event: "session:new",
    data: { id: "fresh", name: "relaunched", prompt: "do the thing" } as never,
  });
  expect(amendments.forSession("fresh").map((a) => a.text)).toEqual(["carried over"]);
});

test("archiving a session drops its amendments from the live cache", () => {
  const s = new HerdStore();
  amendments.apply({
    id: "s1",
    amendments: [
      { id: "a1", sessionId: "s1", text: "widen it", createdAt: 1000, retractedAt: null },
    ],
  });
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(amendments.forSession("s1")).toEqual([]);
});

test("session:review-feedback routes to its store; archiving drops the entry (#4126)", () => {
  const s = new HerdStore();
  const item = {
    id: "ic:1",
    kind: "ic" as const,
    author: "alice",
    isBot: false,
    body: "nit",
    createdAt: 1000,
    status: "pending" as const,
    sentAt: null,
    sentBy: null,
  };
  s.apply({
    event: "session:review-feedback",
    data: { id: "s1", pending: [item], autoPaused: false },
  });
  expect(reviewFeedback.items("s1").map((i) => i.id)).toEqual(["ic:1"]);
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect("s1" in reviewFeedback.map).toBe(false);
});

test("a mirrored session's review feedback goes to the remote map, never the local one (#4139)", () => {
  const s = new HerdStore();
  reviewFeedback.remote = {};
  const host = { instanceId: "m2", name: "B", platform: "linux" };
  const connection = { state: "connected" as const, since: 1 };
  const item = {
    id: "rc:1",
    kind: "rc" as const,
    author: "alice",
    isBot: false,
    body: "fix",
    createdAt: 1000,
    status: "pending" as const,
    sentAt: null,
    sentBy: null,
  };
  s.apply({
    event: "remote:sessions",
    data: { instanceId: "m2", sessions: [{ id: "r1", host, connection } as Session] },
  });
  s.apply({
    event: "session:review-feedback",
    data: { id: "r1", pending: [item], autoPaused: false, host, connection } as never,
  });
  expect(reviewFeedback.items("r1").map((i) => i.id)).toEqual(["rc:1"]);
  expect("r1" in reviewFeedback.map).toBe(false);
  s.apply({ event: "session:archived", data: { id: "r1", host, connection } as never });
  expect(reviewFeedback.items("r1")).toEqual([]);
});

test("terminal owner snapshots replace stale owners and lose freshness on disconnect and foreground return", () => {
  vi.useFakeTimers();
  const state = { visibilityState: "visible" as "visible" | "hidden" };
  const dom = stubDom(state);
  const s = new HerdStore();
  const { made, dispose } = connectFake(s);
  made[0].accept();
  const snapshot = (
    owners: Record<string, { kind: "pwa" | "mac-app"; platform: "ios" | "macos" }>,
  ) =>
    made
      .at(-1)!
      .onmessage?.({ data: JSON.stringify({ event: "terminal:owners", data: { owners } }) });
  expect(s.terminalOwners).toBeNull();
  snapshot({ a: { kind: "mac-app", platform: "macos" }, b: { kind: "pwa", platform: "ios" } });
  snapshot({ a: { kind: "pwa", platform: "ios" } });
  expect(s.terminalOwners).toEqual({ a: { kind: "pwa", platform: "ios" } });
  state.visibilityState = "hidden";
  dom.fire("d:", "visibilitychange");
  state.visibilityState = "visible";
  dom.fire("d:", "visibilitychange");
  expect(s.terminalOwners).toBeNull();
  snapshot({});
  expect(s.terminalOwners).toEqual({});
  made[0].close();
  expect(s.terminalOwners).toBeNull();
  vi.advanceTimersByTime(1000);
  made[1].accept();
  snapshot({ a: { kind: "mac-app", platform: "macos" } });
  expect(s.terminalOwners?.a.kind).toBe("mac-app");
  dispose();
  expect(s.terminalOwners).toBeNull();
});

test("session:login-request sets and clears a session's Login Request; archive drops it (#2882)", () => {
  const s = new HerdStore();
  const request = { id: "r1", url: "https://a.example/", reason: "x", createdAt: 1 };
  s.apply({ event: "session:login-request", data: { id: "s1", request } });
  expect(s.loginRequests.s1).toEqual(request);
  s.apply({ event: "session:login-request", data: { id: "s1", request: null } });
  expect(s.loginRequests.s1).toBeUndefined();
  s.setLoginRequests({ s1: request });
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(s.loginRequests.s1).toBeUndefined();
});

test("session:gh-permission-request sets/clears a request; archive drops it; gh-grants patches the session (#4119)", () => {
  const s = new HerdStore();
  const request = {
    id: "g1",
    permission: "workflows" as const,
    reason: "x",
    files: [".github/workflows/ci.yml"],
    createdAt: 1,
  };
  s.apply({ event: "session:gh-permission-request", data: { id: "s1", request } });
  expect(s.ghPermissionRequests.s1).toEqual(request);
  s.apply({ event: "session:gh-permission-request", data: { id: "s1", request: null } });
  expect(s.ghPermissionRequests.s1).toBeUndefined();

  s.apply({ event: "session:new", data: session("s1") });
  const ghGrants = [{ permission: "workflows" as const, grantedAt: 5, grantedBy: "operator" }];
  s.apply({ event: "session:gh-grants", data: { id: "s1", ghGrants } });
  expect(s.byId("s1")?.ghGrants).toEqual(ghGrants);
  s.apply({ event: "session:gh-grants", data: { id: "s1", ghGrants: [] } });
  expect(s.byId("s1")?.ghGrants).toEqual([]);

  s.setGhPermissionRequests({ s1: request });
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(s.ghPermissionRequests.s1).toBeUndefined();
});

test("session:shared-repo-request sets/clears a request; archive drops it; grants patch the session", () => {
  const s = new HerdStore();
  const request = { id: "r1", repo: "o/lib", reason: "x", createdAt: 1 };
  s.apply({ event: "session:shared-repo-request", data: { id: "s1", request } });
  expect(s.sharedRepoRequests.s1).toEqual(request);
  s.apply({ event: "session:shared-repo-request", data: { id: "s1", request: null } });
  expect(s.sharedRepoRequests.s1).toBeUndefined();

  s.apply({ event: "session:new", data: session("s1") });
  const sharedRepoGrants = [{ repo: "o/lib", grantedAt: 5, grantedBy: "operator" }];
  s.apply({ event: "session:shared-repo-grants", data: { id: "s1", sharedRepoGrants } });
  expect(s.byId("s1")?.sharedRepoGrants).toEqual(sharedRepoGrants);

  s.setSharedRepoRequests({ s1: request });
  s.apply({ event: "session:archived", data: { id: "s1" } });
  expect(s.sharedRepoRequests.s1).toBeUndefined();
});

test("session:postgres patches the session's postgresDb flag (#4240)", () => {
  const s = new HerdStore();
  s.apply({ event: "session:new", data: session("s1") });
  expect(s.byId("s1")?.postgresDb).toBeUndefined();
  s.apply({ event: "session:postgres", data: { id: "s1", postgresDb: true } });
  expect(s.byId("s1")?.postgresDb).toBe(true);
  s.apply({ event: "session:postgres", data: { id: "s1", postgresDb: false } });
  expect(s.byId("s1")?.postgresDb).toBe(false);
});

test("session:action-request sets and clears the assistant's Action Request; archive drops it", () => {
  const s = new HerdStore();
  const request = {
    id: "q1",
    tool: "pr_merge",
    args: { desig: "TASK-1" },
    target: "TASK-1",
    createdAt: 1,
  };
  s.apply({ event: "session:action-request", data: { id: "oa", request } });
  expect(s.actionRequests.oa).toEqual(request);
  s.apply({ event: "session:action-request", data: { id: "oa", request: null } });
  expect(s.actionRequests.oa).toBeUndefined();
  s.setActionRequests({ oa: request });
  s.apply({ event: "session:archived", data: { id: "oa" } });
  expect(s.actionRequests.oa).toBeUndefined();
});

describe("Operator Assistant row (#1446)", () => {
  const assistantRow = (id = "oa1") => ({
    ...session(id),
    desig: "TASK-90",
    operatorAssistant: true,
  });

  test("the bootstrap GET seeds the row and availability, with the reason only when unavailable", () => {
    const s = new HerdStore();
    expect(s.assistant).toBeNull();
    expect(s.assistantAvailable).toBeNull();
    s.seedAssistant({ available: true, reason: null, session: assistantRow() });
    expect(s.assistant?.id).toBe("oa1");
    expect(s.assistantAvailable).toBe(true);
    s.seedAssistant({ available: false, reason: "claude_missing", session: null });
    expect(s.assistant).toBeNull();
    expect(s.assistantAvailable).toBe(false);
    expect(s.assistantUnavailableReason).toBe("claude_missing");
    expect(s.sessions).toEqual([]);
  });

  test("operator-assistant:update replaces the row, proves availability and never joins the herd", () => {
    const s = new HerdStore();
    s.setAll([session("s1")]);
    s.setAssistantUnavailable("herdr_unreachable");
    s.apply({ event: "operator-assistant:update", data: { session: assistantRow("oa2") } });
    expect(s.assistant?.id).toBe("oa2");
    expect(s.assistantAvailable).toBe(true);
    expect(s.assistantUnavailableReason).toBeNull();
    expect(s.sessions.map((x) => x.id)).toEqual(["s1"]);
    s.apply({ event: "operator-assistant:update", data: { session: null } });
    expect(s.assistant).toBeNull();
    expect(s.assistantAvailable).toBe(true);
  });

  test("the assistant's permissions come with the bootstrap GET and every operator-assistant:update", () => {
    const s = new HerdStore();
    expect(s.assistantPermissions).toBeNull();
    const perms = {
      shell: "read",
      steer: "ask",
      start: "allow",
      sessions: "ask",
      approve: "off",
      automation: "ask",
    } as const;
    s.seedAssistant({ available: true, reason: null, session: null, permissions: perms });
    expect(s.assistantPermissions).toEqual(perms);
    s.apply({
      event: "operator-assistant:update",
      data: { session: null, permissions: { ...perms, approve: "allow" } },
    });
    expect(s.assistantPermissions?.approve).toBe("allow");
    // A frame without permissions (an older server) keeps what is known.
    s.apply({ event: "operator-assistant:update", data: { session: assistantRow() } });
    expect(s.assistantPermissions?.approve).toBe("allow");
  });

  test("per-session pushes patch the assistant by id, behind the same __proto__ guard", () => {
    const s = new HerdStore();
    s.setAll([session("s1")]);
    s.setAssistant(assistantRow());
    s.apply({ event: "session:status", data: { id: "oa1", status: "blocked" } });
    expect(s.assistant?.status).toBe("blocked");
    expect(s.byId("s1")?.status).toBe("running");
    const evil = JSON.parse('{"id":"oa1","status":"idle","__proto__":{"polluted":"yes"}}');
    s.apply({ event: "session:status", data: evil });
    expect(Object.getPrototypeOf(s.assistant)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(s.assistant?.status).toBe("idle");
  });

  test("repo assistants sit beside the global one, which stays `assistant`", () => {
    const s = new HerdStore();
    const repo = { ...assistantRow("oa-r"), assistantRepo: "/p/a", createdAt: 1 };
    const global = { ...assistantRow("oa-g"), createdAt: 9 };
    s.seedAssistant({ available: true, reason: null, session: global, sessions: [repo, global] });
    expect(s.assistants.map((x) => x.id)).toEqual(["oa-g", "oa-r"]);
    expect(s.assistant?.id).toBe("oa-g");
    // An ensure response replaces only its own scope.
    s.setAssistant({ ...repo, id: "oa-r2" });
    expect(s.assistants.map((x) => x.id)).toEqual(["oa-g", "oa-r2"]);
    // Per-session pushes reach a repo assistant too.
    s.apply({ event: "session:status", data: { id: "oa-r2", status: "blocked" } });
    expect(s.assistants[1].status).toBe("blocked");
    // The update event's list is the whole set; its `session` is only the global row.
    s.apply({ event: "operator-assistant:update", data: { session: global, sessions: [global] } });
    expect(s.assistants.map((x) => x.id)).toEqual(["oa-g"]);
    s.setAssistant(repo);
    s.dropAssistantScope("/p/a");
    expect(s.assistants.map((x) => x.id)).toEqual(["oa-g"]);
    expect(s.sessions).toEqual([]);
  });

  test("an older server's update (no list) replaces only the global row", () => {
    const s = new HerdStore();
    const repo = { ...assistantRow("oa-r"), assistantRepo: "/p/a" };
    s.setAssistants([assistantRow("oa-g"), repo]);
    s.apply({ event: "operator-assistant:update", data: { session: null } });
    expect(s.assistant).toBeNull();
    expect(s.assistants.map((x) => x.id)).toEqual(["oa-r"]);
  });

  test("archiving the assistant clears it; archiving a herd session leaves it", () => {
    const s = new HerdStore();
    s.setAll([session("s1")]);
    s.setAssistant(assistantRow());
    s.apply({ event: "session:archived", data: { id: "s1" } });
    expect(s.assistant?.id).toBe("oa1");
    s.apply({ event: "session:archived", data: { id: "oa1" } });
    expect(s.assistant).toBeNull();
  });
});

// ── sessions mirrored from connected machines (#2762) ──
const HOST = { instanceId: "m1", name: "MacBook", platform: "macos" };
const LIVE = { state: "connected" as const, since: 1 };
function mirrored(id: string, over: Partial<Session> = {}): Session {
  return { ...session(id), host: HOST, connection: LIVE, ...over };
}

test("setAll keeps mirrored sessions apart from the local ones (#2762)", () => {
  const s = new HerdStore();
  s.setAll([session("local"), mirrored("remote")]);
  expect(s.sessions.map((x) => x.id)).toEqual(["local"]);
  expect(s.remoteSessions.map((x) => x.id)).toEqual(["remote"]);
});

test("frames about mirrored sessions never reach the local sessions or a side map (#2762)", () => {
  const s = new HerdStore();
  s.setAll([session("local")]);
  const annotate = { host: HOST, connection: LIVE };
  s.apply({ event: "session:new", data: mirrored("r1") });
  s.apply({ event: "session:status", data: { id: "r1", status: "idle", ...annotate } });
  s.apply({
    event: "session:renamed",
    data: { id: "r1", name: "renamed", branch: "x", ...annotate } as never,
  });
  s.apply({ event: "session:git", data: { id: "r1", git: GIT, ...annotate } as never });
  s.apply({ event: "session:block", data: { id: "r1", block: null, ...annotate } as never });
  s.apply({ event: "session:activity", data: { id: "r1", ...annotate } as never });
  expect(s.sessions.map((x) => x.id)).toEqual(["local"]);
  expect(s.remoteSessions).toHaveLength(1);
  expect(s.remoteSessions[0]).toMatchObject({ id: "r1", status: "idle", name: "renamed" });
  expect(s.git.r1).toBeUndefined();
  expect(s.blocks.r1).toBeUndefined();
  expect(s.activity.r1).toBeUndefined();
  s.apply({ event: "session:archived", data: { id: "r1", ...annotate } as never });
  expect(s.remoteSessions).toEqual([]);
  expect(s.sessions.map((x) => x.id)).toEqual(["local"]);
});

test("a machine's preview frames bump its tick and never become a port here (#2767)", () => {
  const s = new HerdStore();
  s.setAll([session("local"), mirrored("r1")]);
  s.apply({ event: "session:preview", data: { id: "local", previewPort: 4100 } });
  const annotate = { host: HOST, connection: LIVE };
  s.apply({
    event: "session:preview",
    data: { id: "r1", previewPort: 4100, ...annotate } as never,
  });
  s.apply({
    event: "session:preview-serve",
    data: { id: "r1", serve: "ok", ...annotate } as never,
  });
  expect(s.remotePreviewTick.r1).toBe(2);
  // The machine's slot 4100 is not this server's: only the local session holds a port.
  expect(s.preview).toEqual({ local: 4100 });
  expect(s.previewServe.r1).toBeUndefined();
  expect(s.remotePreviewTick.local).toBeUndefined();
});

test("remote:sessions replaces one machine's sessions and leaves the others (#2762)", () => {
  const s = new HerdStore();
  const other = { instanceId: "m2", name: "Studio", platform: "linux" };
  s.setAll([session("local"), mirrored("a"), mirrored("b"), mirrored("c", { host: other })]);
  const offline = { state: "disconnected" as const, since: 5 };
  s.apply({
    event: "remote:sessions",
    data: { instanceId: "m1", sessions: [mirrored("b", { connection: offline })] },
  });
  expect(s.remoteSessions.map((x) => [x.id, x.connection?.state])).toEqual([
    ["c", "connected"],
    ["b", "disconnected"],
  ]);
  s.apply({ event: "remote:sessions", data: { instanceId: "m2", sessions: [] } });
  expect(s.remoteSessions.map((x) => x.id)).toEqual(["b"]);
  expect(s.sessions.map((x) => x.id)).toEqual(["local"]);
});

test("remote:epics replaces one machine's epics in place and leaves the others", () => {
  const s = new HerdStore();
  const m1 = { instanceId: "m1", name: "Linux", platform: "linux" };
  const m2 = { instanceId: "m2", name: "Studio", platform: "linux" };
  const m3 = { instanceId: "m3", name: "Mini", platform: "macos" };
  const remoteEpic = (host: typeof m1, parent: number) =>
    ({
      repoPath: "/home/u/repo",
      parentIssueNumber: parent,
      host,
      connection: { state: "connected", since: 1 },
      drain: { repoPath: "/home/u/repo", epicParent: parent },
    }) as unknown as RemoteEpic;
  s.setRemoteEpics([remoteEpic(m1, 1), remoteEpic(m1, 2), remoteEpic(m2, 3)]);
  const order = () => s.remoteEpics.map((e) => [e.host.instanceId, e.parentIssueNumber]);
  s.apply({ event: "remote:epics", data: { instanceId: "m1", epics: [remoteEpic(m1, 4)] } });
  expect(order()).toEqual([
    ["m1", 4],
    ["m2", 3],
  ]);
  s.apply({ event: "remote:epics", data: { instanceId: "m3", epics: [remoteEpic(m3, 5)] } });
  expect(order()).toEqual([
    ["m1", 4],
    ["m2", 3],
    ["m3", 5],
  ]);
  s.apply({ event: "remote:epics", data: { instanceId: "m1", epics: [] } });
  expect(order()).toEqual([
    ["m2", 3],
    ["m3", 5],
  ]);
});

test("upnext:changed dispatches an invalidation without changing other queues", async () => {
  const { upNext } = await import("./up-next.svelte");
  const changed = vi.spyOn(upNext, "changed").mockImplementation(() => {});
  try {
    new HerdStore().apply({
      event: "upnext:changed",
      data: { version: "a".repeat(64), computedAt: 1 },
    });
    expect(changed).toHaveBeenCalledOnce();
  } finally {
    changed.mockRestore();
  }
});

test("archive and restore clear a committing decommission's dim (local + mirrored)", () => {
  const s = new HerdStore();
  s.setAll([session("dc1")]);
  markDecommissioning("dc1");
  s.apply({ event: "session:archived", data: { id: "dc1" } });
  expect(isDecommissioning("dc1")).toBe(false);
  // restore brings the SAME id back
  markDecommissioning("dc1");
  s.apply({ event: "session:new", data: session("dc1") });
  expect(isDecommissioning("dc1")).toBe(false);
  expect(s.byId("dc1")).toBeDefined();

  s.apply({ event: "session:new", data: mirrored("dc2") });
  markDecommissioning("dc2");
  s.apply({
    event: "session:archived",
    data: { id: "dc2", host: HOST, connection: LIVE } as never,
  });
  expect(isDecommissioning("dc2")).toBe(false);
});

test("a heavyslot:status event keeps the last results the GET delivered", () => {
  const store = new HerdStore();
  const result = {
    sessionId: "s1",
    command: "vitest run",
    startedAt: 1,
    endedAt: 2,
    exitCode: 0,
    result: "passed" as const,
    head: "abc",
    treeHash: "t",
    stale: false,
  };
  const snap = {
    enabled: true,
    capacity: 1,
    holders: [],
    waiters: [],
    brake: { active: false, reason: null },
    pressure: {
      ramAvailableBytes: null,
      ramTotalBytes: null,
      swapUsedBytes: null,
      swapTotalBytes: null,
      memFullAvg10: null,
      memBrakeThreshold: null,
      cpuSomeAvg10: null,
    },
    memoryBySource: { agentsBytes: null, foreignBytes: null, foreignTop: [] },
    lastResults: [] as (typeof result)[],
  };
  store.setHeavySlot({ ...snap, lastResults: [result] });
  store.apply({ event: "heavyslot:status", data: { ...snap, capacity: 2 } });
  expect(store.heavySlot?.capacity).toBe(2);
  expect(store.heavySlot?.lastResults).toEqual([result]);
});

test("a machine's block frames fill remoteBlocks, never blocks; since is kept (#3842)", () => {
  vi.useFakeTimers();
  const s = new HerdStore();
  s.setAll([mirrored("r1")]);
  const annotate = { host: HOST, connection: LIVE };
  const menu = { shape: "menu", options: [], tail: [] } as BlockReason;
  s.apply({ event: "session:block", data: { id: "r1", block: menu, ...annotate } as never });
  expect(s.remoteBlocks.r1.reason).toBe(menu);
  expect(s.blocks).toEqual({});
  const since = s.remoteBlocks.r1.since;
  vi.advanceTimersByTime(5_000); // a reset would stamp the later time
  const question = {
    toolUseId: "q",
    questions: [
      {
        id: "0",
        question: "Why?",
        header: "",
        options: [],
        multiSelect: false,
        kind: "freeform" as const,
      },
    ],
  };
  const ask: BlockReason = {
    shape: "awaiting-input",
    options: [],
    tail: [],
    ask: question,
    asks: [question],
  };
  s.apply({ event: "session:block", data: { id: "r1", block: ask, ...annotate } as never });
  expect(s.remoteBlocks.r1).toEqual({ reason: ask, since });
  expect(since).toBeLessThan(Date.now());
  s.seedRemoteBlocks("m1", {});
  expect(s.remoteBlocks.r1).toBeUndefined();
  s.seedRemoteBlocks("m1", { r1: ask });
  expect(s.remoteBlocks.r1.reason.ask).toEqual(question);
  expect(s.blocks).toEqual({});
  s.apply({ event: "session:block", data: { id: "r1", block: null, ...annotate } as never });
  expect(s.remoteBlocks.r1).toBeUndefined();
});

test("remoteBlocks drops sessions that were archived or left a machine's list (#3842)", () => {
  const s = new HerdStore();
  const other = { instanceId: "m2", name: "Studio", platform: "linux" };
  s.setAll([mirrored("a"), mirrored("b"), mirrored("c", { host: other })]);
  const reason = { shape: "menu", options: [], tail: [] } as BlockReason;
  s.seedRemoteBlocks("m1", { a: reason, b: reason });
  s.seedRemoteBlocks("m2", { c: reason });
  s.apply({ event: "session:archived", data: { id: "a", host: HOST, connection: LIVE } as never });
  expect(Object.keys(s.remoteBlocks).sort()).toEqual(["b", "c"]);
  s.apply({ event: "remote:sessions", data: { instanceId: "m1", sessions: [] } });
  expect(Object.keys(s.remoteBlocks)).toEqual(["c"]);
});

test("seedRemoteBlocks replaces only that machine's entries (#3842)", () => {
  vi.useFakeTimers();
  const s = new HerdStore();
  const other = { instanceId: "m2", name: "Studio", platform: "linux" };
  s.setAll([mirrored("a"), mirrored("b"), mirrored("c", { host: other }), session("local")]);
  const r1 = { shape: "menu", options: [], tail: [] } as BlockReason;
  const r2 = { shape: "yes-no", options: [], tail: [] } as BlockReason;
  s.seedRemoteBlocks("m1", { a: r1, b: r1 });
  s.seedRemoteBlocks("m2", { c: r1 });
  const since = s.remoteBlocks.a.since;
  vi.advanceTimersByTime(5_000); // a reset would stamp the later time
  s.seedRemoteBlocks("m1", { a: r2, c: r2, local: r2, ghost: r2 });
  expect(s.remoteBlocks.a).toEqual({ reason: r2, since });
  expect(since).toBeLessThan(Date.now());
  expect(s.remoteBlocks.b).toBeUndefined();
  expect(s.remoteBlocks.c.reason).toBe(r1);
  expect(Object.keys(s.remoteBlocks).sort()).toEqual(["a", "c"]);
  expect(s.blocks).toEqual({});
});

test("usage pause events update a session and can explicitly clear it", () => {
  const s = new HerdStore();
  s.apply({ event: "session:new", data: session("pause") });
  const usagePause = {
    phase: "paused" as const,
    since: 1,
    resumeAt: 2,
    stopPct: 80,
    windows: ["week" as const],
    stopSteerSent: true,
  };
  s.apply({ event: "session:usage-pause", data: { id: "pause", usagePause } });
  expect(s.sessions.find((x) => x.id === "pause")?.usagePause).toEqual(usagePause);
  s.apply({ event: "session:usage-pause", data: { id: "pause", usagePause: null } });
  expect(s.sessions.find((x) => x.id === "pause")?.usagePause).toBeNull();
});

test("repo:leitrechner updates only the matching cached ownership view", async () => {
  const { repoConfig } = await import("./reviews.svelte");
  const store = new HerdStore();
  const repo = "/ownership-event";
  const status = {
    instanceId: "owner",
    name: "Linux",
    role: "remote",
    reachable: false,
    allowed: false,
    pauseReason: "leitrechner_unreachable",
  } as const;
  repoConfig.responses = {
    [repo]: {
      criticEnabled: true,
      sharedBrowserEnabled: true,
    } as import("./api").RepoConfigResponse,
  };
  repoConfig.sharedBrowser = { [repo]: false }; // pending local revocation
  store.apply({ event: "repo:leitrechner", data: { repoPath: repo, leitrechnerStatus: status } });
  expect(repoConfig.responses[repo].leitrechnerStatus).toEqual(status);
  expect(repoConfig.sharedBrowserOn(repo)).toBe(false);
  store.apply({
    event: "repo:leitrechner",
    data: { repoPath: "/uncached", leitrechnerStatus: status },
  });
  expect(repoConfig.responses["/uncached"]).toBeUndefined();
});

test("owner frames beat late snapshots and stay out of local plan and queue maps", async () => {
  const store = new HerdStore();
  store.setAll([mirrored("r1", { planPhase: "planning" })]);
  const plan = new RemotePlan("m1", "r1");
  store.remotePlan = plan;
  const reads = vi.fn(async (url: string) =>
    Response.json(
      url.endsWith("/queue")
        ? { sessionId: "r1", steps: [], approved: false }
        : url.includes("inflight")
          ? []
          : {},
    ),
  );
  vi.stubGlobal("fetch", reads);
  try {
    const loading = plan.load();
    const frame = { id: "r1", host: HOST, connection: LIVE };
    store.apply({ event: "session:plangate-reviewing", data: { ...frame, reviewing: true } });
    store.apply({ event: "session:review-held", data: { ...frame, kind: "plangate", held: true } });
    store.apply({ event: "session:plangate", data: { ...frame, planPhase: "executing" } });
    store.apply({
      event: "queue:update",
      data: { ...frame, ...QUEUE, sessionId: "r1", approved: true },
    });
    store.apply({
      event: "queue:update",
      data: {
        ...frame,
        ...QUEUE,
        sessionId: "r1",
        host: { ...HOST, instanceId: "other" },
      } as never,
    });
    await loading;
    expect(reads.mock.calls.map(([url]) => url)).toContain("/api/plan-gates?host=m1");
    expect(reads.mock.calls.map(([url]) => url)).toContain("/api/plan-gates/inflight?host=m1");
    expect(plan.gates.isHeld("r1")).toBe(true);
    expect(planGates.isReviewing("r1")).toBe(false);
    expect(plan.queue?.approved).toBe(true);
    expect(store.buildQueues.r1).toBeUndefined();
    expect(store.remoteSessions[0]?.planPhase).toBe("executing");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("operatorRequestIds holds every session with an open request until it is answered or archived", () => {
  const s = new HerdStore();
  const login = { id: "r1", url: "https://x.test", reason: "r", createdAt: 1 };
  const gh = { id: "r2", permission: "workflows" as const, reason: "r", files: [], createdAt: 1 };
  const repo = { id: "r3", repo: "o/n", reason: "r", createdAt: 1 };
  s.apply({ event: "session:login-request", data: { id: "a", request: login } });
  s.apply({ event: "session:gh-permission-request", data: { id: "b", request: gh } });
  s.apply({ event: "session:shared-repo-request", data: { id: "c", request: repo } });
  expect([...s.operatorRequestIds].sort()).toEqual(["a", "b", "c"]);
  s.apply({ event: "session:gh-permission-request", data: { id: "b", request: null } });
  expect([...s.operatorRequestIds].sort()).toEqual(["a", "c"]);
  s.apply({ event: "session:archived", data: { id: "a" } });
  s.apply({ event: "session:archived", data: { id: "c" } });
  expect(s.operatorRequestIds.size).toBe(0);
});
