import { test, expect, describe } from "bun:test";
import {
  assembleEpic,
  NO_INTEGRATION_BRANCH_WARNING,
  withRetiredPrs,
  type AssembleInput,
} from "../src/epic-model";
import type { Epic, EpicChild } from "../src/epic-core";
import type { DeliveryFact } from "../src/types";

const BASE: AssembleInput = {
  repoPath: "/repo",
  run: { repoPath: "/repo", parentIssueNumber: 327, mode: "auto", status: "running" },
  parent: { number: 327, title: "EFI cluster", body: "" },
  // native per-child state: 320 closed; 322 open + body, UNCLAIMED — NO listIssues needed.
  // 322 stays unclaimed so its ready/blocked state proves native closed-detection of its blocker.
  subIssues: [
    { number: 320, title: "EFI", url: "u320", body: "b320", closed: true, labels: [] },
    {
      number: 322,
      title: "effort",
      url: "u322",
      body: "effort body",
      closed: false,
      labels: [],
    },
  ],
  blockedBy: new Map([[322, [320]]]),
  openIssues: [], // markdown-only input; ignored on the native path
  openIssuesTruncated: false,
  sessions: [],
  integrated: new Set<number>(),
  persistedBranch: "epic/327-efi-cluster", // matches derive(327,"EFI cluster") → no (a) warning
};

describe("assembleEpic", () => {
  test("native: order/state/body from sub-issue payload (no listIssues)", () => {
    const e = assembleEpic(BASE);
    expect(e.source).toBe("native");
    expect(e.children.map((c) => c.number)).toEqual([320, 322]);
    expect(e.children.find((c) => c.number === 320)!.state).toBe("merged"); // closed via native state
    // 322 open, unclaimed, blocker 320 closed (native) → ready
    expect(e.children.find((c) => c.number === 322)!.state).toBe("ready");
    expect(e.children.find((c) => c.number === 322)!.claimed).toBe(false);
    expect(e.children.find((c) => c.number === 322)!.body).toBe("effort body");
  });
  test("native gating is correct even when openIssues is empty/over-cap", () => {
    // 320 NOT in openIssues at all — old code would misread it; native state keeps it closed.
    // 322 (unclaimed) is "ready" ONLY because 320 was detected closed from native state, not openIssues.
    expect(assembleEpic(BASE).children.find((c) => c.number === 322)!.state).toBe("ready");
  });
  // Defense-in-depth: EpicPanel keys its {#each} by child number, so a duplicate would throw
  // each_key_duplicate and crash the panel. The markdown parser now dedupes members, so the only
  // way to reach the guard is a repeated number on the NATIVE path (unrealistic from GitHub, but
  // the honest seam for the guard). assembleEpic must collapse it to a single child.
  test("native: duplicate sub-issue number → single child (dedup guard)", () => {
    const e = assembleEpic({
      ...BASE,
      subIssues: [
        { number: 707, title: "a", url: "u707", body: "", closed: false, labels: [] },
        { number: 709, title: "b", url: "u709", body: "", closed: false, labels: [] },
        { number: 709, title: "b", url: "u709", body: "", closed: false, labels: [] },
      ],
      blockedBy: new Map(),
    });
    expect(e.children.map((c) => c.number)).toEqual([707, 709]);
    expect(e.children.map((c) => c.order)).toEqual([0, 1]);
  });
  test("a claim alone makes a session-less child in-review without confirming an archived PR", () => {
    const e = assembleEpic({
      ...BASE,
      subIssues: [
        { number: 320, title: "EFI", url: "u320", body: "", closed: true, labels: [] },
        {
          number: 324,
          title: "wts",
          url: "u324",
          body: "",
          closed: false,
          labels: ["shepherd:active"],
        },
      ],
      blockedBy: new Map(),
    });
    const c = e.children.find((x) => x.number === 324)!;
    expect(c.claimed).toBe(true);
    expect(c.sessionId).toBeNull();
    expect(c.state).toBe("in-review");
    expect(c.archivedReview).toBeUndefined();
  });
  test("markdown fallback derives state from openIssues + warns on truncation", () => {
    const e = assembleEpic({
      ...BASE,
      subIssues: [],
      blockedBy: new Map(),
      parent: { number: 1, title: "p", body: "```epic-dag\n#2\n#3 <- #2\n```" },
      persistedBranch: "epic/1-p", // matches derive(1,"p") → isolate the truncation warning
      openIssues: [
        { number: 2, title: "wire the thing", url: "https://forge/issues/2", body: "", labels: [] },
        { number: 3, title: "test the thing", url: "https://forge/issues/3", body: "", labels: [] },
      ],
      openIssuesTruncated: true,
    });
    expect(e.source).toBe("markdown");
    expect(e.children.find((c) => c.number === 3)!.state).toBe("blocked"); // #2 open → not closed
    expect(e.warnings.some((w) => w.includes("truncated"))).toBe(true);
    // markdown children carry the real openIssues title + url (not the `#${n}` placeholder /
    // empty href) — the queue popover renders `#n <title>` linking to the issue, not `#n #n`
    // with a dead `href=""` that reloads the app.
    const c2 = e.children.find((c) => c.number === 2)!;
    expect(c2.title).toBe("wire the thing");
    expect(c2.url).toBe("https://forge/issues/2");
  });
  test("non-member + self edges dropped + warned", () => {
    const e = assembleEpic({ ...BASE, blockedBy: new Map([[322, [999, 322]]]) });
    expect(e.children.find((c) => c.number === 322)!.blockedBy).toEqual([]);
    expect(e.warnings.filter((w) => w.includes("blocked_by")).length).toBe(2);
  });
  // #3890: the epic menu opens the parent issue on the forge, even when no child carries a URL.
  test("carries the parent issue's URL, independent of the children's", () => {
    const markdown = {
      ...BASE,
      subIssues: [],
      blockedBy: new Map(),
      parent: { number: 1, title: "p", body: "- [ ] #2", url: "https://forge/issues/1" },
      persistedBranch: "epic/1-p",
      openIssues: [], // #2 is not in the open list → its URL stays empty
    };
    const e = assembleEpic(markdown);
    expect(e.children.map((c) => c.url)).toEqual([""]);
    expect(e.parentUrl).toBe("https://forge/issues/1");
    expect(
      assembleEpic({ ...markdown, parent: { ...markdown.parent, url: "" } }),
    ).not.toHaveProperty("parentUrl");
    expect(assembleEpic(BASE)).not.toHaveProperty("parentUrl");
  });
});

function input(over: Partial<AssembleInput>): AssembleInput {
  return {
    repoPath: "/r",
    run: { repoPath: "/r", parentIssueNumber: 327, mode: "auto", status: "running" },
    parent: { number: 327, title: "Epic", body: "" },
    subIssues: [
      { number: 320, title: "root", url: "u320", body: "", closed: false, labels: [] },
      { number: 322, title: "dep", url: "u322", body: "", closed: false, labels: [] },
    ],
    blockedBy: new Map([[322, [320]]]),
    openIssues: [],
    openIssuesTruncated: false,
    sessions: [],
    integrated: new Set<number>(),
    persistedBranch: "epic/327-epic", // matches derive(327,"Epic") → no (a) warning
    ...over,
  };
}

test("a child in the integrated set is integrationMerged and reads 'merged'", () => {
  const epic = assembleEpic(input({ integrated: new Set([320]) }));
  const c320 = epic.children.find((c) => c.number === 320)!;
  expect(c320.integrationMerged).toBe(true);
  expect(c320.state).toBe("merged");
});

test("integration-merging the blocker unblocks the dependent (issues still open)", () => {
  const epic = assembleEpic(input({ integrated: new Set([320]) }));
  expect(epic.children.find((c) => c.number === 322)!.state).toBe("ready");
});

test("empty integrated set leaves the dependent blocked", () => {
  const epic = assembleEpic(input({ integrated: new Set() }));
  expect(epic.children.find((c) => c.number === 322)!.state).toBe("blocked");
});

// ── #645 divergence warnings ──────────────────────────────────────────────
describe("epic-branch divergence warnings (#645)", () => {
  // (a) title drift
  test("(a) pinned branch ≠ freshly-derived canonical → title-drift warning", () => {
    const e = assembleEpic(
      input({ parent: { number: 327, title: "Renamed thing", body: "" } }),
      // persistedBranch stays epic/327-epic from input(); live title now derives differently
    );
    expect(
      e.warnings.some(
        (w) =>
          w.includes("epic/327-epic") &&
          w.includes("epic/327-renamed-thing") &&
          w.includes("title edited"),
      ),
    ).toBe(true);
  });
  test("(a) aligned pinned/derived name → NO title-drift warning", () => {
    const e = assembleEpic(input({})); // title "Epic" derives epic/327-epic = pinned
    expect(e.warnings.some((w) => w.includes("title edited"))).toBe(false);
  });

  // (b) integrated-child drift
  test("(b) child merged into a non-pinned base → drift warning", () => {
    const e = assembleEpic(input({ integratedBases: new Map([[320, "epic/efi-valuemap-327"]]) }));
    expect(
      e.warnings.some(
        (w) =>
          w.includes("child #320") &&
          w.includes("epic/efi-valuemap-327") &&
          w.includes("epic/327-epic"),
      ),
    ).toBe(true);
  });
  test("(b) child merged into the pinned base → NO warning", () => {
    const e = assembleEpic(input({ integratedBases: new Map([[320, "epic/327-epic"]]) }));
    expect(e.warnings.some((w) => w.includes("child #320"))).toBe(false);
  });
  test("(b) null mergedBase (legacy row) → NO warning", () => {
    // a Map without the entry, or absent map entirely
    const e1 = assembleEpic(input({ integratedBases: new Map() }));
    const e2 = assembleEpic(input({})); // integratedBases undefined
    expect(e1.warnings.some((w) => w.includes("child #"))).toBe(false);
    expect(e2.warnings.some((w) => w.includes("child #"))).toBe(false);
  });

  // (c) host-branch drift
  test("(c) divergent host branch → drift warning per branch", () => {
    const e = assembleEpic(input({ divergentBranches: ["epic/efi-valuemap-327", "epic/327-old"] }));
    const c = e.warnings.filter((w) => w.includes("divergent epic branch"));
    expect(c).toHaveLength(2);
    expect(c.some((w) => w.includes("epic/efi-valuemap-327") && w.includes("epic #327"))).toBe(
      true,
    );
  });
  test("(c) no divergent branches → NO warning", () => {
    const e = assembleEpic(input({ divergentBranches: [] }));
    expect(e.warnings.some((w) => w.includes("divergent epic branch"))).toBe(false);
  });

  // (Task 2) PR base-mismatch — actionable remedy
  test("base-mismatch → warning naming gh pr edit … --base <pinned> and 'epic blocked'", () => {
    const e = assembleEpic(
      input({ baseMismatches: [{ childNumber: 320, actualBase: "main", prNumber: 42 }] }),
    );
    const w = e.warnings.find((x) => x.includes("child #320"));
    expect(w).toBeDefined();
    expect(w).toContain("targets `main`");
    expect(w).toContain("epic/327-epic"); // the pinned branch
    expect(w).toContain("gh pr edit 42 --base epic/327-epic");
    expect(w).toContain("epic blocked until fixed");
  });
  test("base-mismatch with null prNumber → warning omits the gh-edit hint but still blocks", () => {
    const e = assembleEpic(
      input({ baseMismatches: [{ childNumber: 320, actualBase: "main", prNumber: null }] }),
    );
    const w = e.warnings.find((x) => x.includes("child #320"))!;
    expect(w).toContain("epic blocked until fixed");
    expect(w).not.toContain("gh pr edit");
    // no double-space and no dangling "PR " followed by another space when prNumber is null
    expect(w).not.toMatch(/PR\s\s/);
    expect(w).toContain("child #320 PR targets");
    expect(w).not.toContain("  ");
  });
  test("base-mismatch with empty actualBase → 'unknown base' phrasing, no empty backticks", () => {
    const e = assembleEpic(
      input({ baseMismatches: [{ childNumber: 320, actualBase: "", prNumber: 42 }] }),
    );
    const w = e.warnings.find((x) => x.includes("child #320"))!;
    expect(w).toContain("targets an unknown base");
    expect(w).not.toContain("``"); // no empty backtick pair
    expect(w).toContain("gh pr edit 42 --base epic/327-epic"); // remedy retained
    expect(w).toContain("epic blocked until fixed");
  });
  // (#2070) mid-stack loss — blocking, and it must not hand out the base-mismatch remedy, which
  // does not work for a stranded child (the retire gate reads the SESSION's spawn base).
  test("stack wedge → blocking warning naming the stranded children and a remedy that works", () => {
    const e = assembleEpic(input({ stackWedges: [{ childNumber: 321, stranded: [322, 323] }] }));
    const w = e.warnings.find((x) => x.includes("stacked child #321"))!;
    expect(w).toBeDefined();
    expect(w).toContain("#322, #323");
    expect(w).toContain("abandon them");
    expect(w).toContain("epic/327-epic"); // the pinned branch
    expect(w).toContain("epic blocked until fixed");
    expect(w).not.toContain("gh pr edit");
  });

  // (#3102) a child's PR merged into a non-epic branch — its work never reached the epic.
  test("off-epic merge → blocking warning naming the spawn base and a hand-landing remedy", () => {
    const e = assembleEpic(
      input({ offEpicMerges: [{ childNumber: 320, spawnBase: "shepherd/auto-319" }] }),
    );
    const w = e.warnings.find((x) => x.includes("child #320"))!;
    expect(w).toBeDefined();
    expect(w).toContain("`shepherd/auto-319`");
    expect(w).toContain("epic/327-epic"); // the pinned branch
    expect(w).toContain("close #320");
    expect(w).toContain("epic blocked until fixed");
    expect(w).not.toContain("gh pr edit"); // already merged: re-targeting cannot help
  });

  test("stack wedge suppresses the base-mismatch warning for the children it stranded", () => {
    const e = assembleEpic(
      input({
        stackWedges: [{ childNumber: 321, stranded: [322] }],
        baseMismatches: [
          { childNumber: 322, actualBase: "shepherd/auto-321", prNumber: 42 },
          { childNumber: 324, actualBase: "main", prNumber: 43 },
        ],
      }),
    );
    // The stranded child gets the wedge warning only — never the misleading `gh pr edit` remedy.
    expect(e.warnings.some((w) => w.includes("gh pr edit 42"))).toBe(false);
    // An unrelated mismatch is untouched.
    expect(e.warnings.some((w) => w.includes("gh pr edit 43"))).toBe(true);
  });

  test("no stack wedges → NO wedge warning", () => {
    expect(
      assembleEpic(input({ stackWedges: [] })).warnings.some((w) => w.includes("stacked child")),
    ).toBe(false);
    expect(assembleEpic(input({})).warnings.some((w) => w.includes("stacked child"))).toBe(false);
  });

  test("no base-mismatch entries → NO base-mismatch warning", () => {
    const e1 = assembleEpic(input({ baseMismatches: [] }));
    const e2 = assembleEpic(input({})); // undefined
    expect(e1.warnings.some((w) => w.includes("epic blocked until fixed"))).toBe(false);
    expect(e2.warnings.some((w) => w.includes("epic blocked until fixed"))).toBe(false);
  });
});

// ── #1447 zero-dependency-edges signal ─────────────────────────────────────
describe("noDependencyEdges (#1447)", () => {
  test("≥2 ready children and 0 edges → true", () => {
    // both children open, unclaimed, no blockers → both ready
    const e = assembleEpic(input({ blockedBy: new Map() }));
    expect(e.children.filter((c) => c.state === "ready")).toHaveLength(2);
    expect(e.noDependencyEdges).toBe(true);
  });

  test("a surviving edge suppresses it even with ≥2 ready", () => {
    // 320,322 ready (open, no blocker); 324 blocked_by 320 → 1 real edge → suppressed
    const e = assembleEpic(
      input({
        subIssues: [
          { number: 320, title: "root", url: "u320", body: "", closed: false, labels: [] },
          { number: 322, title: "sib", url: "u322", body: "", closed: false, labels: [] },
          { number: 324, title: "dep", url: "u324", body: "", closed: false, labels: [] },
        ],
        blockedBy: new Map([[324, [320]]]),
      }),
    );
    expect(e.children.filter((c) => c.state === "ready").length).toBeGreaterThanOrEqual(2);
    expect(e.noDependencyEdges).toBe(false);
  });

  test("fewer than 2 ready children → false (0 edges)", () => {
    // 320 closed(merged), 322 open+ready → only 1 ready
    const e = assembleEpic({ ...BASE, blockedBy: new Map() });
    expect(e.children.filter((c) => c.state === "ready")).toHaveLength(1);
    expect(e.noDependencyEdges).toBe(false);
  });

  test("self/outside-epic edges (filtered to 0 real edges) still count as no ordering → true", () => {
    // 322's only blocker is #999 (outside the epic) → dropped → 0 surviving edges, both ready
    const e = assembleEpic(input({ blockedBy: new Map([[322, [999]]]) }));
    expect(e.children.filter((c) => c.state === "ready")).toHaveLength(2);
    expect(e.warnings.some((w) => w.includes("outside the epic"))).toBe(true);
    expect(e.noDependencyEdges).toBe(true);
  });
});

// ── #1757: forge cannot create branches → the epic runs WITHOUT an integration branch ───────────
//
// On Gitea/local (no `ensureBranch`) every child bases on the default branch and merges straight
// into it. The epic still PROGRESSES (a merged child closes its issue; done-ness is
// `integrationMerged || issueClosed`) — but it is not running the way the epic model implies, and
// that used to be visible only as a server-side console.warn. Surface it.

test("#1757 warns when the forge cannot create the integration branch", () => {
  const e = assembleEpic({
    ...BASE,
    subIssues: [{ number: 320, title: "EFI", url: "u320", body: "", closed: false, labels: [] }],
    integrationBranchSupported: false,
  });
  expect(e.warnings.join("\n")).toContain(NO_INTEGRATION_BRANCH_WARNING);
});

test("#1757 no warning on a branch-capable forge (and none for existing callers that omit the flag)", () => {
  const supported = assembleEpic({
    ...BASE,
    subIssues: [{ number: 320, title: "EFI", url: "u320", body: "", closed: false, labels: [] }],
    integrationBranchSupported: true,
  });
  const omitted = assembleEpic({
    ...BASE,
    subIssues: [{ number: 320, title: "EFI", url: "u320", body: "", closed: false, labels: [] }],
  });
  expect(supported.warnings.join("\n")).not.toContain(NO_INTEGRATION_BRANCH_WARNING);
  expect(omitted.warnings.join("\n")).not.toContain(NO_INTEGRATION_BRANCH_WARNING);
});

test("#1757 an UNRESOLVABLE forge does not warn (that would assert something we never checked)", () => {
  // `integrationBranchSupported` is false ONLY for a forge that resolved and genuinely lacks
  // ensureBranch. A missing forge is a different, unknown condition — the warning states a specific
  // fact ("this forge cannot create branches"), so asserting it when we couldn't even ask would
  // tell the operator something untrue. Drain maps no-forge → true (silent).
  const e = assembleEpic({
    ...BASE,
    subIssues: [{ number: 320, title: "EFI", url: "u320", body: "", closed: false, labels: [] }],
    integrationBranchSupported: true,
  });
  expect(e.warnings.join("\n")).not.toContain(NO_INTEGRATION_BRANCH_WARNING);
});

describe("withRetiredPrs (#3423)", () => {
  const kid = (number: number, over: Partial<EpicChild> = {}): EpicChild => ({
    number,
    title: `c${number}`,
    url: "",
    order: number,
    body: "",
    blockedBy: [],
    state: "in-review",
    sessionId: null,
    prNumber: null,
    issueClosed: false,
    integrationMerged: false,
    claimed: true,
    ...over,
  });
  const epicOf = (children: EpicChild[]) => ({ children }) as unknown as Epic;
  const fact = (
    sessionId: string,
    issueNumber: number,
    prNumber: number | null,
    over: Partial<DeliveryFact> = {},
  ): DeliveryFact =>
    ({
      sessionId,
      repoPath: "/r",
      desig: "",
      issueNumber,
      prNumber,
      createdAt: 1,
      prOpenedAt: 1,
      mergedAt: null,
      firstCiHeadSha: null,
      firstCiConclusion: null,
      ...over,
    }) as DeliveryFact;

  test("attaches the newest retired session's historical PR to a session-less in-review child", () => {
    const out = withRetiredPrs(epicOf([kid(5)]), new Set(["old", "new"]), [
      fact("old", 5, 13),
      fact("new", 5, 14, { createdAt: 2 }),
    ]);
    expect(out.children[0]!.retiredPrNumber).toBe(14);
    expect(out.children[0]!.archivedReview).toBeUndefined();
  });

  test("ignores merged PRs, non-retired sessions, live or non-review children", () => {
    const retired = new Set(["s5", "s6", "s7"]);
    const out = withRetiredPrs(
      epicOf([
        kid(5),
        kid(6),
        kid(7, { sessionId: "live", prNumber: 30 }),
        kid(8, { state: "blocked" }),
      ]),
      retired,
      [
        fact("s5", 5, 14, { mergedAt: 9 }),
        fact("operator", 6, 15),
        fact("s7", 7, 16),
        fact("s8", 8, 17),
      ],
    );
    expect(out.children.map((c) => c.retiredPrNumber)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe("assembleEpic: where a child runs", () => {
  const MAC = {
    instanceId: "a2222222-2222-4222-8222-222222222222",
    name: "macbook",
    platform: "macos",
  };
  const child = (number: number, labels: string[]) => ({
    number,
    title: `c${number}`,
    url: `u${number}`,
    body: "",
    closed: false,
    labels,
  });

  test("requirements come from the child's labels and its epic's", () => {
    const e = assembleEpic({
      ...BASE,
      subIssues: [child(1, ["requires-macos"]), child(2, ["parity"])],
      blockedBy: new Map(),
    });
    expect(e.children.find((c) => c.number === 1)!.requirements).toEqual(["xcode"]);
    expect(e.children.find((c) => c.number === 2)!.requirements).toBeUndefined();
    const inherited = assembleEpic({
      ...BASE,
      parentLabels: ["requires-macos", "ios-app"],
      subIssues: [child(2, ["parity"])],
      blockedBy: new Map(),
    });
    expect(inherited.children[0]!.requirements).toEqual(["xcode"]);
  });

  test("a child sent elsewhere runs there until its PR opens", () => {
    const base = { ...BASE, subIssues: [child(5, ["shepherd:active"])], blockedBy: new Map() };
    const running = assembleEpic({
      ...base,
      elsewhere: new Map([[5, { host: MAC, sessionId: "s-mac", prNumber: null }]]),
    });
    expect(running.children[0]).toMatchObject({
      state: "running",
      elsewhere: { host: MAC, sessionId: "s-mac" },
    });
    const review = assembleEpic({
      ...base,
      elsewhere: new Map([[5, { host: MAC, sessionId: "s-mac", prNumber: 77 }]]),
    });
    expect(review.children[0]!.state).toBe("in-review");
  });

  test("a local session wins over a record of the child elsewhere", () => {
    const e = assembleEpic({
      ...BASE,
      subIssues: [child(5, [])],
      blockedBy: new Map(),
      sessions: [{ id: "local", issueNumber: 5, prNumber: null }],
      elsewhere: new Map([[5, { host: MAC, sessionId: null, prNumber: null }]]),
    });
    expect(e.children[0]!.sessionId).toBe("local");
    expect(e.children[0]!.elsewhere).toBeUndefined();
  });
});
