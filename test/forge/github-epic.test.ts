import { test, expect, describe, setSystemTime } from "bun:test";
import { GithubForge } from "../../src/forge/github";
import type { GhRunner } from "../../src/forge/github";
import { graphRateLimit } from "../../src/forge/rate-limit";
import { setIssuesFreshness } from "../../src/forge/repo-freshness";
import {
  GithubReadCache,
  type GithubCacheRow,
  type GithubCacheStore,
} from "../../src/github-read-cache";

class MemoryStore implements GithubCacheStore {
  rows: GithubCacheRow[] = [];
  listGithubReadCache() {
    return this.rows.map((r) => ({ ...r }));
  }
  putGithubReadCache(row: GithubCacheRow) {
    this.deleteGithubReadCache(row.slug, row.kind, row.entryKey);
    this.rows.push({ ...row });
  }
  deleteGithubReadCache(slug: string, kind: string, entryKey?: string) {
    this.rows = this.rows.filter(
      (r) =>
        r.slug !== slug || r.kind !== kind || (entryKey !== undefined && r.entryKey !== entryKey),
    );
  }
}

function fakeRunner(responses: Record<string, string>) {
  const run = async (args: string[]): Promise<string> => {
    const path = args.find((a) => a.startsWith("repos/")) ?? args.slice(0, 2).join(" ");
    if (responses[path] === undefined) throw new Error("gh: 404");
    return responses[path];
  };
  return { run };
}

/** Build a recording GhRunner that returns responses in sequence. */
function sequenceRunner(responses: string[]): { run: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  let idx = 0;
  const run: GhRunner = async (args) => {
    calls.push(args);
    const resp = responses[idx++];
    if (resp === undefined) throw new Error("no more responses");
    return resp;
  };
  return { run, calls };
}

/** Build a recording GhRunner that always returns the same JSON and never ends. */
function infiniteRunner(response: string): { run: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  const run: GhRunner = async (args) => {
    calls.push(args);
    return response;
  };
  return { run, calls };
}

describe("GithubForge epic reads", () => {
  test("listSubIssues → children in order with native state/labels/body", async () => {
    const { run } = fakeRunner({
      "repos/o/r/issues/327/sub_issues": JSON.stringify([
        {
          number: 320,
          title: "EFI",
          html_url: "u320",
          body: "b320",
          state: "closed",
          labels: [{ name: "shepherd:active" }],
        },
        { number: 326, title: "Ont", html_url: "u326", body: "", state: "open", labels: [] },
      ]),
    });
    expect(await new GithubForge("o/r", {} as never, run).listSubIssues!(327)).toEqual([
      {
        number: 320,
        title: "EFI",
        url: "u320",
        body: "b320",
        closed: true,
        labels: ["shepherd:active"],
      },
      { number: 326, title: "Ont", url: "u326", body: "", closed: false, labels: [] },
    ]);
  });

  test("listBlockedBy → numbers", async () => {
    const { run } = fakeRunner({
      "repos/o/r/issues/323/dependencies/blocked_by": JSON.stringify([
        { number: 320 },
        { number: 322 },
      ]),
    });
    expect(await new GithubForge("o/r", {} as never, run).listBlockedBy!(323)).toEqual([320, 322]);
  });

  test("hasSubIssues → yes/no, and rejects when the read fails", async () => {
    const key = "repos/o/r/issues/327/sub_issues";
    const child = { number: 320, title: "EFI", html_url: "u320", state: "open" };
    const has = (reply: Record<string, string>) =>
      new GithubForge("o/r", {} as never, fakeRunner(reply).run).hasSubIssues!(327);
    expect(await has({ [key]: JSON.stringify([child]) })).toBe(true);
    expect(await has({ [key]: "[]" })).toBe(false);
    await expect(has({})).rejects.toThrow();
  });

  test("404 → [] (no native links)", async () => {
    expect(await new GithubForge("o/r", {} as never, fakeRunner({}).run).listSubIssues!(1)).toEqual(
      [],
    );
  });
});

describe("GithubForge listSubIssueSummaries", () => {
  test("single page: returns Map with entries filtered to total > 0, exactly 1 runner call", async () => {
    const page = JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { number: 1, subIssuesSummary: { total: 3, completed: 1 } },
              { number: 2, subIssuesSummary: { total: 0, completed: 0 } },
              { number: 3, subIssuesSummary: { total: 5, completed: 5 } },
            ],
          },
        },
      },
    });
    const { run, calls } = sequenceRunner([page]);
    const result = await new GithubForge("o/r", {} as never, run).listSubIssueSummaries!();
    expect(calls.length).toBe(1);
    expect(result.summaries.size).toBe(2);
    expect(result.summaries.get(1)).toEqual({ total: 3, completed: 1 });
    expect(result.summaries.get(2)).toBeUndefined(); // total === 0 excluded
    expect(result.summaries.get(3)).toEqual({ total: 5, completed: 5 });
    expect(result.subIssueNumbers).toEqual([]); // no nodes have parent set
  });

  test("runner throws → returns empty summaries and subIssueNumbers (no rethrow)", async () => {
    const run: GhRunner = async () => {
      throw new Error("network error");
    };
    const result = await new GithubForge("o/r", {} as never, run).listSubIssueSummaries!();
    expect(result.summaries).toBeInstanceOf(Map);
    expect(result.summaries.size).toBe(0);
    expect(result.subIssueNumbers).toEqual([]);
  });

  test("two-page cursor: collects both pages, 2 runner calls, second call passes endCursor from first", async () => {
    const page1 = JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: true, endCursor: "cursor-abc" },
            nodes: [{ number: 10, subIssuesSummary: { total: 2, completed: 0 } }],
          },
        },
      },
    });
    const page2 = JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ number: 20, subIssuesSummary: { total: 4, completed: 2 } }],
          },
        },
      },
    });
    const { run, calls } = sequenceRunner([page1, page2]);
    const result = await new GithubForge("o/r", {} as never, run).listSubIssueSummaries!();
    expect(calls.length).toBe(2);
    expect(result.summaries.size).toBe(2);
    expect(result.summaries.get(10)).toEqual({ total: 2, completed: 0 });
    expect(result.summaries.get(20)).toEqual({ total: 4, completed: 2 });
    expect(result.subIssueNumbers).toEqual([]); // no nodes have parent set
    // First call must NOT pass an endCursor field arg; second must pass cursor-abc.
    const firstCallArgs = calls[0]!.join(" ");
    const secondCallArgs = calls[1]!.join(" ");
    expect(firstCallArgs).not.toContain("cursor-abc");
    expect(secondCallArgs).toContain("cursor-abc");
    // Both calls use the graphql endpoint and refer to $endCursor + pageInfo.
    expect(firstCallArgs).toContain("graphql");
    expect(firstCallArgs).toContain("endCursor");
    expect(firstCallArgs).toContain("pageInfo");
    expect(firstCallArgs).not.toContain("title"); // counts-only query — no title/body fetched
  });

  test("cap: runner always returns hasNextPage:true → called at most MAX_SUMMARY_PAGES (2) times", async () => {
    const infinitePage = JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: true, endCursor: "cursor-loop" },
            nodes: [{ number: 99, subIssuesSummary: { total: 1, completed: 0 } }],
          },
        },
      },
    });
    const { run, calls } = infiniteRunner(infinitePage);
    await new GithubForge("o/r", {} as never, run).listSubIssueSummaries!();
    expect(calls.length).toBe(2); // MAX_SUMMARY_PAGES = 2
  });

  // collectSubIssueSummaryPage: tested via listSubIssueSummaries with synthetic mixed nodes
  test("collectSubIssueSummaryPage: parent!=null adds to subIssueNumbers, parent:null does not", async () => {
    // node 7: parent set → sub-issue child; node 10: parent null → not a sub-issue;
    // node 15: total>0 → goes into summaries map
    const page = JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { number: 7, subIssuesSummary: null, parent: { number: 3 } },
              { number: 10, subIssuesSummary: { total: 2, completed: 1 }, parent: null },
              { number: 15, subIssuesSummary: { total: 4, completed: 0 }, parent: null },
            ],
          },
        },
      },
    });
    const { run } = sequenceRunner([page]);
    const result = await new GithubForge("o/r", {} as never, run).listSubIssueSummaries!();
    // subIssueNumbers: only node 7 has a non-null parent
    expect(result.subIssueNumbers).toEqual([7]);
    // childrenByParent: node 7 grouped under its parent #3; parent-less nodes absent
    expect(result.childrenByParent?.get(3)).toEqual([7]);
    expect(result.childrenByParent?.size).toBe(1);
    // summaries map: only nodes with total>0; node 7 has null subIssuesSummary so excluded
    expect(result.summaries.get(7)).toBeUndefined();
    expect(result.summaries.get(10)).toEqual({ total: 2, completed: 1 });
    expect(result.summaries.get(15)).toEqual({ total: 4, completed: 0 });
  });

  test("childrenByParent: multiple children of one parent are grouped together", async () => {
    const page = JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { number: 24, subIssuesSummary: null, parent: { number: 16 } },
              { number: 25, subIssuesSummary: null, parent: { number: 16 } },
              { number: 26, subIssuesSummary: null, parent: { number: 99 } },
            ],
          },
        },
      },
    });
    const { run } = sequenceRunner([page]);
    const result = await new GithubForge("o/r", {} as never, run).listSubIssueSummaries!();
    expect(result.childrenByParent?.get(16)).toEqual([24, 25]);
    expect(result.childrenByParent?.get(99)).toEqual([26]);
    expect(result.subIssueNumbers).toEqual([24, 25, 26]);
  });

  test("collectSubIssueSummaryPage: node with parent AND total>0 appears in both summaries and subIssueNumbers", async () => {
    const page = JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              // parent set AND total>0: appears in both
              { number: 42, subIssuesSummary: { total: 3, completed: 1 }, parent: { number: 1 } },
              // no parent, no summary: neither
              { number: 43, subIssuesSummary: null, parent: null },
            ],
          },
        },
      },
    });
    const { run } = sequenceRunner([page]);
    const result = await new GithubForge("o/r", {} as never, run).listSubIssueSummaries!();
    expect(result.subIssueNumbers).toEqual([42]);
    expect(result.summaries.get(42)).toEqual({ total: 3, completed: 1 });
    expect(result.summaries.size).toBe(1);
  });
});

describe("GithubForge listOpenPrLinkedIssues", () => {
  test("maps each closed issue to the open PR's number + author", async () => {
    const page = JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 200,
                author: { login: "scoop" },
                closingIssuesReferences: { nodes: [{ number: 10 }, { number: 11 }] },
              },
              {
                number: 201,
                author: { login: "kai" },
                closingIssuesReferences: { nodes: [{ number: 10 }] },
              },
              { number: 202, author: { login: "ada" }, closingIssuesReferences: { nodes: [] } },
            ],
          },
        },
      },
    });
    const { run, calls } = sequenceRunner([page]);
    const linked = await new GithubForge("o/r", {} as never, run).listOpenPrLinkedIssues!();
    expect(linked.get(10)).toEqual([
      { prNumber: 200, author: "scoop" },
      { prNumber: 201, author: "kai" },
    ]);
    expect(linked.get(11)).toEqual([{ prNumber: 200, author: "scoop" }]);
    expect(linked.has(202)).toBe(false); // PR 202 closes nothing
    // The extended query selects the PR number + author.
    const q = calls[0]!.join(" ");
    expect(q).toContain("author{login}");
    expect(q).toContain("closingIssuesReferences");
  });

  test("missing author login degrades to empty string, not a throw", async () => {
    const page = JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { number: 5, author: null, closingIssuesReferences: { nodes: [{ number: 3 }] } },
            ],
          },
        },
      },
    });
    const { run } = sequenceRunner([page]);
    const linked = await new GithubForge("o/r", {} as never, run).listOpenPrLinkedIssues!();
    expect(linked.get(3)).toEqual([{ prNumber: 5, author: "" }]);
  });

  test("listOpenPrClosingIssues delegates: still returns just the closed-issue numbers", async () => {
    const page = JSON.stringify({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                number: 200,
                author: { login: "scoop" },
                closingIssuesReferences: { nodes: [{ number: 10 }, { number: 11 }] },
              },
            ],
          },
        },
      },
    });
    const { run } = sequenceRunner([page]);
    const closed = await new GithubForge("o/r", {} as never, run).listOpenPrClosingIssues!();
    expect(closed.sort((a, b) => a - b)).toEqual([10, 11]);
  });
});

describe("GithubForge listBlockedByOpen", () => {
  test("real payload: maps blocked issues to open-blocker numbers; unblocked/closed-blocker issues omitted", async () => {
    // Verified-live fixture shape (see task brief): #1600 has no blockers, #1601's only
    // blocker is CLOSED — neither should appear in the result Map.
    const page = JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: "y" },
            nodes: [
              { number: 1622, blockedBy: { nodes: [{ number: 1642, state: "OPEN" }] } },
              { number: 1506, blockedBy: { nodes: [{ number: 1505, state: "OPEN" }] } },
              { number: 1507, blockedBy: { nodes: [{ number: 1505, state: "OPEN" }] } },
              { number: 1627, blockedBy: { nodes: [{ number: 1626, state: "OPEN" }] } },
              { number: 1600, blockedBy: { nodes: [] } },
              { number: 1601, blockedBy: { nodes: [{ number: 1500, state: "CLOSED" }] } },
            ],
          },
        },
      },
    });
    const { run, calls } = sequenceRunner([page]);
    const result = await new GithubForge("o/r", {} as never, run).listBlockedByOpen!();
    expect(result).toEqual(
      new Map([
        [1622, [1642]],
        [1506, [1505]],
        [1507, [1505]],
        [1627, [1626]],
      ]),
    );
    expect(result.has(1600)).toBe(false);
    expect(result.has(1601)).toBe(false);
    expect(calls.length).toBe(1);
  });

  test("runner throws rate-limit error → returns empty Map (no rethrow)", async () => {
    const run: GhRunner = async () => {
      throw { stderr: "API rate limit exceeded for graphql resource" };
    };
    const result = await new GithubForge("o/r", {} as never, run).listBlockedByOpen!();
    expect(result).toBeInstanceOf(Map);
    expect(result.size).toBe(0);
  });

  test("malformed JSON response → returns empty Map (no throw)", async () => {
    const run: GhRunner = async () => "not json";
    const result = await new GithubForge("o/r", {} as never, run).listBlockedByOpen!();
    expect(result.size).toBe(0);
  });

  test("graphRateLimit.blocked(): short-circuits to empty Map without calling the runner", async () => {
    graphRateLimit.noteLimitError(60);
    try {
      const calls: string[][] = [];
      const run: GhRunner = async (args) => {
        calls.push(args);
        return "{}";
      };
      const result = await new GithubForge("o/r", {} as never, run).listBlockedByOpen!();
      expect(result.size).toBe(0);
      expect(calls.length).toBe(0);
    } finally {
      graphRateLimit.noteSuccess();
    }
  });

  test("two-page cursor: collects both pages into one Map, 2 runner calls, second passes after= from first", async () => {
    const page1 = JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: true, endCursor: "cursor-abc" },
            nodes: [{ number: 10, blockedBy: { nodes: [{ number: 9, state: "OPEN" }] } }],
          },
        },
      },
    });
    const page2 = JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [{ number: 20, blockedBy: { nodes: [{ number: 19, state: "OPEN" }] } }],
          },
        },
      },
    });
    const { run, calls } = sequenceRunner([page1, page2]);
    const result = await new GithubForge("o/r", {} as never, run).listBlockedByOpen!();
    expect(calls.length).toBe(2);
    expect(result).toEqual(
      new Map([
        [10, [9]],
        [20, [19]],
      ]),
    );
    const firstCallArgs = calls[0]!.join(" ");
    const secondCallArgs = calls[1]!.join(" ");
    expect(firstCallArgs).not.toContain("cursor-abc");
    expect(secondCallArgs).toContain("cursor-abc");
  });

  test("cap: runner always returns hasNextPage:true → called at most MAX_SUMMARY_PAGES (2) times", async () => {
    const infinitePage = JSON.stringify({
      data: {
        repository: {
          issues: {
            pageInfo: { hasNextPage: true, endCursor: "cursor-loop" },
            nodes: [{ number: 99, blockedBy: { nodes: [{ number: 98, state: "OPEN" }] } }],
          },
        },
      },
    });
    const { run, calls } = infiniteRunner(infinitePage);
    await new GithubForge("o/r", {} as never, run).listBlockedByOpen!();
    expect(calls.length).toBe(2);
  });
});

// #2807: the epic's structure in one GraphQL query, cached like the issue list.
describe("GithubForge.getEpicStructure", () => {
  const EPIC_GQL = JSON.stringify({
    data: {
      repository: {
        issue: {
          number: 100,
          title: "Epic",
          state: "OPEN",
          body: "epic body",
          url: "u100",
          createdAt: "2026-01-01T00:00:00Z",
          author: { login: "alice" },
          authorAssociation: "OWNER",
          labels: { nodes: [{ name: "epic" }] },
          assignees: { nodes: [] },
          subIssues: {
            nodes: [
              {
                number: 101,
                title: "A",
                url: "u101",
                body: "a",
                state: "OPEN",
                labels: { nodes: [] },
                blockedBy: { nodes: [] },
              },
              {
                number: 102,
                title: "B",
                url: "u102",
                body: "",
                state: "CLOSED",
                labels: { nodes: [{ name: "shepherd:active" }] },
                // ALL blockers, closed ones included — the epic model derives readiness itself.
                blockedBy: { nodes: [{ number: 101 }, { number: 999 }] },
              },
            ],
          },
        },
      },
    },
  });

  /** Answers the one-query read and the REST parts (parent, sub_issues, blocked_by per child). */
  function epicRunner(graphql: () => string = () => EPIC_GQL, rest = { failBlockedBy: false }) {
    const calls: string[][] = [];
    const run: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "graphql") return graphql();
      const path = args.find((a) => a.startsWith("repos/")) ?? "";
      if (path === "repos/o/r/issues/100") {
        if (args.includes("--jq")) return "4242"; // issueId
        return JSON.stringify({ number: 100, title: "Epic", body: "epic body", html_url: "u100" });
      }
      if (path === "repos/o/r/issues/100/sub_issues" && !args.includes("POST")) {
        return JSON.stringify([
          { number: 101, title: "A", html_url: "u101", body: "a", state: "open", labels: [] },
          { number: 102, title: "B", html_url: "u102", body: "", state: "closed", labels: [] },
        ]);
      }
      if (path.endsWith("/dependencies/blocked_by") && !args.includes("POST")) {
        if (rest.failBlockedBy && path.includes("/102/")) throw new Error("gh: HTTP 502");
        return JSON.stringify(path.includes("/102/") ? [{ number: 101 }] : []);
      }
      return "";
    };
    const count = {
      graphql: () => calls.filter((c) => c[1] === "graphql").length,
      blockedByRest: () =>
        calls.filter((c) => !c.includes("POST") && c.some((a) => a.endsWith("/blocked_by"))).length,
    };
    return { run, calls, count };
  }

  function blockGraphql(): void {
    graphRateLimit.noteLimitError(60);
  }

  function unblockGraphql(): void {
    graphRateLimit.noteSuccess();
  }

  test("one GraphQL query yields the parent, sub-issues and every child's blockers", async () => {
    const { run, calls, count } = epicRunner();
    const s = await new GithubForge("o/r", {} as never, run).getEpicStructure(100);
    expect(calls).toHaveLength(1);
    expect(count.graphql()).toBe(1);
    expect(calls[0]).toContain("num=100");
    expect(s.parent).toMatchObject({
      number: 100,
      title: "Epic",
      body: "epic body",
      state: "open",
    });
    expect(s.subIssues).toEqual([
      { number: 101, title: "A", url: "u101", body: "a", closed: false, labels: [] },
      { number: 102, title: "B", url: "u102", body: "", closed: true, labels: ["shepherd:active"] },
    ]);
    expect(s.blockedBy).toEqual(
      new Map([
        [101, []],
        [102, [101, 999]],
      ]),
    );
  });

  test("a missing parent reads as an empty structure", async () => {
    const { run } = epicRunner(() => JSON.stringify({ data: { repository: { issue: null } } }));
    const s = await new GithubForge("o/r", {} as never, run).getEpicStructure(100);
    expect(s).toEqual({ parent: null, subIssues: [], blockedBy: new Map() });
  });

  test("a covered slug stays quiet until its issue generation moves, for up to five minutes", async () => {
    const { run, count } = epicRunner();
    const forge = new GithubForge("o/r", {} as never, run);
    let gen = 1;
    setIssuesFreshness((slug) => (slug === "o/r" ? String(gen) : null));
    try {
      setSystemTime(new Date("2026-10-05T12:00:00Z"));
      await forge.getEpicStructure(100);
      for (let sec = 60; sec < 300; sec += 60) {
        setSystemTime(new Date(Date.parse("2026-10-05T12:00:00Z") + sec * 1000));
        await forge.getEpicStructure(100);
      }
      setSystemTime(new Date("2026-10-05T12:04:59Z"));
      await forge.getEpicStructure(100);
      expect(count.graphql()).toBe(1);
      expect(count.blockedByRest()).toBe(0);
      gen = 2; // e.g. a blocker was closed on GitHub
      await forge.getEpicStructure(100);
      await forge.getEpicStructure(100);
      expect(count.graphql()).toBe(2);
    } finally {
      setIssuesFreshness(null);
      setSystemTime();
    }
  });

  // #4266: linking a native sub-issue moves no updatedAt and no count, so the key stays put.
  test("a covered slug re-reads after five minutes even when its issue key is unchanged", async () => {
    let linked = false;
    const { run, count } = epicRunner(() => {
      if (!linked) return EPIC_GQL;
      const data = JSON.parse(EPIC_GQL);
      data.data.repository.issue.subIssues.nodes.push({
        number: 103,
        title: "C",
        url: "u103",
        body: "",
        state: "OPEN",
        labels: { nodes: [] },
        blockedBy: { nodes: [] },
      });
      return JSON.stringify(data);
    });
    const forge = new GithubForge("o/r", {} as never, run);
    setIssuesFreshness((slug) => (slug === "o/r" ? "1" : null));
    try {
      setSystemTime(new Date("2026-10-05T12:00:00Z"));
      await forge.getEpicStructure(100);
      linked = true; // #103 added as a sub-issue on GitHub
      setSystemTime(new Date("2026-10-05T12:05:00Z"));
      const stale = await forge.getEpicStructure(100); // served while it refreshes
      expect(stale.subIssues.map((c) => c?.number)).toEqual([101, 102]);
      await Bun.sleep(0); // let the background read land
      const fresh = await forge.getEpicStructure(100);
      expect(fresh.subIssues.map((c) => c?.number)).toEqual([101, 102, 103]);
      expect(count.graphql()).toBe(2);
    } finally {
      setIssuesFreshness(null);
      setSystemTime();
    }
  });

  test("an aged covered entry is served without a read while background refresh is held", async () => {
    const { run, count } = epicRunner();
    let now = Date.parse("2026-10-05T12:00:00Z");
    let canRefresh = true;
    const cache = new GithubReadCache(new MemoryStore(), {
      now: () => now,
      canRefresh: () => canRefresh,
    });
    cache.put("fingerprint", "o/r", null, {
      openIssues: 2,
      issuesUpdatedAt: "2026-10-05T11:00:00Z",
      openPrs: 0,
      prsUpdatedAt: "2026-10-05T11:00:00Z",
      ciState: "SUCCESS",
    });
    setIssuesFreshness(() => "covered");
    const forge = new GithubForge("o/r", {} as never, run, undefined, undefined, cache);
    try {
      await forge.getEpicStructure(100);
      canRefresh = false; // e.g. the GitHub budget is in backoff
      now += 60 * 60_000;
      await forge.getEpicStructure(100);
      await forge.getEpicStructure(100);
      expect(count.graphql()).toBe(1);
      canRefresh = true;
      await forge.getEpicStructure(100);
      await forge.getEpicStructure(100);
      expect(count.graphql()).toBe(2);
    } finally {
      setIssuesFreshness(null);
    }
  });

  test("an uncovered slug keeps its entry for two minutes", async () => {
    const { run, count } = epicRunner();
    const forge = new GithubForge("o/r", {} as never, run);
    try {
      setSystemTime(new Date("2026-10-05T12:00:00Z"));
      await forge.getEpicStructure(100);
      setSystemTime(new Date("2026-10-05T12:01:59Z"));
      await forge.getEpicStructure(100);
      expect(count.graphql()).toBe(1);
      setSystemTime(new Date("2026-10-05T12:02:00Z"));
      await forge.getEpicStructure(100);
      expect(count.graphql()).toBe(2);
    } finally {
      setSystemTime();
    }
  });

  test("concurrent callers share one read", async () => {
    const { run, count } = epicRunner();
    const forge = new GithubForge("o/r", {} as never, run);
    await Promise.all([forge.getEpicStructure(100), forge.getEpicStructure(100)]);
    expect(count.graphql()).toBe(1);
  });

  test("GraphQL backoff reads the parts over REST, at most once per cache window", async () => {
    const { run, count } = epicRunner();
    const forge = new GithubForge("o/r", {} as never, run);
    setIssuesFreshness(() => "key-1");
    blockGraphql();
    try {
      const s = await forge.getEpicStructure(100);
      await forge.getEpicStructure(100);
      await forge.getEpicStructure(100);
      expect(count.graphql()).toBe(0);
      expect(count.blockedByRest()).toBe(2); // one per child, once
      expect(s.parent).toMatchObject({ number: 100, title: "Epic" });
      expect(s.subIssues.map((c) => c.number)).toEqual([101, 102]);
      expect(s.blockedBy).toEqual(
        new Map([
          [101, []],
          [102, [101]],
        ]),
      );
    } finally {
      unblockGraphql();
      setIssuesFreshness(null);
    }
  });

  test("a REST fallback with a failed call keeps the last complete read and retries soon", async () => {
    const rest = { failBlockedBy: false };
    const { run, count } = epicRunner(undefined, rest);
    const forge = new GithubForge("o/r", {} as never, run);
    let gen = 1;
    setIssuesFreshness(() => String(gen));
    const t0 = Date.parse("2026-10-05T12:00:00Z");
    setSystemTime(new Date(t0));
    try {
      await forge.getEpicStructure(100); // complete GraphQL read: #102 blocked by #101, #999
      gen = 2;
      graphRateLimit.noteLimitError(3_600);
      rest.failBlockedBy = true;
      // #102's blocked_by fails and would read as "unblocked" — the complete read stands instead.
      const kept = await forge.getEpicStructure(100);
      expect(kept.blockedBy.get(102)).toEqual([101, 999]);
      expect(count.blockedByRest()).toBe(2);
      setSystemTime(new Date(t0 + 29_000));
      await forge.getEpicStructure(100);
      expect(count.blockedByRest()).toBe(2);
      rest.failBlockedBy = false;
      setSystemTime(new Date(t0 + 30_000));
      const retried = await forge.getEpicStructure(100);
      expect(count.blockedByRest()).toBe(4);
      expect(retried.blockedBy.get(102)).toEqual([101]);
      setSystemTime(new Date(t0 + 10 * 60_000));
      await forge.getEpicStructure(100); // complete again → held until the generation moves
      expect(count.blockedByRest()).toBe(4);
    } finally {
      unblockGraphql();
      setIssuesFreshness(null);
      setSystemTime();
    }
  });

  test("a partial REST read with nothing complete to fall back on is retried with backoff", async () => {
    const { run, count } = epicRunner(undefined, { failBlockedBy: true });
    const forge = new GithubForge("o/r", {} as never, run);
    setIssuesFreshness(() => "key-1");
    const t0 = Date.parse("2026-10-05T12:00:00Z");
    setSystemTime(new Date(t0));
    graphRateLimit.noteLimitError(3_600);
    try {
      const s = await forge.getEpicStructure(100);
      expect(s.subIssues.map((c) => c.number)).toEqual([101, 102]);
      setSystemTime(new Date(t0 + 29_000));
      await forge.getEpicStructure(100);
      expect(count.blockedByRest()).toBe(2);
      setSystemTime(new Date(t0 + 30_000));
      await forge.getEpicStructure(100);
      expect(count.blockedByRest()).toBe(4);
      // Still failing: the retry backs off (60 s, then capped at 2 min), not every 30 s.
      setSystemTime(new Date(t0 + 89_000));
      await forge.getEpicStructure(100);
      expect(count.blockedByRest()).toBe(4);
      setSystemTime(new Date(t0 + 90_000));
      await forge.getEpicStructure(100);
      expect(count.blockedByRest()).toBe(6);
      setSystemTime(new Date(t0 + 209_000));
      await forge.getEpicStructure(100);
      expect(count.blockedByRest()).toBe(6);
      setSystemTime(new Date(t0 + 210_000));
      await forge.getEpicStructure(100);
      expect(count.blockedByRest()).toBe(8);
    } finally {
      unblockGraphql();
      setIssuesFreshness(null);
      setSystemTime();
    }
  });

  test("a failed GraphQL read falls back to REST", async () => {
    const { run, count } = epicRunner(() => {
      throw new Error("gh: something broke");
    });
    const s = await new GithubForge("o/r", {} as never, run).getEpicStructure(100);
    expect(count.graphql()).toBe(1);
    expect(count.blockedByRest()).toBe(2);
    expect(s.subIssues.map((c) => c.number)).toEqual([101, 102]);
  });

  test("the forge's own writes clear the cache", async () => {
    const writes: Array<(f: GithubForge) => Promise<unknown>> = [
      (f) => f.addIssueLabel(101, "shepherd:active"),
      (f) => f.closeIssue(101),
      (f) => f.addSubIssue(100, 100),
      (f) => f.addBlockedBy(102, 100),
      (f) => f.merge(7, { method: "squash", deleteBranch: false }),
    ];
    setIssuesFreshness(() => "key-1");
    try {
      for (const write of writes) {
        const { run, count } = epicRunner();
        const forge = new GithubForge("o/r", {} as never, run);
        await forge.getEpicStructure(100);
        await write(forge);
        await forge.getEpicStructure(100);
        expect(count.graphql()).toBe(2);
      }
    } finally {
      setIssuesFreshness(null);
    }
  });
});

// #2808: one combined scan per repo serves both listSubIssueSummaries and listBlockedByOpen, and
// it is kept until the repo fingerprint's issue generation moves.
describe("GithubForge issue-relations cache", () => {
  const RELATIONS_PAGE = JSON.stringify({
    data: {
      repository: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            { number: 10, subIssuesSummary: { total: 2, completed: 1 }, parent: null },
            {
              number: 11,
              subIssuesSummary: { total: 0, completed: 0 },
              parent: { number: 10 },
              blockedBy: { nodes: [{ number: 12, state: "OPEN" }] },
            },
          ],
        },
      },
    },
  });

  /** Answers the relations scan, `issueId` lookups and writes; counts the GraphQL scans. */
  function relationsRunner(failScans = 0) {
    const calls: string[][] = [];
    let failures = failScans;
    const run: GhRunner = async (args) => {
      calls.push(args);
      if (args[1] === "graphql") {
        if (failures-- > 0) throw new Error("gh: boom");
        return RELATIONS_PAGE;
      }
      if (args.includes("--jq")) return "111"; // issueId
      return "";
    };
    const scans = () => calls.filter((c) => c[1] === "graphql").length;
    return { run, calls, scans };
  }

  async function readBoth(forge: GithubForge) {
    return {
      summaries: await forge.listSubIssueSummaries(),
      blocked: await forge.listBlockedByOpen(),
    };
  }

  test("one combined query serves both sub-issue summaries and open blockers", async () => {
    const { run, calls, scans } = relationsRunner();
    const forge = new GithubForge("o/r", {} as never, run);
    setIssuesFreshness(() => "key-1");
    try {
      const { summaries, blocked } = await readBoth(forge);
      expect(scans()).toBe(1);
      const query = calls[0]!.join(" ");
      expect(query).toContain("subIssuesSummary");
      expect(query).toContain("parent{number}");
      expect(query).toContain("blockedBy(first:20)");
      expect(summaries.summaries).toEqual(new Map([[10, { total: 2, completed: 1 }]]));
      expect(summaries.subIssueNumbers).toEqual([11]);
      expect(summaries.childrenByParent).toEqual(new Map([[10, [11]]]));
      expect(blocked).toEqual(new Map([[11, [12]]]));
    } finally {
      setIssuesFreshness(null);
    }
  });

  test("a covered slug re-scans only when its issue generation moves", async () => {
    const { run, scans } = relationsRunner();
    const forge = new GithubForge("o/r", {} as never, run);
    let gen = 1;
    setIssuesFreshness((slug) => (slug === "o/r" ? String(gen) : null));
    try {
      setSystemTime(new Date("2026-10-05T12:00:00Z"));
      await readBoth(forge);
      for (let min = 1; min <= 10; min++) {
        setSystemTime(new Date(Date.parse("2026-10-05T12:00:00Z") + min * 60_000));
        await readBoth(forge);
      }
      expect(scans()).toBe(1);
      gen = 2;
      await readBoth(forge);
      await readBoth(forge);
      expect(scans()).toBe(2);
    } finally {
      setIssuesFreshness(null);
      setSystemTime();
    }
  });

  test("an uncovered slug keeps the 30 s TTL", async () => {
    const { run, scans } = relationsRunner();
    const forge = new GithubForge("o/r", {} as never, run);
    try {
      setSystemTime(new Date("2026-10-05T12:00:00Z"));
      await readBoth(forge);
      setSystemTime(new Date("2026-10-05T12:00:29Z"));
      await readBoth(forge);
      expect(scans()).toBe(1);
      setSystemTime(new Date("2026-10-05T12:00:31Z"));
      await readBoth(forge);
      expect(scans()).toBe(2);
    } finally {
      setSystemTime();
    }
  });

  test("concurrent reads share one in-flight scan", async () => {
    const { run, scans } = relationsRunner();
    const forge = new GithubForge("o/r", {} as never, run);
    await Promise.all([forge.listSubIssueSummaries(), forge.listBlockedByOpen()]);
    expect(scans()).toBe(1);
  });

  test("the forge's own relation and close writes drop the cached relations", async () => {
    const writes: Array<(f: GithubForge) => Promise<unknown>> = [
      (f) => f.addSubIssue(10, 11),
      (f) => f.addBlockedBy(11, 12),
      (f) => f.closeIssue(12),
    ];
    setIssuesFreshness(() => "key-1");
    try {
      for (const write of writes) {
        const { run, scans } = relationsRunner();
        const forge = new GithubForge("o/r", {} as never, run);
        await readBoth(forge);
        await write(forge);
        await readBoth(forge);
        expect(scans()).toBe(2);
      }
    } finally {
      setIssuesFreshness(null);
    }
  });

  test("a failed scan is not cached — the next read scans again", async () => {
    const { run, scans } = relationsRunner(1);
    const forge = new GithubForge("o/r", {} as never, run);
    setIssuesFreshness(() => "key-1");
    try {
      expect((await forge.listBlockedByOpen()).size).toBe(0);
      expect(await forge.listBlockedByOpen()).toEqual(new Map([[11, [12]]]));
      expect(scans()).toBe(2);
    } finally {
      setIssuesFreshness(null);
    }
  });

  test("callers get copies — mutating a result leaves the cache intact", async () => {
    const { run } = relationsRunner();
    const forge = new GithubForge("o/r", {} as never, run);
    setIssuesFreshness(() => "key-1");
    try {
      const first = await readBoth(forge);
      first.blocked.get(11)!.push(99);
      first.summaries.childrenByParent.get(10)!.push(99);
      first.summaries.summaries.get(10)!.total = 99;
      first.summaries.subIssueNumbers.push(99);
      const again = await readBoth(forge);
      expect(again.blocked).toEqual(new Map([[11, [12]]]));
      expect(again.summaries.childrenByParent).toEqual(new Map([[10, [11]]]));
      expect(again.summaries.summaries.get(10)).toEqual({ total: 2, completed: 1 });
      expect(again.summaries.subIssueNumbers).toEqual([11]);
    } finally {
      setIssuesFreshness(null);
    }
  });

  test("while the GraphQL bucket is blocked, the last entry is served even when stale", async () => {
    const { run, scans } = relationsRunner();
    const forge = new GithubForge("o/r", {} as never, run);
    let gen = 1;
    setIssuesFreshness(() => String(gen));
    try {
      await readBoth(forge);
      gen = 2;
      graphRateLimit.noteLimitError(60);
      const { summaries, blocked } = await readBoth(forge);
      expect(scans()).toBe(1);
      expect(blocked).toEqual(new Map([[11, [12]]]));
      expect(summaries.subIssueNumbers).toEqual([11]);
    } finally {
      graphRateLimit.noteSuccess();
      setIssuesFreshness(null);
    }
  });
});
