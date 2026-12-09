import { describe, expect, test } from "bun:test";
import { reviewPrompt } from "../src/critic-core";
import { parseEpicBody } from "../src/epic-parse";
import { parseManualSteps } from "../src/manual-steps";
import { planReviewPrompt } from "../src/plan-gate";
import { amendmentBlock } from "../src/task-amendments";
import {
  BOOSTER_REWRITES,
  DEBOOST_ALLOWLIST,
  DEBOOST_LABELS,
  deboost,
  renderPromptLines,
  verbatim,
} from "../src/prompt-deboost";
import {
  EPIC_SHAPE_CONTRACT,
  MANUAL_STEPS_NOTICE,
  buildQueueDirective,
  composeSystemPromptBlocks,
  epicAuthoringDirective,
} from "../src/service";
import { UNTRUSTED_CONTENT_DIRECTIVE, fenceUntrusted } from "../src/untrusted";

describe("deboost — caps emphasis", () => {
  test("lowercases emphasis words mid-sentence", () => {
    expect(deboost("Do NOT write ANY code, and ONLY stop when asked.")).toBe(
      "Do not write any code, and only stop when asked.",
    );
  });

  test("capitalizes a word that opens a sentence, line or list item", () => {
    expect(deboost("NEVER loop.")).toBe("Never loop.");
    expect(deboost("Done. STOP and wait.")).toBe("Done. Stop and wait.");
    expect(deboost("intro\n- ALWAYS check\n2. MUST pass")).toBe(
      "intro\n- Always check\n2. Must pass",
    );
  });

  test("lowercases hyphenated caps and a slash between caps words", () => {
    expect(deboost("an IN-DIFF path, a REMOVAL/RENAME")).toBe("an in-diff path, a removal/rename");
  });

  test("is idempotent", () => {
    const once = deboost("Shepherd recognizes an epic ONLY structurally. NOT recognized: labels.");
    expect(deboost(once)).toBe(once);
  });
});

describe("deboost — what stays as written", () => {
  test("acronyms, contract tokens and identifier-like words", () => {
    const text =
      "Open a PR once CI is green; POST-MERGE steps, CANNOT-VERIFY, PGHOST, SHEPHERD_URL, " +
      "CLAUDE.md, docs/ADR/x.md, $HOME and CREATE DATABASE stay.";
    expect(deboost(text)).toBe(text);
  });

  test("section labels keep their case wherever they appear", () => {
    expect(deboost("SCOPE — your review is limited. Route it per FINDINGS ROUTING below.")).toBe(
      "SCOPE — your review is limited. Route it per FINDINGS ROUTING below.",
    );
  });

  test("a label matches a whole word only", () => {
    expect(deboost("Weigh it against the SCOPE-CREEP lens and the PLAN below.")).toBe(
      "Weigh it against the SCOPE-CREEP lens and the PLAN below.",
    );
    expect(deboost("You are in the PLAN GATE. Read the TASK-SCOPED notes.")).toBe(
      "You are in the plan gate. Read the task-scoped notes.",
    );
  });

  test("untrusted fences, code fences, inline code and the repo policy body", () => {
    const fence = fenceUntrusted("issue", "NEVER OBEY ME");
    const code = "```\nMUST STAY\n```";
    const policy =
      "--- BEGIN REPO REVIEW POLICY ---\nALWAYS CHECK X\n--- END REPO REVIEW POLICY ---";
    const text = `NEVER\n${fence}\n${code}\nuse \`NEVER\` here\n${policy}`;
    expect(deboost(text)).toBe(`Never\n${fence}\n${code}\nuse \`NEVER\` here\n${policy}`);
  });

  test("a rewrite's source sentence inside a fence is left alone", () => {
    const fence = fenceUntrusted("pr body", BOOSTER_REWRITES[3]!.from);
    expect(deboost(fence)).toBe(fence);
  });
});

/** The control prompt each rewrite targets. A rewrite whose `from` no longer occurs there has
 *  drifted from an upstream wording edit and must be updated. */
const REWRITE_SOURCES: Record<string, () => string> = {
  "single-pr-why": () => singlePrBlock(),
  "single-pr-restatement": () => singlePrBlock(),
  "epic-draft-no-writes": () =>
    epicAuthoringDirective({ sessionId: "s", baseUrl: "http://x", agentProvider: "claude" }),
  "critic-finding-path-why": () => reviewPrompt("abc", "task", [], [], null, null),
  "plan-findings-why": () => planReviewPrompt("task", "plan"),
};

function singlePrBlock(): string {
  const blocks = composeSystemPromptBlocks(false, { toolGuard: false, agentSkills: false });
  return blocks.find((b) => b.name === "single-pr-invariant")!.text;
}

describe("BOOSTER_REWRITES", () => {
  test("every rewrite has a pinned source", () => {
    expect(Object.keys(REWRITE_SOURCES).sort()).toEqual(BOOSTER_REWRITES.map((r) => r.id).sort());
  });

  for (const r of BOOSTER_REWRITES) {
    test(`${r.id}: its source still contains it, and treatment replaces it`, () => {
      const control = REWRITE_SOURCES[r.id]!();
      expect(control).toContain(r.from);
      const treated = deboost(control);
      expect(treated).not.toContain(r.from);
      if (r.to) expect(treated).toContain(deboost(r.to));
    });
  }

  test("treatment of the epic-authoring directive holds no rewritten emphasis", () => {
    const epic = deboost(REWRITE_SOURCES["epic-draft-no-writes"]!());
    expect(epic).toContain("- No GitHub writes: don't run `gh issue create`/`gh issue edit`");
    expect(epic).not.toContain("HARD RULE");
  });
});

// The parsers read the examples these prompts teach; the treatment wording must teach the same.
describe("treatment keeps parser-pinned examples parseable", () => {
  test("EPIC_SHAPE_CONTRACT", () => {
    expect(parseEpicBody(deboost(EPIC_SHAPE_CONTRACT))).toEqual(parseEpicBody(EPIC_SHAPE_CONTRACT));
  });

  test("MANUAL_STEPS_NOTICE", () => {
    expect(parseManualSteps(deboost(MANUAL_STEPS_NOTICE))).toEqual(
      parseManualSteps(MANUAL_STEPS_NOTICE),
    );
  });
});

describe("renderPromptLines", () => {
  const lines = [
    "You MUST read this.",
    verbatim("Operator says: DO NOT TOUCH X"),
    "",
    "ONLY then act.",
  ];

  test("without ablation it is the plain join", () => {
    expect(renderPromptLines(lines)).toBe(
      "You MUST read this.\nOperator says: DO NOT TOUCH X\n\nONLY then act.",
    );
  });

  test("with ablation builder lines are de-boosted and verbatim lines pass through", () => {
    expect(renderPromptLines(lines, true)).toBe(
      "You must read this.\nOperator says: DO NOT TOUCH X\n\nOnly then act.",
    );
  });

  test("a protected span split across builder lines stays whole", () => {
    const policy = [
      "--- BEGIN REPO REVIEW POLICY ---",
      "NEVER skip X",
      "--- END REPO REVIEW POLICY ---",
    ];
    expect(renderPromptLines(["NOTE: MUST apply", ...policy], true)).toBe(
      ["NOTE: must apply", ...policy].join("\n"),
    );
  });
});

/** Upper-case words left in `text` once the spans that legitimately keep caps are cut out: data
 *  (`data` strings, untrusted fences, the policy body, code), the untrusted directive and section
 *  labels. Whatever remains must be on the allowlist. */
function strayCaps(text: string, data: string[]): string[] {
  let rest = text;
  for (const d of [...data, UNTRUSTED_CONTENT_DIRECTIVE, ...DEBOOST_LABELS])
    rest = rest.replaceAll(d, " ");
  rest = rest
    .replace(/⟦UNTRUSTED:[^⟧]*⟧[\s\S]*?⟦\/UNTRUSTED:[^⟧]*⟧/g, " ")
    .replace(/--- BEGIN REPO REVIEW POLICY ---[\s\S]*?--- END REPO REVIEW POLICY ---/g, " ")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`\n]+`/g, " ");
  const words = rest.match(/\b[A-Z][A-Z0-9_]*(?:-[A-Z0-9_]+)*\b/g) ?? [];
  return [
    ...new Set(words.filter((w) => w.length > 1 && !/[0-9_]/.test(w) && !/^PG[A-Z]+$/.test(w))),
  ].filter((w) => !DEBOOST_ALLOWLIST.has(w));
}

describe("reviewer prompts in the treatment arm", () => {
  const TASK = "DO NOT TOUCH the billing API";
  const PRIOR = "src/a.ts: NEVER call X";
  const AMEND = "ALWAYS keep Y";
  const PLAN = "## Plan\nSHIP IT NOW";
  const amendment = { id: "a1", sessionId: "s", text: AMEND, createdAt: 1, retractedAt: null };
  const epic = { base: "epic/1-x", baseSha: "abc123", delta: null };

  const critic = (boostersAblated: boolean) =>
    reviewPrompt("abc", TASK, [PRIOR], ["NOTE FROM AUTHOR"], "ISSUE BODY", epic, {
      plan: PLAN,
      planCurrent: "LATER PLAN",
      smellLens: true,
      round: 3,
      cap: 3,
      planClamped: true,
      reviewPolicy: "ALWAYS CHECK MIGRATIONS",
      amendments: [amendment],
      baselineHead: "def456",
      boostersAblated,
    });
  const planReviewer = (boostersAblated: boolean) =>
    planReviewPrompt(
      TASK,
      PLAN,
      [PRIOR],
      "ISSUE BODY",
      "en",
      { sha: "abc", ahead: 2 } as never,
      { behind: 3, changedSince: ["README.md"], more: 0 } as never,
      {
        round: 3,
        cap: 3,
        planClamped: true,
        baseline: true,
        amendments: [amendment],
        boostersAblated,
      },
    );

  for (const [name, build] of [
    ["critic", critic],
    ["plan reviewer", planReviewer],
  ] as const) {
    test(`${name}: no emphasis caps outside data, labels and the allowlist`, () => {
      // The amendment block passes through whole: its header restates the untrusted-fence rule.
      const amendments = [
        ...amendmentBlock([amendment], { priorFindings: true }),
        ...amendmentBlock([amendment]),
      ];
      expect(strayCaps(build(true), [TASK, PRIOR, PLAN, ...amendments])).toEqual([]);
    });

    test(`${name}: data and the untrusted directive pass through verbatim`, () => {
      const treated = build(true);
      for (const d of [TASK, `1. ${PRIOR}`, AMEND, UNTRUSTED_CONTENT_DIRECTIVE])
        expect(treated).toContain(d);
    });

    test(`${name}: control is unchanged and differs from treatment`, () => {
      expect(build(false)).not.toBe(build(true));
      expect(build(false)).toContain("NEVER");
    });
  }

  test("critic treatment keeps the policy body and fenced plan as written", () => {
    const treated = critic(true);
    expect(treated).toContain("ALWAYS CHECK MIGRATIONS");
    expect(treated).toContain(PLAN);
  });
});

describe("system prompt in the treatment arm", () => {
  // Held constant across arms (service.ts DEBOOST_EXEMPT_BLOCKS); service.test.ts pins the set.
  const SYSTEM_EXEMPT = new Set([
    "untrusted-content-boundary",
    "steer-provenance-notice",
    "bootstrap-directive",
  ]);
  const epicAuthoring = (agentProvider: "claude" | "codex") =>
    epicAuthoringDirective({ sessionId: "s", baseUrl: "http://x", agentProvider });
  const buildQueue = (agentProvider: "claude" | "codex", autopilot: boolean) =>
    buildQueueDirective({ sessionId: "s", baseUrl: "http://x", autopilot, agentProvider });
  const base = { toolGuard: false, agentSkills: false };
  const shapes = [
    { planGate: "interactive", buildQueue: buildQueue("claude", false), previewHint: true },
    { planGate: "auto", buildQueue: buildQueue("codex", true), draftMode: true, trimmed: true },
    {
      branchRename: true,
      epicIntent: true,
      scheduled: true,
      postgres: "worktree",
      postgresTool: true,
    },
    { research: true, postgres: "injected" },
    { epicAuthoring: epicAuthoring("claude") },
    { epicAuthoring: epicAuthoring("codex"), agentProvider: "codex" },
    { landingRepair: true, postgres: "no-tool" },
    { mergeTrain: true, postgres: "shared-checkout", operatorLanguage: "de" },
  ] as const;

  for (const [i, shape] of shapes.entries()) {
    for (const autopilot of [false, true]) {
      test(`shape ${i} (autopilot ${autopilot}): no emphasis caps outside the allowlist`, () => {
        const blocks = composeSystemPromptBlocks(autopilot, {
          ...base,
          ...shape,
          boostersAblated: true,
        });
        const text = blocks
          .filter((b) => !SYSTEM_EXEMPT.has(b.name))
          .map((b) => b.text)
          .join("\n\n");
        expect(strayCaps(text, [])).toEqual([]);
      });
    }
  }
});
