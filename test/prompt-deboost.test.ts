import { describe, expect, test } from "bun:test";
import { reviewPrompt } from "../src/critic-core";
import { parseEpicBody } from "../src/epic-parse";
import { parseManualSteps } from "../src/manual-steps";
import { planReviewPrompt } from "../src/plan-gate";
import { BOOSTER_REWRITES, deboost, renderPromptLines, verbatim } from "../src/prompt-deboost";
import {
  EPIC_SHAPE_CONTRACT,
  MANUAL_STEPS_NOTICE,
  buildQueueDirective,
  composeSystemPromptBlocks,
  epicAuthoringDirective,
} from "../src/service";
import { fenceUntrusted } from "../src/untrusted";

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
  "build-queue-important": () =>
    buildQueueDirective({
      sessionId: "s",
      baseUrl: "http://x",
      autopilot: false,
      agentProvider: "codex",
    }),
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

  test("treatment of the epic-authoring directive and the build queue holds no rewritten emphasis", () => {
    const epic = deboost(REWRITE_SOURCES["epic-draft-no-writes"]!());
    expect(epic).toContain("- No GitHub writes: don't run `gh issue create`/`gh issue edit`");
    expect(epic).not.toContain("HARD RULE");
    expect(deboost(REWRITE_SOURCES["build-queue-important"]!())).not.toContain("IMPORTANT");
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
