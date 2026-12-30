import { test, expect } from "vitest";
import {
  partitionSessions as partitionSessionsRaw,
  shownSessions,
  shownMirrored,
  joinMirrored,
  mirroredGit,
  flattenByStage,
  GROUP_KEY_BY_STAGE,
  isMergeStage,
} from "./herd-partition";
import type { Session, GitState, SessionStatus } from "#lib/types.js";

function session(id: string, readyToMerge = false, status: SessionStatus = "running"): Session {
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
    status,
    readyToMerge,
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

function git(state: GitState["state"], checks: GitState["checks"] = "none"): GitState {
  return { kind: "github", state, checks, deployConfigured: false };
}

const notReviewing = () => false;
const notReworking = () => false;

function partitionSessions(
  sessions: Session[],
  git: Record<string, GitState>,
  isReviewing: (id: string) => boolean = notReviewing,
  isReworkRunningOrNow: ((session: Session) => boolean) | number = notReworking,
  now: number = Date.now(),
) {
  const isReworkRunning =
    typeof isReworkRunningOrNow === "number" ? notReworking : isReworkRunningOrNow;
  const at = typeof isReworkRunningOrNow === "number" ? isReworkRunningOrNow : now;
  return partitionSessionsRaw(sessions, git, isReviewing, isReworkRunning, at);
}

test("ready sessions land in the ready group, active stay on top", () => {
  const list = [session("a"), session("r1", true), session("b"), session("r2", true), session("c")];
  const { active, ready, merged } = partitionSessions(list, {});
  expect(active.map((s) => s.id)).toEqual(["a", "b", "c"]);
  expect(ready.map((s) => s.id)).toEqual(["r1", "r2"]);
  expect(merged).toHaveLength(0);
});

test("no-CI repo (noCi + checks:none) idle PR → awaitingMerge, not active", () => {
  const list = [session("x", false, "idle")];
  const p = partitionSessions(list, { x: { ...git("open", "none"), noCi: true } });
  expect(p.awaitingMerge.map((s) => s.id)).toEqual(["x"]);
  expect(p.active).toHaveLength(0);
});

test("checks:none WITHOUT noCi idle PR → stays active (pre-CI race)", () => {
  const list = [session("x", false, "idle")];
  const p = partitionSessions(list, { x: git("open", "none") });
  expect(p.active.map((s) => s.id)).toEqual(["x"]);
  expect(p.awaitingMerge).toHaveLength(0);
});

test("idle green PR in the merge queue → merging, not Your turn; unqueued → awaitingMerge", () => {
  const list = [session("q", false, "idle"), session("y", false, "idle")];
  const g = {
    q: { ...git("open", "success"), inMergeQueue: true },
    y: git("open", "success"),
  };
  const p = partitionSessions(list, g);
  expect(p.merging.map((s) => s.id)).toEqual(["q"]);
  expect(p.awaitingMerge.map((s) => s.id)).toEqual(["y"]);
  // The Ready lens is "your turn": the queued PR is out of the operator's hands.
  expect(shownSessions(list, "ready", () => false, {}, g).map((s) => s.id)).toEqual(["y"]);
});

test("merged-PR sessions land in the merged group", () => {
  const list = [session("a"), session("m1"), session("b")];
  const { active, ready, merged } = partitionSessions(list, { m1: git("merged") });
  expect(active.map((s) => s.id)).toEqual(["a", "b"]);
  expect(ready).toHaveLength(0);
  expect(merged.map((s) => s.id)).toEqual(["m1"]);
});

test("merged wins over ready when both apply", () => {
  const list = [session("x", true)];
  const { ready, merged } = partitionSessions(list, { x: git("merged") });
  expect(ready).toHaveLength(0);
  expect(merged.map((s) => s.id)).toEqual(["x"]);
});

test("non-merged PR states leave the session in its base group", () => {
  const list = [session("a"), session("r1", true)];
  const { active, ready, merged } = partitionSessions(list, {
    a: git("open"),
    r1: git("open"),
  });
  expect(active.map((s) => s.id)).toEqual(["a"]);
  expect(ready.map((s) => s.id)).toEqual(["r1"]);
  expect(merged).toHaveLength(0);
});

test("preserves input order within each group", () => {
  const list = [session("r1", true), session("a"), session("r2", true), session("b")];
  const { active, ready } = partitionSessions(list, {});
  expect(active.map((s) => s.id)).toEqual(["a", "b"]);
  expect(ready.map((s) => s.id)).toEqual(["r1", "r2"]);
});

test("all-active yields empty ready and merged groups", () => {
  const { active, ready, merged } = partitionSessions([session("a"), session("b")], {});
  expect(active).toHaveLength(2);
  expect(ready).toHaveLength(0);
  expect(merged).toHaveLength(0);
});

test("open PR with pending CI lands in the ciRunning group", () => {
  const list = [session("a"), session("p1"), session("b")];
  const { active, ciRunning } = partitionSessions(list, { p1: git("open", "pending") });
  expect(active.map((s) => s.id)).toEqual(["a", "b"]);
  expect(ciRunning.map((s) => s.id)).toEqual(["p1"]);
});

test("idle session with green CI lands in awaitingMerge; no-checks PR stays active", () => {
  const list = [session("s", false, "idle"), session("n")];
  const { active, awaitingMerge, ciRunning } = partitionSessions(list, {
    s: git("open", "success"),
    n: git("open", "none"),
  });
  expect(active.map((s) => s.id)).toEqual(["n"]);
  expect(awaitingMerge.map((s) => s.id)).toEqual(["s"]);
  expect(ciRunning).toHaveLength(0);
});

test("a busy agent with green CI stays active, not awaitingMerge (auto-correct in flight)", () => {
  // After a critic steers findings back, the task agent goes `running` again while
  // the PR is still open+green (no new push yet). It is working, not handed off.
  const list = [session("c", false, "running")];
  const { active, awaitingMerge } = partitionSessions(list, { c: git("open", "success") });
  expect(awaitingMerge).toHaveLength(0);
  expect(active.map((s) => s.id)).toEqual(["c"]);
});

test("a blocked agent with green CI stays active, not awaitingMerge (needs operator input)", () => {
  // Blocked = mid-turn, awaiting operator input — still in the loop, not handed off.
  const list = [session("b", false, "blocked")];
  const { active, awaitingMerge } = partitionSessions(list, { b: git("open", "success") });
  expect(awaitingMerge).toHaveLength(0);
  expect(active.map((s) => s.id)).toEqual(["b"]);
});

test("open PR with failed CI lands in the ciFailed group", () => {
  const list = [session("a"), session("f1"), session("b")];
  const { active, ciFailed } = partitionSessions(list, { f1: git("open", "failure") });
  expect(active.map((s) => s.id)).toEqual(["a", "b"]);
  expect(ciFailed.map((s) => s.id)).toEqual(["f1"]);
});

test("reviewing wins over green CI (awaitingMerge) when both apply", () => {
  const list = [session("x")];
  const { awaitingMerge, reviewerRunning } = partitionSessions(
    list,
    { x: git("open", "success") },
    () => true,
  );
  expect(awaitingMerge).toHaveLength(0);
  expect(reviewerRunning.map((s) => s.id)).toEqual(["x"]);
});

test("operator-parked ready wins over green CI (awaitingMerge)", () => {
  const list = [session("r", true)];
  const { awaitingMerge, ready } = partitionSessions(list, { r: git("open", "success") });
  expect(awaitingMerge).toHaveLength(0);
  expect(ready.map((s) => s.id)).toEqual(["r"]);
});

test("idle green PR with reviewBlock lands in needsRework", () => {
  const list = [session("r", false, "idle")];
  const p = partitionSessions(list, {
    r: {
      ...git("open", "success"),
      reviewBlock: { reviewer: "scoop", state: "changes_requested", latestAt: 1 },
    },
  });
  expect(p.needsRework.map((s) => s.id)).toEqual(["r"]);
  expect(p.waitingOnReviewer).toHaveLength(0);
});

test("readyToMerge plus idle reviewBlock is shown as changes requested", () => {
  const list = [session("r", true, "idle")];
  const p = partitionSessions(list, {
    r: {
      ...git("open", "success"),
      reviewBlock: { reviewer: "scoop", state: "changes_requested", latestAt: 1 },
    },
  });
  expect(p.needsRework.map((s) => s.id)).toEqual(["r"]);
  expect(p.ready).toHaveLength(0);
});

test("readyToMerge plus reviewBlock remains ready while a review is running", () => {
  const list = [session("r", true, "idle")];
  const p = partitionSessions(
    list,
    {
      r: {
        ...git("open", "success"),
        reviewBlock: { reviewer: "scoop", state: "changes_requested", latestAt: 1 },
      },
    },
    (id) => id === "r",
  );
  expect(p.ready.map((s) => s.id)).toEqual(["r"]);
  expect(p.needsRework).toHaveLength(0);
});

test("cleared branch-protection block lands in branchProtectionBlocked", () => {
  const list = [session("b", false, "idle")];
  const p = partitionSessions(list, {
    b: { ...git("open", "success"), mergeStateStatus: "blocked" },
  });
  expect(p.branchProtectionBlocked.map((s) => s.id)).toEqual(["b"]);
});

test("pending and failing checks outrank branch-protection blocked", () => {
  const list = [session("pending", false, "idle"), session("failed", false, "idle")];
  const p = partitionSessions(list, {
    pending: { ...git("open", "pending"), mergeStateStatus: "blocked" },
    failed: { ...git("open", "failure"), mergeStateStatus: "blocked" },
  });
  expect(p.ciRunning.map((s) => s.id)).toEqual(["pending"]);
  expect(p.ciFailed.map((s) => s.id)).toEqual(["failed"]);
  expect(p.branchProtectionBlocked).toHaveLength(0);
});

test("a session under review lands in the reviewerRunning group", () => {
  const list = [session("a"), session("rv"), session("b")];
  const { active, reviewerRunning } = partitionSessions(list, {}, (id) => id === "rv");
  expect(active.map((s) => s.id)).toEqual(["a", "b"]);
  expect(reviewerRunning.map((s) => s.id)).toEqual(["rv"]);
});

test("display-running plan-gate REWORK lands in the reworkRunning group", () => {
  const plan = { ...session("plan"), planPhase: "planning" as const };
  const { active, reworkRunning } = partitionSessions(
    [session("a"), plan, session("b")],
    {},
    notReviewing,
    (s) => s.id === "plan",
  );
  expect(active.map((s) => s.id)).toEqual(["a", "b"]);
  expect(reworkRunning.map((s) => s.id)).toEqual(["plan"]);
});

test("display-running critic REWORK lands in the reworkRunning group", () => {
  const list = [session("a"), session("crit"), session("b")];
  const { active, reworkRunning } = partitionSessions(
    list,
    {},
    notReviewing,
    (s) => s.id === "crit",
  );
  expect(active.map((s) => s.id)).toEqual(["a", "b"]);
  expect(reworkRunning.map((s) => s.id)).toEqual(["crit"]);
});

test("display-running REWORK beats pending and failing CI", () => {
  const list = [session("pending"), session("failed")];
  const { ciRunning, ciFailed, reworkRunning } = partitionSessions(
    list,
    { pending: git("open", "pending"), failed: git("open", "failure") },
    notReviewing,
    () => true,
  );
  expect(ciRunning).toHaveLength(0);
  expect(ciFailed).toHaveLength(0);
  expect(reworkRunning.map((s) => s.id)).toEqual(["pending", "failed"]);
});

test("idle changes-requested with failed CI stays in ciFailed, not reworkRunning", () => {
  const idle = session("idle", false, "idle");
  const { ciFailed, reworkRunning } = partitionSessions(
    [idle],
    { idle: git("open", "failure") },
    notReviewing,
    notReworking,
  );
  expect(reworkRunning).toHaveLength(0);
  expect(ciFailed.map((s) => s.id)).toEqual(["idle"]);
});

test("flattenByStage places reviewing → rework above CI running → CI failed, before waiting groups", () => {
  const list = [
    session("wait", false, "idle"),
    session("branch", false, "idle"),
    session("needs", false, "idle"),
    session("fail", false, "idle"),
    session("ci"),
    session("rework"),
    session("review"),
    session("active"),
  ];
  const p = partitionSessions(
    list,
    {
      ci: git("open", "pending"),
      fail: git("open", "failure"),
      wait: gitHandoff("reviewer", "scoop"),
      needs: {
        ...git("open", "success"),
        reviewBlock: { reviewer: "scoop", state: "changes_requested", latestAt: 1 },
      },
      branch: { ...git("open", "success"), mergeStateStatus: "blocked" },
    },
    (id) => id === "review",
    (s) => s.id === "rework",
  );
  expect(flattenByStage(p).map((s) => s.id)).toEqual([
    "active",
    "review",
    "rework",
    "ci",
    "fail",
    "needs",
    "branch",
    "wait",
  ]);
});

test("reviewing wins over pending CI when both apply", () => {
  const list = [session("x")];
  const { ciRunning, reviewerRunning } = partitionSessions(
    list,
    { x: git("open", "pending") },
    () => true,
  );
  expect(ciRunning).toHaveLength(0);
  expect(reviewerRunning.map((s) => s.id)).toEqual(["x"]);
});

// #3426: the critic now runs in parallel with CI, so it also lands on a red PR.
test("reviewing wins over failing CI when both apply", () => {
  const list = [session("x")];
  const { ciFailed, reviewerRunning } = partitionSessions(
    list,
    { x: git("open", "failure") },
    () => true,
  );
  expect(ciFailed).toHaveLength(0);
  expect(reviewerRunning.map((s) => s.id)).toEqual(["x"]);
});

test("merged and ready win over reviewing and pending CI", () => {
  const list = [session("m"), session("r", true)];
  const { ready, merged, ciRunning, reviewerRunning } = partitionSessions(
    list,
    { m: git("merged", "pending"), r: git("open", "pending") },
    () => true,
  );
  expect(merged.map((s) => s.id)).toEqual(["m"]);
  expect(ready.map((s) => s.id)).toEqual(["r"]);
  expect(ciRunning).toHaveLength(0);
  expect(reviewerRunning).toHaveLength(0);
});

test("preserves input order within the new stage groups", () => {
  const list = [session("p1"), session("v1"), session("p2"), session("v2")];
  const { ciRunning, reviewerRunning } = partitionSessions(
    list,
    { p1: git("open", "pending"), p2: git("open", "pending") },
    (id) => id.startsWith("v"),
  );
  expect(ciRunning.map((s) => s.id)).toEqual(["p1", "p2"]);
  expect(reviewerRunning.map((s) => s.id)).toEqual(["v1", "v2"]);
});

test("omitted reviewing predicate leaves reviewerRunning empty", () => {
  const { reviewerRunning } = partitionSessions([session("a")], {});
  expect(reviewerRunning).toHaveLength(0);
});

test("merging sessions land in merging, pulled out of ready; merged still wins", () => {
  const now = 1_000_000_000;
  const m1 = { ...session("m1", true), mergingSince: now - 1000, mergingTrainId: "t" };
  const m2 = { ...session("m2", true), mergingSince: now - 1000, mergingTrainId: "t" };
  const list = [session("r1", true), m1, m2];
  const { ready, merging } = partitionSessions(list, { m2: git("merged") }, () => false, now);
  expect(merging.map((s) => s.id)).toEqual(["m1"]); // m2 merged → merged group
  expect(ready.map((s) => s.id)).toEqual(["r1"]);
});

// ── repo roles: handoff routes a green PR away from "your turn" ──
function gitHandoff(handoff: "reviewer" | "merger", who: string): GitState {
  return { ...git("open", "success"), handoff, handoffWho: who };
}

test("green PR with merger handoff lands in waitingOnMerger, not awaitingMerge", () => {
  const list = [session("s", false, "idle")];
  const { awaitingMerge, waitingOnMerger } = partitionSessions(list, {
    s: gitHandoff("merger", "scoop"),
  });
  expect(awaitingMerge).toHaveLength(0);
  expect(waitingOnMerger.map((s) => s.id)).toEqual(["s"]);
});

test("green PR with reviewer handoff lands in waitingOnReviewer", () => {
  const list = [session("s", false, "idle")];
  const { awaitingMerge, waitingOnReviewer } = partitionSessions(list, {
    s: gitHandoff("reviewer", "scoop"),
  });
  expect(awaitingMerge).toHaveLength(0);
  expect(waitingOnReviewer.map((s) => s.id)).toEqual(["s"]);
});

test("green PR with no handoff still lands in awaitingMerge (self / no roles)", () => {
  const list = [session("s", false, "idle")];
  const { awaitingMerge, waitingOnMerger, waitingOnReviewer } = partitionSessions(list, {
    s: git("open", "success"),
  });
  expect(awaitingMerge.map((s) => s.id)).toEqual(["s"]);
  expect(waitingOnMerger).toHaveLength(0);
  expect(waitingOnReviewer).toHaveLength(0);
});

test("a running agent ignores handoff and stays active (not yet handed off)", () => {
  const list = [session("c", false, "running")];
  const { active, waitingOnMerger } = partitionSessions(list, { c: gitHandoff("merger", "scoop") });
  expect(waitingOnMerger).toHaveLength(0);
  expect(active.map((s) => s.id)).toEqual(["c"]);
});

test("operator-parked ready wins over a merger handoff", () => {
  const list = [session("r", true, "idle")];
  const { ready, waitingOnMerger } = partitionSessions(list, { r: gitHandoff("merger", "scoop") });
  expect(waitingOnMerger).toHaveLength(0);
  expect(ready.map((s) => s.id)).toEqual(["r"]);
});

// ── draftAwaitingSignoff group ─────────────────────────────────────────────

function gitDraft(checks: GitState["checks"] = "success"): GitState {
  return { kind: "github", state: "open", checks, deployConfigured: false, isDraft: true };
}

test("draft + green CI + idle lands in draftAwaitingSignoff, not awaitingMerge", () => {
  const list = [session("d", false, "idle")];
  const { draftAwaitingSignoff, awaitingMerge } = partitionSessions(list, { d: gitDraft() });
  expect(draftAwaitingSignoff.map((s) => s.id)).toEqual(["d"]);
  expect(awaitingMerge).toHaveLength(0);
});

test("draft + green CI + running stays active (agent still in the loop)", () => {
  const list = [session("d", false, "running")];
  const { draftAwaitingSignoff, active, awaitingMerge } = partitionSessions(list, {
    d: gitDraft(),
  });
  expect(draftAwaitingSignoff).toHaveLength(0);
  expect(awaitingMerge).toHaveLength(0);
  expect(active.map((s) => s.id)).toEqual(["d"]);
});

test("draft + green CI + blocked stays active (awaiting operator input, not handed off)", () => {
  const list = [session("d", false, "blocked")];
  const { draftAwaitingSignoff, active, awaitingMerge } = partitionSessions(list, {
    d: gitDraft(),
  });
  expect(draftAwaitingSignoff).toHaveLength(0);
  expect(awaitingMerge).toHaveLength(0);
  expect(active.map((s) => s.id)).toEqual(["d"]);
});

test("non-draft + green CI + idle lands in awaitingMerge, not draftAwaitingSignoff (regression)", () => {
  const list = [session("s", false, "idle")];
  const { draftAwaitingSignoff, awaitingMerge } = partitionSessions(list, {
    s: git("open", "success"),
  });
  expect(draftAwaitingSignoff).toHaveLength(0);
  expect(awaitingMerge.map((s) => s.id)).toEqual(["s"]);
});

test("draft + pending CI lands in ciRunning, not draftAwaitingSignoff", () => {
  const list = [session("d", false, "idle")];
  const { ciRunning, draftAwaitingSignoff } = partitionSessions(list, {
    d: gitDraft("pending"),
  });
  expect(ciRunning.map((s) => s.id)).toEqual(["d"]);
  expect(draftAwaitingSignoff).toHaveLength(0);
});

test("draft + failed CI lands in ciFailed, not draftAwaitingSignoff", () => {
  const list = [session("d", false, "idle")];
  const { ciFailed, draftAwaitingSignoff } = partitionSessions(list, {
    d: gitDraft("failure"),
  });
  expect(ciFailed.map((s) => s.id)).toEqual(["d"]);
  expect(draftAwaitingSignoff).toHaveLength(0);
});

test('"all" filter is unaffected by research flag (regression)', () => {
  const r1 = { ...session("r1"), research: true };
  const n1 = session("n1");
  const shown = shownSessions([r1, n1], "all", () => false);
  expect(shown).toHaveLength(2);
});

test('"ready" filter is unaffected by research flag (regression)', () => {
  const r1 = { ...session("r1", false, "idle"), research: true };
  const n1 = { ...session("n1", false, "idle"), research: false };
  const running = session("run"); // running → dropped by ready
  const shown = shownSessions([r1, n1, running], "ready", () => false);
  expect(shown.map((s) => s.id)).toEqual(["r1", "n1"]);
});

test('"ready" filter always keeps a clean terminal, whatever status it reports', () => {
  const list = [
    { ...session("t-run"), terminal: true }, // a machine on an older build still says running
    { ...session("t-idle", false, "idle"), terminal: true },
    session("run"), // a running agent → dropped
  ];
  const shown = shownSessions(list, "ready", () => false);
  expect(shown.map((s) => s.id)).toEqual(["t-run", "t-idle"]);
  expect(shownMirrored(list, "ready", () => false).map((s) => s.id)).toEqual(["t-run", "t-idle"]);
});

test('"ready" filter drops a session waiting for the check slot', () => {
  const list = [
    session("slot", false, "idle"), // queued for the check slot → Shepherd steers it, dropped
    session("t-slot", false, "idle"), // a clean terminal is always kept
    session("idl", false, "idle"), // plain idle → kept
  ];
  list[1] = { ...list[1], terminal: true };
  const waiting = new Set(["slot", "t-slot"]);
  const shown = shownSessions(list, "ready", () => false, {}, {}, Date.now(), {}, waiting);
  expect(shown.map((s) => s.id)).toEqual(["t-slot", "idl"]);
  expect(shownSessions(list, "all", () => false, {}, {}, Date.now(), {}, waiting)).toHaveLength(3);
  const remote = [mirrored("slot"), mirrored("idl")];
  expect(shownMirrored(remote, "ready", () => false, Date.now(), waiting).map((s) => s.id)).toEqual(
    ["idl"],
  );
});

test('"ready" filter keeps a running session with an open operator request, whatever else is in flight', () => {
  const list = [
    session("run"), // no request → dropped
    session("ask"),
    session("ask-ci"),
    session("ask-review"),
    session("ask-slot"),
    { ...session("ask-shelved"), shelved: true }, // out of play → dropped
  ];
  const asks = new Set(list.map((s) => s.id).filter((id) => id !== "run"));
  const show = (filter: "ready" | "all") =>
    shownSessions(
      list,
      filter,
      (id) => id === "ask-review",
      {},
      { "ask-ci": git("open", "pending") },
      Date.now(),
      {},
      new Set(["ask-slot"]),
      asks,
    ).map((s) => s.id);
  expect(show("ready")).toEqual(["ask", "ask-ci", "ask-review", "ask-slot"]);
  expect(show("all")).toHaveLength(6);
});

test('"ready" filter drops a working-while-blocked session like a running one', () => {
  const list = [
    session("run"), // running → dropped
    session("wb", false, "blocked"), // blocked but flagged working → dropped
    session("blk", false, "blocked"), // genuinely blocked → kept
    session("idl", false, "idle"), // idle → kept
  ];
  const shown = shownSessions(list, "ready", () => false, { wb: true });
  expect(shown.map((s) => s.id)).toEqual(["blk", "idl"]);
  // without the flag map the blocked session stays listed
  expect(shownSessions(list, "ready", () => false).map((s) => s.id)).toEqual(["wb", "blk", "idl"]);
  // "all" ignores the flag entirely
  expect(shownSessions(list, "all", () => false, { wb: true })).toHaveLength(4);
});

test('"ready" filter drops a background-busy resting session (e.g. git push in pre-push gates)', () => {
  const list = [
    session("bg", false, "idle"), // idle but a background shell still runs → dropped
    session("bgd", false, "done"), // done, same → dropped
    session("bgg", false, "idle"), // green PR (awaitingMerge) but flagged → dropped
    session("blk", false, "blocked"), // flag inert on blocked → kept
    session("idl", false, "idle"), // unflagged idle → kept
  ];
  const g = { bgg: git("open", "success") };
  const busy = { bg: true, bgd: true, bgg: true, blk: true };
  const shown = shownSessions(list, "ready", () => false, {}, g, Date.now(), busy);
  expect(shown.map((s) => s.id)).toEqual(["blk", "idl"]);
  // without the flag map every resting session is listed
  expect(shownSessions(list, "ready", () => false, {}, g).map((s) => s.id)).toEqual([
    "bg",
    "bgd",
    "bgg",
    "blk",
    "idl",
  ]);
  // "all" ignores the flag entirely
  expect(shownSessions(list, "all", () => false, {}, g, Date.now(), busy)).toHaveLength(5);
});

// ── "ready" lens hides sessions that aren't the operator's turn ────────────
// Ready = "awaiting you". A green PR handed off to a foreign reviewer/merger, or
// one a merge train is already carrying, is NOT your turn → hidden from Ready,
// still shown in All.

test('"ready" filter hides waitingOnReviewer + waitingOnMerger, keeps awaitingMerge', () => {
  const list = [
    session("rev", false, "idle"),
    session("mrg", false, "idle"),
    session("mine", false, "idle"),
  ];
  const g = {
    rev: gitHandoff("reviewer", "scoop"),
    mrg: gitHandoff("merger", "scoop"),
    mine: git("open", "success"), // no handoff → awaitingMerge → your turn
  };
  const shown = shownSessions(list, "ready", () => false, {}, g);
  expect(shown.map((s) => s.id)).toEqual(["mine"]);
  // All lens still lists every session regardless of handoff
  expect(shownSessions(list, "all", () => false, {}, g).map((s) => s.id)).toEqual([
    "rev",
    "mrg",
    "mine",
  ]);
});

test('"ready" filter hides a merging session (shared now), keeps awaitingMerge', () => {
  const now = 1_000_000;
  const merging = { ...session("trn", false, "idle"), mergingSince: now - 1000 };
  const list = [merging, session("mine", false, "idle")];
  const g = { mine: git("open", "success") };
  // same `now` threaded into shownSessions so isMerging reads the same clock
  const shown = shownSessions(list, "ready", () => false, {}, g, now);
  expect(shown.map((s) => s.id)).toEqual(["mine"]);
  // All lens keeps the merging session
  expect(shownSessions(list, "all", () => false, {}, g, now).map((s) => s.id)).toEqual([
    "trn",
    "mine",
  ]);
});

test('"ready" filter hides a CI-running session, keeps ciFailed + awaitingMerge', () => {
  const list = [
    session("run", false, "idle"), // open + pending → ciRunning → awaiting CI, hidden
    session("fail", false, "idle"), // open + failure → ciFailed → your turn, kept
    session("mine", false, "idle"), // open + success → awaitingMerge → your turn, kept
  ];
  const g = {
    run: git("open", "pending"),
    fail: git("open", "failure"),
    mine: git("open", "success"),
  };
  const shown = shownSessions(list, "ready", () => false, {}, g);
  expect(shown.map((s) => s.id)).toEqual(["fail", "mine"]);
  // All lens still lists the CI-running session
  expect(shownSessions(list, "all", () => false, {}, g).map((s) => s.id)).toEqual([
    "run",
    "fail",
    "mine",
  ]);
});

test('"ready" filter keeps your-turn stages: awaitingMerge, parked ready, draft, ciFailed, blocked, idle', () => {
  const list = [
    session("am", false, "idle"), // green, no handoff → awaitingMerge
    session("rdy", true, "idle"), // operator-parked ready (wins over handoff below)
    session("drf", false, "idle"), // green draft → draftAwaitingSignoff
    session("cf", false, "idle"), // failed CI → ciFailed
    session("blk", false, "blocked"), // genuinely blocked
    session("idl", false, "idle"), // plain idle, no PR
  ];
  const g = {
    am: git("open", "success"),
    rdy: gitHandoff("merger", "scoop"), // parked ready outranks the merger handoff → kept
    drf: gitDraft(),
    cf: git("open", "failure"),
  };
  const shown = shownSessions(list, "ready", () => false, {}, g);
  expect(shown.map((s) => s.id)).toEqual(["am", "rdy", "drf", "cf", "blk", "idl"]);
});

test('"ready" filter is unchanged with no git/now args (backward compat)', () => {
  // No handoff git + factory-default mergingSince:null → no session resolves to an
  // excluded stage, so the legacy 4-arg call behaves exactly as before.
  const list = [session("a", false, "idle"), session("b", false, "blocked")];
  expect(shownSessions(list, "ready", () => false).map((s) => s.id)).toEqual(["a", "b"]);
});

test("GROUP_KEY_BY_STAGE maps every stage to its exact render group key", () => {
  // Frozen 1:1 — these are the keys Herd.svelte's partitionGroups render under and the
  // desktop collapse state stores; a rename on either side must fail here first.
  expect(GROUP_KEY_BY_STAGE).toEqual({
    active: "active",
    ciRunning: "ci-running",
    ciFailed: "ci-failed",
    reviewerRunning: "reviewer-running",
    reworkRunning: "rework-running",
    needsRework: "needs-rework",
    branchProtectionBlocked: "branch-protection-blocked",
    waitingOnReviewer: "waiting-reviewer",
    waitingOnMerger: "waiting-merger",
    draftAwaitingSignoff: "draft-signoff",
    awaitingMerge: "awaiting-merge",
    ready: "ready",
    merging: "merging",
    merged: "merged",
    shelved: "shelved",
  });
});

test("flattenByStage skips stages whose group key is collapsed", () => {
  const list = [
    session("act"),
    session("am", false, "idle"),
    session("rdy", true, "idle"),
    session("mrg", false, "idle"),
  ];
  const p = partitionSessions(list, {
    am: git("open", "success"),
    mrg: git("merged"),
  });
  // sanity: full flatten sees all four in stage order
  expect(flattenByStage(p).map((s) => s.id)).toEqual(["act", "am", "rdy", "mrg"]);
  const collapsed = new Set([GROUP_KEY_BY_STAGE.awaitingMerge, GROUP_KEY_BY_STAGE.merged]);
  expect(flattenByStage(p, collapsed).map((s) => s.id)).toEqual(["act", "rdy"]);
});

// Sessions mirrored from connected machines (#3055): they join the lifecycle groups with the PR
// state their machine reports, and never take a stage they cannot show.
const MAC = { instanceId: "m1", name: "MacBook", platform: "macos" };
const LIVE = { state: "connected" as const, since: 1 };
function mirrored(id: string, over: Partial<Session> = {}): Session {
  return { ...session(id, false, "idle"), host: MAC, connection: LIVE, ...over };
}

test("a mirrored session with a green, handed-off PR waits in Your turn beside local ones", () => {
  const local = session("l", false, "idle");
  const remote = mirrored("r", { git: git("open", "success"), createdAt: 5 });
  const joined = joinMirrored([local], { l: git("open", "success") }, [remote]);
  const p = partitionSessions(joined.sessions, joined.git);
  expect(p.awaitingMerge.map((s) => s.id)).toEqual(["l", "r"]);
});

test("a mirrored session without PR state lands where its status and flags put it", () => {
  const joined = joinMirrored([], {}, [
    mirrored("blocked", { status: "blocked" }),
    mirrored("parked", { readyToMerge: true }),
    mirrored("training", { mergingSince: 1_000, mergingTrainId: "t" }),
  ]);
  const p = partitionSessions(joined.sessions, joined.git, notReviewing, 2_000);
  expect(p.active.map((s) => s.id)).toEqual(["blocked"]);
  expect(p.ready.map((s) => s.id)).toEqual(["parked"]);
  expect(p.merging.map((s) => s.id)).toEqual(["training"]);
  expect(p.awaitingMerge).toHaveLength(0);
});

test("#3016: an integrated mirrored child left by its epic group lands in Merged, even while done", () => {
  // epic grouping hands it back in mirroredRest; its machine's merged PR state decides its stage
  const remote = mirrored("mac-145", { status: "done", git: git("merged", "success") });
  const joined = joinMirrored([], {}, [remote]);
  const p = partitionSessions(joined.sessions, joined.git);
  expect(p.merged.map((s) => s.id)).toEqual(["mac-145"]);
  expect(p.active).toHaveLength(0);
});

test("mirrored sessions interleave by start time and keep the local order", () => {
  const local = [
    { ...session("l1"), createdAt: 10 },
    { ...session("l2"), createdAt: 30 },
  ];
  const joined = joinMirrored(local, {}, [
    mirrored("r3", { createdAt: 40 }),
    mirrored("r1", { createdAt: 5 }),
    mirrored("r2", { createdAt: 20 }),
  ]);
  expect(joined.sessions.map((s) => s.id)).toEqual(["r1", "l1", "r2", "l2", "r3"]);
});

test("the mirrored PR map is view-only and leaves the caller's map untouched", () => {
  const local = { l: git("open") };
  const joined = joinMirrored([], local, [mirrored("r", { git: git("merged") })]);
  expect(joined.git).toEqual({ l: git("open"), r: git("merged") });
  expect(local).toEqual({ l: git("open") });
  expect(mirroredGit([mirrored("x")])).toEqual({});
});

test("the Ready lens filters mirrored sessions like local ones", () => {
  const list = [
    mirrored("waiting", { status: "blocked" }),
    mirrored("running", { status: "running" }),
    mirrored("ci", { git: git("open", "pending") }),
  ];
  expect(shownMirrored(list, "ready", notReviewing).map((s) => s.id)).toEqual(["waiting"]);
  expect(shownMirrored(list, "all", notReviewing)).toHaveLength(3);
});

test("shelved wins over every other stage, renders last, and the Ready lens drops it", () => {
  const shelved = (id: string, readyToMerge = false, status: SessionStatus = "idle") => ({
    ...session(id, readyToMerge, status),
    shelved: true,
  });
  const list = [
    shelved("m"),
    shelved("r", true),
    shelved("f"),
    session("a"),
    session("b", true, "idle"),
  ];
  const g = { m: git("merged"), f: git("open", "failure") };
  const p = partitionSessions(list, g);
  expect(p.shelved.map((s) => s.id)).toEqual(["m", "r", "f"]);
  expect(p.merged).toHaveLength(0);
  expect(p.ready.map((s) => s.id)).toEqual(["b"]);
  expect(p.ciFailed).toHaveLength(0);
  expect(flattenByStage(p).map((s) => s.id)).toEqual(["a", "b", "m", "r", "f"]);
  expect(flattenByStage(p, new Set([GROUP_KEY_BY_STAGE.shelved])).map((s) => s.id)).toEqual([
    "a",
    "b",
  ]);
  expect(shownSessions(list, "ready", () => false, {}, g).map((s) => s.id)).toEqual(["b"]);
});

test("isMergeStage: awaitingMerge and ready are the Merge stages, nothing else", () => {
  const at = (s: Session, g?: GitState) => isMergeStage(s, g, notReviewing, notReworking, 0);
  expect(at(session("am", false, "idle"), git("open", "success"))).toBe(true);
  expect(at(session("rdy", true, "idle"))).toBe(true);
  expect(at(session("ci", false, "idle"), git("open", "pending"))).toBe(false);
  expect(at(session("mrg", false, "idle"), git("merged", "success"))).toBe(false);
  expect(at(session("act", false, "running"), git("open", "success"))).toBe(false);
});
