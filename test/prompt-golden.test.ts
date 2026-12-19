/**
 * Golden wording for the agent-facing prompts the retired `boosters` experiment touched (#4581):
 * every spawn-directive block, the session critic prompt and the plan-reviewer prompt.
 *
 * The snapshot was captured from the experiment's TREATMENT path before it was removed, so it pins
 * that the baked-in wording is exactly what treatment sessions read. See
 * docs/research/boosters-merged-dip.md. The provider-handoff bootstrap spawn returned before the
 * treatment applied, so it is not part of the golden. A deliberate wording edit updates it with
 * `bun test ./test/prompt-golden.test.ts --update-snapshots`; review the .snap diff.
 */
import { expect, test } from "bun:test";
import { bootstrapDirective } from "../src/bootstrap-directive";
import { reviewPrompt } from "../src/critic-core";
import { planReviewPrompt } from "../src/plan-gate";
import {
  buildQueueDirective,
  composeSystemPromptBlocks,
  epicAuthoringDirective,
  type ComposeSystemPromptOptions,
} from "../src/service";
import type { TaskAmendment } from "../src/task-amendments";

const TREATMENT = true;

/** The self-review sentence stays out of the bake-in (#4581): it keeps its "BEFORE", which the
 *  treatment lowered. The only difference the golden allows. */
const SELF_REVIEW_LIVE =
  "fix what you find BEFORE opening the PR; keep this to the code you changed";
const SELF_REVIEW_GOLDEN =
  "fix what you find before opening the PR; keep this to the code you changed";

const normalize = (text: string): string =>
  text
    .replace(/⟦(\/?)UNTRUSTED:([^⟧⟦\n]*):[^:⟧⟦\n]+⟧/g, "⟦$1UNTRUSTED:$2:NONCE⟧")
    .replaceAll(SELF_REVIEW_LIVE, SELF_REVIEW_GOLDEN);

type Provider = "claude" | "codex";

function systemScenarios(): [boolean, ComposeSystemPromptOptions][] {
  const out: [boolean, ComposeSystemPromptOptions][] = [];
  for (const agentProvider of ["claude", "codex"] as Provider[]) {
    const pinned = { agentProvider, toolGuard: true, agentSkills: true };
    const singles: ComposeSystemPromptOptions[] = [
      {},
      { research: true },
      { landingRepair: true },
      { plain: true },
      {
        epicAuthoring: epicAuthoringDirective({
          sessionId: "s1",
          baseUrl: "http://127.0.0.1:7330",
          agentProvider,
        }),
      },
      { bootstrap: bootstrapDirective({ stack: null, agentProvider }) },
      { mergeTrain: true },
      {
        buildQueue: buildQueueDirective({
          sessionId: "s1",
          baseUrl: "http://127.0.0.1:7330",
          autopilot: true,
          agentProvider,
        }),
      },
      {
        buildQueue: buildQueueDirective({
          sessionId: "s1",
          baseUrl: "http://127.0.0.1:7330",
          autopilot: false,
          agentProvider,
        }),
      },
      { previewHint: true, draftMode: true, trimmed: true, epicIntent: true, branchRename: true },
      { scheduled: true },
      { postgres: "worktree", postgresTool: true },
      { postgres: "shared-checkout", postgresTool: true },
      { postgres: "injected", postgresTool: true },
      { postgres: "injected" },
      { postgres: "no-tool" },
      { operatorLanguage: "de" },
      { toolGuard: false, agentSkills: false },
      { toolGuard: true, agentSkills: false },
      { toolGuard: false, agentSkills: true },
    ];
    for (const autopilot of [false, true])
      for (const auto of [false, true])
        for (const selfReviewAblated of [false, true])
          for (const planGate of [undefined, "interactive", "auto"] as const)
            for (const single of singles)
              out.push([autopilot, { ...pinned, auto, selfReviewAblated, planGate, ...single }]);
  }
  return out;
}

test("spawn directive blocks match the golden wording", () => {
  const byBlock: Record<string, Set<string>> = {};
  for (const [autopilot, opts] of systemScenarios()) {
    for (const b of composeSystemPromptBlocks(autopilot, { ...opts, boostersAblated: TREATMENT }))
      (byBlock[b.name] ??= new Set()).add(normalize(b.text));
  }
  const golden = Object.fromEntries(
    Object.keys(byBlock)
      .sort()
      .map((k) => [k, [...byBlock[k]!].sort()]),
  );
  expect(golden).toMatchSnapshot();
});

const amendment: TaskAmendment = {
  id: "am-1",
  sessionId: "s1",
  text: "also wire it into the backlog view",
  createdAt: Date.UTC(2026, 8, 10),
  retractedAt: null,
};

const EPIC = { base: "epic/7-thing", baseSha: "abc1234" };

function criticScenarios(): Record<string, string> {
  const render = (...args: Parameters<typeof reviewPrompt>): string => {
    const [a, b, c, d, e, f, opts] = args;
    return normalize(reviewPrompt(a, b, c, d, e, f, { ...opts, boostersAblated: TREATMENT }));
  };
  const full = {
    plan: "the plan",
    smellLens: true,
    round: 2,
    cap: 3,
    planClamped: true,
    planCurrent: "edited plan",
    planCurrentClamped: true,
    reviewPolicy: "Repo policy: NEVER do X.",
    amendments: [amendment],
    planProvenance: {
      passages: [
        {
          id: "e1",
          kind: "replace" as const,
          section: "Steps",
          before: "old",
          after: "new",
          reason: "clearer",
          revision: 1,
          createdAt: 1,
          inPlan: true,
        },
      ],
      agentChanges: { removed: ["x"], added: ["y"] },
      operatorReleasedRevision: 1,
    },
    baselineHead: "def5678",
  };
  return {
    minimal: render("0a1b2c3", "task"),
    full: render(
      "0a1b2c3",
      "task",
      ["prior finding"],
      ["author note"],
      "issue body",
      {
        ...EPIC,
        delta: {
          paths: ["src/a.ts"],
          pathsTruncated: 2,
          commits: ["abc subject"],
          commitsTruncated: 1,
        },
      },
      full,
    ),
    epicEmptyDelta: render("0a1b2c3", "task", [], [], null, {
      ...EPIC,
      delta: { paths: [], pathsTruncated: 0, commits: [], commitsTruncated: 0 },
    }),
    epicNoBase: render("0a1b2c3", "task", [], [], null, { ...EPIC, baseSha: null, delta: null }),
    unapprovedPlan: render("0a1b2c3", "task", [], [], null, null, {
      plan: "the plan",
      planApproved: false,
      round: 1,
      cap: 3,
    }),
    roundNoBaseline: render("0a1b2c3", "task", ["f"], [], null, null, { round: 3, cap: 3 }),
    unprovenancedPlan: render("0a1b2c3", "task", [], [], null, null, {
      plan: "the plan",
      planProvenance: {
        passages: [],
        agentChanges: { removed: [], added: [] },
        operatorReleasedRevision: null,
      },
    }),
  };
}

test("critic prompt matches the golden wording", () => {
  expect(criticScenarios()).toMatchSnapshot();
});

function planReviewScenarios(): Record<string, string> {
  const render = (...args: Parameters<typeof planReviewPrompt>): string => {
    const [a, b, c, d, e, f, g, opts] = args;
    return normalize(
      planReviewPrompt(a, b, c, d, e, f, g, { ...opts, boostersAblated: TREATMENT }),
    );
  };
  const full = {
    round: 2,
    cap: 3,
    planClamped: true,
    amendments: [amendment],
    operatorEdits: [
      {
        id: "e1",
        kind: "replace" as const,
        section: "Steps",
        before: "old",
        after: "new",
        reason: "clearer",
        revision: 1,
        createdAt: 1,
        inPlan: true,
      },
      {
        id: "e2",
        kind: "comment" as const,
        section: "Risks",
        before: "",
        after: "watch this",
        revision: 2,
        createdAt: 2,
        inPlan: false,
      },
    ],
    clarifications: [{ question: "Which DB?", answer: "SQLite" }],
    omittedClarifications: 2,
    baseline: true,
    reviewPolicy: "Repo policy: NEVER do X.",
  };
  return {
    minimal: render("task", "plan"),
    fullAnchored: render(
      "task",
      "plan",
      ["prior finding"],
      "issue body",
      "de",
      { sha: "abc1234", ahead: 0 },
      { behind: 3, changedSince: ["src/a.ts"], more: 4 },
      full,
    ),
    anchorAhead: render("task", "plan", [], null, "en", { sha: "abc1234", ahead: 2 }, null, {
      round: 1,
      cap: 3,
    }),
    unanchored: render("task", "plan", ["f"], null, "en", null, null, { round: 3, cap: 3 }),
    stalenessNoMore: render(
      "task",
      "plan",
      [],
      null,
      "en",
      { sha: "abc1234", ahead: 0 },
      { behind: 1, changedSince: ["src/b.ts"] },
    ),
    omittedOnly: render("task", "plan", [], null, "en", null, null, { omittedClarifications: 1 }),
  };
}

test("plan-reviewer prompt matches the golden wording", () => {
  expect(planReviewScenarios()).toMatchSnapshot();
});
