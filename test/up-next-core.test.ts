import { test, expect, describe } from "bun:test";
import {
  applyReadiness,
  buildSnapshot,
  excludeHiddenSections,
  PRIORITY_CAP,
  REPO_CAP,
  type RepoInput,
  type EpicUnitInput,
  type UpNextSnapshot,
  type UpNextSection,
  type UpNextItem,
} from "../src/up-next-core";
import type { Issue, PullRequest } from "../src/forge/types";
import { buildUpNextPrs } from "../src/up-next-prs";
import { DEFAULT_ISSUE_FILTER, type IssueFilterSettings } from "../src/issue-filter";

function issue(number: number, over: Partial<Issue> = {}): Issue {
  return {
    number,
    title: `t${number}`,
    body: `body${number}`,
    url: `https://x/${number}`,
    labels: [],
    createdAt: number, // default: createdAt == number so "oldest" == lowest number
    assignees: [],
    ...over,
  };
}

function repo(over: Partial<RepoInput> = {}): RepoInput {
  return {
    repoPath: "/r/a",
    repoSlug: "o/a",
    repoLabel: "a",
    lastUsedAt: 0,
    viewer: null,
    isFork: false,
    openIssues: [],
    epics: [],
    subIssueNumbers: [],
    linkedIssueNumbers: [],
    ...over,
  };
}

function epic(over: Partial<EpicUnitInput> = {}): EpicUnitInput {
  return {
    parentNumber: 100,
    parentTitle: "epic",
    parentUrl: "https://x/100",
    parentCreatedAt: 100,
    parentLabels: [],
    parentAssignees: [],
    memberNumbers: [],
    candidate: null,
    ...over,
  };
}

const NOW = 1_000_000;
const sections = (r: RepoInput[]) => buildSnapshot(r, NOW).sections;
const repoSection = (r: RepoInput[], path: string) =>
  sections(r).find((s) => s.kind === "repo" && s.repoPath === path);
const prioritySection = (r: RepoInput[]) => sections(r).find((s) => s.kind === "priority");

describe("classification", () => {
  test("bug labels (bug / type/bug / type:bug) → bug kind", () => {
    for (const l of ["bug", "type/bug", "type:bug", "BUG"]) {
      const r = [repo({ openIssues: [issue(1, { labels: [l] })] })];
      expect(repoSection(r, "/r/a")!.items[0]!.kind).toBe("bug");
    }
  });
  test("non-bug issue → feature kind (default)", () => {
    const r = [repo({ openIssues: [issue(1, { labels: ["enhancement"] }), issue(2)] })];
    const items = repoSection(r, "/r/a")!.items;
    expect(items.every((i) => i.kind === "feature")).toBe(true);
  });
});

describe("author", () => {
  test("standalone item carries the issue's author; epic unit carries none (child author unlisted)", () => {
    const r = [
      repo({
        openIssues: [issue(1, { author: "alice" }), issue(2)],
        epics: [
          epic({
            memberNumbers: [2],
            parentAuthor: "carol",
            candidate: issue(2, { author: "bob" }),
          }),
        ],
      }),
    ];
    const items = repoSection(r, "/r/a")!.items;
    expect(items.find((i) => i.number === 1)!.author).toBe("alice");
    expect(items.find((i) => i.kind === "epic")!.author).toBeUndefined();
  });
});

describe("labels", () => {
  test("standalone item carries the issue's labels and available forge colors", () => {
    const r = [
      repo({
        openIssues: [
          issue(1, {
            labels: ["enhancement", "bug"],
            labelColors: { enhancement: "#111111", bug: "#d73a4a" },
          }),
        ],
      }),
    ];
    const item = repoSection(r, "/r/a")!.items[0]!;
    expect(item.labels).toEqual(["enhancement", "bug"]);
    expect(item.labelColors).toEqual({ enhancement: "#111111", bug: "#d73a4a" });
  });
  test("epic unit carries the PARENT's labels and colors, not the candidate child's", () => {
    const r = [
      repo({
        openIssues: [issue(1), issue(2)],
        epics: [
          epic({
            parentNumber: 100,
            memberNumbers: [2],
            parentLabels: ["enhancement", "epic"],
            parentLabelColors: { enhancement: "#111111", epic: "#7057ff" },
            candidate: issue(2, {
              labels: ["unrelated-child-label"],
              labelColors: { "unrelated-child-label": "#ffffff" },
            }),
          }),
        ],
      }),
    ];
    const epicRow = repoSection(r, "/r/a")!.items.find((i) => i.kind === "epic")!;
    expect(epicRow.labels).toEqual(["enhancement", "epic"]);
    expect(epicRow.labelColors).toEqual({ enhancement: "#111111", epic: "#7057ff" });
  });
});

describe("exclusions", () => {
  test("shepherd:active is excluded", () => {
    const r = [repo({ openIssues: [issue(1, { labels: ["shepherd:active"] }), issue(2)] })];
    expect(repoSection(r, "/r/a")!.items.map((i) => i.number)).toEqual([2]);
  });
  test("wontfix / blocked excluded (case-insensitive)", () => {
    const r = [
      repo({
        openIssues: [
          issue(1, { labels: ["WontFix"] }),
          issue(2, { labels: ["blocked"] }),
          issue(3),
        ],
      }),
    ];
    expect(repoSection(r, "/r/a")!.items.map((i) => i.number)).toEqual([3]);
  });
  test("blocked-word label variants excluded (word-boundary, mirrors UI isBlocked)", () => {
    // Up Next only lists startable work, so any blocked-word label is dropped — not just the
    // exact `blocked`. `unblocked` has no word boundary before "blocked", so it is NOT excluded.
    const r = [
      repo({
        openIssues: [
          issue(1, { labels: ["blocked-upstream"] }),
          issue(2, { labels: ["status:blocked"] }),
          issue(3, { labels: ["unblocked"] }),
          issue(4),
        ],
      }),
    ];
    expect(repoSection(r, "/r/a")!.items.map((i) => i.number)).toEqual([3, 4]);
  });
  test("bot-authored issues excluded (dependabot + [bot] suffix)", () => {
    const r = [
      repo({
        openIssues: [
          issue(1, { author: "dependabot[bot]" }),
          issue(2, { author: "app/dependabot" }),
          issue(3, { author: "renovate[bot]" }),
          issue(4, { author: "alice" }),
          issue(5),
        ],
      }),
    ];
    expect(repoSection(r, "/r/a")!.items.map((i) => i.number)).toEqual([4, 5]);
  });
  test("issue with an open linked PR excluded (best-effort secondary)", () => {
    const r = [repo({ openIssues: [issue(1), issue(2)], linkedIssueNumbers: [1] })];
    expect(repoSection(r, "/r/a")!.items.map((i) => i.number)).toEqual([2]);
  });
  test("standalone issue with an open blocker excluded; empty/undefined blockedBy included (#1622)", () => {
    const r = [
      repo({
        openIssues: [
          issue(1, { blockedBy: [1642] }),
          issue(2, { blockedBy: [] }),
          issue(3), // blockedBy undefined
        ],
      }),
    ];
    expect(repoSection(r, "/r/a")!.items.map((i) => i.number)).toEqual([2, 3]);
  });
  test("blocked-by exclusion is independent of the `blocked` LABEL path", () => {
    // #1 has an open blocker but no `blocked` label — must still be excluded via blockedBy alone.
    const r = [repo({ openIssues: [issue(1, { blockedBy: [99], labels: [] }), issue(2)] })];
    expect(repoSection(r, "/r/a")!.items.map((i) => i.number)).toEqual([2]);
  });
  test("fully-excluded repo emits no section", () => {
    const r = [repo({ openIssues: [issue(1, { labels: ["shepherd:active"] })] })];
    expect(repoSection(r, "/r/a")).toBeUndefined();
  });
});

describe("assignee filter — mine & unassigned (#824)", () => {
  test("standalone: keeps unassigned & mine, drops assigned-solely-to-others", () => {
    const r = [
      repo({
        viewer: "me",
        openIssues: [
          issue(1), // unassigned → keep
          issue(2, { assignees: ["me"] }), // mine → keep
          issue(3, { assignees: ["other"] }), // solely others → drop
          issue(4, { assignees: ["other", "me"] }), // mine + others → keep
        ],
      }),
    ];
    expect(repoSection(r, "/r/a")!.items.map((i) => i.number)).toEqual([1, 2, 4]);
  });
  test("standalone: viewer null fails open (no assignee filtering)", () => {
    const r = [
      repo({
        viewer: null,
        openIssues: [issue(1, { assignees: ["other"] }), issue(2, { assignees: ["a", "b"] })],
      }),
    ];
    expect(repoSection(r, "/r/a")!.items.map((i) => i.number)).toEqual([1, 2]);
  });
  test("epic unit: filtered by PARENT assignees, not the candidate child", () => {
    // Parent assigned solely to "other" → unit hidden even though the candidate child carries
    // no assignees (the child is synthesized with assignees:[]).
    const r = [
      repo({
        viewer: "me",
        epics: [epic({ parentAssignees: ["other"], memberNumbers: [2], candidate: issue(2) })],
      }),
    ];
    expect(repoSection(r, "/r/a")).toBeUndefined();
  });
  test("epic unit: parent unassigned / mine surfaces; viewer null keeps it", () => {
    const mkRepo = (viewer: string | null, parentAssignees: string[]) =>
      repo({
        viewer,
        epics: [epic({ parentAssignees, memberNumbers: [2], candidate: issue(2) })],
      });
    for (const r of [
      mkRepo("me", []), // parent unassigned → keep
      mkRepo("me", ["me"]), // parent mine → keep
      mkRepo(null, ["other"]), // unknown "me" → fail open → keep
    ]) {
      const items = repoSection([r], "/r/a")!.items;
      expect(items.filter((i) => i.kind === "epic")).toHaveLength(1);
    }
  });
});

describe("epics as one unit", () => {
  test("epic children are removed from the flat list and collapsed to one unit", () => {
    const r = [
      repo({
        openIssues: [issue(1), issue(2), issue(3)],
        epics: [
          epic({
            parentNumber: 100,
            parentCreatedAt: 5,
            memberNumbers: [2, 3],
            candidate: issue(2),
          }),
        ],
      }),
    ];
    const items = repoSection(r, "/r/a")!.items;
    // #2,#3 collapsed; one epic unit (keyed by child #2) + standalone #1.
    const epicItems = items.filter((i) => i.kind === "epic");
    expect(epicItems).toHaveLength(1);
    expect(epicItems[0]!.number).toBe(2);
    expect(epicItems[0]!.epicParent).toEqual({ number: 100, title: "epic" });
    // #2 must NOT also appear as a standalone non-epic row.
    expect(items.filter((i) => i.number === 2 && i.kind !== "epic")).toHaveLength(0);
    // #3 (other member) is gone entirely.
    expect(items.find((i) => i.number === 3)).toBeUndefined();
  });
  test("native sub-issue numbers are removed from the flat list (orphan off-page child)", () => {
    // #7 is a native sub-issue whose parent is off-page (no epic unit built) → must not list.
    const r = [repo({ openIssues: [issue(7), issue(8)], subIssueNumbers: [7] })];
    expect(repoSection(r, "/r/a")!.items.map((i) => i.number)).toEqual([8]);
  });
  test("epic with no actionable candidate is suppressed", () => {
    const r = [
      repo({ openIssues: [issue(1)], epics: [epic({ memberNumbers: [1], candidate: null })] }),
    ];
    const sec = repoSection(r, "/r/a");
    // #1 removed as a member; no candidate → no epic row → no section at all.
    expect(sec).toBeUndefined();
  });
  test("epic unit is aged by the PARENT createdAt, not the child", () => {
    // child #2 createdAt=2 (young), parent createdAt=1 (old) → epic sorts before bug #5.
    const r = [
      repo({
        openIssues: [issue(5, { labels: ["bug"], createdAt: 1 }), issue(2, { createdAt: 2 })],
        epics: [
          epic({ parentCreatedAt: 1, memberNumbers: [2], candidate: issue(2, { createdAt: 2 }) }),
        ],
      }),
    ];
    const items = repoSection(r, "/r/a")!.items;
    expect(items[0]!.kind).toBe("epic"); // epic tier wins anyway
    expect(items[0]!.createdAt).toBe(1); // aged by parent
  });
  test("priority epic (priority parent) goes to the Priority section", () => {
    const r = [
      repo({
        epics: [
          epic({
            parentLabels: ["shepherd:priority"],
            memberNumbers: [2],
            candidate: issue(2),
          }),
        ],
      }),
    ];
    const p = prioritySection(r);
    expect(p!.items.map((i) => i.number)).toEqual([2]);
    expect(p!.items[0]!.priority).toBe(true);
    expect(repoSection(r, "/r/a")).toBeUndefined(); // pulled out of repo section
  });
  test("epic whose child has a linked PR is suppressed", () => {
    const r = [
      repo({
        epics: [epic({ memberNumbers: [2], candidate: issue(2) })],
        linkedIssueNumbers: [2],
      }),
    ];
    expect(repoSection(r, "/r/a")).toBeUndefined();
  });
  test("epic unit suppressed when its parent has an open blocker; not when empty (#1622)", () => {
    const blocked = [
      repo({
        epics: [epic({ memberNumbers: [2], candidate: issue(2), parentBlockedBy: [99] })],
      }),
    ];
    expect(repoSection(blocked, "/r/a")).toBeUndefined();
    const notBlocked = [
      repo({
        epics: [epic({ memberNumbers: [2], candidate: issue(2), parentBlockedBy: [] })],
      }),
    ];
    expect(repoSection(notBlocked, "/r/a")!.items.filter((i) => i.kind === "epic")).toHaveLength(1);
  });
});

describe("epics sharing their next child (#4751)", () => {
  const ME = "me";
  // #7 is next in both epics; the newer one is listed first so input order can't pick the winner.
  const shared = (newer: Partial<EpicUnitInput> = {}, older: Partial<EpicUnitInput> = {}) =>
    repo({
      viewer: ME,
      openIssues: [issue(1), issue(7)],
      epics: [
        epic({
          parentNumber: 200,
          parentTitle: "newer",
          parentCreatedAt: 200,
          parentLabels: ["tracking", "newer"],
          memberNumbers: [7],
          candidate: issue(7),
          ...newer,
        }),
        epic({
          parentNumber: 100,
          parentTitle: "older",
          parentCreatedAt: 100,
          parentLabels: ["tracking"],
          memberNumbers: [7],
          candidate: issue(7),
          ...older,
        }),
      ],
    });
  const build = (r: RepoInput[], filter: Partial<IssueFilterSettings> = {}) =>
    buildSnapshot(r, NOW, null, 0, { ...DEFAULT_ISSUE_FILTER, ...filter });
  const rows = (snap: UpNextSnapshot) => snap.sections.flatMap((s) => s.items);

  test("same band: one row, carrying the older epic's labels, age and parent", () => {
    const section = repoSection([shared()], "/r/a")!;
    expect(section.items.map((i) => i.number)).toEqual([7, 1]);
    expect(section.totalCount).toBe(2);
    expect(section.items[0]).toMatchObject({
      labels: ["tracking"],
      createdAt: 100,
      epicParent: { number: 100, title: "older" },
    });
  });

  test("equal age: the lower parent number wins", () => {
    const [row] = rows(build([shared({ parentCreatedAt: 100 })]));
    expect(row!.epicParent!.number).toBe(100);
  });

  test("both priority: the priority section holds one row", () => {
    const labels = { parentLabels: ["shepherd:priority"] };
    const snap = build([shared(labels, labels)]);
    expect(snap.sections[0]!.items.map((i) => i.epicParent!.number)).toEqual([100]);
    expect(rows(snap).map((i) => i.number)).toEqual([7, 1]);
  });

  test("the priority epic wins over an older non-priority one", () => {
    const snap = build([shared({ parentLabels: ["shepherd:priority"] })]);
    expect(snap.sections.map((s) => [s.kind, s.items.map((i) => i.number)])).toEqual([
      ["priority", [7]],
      ["repo", [1]],
    ]);
  });

  test("an epic the filter hides never swallows one it shows", () => {
    const snap = build([
      shared({ parentLabels: ["shepherd:priority"], parentAssignees: ["other"] }),
    ]);
    expect(rows(snap).map((i) => [i.number, i.epicParent?.number])).toEqual([
      [7, 100],
      [1, undefined],
    ]);
    expect(snap.filter.hiddenCount).toBe(0);
    expect(snap.filter.hiddenByRepo).toEqual({});
  });

  test("hidden under both epics counts as one hidden issue", () => {
    const other = { parentAssignees: ["other"] };
    const snap = build([shared(other, other)]);
    expect(rows(snap).map((i) => i.number)).toEqual([1]);
    expect(snap.filter.hiddenCount).toBe(1);
    expect(snap.filter.hiddenBy).toEqual({ scope: 1, forks: 0, labels: 0, repo: 0 });
    expect(snap.filter.hiddenByRepo).toEqual({ "/r/a": 1 });
  });

  test("optionCounts count the issue once, matching what each option lists", () => {
    const r = [shared({ parentAssignees: [ME] }, { parentAssignees: ["other"] })];
    const { optionCounts } = build(r).filter;
    expect(optionCounts.scope).toEqual({ all: 2, mine_unassigned: 2, mine: 1 });
    for (const scope of ["all", "mine_unassigned", "mine"] as const)
      expect(rows(build(r, { scope })).length).toBe(optionCounts.scope[scope]);
  });

  test("the same number in two repos keeps both rows", () => {
    const snap = build([shared(), { ...shared(), repoPath: "/r/b", repoLabel: "b" }]);
    expect(rows(snap).map((i) => `${i.repoPath}#${i.number}`)).toEqual([
      "/r/a#7",
      "/r/a#1",
      "/r/b#7",
      "/r/b#1",
    ]);
  });
});

describe("ranking", () => {
  test("priority section: warm-first across repos, then oldest age", () => {
    const warm = repo({
      repoPath: "/r/warm",
      repoLabel: "warm",
      lastUsedAt: 999,
      openIssues: [
        issue(10, { labels: ["shepherd:priority"], createdAt: 50 }),
        issue(11, { labels: ["shepherd:priority"], createdAt: 20 }),
      ],
    });
    const cold = repo({
      repoPath: "/r/cold",
      repoLabel: "cold",
      lastUsedAt: 1,
      openIssues: [issue(20, { labels: ["shepherd:priority"], createdAt: 5 })],
    });
    const p = prioritySection([cold, warm])!;
    // warm repo first (both its items), oldest-age-first within repo; cold last.
    expect(p.items.map((i) => i.number)).toEqual([11, 10, 20]);
  });
  test("within a repo: epic-unit → bug → feature, then oldest age", () => {
    const r = [
      repo({
        openIssues: [
          issue(1, { labels: ["bug"], createdAt: 30 }),
          issue(2, { createdAt: 10 }), // feature
          issue(3, { labels: ["bug"], createdAt: 40 }),
          issue(9, { createdAt: 99 }), // epic child
        ],
        epics: [epic({ parentCreatedAt: 1, memberNumbers: [9], candidate: issue(9) })],
      }),
    ];
    const items = repoSection(r, "/r/a")!.items;
    expect(items.map((i) => i.kind)).toEqual(["epic", "bug", "bug", "feature"]);
    expect(items.map((i) => i.number)).toEqual([9, 1, 3, 2]); // bugs oldest-first
  });
  test("repo sections appear in warm order", () => {
    const a = repo({ repoPath: "/r/a", repoLabel: "a", lastUsedAt: 10, openIssues: [issue(1)] });
    const b = repo({ repoPath: "/r/b", repoLabel: "b", lastUsedAt: 99, openIssues: [issue(1)] });
    const repoSecs = sections([a, b]).filter((s) => s.kind === "repo");
    expect(repoSecs.map((s) => s.repoPath)).toEqual(["/r/b", "/r/a"]);
  });
});

describe("caps", () => {
  test("repo section returns the full list + totalCount (UI caps display at REPO_CAP)", () => {
    const many = Array.from({ length: REPO_CAP + 4 }, (_, i) => issue(i + 1));
    const sec = repoSection([repo({ openIssues: many })], "/r/a")!;
    expect(sec.items).toHaveLength(REPO_CAP + 4);
    expect(sec.totalCount).toBe(REPO_CAP + 4);
  });
  test("priority section returns the full list + totalCount (UI caps display at PRIORITY_CAP)", () => {
    const many = Array.from({ length: PRIORITY_CAP + 3 }, (_, i) =>
      issue(i + 1, { labels: ["shepherd:priority"] }),
    );
    const p = prioritySection([repo({ openIssues: many })])!;
    expect(p.items).toHaveLength(PRIORITY_CAP + 3);
    expect(p.totalCount).toBe(PRIORITY_CAP + 3);
  });
});

describe("snapshot shape", () => {
  test("priority section first, then repo sections; carries repoCount + fallback", () => {
    const r = [
      repo({
        repoPath: "/r/a",
        openIssues: [issue(1, { labels: ["shepherd:priority"] }), issue(2)],
      }),
    ];
    const snap = buildSnapshot(r, NOW, "warm-repos-only");
    expect(snap.generatedAt).toBe(NOW);
    expect(snap.repoCount).toBe(1);
    expect(snap.fallback).toBe("warm-repos-only");
    expect(snap.sections[0]!.kind).toBe("priority");
    expect(snap.sections[1]!.kind).toBe("repo");
  });
  test("empty input → no sections", () => {
    expect(buildSnapshot([], NOW).sections).toEqual([]);
  });
});

// ── excludeHiddenSections ────────────────────────────────────────────────────

function makeItem(repoPath: string, num: number): UpNextItem {
  return {
    repoPath,
    repoSlug: "o/r",
    repoLabel: "r",
    number: num,
    title: `t${num}`,
    url: `https://x/${num}`,
    kind: "feature",
    priority: false,
    createdAt: num,
    labels: [],
    issueRef: { number: num, url: `https://x/${num}`, title: `t${num}` },
    fromFork: false,
    mine: false,
  };
}

function makeRepoSection(repoPath: string, items: UpNextItem[] = []): UpNextSection {
  return {
    kind: "repo",
    repoPath,
    repoSlug: "o/r",
    repoLabel: "r",
    items,
    totalCount: items.length,
  };
}

function makePrioritySection(items: UpNextItem[]): UpNextSection {
  return {
    kind: "priority",
    repoPath: null,
    repoSlug: null,
    repoLabel: null,
    items,
    totalCount: items.length,
  };
}

function makePr(number: number): PullRequest {
  return {
    number,
    title: `pr${number}`,
    url: `https://x/pull/${number}`,
    author: "me",
    kind: "regular",
    createdAt: number,
    isDraft: false,
    mergeable: true,
    checks: "success",
    jobs: [],
  };
}

function makeSnap(sections: UpNextSection[], repoCount: number): UpNextSnapshot {
  return {
    generatedAt: 1000,
    sections,
    repoCount,
    fallback: null,
    failedRepoCount: 0,
    filter: buildSnapshot([], 0).filter,
  };
}

describe("excludeHiddenSections", () => {
  test("(e) hidden repo section removed; repoCount decremented", () => {
    const snap = makeSnap([makeRepoSection("/r/a"), makeRepoSection("/r/b")], 2);
    const result = excludeHiddenSections(snap, new Set(["/r/a"]));
    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]!.repoPath).toBe("/r/b");
    expect(result.repoCount).toBe(1);
    expect(result.generatedAt).toBe(snap.generatedAt);
    expect(result.fallback).toBe(snap.fallback);
  });

  test("(f) hidden repo item dropped from priority; section dropped when empty", () => {
    const item = makeItem("/r/a", 1);
    const snap = makeSnap([makePrioritySection([item]), makeRepoSection("/r/a", [item])], 1);
    const result = excludeHiddenSections(snap, new Set(["/r/a"]));
    expect(result.sections).toHaveLength(0);
    expect(result.repoCount).toBe(0);
  });

  test("(f2) priority section partially filtered; totalCount recomputed; non-hidden repo kept", () => {
    const itemA = makeItem("/r/a", 1);
    const itemB = makeItem("/r/b", 2);
    const snap = makeSnap(
      [
        makePrioritySection([itemA, itemB]),
        makeRepoSection("/r/a", [itemA]),
        makeRepoSection("/r/b", [itemB]),
      ],
      2,
    );
    const result = excludeHiddenSections(snap, new Set(["/r/a"]));
    const pSec = result.sections.find((s) => s.kind === "priority");
    expect(pSec).toBeDefined();
    expect(pSec!.items.map((i) => i.number)).toEqual([2]);
    expect(pSec!.totalCount).toBe(1);
    const repoSecs = result.sections.filter((s) => s.kind === "repo");
    expect(repoSecs).toHaveLength(1);
    expect(repoSecs[0]!.repoPath).toBe("/r/b");
    expect(result.repoCount).toBe(1);
  });

  test("(g) empty hiddenRaw → same snapshot reference returned (fast-path)", () => {
    const snap = makeSnap([makeRepoSection("/r/a")], 1);
    expect(excludeHiddenSections(snap, new Set())).toBe(snap);
  });

  test("(g2) non-empty hiddenRaw with no match → sections and repoCount unchanged", () => {
    const snap = makeSnap([makeRepoSection("/r/a")], 1);
    const result = excludeHiddenSections(snap, new Set(["/r/z"]));
    expect(result.sections).toHaveLength(1);
    expect(result.repoCount).toBe(1);
  });

  test("(h) a hidden repo's pull requests are dropped too", () => {
    const prs = buildUpNextPrs(
      [
        {
          repoPath: "/r/a",
          repoSlug: "o/a",
          repoLabel: "a",
          viewer: "me",
          isFork: false,
          openPrs: [makePr(1)],
        },
        {
          repoPath: "/r/b",
          repoSlug: "o/b",
          repoLabel: "b",
          viewer: "me",
          isFork: false,
          openPrs: [makePr(2)],
        },
      ],
      DEFAULT_ISSUE_FILTER,
      () => undefined,
    );
    const snap = {
      ...makeSnap([makeRepoSection("/r/a"), makeRepoSection("/r/b")], 2),
      pullRequests: prs,
    };
    const result = excludeHiddenSections(snap, new Set(["/r/a"]));
    expect(result.pullRequests!.map((p) => p.repoPath)).toEqual(["/r/b"]);
  });
});

describe("applyReadiness (#2535)", () => {
  // Two warm-ordered repos plus cross-repo priority items: /r/a is warmer than /r/b.
  const snap = () =>
    buildSnapshot(
      [
        repo({
          repoPath: "/r/a",
          lastUsedAt: 10,
          openIssues: [
            issue(1),
            issue(2, { labels: ["bug"] }),
            issue(3),
            issue(4),
            issue(5, { labels: ["shepherd:priority"], createdAt: 50 }),
          ],
        }),
        repo({
          repoPath: "/r/b",
          repoLabel: "b",
          lastUsedAt: 5,
          openIssues: [
            issue(6),
            issue(7),
            issue(8, { labels: ["shepherd:priority"], createdAt: 1 }),
          ],
        }),
      ],
      NOW,
    );
  const order = (s: UpNextSnapshot) => s.sections.map((x) => x.items.map((i) => i.number));
  const scores =
    (m: Record<number, number>) =>
    (i: UpNextItem): number | null =>
      m[i.number] ?? null;

  test("all-null scores are the identity", () => {
    const raw = snap();
    const out = applyReadiness(raw, () => null);
    expect(order(out)).toEqual(order(raw));
    expect(out).toEqual(raw);
  });

  test("reorders within a section by band, stable inside each band", () => {
    const raw = snap();
    // repo a (non-priority) today: [2 (bug), 1, 3, 4]. 4 ready, 2 not-ready, 1/3 unscored (maybe).
    expect(raw.sections[1]!.items.map((i) => i.number)).toEqual([2, 1, 3, 4]);
    const out = applyReadiness(raw, scores({ 4: 0.9, 2: 0.1 }));
    expect(out.sections[1]!.items.map((i) => i.number)).toEqual([4, 1, 3, 2]);
    // Two ready items keep their compareInRepo order relative to each other.
    const both = applyReadiness(raw, scores({ 4: 0.9, 3: 0.95 }));
    expect(both.sections[1]!.items.map((i) => i.number)).toEqual([3, 4, 2, 1]);
  });

  test("never reorders sections or moves items between them; totalCount unchanged", () => {
    const raw = snap();
    const out = applyReadiness(raw, scores({ 1: 0, 2: 0, 3: 0, 4: 0, 6: 1, 7: 1, 5: 0, 8: 1 }));
    expect(out.sections.map((x) => [x.kind, x.repoPath, x.totalCount])).toEqual(
      raw.sections.map((x) => [x.kind, x.repoPath, x.totalCount]),
    );
    out.sections.forEach((sec, i) =>
      expect([...sec.items.map((x) => x.number)].sort()).toEqual(
        [...raw.sections[i]!.items.map((x) => x.number)].sort(),
      ),
    );
  });

  test("priority section keeps its cross-repo warm order within a band", () => {
    const raw = snap();
    // Warm-first: /r/a's #5 before /r/b's #8, despite #8 being older.
    expect(raw.sections[0]!.items.map((i) => i.number)).toEqual([5, 8]);
    expect(
      applyReadiness(raw, scores({ 5: 0.9, 8: 0.9 })).sections[0]!.items.map((i) => i.number),
    ).toEqual([5, 8]);
    // A band difference is the only thing that reorders it.
    expect(applyReadiness(raw, scores({ 5: 0.1 })).sections[0]!.items.map((i) => i.number)).toEqual(
      [8, 5],
    );
  });

  test("does not mutate the input snapshot", () => {
    const raw = snap();
    const before = order(raw);
    applyReadiness(raw, scores({ 4: 0.9, 2: 0.1 }));
    expect(order(raw)).toEqual(before);
  });
});

test("snapshots omit bodies for priority, standalone and epic-child rows", () => {
  const body = "PRIVATE-BODY-MARKER".repeat(300);
  const snap = buildSnapshot(
    [
      repo({
        openIssues: [issue(1, { body, labels: ["shepherd:priority"] }), issue(2, { body })],
        epics: [epic({ candidate: issue(3, { body }), memberNumbers: [3] })],
      }),
    ],
    NOW,
  );
  const items = snap.sections.flatMap((s) => s.items);
  expect(items.map((i) => i.number).sort()).toEqual([1, 2, 3]);
  for (const item of items) expect(Object.hasOwn(item.issueRef, "body")).toBe(false);
  expect(JSON.stringify(snap)).not.toContain("PRIVATE-BODY-MARKER");
});

// ── issue filter (#3017) ─────────────────────────────────────────────────────

describe("issue filter", () => {
  const ME = "me";
  const nums = (snap: UpNextSnapshot) => snap.sections.flatMap((s) => s.items.map((i) => i.number));
  const build = (r: RepoInput[], filter: Partial<IssueFilterSettings> = {}) =>
    buildSnapshot(r, NOW, null, 0, { ...DEFAULT_ISSUE_FILTER, ...filter });

  // A mixed two-repo queue: priority, bug, feature, epic, assigned-to-others, mine, excluded.
  const mixed = (): RepoInput[] => [
    repo({
      repoPath: "/r/a",
      lastUsedAt: 2,
      viewer: ME,
      openIssues: [
        issue(1, { labels: ["shepherd:priority"] }),
        issue(2, { labels: ["bug"], assignees: [ME] }),
        issue(3, { assignees: ["other"] }), // hidden by #824 today
        issue(4),
        issue(5, { labels: ["shepherd:active"] }), // excluded, not "hidden by the filter"
        issue(6, { labels: ["bug"], assignees: ["other", ME] }),
        issue(100),
      ],
      epics: [
        epic({ candidate: issue(101), memberNumbers: [101] }),
        epic({
          parentNumber: 200,
          parentAssignees: ["other"],
          candidate: issue(201),
          memberNumbers: [201],
        }), // hidden by #824 (keyed on the parent)
      ],
      linkedIssueNumbers: [],
    }),
    repo({
      repoPath: "/r/b",
      repoLabel: "b",
      lastUsedAt: 1,
      viewer: null, // fails open
      openIssues: [issue(7, { assignees: ["other"] }), issue(8, { labels: ["shepherd:priority"] })],
    }),
  ];

  test("default settings reproduce today's snapshot (same items, same order)", () => {
    const snap = buildSnapshot(mixed(), NOW);
    expect(snap.sections.map((s) => [s.kind, s.repoPath, s.items.map((i) => i.number)])).toEqual([
      ["priority", null, [1, 8]],
      ["repo", "/r/a", [101, 2, 6, 4]],
      ["repo", "/r/b", [7]],
    ]);
    expect(build(mixed())).toEqual(snap);
    expect(snap.filter.hiddenCount).toBe(2);
    expect(snap.filter.hiddenBy).toEqual({ scope: 2, forks: 0, labels: 0, repo: 0 });
    expect(snap.filter.hiddenByRepo).toEqual({ "/r/a": 2 });
  });

  test("the one default divergence from #824: an issue I authored but others hold now shows", () => {
    const r = [repo({ viewer: ME, openIssues: [issue(1, { author: ME, assignees: ["other"] })] })];
    expect(nums(build(r))).toEqual([1]);
    expect(nums(build(r, { scope: "mine" }))).toEqual([1]);
  });

  test("rows carry fromFork and mine", () => {
    const r = [
      repo({
        viewer: ME,
        isFork: true,
        openIssues: [issue(1, { assignees: [ME] }), issue(2)],
      }),
    ];
    const items = build(r).sections[0]!.items;
    expect(items.map((i) => [i.number, i.fromFork, i.mine])).toEqual([
      [1, true, true],
      [2, true, false],
    ]);
    const own = buildSnapshot([repo({ openIssues: [issue(1)] })], NOW).sections[0]!.items[0]!;
    expect([own.fromFork, own.mine]).toEqual([false, false]);
  });

  test("epic units use the parent's assignees, author and labels", () => {
    const r = [
      repo({
        viewer: ME,
        epics: [
          epic({
            parentNumber: 100,
            parentAuthor: ME,
            parentAssignees: ["other"],
            parentLabels: ["Design"],
            candidate: issue(101, { assignees: ["other"], labels: ["x"] }),
          }),
          epic({
            parentNumber: 200,
            parentAssignees: [ME],
            candidate: issue(201, { author: "other" }),
          }),
          epic({ parentNumber: 300, candidate: issue(301, { assignees: [ME] }) }),
        ],
      }),
    ];
    expect(nums(build(r, { scope: "mine" }))).toEqual([101, 201]);
    expect(build(r, { scope: "mine" }).sections[0]!.items.every((i) => i.mine)).toBe(true);
    expect(nums(build(r, { scope: "all", hiddenLabels: ["design"] }))).toEqual([201, 301]);
    expect(nums(build(r, { scope: "all", hiddenLabels: ["x"] }))).toEqual([101, 201, 301]);
  });

  test("forks: hide drops a fork repo, own keeps only mine there, viewer null fails open", () => {
    const fork = repo({
      repoPath: "/r/f",
      viewer: ME,
      isFork: true,
      openIssues: [issue(1, { author: ME }), issue(2)],
    });
    const anon = repo({ repoPath: "/r/n", viewer: null, isFork: true, openIssues: [issue(3)] });
    const plain = repo({ repoPath: "/r/p", viewer: ME, openIssues: [issue(4)] });
    const all = [fork, anon, plain];
    expect(nums(build(all, { forks: "own" })).sort()).toEqual([1, 3, 4]);
    expect(nums(build(all, { forks: "hide" }))).toEqual([4]);
    expect(build(all, { forks: "hide" }).filter.hiddenByRepo).toEqual({ "/r/f": 2, "/r/n": 1 });
  });

  test("hiddenBy counts each item once under the first rule (scope → forks → labels)", () => {
    const r = [
      repo({
        viewer: ME,
        isFork: true,
        openIssues: [
          issue(1, { assignees: ["other"], labels: ["wip"] }), // scope
          issue(2, { labels: ["wip"] }), // forks (not mine, in a fork)
          issue(3, { assignees: [ME], labels: ["WIP"] }), // labels
          issue(4, { assignees: [ME] }), // visible
        ],
      }),
    ];
    const snap = build(r, { scope: "mine_unassigned", forks: "own", hiddenLabels: ["wip"] });
    expect(nums(snap)).toEqual([4]);
    expect(snap.filter.hiddenCount).toBe(3);
    expect(snap.filter.hiddenBy).toEqual({ scope: 1, forks: 1, labels: 1, repo: 0 });
    expect(snap.filter.hiddenByRepo).toEqual({ "/r/a": 3 });
  });

  test("optionCounts: visible count per option, the other settings unchanged", () => {
    const r = [
      repo({
        repoPath: "/r/a",
        viewer: ME,
        openIssues: [issue(1, { assignees: [ME] }), issue(2), issue(3, { assignees: ["x"] })],
      }),
      repo({
        repoPath: "/r/f",
        viewer: ME,
        isFork: true,
        openIssues: [issue(4, { author: ME, labels: ["wip"] }), issue(5)],
      }),
    ];
    const snap = build(r, { scope: "all", forks: "own", hiddenLabels: ["wip"] });
    expect(snap.filter.optionCounts).toEqual({
      scope: { all: 3, mine_unassigned: 2, mine: 1 },
      forks: { all: 4, own: 3, hide: 3 },
    });
    expect(nums(snap).length).toBe(snap.filter.optionCounts.scope.all);
  });

  test("repo override beats the global scope/forks in both directions", () => {
    const r = [
      repo({
        repoPath: "/r/a",
        viewer: ME,
        openIssues: [issue(1, { assignees: [ME] }), issue(2)],
      }),
      repo({
        repoPath: "/r/f",
        repoLabel: "f",
        viewer: ME,
        isFork: true,
        openIssues: [issue(3, { assignees: ["x"] }), issue(4, { labels: ["wip"] })],
      }),
    ];
    // Hide a repo while the global setting shows everything.
    const hidden = build(r, { scope: "all", repoOverrides: { "/r/a": "hide" } });
    expect(nums(hidden).sort()).toEqual([3, 4]);
    expect(hidden.filter.hiddenBy).toEqual({ scope: 0, forks: 0, labels: 0, repo: 2 });
    expect(hidden.filter.hiddenByRepo).toEqual({ "/r/a": 2 });
    // Show everything in a fork while the global setting is own/mine; labels still apply.
    const shown = build(r, {
      scope: "mine",
      forks: "own",
      hiddenLabels: ["wip"],
      repoOverrides: { "/r/f": "all" },
    });
    expect(nums(shown).sort()).toEqual([1, 3]);
    expect(shown.filter.hiddenBy).toEqual({ scope: 1, forks: 0, labels: 1, repo: 0 });
    // A mine override drops under the repo bucket.
    const mine = build(r, { scope: "all", repoOverrides: { "/r/f": "mine" } });
    expect(mine.filter.hiddenBy).toEqual({ scope: 0, forks: 0, labels: 0, repo: 2 });
  });

  test("optionCounts: overridden repos are unaffected by the global options", () => {
    const r = [
      repo({
        repoPath: "/r/a",
        viewer: ME,
        openIssues: [issue(1), issue(2, { assignees: ["x"] })],
      }),
      repo({ repoPath: "/r/o", viewer: ME, openIssues: [issue(3, { assignees: ["x"] })] }),
    ];
    const snap = build(r, { scope: "all", repoOverrides: { "/r/o": "all" } });
    expect(snap.filter.optionCounts.scope).toEqual({ all: 3, mine_unassigned: 2, mine: 1 });
    expect(snap.filter.optionCounts.forks).toEqual({ all: 3, own: 3, hide: 3 });
  });

  test("excluded and linked-PR items are not counted as hidden", () => {
    const r = [
      repo({
        viewer: ME,
        openIssues: [
          issue(1, { assignees: ["x"], labels: ["wontfix"] }),
          issue(2, { assignees: ["x"] }),
        ],
        linkedIssueNumbers: [2],
      }),
    ];
    expect(build(r, { scope: "mine" }).filter.hiddenCount).toBe(0);
  });

  test("excludeHiddenSections drops hidden repos from hiddenByRepo and hiddenCount", () => {
    const snap = build(
      mixed().map((r) => ({ ...r, viewer: ME })),
      { scope: "mine" },
    );
    expect(snap.filter.hiddenByRepo).toEqual({ "/r/a": 5, "/r/b": 2 });
    expect(snap.filter.hiddenCount).toBe(7);
    const out = excludeHiddenSections(snap, new Set(["/r/b"]));
    expect(out.filter.hiddenByRepo).toEqual({ "/r/a": 5 });
    expect(out.filter.hiddenCount).toBe(5);
    expect(out.filter.hiddenBy).toEqual(snap.filter.hiddenBy);
  });
});
