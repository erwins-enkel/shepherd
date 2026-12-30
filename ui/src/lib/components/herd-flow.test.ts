import { describe, test, expect } from "vitest";
import {
  FLOW_STAGES,
  SHIPPED_WINDOW_MS,
  clockOf,
  flowCards,
  flowLanes,
  flowSummary,
  oldestSince,
  shippedWithin,
  type FlowCard,
  type FlowCtx,
} from "./herd-flow";
import type { Epic, GitState, ReviewVerdict, Session } from "#lib/types.js";

const NOW = 1_000_000_000_000;
const HOUR = 3_600_000;

function session(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    desig: `TASK-${id}`,
    name: id,
    prompt: "p",
    repoPath: "/r/alpha",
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
    createdAt: NOW - 2 * HOUR,
    updatedAt: NOW,
    archivedAt: null,
    haltReason: null,
    haltedAt: null,
    manualSteps: [],
    manualStepsAckedAt: null,
    experimentId: null,
    experimentRole: null,
    ...over,
  };
}

function git(over: Partial<GitState> = {}): GitState {
  return {
    kind: "github",
    state: "open",
    checks: "success",
    deployConfigured: false,
    number: 1,
    mergeable: true,
    ...over,
  };
}

function ctx(over: Partial<FlowCtx> = {}): FlowCtx {
  return {
    git: {},
    isReviewing: () => false,
    isReworkRunning: () => false,
    workingBlocked: {},
    backgroundBusy: {},
    operatorRequests: new Set(),
    now: NOW,
    verdicts: {},
    epics: {},
    ...over,
  };
}

function only(s: Session, c: Partial<FlowCtx> = {}): FlowCard {
  const cards = flowCards([s], [], ctx(c));
  expect(cards).toHaveLength(1);
  return cards[0];
}

describe("column mapping", () => {
  test("no PR, running → Building", () => {
    expect(only(session("1")).column).toBe("building");
  });

  test("plan gate planning → Planning, even while the plan reviewer runs", () => {
    const s = session("1", { planPhase: "planning", status: "idle" });
    expect(only(s, { isReviewing: () => true }).column).toBe("planning");
  });

  test("plan gate planning with an open PR follows the lifecycle stage", () => {
    const s = session("1", { planPhase: "planning" });
    expect(only(s, { git: { 1: git({ checks: "pending" }) } }).column).toBe("ci");
  });

  test.each([
    ["pending", "ci"],
    ["failure", "ci"],
  ] as const)("open PR with %s checks → %s", (checks, column) => {
    expect(only(session("1"), { git: { 1: git({ checks }) } }).column).toBe(column);
  });

  test("critic running → Review", () => {
    const s = session("1", { status: "idle" });
    expect(only(s, { git: { 1: git() }, isReviewing: () => true }).column).toBe("review");
  });

  test("rework running → Review", () => {
    const s = session("1");
    expect(only(s, { git: { 1: git() }, isReworkRunning: () => true }).column).toBe("review");
  });

  test("reviewer requested changes on an idle green PR → Review", () => {
    const g = git({ reviewBlock: { reviewer: "bob", state: "changes_requested", latestAt: 1 } });
    expect(only(session("1", { status: "idle" }), { git: { 1: g } }).column).toBe("review");
  });

  test("waiting on a foreign reviewer → Review; on a foreign merger → Ready", () => {
    const s = session("1", { status: "idle" });
    expect(only(s, { git: { 1: git({ handoff: "reviewer" }) } }).column).toBe("review");
    expect(only(s, { git: { 1: git({ handoff: "merger" }) } }).column).toBe("ready");
  });

  test("branch protection blocked after green → Review", () => {
    const g = git({ mergeStateStatus: "blocked" });
    expect(only(session("1", { status: "idle" }), { git: { 1: g } }).column).toBe("review");
  });

  test("green idle PR → Ready; operator-flagged ready → Ready; green draft → Ready", () => {
    expect(only(session("1", { status: "idle" }), { git: { 1: git() } }).column).toBe("ready");
    expect(only(session("1", { readyToMerge: true })).column).toBe("ready");
    const draft = git({ isDraft: true });
    expect(only(session("1", { status: "idle" }), { git: { 1: draft } }).column).toBe("ready");
  });

  test("merge train mark or merge queue → Merging", () => {
    const marked = session("1", { mergingSince: NOW - HOUR, mergingTrainId: "t" });
    expect(only(marked, { git: { 1: git() } }).column).toBe("merging");
    expect(only(session("1"), { git: { 1: git({ inMergeQueue: true }) } }).column).toBe("merging");
  });

  test("merged PR → Shipped", () => {
    expect(only(session("1"), { git: { 1: git({ state: "merged" }) } }).column).toBe("shipped");
  });

  test("shelved → Shelved, flagged with the column it was in", () => {
    const s = session("1", { shelved: true, status: "idle" });
    const card = only(s, { git: { 1: git({ checks: "failure" }) } });
    expect(card.column).toBe("shelved");
    expect(card.flag).toEqual({ kind: "shelved", was: "ci" });
  });
});

describe("exclusions", () => {
  test("a train session carrying its own PR stays", () => {
    const s = session("t", { mergeTrainPrs: [5], mergingSince: NOW - HOUR, mergingTrainId: "t" });
    const card = only(s, { git: { t: git({ number: 5 }) } });
    expect(card.column).toBe("merging");
    expect(card.flag).toEqual({ kind: "train", pos: 1, total: 1 });
  });

  test("clean terminals, PR-less train sessions, mirrored and assistant sessions are left out", () => {
    const cards = flowCards(
      [
        session("t", { terminal: true }),
        session("train", { mergeTrainPrs: [1, 2] }),
        session("m", { host: { instanceId: "x" } as Session["host"] }),
        session("a", { operatorAssistant: true }),
        session("keep"),
      ],
      [],
      ctx(),
    );
    expect(cards.map((c) => c.session.id)).toEqual(["keep"]);
  });
});

describe("shipped window", () => {
  const merged = (id: string, archivedAt: number, reason: Session["archiveReason"] = "merged") =>
    session(id, { status: "archived", archivedAt, archiveReason: reason });

  test("keeps archived-as-merged sessions inside the 24h window only", () => {
    const list = [
      merged("in", NOW - 1),
      merged("edge", NOW - SHIPPED_WINDOW_MS),
      merged("out", NOW - SHIPPED_WINDOW_MS - 1),
      merged("op", NOW - HOUR, "operator"),
    ];
    expect(shippedWithin(list, NOW).map((s) => s.id)).toEqual(["in", "edge"]);
  });

  test("shipped archived cards sit in Shipped with the archive clock and no status", () => {
    const cards = flowCards([], [merged("x", NOW - HOUR)], ctx());
    expect(cards[0]).toMatchObject({
      column: "shipped",
      archived: true,
      status: null,
      needsMe: false,
      since: { at: NOW - HOUR, clock: "archived" },
    });
  });

  test("a live merged session stays in Shipped unless it went quiet before the window", () => {
    const m = (id: string, over: Partial<Session>) => session(id, { status: "idle", ...over });
    const cards = flowCards(
      [
        m("fresh", { settledAt: NOW - HOUR }),
        m("edge", { settledAt: NOW - SHIPPED_WINDOW_MS }),
        m("stale", { settledAt: NOW - SHIPPED_WINDOW_MS - 1 }),
        m("unknown", { settledAt: null }),
        session("working"),
        session("blocked", { status: "blocked", settledAt: null }),
      ],
      [],
      ctx({
        git: Object.fromEntries(
          ["fresh", "edge", "stale", "unknown", "working", "blocked"].map((id) => [
            id,
            git({ state: "merged" }),
          ]),
        ),
      }),
    );
    expect(cards.map((c) => c.session.id)).toEqual(["fresh", "edge", "working", "blocked"]);
    // the operator's turn stays visible, and counted
    expect(cards[3]).toMatchObject({ column: "shipped", needsMe: true, status: "blocked" });
    expect(flowSummary(cards)).toMatchObject({ needYou: 1, blocked: 1 });
    expect(cards[0]).toMatchObject({
      column: "shipped",
      since: { at: NOW - HOUR, clock: "resting" },
    });
  });

  test("an archived row also present live is not duplicated", () => {
    const cards = flowCards([session("x")], [merged("x", NOW - HOUR)], ctx());
    expect(cards).toHaveLength(1);
  });
});

describe("needs me", () => {
  test("blocked session needs me", () => {
    expect(only(session("1", { status: "blocked" })).needsMe).toBe(true);
  });

  test("working-while-blocked does not", () => {
    const s = session("1", { status: "blocked" });
    expect(only(s, { workingBlocked: { 1: true } }).needsMe).toBe(false);
  });

  test("green idle PR waiting on my merge needs me", () => {
    expect(only(session("1", { status: "idle" }), { git: { 1: git() } }).needsMe).toBe(true);
  });

  test("green idle draft awaiting sign-off needs me", () => {
    const s = session("1", { status: "idle" });
    expect(only(s, { git: { 1: git({ isDraft: true }) } }).needsMe).toBe(true);
  });

  test("foreign merger, CI running and plain running do not", () => {
    const s = session("1", { status: "idle" });
    expect(only(s, { git: { 1: git({ handoff: "merger" }) } }).needsMe).toBe(false);
    expect(only(session("1"), { git: { 1: git({ checks: "pending" }) } }).needsMe).toBe(false);
    expect(only(session("1")).needsMe).toBe(false);
  });

  test("a shelved session never needs me", () => {
    expect(only(session("1", { status: "blocked", shelved: true })).needsMe).toBe(false);
  });
});

describe("flag", () => {
  test("blocked beats everything", () => {
    const s = session("1", { status: "blocked" });
    expect(only(s, { git: { 1: git({ checks: "failure" }) } }).flag).toEqual({
      kind: "needsInput",
    });
  });

  test("merge train position from the train session's PR list", () => {
    const s = session("1", { mergingSince: NOW - HOUR, mergingTrainId: "t" });
    const train = session("t", { mergeTrainPrs: [7, 9, 11] });
    const cards = flowCards([s, train], [], ctx({ git: { 1: git({ number: 9 }) } }));
    expect(cards).toHaveLength(1);
    expect(cards[0].flag).toEqual({ kind: "train", pos: 2, total: 3 });
  });

  test("merge queue", () => {
    expect(only(session("1"), { git: { 1: git({ inMergeQueue: true }) } }).flag).toEqual({
      kind: "mergeQueue",
    });
  });

  test("CI failed / running", () => {
    const failed = git({ checks: "failure" });
    expect(only(session("1"), { git: { 1: failed } }).flag).toEqual({ kind: "ciFailed" });
    const pending = git({ checks: "pending" });
    expect(only(session("1"), { git: { 1: pending } }).flag).toEqual({ kind: "ciRunning" });
  });

  test("critic reviewing", () => {
    const s = session("1", { status: "idle" });
    expect(only(s, { git: { 1: git() }, isReviewing: () => true }).flag).toEqual({
      kind: "reviewing",
    });
  });

  test("changes requested: rework loop, or a fresh critic verdict on the head", () => {
    const g = git({ headSha: "abc" });
    expect(only(session("1"), { git: { 1: g }, isReworkRunning: () => true }).flag).toEqual({
      kind: "changesRequested",
    });
    const verdict = { decision: "changes_requested", headSha: "abc" } as ReviewVerdict;
    expect(only(session("1"), { git: { 1: g }, verdicts: { 1: verdict } }).flag).toEqual({
      kind: "changesRequested",
    });
  });

  test("draft sign-off", () => {
    const s = session("1", { status: "idle" });
    expect(only(s, { git: { 1: git({ isDraft: true }) } }).flag).toEqual({
      kind: "draftSignoff",
    });
  });

  test("behind base names the base; conflict", () => {
    const behind = git({ mergeStateStatus: "behind", baseRefName: "main" });
    expect(only(session("1"), { git: { 1: behind } }).flag).toEqual({
      kind: "behind",
      base: "main",
    });
    const dirty = git({ mergeStateStatus: "dirty" });
    expect(only(session("1"), { git: { 1: dirty } }).flag).toEqual({ kind: "conflict" });
  });

  test("branch protection", () => {
    const s = session("1", { status: "idle" });
    expect(only(s, { git: { 1: git({ mergeStateStatus: "blocked" }) } }).flag).toEqual({
      kind: "branchProtection",
    });
  });

  test("nothing to explain → no flag; shipped never flags", () => {
    expect(only(session("1")).flag).toBeNull();
    const merged = git({ state: "merged", mergeStateStatus: "behind" });
    expect(only(session("1"), { git: { 1: merged } }).flag).toBeNull();
  });
});

describe("clock", () => {
  test("Planning / Building read session start", () => {
    expect(clockOf("building", session("1"), undefined, undefined)).toEqual({
      at: NOW - 2 * HOUR,
      clock: "start",
    });
  });

  test("CI running reads the earliest running job start; failed the latest failed end", () => {
    const pending = git({
      checks: "pending",
      jobs: [
        { name: "a", state: "pending", startedAt: 30 },
        { name: "b", state: "pending", startedAt: 20 },
        { name: "c", state: "success", startedAt: 10 },
      ],
    });
    expect(clockOf("ci", session("1"), pending, undefined)).toEqual({ at: 20, clock: "ciStart" });
    const failed = git({
      checks: "failure",
      jobs: [
        { name: "a", state: "failure", completedAt: 40 },
        { name: "b", state: "failure", completedAt: 50 },
      ],
    });
    expect(clockOf("ci", session("1"), failed, undefined)).toEqual({ at: 50, clock: "ciFail" });
    expect(clockOf("ci", session("1"), git({ checks: "pending" }), undefined)).toBeNull();
  });

  test("Review reads resting-since, else the verdict time", () => {
    const verdict = { updatedAt: 70 } as ReviewVerdict;
    expect(clockOf("review", session("1", { settledAt: 60 }), git(), verdict)).toEqual({
      at: 60,
      clock: "resting",
    });
    expect(clockOf("review", session("1"), git(), verdict)).toEqual({ at: 70, clock: "verdict" });
  });

  test("Ready reads resting-since or nothing; Merging the train mark; Shelved nothing", () => {
    expect(clockOf("ready", session("1"), git(), undefined)).toBeNull();
    expect(clockOf("merging", session("1", { mergingSince: 80 }), git(), undefined)).toEqual({
      at: 80,
      clock: "train",
    });
    expect(clockOf("merging", session("1"), git({ inMergeQueue: true }), undefined)).toBeNull();
    expect(clockOf("shelved", session("1"), undefined, undefined)).toBeNull();
  });

  test("oldestSince picks the earliest clock", () => {
    const cards = flowCards(
      [session("1", { createdAt: 5 }), session("2", { createdAt: 3 })],
      [],
      ctx(),
    );
    expect(oldestSince(cards)).toBe(3);
    expect(oldestSince([])).toBeNull();
  });
});

describe("summary", () => {
  test("mean index / 6, lower median, counts and tallies; shelved excluded", () => {
    const cards = flowCards(
      [
        session("b"), // building (1)
        session("blk", { status: "blocked" }), // building (1), needs me, blocked
        session("rdy", { status: "idle" }), // ready (4), needs me
        session("shp"), // shipped (6)
        session("shelf", { shelved: true, status: "blocked" }),
      ],
      [],
      ctx({ git: { rdy: git(), shp: git({ state: "merged" }) } }),
    );
    const sum = flowSummary(cards);
    expect(sum.total).toBe(4);
    expect(sum.pct).toBe(Math.round(((1 + 1 + 4 + 6) / 4 / 6) * 100));
    expect(sum.median).toBe("building");
    expect(sum.counts).toEqual({
      planning: 0,
      building: 2,
      ci: 0,
      review: 0,
      ready: 1,
      merging: 0,
      shipped: 1,
    });
    expect(sum.needYou).toBe(2);
    expect(sum.blocked).toBe(1);
    expect(sum.shipped).toBe(1);
  });

  test("nothing to score", () => {
    const sum = flowSummary([]);
    expect(sum.pct).toBeNull();
    expect(sum.median).toBeNull();
    expect(Object.keys(sum.counts)).toEqual([...FLOW_STAGES]);
  });
});

describe("lanes", () => {
  const epic: Epic = {
    repoPath: "/r/alpha",
    parentIssueNumber: 40,
    parentTitle: "Checkout v2",
    source: "body" as Epic["source"],
    children: [{ number: 41 }, { number: 42 }] as Epic["children"],
    warnings: [],
    run: {} as Epic["run"],
  };
  const epics = { "/r/alpha#40": epic };

  test("repo lanes are alphabetical and carry the epic on each card", () => {
    const cards = flowCards(
      [
        session("z", { repoPath: "/r/zeta" }),
        session("a", { repoPath: "/r/alpha", issueNumber: 41 }),
      ],
      [],
      ctx({ epics }),
    );
    const lanes = flowLanes(cards, "repo", epics, FLOW_STAGES);
    expect(lanes.map((l) => [l.kind, l.name])).toEqual([
      ["repo", "alpha"],
      ["repo", "zeta"],
    ]);
    expect(lanes[0].cards[0].epic).toBe(40);
    expect(lanes[0].summary.total).toBe(1);
  });

  test("epic lanes keep shelved and shipped children; the rest go to No epic", () => {
    const shipped = session("s", {
      issueNumber: 42,
      status: "archived",
      archivedAt: NOW - HOUR,
      archiveReason: "merged",
    });
    const cards = flowCards(
      [session("a", { issueNumber: 41, shelved: true }), session("x")],
      [shipped],
      ctx({ epics }),
    );
    const lanes = flowLanes(cards, "epic", epics, FLOW_STAGES);
    expect(lanes.map((l) => [l.kind, l.epic, l.cards.map((c) => c.session.id)])).toEqual([
      ["epic", 40, ["a", "s"]],
      ["noEpic", null, ["x"]],
    ]);
    expect(lanes[0]).toMatchObject({ name: "Checkout v2", repo: "alpha" });
  });

  test("none → one lane with every card", () => {
    const cards = flowCards([session("1"), session("2")], [], ctx());
    const lanes = flowLanes(cards, "none", {}, FLOW_STAGES);
    expect(lanes).toHaveLength(1);
    expect(lanes[0].kind).toBe("all");
    expect(lanes[0].cards).toHaveLength(2);
  });

  test("shown counts only cards in a shown column; the summary keeps every card", () => {
    const shipped = session("s", {
      status: "archived",
      archivedAt: NOW - HOUR,
      archiveReason: "merged",
    });
    const cards = flowCards([session("b"), session("h", { shelved: true })], [shipped], ctx());
    const noShipped = FLOW_STAGES.filter((s) => s !== "shipped");
    const [hidden] = flowLanes(cards, "none", {}, noShipped);
    expect(hidden.shown).toBe(1);
    expect(hidden.summary.total).toBe(2);
    expect(flowLanes(cards, "none", {}, ["shelved", ...noShipped])[0].shown).toBe(2);
    expect(flowLanes(cards, "none", {}, ["shelved", ...FLOW_STAGES])[0].shown).toBe(3);
  });
});

test("a running session with an open operator request shows a blocked dot and needs me", () => {
  const card = only(session("1", { status: "running" }), { operatorRequests: new Set(["1"]) });
  expect(card).toMatchObject({ status: "blocked", needsMe: true });
});
