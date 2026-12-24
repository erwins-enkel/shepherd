import { describe, expect, it } from "vitest";
import type { OverviewCheck, ReadinessOverview, ScoredRepo } from "#lib/types.js";
import {
  drainSplit,
  fileableChecks,
  groupCounts,
  nextRelease,
  rowState,
  shownRepos,
  sortRepos,
  staleRepos,
} from "./readiness-overview-view";

function repo(name: string, o: Partial<ScoredRepo> = {}): ScoredRepo {
  return {
    status: "scored",
    source: { kind: "remote", branch: "main", sha: "396cdf8112233", refreshed: true },
    path: `/r/${name}`,
    name,
    score: 50,
    before: 50,
    missing: { core: ["ci"], smaller: [], new: [] },
    autoDrain: false,
    autoMerge: false,
    autoLabel: "shepherd:auto",
    canFile: true,
    ...o,
  };
}
const none = { core: [], smaller: [], new: [] };
const behind = repo("behind", { score: 40 });
const worst = repo("worst", { score: 10 });
const risky = repo("risky", { score: 80, autoMerge: true });
const onlyNew = repo("only-new", { missing: { ...none, new: ["ts_strict"] }, autoDrain: true });
const complete = repo("complete", { missing: none, score: 100 });
const all = [behind, complete, onlyNew, risky, worst];

const names = (repos: ScoredRepo[]) => repos.map((r) => r.name);

describe("groups, order and search", () => {
  it("splits the repos into three disjoint groups", () => {
    expect(groupCounts(all)).toEqual({ behind: 3, "core-done": 1, complete: 1 });
  });

  it("puts unattended repos missing a core check first, then the lowest score", () => {
    expect(names(sortRepos(all))).toEqual(["risky", "worst", "behind", "only-new", "complete"]);
  });

  it("a picked check lists every repo missing it, whatever the group; search narrows", () => {
    const pick = { id: "ts_strict", tier: "new" } as const;
    expect(names(shownRepos(all, { group: "behind", pick, query: "" }))).toEqual(["only-new"]);
    expect(names(shownRepos(all, { group: "behind", pick: null, query: " RIS " }))).toEqual([
      "risky",
    ]);
  });
});

it("next release: counts the repos a new check would add to the list", () => {
  const check = (id: OverviewCheck["id"], becomesCoreNext: boolean) =>
    ({ id, becomesCoreNext }) as OverviewCheck;
  const o = {
    repos: [...all, { status: "failed", path: "/x", name: "x" }],
    checks: [check("ts_strict", true), check("ci", false)],
  } as ReadinessOverview;
  expect(nextRelease(o)).toEqual({ checks: ["ts_strict"], behind: 4 });
});

describe("rowState", () => {
  const ctx = {
    pick: null,
    operatorOnly: new Set(["protected_paths"] as const),
    issues: [],
    filing: false,
    result: undefined,
  };
  const two = repo("two", {
    missing: { core: ["ci"], smaller: ["formatter", "protected_paths"], new: [] },
  });
  const issue = (number: number, checks: ("ci" | "formatter")[]) => ({ number, url: "u", checks });

  it("never offers an operator setting", () => {
    expect(fileableChecks(two, null, ctx.operatorOnly)).toEqual(["ci", "formatter"]);
    expect(rowState(two, { ...ctx, pick: { id: "protected_paths", tier: "smaller" } }).kind).toBe(
      "operator",
    );
  });

  it("an open issue for some checks leaves the rest fileable; for all of them it doesn't", () => {
    const part = issue(1, ["ci"]);
    expect(rowState(two, { ...ctx, issues: [part] })).toEqual({
      kind: "ready",
      issues: [part],
      failure: null,
    });
    const both = [part, issue(2, ["formatter"])];
    expect(rowState(two, { ...ctx, issues: both })).toEqual({ kind: "open", issues: both });
    const pick = { id: "ci", tier: "core" } as const;
    expect(rowState(two, { ...ctx, pick, issues: both })).toEqual({ kind: "open", issues: [part] });
  });

  it("keeps a failed attempt retryable and names the reason", () => {
    const result = { kind: "failed", reason: "create_failed" } as const;
    expect(rowState(two, { ...ctx, result })).toMatchObject({
      kind: "ready",
      failure: "create_failed",
    });
  });

  it("no forge, complete, filing", () => {
    expect(rowState(repo("x", { canFile: false }), ctx).kind).toBe("no-forge");
    expect(rowState(complete, ctx).kind).toBe("complete");
    expect(rowState(two, { ...ctx, filing: true }).kind).toBe("filing");
  });
});

it("splits a selection into started and waiting", () => {
  expect(drainSplit([onlyNew, behind, worst])).toEqual({ starts: 1, waits: 2 });
});

it("names the repos whose score may miss merged work, scored or not", () => {
  const local = (reason: "no_remote" | "unresolved") => ({ kind: "checkout", reason }) as const;
  const offline = { kind: "remote", branch: "main", sha: "a", refreshed: false } as const;
  const repos: ReadinessOverview["repos"] = [
    repo("fresh"),
    repo("offline", { source: offline }),
    repo("local", { source: local("no_remote") }),
    { status: "not_scored", path: "/r/n", name: "unresolved", source: local("unresolved") },
    { status: "failed", path: "/r/f", name: "failed" },
  ];
  const overview = { version: "1", newVersions: [], checks: [], repos };
  expect(staleRepos(overview).map((r) => r.name)).toEqual(["offline", "unresolved"]);
});
