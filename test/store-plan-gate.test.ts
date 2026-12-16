import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/store";
import type { PlanGate } from "../src/types";
import type { VisualBlock } from "../src/visual-blocks";

const g = (over: Partial<PlanGate> = {}): PlanGate => ({
  sessionId: "s1",
  planHash: "h1",
  decision: "changes_requested",
  summary: "x",
  body: "b",
  findings: ["f1"],
  round: 1,
  cap: 3,
  approved: false,
  plan: "PLAN",
  updatedAt: 1,
  ...over,
});

const base = {
  name: "repo-flatten",
  prompt: "flatten repo",
  repoPath: "/r",
  baseBranch: "main",
  branch: "shepherd/repo-flatten",
  worktreePath: "/r-wt",
  isolated: true,
  herdrSession: "default",
  herdrAgentId: "term_1",
};

test("plan_gate CRUD round-trips + snapshot", () => {
  const s = new SessionStore(":memory:");
  expect(s.getPlanGate("s1")).toBeNull();
  s.putPlanGate(g());
  expect(s.getPlanGate("s1")?.findings).toEqual(["f1"]);
  s.putPlanGate(g({ decision: "approved", approved: true, findings: [], round: 0 }));
  expect(s.getPlanGate("s1")?.approved).toBe(true);
  expect(Object.keys(s.snapshotPlanGates())).toEqual(["s1"]);
  s.dropPlanGate("s1");
  expect(s.getPlanGate("s1")).toBeNull();
});

test("plan approval identity follows the approving run, including same-text rounds", () => {
  const store = new SessionStore(":memory:");
  const gate = g({ approved: true, decision: "approved", approvedAt: 1 });
  store.putPlanGate(gate);
  expect(store.getPlanGateApproval(gate.sessionId)?.occurrence).toBe("legacy:1");
  store.putPlanGate(gate, "first");
  store.putPlanGate({ ...gate, livePlanHash: "edited" });
  expect(store.getPlanGateApproval(gate.sessionId)?.occurrence).toBe("review:first");
  store.putPlanGate({ ...gate, approved: false });
  expect(store.getPlanGateApproval(gate.sessionId)).toBeNull();
  store.putPlanGate(gate, "second");
  expect(store.getPlanGateApproval(gate.sessionId)?.occurrence).toBe("review:second");
});

test("plan_gate round-trips finalRoundPending + dismissed (legacy rows default false)", () => {
  const s = new SessionStore(":memory:");
  // A fresh in-loop gate omits both → hydrate treats absent as falsy.
  s.putPlanGate(g());
  expect(s.getPlanGate("s1")?.finalRoundPending).toBeFalsy();
  expect(s.getPlanGate("s1")?.dismissed).toBeFalsy();
  // Set both and confirm they persist.
  s.putPlanGate(g({ finalRoundPending: true, dismissed: true }));
  expect(s.getPlanGate("s1")?.finalRoundPending).toBe(true);
  expect(s.getPlanGate("s1")?.dismissed).toBe(true);
  expect(s.snapshotPlanGates().s1!.dismissed).toBe(true);
});

test("plan_gate: summaryCode round-trips (error → sentinel code, non-error → null) (#1628)", () => {
  const s = new SessionStore(":memory:");
  s.putPlanGate(
    g({
      sessionId: "err",
      decision: "error",
      summary: "",
      summaryCode: "no-verdict",
      findings: [],
      round: 0,
    }),
  );
  expect(s.getPlanGate("err")?.summaryCode).toBe("no-verdict");
  expect(s.getPlanGate("err")?.summary).toBe("");
  expect(s.snapshotPlanGates()["err"]?.summaryCode).toBe("no-verdict");
  // #2111: the refusal sentinel round-trips too — a typo'd union member would silently degrade the
  // panel to a blank summary rather than fail.
  s.putPlanGate(
    g({
      sessionId: "err",
      decision: "error",
      summary: "",
      summaryCode: "membrane-launch",
      findings: [],
      round: 0,
    }),
  );
  expect(s.getPlanGate("err")?.summaryCode).toBe("membrane-launch");
  // A non-error gate carries the reviewer's own summary and no code.
  s.putPlanGate(
    g({
      sessionId: "ok",
      decision: "approved",
      approved: true,
      summary: "looks good",
      findings: [],
      round: 0,
    }),
  );
  expect(s.getPlanGate("ok")?.summaryCode).toBeNull();
  expect(s.getPlanGate("ok")?.summary).toBe("looks good");
});

test("plan_gate: legacy-prose migration flips known error prose to the code, no-clobber + idempotent (#1628)", () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), "shepherd-pg-")), "test.db");
  {
    const s = new SessionStore(dbPath);
    // Simulate two pre-migration `error` rows (summaryCode still NULL): one bakes the EXACT known
    // English prose (must migrate), one has a different reviewer message (must NOT be clobbered).
    const db = (s as unknown as { db: { run: (sql: string) => void } }).db;
    db.run(
      `INSERT INTO plan_gates (sessionId, decision, summary, updatedAt) VALUES ('legacy','error','plan reviewer did not produce a verdict',1)`,
    );
    db.run(
      `INSERT INTO plan_gates (sessionId, decision, summary, updatedAt) VALUES ('other','error','some other reviewer message',1)`,
    );
    expect(s.getPlanGate("legacy")?.summaryCode).toBeNull(); // not migrated yet (raw insert)
  }
  // Re-open → migratePlanGateColumns re-runs the legacy-prose UPDATE.
  {
    const s = new SessionStore(dbPath);
    expect(s.getPlanGate("legacy")?.summaryCode).toBe("no-verdict"); // flipped to the code
    expect(s.getPlanGate("legacy")?.summary).toBe(""); // prose cleared
    expect(s.getPlanGate("other")?.summaryCode).toBeNull(); // untouched — no clobber
    expect(s.getPlanGate("other")?.summary).toBe("some other reviewer message");
  }
  // Idempotent: a third open changes nothing and never errors.
  {
    const s = new SessionStore(dbPath);
    expect(s.getPlanGate("legacy")?.summaryCode).toBe("no-verdict");
    expect(s.getPlanGate("other")?.summary).toBe("some other reviewer message");
  }
});

test("repo_config carries planGateEnabled default + setter", () => {
  const s = new SessionStore(":memory:");
  expect(s.getRepoConfig("/r").planGateEnabled).toBe(false);
  s.setRepoConfig("/r", { ...s.getRepoConfig("/r"), planGateEnabled: true });
  expect(s.getRepoConfig("/r").planGateEnabled).toBe(true);
});

test("created session has plan-gate defaults; setPlanPhase updates", () => {
  const s = new SessionStore(":memory:");
  const row = s.create(base);
  expect(row.planPhase).toBeNull();
  expect(row.planGateEnabled).toBeNull();
  s.setPlanPhase(row.id, "planning");
  expect(s.get(row.id)?.planPhase).toBe("planning");
});

test("putPlanGate/getPlanGate round-trips blocks with inferred flag intact", () => {
  const s = new SessionStore(":memory:");
  const blocks: VisualBlock[] = [
    {
      type: "question-form",
      id: "qf1",
      questions: [{ id: "q1", prompt: "Goal?", kind: "single", options: ["A", "B"] }],
    },
    {
      type: "data-model",
      id: "dm1",
      inferred: true,
      entities: [{ id: "e1", name: "User", fields: [{ name: "id", type: "string", pk: true }] }],
    },
  ];
  s.putPlanGate(g({ sessionId: "s-blocks", blocks }));
  const got = s.getPlanGate("s-blocks");
  expect(got?.blocks).toEqual([
    { ...blocks[0]!, id: expect.stringMatching(/^pq1-[a-f0-9]{60}$/) },
    ...blocks.slice(1),
  ]);
  // inferred flag on data-model must survive the round-trip
  const dm = got?.blocks?.find((b) => b.type === "data-model") as
    { inferred?: boolean } | undefined;
  expect(dm?.inferred).toBe(true);
});

test("snapshotPlanGates includes blocks for stored gate", () => {
  const s = new SessionStore(":memory:");
  const blocks: VisualBlock[] = [
    {
      type: "question-form",
      id: "qf2",
      questions: [{ id: "q2", prompt: "Scope?", kind: "freeform" }],
    },
  ];
  s.putPlanGate(g({ sessionId: "s-snap", blocks }));
  const snap = s.snapshotPlanGates();
  expect(snap["s-snap"]?.blocks).toEqual([
    { ...blocks[0]!, id: expect.stringMatching(/^pq1-[a-f0-9]{60}$/) },
  ]);
});

test("putPlanGate without blocks round-trips as empty array", () => {
  const s = new SessionStore(":memory:");
  // omit blocks entirely — should default to []
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { blocks: _blocks, ...rest } = g() as any;
  s.putPlanGate(rest as PlanGate);
  const got = s.getPlanGate("s1");
  expect(got?.blocks).toEqual([]);
});

test("plan_gate round-trips livePlanHash + approvedAt (legacy rows default null) (#2224)", () => {
  const s = new SessionStore(":memory:");
  // A gate written before #2224 carries neither → both hydrate as null ("never checked" / "never
  // approved"), which is how an unmigrated row must read: not edited, not re-gated.
  s.putPlanGate(g());
  expect(s.getPlanGate("s1")?.livePlanHash).toBeNull();
  expect(s.getPlanGate("s1")?.approvedAt).toBeNull();
  // An approval stamps approvedAt and points livePlanHash at the reviewed text.
  s.putPlanGate(g({ decision: "approved", approved: true, livePlanHash: "h1", approvedAt: 1_700 }));
  expect(s.getPlanGate("s1")?.livePlanHash).toBe("h1");
  expect(s.getPlanGate("s1")?.approvedAt).toBe(1_700);
  // A settle-edge drift check moves ONLY livePlanHash; the approved snapshot + stamp stand.
  s.putPlanGate(g({ decision: "approved", approved: true, livePlanHash: "h2", approvedAt: 1_700 }));
  const drifted = s.getPlanGate("s1")!;
  expect(drifted.planHash).toBe("h1");
  expect(drifted.livePlanHash).toBe("h2");
  expect(s.snapshotPlanGates().s1!.livePlanHash).toBe("h2");
  expect(s.snapshotPlanGates().s1!.approvedAt).toBe(1_700);
});

// ── #3514 plan revisions ──────────────────────────────────────────────────────

const edit = {
  id: "e1",
  kind: "replace" as const,
  section: "Approach",
  before: "old",
  after: "new",
  reason: "simpler",
};

test("an operator release round-trips, and reads as null when absent (#3518)", () => {
  const s = new SessionStore(":memory:");
  s.putPlanGate(g());
  expect(s.getPlanGate("s1")?.operatorRelease).toBeNull();
  const release = { revision: 3, fromRevision: 2, at: 42 };
  s.putPlanGate(g({ operatorRelease: release }));
  expect(s.getPlanGate("s1")?.operatorRelease).toEqual(release);
  expect(s.snapshotPlanGates().s1?.operatorRelease).toEqual(release);
  s.putPlanGate(g({ operatorRelease: null }));
  expect(s.getPlanGate("s1")?.operatorRelease).toBeNull();
});

test("recordAgentPlanRevision numbers from 1 and skips a text the latest revision holds", () => {
  const s = new SessionStore(":memory:");
  expect(s.latestPlanRevision("s1")).toBeNull();
  expect(s.recordAgentPlanRevision("s1", "h1", "PLAN 1")).toBe(1);
  expect(s.recordAgentPlanRevision("s1", "h1", "PLAN 1")).toBe(1);
  expect(s.recordAgentPlanRevision("s1", "h2", "PLAN 2")).toBe(2);
  expect(s.recordAgentPlanRevision("s2", "h1", "PLAN 1")).toBe(1); // per session
  expect(s.listPlanRevisions("s1").map((r) => [r.revision, r.author, r.planHash])).toEqual([
    [1, "agent", "h1"],
    [2, "agent", "h2"],
  ]);
});

test("recordOperatorPlanRevision records an unrecorded base first, then the operator's text", () => {
  const s = new SessionStore(":memory:");
  s.recordAgentPlanRevision("s1", "h1", "PLAN 1");
  const out = s.recordOperatorPlanRevision(
    "s1",
    { planHash: "h2", plan: "PLAN 2" },
    { planHash: "h3", plan: "PLAN 3" },
    [edit],
  );
  expect(out).toEqual({ from: 2, to: 3 });
  const latest = s.latestPlanRevision("s1")!;
  expect(latest).toMatchObject({ revision: 3, author: "operator", planHash: "h3", plan: "PLAN 3" });
  expect(latest.edits).toEqual([edit]);
  expect(s.listPlanRevisions("s1")[1]).toMatchObject({ revision: 2, author: "agent", edits: [] });
});

test("recordOperatorPlanRevision reuses a recorded base and records a comment-only edit", () => {
  const s = new SessionStore(":memory:");
  s.recordAgentPlanRevision("s1", "h1", "PLAN 1");
  const comment = { id: "c1", kind: "comment" as const, section: "", before: "PLAN", after: "" };
  expect(
    s.recordOperatorPlanRevision(
      "s1",
      { planHash: "h1", plan: "PLAN 1" },
      { planHash: "h1", plan: "PLAN 1" },
      [{ ...comment, reason: "too vague" }],
    ),
  ).toEqual({ from: 1, to: 2 });
  // The agent's next review of the same text adds nothing: the operator revision already holds it.
  expect(s.recordAgentPlanRevision("s1", "h1", "PLAN 1")).toBe(2);
});

test("dropPlanRevisions removes only that session's revisions", () => {
  const s = new SessionStore(":memory:");
  s.recordAgentPlanRevision("s1", "h1", "PLAN 1");
  s.recordAgentPlanRevision("s2", "h1", "PLAN 1");
  s.dropPlanRevisions("s1");
  expect(s.listPlanRevisions("s1")).toEqual([]);
  expect(s.listPlanRevisions("s2")).toHaveLength(1);
});

test("pruneArchivedSessions cascades to plan revisions", () => {
  const s = new SessionStore(":memory:");
  const a = s.create({ ...base, claudeSessionId: "c", model: null });
  s.recordAgentPlanRevision(a.id, "h1", "PLAN 1");
  s.archive(a.id);
  expect(s.pruneArchivedSessions({ maxAgeMs: 0, keepNewest: 0 })).toBeGreaterThan(0);
  expect(s.listPlanRevisions(a.id)).toEqual([]);
});

test("planning windows survive restart, close at execution, and start afresh on re-entry", () => {
  const path = join(mkdtempSync(join(tmpdir(), "plan-window-")), "test.db");
  const store = new SessionStore(path);
  const session = store.create({ ...base, planPhase: "planning" });
  const first = store.getPlanWindow(session.id)!;
  expect(first).toMatchObject({ startedAt: session.createdAt, endedAt: null });
  store.setPlanPhase(session.id, "planning");
  expect(store.getPlanWindow(session.id)).toEqual(first);
  store.setPlanPhase(session.id, "executing");
  const restarted = new SessionStore(path);
  expect(restarted.getPlanWindow(session.id)).toEqual({
    ...first,
    endedAt: restarted.get(session.id)!.updatedAt,
  });
  restarted.update(session.id, { planPhase: "planning" });
  expect(restarted.getPlanWindow(session.id)!.id).toBeGreaterThan(first.id);
  restarted.dropPlanRevisions(session.id);
  expect(new SessionStore(path).getPlanWindow(session.id)).toBeNull();
});

test("migration opens only current planning sessions from the migration time", () => {
  const path = join(mkdtempSync(join(tmpdir(), "legacy-plan-")), "test.db");
  const store = new SessionStore(path);
  const old = store.create({ ...base, planPhase: "planning" });
  const executing = store.create({ ...base, planPhase: "executing" });
  const db = new Database(path);
  const oldForm = {
    type: "question-form",
    id: "old-id",
    questions: [{ id: "q1", kind: "single", prompt: "Keep it?", options: ["Yes", "No"] }],
  };
  store.putPlanGate(g({ sessionId: old.id }));
  db.run("UPDATE plan_gates SET blocks=?,answeredQuestionKeys=? WHERE sessionId=?", [
    JSON.stringify([oldForm]),
    JSON.stringify(["old-id q1"]),
    old.id,
  ]);
  db.exec(
    "DROP TRIGGER plan_window_created; DROP TRIGGER plan_window_closed; DROP TRIGGER plan_window_opened; DROP TABLE plan_windows;",
  );
  const start = Date.now();
  const upgraded = new SessionStore(path);
  expect(upgraded.getPlanWindow(old.id)!.startedAt).toBeGreaterThanOrEqual(start);
  expect(upgraded.getPlanWindow(executing.id)).toBeNull();
  const gate = upgraded.getPlanGate(old.id)!;
  const boundId = gate.blocks![0]!.id;
  expect(boundId).toMatch(/^pq1-[a-f0-9]{60}$/);
  expect(gate.answeredQuestionKeys).toEqual([boundId + " q1"]);
  upgraded.setPlanPhase(old.id, "executing");
  upgraded.setPlanPhase(old.id, "planning");
  expect(new SessionStore(path).getPlanGate(old.id)?.reviewIdentity?.windowId).toBe(
    gate.reviewIdentity?.windowId,
  );
});
