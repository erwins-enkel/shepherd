import { describe, test, expect } from "bun:test";
import {
  ALL_TIME,
  REWORK_MARKER,
  cohortOf,
  cohortRows,
  deliveryStats,
  effortRows,
  fmtDuration,
  gateCost,
  gateSummary,
  gatesInWindow,
  groupGates,
  lineDelta,
  monthRows,
  reviewerPriorFindings,
  reviewerPromptPlan,
  revisionTurns,
  reworkEvents,
  reworkSummary,
  spawnUnits,
  verdictFindings,
} from "../scripts/usage-plan-gate-review";
import { parseArgs } from "../scripts/usage-report";
import { planReviewPrompt, planSteerText } from "../src/plan-gate";
import { weightedUnits } from "../src/pricing";
import type { DeliveryFact, ReviewerSpawnRow } from "../src/types";

const OPUS = "claude-opus-5-5";
const DAY = 86_400_000;
const T0 = Date.parse("2026-11-01T00:00:00Z");

function spawn(o: Partial<ReviewerSpawnRow> & { taskSessionId: string }): ReviewerSpawnRow {
  const spawnedAt = o.spawnedAt ?? T0;
  return {
    completedAt: spawnedAt + 60_000,
    reviewerSessionId: `r-${Math.random().toString(36).slice(2)}`,
    kind: "plan_gate",
    worktreePath: "/w/repo-review-x",
    reviewerProvider: "claude",
    model: OPUS,
    reviewerEffort: "high",
    spawnedAt,
    inputTokens: 0,
    outputTokens: 1_000_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheWrite1hTokens: 0,
    totalTokens: 1_000_000,
    providerSessionId: null,
    outcome: "approved",
    planDrift: null,
    reviewedPlanHash: null,
    ...o,
  };
}

/** 1M output tokens on Opus 5.5 — the unit every default spawn costs. */
const RUN = weightedUnits(
  { input: 0, output: 1_000_000, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
  OPUS,
);

function fact(o: Partial<DeliveryFact> & { sessionId: string }): DeliveryFact {
  return {
    repoPath: "/repo/a",
    desig: "TASK-1",
    issueNumber: null,
    prNumber: 1,
    createdAt: T0,
    prOpenedAt: T0 + 1000,
    mergedAt: T0 + 3_600_000,
    firstCiHeadSha: null,
    firstCiConclusion: null,
    updatedAt: T0,
    ...o,
  };
}

// Three gates: A approved first draft; B reworked once then approved; C reworked twice, one error.
const SPAWNS: ReviewerSpawnRow[] = [
  spawn({ taskSessionId: "A", reviewerSessionId: "a1" }),
  spawn({ taskSessionId: "B", reviewerSessionId: "b1", outcome: "rework", spawnedAt: T0 + 1 }),
  spawn({ taskSessionId: "B", reviewerSessionId: "b2", spawnedAt: T0 + 2 }),
  spawn({
    taskSessionId: "C",
    reviewerSessionId: "c1",
    outcome: "rework",
    spawnedAt: T0 + 31 * DAY,
    reviewerEffort: "medium",
  }),
  spawn({
    taskSessionId: "C",
    reviewerSessionId: "c2",
    outcome: "error",
    spawnedAt: T0 + 32 * DAY,
  }),
  spawn({
    taskSessionId: "C",
    reviewerSessionId: "c3",
    outcome: "rework",
    spawnedAt: T0 + 33 * DAY,
  }),
  spawn({ taskSessionId: "C", reviewerSessionId: "c4", spawnedAt: T0 + 34 * DAY }),
  spawn({ taskSessionId: "A", reviewerSessionId: "crit-a", kind: "review", outcome: "clean" }),
];

describe("gates", () => {
  const gates = groupGates(SPAWNS);
  const all = gatesInWindow(gates, ALL_TIME);

  test("groups plan_gate spawns only, by task session, in input order", () => {
    expect([...gates.keys()]).toEqual(["A", "B", "C"]);
    expect(gates.get("C")!.spawns.map((s) => s.reviewerSessionId)).toEqual([
      "c1",
      "c2",
      "c3",
      "c4",
    ]);
  });

  test("summary: rounds exclude error runs, reworked = any rework verdict", () => {
    expect(gateSummary(all)).toEqual({
      gates: 3,
      verdictRuns: 6,
      errorRuns: 1,
      roundDist: [1, 1, 1, 0],
      reworkedGates: 2,
    });
  });

  test("window keys on the gate's FIRST review and keeps all its spawns", () => {
    const nov = gatesInWindow(gates, { since: T0, until: T0 + 30 * DAY });
    expect(nov.map((g) => g.taskSessionId)).toEqual(["A", "B"]);
    const dec = gatesInWindow(gates, { since: T0 + 31 * DAY, until: T0 + 31 * DAY + 1 });
    expect(dec.map((g) => g.spawns.length)).toEqual([4]);
  });

  test("cost: per run, per gate, re-review share, reviewer ÷ task, critic, latency", () => {
    const c = gateCost(all, SPAWNS, new Map([["B", RUN * 10]]));
    expect(c.unitsPerRunMean).toBeCloseTo(RUN);
    expect(c.unitsPerGateMean).toBeCloseTo(((1 + 2 + 4) * RUN) / 3);
    // 7 reviewer runs in total, 3 of them first reviews.
    expect(c.reReviewShare).toBeCloseTo(4 / 7);
    // Only B has task units: 2 runs ÷ 10.
    expect(c.reviewerOverTask).toBeCloseTo(0.2);
    expect(c.taskUnitsCovered).toBe(1);
    expect(c.criticUnitsPerTask).toBeCloseTo(RUN);
    expect(c.latencyP50Ms).toBe(60_000);
  });

  test("latency percentiles are nearest-rank over verdict runs with a completion", () => {
    const g = groupGates([
      spawn({ taskSessionId: "X", completedAt: T0 + 10 }),
      spawn({ taskSessionId: "X", completedAt: T0 + 20, spawnedAt: T0, outcome: "rework" }),
      spawn({ taskSessionId: "X", completedAt: null }),
      spawn({ taskSessionId: "X", completedAt: T0 + 999, outcome: "error" }),
    ]);
    const c = gateCost([...g.values()], [], new Map());
    expect(c.latencyP50Ms).toBe(10);
    expect(c.latencyP90Ms).toBe(20);
    expect(c.reviewerOverTask).toBeNull();
  });

  test("effort rows: verdict runs only, most runs first", () => {
    const rows = effortRows(all);
    expect(rows.map((r) => [r.effort, r.runs, r.reworkRate])).toEqual([
      ["high", 5, 0.4],
      ["medium", 1, 1],
    ]);
    expect(rows[0]!.unitsPerRun).toBeCloseTo(RUN);
  });

  test("month rows by UTC month of first review", () => {
    expect(monthRows(all).map((r) => [r.month, r.gates, r.reworkRate])).toEqual([
      ["2026-11", 2, 0.5],
      ["2026-12", 1, 1],
    ]);
  });

  test("spawnUnits treats NULL token columns as zero", () => {
    expect(spawnUnits(spawn({ taskSessionId: "Z", outputTokens: null, totalTokens: null }))).toBe(
      0,
    );
  });
});

describe("cohorts", () => {
  const gates = groupGates(SPAWNS);
  const facts = [
    fact({ sessionId: "A", firstCiConclusion: "success" }),
    fact({ sessionId: "B", firstCiConclusion: "failure" }),
    fact({ sessionId: "C", repoPath: "/repo/b" }),
    fact({ sessionId: "U", firstCiConclusion: "success" }),
    fact({ sessionId: "V", repoPath: "/repo/c" }),
    fact({ sessionId: "late", createdAt: T0 + 90 * DAY }),
    fact({ sessionId: "open", mergedAt: null }),
  ];

  test("cohortOf: no gate / never reworked / reworked", () => {
    expect(cohortOf("U", gates)).toBe("ungated");
    expect(cohortOf("A", gates)).toBe("firstDraft");
    expect(cohortOf("C", gates)).toBe("reworked");
  });

  test("rows match buildDeliveryMetrics on the same subset; window + unmerged excluded", () => {
    const w = { since: T0, until: T0 + 60 * DAY };
    const rows = cohortRows(facts, SPAWNS, gates, new Map([["A", 2]]), w);
    expect(rows.map((r) => [r.cohort, r.stats.mergedTasks])).toEqual([
      ["ungated", 2],
      ["firstDraft", 1],
      ["reworked", 2],
    ]);
    expect(rows[2]!.stats).toEqual(deliveryStats([facts[1]!, facts[2]!], SPAWNS));
    expect(rows[1]!.stats.firstPushGreenRate).toEqual({ value: 1, n: 1 });
    expect(rows[1]!.taskUnitsMedian).toBe(2);
    expect(rows[0]!.taskUnitsMedian).toBeNull();
  });

  test("mixedOnly keeps repos with both ungated and gated tasks", () => {
    const rows = cohortRows(facts, SPAWNS, gates, new Map(), ALL_TIME, true);
    // /repo/a has A, B (gated) and U, late (ungated); /repo/b only gated; /repo/c only ungated.
    expect(rows.map((r) => r.stats.mergedTasks)).toEqual([2, 1, 1]);
  });
});

// ── transcripts ─────────────────────────────────────────────────────────────

let req = 0;
function asst(
  ts: number,
  opts: {
    output?: number;
    requestId?: string;
    sidechain?: boolean;
    stop?: string;
    content?: unknown[];
  } = {},
): string {
  return JSON.stringify({
    type: "assistant",
    isSidechain: opts.sidechain ?? false,
    requestId: opts.requestId ?? `req-${++req}`,
    timestamp: new Date(ts).toISOString(),
    message: {
      role: "assistant",
      model: OPUS,
      stop_reason: opts.stop ?? "tool_use",
      content: opts.content ?? [],
      usage: { input_tokens: 0, output_tokens: opts.output ?? 0 },
    },
  });
}

function user(ts: number, content: unknown, sidechain = false): string {
  return JSON.stringify({
    type: "user",
    isSidechain: sidechain,
    timestamp: new Date(ts).toISOString(),
    message: { role: "user", content },
  });
}

const paste = (text: string) =>
  `\n\n<pasted_content id="ab12">\n${text}\n</pasted_content id="ab12">`;
const writeVerdict = (ts: number, content: string) =>
  asst(ts, {
    content: [
      {
        type: "tool_use",
        name: "Write",
        input: { file_path: "/w/.shepherd-plan-review.json", content },
      },
    ],
  });

const PLAN = "# Plan\n\n## Goal\nDo X.\n\nFINDINGS ROUTING — in the plan body, not a block start";

describe("reviewer transcript parsers", () => {
  test("plan from a real first-review prompt", () => {
    const lines = [user(T0, planReviewPrompt("task", PLAN))];
    expect(reviewerPromptPlan(lines)).toBe(PLAN);
  });

  test("plan from a real re-review prompt stops at the RE-REVIEW block", () => {
    const prompt = planReviewPrompt("task", PLAN, ["first point", "second\nspans lines"]);
    const lines = [user(T0, [{ type: "text", text: prompt }])];
    expect(reviewerPromptPlan(lines)).toBe(PLAN);
    expect(reviewerPriorFindings(lines)).toEqual(["first point", "second\nspans lines"]);
  });

  test("a pre-#4581 RE-REVIEW prompt still parses", () => {
    const prompt = planReviewPrompt("task", PLAN, ["first point"]).replace(
      "\nThis is a re-review",
      "\nThis is a RE-REVIEW",
    );
    const lines = [user(T0, prompt)];
    expect(reviewerPromptPlan(lines)).toBe(PLAN);
    expect(reviewerPriorFindings(lines)).toEqual(["first point"]);
  });

  test("legacy prompt with no later block runs to `Write your verdict`, else to the end", () => {
    const a = [user(T0, "PLAN (.shepherd-plan.md):\nstep 1\n\nWrite your verdict as JSON")];
    expect(reviewerPromptPlan(a)).toBe("step 1");
    expect(reviewerPromptPlan([user(T0, "PLAN (.shepherd-plan.md):\nonly")])).toBe("only");
    expect(reviewerPromptPlan([user(T0, "no plan here")])).toBeNull();
    expect(reviewerPriorFindings([user(T0, planReviewPrompt("t", PLAN))])).toBeNull();
  });

  test("verdict findings: last Write wins, object and string items, malformed → null", () => {
    const lines = [
      writeVerdict(T0, JSON.stringify({ findings: [{ text: "old" }] })),
      writeVerdict(T0, JSON.stringify({ findings: [{ text: "one" }, "two", { text: "" }] })),
    ];
    expect(verdictFindings(lines)).toEqual(["one", "two"]);
    expect(verdictFindings([writeVerdict(T0, "{not json")])).toBeNull();
    expect(verdictFindings([user(T0, "x")])).toBeNull();
  });
});

describe("revisionTurns", () => {
  test("pasted steer opens a turn; usage deduped by requestId incl. sidechains; first main end_turn closes", () => {
    const lines = [
      asst(T0, { output: 1_000_000 }), // before the steer: not counted
      user(T0 + 1000, paste(planSteerText(["fix it"]))),
      asst(T0 + 2000, { output: 1_000_000, requestId: "dup" }),
      asst(T0 + 2500, { output: 1_000_000, requestId: "dup" }),
      asst(T0 + 3000, { output: 1_000_000, sidechain: true, stop: "end_turn" }),
      asst(T0 + 4000, { output: 0, stop: "end_turn" }),
      asst(T0 + 5000, { output: 1_000_000 }), // after end_turn: not counted
    ];
    const [t] = revisionTurns(lines);
    expect(t).toEqual({ steerTs: T0 + 1000, endTs: T0 + 4000, units: 2 * RUN, requests: 3 });
  });

  test("a quoted marker mid-message is not a steer; a second steer closes the first", () => {
    expect(revisionTurns([user(T0, `please note: ${REWORK_MARKER}`)])).toEqual([]);
    const turns = revisionTurns([
      user(T0, planSteerText(["a"])),
      user(T0 + 10, planSteerText(["b"])),
    ]);
    expect(turns.map((t) => [t.steerTs, t.endTs])).toEqual([
      [T0, T0 + 10],
      [T0 + 10, null],
    ]);
  });

  test("every rework steer starts with REWORK_MARKER", () => {
    expect(planSteerText(["x"]).startsWith(REWORK_MARKER)).toBe(true);
  });
});

test("lineDelta sizes a change as multisets, ignoring blank lines and trailing spaces", () => {
  expect(lineDelta("a\nb\nb\n\nc", "a\nb  \nd\nc\ne")).toEqual({ added: 2, removed: 1 });
  expect(lineDelta("same", "same\n")).toEqual({ added: 0, removed: 0 });
});

describe("reworkEvents", () => {
  const prompt = (plan: string, prior: string[] = []) => [
    user(T0, planReviewPrompt("t", plan, prior)),
  ];
  const g = groupGates([
    spawn({
      taskSessionId: "T",
      reviewerSessionId: "r1",
      outcome: "rework",
      // Finalize steers before stamping completion, so the steer (T0+150) predates completedAt.
      completedAt: T0 + 160,
    }),
    spawn({
      taskSessionId: "T",
      reviewerSessionId: "r2",
      outcome: "rework",
      spawnedAt: T0 + 200,
      completedAt: T0 + 300,
    }),
    spawn({ taskSessionId: "T", reviewerSessionId: "r3", spawnedAt: T0 + 400 }),
  ]).get("T")!;

  test("joins each rework with the NEXT spawn: findings, plan delta, re-review, revision turn", () => {
    const reviewerLines = new Map([
      ["r1", [...prompt("a\nb"), writeVerdict(T0, JSON.stringify({ findings: [{ text: "f1" }] }))]],
      ["r2", prompt("a\nc", ["f1 via prompt"])],
      ["r3", prompt("a\nc\nd", ["f2 via prompt"])],
    ]);
    const turns = [
      { steerTs: T0 + 150, endTs: T0 + 180, units: 1, requests: 1 },
      { steerTs: T0 + 350, endTs: null, units: 2, requests: 2 },
    ];
    const [e1, e2] = reworkEvents(g, { reviewerLines, turns });
    expect(e1).toMatchObject({
      round: 1,
      nextReviewerSessionId: "r2",
      findings: ["f1"],
      planBefore: "a\nb",
      planAfter: "a\nc",
      added: 1,
      removed: 1,
      reReviewUnits: RUN,
      revisionUnits: 1,
      revisionMs: 30,
    });
    // r2 has no verdict Write: findings fall back to r3's prior-findings list.
    expect(e2).toMatchObject({
      round: 2,
      findings: ["f2 via prompt"],
      added: 1,
      removed: 0,
      revisionUnits: 2,
      revisionMs: null,
    });
  });

  test("missing transcripts leave nulls, and the summary counts coverage", () => {
    const events = reworkEvents(g, { reviewerLines: new Map(), turns: null });
    expect(events.map((e) => [e.findings, e.planBefore, e.added, e.revisionUnits])).toEqual([
      [null, null, null, null],
      [null, null, null, null],
    ]);
    const s = reworkSummary(1, events);
    expect([s.events, s.withFindings, s.withBeforeAfter, s.withRevision]).toEqual([2, 0, 0, 0]);
    expect(s.reReviewUnitsMean).toBeCloseTo(RUN);
  });
});

test("fmtDuration", () => {
  expect([
    fmtDuration(null),
    fmtDuration(52_400),
    fmtDuration(90_000),
    fmtDuration(5_400_000),
  ]).toEqual(["—", "52s", "1.5m", "1.5h"]);
});

describe("usage-report args", () => {
  test("--plan-gate-review with a UTC-day window and a dump path", () => {
    const a = parseArgs([
      "--plan-gate-review",
      "--since",
      "2026-12-01",
      "--until",
      "2027-01-01",
      "--dump-reworks",
      "/tmp/x.jsonl",
      "--md",
    ]);
    expect(a).toMatchObject({
      planGateReview: true,
      since: Date.parse("2026-12-01T00:00:00Z"),
      until: Date.parse("2027-01-01T00:00:00Z"),
      dumpReworks: "/tmp/x.jsonl",
      md: true,
    });
  });

  test("window and dump flags require --plan-gate-review; dates must be YYYY-MM-DD", () => {
    expect(() => parseArgs(["--since", "2026-12-01"])).toThrow("require --plan-gate-review");
    expect(() => parseArgs(["--plan-gate-review", "--since", "12/01/2026"])).toThrow("YYYY-MM-DD");
    expect(() => parseArgs(["--plan-gate-review", "--until"])).toThrow("YYYY-MM-DD");
    expect(() => parseArgs(["--plan-gate-review", "--dump-reworks", "--md"])).toThrow("file path");
  });
});
