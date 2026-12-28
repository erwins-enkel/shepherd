import { describe, expect, it } from "bun:test";
import {
  buildLandingPrBody,
  buildLandingPrTitle,
  mergeLandingManualSteps,
  parseLandingManualSteps,
  renderLandingManualSteps,
} from "../src/epic-landing";
import { parseManualStepChecklist } from "../src/manual-steps";

/** Build a landing title AND assert it clears the `pr title` gate. `.github/workflows/pr-title.yml`
 *  lints the PR title with the repo's commitlint config, whose `subject-case` rule rejects a
 *  subject whose first character is uppercase (#2021 — verified against `bunx commitlint`) and
 *  whose `header-max-length` rejects a title over 100 chars, counted as JS `.length` (#2871).
 *  Every case below goes through this wrapper so the builder can never drift away from the gate
 *  again. */
function build(parentNumber: number, parentTitle: string): string {
  const title = buildLandingPrTitle(parentNumber, parentTitle);

  const subject = /^\w+(?:\([^)]*\))?!?:\s*(.*)$/.exec(title)?.[1];
  // A missing prefix is itself the #1206 bug — assert on `title` so the failure names it.
  if (subject === undefined) expect(title).toBe("<a conventional type(scope)!?: prefix>");
  expect(subject).not.toMatch(/^[A-Z]/);
  expect(title.length).toBeLessThanOrEqual(100);

  return title;
}

describe("buildLandingPrTitle", () => {
  it("keeps a recognized conventional prefix at column 0 and appends the epic tag", () => {
    expect(build(535, "feat(comments): communication feed on Objectives")).toBe(
      "feat(comments): communication feed on Objectives (epic #535)",
    );
  });

  it("preserves a breaking-change `!` (with and without scope)", () => {
    expect(build(88, "fix(api)!: drop legacy route")).toBe(
      "fix(api)!: drop legacy route (epic #88)",
    );
    expect(build(89, "feat!: rework pipeline")).toBe("feat!: rework pipeline (epic #89)");
  });

  it("prepends the `feat:` fallback for a bare (non-conventional) title", () => {
    expect(build(327, "EFI value map")).toBe("feat: eFI value map (epic #327)");
  });

  it("turns a non-type `Word:` prefix into the scope of the `feat` fallback", () => {
    expect(build(90, "Comments: communication feed")).toBe(
      "feat(comments): communication feed (epic #90)",
    );
    expect(build(2695, "native: drop dialogs")).toBe("feat(native): drop dialogs (epic #2695)");
  });

  it("guards an empty description after a non-type `Word:` prefix", () => {
    expect(build(93, "Native:")).toBe("feat(native): epic #93");
  });

  it("keeps the bare fallback for a non-type word that carries its own scope", () => {
    expect(build(94, "Comments(x): y")).toBe("feat: comments(x): y (epic #94)");
  });

  it("lowercases a recognized but mixed-case type", () => {
    expect(build(91, "Feat(x): add y")).toBe("feat(x): add y (epic #91)");
  });

  it("strips a trailing `[EPIC]` tag (case-insensitive)", () => {
    expect(build(535, "feat(comments): comms feed [EPIC]")).toBe(
      "feat(comments): comms feed (epic #535)",
    );
    expect(build(328, "EFI value map [epic]")).toBe("feat: eFI value map (epic #328)");
  });

  it("guards an empty description after a recognized prefix", () => {
    expect(build(42, "chore:")).toBe("chore: epic #42");
  });

  it("strips the leading `Epic:` Shepherd's own epic authoring produces", () => {
    expect(build(7, "Epic: adopt X")).toBe("feat: adopt X (epic #7)");
    expect(build(8, "epic: adopt X")).toBe("feat: adopt X (epic #8)");
    expect(build(9, "Epic:adopt X")).toBe("feat: adopt X (epic #9)");
  });

  it("strips a leading `Epic:` and a trailing `[epic]` together", () => {
    expect(build(10, "Epic: adopt X [epic]")).toBe("feat: adopt X (epic #10)");
  });

  it("keeps a real conventional type carried behind the `Epic:` tag", () => {
    expect(build(11, "Epic: fix(api)!: drop legacy route")).toBe(
      "fix(api)!: drop legacy route (epic #11)",
    );
  });

  it("guards a title that is nothing but the `Epic:` tag", () => {
    expect(build(12, "Epic:")).toBe("feat: epic #12");
    expect(build(13, "Epic: [epic]")).toBe("feat: epic #13");
  });

  it("lowercases a capitalized description behind a recognized type", () => {
    expect(build(14, "fix(api)!: Drop legacy route")).toBe(
      "fix(api)!: drop legacy route (epic #14)",
    );
  });

  it("leaves a non-letter-initial description alone (already gate-safe)", () => {
    expect(build(15, "5 things to fix")).toBe("feat: 5 things to fix (epic #15)");
  });

  it("shortens the real #2695 title, which wedged landing PR #2754 at 127 chars", () => {
    expect(
      build(
        2695,
        "native: wiederkehrende macOS-Dialoge für XCTest-UI-Automation und github.com-Schlüsselbundzugriff beseitigen",
      ),
    ).toBe("feat(native): wiederkehrende macOS-Dialoge für XCTest-UI-Automation und… (epic #2695)");
  });

  it("shortens a very long bare title but keeps the type and the epic tag", () => {
    const title = build(4242, "Rework the landing flow ".repeat(15));
    expect(title).toStartWith("feat: rework the landing flow ");
    expect(title).toEndWith("… (epic #4242)");
  });

  it("keeps a recognized type, scope and `!` when shortening", () => {
    const title = build(4243, `fix(api)!: ${"drop the legacy route ".repeat(10)}`);
    expect(title).toStartWith("fix(api)!: drop the legacy route ");
    expect(title).toEndWith("… (epic #4243)");
  });

  it("leaves a title of exactly 100 chars unchanged and cuts one of 101 at a word boundary", () => {
    const exact = build(1, `${"word ".repeat(16)}abcd`);
    expect(exact).toBe(`feat: ${"word ".repeat(16)}abcd (epic #1)`);
    expect(exact.length).toBe(100);
    expect(build(1, `${"word ".repeat(16)}abcde`)).toBe(
      `feat: ${"word ".repeat(15)}word… (epic #1)`,
    );
  });

  it("hard-cuts a single long word that offers no word boundary", () => {
    const title = build(1, "x".repeat(200));
    expect(title).toBe(`feat: ${"x".repeat(83)}… (epic #1)`);
    expect(title.length).toBe(100);
  });

  it("never leaves half of a surrogate pair at a hard cut", () => {
    // The 84-char budget's hard cut lands between the emoji's two UTF-16 code units.
    expect(build(1, `${"x".repeat(82)}😀${"y".repeat(20)}`)).toBe(
      `feat: ${"x".repeat(82)}… (epic #1)`,
    );
  });
});

describe("buildLandingPrBody", () => {
  const base = {
    parentNumber: 327,
    parentTitle: "EFI value map",
    integrationBranch: "epic/327-efi-value-map",
    defaultBranch: "main",
  };

  it("closes the parent and every child, one line each", () => {
    const children = [
      { number: 401, title: "A", prNumber: 410, prUrl: null },
      { number: 402, title: "B", prNumber: 420, prUrl: null },
      { number: 403, title: "C", prNumber: null, prUrl: null },
    ];
    const body = buildLandingPrBody({ ...base, children });
    expect(body).toContain("Closes #327");
    for (const c of children) {
      expect(body).toContain(`Closes #${c.number}`);
    }
    const closesLines = body.split("\n").filter((l) => /^Closes #\d+$/.test(l));
    expect(closesLines.length).toBe(children.length + 1);
  });

  it("`### Children (N)` header N equals children.length", () => {
    const children = [
      { number: 1, title: "x", prNumber: 11, prUrl: null },
      { number: 2, title: "y", prNumber: 12, prUrl: null },
      { number: 3, title: "z", prNumber: 13, prUrl: null },
    ];
    const body = buildLandingPrBody({ ...base, children });
    expect(body).toContain("### Children (3)");
  });

  it("renders #<prNumber> when present and — when null", () => {
    const children = [
      { number: 50, title: "has pr", prNumber: 330, prUrl: null },
      { number: 51, title: "no pr", prNumber: null, prUrl: null },
    ];
    const body = buildLandingPrBody({ ...base, children });
    const rows = body.split("\n").filter((l) => l.startsWith("| #"));
    const withPr = rows.find((r) => r.includes("#50"))!;
    const noPr = rows.find((r) => r.includes("#51"))!;
    expect(withPr).toContain("#330");
    expect(noPr).toContain("—");
  });

  it("escapes a pipe in a child title so the row stays 3 cells", () => {
    const children = [{ number: 70, title: "a | b", prNumber: 700, prUrl: null }];
    const body = buildLandingPrBody({ ...base, children });
    const row = body.split("\n").find((l) => l.startsWith("| #70"))!;
    // Escaped pipe present; no bare table-breaking pipe from the title.
    expect(row).toContain("a \\| b");
    // A `| a | b | c |` row has 4 unescaped delimiters → 5 split segments (empty, 3 cells,
    // empty). The escaped `\|` from the title must NOT add a delimiter, so it stays 5.
    const segments = row.split(/(?<!\\)\|/);
    expect(segments.length).toBe(5);
    const cells = segments.slice(1, -1).map((s) => s.trim());
    expect(cells).toEqual(["#70", "a \\| b", "#700"]);
  });

  it("escapes a backslash before a pipe so the pipe-escape can't be defeated", () => {
    // `a\|b`: escaping only `|` would yield `a\\|b` = escaped-backslash + a BARE delimiter,
    // adding a spurious column. Escaping `\` first yields `a\\\|b` — one real cell.
    const children = [{ number: 71, title: "a\\|b", prNumber: 710, prUrl: null }];
    const body = buildLandingPrBody({ ...base, children });
    const row = body.split("\n").find((l) => l.startsWith("| #71"))!;
    const segments = row.split(/(?<!\\)\|/);
    expect(segments.length).toBe(5); // still exactly 3 cells (no injected column)
    const cells = segments.slice(1, -1).map((s) => s.trim());
    expect(cells).toEqual(["#71", "a\\\\\\|b", "#710"]);
  });

  it("collapses newlines in a child title to keep the row single-line", () => {
    const children = [{ number: 80, title: "line1\nline2", prNumber: 800, prUrl: null }];
    const body = buildLandingPrBody({ ...base, children });
    const row = body.split("\n").find((l) => l.startsWith("| #80"))!;
    expect(row).toContain("line1 line2");
  });

  it("empty children: header shows (0), only the parent Closes line, table header but no rows", () => {
    const body = buildLandingPrBody({ ...base, children: [] });
    expect(body).toContain("### Children (0)");
    const closesLines = body.split("\n").filter((l) => /^Closes #\d+$/.test(l));
    expect(closesLines).toEqual(["Closes #327"]);
    const rows = body.split("\n").filter((l) => l.startsWith("| #"));
    expect(rows.length).toBe(0);
    expect(body).toContain("| Issue | Title | PR |");
  });
});

describe("landing manual steps (#3103)", () => {
  const base = {
    parentNumber: 55,
    parentTitle: "Epic",
    integrationBranch: "epic/55-x",
    defaultBranch: "main",
    children: [
      { number: 60, title: "A", prNumber: 70, prUrl: null },
      { number: 61, title: "B", prNumber: 71, prUrl: null },
    ],
  };

  it("merges ≥2 children: dedupes in normalized space, unions origins, ORs done/postMerge", () => {
    const merged = mergeLandingManualSteps([
      [
        { text: "Set VERCEL_TOKEN", postMerge: false, done: false, fromPrs: [70] },
        { text: "Rotate Blob key", postMerge: true, done: true, fromPrs: [70] },
      ],
      [
        { text: "set  vercel_token", postMerge: true, done: false, fromPrs: [71] },
        { text: "Configure Trello webhook", postMerge: false, done: false, fromPrs: [71] },
      ],
    ]);
    expect(merged).toEqual([
      { text: "Set VERCEL_TOKEN", postMerge: true, done: false, fromPrs: [70, 71] },
      { text: "Rotate Blob key", postMerge: true, done: true, fromPrs: [70] },
      { text: "Configure Trello webhook", postMerge: false, done: false, fromPrs: [71] },
    ]);
  });

  it("body carries a shepherd:manual-steps fence with origin PRs + done state", () => {
    const body = buildLandingPrBody({
      ...base,
      manualSteps: [
        { text: "Set VERCEL_TOKEN", postMerge: true, done: false, fromPrs: [70, 71] },
        { text: "Rotate Blob key", postMerge: false, done: true, fromPrs: [70] },
      ],
    });
    expect(body).toContain(
      "```shepherd:manual-steps\n- [ ] POST-MERGE: Set VERCEL_TOKEN (from #70, #71)\n- [x] Rotate Blob key (from #70)\n```",
    );
    // The landing PR's own carrier parses like any child PR body.
    expect(parseManualStepChecklist(body).map((s) => s.text)).toEqual([
      "Set VERCEL_TOKEN (from #70, #71)",
      "Rotate Blob key (from #70)",
    ]);
  });

  it("omits the section when there are no steps", () => {
    expect(buildLandingPrBody(base)).not.toContain("Manual operator steps");
    expect(buildLandingPrBody({ ...base, manualSteps: [] })).toBe(buildLandingPrBody(base));
  });

  it("parseLandingManualSteps round-trips the rendered fence", () => {
    const steps = [
      { text: "Set VERCEL_TOKEN", postMerge: true, done: false, fromPrs: [70, 71] },
      { text: "Rotate Blob key", postMerge: false, done: true, fromPrs: [70] },
      { text: "No origin", postMerge: false, done: false, fromPrs: [] },
    ];
    expect(parseLandingManualSteps(renderLandingManualSteps(steps))).toEqual(steps);
  });
});
