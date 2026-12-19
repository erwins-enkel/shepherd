import { describe, expect, test } from "bun:test";
import {
  MAX_PROPOSALS,
  buildProposals,
  classifierInput,
  classifierPrompt,
  parseTiers,
} from "../src/protected-path-proposals-core";
import type { MergedPr } from "../src/forge/types";

// #4599: protected-path proposals from merged-PR history — the pure half.

const known = new Set([1, 2, 3]);

describe("parseTiers", () => {
  test("reads a valid answer", () => {
    const m = parseTiers(
      '{"tiers":[{"number":1,"tier":"docs"},{"number":2,"tier":"riskiest"}]}',
      known,
    );
    expect([...m!]).toEqual([
      [1, "docs"],
      [2, "riskiest"],
    ]);
  });

  test("accepts a ```json fence", () => {
    const m = parseTiers('```json\n{"tiers":[{"number":3,"tier":"ordinary"}]}\n```', known);
    expect(m?.get(3)).toBe("ordinary");
  });

  test.each([
    ["not json", "the riskiest PR is #2"],
    ["truncated", '{"tiers":[{"number":1,'],
    ["empty", ""],
  ])("not JSON (%s) → null", (_, raw) => {
    expect(parseTiers(raw, known)).toBeNull();
  });

  test.each([
    ["array", '[{"number":1,"tier":"docs"}]'],
    ["null", "null"],
    ["no tiers", '{"prs":[]}'],
    ["tiers not array", '{"tiers":{"1":"docs"}}'],
  ])("wrong shape (%s) → empty map", (_, raw) => {
    expect(parseTiers(raw, known)?.size).toBe(0);
  });

  test("drops unknown PRs, unknown tiers, wrong types and repeats (first wins)", () => {
    const m = parseTiers(
      JSON.stringify({
        tiers: [
          { number: 99, tier: "riskiest" },
          { number: 1, tier: "dangerous" },
          { number: "2", tier: "riskiest" },
          null,
          "x",
          { number: 3, tier: "docs" },
          { number: 3, tier: "riskiest" },
        ],
      }),
      known,
    );
    expect([...m!]).toEqual([[3, "docs"]]);
  });
});

describe("buildProposals", () => {
  const prs: MergedPr[] = [
    { number: 1, title: "ci: bump node", paths: [".github/workflows/ci.yml", "infra/deploy.sh"] },
    { number: 2, title: "db migration", paths: ["db/migrate/001.sql", "infra/deploy.sh"] },
    { number: 3, title: "docs", paths: ["README.md"] },
  ];

  test("riskiest-tier files only, minus covered paths, most-touched first, with sources", () => {
    const tiers = new Map([
      [1, "riskiest" as const],
      [2, "riskiest" as const],
      [3, "docs" as const],
    ]);
    expect(buildProposals(prs, tiers, [".github/**"])).toEqual([
      {
        path: "infra/deploy.sh",
        tier: "riskiest",
        prs: [
          { number: 1, title: "ci: bump node" },
          { number: 2, title: "db migration" },
        ],
      },
      { path: "db/migrate/001.sql", tier: "riskiest", prs: [{ number: 2, title: "db migration" }] },
    ]);
  });

  test("no tiers → no proposals", () => {
    expect(buildProposals(prs, new Map(), [])).toEqual([]);
  });

  test("drops paths that are not valid list entries", () => {
    const bad: MergedPr[] = [{ number: 1, title: "x", paths: ["a\\b", "x".repeat(201), "ok.txt"] }];
    const out = buildProposals(bad, new Map([[1, "riskiest" as const]]), []);
    expect(out.map((p) => p.path)).toEqual(["ok.txt"]);
  });

  test("caps the count", () => {
    const many: MergedPr[] = [
      { number: 1, title: "x", paths: Array.from({ length: 80 }, (_, i) => `f${i}.ts`) },
    ];
    expect(buildProposals(many, new Map([[1, "riskiest" as const]]), []).length).toBe(
      MAX_PROPOSALS,
    );
  });
});

describe("classifier text", () => {
  test("input is fenced and clipped", () => {
    const text = classifierInput([
      {
        number: 7,
        title: "evil\ntitle",
        paths: Array.from({ length: 105 }, (_, i) => `p${i}`),
      },
    ]);
    expect(text).toMatch(/^⟦UNTRUSTED:merged pull requests:/);
    expect(text).toContain("PR #7: evil title");
    expect(text).toContain("p99");
    expect(text).not.toContain("p100\n");
    expect(text).toContain("… 5 more");
  });

  test("prompt names the files and the untrusted directive", () => {
    const p = classifierPrompt();
    expect(p).toContain("merged-prs.txt");
    expect(p).toContain(".shepherd-pr-tiers.json");
    expect(p).toContain("UNTRUSTED");
  });
});
