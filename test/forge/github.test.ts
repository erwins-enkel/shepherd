import { test, expect, setSystemTime, spyOn } from "bun:test";
import { GithubForge, reviewerStatesFromReviews } from "../../src/forge/github";
import { graphRateLimit, restFallbackReserve, restRateLimit } from "../../src/forge/rate-limit";
import { attemptsOf } from "../../src/forge/gh-attempt";
import { setIssuesFreshness } from "../../src/forge/repo-freshness";
import { CRITIC_REVIEW_MARKER, EmptyDiffError } from "../../src/forge/types";
import type { PullRequest, PrReviewerState, PrStatus } from "../../src/forge/types";
import type { GhReview } from "../../src/forge/github";

/** `head.repo` / `base.repo` of an own PR in a REST pulls payload. */
const OWN_REPO = { full_name: "o/r", owner: { login: "o" } };

// A recording fake `gh` runner. Returns canned stdout keyed by the subcommand.
function fakeRunner(responses: Record<string, string>) {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    const key = `${args[0]} ${args[1] ?? ""}`.trim();
    if (key in responses) return responses[key]!;
    return "";
  };
  return { run, calls };
}

function blockGraphql(): void {
  graphRateLimit.noteLimitError(60);
}

function unblockGraphql(): void {
  graphRateLimit.noteSuccess();
}

const ISSUE_CREATED_AT = "2024-01-01T00:00:00Z";
const ISSUES_JSON = JSON.stringify([
  {
    number: 1,
    title: "Fix crash",
    body: "boom",
    url: "u1",
    labels: [{ name: "bug" }],
    createdAt: ISSUE_CREATED_AT,
    assignees: [{ login: "octocat" }, { login: "hubot" }],
  },
  {
    number: 2,
    title: "Unassigned",
    body: "",
    url: "u2",
    labels: [],
    createdAt: ISSUE_CREATED_AT,
    // no assignees key → maps to []
  },
]);

function review(author: string, state: string, submittedAt: string, body = ""): GhReview {
  return { author: { login: author }, state, submittedAt, body };
}

test("reviewerStatesFromReviews: changes requested creates a per-reviewer state", () => {
  expect(
    reviewerStatesFromReviews([review("scoop", "CHANGES_REQUESTED", "2026-01-01T00:00:00Z")]),
  ).toEqual({
    scoop: { state: "changes_requested", latestAt: Date.parse("2026-01-01T00:00:00Z") },
  });
});

test("reviewerStatesFromReviews: approval clears prior requested changes", () => {
  expect(
    reviewerStatesFromReviews([
      review("scoop", "CHANGES_REQUESTED", "2026-01-01T00:00:00Z"),
      review("scoop", "APPROVED", "2026-01-01T01:00:00Z"),
    ]),
  ).toEqual({ scoop: { state: "approved", latestAt: Date.parse("2026-01-01T01:00:00Z") } });
});

test("reviewerStatesFromReviews: later comment does not clear requested changes", () => {
  expect(
    reviewerStatesFromReviews([
      review("scoop", "CHANGES_REQUESTED", "2026-01-01T00:00:00Z"),
      review("scoop", "COMMENTED", "2026-01-01T01:00:00Z"),
    ]),
  ).toEqual({
    scoop: { state: "changes_requested", latestAt: Date.parse("2026-01-01T00:00:00Z") },
  });
});

test("reviewerStatesFromReviews: later comment preserves an active approval", () => {
  expect(
    reviewerStatesFromReviews([
      review("scoop", "APPROVED", "2026-01-01T00:00:00Z"),
      review("scoop", "COMMENTED", "2026-01-01T01:00:00Z"),
    ]),
  ).toEqual({ scoop: { state: "approved", latestAt: Date.parse("2026-01-01T00:00:00Z") } });
});

test("reviewerStatesFromReviews: dismissed clears requested changes", () => {
  expect(
    reviewerStatesFromReviews([
      review("scoop", "CHANGES_REQUESTED", "2026-01-01T00:00:00Z"),
      review("scoop", "DISMISSED", "2026-01-01T01:00:00Z"),
    ]),
  ).toEqual({});
});

test("reviewerStatesFromReviews: replay is chronological, not payload-order dependent", () => {
  expect(
    reviewerStatesFromReviews([
      review("scoop", "APPROVED", "2026-01-01T01:00:00Z"),
      review("scoop", "CHANGES_REQUESTED", "2026-01-01T00:00:00Z"),
    ]),
  ).toEqual({ scoop: { state: "approved", latestAt: Date.parse("2026-01-01T01:00:00Z") } });
});

test("reviewerStatesFromReviews: critic reviews are ignored", () => {
  expect(
    reviewerStatesFromReviews([
      review("scoop", "CHANGES_REQUESTED", "2026-01-01T00:00:00Z", CRITIC_REVIEW_MARKER),
    ]),
  ).toEqual({});
});

test("GithubForge.listBacklogCounts: parses counts, CI rollup and PR-kind split", async () => {
  const graphql = JSON.stringify({
    data: {
      repository: {
        issues: { totalCount: 7 },
        pullRequests: {
          totalCount: 4,
          nodes: [
            { author: { login: "dependabot[bot]" }, title: "bump foo", labels: { nodes: [] } },
            { author: { login: "me" }, title: "chore(main): release 1.0.0", labels: { nodes: [] } },
            { author: { login: "me" }, title: "fix: a bug", labels: { nodes: [] } },
            { author: { login: "me" }, title: "feat: a thing", labels: { nodes: [] } },
          ],
        },
        defaultBranchRef: { target: { statusCheckRollup: { state: "FAILURE" } } },
      },
    },
  });
  const { run, calls } = fakeRunner({ "api graphql": graphql });
  const forge = new GithubForge("o/r", {}, run);
  const counts = await forge.listBacklogCounts();
  expect(counts).toEqual({
    openIssues: 7,
    openPRs: 4,
    ciStatus: "failure",
    prKinds: { release: 1, dependabot: 1, regular: 2 },
  });
  expect(calls[0]).toContain("owner=o");
  expect(calls[0]).toContain("name=r");
});

test("GithubForge.listBacklogCounts: REST fallback derives counts when PR pagination is uncapped", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    expect(args.slice(0, 3)).toEqual(["api", "--method", "GET"]);
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify([
        {
          number: 1,
          title: "Bump dep",
          user: { login: "dependabot[bot]" },
          head: { ref: "dependabot/npm/foo" },
        },
        {
          number: 2,
          title: "feat: work",
          user: { login: "alice" },
          head: { ref: "feature" },
        },
      ]);
    }
    if (args.includes("repos/o/r")) return JSON.stringify({ open_issues_count: 5 });
    return "";
  };
  blockGraphql();
  try {
    const counts = await new GithubForge("o/r", {}, run).listBacklogCounts();
    expect(counts).toEqual({
      openIssues: 3,
      openPRs: 2,
      ciStatus: null,
      prKinds: { release: 0, dependabot: 1, regular: 1 },
    });
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.listBacklogCounts: REST fallback returns unknown when PR pagination is capped", async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify(
        Array.from({ length: 100 }, (_, i) => ({
          number: i + (args.includes("page=2") ? 101 : 1),
          title: "feat",
          user: { login: "alice" },
        })),
      );
    }
    if (args.includes("repos/o/r")) return JSON.stringify({ open_issues_count: 250 });
    return "";
  };
  blockGraphql();
  try {
    const counts = await new GithubForge("o/r", {}, run).listBacklogCounts();
    expect(counts).toEqual({ openIssues: null, openPRs: null, ciStatus: null, prKinds: null });
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.listIssues: parses gh issue list output (incl. assignee logins, #824)", async () => {
  const { run } = fakeRunner({ "issue list": ISSUES_JSON });
  const forge = new GithubForge("o/r", { deployWorkflow: "deploy.yml" }, run);
  const issues = await forge.listIssues();
  expect(issues).toEqual([
    {
      number: 1,
      title: "Fix crash",
      body: "boom",
      url: "u1",
      labels: ["bug"],
      createdAt: Date.parse(ISSUE_CREATED_AT),
      assignees: ["octocat", "hubot"],
    },
    {
      number: 2,
      title: "Unassigned",
      body: "",
      url: "u2",
      labels: [],
      createdAt: Date.parse(ISSUE_CREATED_AT),
      assignees: [],
    },
  ]);
});

test("GithubForge.listIssues: maps label color into labelColors (name→#rrggbb); colorless labels contribute nothing", async () => {
  const issuesJson = JSON.stringify([
    {
      number: 1,
      title: "Fix crash",
      body: "boom",
      url: "u1",
      labels: [{ name: "bug", color: "d73a4a" }, { name: "no-color" }],
      createdAt: ISSUE_CREATED_AT,
    },
  ]);
  const { run } = fakeRunner({ "issue list": issuesJson });
  const forge = new GithubForge("o/r", {}, run);
  const issues = await forge.listIssues();
  expect(issues[0]!.labels).toEqual(["bug", "no-color"]);
  expect(issues[0]!.labelColors).toEqual({ bug: "#d73a4a" });
});

test("GithubForge.listIssues: no label carries a color → labelColors omitted", async () => {
  const issuesJson = JSON.stringify([
    {
      number: 1,
      title: "T",
      body: "",
      url: "u1",
      labels: [{ name: "bug" }],
      createdAt: ISSUE_CREATED_AT,
    },
  ]);
  const { run } = fakeRunner({ "issue list": issuesJson });
  const forge = new GithubForge("o/r", {}, run);
  const issues = await forge.listIssues();
  expect(issues[0]!.labelColors).toBeUndefined();
});

test("GithubForge.listIssues: REST fallback maps label color into labelColors (name→#rrggbb)", async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args.includes("repos/o/r/issues")) {
      return JSON.stringify([
        {
          number: 1,
          title: "Issue 1",
          body: "body",
          html_url: "https://github.com/o/r/issues/1",
          labels: [{ name: "bug", color: "D73A4A" }, { name: "no-color" }],
          created_at: ISSUE_CREATED_AT,
        },
      ]);
    }
    return "[]";
  };
  blockGraphql();
  try {
    const issues = await new GithubForge("o/r", {}, run).listIssues();
    expect(issues[0]!.labels).toEqual(["bug", "no-color"]);
    expect(issues[0]!.labelColors).toEqual({ bug: "#d73a4a" });
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.listIssues: maps the last change into updatedAt on both transports (#2638)", async () => {
  const updated = "2024-06-01T10:00:00Z";
  const cli = fakeRunner({
    "issue list": JSON.stringify([
      { number: 1, title: "T", url: "u1", createdAt: ISSUE_CREATED_AT, updatedAt: updated },
      { number: 2, title: "No stamp", url: "u2", createdAt: ISSUE_CREATED_AT },
    ]),
  });
  const viaCli = await new GithubForge("o/r", {}, cli.run).listIssues();
  expect(viaCli[0]!.updatedAt).toBe(Date.parse(updated));
  expect("updatedAt" in viaCli[1]!).toBe(false);
  expect(cli.calls.find((a) => a.includes("list"))?.join(" ")).toContain("updatedAt");

  const rest = async (args: string[]): Promise<string> =>
    args.includes("repos/o/r/issues")
      ? JSON.stringify([
          { number: 1, title: "T", created_at: ISSUE_CREATED_AT, updated_at: updated },
        ])
      : "[]";
  blockGraphql();
  try {
    const viaRest = await new GithubForge("o/r", {}, rest).listIssues();
    expect(viaRest[0]!.updatedAt).toBe(Date.parse(updated));
  } finally {
    unblockGraphql();
  }
});

// #2656: /api/issues, /api/epics, the completed-epics band, the drain and Up Next all list
// the same repo's issues independently. The forge instance (one per repo, process-lifetime)
// now answers them all from one short cache.
test("GithubForge.listIssues: repeat calls within the TTL share one gh call (copies returned)", async () => {
  const { run, calls } = fakeRunner({ "issue list": ISSUES_JSON });
  const forge = new GithubForge("o/r", {}, run);
  const a = await forge.listIssues();
  a[0]!.blockedBy = [99]; // a consumer annotating its copy must not leak into the cache
  const b = await forge.listIssues();
  expect(calls.filter((c) => c[0] === "issue")).toHaveLength(1);
  expect(b[0]!.blockedBy).toBeUndefined();
});

test("GithubForge.listIssues: concurrent calls share one in-flight request", async () => {
  const { run, calls } = fakeRunner({ "issue list": ISSUES_JSON });
  const forge = new GithubForge("o/r", {}, run);
  const [a, b] = await Promise.all([forge.listIssues(), forge.listIssues()]);
  expect(calls.filter((c) => c[0] === "issue")).toHaveLength(1);
  expect(a.map((i) => i.number)).toEqual(b.map((i) => i.number));
});

test("GithubForge.listIssues: re-fetches once the TTL has passed", async () => {
  const { run, calls } = fakeRunner({ "issue list": ISSUES_JSON });
  const forge = new GithubForge("o/r", {}, run);
  try {
    setSystemTime(new Date("2026-10-01T12:00:00Z"));
    await forge.listIssues();
    setSystemTime(new Date("2026-10-01T12:00:29Z"));
    await forge.listIssues();
    expect(calls.filter((c) => c[0] === "issue")).toHaveLength(1);
    setSystemTime(new Date("2026-10-01T12:00:31Z"));
    await forge.listIssues();
    expect(calls.filter((c) => c[0] === "issue")).toHaveLength(2);
  } finally {
    setSystemTime();
  }
});

// #2756: while the repo fingerprint covers a slug, the list is kept until the slug's issue
// generation moves — never re-listed on a timer.
test("GithubForge.listIssues: a covered slug serves its cache until the issue generation moves", async () => {
  const { run, calls } = fakeRunner({ "issue list": ISSUES_JSON });
  const forge = new GithubForge("o/r", {}, run);
  let gen = 1;
  setIssuesFreshness((slug) => (slug === "o/r" ? String(gen) : null));
  try {
    setSystemTime(new Date("2026-10-01T12:00:00Z"));
    await forge.listIssues();
    for (let min = 1; min <= 10; min++) {
      setSystemTime(new Date(Date.parse("2026-10-01T12:00:00Z") + min * 60_000));
      await forge.listIssues();
    }
    expect(calls.filter((c) => c[0] === "issue")).toHaveLength(1);
    gen = 2;
    await forge.listIssues();
    await forge.listIssues();
    expect(calls.filter((c) => c[0] === "issue")).toHaveLength(2);
  } finally {
    setIssuesFreshness(null);
    setSystemTime();
  }
});

test("GithubForge.listIssues: a generation bump during the fetch leaves the entry stale", async () => {
  const calls: string[][] = [];
  let gen = 1;
  const run = async (args: string[]) => {
    calls.push(args);
    gen++; // the fingerprint moves while this list is in flight
    return ISSUES_JSON;
  };
  const forge = new GithubForge("o/r", {}, run);
  setIssuesFreshness(() => String(gen));
  try {
    await forge.listIssues();
    await forge.listIssues(); // tagged with the pre-bump generation → re-listed
    expect(calls.filter((c) => c[0] === "issue")).toHaveLength(2);
  } finally {
    setIssuesFreshness(null);
  }
});

test("GithubForge.listIssues: an entry fetched before coverage began is re-listed once covered", async () => {
  const { run, calls } = fakeRunner({ "issue list": ISSUES_JSON });
  const forge = new GithubForge("o/r", {}, run);
  try {
    await forge.listIssues(); // uncovered → TTL entry
    setIssuesFreshness(() => "key-1");
    await forge.listIssues();
    await forge.listIssues();
    expect(calls.filter((c) => c[0] === "issue")).toHaveLength(2);
  } finally {
    setIssuesFreshness(null);
  }
});

test("GithubForge.listIssues: writes still invalidate a covered slug's cache", async () => {
  const { run, calls } = fakeRunner({ "issue list": ISSUES_JSON, "issue close": "" });
  const forge = new GithubForge("o/r", {}, run);
  setIssuesFreshness(() => "key-1");
  try {
    await forge.listIssues();
    await forge.closeIssue(1);
    await forge.listIssues();
    expect(calls.filter((c) => c[0] === "issue" && c[1] === "list")).toHaveLength(2);
  } finally {
    setIssuesFreshness(null);
  }
});

test("GithubForge.listIssues: the forge's own issue writes invalidate the cache", async () => {
  const writes: Array<(f: GithubForge) => Promise<unknown>> = [
    (f) => f.createIssue({ title: "t", body: "b" }),
    (f) => f.closeIssue(1),
    (f) => f.addIssueLabel(1, "shepherd:active"),
    (f) => f.removeIssueLabel(1, "shepherd:active"),
  ];
  for (const write of writes) {
    const { run, calls } = fakeRunner({
      "issue list": ISSUES_JSON,
      "issue create": "https://github.com/o/r/issues/3\n",
    });
    const forge = new GithubForge("o/r", {}, run);
    await forge.listIssues();
    await write(forge);
    await forge.listIssues();
    expect(calls.filter((c) => c[0] === "issue" && c[1] === "list")).toHaveLength(2);
  }
});

// A repo that keeps failing (unresolvable, 404, auth) was re-listed on every cycle of every
// caller — 2,942 "Could not resolve to a Repository" lines in one log. It now backs off per
// repo: 30s, doubling to 15 min, replaying the last error, logged once per window.
test("GithubForge.listIssues: a persistently failing repo backs off exponentially, logging once per window", async () => {
  const UNRESOLVABLE = "GraphQL: Could not resolve to a Repository with the name 'o/r'.";
  let spawns = 0;
  let fail = true;
  const run = async (args: string[]): Promise<string> => {
    spawns++;
    if (fail) throw new Error(args[0] === "issue" ? UNRESOLVABLE : "gh: Not Found (HTTP 404)");
    return args[0] === "issue" ? ISSUES_JSON : "[]";
  };
  unblockGraphql();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const forge = new GithubForge("o/r", {}, run);
  try {
    setSystemTime(new Date("2026-10-01T12:00:00Z"));
    const first = await forge.listIssues().catch((e: unknown) => e);
    expect(spawns).toBe(2); // both transports tried
    expect(warn).toHaveBeenCalledTimes(1);

    // Inside the 30s window: the same error (with its trail) is replayed, no gh at all.
    setSystemTime(new Date("2026-10-01T12:00:20Z"));
    const replay = await forge.listIssues().catch((e: unknown) => e);
    expect(replay).toBe(first);
    expect(attemptsOf(replay)).toHaveLength(2);
    expect(spawns).toBe(2);

    // Window over → one retry, which fails again → the next window is 60s, one more log line.
    setSystemTime(new Date("2026-10-01T12:00:31Z"));
    await forge.listIssues().catch(() => {});
    expect(spawns).toBe(4);
    expect(warn).toHaveBeenCalledTimes(2);
    setSystemTime(new Date("2026-10-01T12:01:30Z"));
    await forge.listIssues().catch(() => {});
    expect(spawns).toBe(4);

    // Recovery clears the backoff.
    fail = false;
    setSystemTime(new Date("2026-10-01T12:01:32Z"));
    expect((await forge.listIssues()).map((i) => i.number)).toEqual([1, 2]);
  } finally {
    setSystemTime();
    warn.mockRestore();
  }
});

test("GithubForge.listIssues: with both buckets in backoff, nothing is spawned and the trail says why", async () => {
  let spawns = 0;
  const run = async (): Promise<string> => {
    spawns++;
    return ISSUES_JSON;
  };
  blockGraphql();
  restRateLimit.noteLimitError(60);
  try {
    const err = await new GithubForge("o/r", {}, run).listIssues().catch((e: unknown) => e);
    expect(spawns).toBe(0);
    expect(attemptsOf(err)?.map((a) => [a.transport, a.reason])).toEqual([
      ["rest", "rate_limit"],
      ["cli", "rate_limit"],
    ]);
  } finally {
    restRateLimit.noteSuccess();
    unblockGraphql();
  }
});

test("GithubForge.listIssues: in a GraphQL backoff, a REST rate limit does not fall through to the CLI", async () => {
  // Before #2656 the REST 403 fell through to a GraphQL call inside the GraphQL backoff,
  // so every cycle spent two doomed gh calls per repo.
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "api") {
      restRateLimit.noteLimitError(); // what the shared runner records on a REST 403
      throw new Error("gh: API rate limit exceeded for user ID 1. (HTTP 403)");
    }
    return ISSUES_JSON;
  };
  blockGraphql();
  try {
    await expect(new GithubForge("o/r", {}, run).listIssues()).rejects.toThrow("rate limit");
    expect(calls.map((c) => c[0])).toEqual(["api"]);
  } finally {
    restRateLimit.noteSuccess();
    unblockGraphql();
  }
});

// `gh issue list` (GraphQL bucket) and `gh api` (REST bucket) draw on two independent
// GitHub budgets, so listIssues() tries BOTH before reporting a failure — in whichever
// order the GraphQL backoff prefers. The three tests below pin each direction and the
// double failure.
test("GithubForge.listIssues: a non-rate-limit CLI failure still falls back to REST", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "issue") throw new Error("gh: server error (HTTP 502)");
    if (args.includes("repos/o/r/issues"))
      return JSON.stringify([
        {
          number: 7,
          title: "From REST",
          html_url: "https://github.com/o/r/issues/7",
          created_at: ISSUE_CREATED_AT,
        },
      ]);
    return "[]";
  };
  unblockGraphql();
  const issues = await new GithubForge("o/r", {}, run).listIssues();
  expect(issues.map((i) => i.number)).toEqual([7]);
  // CLI first (no backoff engaged), REST only after it threw.
  expect(calls[0]![0]).toBe("issue");
  expect(calls.some((c) => c[0] === "api")).toBe(true);
});

test("GithubForge.listIssues: during a GraphQL backoff, a failing REST path falls back to the CLI", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    // The real shape this fixes: REST 403s while the GraphQL bucket is fine, and
    // `gh api rate_limit` (itself limit-exempt) reports a full REST budget.
    if (args[0] === "api") throw new Error("gh: API rate limit exceeded (HTTP 403)");
    if (args[0] === "issue") return ISSUES_JSON;
    return "";
  };
  blockGraphql();
  try {
    const issues = await new GithubForge("o/r", {}, run).listIssues();
    expect(issues.map((i) => i.number)).toEqual([1, 2]);
    expect(calls[0]![0]).toBe("api");
    expect(calls.some((c) => c[0] === "issue")).toBe(true);
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.listIssues: both transports failing rethrows the preferred path's error", async () => {
  const run = async (args: string[]): Promise<string> => {
    throw new Error(args[0] === "issue" ? "cli boom" : "rest boom");
  };
  unblockGraphql();
  await expect(new GithubForge("o/r", {}, run).listIssues()).rejects.toThrow("cli boom");
});

// The trail is what /api/issues reports to the operator's retry state, so it must
// name the transports that ACTUALLY ran, in the order they ran — the rethrown error
// only ever describes one of them.
test("GithubForge.listIssues: the rethrown error carries both failed transports in order", async () => {
  const run = async (args: string[]): Promise<string> => {
    throw new Error(
      args[0] === "issue" ? "gh: Bad credentials (HTTP 401)" : "gh: Not Found (HTTP 404)",
    );
  };
  unblockGraphql();
  const err = await new GithubForge("o/r", {}, run).listIssues().catch((e: unknown) => e);
  expect(attemptsOf(err)).toEqual([
    { transport: "cli", reason: "auth", status: 401, detail: "gh: Bad credentials (HTTP 401)" },
    { transport: "rest", reason: "not_found", status: 404, detail: "gh: Not Found (HTTP 404)" },
  ]);
});

test("GithubForge.listIssues: during a GraphQL backoff the trail leads with REST", async () => {
  const run = async (args: string[]): Promise<string> => {
    throw new Error(args[0] === "issue" ? "cli boom" : "gh: API rate limit exceeded (HTTP 403)");
  };
  blockGraphql();
  try {
    const err = await new GithubForge("o/r", {}, run).listIssues().catch((e: unknown) => e);
    expect((err as Error).message).toBe("gh: API rate limit exceeded (HTTP 403)");
    expect(attemptsOf(err)?.map((a) => [a.transport, a.reason])).toEqual([
      ["rest", "rate_limit"],
      ["cli", "unknown"],
    ]);
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.listIssues: a transport that answers leaves no trail behind", async () => {
  // Only a failure carries a trail: when the fallback answers there is nothing to
  // explain, and the successful path must not look like an error to any caller.
  const run = async (args: string[]): Promise<string> => {
    if (args[0] === "issue") throw new Error("cli boom");
    if (args.includes("repos/o/r/issues"))
      return JSON.stringify([
        { number: 7, title: "From REST", html_url: "u7", created_at: ISSUE_CREATED_AT },
      ]);
    return "[]";
  };
  unblockGraphql();
  const issues = await new GithubForge("o/r", {}, run).listIssues();
  expect(issues.map((i) => i.number)).toEqual([7]);
});

test("GithubForge.listIssues: requests the assignees field from gh (#824)", async () => {
  const { run, calls } = fakeRunner({ "issue list": ISSUES_JSON });
  const forge = new GithubForge("o/r", { deployWorkflow: "deploy.yml" }, run);
  await forge.listIssues();
  const listCall = calls.find((c) => c[0] === "issue" && c[1] === "list");
  const jsonArg = listCall?.[listCall.indexOf("--json") + 1] ?? "";
  expect(jsonArg.split(",")).toContain("assignees");
});

test("GithubForge.listIssues: REST fallback during GraphQL backoff filters PRs before 200 cap", async () => {
  const calls: string[][] = [];
  const page1 = [
    ...Array.from({ length: 99 }, (_, i) => ({
      number: i + 1,
      title: `Issue ${i + 1}`,
      body: "body",
      html_url: `https://github.com/o/r/issues/${i + 1}`,
      labels: [{ name: "bug" }],
      assignees: [{ login: "octocat" }],
      user: { login: "alice" },
      created_at: ISSUE_CREATED_AT,
    })),
    { number: 1000, title: "PR", pull_request: {}, html_url: "https://github.com/o/r/pull/1" },
  ];
  const page2 = Array.from({ length: 100 }, (_, i) => ({
    number: 100 + i,
    title: `Issue ${100 + i}`,
    body: "",
    html_url: `https://github.com/o/r/issues/${100 + i}`,
    labels: [],
    assignees: [],
    user: { login: "bob" },
    created_at: ISSUE_CREATED_AT,
  }));
  const page3 = [
    {
      number: 200,
      title: "Issue 200",
      body: "",
      html_url: "https://github.com/o/r/issues/200",
      labels: [],
      assignees: [],
      user: { login: "carol" },
      created_at: ISSUE_CREATED_AT,
    },
  ];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    expect(args.slice(0, 3)).toEqual(["api", "--method", "GET"]);
    const page = args.includes("page=1") ? page1 : args.includes("page=2") ? page2 : page3;
    return JSON.stringify(page);
  };
  blockGraphql();
  try {
    const issues = await new GithubForge("o/r", {}, run).listIssues();
    expect(issues).toHaveLength(200);
    expect(issues.some((i) => i.number === 1000)).toBe(false);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toContain("state=open");
    expect(calls[0]).toContain("per_page=100");
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.listIssues: REST fallback stops at the hard page cap", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    return JSON.stringify(
      Array.from({ length: 100 }, (_, i) => ({
        number: i + 1,
        title: `PR ${i + 1}`,
        pull_request: {},
        html_url: `https://github.com/o/r/pull/${i + 1}`,
      })),
    );
  };
  blockGraphql();
  try {
    const issues = await new GithubForge("o/r", {}, run).listIssues();
    expect(issues).toEqual([]);
    expect(calls).toHaveLength(10);
    expect(calls.at(-1)).toContain("page=10");
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.listIssues: retries REST after GraphQL rate-limit error", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "issue" && args[1] === "list") {
      throw { stderr: "API rate limit exceeded for graphql resource" };
    }
    return JSON.stringify([
      {
        number: 1,
        title: "REST issue",
        html_url: "https://github.com/o/r/issues/1",
        created_at: ISSUE_CREATED_AT,
      },
    ]);
  };
  const issues = await new GithubForge("o/r", {}, run).listIssues();
  expect(issues.map((i) => i.title)).toEqual(["REST issue"]);
  expect(calls.some((c) => c[0] === "issue" && c[1] === "list")).toBe(true);
  expect(calls.some((c) => c.slice(0, 3).join(" ") === "api --method GET")).toBe(true);
});

test("GithubForge.getIssue: fetches via GraphQL and maps author + authorAssociation", async () => {
  const graphql = JSON.stringify({
    data: {
      repository: {
        issue: {
          number: 5,
          title: "t",
          body: "b",
          url: "https://x/5",
          createdAt: "2020-01-01T00:00:00Z",
          author: { login: "alice" },
          authorAssociation: "MEMBER",
          labels: { nodes: [{ name: "bug" }] },
          assignees: { nodes: [{ login: "bob" }] },
        },
      },
    },
  });
  const { run, calls } = fakeRunner({ "api graphql": graphql });
  const forge = new GithubForge("o/r", {}, run);
  const issue = await forge.getIssue!(5);
  expect(issue).toEqual({
    number: 5,
    title: "t",
    body: "b",
    url: "https://x/5",
    createdAt: Date.parse("2020-01-01T00:00:00Z"),
    labels: ["bug"],
    assignees: ["bob"],
    author: "alice",
    authorAssociation: "MEMBER",
  });
  expect(calls[0]!.slice(0, 2)).toEqual(["api", "graphql"]);
  expect(calls[0]).toContain("owner=o");
  expect(calls[0]).toContain("repo=r");
  expect(calls[0]).toContain("num=5");
  const queryArg = calls[0]![calls[0]!.indexOf("-f") + 1] ?? "";
  expect(queryArg).toContain("authorAssociation");
  expect(queryArg).toContain("author{login ...on User{databaseId} ...on Bot{databaseId}}");
});

test("GithubForge.getIssue: REST fallback during GraphQL backoff maps authorAssociation", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args.includes("repos/o/r/issues/5")) {
      return JSON.stringify({
        number: 5,
        title: "rest",
        body: "body",
        html_url: "https://github.com/o/r/issues/5",
        created_at: ISSUE_CREATED_AT,
        author_association: "COLLABORATOR",
        user: { login: "alice" },
        labels: [{ name: "bug" }],
        assignees: [{ login: "bob" }],
      });
    }
    return "";
  };
  blockGraphql();
  try {
    const issue = await new GithubForge("o/r", {}, run).getIssue!(5);
    expect(issue).toMatchObject({
      number: 5,
      author: "alice",
      authorAssociation: "COLLABORATOR",
      labels: ["bug"],
      assignees: ["bob"],
    });
    expect(calls[0]!.slice(0, 3)).toEqual(["api", "--method", "GET"]);
    expect(calls[0]).toContain("repos/o/r/issues/5");
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.getIssue: retries REST after GraphQL rate-limit error", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "api" && args[1] === "graphql") {
      throw { stderr: "API rate limit exceeded for graphql resource" };
    }
    return JSON.stringify({
      number: 6,
      title: "rest",
      html_url: "https://github.com/o/r/issues/6",
      created_at: ISSUE_CREATED_AT,
      author_association: "MEMBER",
    });
  };
  const issue = await new GithubForge("o/r", {}, run).getIssue!(6);
  expect(issue?.authorAssociation).toBe("MEMBER");
  expect(calls[0]!.slice(0, 2)).toEqual(["api", "graphql"]);
  expect(calls[1]!.slice(0, 3)).toEqual(["api", "--method", "GET"]);
});

test('GithubForge.getIssue: body defaults to "" and createdAt falls back on absent/bad fields', async () => {
  const graphql = JSON.stringify({
    data: {
      repository: {
        issue: {
          number: 9,
          title: "t2",
          url: "https://x/9",
          // no body, no author, no authorAssociation, no labels/assignees, bad createdAt
          createdAt: "not-a-date",
        },
      },
    },
  });
  const { run } = fakeRunner({ "api graphql": graphql });
  const forge = new GithubForge("o/r", {}, run);
  const before = Date.now();
  const issue = await forge.getIssue!(9);
  expect(issue?.body).toBe("");
  expect(issue?.labels).toEqual([]);
  expect(issue?.assignees).toEqual([]);
  expect(issue?.author).toBeUndefined();
  expect(issue?.authorAssociation).toBeUndefined();
  expect(issue?.createdAt).toBeGreaterThanOrEqual(before);
});

test("GithubForge.getIssue: null on a missing repository.issue (deleted/inaccessible)", async () => {
  const { run } = fakeRunner({
    "api graphql": JSON.stringify({ data: { repository: { issue: null } } }),
  });
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.getIssue!(5)).toBeNull();
});

test("GithubForge.getIssue: null on empty/malformed output", async () => {
  const { run } = fakeRunner({ "api graphql": "" });
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.getIssue!(5)).toBeNull();
});

test("GithubForge.getIssue: null when run throws", async () => {
  const forge = new GithubForge("o/r", {}, async () => {
    throw new Error("gh: not found");
  });
  expect(await forge.getIssue!(5)).toBeNull();
});

test("GithubForge.listPullRequests: maps author, draft, mergeable, checks, jobs, review", async () => {
  const prsJson = JSON.stringify([
    {
      number: 7,
      title: "feat: thing",
      url: "https://github.com/o/r/pull/7",
      author: { login: "alice" },
      createdAt: "2024-02-02T00:00:00Z",
      isDraft: true,
      mergeable: "CONFLICTING",
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "lint",
          workflowName: "CI",
          status: "COMPLETED",
          conclusion: "SUCCESS",
          detailsUrl: "https://gh/job/a",
        },
        {
          __typename: "CheckRun",
          name: "test",
          workflowName: "CI",
          status: "COMPLETED",
          conclusion: "FAILURE",
          detailsUrl: "https://gh/job/b",
        },
        {
          __typename: "StatusContext",
          context: "netlify/deploy",
          state: "PENDING",
          targetUrl: "https://netlify/x",
        },
      ],
      reviews: [
        {
          author: { login: "bob" },
          state: "CHANGES_REQUESTED",
          submittedAt: "2024-02-03T00:00:00Z",
        },
      ],
    },
  ]);
  const { run, calls } = fakeRunner({ "pr list": prsJson });
  const forge = new GithubForge("o/r", {}, run);
  const prs = await forge.listPullRequests();
  expect(prs).toEqual([
    {
      number: 7,
      title: "feat: thing",
      url: "https://github.com/o/r/pull/7",
      author: "alice",
      kind: "regular",
      createdAt: Date.parse("2024-02-02T00:00:00Z"),
      isDraft: true,
      mergeable: false,
      checks: "failure", // worst-of over the three checks
      jobs: [
        { name: "CI / lint", state: "success", url: "https://gh/job/a" },
        { name: "CI / test", state: "failure", url: "https://gh/job/b" },
        { name: "netlify/deploy", state: "pending", url: "https://netlify/x" },
      ],
      latestReview: {
        state: "changes_requested",
        author: "bob",
        submittedAt: Date.parse("2024-02-03T00:00:00Z"),
      },
      // The method Shepherd would land it with — the merge confirmation names it (#2299).
      mergeMethod: "squash",
    },
  ]);
  // open-only, capped query
  const prListCall = calls.find((c) => c[0] === "pr" && c[1] === "list")!;
  expect(prListCall).toContain("open");
});

test("GithubForge.listPullRequests: classifies dependabot + release PRs by kind", async () => {
  const prsJson = JSON.stringify([
    {
      number: 1,
      title: "Bump lodash from 1 to 2",
      url: "u1",
      author: { login: "app/dependabot" },
      createdAt: "2024-02-02T00:00:00Z",
    },
    {
      number: 2,
      title: "chore(main): release 1.0.0",
      url: "u2",
      author: { login: "release-please[bot]" },
      headRefName: "release-please--branches--main",
    },
    {
      number: 3,
      title: "feat: real work",
      url: "u3",
      author: { login: "carol" },
    },
  ]);
  const { run } = fakeRunner({ "pr list": prsJson });
  const forge = new GithubForge("o/r", {}, run);
  const prs = await forge.listPullRequests();
  expect(prs.map((p) => p.kind)).toEqual(["dependabot", "release", "regular"]);
});

test("GithubForge.listPullRequests: nonDefaultBase set only for non-default-targeting PRs", async () => {
  const prsJson = JSON.stringify([
    {
      number: 1,
      title: "feat: targets default",
      url: "u1",
      author: { login: "alice" },
      createdAt: "2024-02-02T00:00:00Z",
      baseRefName: "main",
    },
    {
      number: 2,
      title: "feat: stacked on epic",
      url: "u2",
      author: { login: "bob" },
      createdAt: "2024-02-02T00:00:00Z",
      baseRefName: "epic/foo",
    },
  ]);
  const { run } = fakeRunner({
    "pr list": prsJson,
    "repo view": JSON.stringify({ defaultBranchRef: { name: "main" } }),
  });
  const forge = new GithubForge("o/r", {}, run);
  const prs = await forge.listPullRequests();
  expect(prs.map((p) => p.nonDefaultBase)).toEqual([undefined, "epic/foo"]);
});

test("GithubForge.openPullRequest: reads one PR by number into both snapshot shapes", async () => {
  const pr = {
    number: 911,
    title: "Sicherheits-Check",
    url: "https://github.com/o/r/pull/911",
    state: "OPEN",
    author: { login: "o" },
    createdAt: "2026-10-22T00:00:00Z",
    mergeable: "CONFLICTING",
    mergeStateStatus: "DIRTY",
    headRefName: "claude/fix",
    headRefOid: "abc123",
    baseRefName: "master",
    headRepositoryOwner: { login: "o" },
  };
  const { run, calls } = fakeRunner({
    "pr view": JSON.stringify(pr),
    "repo view": JSON.stringify({ defaultBranchRef: { name: "master" } }),
  });
  const read = await new GithubForge("o/r", {}, run).openPullRequest(911);
  expect(calls[0]!.slice(0, 5)).toEqual(["pr", "view", "911", "--repo", "o/r"]);
  expect(calls.some((c) => c[0] === "run")).toBe(false); // own-repo head: no approval lookup
  expect(read?.pr).toMatchObject({
    number: 911,
    mergeable: false,
    mergeStateStatus: "dirty",
    headRefName: "claude/fix",
    headSha: "abc123",
    headPushable: true,
  });
  expect(read?.status).toMatchObject({ state: "open", number: 911, mergeable: false });
});

test("GithubForge.openPullRequest: an own-repo Actions-bot PR gets the approval lookup", async () => {
  const pr = {
    number: 106,
    title: "chore(release): Versionen",
    url: "https://github.com/o/r/pull/106",
    state: "OPEN",
    author: { login: "app/github-actions" },
    createdAt: "2026-10-28T00:00:00Z",
    headRefName: "changeset-release/main",
    headRefOid: "576782b",
    headRepositoryOwner: { login: "o" },
  };
  const { run, calls } = fakeRunner({
    "pr view": JSON.stringify(pr),
    "run list": JSON.stringify([{ headSha: "576782b" }]),
  });
  const read = await new GithubForge("o/r", {}, run).openPullRequest(106);
  expect(calls.some((c) => c[0] === "run" && c[1] === "list")).toBe(true);
  expect(read?.pr.awaitingWorkflowApproval).toBe(true);
});

test("GithubForge.openPullRequest: null when the PR is no longer open", async () => {
  const { run } = fakeRunner({
    "pr view": JSON.stringify({ number: 5, title: "t", url: "u", state: "MERGED" }),
  });
  expect(await new GithubForge("o/r", {}, run).openPullRequest(5)).toBeNull();
});

test("GithubForge.listPullRequests: nonDefaultBase undefined when default branch is unresolvable", async () => {
  // No "repo view" mock → defaultBranch() rejects → def === null → no chip even
  // for a non-default-targeting PR (fail-quiet, never a bogus chip).
  const prsJson = JSON.stringify([
    {
      number: 2,
      title: "feat: stacked on epic",
      url: "u2",
      author: { login: "bob" },
      createdAt: "2024-02-02T00:00:00Z",
      baseRefName: "epic/foo",
    },
  ]);
  const { run } = fakeRunner({ "pr list": prsJson, "repo view": "{}" });
  const forge = new GithubForge("o/r", {}, run);
  const prs = await forge.listPullRequests();
  expect(prs[0]!.nonDefaultBase).toBeUndefined();
});

test("GithubForge.listPullRequests: empty output → []", async () => {
  const { run } = fakeRunner({ "pr list": "" });
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.listPullRequests()).toEqual([]);
});

test("GithubForge.prStatus: open PR with rollup → mapped PrStatus", async () => {
  const prJson = JSON.stringify([
    {
      number: 7,
      url: "https://github.com/o/r/pull/7",
      title: "feat",
      state: "OPEN",
      mergeable: "MERGEABLE",
      baseRefName: "main",
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
    },
  ]);
  const { run, calls } = fakeRunner({ "pr list": prJson });
  const forge = new GithubForge("o/r", {}, run);
  const st = await forge.prStatus("feature");
  expect(st.state).toBe("open");
  expect(st.number).toBe(7);
  expect(st.url).toBe("https://github.com/o/r/pull/7");
  expect(st.mergeable).toBe(true);
  expect(st.checks).toBe("success");
  expect(st.deployConfigured).toBe(false);
  // queried by head branch + repo
  expect(calls[0]).toContain("--head");
  expect(calls[0]).toContain("feature");
  expect(calls[0]).toContain("o/r");
});

test("GithubForge.prStatus: runningChecks names only the in-flight (pending) checks", async () => {
  const prJson = JSON.stringify([
    {
      number: 8,
      url: "u",
      title: "feat",
      state: "OPEN",
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "test",
          workflowName: "verify",
          status: "IN_PROGRESS",
          conclusion: null,
        },
        {
          __typename: "CheckRun",
          name: "lint",
          workflowName: "CI",
          status: "COMPLETED",
          conclusion: "SUCCESS",
        },
      ],
    },
  ]);
  const { run } = fakeRunner({ "pr list": prJson });
  const st = await new GithubForge("o/r", {}, run).prStatus("feature");
  expect(st.checks).toBe("pending");
  expect(st.runningChecks).toEqual(["verify / test"]);
});

test("GithubForge.prStatus: runningChecks is undefined when nothing is pending", async () => {
  const prJson = JSON.stringify([
    {
      number: 8,
      url: "u",
      title: "feat",
      state: "OPEN",
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
    },
  ]);
  const { run } = fakeRunner({ "pr list": prJson });
  const st = await new GithubForge("o/r", {}, run).prStatus("feature");
  expect(st.runningChecks).toBeUndefined();
});

test("GithubForge.prStatus: surfaces baseRefName (the PR's real target branch)", async () => {
  // A hotfix PR targeting a non-default branch — the case the diff/recap base resolution needs.
  const prJson = JSON.stringify([
    { number: 9, url: "u", title: "hotfix", state: "OPEN", baseRefName: "main" },
  ]);
  const { run, calls } = fakeRunner({ "pr list": prJson });
  const forge = new GithubForge("o/r", {}, run);
  const st = await forge.prStatus("hotfix/backport");
  expect(st.baseRefName).toBe("main");
  // baseRefName must be among the requested --json fields
  expect(calls[0]?.join(" ")).toContain("baseRefName");
});

test("GithubForge.prStatus: maps isDraft from the json", async () => {
  const draftJson = JSON.stringify([
    { number: 7, url: "u", title: "feat", state: "OPEN", mergeable: "MERGEABLE", isDraft: true },
  ]);
  const draftForge = new GithubForge("o/r", {}, fakeRunner({ "pr list": draftJson }).run);
  expect((await draftForge.prStatus("feature")).isDraft).toBe(true);

  // isDraft absent in the json → defaults to false
  const readyJson = JSON.stringify([
    { number: 7, url: "u", title: "feat", state: "OPEN", mergeable: "MERGEABLE" },
  ]);
  const readyForge = new GithubForge("o/r", {}, fakeRunner({ "pr list": readyJson }).run);
  expect((await readyForge.prStatus("feature")).isDraft).toBe(false);
});

test("GithubForge.prStatus: no PR → state none", async () => {
  const { run } = fakeRunner({ "pr list": "[]" });
  const forge = new GithubForge("o/r", { deployWorkflow: "x.yml" }, run);
  const st = await forge.prStatus("feature");
  expect(st.state).toBe("none");
  expect(st.checks).toBe("none");
  expect(st.deployConfigured).toBe(true);
});

test("GithubForge.prStatus: GraphQL rate limit falls back to REST PR status", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "list") {
      throw { stderr: "API rate limit exceeded for graphql resource" };
    }
    if (args[0] === "api" && args.includes("repos/o/r/pulls")) {
      return JSON.stringify([
        {
          number: 7,
          html_url: "https://github.com/o/r/pull/7",
          title: "feat",
          state: "open",
          draft: false,
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-02T03:04:05Z",
          mergeable: true,
          mergeable_state: "clean",
          head: { ref: "feature", sha: "abc123", repo: OWN_REPO },
          base: { ref: "main", repo: OWN_REPO },
          requested_reviewers: [{ login: "reviewer" }],
        },
      ]);
    }
    if (args[0] === "api" && args.includes("repos/o/r/commits/abc123/status")) {
      return JSON.stringify({ state: "success" });
    }
    if (args[0] === "api" && args.includes("repos/o/r/commits/abc123/check-runs")) {
      return JSON.stringify({ check_runs: [] });
    }
    return "";
  };
  const forge = new GithubForge("o/r", {}, run);
  const st = await forge.prStatus("feature");
  expect(st).toMatchObject({
    state: "open",
    number: 7,
    checks: "success",
    mergeable: true,
    mergeStateStatus: "clean",
    baseRefName: "main",
    requestedReviewers: ["reviewer"],
    updatedAt: "2024-01-02T03:04:05Z",
  });
  expect(calls.some((c) => c[0] === "pr" && c[1] === "list")).toBe(true);
  const restList = calls.find((c) => c[0] === "api" && c.includes("repos/o/r/pulls"))!;
  expect(restList).toBeDefined();
  expect(restList.slice(1, 3)).toEqual(["--method", "GET"]);
});

/** REST-only fake for the per-session fallback: one open PR on `head`, checks reading `check`. */
function restPrRunner(o: { head: () => string; check: () => string }) {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    const sha = o.head();
    if (args.includes("repos/o/r/pulls"))
      return JSON.stringify([
        {
          number: 7,
          state: "open",
          head: { ref: "feature", sha, repo: OWN_REPO },
          base: { repo: OWN_REPO },
        },
      ]);
    if (args.includes(`repos/o/r/commits/${sha}/status`))
      return JSON.stringify({ state: o.check() });
    if (args.includes(`repos/o/r/commits/${sha}/check-runs`))
      return JSON.stringify({ check_runs: [] });
    return "[]";
  };
  const count = (path: string) => calls.filter((c) => c.some((a) => a.includes(path))).length;
  return { run, calls, count };
}

test("GithubForge.prStatus: REST fallback caches a settled head's checks and reviews (#2660)", async () => {
  blockGraphql();
  setSystemTime(new Date("2026-10-01T12:00:00Z"));
  try {
    const { run, calls, count } = restPrRunner({ head: () => "abc", check: () => "success" });
    const forge = new GithubForge("o/r", {}, run);
    expect((await forge.prStatus("feature")).checks).toBe("success");
    const first = calls.length;
    expect(first).toBe(4); // pulls, status, check-runs, reviews
    setSystemTime(new Date("2026-10-01T12:04:00Z"));
    expect((await forge.prStatus("feature")).checks).toBe("success");
    expect(calls.length - first).toBe(1); // pulls only
    setSystemTime(new Date("2026-10-01T12:11:00Z"));
    await forge.prStatus("feature");
    expect(count("/status")).toBe(2); // terminal checks expire after 10 min
    expect(count("/reviews")).toBe(2); // reviews after 5 min
  } finally {
    setSystemTime();
    unblockGraphql();
  }
});

test("GithubForge.prStatus: own rerun/cancel and review drop the REST check/review caches", async () => {
  blockGraphql();
  try {
    const { run, count } = restPrRunner({ head: () => "abc", check: () => "failure" });
    const forge = new GithubForge("o/r", {}, run);
    await forge.prStatus("feature");
    await forge.rerunWorkflowRun(9, { failedOnly: true });
    await forge.prStatus("feature");
    expect(count("/status")).toBe(2); // rerun → checks re-read, not a cached failure
    await forge.cancelWorkflowRun(9);
    await forge.prStatus("feature");
    expect(count("/status")).toBe(3);
    expect(count("/reviews")).toBe(1);
    await forge.postReview(7, { event: "COMMENT", body: "x" });
    await forge.prStatus("feature");
    expect(count("/reviews")).toBe(2);
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.prStatus: a REST check read in flight across an own rerun is not cached", async () => {
  blockGraphql();
  try {
    let release!: () => void;
    let gate: Promise<void> | null = new Promise((r) => (release = r));
    let reached!: () => void;
    const statusReached = new Promise<void>((r) => (reached = r));
    const inner = restPrRunner({ head: () => "abc", check: () => "failure" });
    const run = async (args: string[]): Promise<string> => {
      const out = await inner.run(args);
      if (args.some((a) => a.endsWith("/status"))) reached();
      if (
        gate &&
        (args.some((a) => a.endsWith("/status")) || args.some((a) => a.endsWith("/reviews")))
      )
        await gate;
      return out;
    };
    const forge = new GithubForge("o/r", {}, run);
    const first = forge.prStatus("feature");
    await statusReached; // the check read is in flight
    await forge.rerunWorkflowRun(9, { failedOnly: true });
    gate = null;
    release();
    await first;
    await forge.prStatus("feature");
    expect(inner.count("/status")).toBe(2); // stale pre-rerun failure was not cached
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.prStatus: a REST review read in flight across an own review is not cached", async () => {
  blockGraphql();
  try {
    let release!: () => void;
    let gate: Promise<void> | null = new Promise((r) => (release = r));
    let reached!: () => void;
    const reviewsReached = new Promise<void>((r) => (reached = r));
    const inner = restPrRunner({ head: () => "abc", check: () => "success" });
    const run = async (args: string[]): Promise<string> => {
      const out = await inner.run(args);
      if (args.some((a) => a.endsWith("/reviews"))) {
        reached();
        if (gate) await gate;
      }
      return out;
    };
    const forge = new GithubForge("o/r", {}, run);
    const first = forge.prStatus("feature");
    await reviewsReached;
    await forge.postReview(7, { event: "COMMENT", body: "x" });
    gate = null;
    release();
    await first;
    await forge.prStatus("feature");
    expect(inner.count("/reviews")).toBe(2);
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.prStatus: REST fallback re-reads pending checks after 60s and reviews on a new head", async () => {
  blockGraphql();
  setSystemTime(new Date("2026-10-01T12:00:00Z"));
  try {
    let head = "abc";
    const { run, count } = restPrRunner({ head: () => head, check: () => "pending" });
    const forge = new GithubForge("o/r", {}, run);
    await forge.prStatus("feature");
    setSystemTime(new Date("2026-10-01T12:00:30Z"));
    await forge.prStatus("feature");
    expect(count("/status")).toBe(1);
    expect(count("/reviews")).toBe(1);
    setSystemTime(new Date("2026-10-01T12:01:01Z"));
    await forge.prStatus("feature");
    expect(count("/status")).toBe(2); // pending expires after 60s
    expect(count("/reviews")).toBe(1);
    head = "def";
    setSystemTime(new Date("2026-10-01T12:02:02Z")); // past the shared open-pulls TTL (#2834)
    await forge.prStatus("feature");
    expect(count("/reviews")).toBe(2); // new head → fresh review read
  } finally {
    setSystemTime();
    unblockGraphql();
  }
});

/** REST fake for the #2834 fallback: an ETag'd open-pulls list answering `gh api -i` with
 *  `X-Ratelimit-*` headers (304 on a matching `If-None-Match`), per-branch lookups returning a
 *  merged PR, per-head check states and empty reviews. */
function etagRestFake(o: {
  open: () => Array<{ ref: string; sha: string; number: number; updated?: string }>;
  check: (sha: string) => string;
  remaining: () => number;
  version?: () => number;
  lookup?: (ref: string) => unknown[];
}) {
  const calls: string[][] = [];
  const resetSec = () => Math.floor(Date.now() / 1000) + 3600;
  const http = (body: unknown, etag?: string) =>
    [
      "HTTP/2.0 200 OK",
      ...(etag ? [`Etag: ${etag}`] : []),
      `X-Ratelimit-Remaining: ${o.remaining()}`,
      `X-Ratelimit-Reset: ${resetSec()}`,
      "X-Ratelimit-Resource: core",
      "",
      JSON.stringify(body),
    ].join("\r\n");
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    const head = args.find((a) => a.startsWith("head="));
    if (args.includes("repos/o/r/pulls") && head) {
      const ref = head.split(":")[1]!;
      if (o.lookup) return http(o.lookup(ref));
      return http([
        {
          number: 900,
          state: "closed",
          merged_at: "2026-01-01T00:00:00Z",
          head: { ref, sha: "m", repo: OWN_REPO },
          base: { repo: OWN_REPO },
        },
      ]);
    }
    if (args.includes("repos/o/r/pulls")) {
      const etag = `"v${o.version?.() ?? 1}"`;
      const sent = args[args.indexOf("-H") + 1];
      if (args.includes("-H") && sent === `If-None-Match: ${etag}`)
        throw Object.assign(new Error("gh: HTTP 304"), { stderr: "gh: HTTP 304" });
      const rows = o.open().map((p) => ({
        number: p.number,
        state: "open",
        updated_at: p.updated ?? "2026-10-01T00:00:00Z",
        head: { ref: p.ref, sha: p.sha, repo: OWN_REPO },
        base: { repo: OWN_REPO },
      }));
      return http(rows, etag);
    }
    const sha = args.find((a) => a.startsWith("repos/o/r/commits/"))?.split("/")[4];
    if (sha && args.some((a) => a.endsWith("/status")))
      return JSON.stringify({ state: o.check(sha) });
    if (sha) return JSON.stringify({ check_runs: [] });
    return "[]";
  };
  const count = (path: string) => calls.filter((c) => c.some((a) => a.includes(path))).length;
  return { run, calls, count };
}

test("GithubForge.prStatus: REST fallback stays small under a 10-min GraphQL backoff (#2834)", async () => {
  blockGraphql();
  restFallbackReserve.reset();
  const t0 = Date.parse("2026-10-01T12:00:00Z");
  setSystemTime(new Date(t0));
  try {
    const open = Array.from({ length: 20 }, (_, i) => ({
      ref: `b${i}`,
      sha: `s${i}`,
      number: i + 1,
    }));
    const { run, calls } = etagRestFake({
      open: () => open,
      check: (sha) => (["s0", "s1", "s2", "s3", "s4"].includes(sha) ? "pending" : "success"),
      remaining: () => 4000,
    });
    const forge = new GithubForge("o/r", {}, run);
    const branches = [...open.map((p) => p.ref), ...Array.from({ length: 10 }, (_, i) => `m${i}`)];
    for (let t = 0; t <= 600_000; t += 30_000) {
      setSystemTime(new Date(t0 + t));
      for (const b of branches) await forge.prStatus(b);
    }
    expect(calls.length).toBeLessThanOrEqual(300);
    expect((await forge.prStatus("m0")).state).toBe("merged");
    expect((await forge.prStatus("b0")).state).toBe("open");
  } finally {
    setSystemTime();
    unblockGraphql();
    restFallbackReserve.reset();
  }
});

test("GithubForge.prStatus: merged branches are looked up once, then left alone (#2834)", async () => {
  blockGraphql();
  restFallbackReserve.reset();
  setSystemTime(new Date("2026-10-01T12:00:00Z"));
  try {
    const { run, calls } = etagRestFake({
      open: () => [],
      check: () => "success",
      remaining: () => 4000,
    });
    const forge = new GithubForge("o/r", {}, run);
    await forge.prStatus("gone");
    const after = calls.filter((c) => c.some((a) => a.startsWith("head="))).length;
    setSystemTime(new Date("2026-10-01T12:20:00Z")); // within REST_TERMINAL_BRANCH_TTL_MS
    expect((await forge.prStatus("gone")).state).toBe("merged");
    expect(calls.filter((c) => c.some((a) => a.startsWith("head="))).length).toBe(after);
  } finally {
    setSystemTime();
    unblockGraphql();
    restFallbackReserve.reset();
  }
});

test("GithubForge.prStatus: a cached terminal branch is dropped once a new PR shows on the open list (#2834)", async () => {
  blockGraphql();
  restFallbackReserve.reset();
  setSystemTime(new Date("2026-10-01T12:00:00Z"));
  try {
    let open: Array<{ ref: string; sha: string; number: number }> = [];
    let ver = 1;
    let latest = {
      number: 60,
      state: "closed",
      merged_at: null,
      head: { ref: "feature", sha: "a", repo: OWN_REPO },
      base: { repo: OWN_REPO },
    };
    const { run } = etagRestFake({
      open: () => open,
      check: () => "success",
      remaining: () => 4000,
      version: () => ver,
      lookup: () => [latest],
    });
    const forge = new GithubForge("o/r", {}, run);
    expect((await forge.prStatus("feature")).number).toBe(60);
    open = [{ ref: "feature", sha: "b", number: 61 }];
    ver = 2;
    setSystemTime(new Date("2026-10-01T12:01:01Z"));
    expect((await forge.prStatus("feature")).number).toBe(61);
    open = []; // #61 merged
    ver = 3;
    latest = {
      number: 61,
      state: "closed",
      merged_at: "2026-10-01T12:01:30Z",
      head: { ref: "feature", sha: "b", repo: OWN_REPO },
      base: { repo: OWN_REPO },
    } as never;
    setSystemTime(new Date("2026-10-01T12:02:02Z"));
    const st = await forge.prStatus("feature");
    expect(st).toMatchObject({ number: 61, state: "merged" });
  } finally {
    setSystemTime();
    unblockGraphql();
    restFallbackReserve.reset();
  }
});

test("GithubForge.prStatus: a branch with no PR is re-looked up, so an agent's new PR shows at once (#2834)", async () => {
  blockGraphql();
  restFallbackReserve.reset();
  setSystemTime(new Date("2026-10-01T12:00:00Z"));
  try {
    let found: unknown[] = [];
    const { run } = etagRestFake({
      open: () => [],
      check: () => "success",
      remaining: () => 4000,
      lookup: () => found,
    });
    const forge = new GithubForge("o/r", {}, run);
    expect((await forge.prStatus("feature")).state).toBe("none");
    // `gh pr create` by the agent; the open-pulls list is still inside its 60s cache.
    found = [
      {
        number: 62,
        state: "open",
        head: { ref: "feature", sha: "c", repo: OWN_REPO },
        base: { repo: OWN_REPO },
      },
    ];
    setSystemTime(new Date("2026-10-01T12:00:10Z"));
    expect(await forge.prStatus("feature")).toMatchObject({ state: "open", number: 62 });
  } finally {
    setSystemTime();
    unblockGraphql();
    restFallbackReserve.reset();
  }
});

test("GithubForge.prStatus: a reopened PR shows despite a cached closed branch (#2834)", async () => {
  blockGraphql();
  restFallbackReserve.reset();
  setSystemTime(new Date("2026-10-01T12:00:00Z"));
  try {
    let open: Array<{ ref: string; sha: string; number: number }> = [];
    let ver = 1;
    const { run } = etagRestFake({
      open: () => open,
      check: () => "success",
      remaining: () => 4000,
      version: () => ver,
      lookup: () => [
        {
          number: 60,
          state: "closed",
          merged_at: null,
          head: { ref: "feature", sha: "a", repo: OWN_REPO },
          base: { repo: OWN_REPO },
        },
      ],
    });
    const forge = new GithubForge("o/r", {}, run);
    expect((await forge.prStatus("feature")).state).toBe("closed");
    // The agent runs `gh pr reopen 60`; the open-pulls list is still inside its 60s cache.
    open = [{ ref: "feature", sha: "a", number: 60 }];
    ver = 2;
    setSystemTime(new Date("2026-10-01T12:00:10Z"));
    expect(await forge.prStatus("feature")).toMatchObject({ state: "open", number: 60 });
  } finally {
    setSystemTime();
    unblockGraphql();
    restFallbackReserve.reset();
  }
});

test("GithubForge.prStatus: open-pulls list revalidates with If-None-Match and reuses a 304 (#2834)", async () => {
  blockGraphql();
  restFallbackReserve.reset();
  setSystemTime(new Date("2026-10-01T12:00:00Z"));
  try {
    const { run, calls } = etagRestFake({
      open: () => [{ ref: "feature", sha: "abc", number: 7 }],
      check: () => "success",
      remaining: () => 4000,
    });
    const forge = new GithubForge("o/r", {}, run);
    await forge.prStatus("feature");
    // A fresh reading (another repo's read, say) keeps the reserve from forcing a full read.
    setSystemTime(new Date("2026-10-01T12:01:01Z"));
    restFallbackReserve.note({ remaining: 4000, resetAt: Date.now() + 3_600_000 });
    expect((await forge.prStatus("feature")).number).toBe(7);
    const lists = calls.filter((c) => c.includes("repos/o/r/pulls"));
    expect(lists).toHaveLength(2);
    expect(lists[1]).toContain('If-None-Match: "v1"');
    expect(lists[0]).not.toContain("-H");
  } finally {
    setSystemTime();
    unblockGraphql();
    restFallbackReserve.reset();
  }
});

test("GithubForge: a stale reserve reading forces a full list read; below the reserve fallbacks stop (#2834)", async () => {
  blockGraphql();
  restFallbackReserve.reset();
  setSystemTime(new Date("2026-10-01T12:00:00Z"));
  try {
    let remaining = 4000;
    const { run, calls } = etagRestFake({
      open: () => [{ ref: "feature", sha: "abc", number: 7 }],
      check: () => "success",
      remaining: () => remaining,
    });
    const forge = new GithubForge("o/r", {}, run);
    await forge.prStatus("feature");
    remaining = 1400; // agents' own gh calls drained REST while the list stayed unchanged
    setSystemTime(new Date("2026-10-01T12:01:01Z"));
    await forge.prStatus("feature");
    const lists = calls.filter((c) => c.includes("repos/o/r/pulls"));
    expect(lists[1]).not.toContain("-H"); // reading > 60s old → unconditional, headers read
    expect(restFallbackReserve.depleted()).toBe(true);
    const before = calls.length;
    setSystemTime(new Date("2026-10-01T12:03:00Z"));
    await expect(forge.prStatus("feature")).rejects.toThrow(/rate limit/);
    await expect(forge.listOpenPrSnapshot()).rejects.toThrow(/rate limit/);
    await expect(forge.listBacklogCounts()).rejects.toThrow(/rate limit/);
    expect(await forge.prReviewMeta(7)).toBeNull();
    expect(await forge.getIssue(7)).toBeNull();
    expect(calls.length).toBe(before);
    setSystemTime(new Date("2026-10-01T13:01:02Z")); // REST window reset
    expect((await forge.prStatus("feature")).state).toBe("open");
  } finally {
    setSystemTime();
    unblockGraphql();
    restFallbackReserve.reset();
  }
});

test("GithubForge.prStatus: reviews are not re-read while head and updated_at hold (#2834)", async () => {
  blockGraphql();
  restFallbackReserve.reset();
  setSystemTime(new Date("2026-10-01T12:00:00Z"));
  try {
    let updated = "2026-10-01T11:00:00Z";
    const { run, count } = etagRestFake({
      open: () => [{ ref: "feature", sha: "abc", number: 7, updated }],
      check: () => "success",
      remaining: () => 4000,
      version: () => (updated.endsWith("11:00:00Z") ? 1 : 2),
    });
    const forge = new GithubForge("o/r", {}, run);
    await forge.prStatus("feature");
    setSystemTime(new Date("2026-10-01T12:07:00Z"));
    await forge.prStatus("feature");
    expect(count("/reviews")).toBe(1);
    updated = "2026-10-01T12:06:00Z"; // a review landed
    setSystemTime(new Date("2026-10-01T12:09:00Z"));
    await forge.prStatus("feature");
    expect(count("/reviews")).toBe(2);
  } finally {
    setSystemTime();
    unblockGraphql();
    restFallbackReserve.reset();
  }
});

test("GithubForge.getEpicStructure: a REST read is held for the rest of the GraphQL backoff (#2834)", async () => {
  blockGraphql();
  restFallbackReserve.reset();
  setSystemTime(new Date("2026-10-01T12:00:00Z"));
  try {
    const calls: string[][] = [];
    const run = async (args: string[]): Promise<string> => {
      calls.push(args);
      if (args.includes("repos/o/r/issues/1"))
        return JSON.stringify({ number: 1, title: "epic", state: "open", body: "", html_url: "u" });
      return "[]";
    };
    const forge = new GithubForge("o/r", {}, run);
    await forge.getEpicStructure(1);
    const first = calls.length;
    expect(first).toBeGreaterThan(0);
    setSystemTime(new Date("2026-10-01T12:10:00Z")); // past EPIC_STRUCTURE_TTL_MS
    await forge.getEpicStructure(1);
    expect(calls.length).toBe(first);
    unblockGraphql();
    blockGraphql(); // a later backoff window: the earlier window's read is not held
    await forge.getEpicStructure(1);
    expect(calls.length).toBeGreaterThan(first);
  } finally {
    setSystemTime();
    unblockGraphql();
    restFallbackReserve.reset();
  }
});

test("GithubForge.merge: invokes gh pr merge with squash + delete-branch", async () => {
  const { run, calls } = fakeRunner({});
  const forge = new GithubForge("o/r", {}, run);
  await forge.merge(7, { method: "squash", deleteBranch: true });
  // calls[0] is the stack probe (#2059); the merge itself is the `pr merge` call.
  const args = calls.find((c) => c[0] === "pr")!;
  expect(args.slice(0, 3)).toEqual(["pr", "merge", "7"]);
  expect(args).toContain("--squash");
  expect(args).toContain("--delete-branch");
  expect(args).toContain("o/r");
});

test("GithubForge.merge: refuses before merging when the live head moved off expectedHeadSha (F09)", async () => {
  const { run, calls } = fakeRunner({
    "api repos/o/r/pulls/7": JSON.stringify({ stack: null, sha: "PUSHED", baseRef: "main" }),
  });
  const forge = new GithubForge("o/r", {}, run);
  await expect(
    forge.merge(7, { method: "squash", deleteBranch: true, expectedHeadSha: "REVIEWED" }),
  ).rejects.toThrow(/head moved/);
  expect(calls.some((c) => c[0] === "pr" && c[1] === "merge")).toBe(false);
});

test("GithubForge.merge: binds a matching expectedHeadSha via --match-head-commit", async () => {
  const { run, calls } = fakeRunner({
    "api repos/o/r/pulls/7": JSON.stringify({ stack: null, sha: "REVIEWED", baseRef: "main" }),
  });
  const forge = new GithubForge("o/r", {}, run);
  await forge.merge(7, { method: "squash", deleteBranch: true, expectedHeadSha: "REVIEWED" });
  const args = calls.find((c) => c[0] === "pr")!;
  expect(args.slice(-2)).toEqual(["--match-head-commit", "REVIEWED"]);
});

test("GithubForge.redeploy: invokes gh workflow run with ref", async () => {
  const { run, calls } = fakeRunner({});
  const forge = new GithubForge("o/r", { deployWorkflow: "deploy.yml" }, run);
  await forge.redeploy({ workflow: "deploy.yml", ref: "main" });
  const args = calls[0]!;
  expect(args.slice(0, 2)).toEqual(["workflow", "run"]);
  expect(args).toContain("deploy.yml");
  expect(args).toContain("--ref");
  expect(args).toContain("main");
});

test("GithubForge.addIssueLabel: ensures the label exists, then adds it", async () => {
  const { run, calls } = fakeRunner({});
  const forge = new GithubForge("o/r", {}, run);
  await forge.addIssueLabel(7, "shepherd:active");
  expect(calls[0]!.slice(0, 3)).toEqual(["label", "create", "shepherd:active"]);
  expect(calls[1]).toEqual([
    "issue",
    "edit",
    "7",
    "--repo",
    "o/r",
    "--add-label",
    "shepherd:active",
  ]);
});

test("GithubForge.addIssueLabel: a pre-existing label (label create throws) still adds", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "label" && args[1] === "create") throw new Error("label already exists");
    return "";
  };
  const forge = new GithubForge("o/r", {}, run);
  await forge.addIssueLabel(7, "shepherd:active"); // must not throw
  expect(calls.some((c) => c[0] === "issue" && c.includes("--add-label"))).toBe(true);
});

test("GithubForge.removeIssueLabel: gh issue edit --remove-label", async () => {
  const { run, calls } = fakeRunner({});
  const forge = new GithubForge("o/r", {}, run);
  await forge.removeIssueLabel(7, "shepherd:active");
  expect(calls[0]).toEqual([
    "issue",
    "edit",
    "7",
    "--repo",
    "o/r",
    "--remove-label",
    "shepherd:active",
  ]);
});

test("GithubForge.kind + slug", () => {
  const forge = new GithubForge("o/r", {}, async () => "");
  expect(forge.kind).toBe("github");
  expect(forge.slug).toBe("o/r");
});

test("GithubForge.webUrl: returns https://github.com/<slug>", () => {
  const forge = new GithubForge("o/r", {}, async () => "");
  expect(forge.webUrl).toBe("https://github.com/o/r");
});

test("GithubForge.postReview: request-changes invokes gh pr review", async () => {
  const { run, calls } = fakeRunner({});
  const forge = new GithubForge("o/r", {}, run);
  await forge.postReview(7, { event: "REQUEST_CHANGES", body: "nope" });
  expect(calls[0]).toEqual([
    "pr",
    "review",
    "7",
    "--repo",
    "o/r",
    "--request-changes",
    "--body",
    "nope",
  ]);
});

test("GithubForge.postReview: comment maps to --comment", async () => {
  const { run, calls } = fakeRunner({});
  const forge = new GithubForge("o/r", {}, run);
  await forge.postReview(7, { event: "COMMENT", body: "fyi" });
  expect(calls[0]).toEqual(["pr", "review", "7", "--repo", "o/r", "--comment", "--body", "fyi"]);
});

test("GithubForge.prStatus: surfaces head SHA from headRefOid", async () => {
  const prJson = JSON.stringify([
    {
      number: 7,
      url: "u",
      title: "feat",
      state: "OPEN",
      mergeable: "MERGEABLE",
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
      headRefOid: "abc123",
    },
  ]);
  const { run, calls } = fakeRunner({ "pr list": prJson });
  const forge = new GithubForge("o/r", {}, run);
  const st = await forge.prStatus("feature");
  expect(st.headSha).toBe("abc123");
  expect(calls[0]!.join(" ")).toContain("headRefOid");
});

test("GithubForge.listIssues: createdAt is parsed to a finite ms number from ISO string", async () => {
  const isoDate = "2024-03-15T10:30:00Z";
  const expectedMs = Date.parse(isoDate);
  const issuesJson = JSON.stringify([
    { number: 1, title: "T", body: "b", url: "u", labels: [], createdAt: isoDate },
  ]);
  const { run } = fakeRunner({ "issue list": issuesJson });
  const forge = new GithubForge("o/r", {}, run);
  const issues = await forge.listIssues();
  expect(issues[0]!.createdAt).toBe(expectedMs);
  expect(Number.isFinite(issues[0]!.createdAt)).toBe(true);
});

test("GithubForge.listIssues: missing createdAt falls back to Date.now() (finite number)", async () => {
  const before = Date.now();
  const issuesJson = JSON.stringify([
    { number: 2, title: "T2", body: "", url: "u2", labels: [] },
    // no createdAt field
  ]);
  const { run } = fakeRunner({ "issue list": issuesJson });
  const forge = new GithubForge("o/r", {}, run);
  const issues = await forge.listIssues();
  const after = Date.now();
  expect(Number.isFinite(issues[0]!.createdAt)).toBe(true);
  expect(issues[0]!.createdAt).toBeGreaterThanOrEqual(before);
  expect(issues[0]!.createdAt).toBeLessThanOrEqual(after);
});

test("GithubForge.listIssues: invalid createdAt string falls back to Date.now() (finite)", async () => {
  const before = Date.now();
  const issuesJson = JSON.stringify([
    { number: 3, title: "T3", body: "", url: "u3", labels: [], createdAt: "not-a-date" },
  ]);
  const { run } = fakeRunner({ "issue list": issuesJson });
  const forge = new GithubForge("o/r", {}, run);
  const issues = await forge.listIssues();
  const after = Date.now();
  expect(Number.isFinite(issues[0]!.createdAt)).toBe(true);
  expect(issues[0]!.createdAt).toBeGreaterThanOrEqual(before);
  expect(issues[0]!.createdAt).toBeLessThanOrEqual(after);
});

test("GithubForge.prStatus: picks newest human review, skips pending/dismissed", async () => {
  const prJson = JSON.stringify([
    {
      number: 7,
      url: "u",
      title: "feat",
      state: "OPEN",
      mergeable: "MERGEABLE",
      statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
      reviews: [
        {
          author: { login: "alice" },
          state: "COMMENTED",
          body: "nit",
          submittedAt: "2024-01-01T00:00:00Z",
        },
        {
          author: { login: "bob" },
          state: "CHANGES_REQUESTED",
          body: "fix this",
          submittedAt: "2024-01-02T00:00:00Z",
        },
        {
          author: { login: "carol" },
          state: "PENDING",
          body: "wip",
          submittedAt: "2024-01-03T00:00:00Z",
        },
      ],
    },
  ]);
  const { run } = fakeRunner({ "pr list": prJson });
  const forge = new GithubForge("o/r", {}, run);
  const st = await forge.prStatus("feature");
  expect(st.latestReview).toEqual({
    state: "changes_requested",
    author: "bob",
    submittedAt: Date.parse("2024-01-02T00:00:00Z"),
  });
});

test("GithubForge.prStatus: excludes critic-marked reviews from latestReview", async () => {
  const prJson = JSON.stringify([
    {
      number: 7,
      url: "u",
      title: "feat",
      state: "OPEN",
      reviews: [
        {
          author: { login: "alice" },
          state: "COMMENTED",
          body: "human note",
          submittedAt: "2024-01-01T00:00:00Z",
        },
        {
          author: { login: "alice" },
          state: "CHANGES_REQUESTED",
          body: "critic findings\n\n<!-- shepherd-critic -->",
          submittedAt: "2024-01-02T00:00:00Z",
        },
      ],
    },
  ]);
  const { run } = fakeRunner({ "pr list": prJson });
  const forge = new GithubForge("o/r", {}, run);
  const st = await forge.prStatus("feature");
  expect(st.latestReview).toEqual({
    state: "commented",
    author: "alice",
    submittedAt: Date.parse("2024-01-01T00:00:00Z"),
  });
});

test("GithubForge.prStatus: no reviews → latestReview undefined", async () => {
  const prJson = JSON.stringify([{ number: 7, url: "u", title: "f", state: "OPEN", reviews: [] }]);
  const { run, calls } = fakeRunner({ "pr list": prJson });
  const st = await new GithubForge("o/r", {}, run).prStatus("feature");
  expect(st.latestReview).toBeUndefined();
  expect(calls[0]!.join(",")).toContain("reviews");
});

test("GithubForge.listWorkflowRuns: newest run per workflow, jobs mapped, newest-first", async () => {
  // run list newest-first: CI has two runs (keep #200), Deploy one (#150).
  const runList = JSON.stringify([
    {
      databaseId: 200,
      workflowName: "CI",
      workflowDatabaseId: 11,
      status: "completed",
      conclusion: "failure",
      headSha: "sha2",
      createdAt: "2024-05-02T00:00:00Z",
      url: "https://gh/run/200",
    },
    {
      databaseId: 150,
      workflowName: "Deploy",
      workflowDatabaseId: 22,
      status: "in_progress",
      conclusion: null,
      headSha: "sha2",
      createdAt: "2024-05-01T12:00:00Z",
      url: "https://gh/run/150",
    },
    {
      databaseId: 100,
      workflowName: "CI",
      workflowDatabaseId: 11,
      status: "completed",
      conclusion: "success",
      headSha: "sha1",
      createdAt: "2024-05-01T00:00:00Z",
      url: "https://gh/run/100",
    },
  ]);
  const jobsById: Record<string, string> = {
    "200": JSON.stringify({
      jobs: [
        { name: "lint", status: "completed", conclusion: "success", url: "https://gh/job/a" },
        { name: "test", status: "completed", conclusion: "failure", url: "https://gh/job/b" },
      ],
    }),
    "150": JSON.stringify({
      jobs: [{ name: "deploy", status: "in_progress", conclusion: null, url: "https://gh/job/c" }],
    }),
  };
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "repo" && args[1] === "view")
      return JSON.stringify({ defaultBranchRef: { name: "main" } });
    if (args[0] === "run" && args[1] === "list") return runList;
    if (args[0] === "run" && args[1] === "view") return jobsById[args[2]!] ?? "{}";
    return "";
  };
  const forge = new GithubForge("o/r", {}, run);
  const runs = await forge.listWorkflowRuns();

  expect(runs).toEqual([
    {
      runId: 200,
      workflowId: 11,
      workflowName: "CI",
      runUrl: "https://gh/run/200",
      headSha: "sha2",
      createdAt: Date.parse("2024-05-02T00:00:00Z"),
      state: "failure",
      jobs: [
        { name: "lint", state: "success", url: "https://gh/job/a" },
        { name: "test", state: "failure", url: "https://gh/job/b" },
      ],
    },
    {
      runId: 150,
      workflowId: 22,
      workflowName: "Deploy",
      runUrl: "https://gh/run/150",
      headSha: "sha2",
      createdAt: Date.parse("2024-05-01T12:00:00Z"),
      state: "pending",
      jobs: [{ name: "deploy", state: "pending", url: "https://gh/job/c" }],
    },
  ]);
  // queried the default branch, never the stale CI run #100
  const listCall = calls.find((c) => c[0] === "run" && c[1] === "list")!;
  expect(listCall).toContain("main");
  expect(calls.some((c) => c[0] === "run" && c[1] === "view" && c[2] === "100")).toBe(false);
});

test("GithubForge.listWorkflowRuns: no default branch → []", async () => {
  const { run } = fakeRunner({ "repo view": "{}" });
  expect(await new GithubForge("o/r", {}, run).listWorkflowRuns()).toEqual([]);
});

test("GithubForge.listWorkflowRuns: empty run list → []", async () => {
  const { run } = fakeRunner({
    "repo view": JSON.stringify({ defaultBranchRef: { name: "main" } }),
    "run list": "[]",
  });
  expect(await new GithubForge("o/r", {}, run).listWorkflowRuns()).toEqual([]);
});

test("GithubForge.listWorkflowRuns: caps at 10 workflows", async () => {
  const runList = JSON.stringify(
    Array.from({ length: 25 }, (_, i) => ({
      databaseId: i,
      workflowName: `wf-${i}`,
      status: "completed",
      conclusion: "success",
      headSha: "s",
      createdAt: `2024-05-${String((i % 27) + 1).padStart(2, "0")}T00:00:00Z`,
      url: `u${i}`,
    })),
  );
  let viewCalls = 0;
  const run = async (args: string[]): Promise<string> => {
    if (args[0] === "repo" && args[1] === "view")
      return JSON.stringify({ defaultBranchRef: { name: "main" } });
    if (args[0] === "run" && args[1] === "list") return runList;
    if (args[0] === "run" && args[1] === "view") {
      viewCalls++;
      return JSON.stringify({ jobs: [] });
    }
    return "";
  };
  const runs = await new GithubForge("o/r", {}, run).listWorkflowRuns();
  expect(runs.length).toBe(10);
  expect(viewCalls).toBe(10);
});

/** Actions fake: one completed CI run whose `attempt` the test controls; counts list/view calls. */
function actionsRunner() {
  const state = { attempt: 1, list: 0, view: 0 };
  const run = async (args: string[]): Promise<string> => {
    if (args[0] === "repo" && args[1] === "view")
      return JSON.stringify({ defaultBranchRef: { name: "main" } });
    if (args[0] === "run" && args[1] === "list") {
      state.list++;
      return JSON.stringify([
        { databaseId: 9, attempt: state.attempt, workflowName: "CI", status: "completed" },
      ]);
    }
    if (args[0] === "run" && args[1] === "view") {
      state.view++;
      return JSON.stringify({ jobs: [{ name: "t", status: "completed", conclusion: "success" }] });
    }
    return "";
  };
  return { run, state };
}

test("GithubForge.listWorkflowRuns: 30s single-flight cache; completed jobs cached per attempt (#2660)", async () => {
  setSystemTime(new Date("2026-10-01T12:00:00Z"));
  try {
    const { run, state } = actionsRunner();
    const forge = new GithubForge("o/r", {}, run);
    await Promise.all([forge.listWorkflowRuns(), forge.listWorkflowRuns()]);
    setSystemTime(new Date("2026-10-01T12:00:29Z"));
    await forge.listWorkflowRuns();
    expect(state).toMatchObject({ list: 1, view: 1 });
    setSystemTime(new Date("2026-10-01T12:00:31Z"));
    const runs = await forge.listWorkflowRuns();
    expect(state).toMatchObject({ list: 2, view: 1 }); // completed run, same attempt → no view
    expect(runs[0]!.jobs).toEqual([{ name: "t", state: "success", url: undefined }]);
    state.attempt = 2; // rerun elsewhere keeps the id, bumps the attempt
    setSystemTime(new Date("2026-10-01T12:01:02Z"));
    await forge.listWorkflowRuns();
    expect(state).toMatchObject({ list: 3, view: 2 });
  } finally {
    setSystemTime();
  }
});

test("GithubForge.listWorkflowRuns: rerun and cancel invalidate the cache", async () => {
  const { run, state } = actionsRunner();
  const forge = new GithubForge("o/r", {}, run);
  await forge.listWorkflowRuns();
  await forge.rerunWorkflowRun(9, { failedOnly: false });
  await forge.listWorkflowRuns();
  expect(state).toMatchObject({ list: 2, view: 2 });
  await forge.cancelWorkflowRun(9);
  await forge.listWorkflowRuns();
  expect(state).toMatchObject({ list: 3, view: 3 });
});

test("GithubForge.rerunWorkflowRun: full re-run invokes gh run rerun with the id + repo", async () => {
  const { run, calls } = fakeRunner({});
  await new GithubForge("o/r", {}, run).rerunWorkflowRun(200, { failedOnly: false });
  expect(calls[0]).toEqual(["run", "rerun", "200", "--repo", "o/r"]);
});

test("GithubForge.rerunWorkflowRun: failedOnly adds --failed", async () => {
  const { run, calls } = fakeRunner({});
  await new GithubForge("o/r", {}, run).rerunWorkflowRun(200, { failedOnly: true });
  expect(calls[0]).toEqual(["run", "rerun", "200", "--repo", "o/r", "--failed"]);
});

test("GithubForge.cancelWorkflowRun: invokes gh run cancel with the id + repo", async () => {
  const { run, calls } = fakeRunner({});
  await new GithubForge("o/r", {}, run).cancelWorkflowRun(150);
  expect(calls[0]).toEqual(["run", "cancel", "150", "--repo", "o/r"]);
});

test("GithubForge.postReview: request-changes falls back to pr comment when review is rejected", async () => {
  // GitHub 422s request-changes on a self-authored PR; emulate gh exiting non-zero
  // on the review call, then succeeding (and echoing the URL) on pr comment.
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[1] === "review") throw new Error("Can not request changes on your own pull request");
    return "https://github.com/o/r/pull/7#issuecomment-99\n";
  };
  const forge = new GithubForge("o/r", {}, run);
  const result = await forge.postReview(7, { event: "REQUEST_CHANGES", body: "nope" });
  expect(result).toEqual({ url: "https://github.com/o/r/pull/7#issuecomment-99" });
  expect(calls[0]!.slice(0, 2)).toEqual(["pr", "review"]);
  expect(calls[1]).toEqual(["pr", "comment", "7", "--repo", "o/r", "--body", "nope"]);
});

test("GithubForge.listPrComments: parses id/author/body/createdAt from gh pr view", async () => {
  const COMMENTS_JSON = JSON.stringify({
    comments: [
      { id: "IC_1", author: { login: "alice" }, body: "first", createdAt: "2024-02-02T00:00:00Z" },
      // no id → falls back to the comment url so per-round dedup still has a stable key
      {
        url: "https://gh/c/2",
        author: { login: "bob" },
        body: "second",
        createdAt: "2024-02-03T00:00:00Z",
      },
    ],
  });
  const { run, calls } = fakeRunner({ "pr view": COMMENTS_JSON });
  const forge = new GithubForge("o/r", {}, run);
  const comments = await forge.listPrComments(7);
  expect(comments).toEqual([
    { id: "IC_1", author: "alice", body: "first", createdAt: Date.parse("2024-02-02T00:00:00Z") },
    {
      id: "https://gh/c/2",
      author: "bob",
      body: "second",
      createdAt: Date.parse("2024-02-03T00:00:00Z"),
    },
  ]);
  expect(calls[0]).toEqual(["pr", "view", "7", "--repo", "o/r", "--json", "comments"]);
});

test("GithubForge.listPrComments: empty/absent comments → []", async () => {
  const { run } = fakeRunner({ "pr view": JSON.stringify({}) });
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.listPrComments(7)).toEqual([]);
});

test("GithubForge.closeIssue: invokes gh issue close with the issue number and repo", async () => {
  const { run, calls } = fakeRunner({});
  const forge = new GithubForge("o/r", {}, run);
  await forge.closeIssue(42);
  expect(calls[0]).toEqual(["issue", "close", "42", "--repo", "o/r"]);
});

test("GithubForge.comment: posts a PR comment via gh pr comment", async () => {
  const { run, calls } = fakeRunner({});
  const forge = new GithubForge("o/r", {}, run);
  await forge.comment(7, "@dependabot rebase");
  expect(calls).toEqual([["pr", "comment", "7", "--repo", "o/r", "--body", "@dependabot rebase"]]);
});

test("GithubForge.listRunJobs: maps a run's jobs to the four-light vocab", async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args[0] === "run" && args[1] === "view" && args[2] === "200")
      return JSON.stringify({
        jobs: [
          { name: "lint", status: "completed", conclusion: "success", url: "https://gh/job/a" },
          { name: "test", status: "in_progress", conclusion: null },
        ],
      });
    return "{}";
  };
  const jobs = await new GithubForge("o/r", {}, run).listRunJobs(200);
  expect(jobs).toEqual([
    { name: "lint", state: "success", url: "https://gh/job/a" },
    { name: "test", state: "pending", url: undefined },
  ]);
});

test("GithubForge.listWorkflowRunHistory: filters by workflow + branch, jobs empty, newest-first", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "repo" && args[1] === "view")
      return JSON.stringify({ defaultBranchRef: { name: "main" } });
    if (args[0] === "run" && args[1] === "list")
      return JSON.stringify([
        {
          databaseId: 90,
          workflowName: "CI",
          workflowDatabaseId: 11,
          status: "completed",
          conclusion: "success",
          headSha: "shaA",
          createdAt: "2024-05-01T00:00:00Z",
          url: "https://gh/run/90",
        },
        {
          databaseId: 99,
          workflowName: "CI",
          workflowDatabaseId: 11,
          status: "completed",
          conclusion: "failure",
          headSha: "shaB",
          createdAt: "2024-05-03T00:00:00Z",
          url: "https://gh/run/99",
        },
      ]);
    return "";
  };
  const runs = await new GithubForge("o/r", {}, run).listWorkflowRunHistory(11, { limit: 10 });

  // newest-first; jobs deliberately empty (lazy)
  expect(runs).toEqual([
    {
      runId: 99,
      workflowId: 11,
      workflowName: "CI",
      runUrl: "https://gh/run/99",
      headSha: "shaB",
      createdAt: Date.parse("2024-05-03T00:00:00Z"),
      state: "failure",
      jobs: [],
    },
    {
      runId: 90,
      workflowId: 11,
      workflowName: "CI",
      runUrl: "https://gh/run/90",
      headSha: "shaA",
      createdAt: Date.parse("2024-05-01T00:00:00Z"),
      state: "success",
      jobs: [],
    },
  ]);
  const listCall = calls.find((c) => c[0] === "run" && c[1] === "list")!;
  expect(listCall).toContain("--workflow");
  expect(listCall).toContain("11");
  expect(listCall).toContain("--branch");
  expect(listCall).toContain("main");
  expect(listCall).toContain("--limit");
  expect(listCall).toContain("10");
  // never fans out to per-run job views for history
  expect(calls.some((c) => c[0] === "run" && c[1] === "view")).toBe(false);
});

test("GithubForge.listWorkflowRunHistory: no default branch → []", async () => {
  const run = async (args: string[]): Promise<string> => (args[0] === "repo" ? "{}" : "");
  expect(await new GithubForge("o/r", {}, run).listWorkflowRunHistory(11, { limit: 10 })).toEqual(
    [],
  );
});

test("GithubForge.ensureIssueLink: appends Closes #N when body has no link", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") return "Some PR description";
    return "";
  };
  const forge = new GithubForge("o/r", {}, run);
  await forge.ensureIssueLink!(7, 3);
  const editCall = calls.find((c) => c[0] === "pr" && c[1] === "edit")!;
  expect(editCall).toBeDefined();
  expect(editCall).toContain("--body");
  const bodyIdx = editCall.indexOf("--body");
  expect(editCall[bodyIdx + 1]).toBe("Some PR description\n\nCloses #3");
});

test("GithubForge.ensureIssueLink: appends to empty body without leading newlines", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") return "";
    return "";
  };
  const forge = new GithubForge("o/r", {}, run);
  await forge.ensureIssueLink!(7, 3);
  const editCall = calls.find((c) => c[0] === "pr" && c[1] === "edit")!;
  const bodyIdx = editCall.indexOf("--body");
  expect(editCall[bodyIdx + 1]).toBe("Closes #3");
});

test("GithubForge.ensureIssueLink: no-op when body already contains Closes #N", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") return "Description\n\nCloses #3";
    return "";
  };
  const forge = new GithubForge("o/r", {}, run);
  await forge.ensureIssueLink!(7, 3);
  expect(calls.find((c) => c[0] === "pr" && c[1] === "edit")).toBeUndefined();
});

test("GithubForge.ensureIssueLink: no-op when body contains a different closing keyword (Fixes #N)", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") return "Description\n\nFixes #3";
    return "";
  };
  const forge = new GithubForge("o/r", {}, run);
  await forge.ensureIssueLink!(7, 3);
  expect(calls.find((c) => c[0] === "pr" && c[1] === "edit")).toBeUndefined();
});

test("GithubForge.ensureIssueLink: does not treat Closes #15 as a link for issue #1", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") return "Description\n\nCloses #15";
    return "";
  };
  const forge = new GithubForge("o/r", {}, run);
  await forge.ensureIssueLink!(7, 1);
  // #15 should NOT match issue #1 — edit must be called
  expect(calls.find((c) => c[0] === "pr" && c[1] === "edit")).toBeDefined();
});

test("GithubForge.ensureIssueLink: null body (gh serializes body-less PR as literal 'null') → Closes #N only", async () => {
  // `gh pr view --json body -q '.body // empty'` returns empty string for a null body.
  // The old query `.body` returned the literal string "null", which corrupted the body.
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    // Simulate the fixed jq query: `.body // empty` returns "" for a null body.
    // The -q arg is at index args.indexOf("-q") + 1; verify the query is correct.
    if (args[0] === "pr" && args[1] === "view") {
      const qIdx = args.indexOf("-q");
      const query = qIdx >= 0 ? args[qIdx + 1] : "";
      // With the old broken query `.body`, gh would emit "null" (jq serializes JSON null).
      // With the fixed query `.body // empty`, gh emits "" (empty output → trims to "").
      // We simulate what the fixed gh+jq produces: empty string.
      return query === ".body // empty" ? "" : "null";
    }
    return "";
  };
  const forge = new GithubForge("o/r", {}, run);
  await forge.ensureIssueLink!(7, 3);
  const editCall = calls.find((c) => c[0] === "pr" && c[1] === "edit")!;
  expect(editCall).toBeDefined();
  const bodyIdx = editCall.indexOf("--body");
  expect(editCall[bodyIdx + 1]).toBe("Closes #3");
});

test("GithubForge.prStatus: mergeStateStatus mapped from uppercase GitHub enum values", async () => {
  const mkSt = async (raw: string) => {
    const prJson = JSON.stringify([
      { number: 1, url: "u", title: "t", state: "OPEN", mergeStateStatus: raw },
    ]);
    return new GithubForge("o/r", {}, fakeRunner({ "pr list": prJson }).run).prStatus("feature");
  };
  expect((await mkSt("DIRTY")).mergeStateStatus).toBe("dirty");
  expect((await mkSt("BLOCKED")).mergeStateStatus).toBe("blocked");
  expect((await mkSt("UNSTABLE")).mergeStateStatus).toBe("unstable");
  expect((await mkSt("CLEAN")).mergeStateStatus).toBe("clean");
});

test("GithubForge.prStatus: mergeStateStatus undefined when field absent", async () => {
  const prJson = JSON.stringify([{ number: 1, url: "u", title: "t", state: "OPEN" }]);
  const { run } = fakeRunner({ "pr list": prJson });
  const st = await new GithubForge("o/r", {}, run).prStatus("feature");
  expect(st.mergeStateStatus).toBeUndefined();
});

test("GithubForge.prStatus: mergeStateStatus undefined for unrecognised/future value", async () => {
  const prJson = JSON.stringify([
    { number: 1, url: "u", title: "t", state: "OPEN", mergeStateStatus: "SOME_FUTURE_VALUE" },
  ]);
  const { run } = fakeRunner({ "pr list": prJson });
  const st = await new GithubForge("o/r", {}, run).prStatus("feature");
  expect(st.mergeStateStatus).toBeUndefined();
});

test("GithubForge: a rejecting runner propagates as a rejected promise (fail-closed)", async () => {
  const run = async (): Promise<string> => {
    throw new Error("gh: network error");
  };
  const forge = new GithubForge("o/r", {}, run);
  await expect(forge.listIssues()).rejects.toThrow("gh: network error");
});

test("GithubForge.openPr: draft:true appends --draft to gh pr create args", async () => {
  const prListJson = JSON.stringify([
    {
      number: 5,
      url: "u",
      title: "T",
      state: "OPEN",
      mergeable: "MERGEABLE",
      statusCheckRollup: [],
    },
  ]);
  const { run, calls } = fakeRunner({ "pr list": prListJson });
  const forge = new GithubForge("o/r", {}, run);
  await forge.openPr({ head: "feat", base: "main", title: "T", body: "B", draft: true });
  const createCall = calls.find((c) => c[0] === "pr" && c[1] === "create")!;
  expect(createCall).toBeDefined();
  expect(createCall).toContain("--draft");
});

test("GithubForge.openPr: draft:false (or omitted) does NOT pass --draft", async () => {
  const prListJson = JSON.stringify([
    {
      number: 5,
      url: "u",
      title: "T",
      state: "OPEN",
      mergeable: "MERGEABLE",
      statusCheckRollup: [],
    },
  ]);
  const { run, calls } = fakeRunner({ "pr list": prListJson });
  const forge = new GithubForge("o/r", {}, run);
  await forge.openPr({ head: "feat", base: "main", title: "T", body: "B" });
  const createCall = calls.find((c) => c[0] === "pr" && c[1] === "create")!;
  expect(createCall).toBeDefined();
  expect(createCall).not.toContain("--draft");
});

test("GithubForge.openPr: empty diff (gh stderr 'No commits between') → EmptyDiffError", async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "create") {
      // Mirror an execFile rejection: stderr carries gh's empty-diff message.
      const err = new Error("Command failed: gh pr create") as Error & { stderr?: string };
      err.stderr = "No commits between main and epic/327-foo\n";
      throw err;
    }
    return "";
  };
  const forge = new GithubForge("o/r", {}, run);
  let caught: unknown;
  try {
    await forge.openPr({ head: "epic/327-foo", base: "main", title: "T", body: "B" });
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(EmptyDiffError);
  expect((caught as EmptyDiffError).head).toBe("epic/327-foo");
  expect((caught as EmptyDiffError).base).toBe("main");
});

test("GithubForge.openPr: unrelated failure propagates unchanged (NOT EmptyDiffError)", async () => {
  const boom = new Error("network unreachable") as Error & { stderr?: string };
  boom.stderr = "network unreachable";
  const run = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" && args[1] === "create") throw boom;
    return "";
  };
  const forge = new GithubForge("o/r", {}, run);
  let caught: unknown;
  try {
    await forge.openPr({ head: "feat", base: "main", title: "T", body: "B" });
  } catch (e) {
    caught = e;
  }
  expect(caught).toBe(boom);
  expect(caught).not.toBeInstanceOf(EmptyDiffError);
});

test("GithubForge.markReady: invokes gh pr ready <n> --repo", async () => {
  const { run, calls } = fakeRunner({});
  const forge = new GithubForge("o/r", {}, run);
  await forge.markReady!(42);
  expect(calls[0]).toEqual(["pr", "ready", "42", "--repo", "o/r"]);
});

test("GithubForge.convertToDraft: invokes gh pr ready <n> --repo --undo", async () => {
  const { run, calls } = fakeRunner({});
  const forge = new GithubForge("o/r", {}, run);
  await forge.convertToDraft!(42);
  expect(calls[0]).toEqual(["pr", "ready", "42", "--repo", "o/r", "--undo"]);
});

test("GithubForge.closePr: invokes gh pr close with the PR number and repo", async () => {
  const { run, calls } = fakeRunner({});
  const forge = new GithubForge("o/r", {}, run);
  await forge.closePr!(42);
  expect(calls[0]).toEqual(["pr", "close", "42", "--repo", "o/r"]);
});

test("GithubForge.repoMergeSettings: a pull_request rule, auto-merge off, admin", async () => {
  const { run, calls } = fakeRunner({
    "api repos/o/r": JSON.stringify({
      default_branch: "trunk",
      allow_auto_merge: false,
      permissions: { admin: true },
    }),
    "api repos/o/r/rules/branches/trunk?per_page=100": JSON.stringify([
      { type: "deletion" },
      { type: "pull_request", parameters: {} },
    ]),
  });
  const settings = await new GithubForge("o/r", {}, run).repoMergeSettings!();
  expect(settings).toEqual({ requiresPr: true, autoMergeAllowed: false, canAdminister: true });
  expect(calls.map((c) => c.join(" "))).toEqual([
    "api repos/o/r",
    "api repos/o/r/rules/branches/trunk?per_page=100",
  ]);
});

test("GithubForge.repoMergeSettings: no rules, auto-merge field absent → unknown", async () => {
  const { run } = fakeRunner({
    "api repos/o/r": JSON.stringify({ default_branch: "main", permissions: { admin: false } }),
    "api repos/o/r/rules/branches/main?per_page=100": "[]",
  });
  expect(await new GithubForge("o/r", {}, run).repoMergeSettings!()).toEqual({
    requiresPr: false,
    autoMergeAllowed: null,
    canAdminister: false,
  });
});

test("GithubForge.allowedMergeMethods: the allowed flags, read once per TTL", async () => {
  const { run, calls } = fakeRunner({
    "api repos/o/r": JSON.stringify({
      allow_merge_commit: false,
      allow_squash_merge: true,
      allow_rebase_merge: true,
    }),
  });
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.allowedMergeMethods!()).toEqual(["squash", "rebase"]);
  expect(await forge.allowedMergeMethods!()).toEqual(["squash", "rebase"]);
  expect(calls.length).toBe(1);
});

test("GithubForge.allowedMergeMethods: flags withheld (no push access) → unknown", async () => {
  const { run } = fakeRunner({ "api repos/o/r": JSON.stringify({ allow_squash_merge: true }) });
  expect(await new GithubForge("o/r", {}, run).allowedMergeMethods!()).toBeNull();
});

test("GithubForge.enableAutoMerge: arms gh pr merge --auto, pinned to the head commit", async () => {
  const { run, calls } = fakeRunner({});
  await new GithubForge("o/r", {}, run).enableAutoMerge!(7, "squash", "abc");
  expect(calls[0]!.join(" ")).toBe("pr merge 7 --repo o/r --auto --squash --match-head-commit abc");
});

test("GithubForge.enableRepoAutoMerge: PATCHes allow_auto_merge on the repo", async () => {
  const { run, calls } = fakeRunner({});
  await new GithubForge("o/r", {}, run).enableRepoAutoMerge!();
  expect(calls[0]).toEqual([
    "api",
    "--method",
    "PATCH",
    "repos/o/r",
    "-F",
    "allow_auto_merge=true",
  ]);
});

test("GithubForge.canPush: WRITE → true", async () => {
  const { run } = fakeRunner({
    "repo view": JSON.stringify({ viewerPermission: "WRITE" }),
  });
  expect(await new GithubForge("o/r", {}, run).canPush!()).toBe(true);
});

test("GithubForge.canPush: ADMIN → true", async () => {
  const { run } = fakeRunner({
    "repo view": JSON.stringify({ viewerPermission: "ADMIN" }),
  });
  expect(await new GithubForge("o/r", {}, run).canPush!()).toBe(true);
});

test("GithubForge.canPush: MAINTAIN → true", async () => {
  const { run } = fakeRunner({
    "repo view": JSON.stringify({ viewerPermission: "MAINTAIN" }),
  });
  expect(await new GithubForge("o/r", {}, run).canPush!()).toBe(true);
});

test("GithubForge.canPush: READ → false", async () => {
  const { run } = fakeRunner({
    "repo view": JSON.stringify({ viewerPermission: "READ" }),
  });
  expect(await new GithubForge("o/r", {}, run).canPush!()).toBe(false);
});

test("GithubForge.canPush: NONE → false", async () => {
  const { run } = fakeRunner({
    "repo view": JSON.stringify({ viewerPermission: "NONE" }),
  });
  expect(await new GithubForge("o/r", {}, run).canPush!()).toBe(false);
});

test("GithubForge.canPush: TRIAGE → false (definitive deny)", async () => {
  const { run } = fakeRunner({
    "repo view": JSON.stringify({ viewerPermission: "TRIAGE" }),
  });
  expect(await new GithubForge("o/r", {}, run).canPush!()).toBe(false);
});

// A probe failure is NOT a definitive deny — it throws so the caller can treat it
// as retryable, rather than silently reporting "no push access".
test("GithubForge.canPush: garbled JSON → throws (probe failure)", async () => {
  const { run } = fakeRunner({ "repo view": "not-json{{" });
  expect(new GithubForge("o/r", {}, run).canPush!()).rejects.toThrow();
});

test("GithubForge.canPush: runner throws → rethrows (probe failure)", async () => {
  const run = async (): Promise<string> => {
    throw new Error("network error");
  };
  expect(new GithubForge("o/r", {}, run).canPush!()).rejects.toThrow();
});

test("GithubForge.canPush: absent/unknown permission → throws (probe failure)", async () => {
  const { run } = fakeRunner({ "repo view": JSON.stringify({}) });
  expect(new GithubForge("o/r", {}, run).canPush!()).rejects.toThrow();
});

test("GithubForge.listPullRequests: maps headSha (from headRefOid) and headRefName", async () => {
  const prsJson = JSON.stringify([
    {
      number: 9,
      title: "feat: stuff",
      url: "https://github.com/o/r/pull/9",
      author: { login: "alice" },
      createdAt: "2024-03-01T00:00:00Z",
      isDraft: false,
      mergeable: "MERGEABLE",
      statusCheckRollup: [],
      reviews: [],
      headRefName: "feat/stuff",
      headRefOid: "deadbeef1234",
    },
  ]);
  const { run, calls } = fakeRunner({ "pr list": prsJson });
  const forge = new GithubForge("o/r", {}, run);
  const prs = await forge.listPullRequests();
  expect(prs[0]!.headSha).toBe("deadbeef1234");
  expect(prs[0]!.headRefName).toBe("feat/stuff");
  // headRefOid must be in the --json field list
  const prListCall = calls.find((c) => c[0] === "pr" && c[1] === "list")!;
  expect(prListCall.join(" ")).toContain("headRefOid");
});

test("GithubForge.listPullRequests: headSha/headRefName undefined when absent in payload", async () => {
  const prsJson = JSON.stringify([
    { number: 1, title: "t", url: "u", author: { login: "a" }, createdAt: "2024-01-01T00:00:00Z" },
  ]);
  const { run } = fakeRunner({ "pr list": prsJson });
  const prs = await new GithubForge("o/r", {}, run).listPullRequests();
  expect(prs[0]!.headSha).toBeUndefined();
  expect(prs[0]!.headRefName).toBeUndefined();
});

test("GithubForge.prReviewMeta: parses body/baseRefName/isCrossRepository/state (OPEN→open)", async () => {
  const viewJson = JSON.stringify({
    body: "PR description",
    baseRefName: "main",
    isCrossRepository: false,
    state: "OPEN",
  });
  const { run, calls } = fakeRunner({ "pr view": viewJson });
  const forge = new GithubForge("o/r", {}, run);
  const meta = await forge.prReviewMeta!(7);
  expect(meta).toEqual({
    body: "PR description",
    baseRefName: "main",
    isCrossRepository: false,
    state: "open",
  });
  // number-keyed: args must contain ["pr", "view", "7"]
  expect(calls[0]!.slice(0, 3)).toEqual(["pr", "view", "7"]);
  expect(calls[0]!).toContain("--repo");
  expect(calls[0]!).toContain("o/r");
  const jsonArg = calls[0]!.join(" ");
  expect(jsonArg).toContain("body");
  expect(jsonArg).toContain("baseRefName");
  expect(jsonArg).toContain("isCrossRepository");
  expect(jsonArg).toContain("state");
});

test("GithubForge.prReviewMeta: MERGED → merged", async () => {
  const viewJson = JSON.stringify({
    body: "",
    baseRefName: "main",
    isCrossRepository: true,
    state: "MERGED",
  });
  const { run } = fakeRunner({ "pr view": viewJson });
  const meta = await new GithubForge("o/r", {}, run).prReviewMeta!(7);
  expect(meta!.state).toBe("merged");
  expect(meta!.isCrossRepository).toBe(true);
});

test("GithubForge.prReviewMeta: CLOSED → closed", async () => {
  const viewJson = JSON.stringify({
    body: "",
    baseRefName: "dev",
    isCrossRepository: false,
    state: "CLOSED",
  });
  const { run } = fakeRunner({ "pr view": viewJson });
  const meta = await new GithubForge("o/r", {}, run).prReviewMeta!(7);
  expect(meta!.state).toBe("closed");
});

test("GithubForge.prReviewMeta: unexpected state → none", async () => {
  const viewJson = JSON.stringify({
    body: "",
    baseRefName: "main",
    isCrossRepository: false,
    state: "UNKNOWN_FUTURE",
  });
  const { run } = fakeRunner({ "pr view": viewJson });
  const meta = await new GithubForge("o/r", {}, run).prReviewMeta!(7);
  expect(meta!.state).toBe("none");
});

test("GithubForge.prReviewMeta: runner throws → returns null (best-effort)", async () => {
  const run = async (): Promise<string> => {
    throw new Error("not found");
  };
  const forge = new GithubForge("o/r", {}, run);
  const meta = await forge.prReviewMeta!(99);
  expect(meta).toBeNull();
});

test("GithubForge.prReviewMeta: missing fields default to empty/false", async () => {
  const viewJson = JSON.stringify({ state: "OPEN" });
  const { run } = fakeRunner({ "pr view": viewJson });
  const meta = await new GithubForge("o/r", {}, run).prReviewMeta!(7);
  expect(meta).toEqual({ body: "", baseRefName: "", isCrossRepository: false, state: "open" });
});

test("GithubForge.prReviewMeta: REST fallback during GraphQL backoff", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr") throw new Error("unexpected gh pr view");
    return JSON.stringify({
      body: "REST body",
      state: "closed",
      merged_at: "2026-01-01T00:00:00Z",
      base: { ref: "main", repo: { full_name: "o/r" } },
      head: { repo: { full_name: "fork/r" } },
    });
  };
  blockGraphql();
  try {
    const meta = await new GithubForge("o/r", {}, run).prReviewMeta!(7);
    expect(meta).toEqual({
      body: "REST body",
      baseRefName: "main",
      isCrossRepository: true,
      state: "merged",
    });
    expect(calls[0]!.slice(0, 4)).toEqual(["api", "--method", "GET", "repos/o/r/pulls/7"]);
  } finally {
    unblockGraphql();
  }
});

test("GithubForge.prReviewMeta: retries REST after GraphQL rate-limit error", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr") throw { stderr: "API rate limit exceeded for graphql resource" };
    return JSON.stringify({
      body: "REST body",
      state: "open",
      merged_at: null,
      base: { ref: "dev", repo: { full_name: "o/r" } },
      head: { repo: { full_name: "o/r" } },
    });
  };
  const meta = await new GithubForge("o/r", {}, run).prReviewMeta!(7);
  expect(meta).toEqual({
    body: "REST body",
    baseRefName: "dev",
    isCrossRepository: false,
    state: "open",
  });
  expect(calls.some((c) => c[0] === "pr" && c[1] === "view")).toBe(true);
  expect(calls.some((c) => c.slice(0, 4).join(" ") === "api --method GET repos/o/r/pulls/7")).toBe(
    true,
  );
});

// ── listOpenPrStatuses + countOpenPrs ────────────────────────────────────────

/** A complete GhPr-shaped node exercising every field that mapGhPr touches. */
const FULL_PR_NODE = {
  number: 42,
  url: "https://github.com/o/r/pull/42",
  title: "feat: full parity",
  state: "OPEN",
  createdAt: "2025-01-15T12:00:00Z",
  mergeable: "MERGEABLE",
  mergeStateStatus: "CLEAN",
  isDraft: false,
  statusCheckRollup: [
    {
      __typename: "CheckRun",
      name: "ci",
      workflowName: "CI",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      detailsUrl: "https://gh/job/ci",
    },
  ],
  headRefOid: "deadbeef1234",
  headRefName: "feat/full",
  baseRefName: "main",
  reviews: [
    {
      author: { login: "alice" },
      state: "APPROVED",
      body: "",
      submittedAt: "2025-01-14T00:00:00Z",
    },
  ],
  reviewRequests: [{ login: "bob" }],
  headRepositoryOwner: { login: "o" },
};

test("mapGhPr parity: prStatus and listOpenPrStatuses produce identical PrStatus fields", async () => {
  const prListJson = JSON.stringify([FULL_PR_NODE]);
  const { run } = fakeRunner({ "pr list": prListJson });
  const forge = new GithubForge("o/r", { deployWorkflow: "deploy.yml" }, run);

  const fromPrStatus = await forge.prStatus("feat/full");

  const map = await forge.listOpenPrStatuses!();
  const fromBatch = map.get("feat/full");

  expect(fromBatch).toBeDefined();
  const fields = [
    "state",
    "number",
    "url",
    "title",
    "createdAt",
    "mergeable",
    "mergeStateStatus",
    "isDraft",
    "checks",
    "headSha",
    "baseRefName",
    "latestReview",
    "requestedReviewers",
    "deployConfigured",
  ] as const;
  for (const f of fields) {
    expect(fromBatch![f]).toEqual(fromPrStatus[f]);
  }
});

test("listOpenPrStatuses: non-fork selects expected-owner PR regardless of array order", async () => {
  const internalPr = {
    number: 10,
    url: "u10",
    title: "internal",
    state: "OPEN",
    headRefName: "feat/shared",
    headRepositoryOwner: { login: "o" },
  };
  const forkPr = {
    number: 20,
    url: "u20",
    title: "forker",
    state: "OPEN",
    headRefName: "feat/shared",
    headRepositoryOwner: { login: "someforker" },
    isCrossRepository: true,
  };

  // Sub-case A: internal PR first in array
  {
    const { run } = fakeRunner({ "pr list": JSON.stringify([internalPr, forkPr]) });
    const map = await new GithubForge("o/r", {}, run).listOpenPrStatuses!();
    expect(map.get("feat/shared")!.number).toBe(10);
  }

  // Sub-case B: forker PR first in array — must still resolve to internal
  {
    const { run } = fakeRunner({ "pr list": JSON.stringify([forkPr, internalPr]) });
    const map = await new GithubForge("o/r", {}, run).listOpenPrStatuses!();
    expect(map.get("feat/shared")!.number).toBe(10);
  }
});

test("listOpenPrStatuses: fork forge selects fork-owner PR over upstream-owner", async () => {
  const upstreamPr = {
    number: 5,
    url: "u5",
    title: "upstream",
    state: "OPEN",
    headRefName: "feat/thing",
    headRepositoryOwner: { login: "up" },
  };
  const forkPr = {
    number: 9,
    url: "u9",
    title: "fork",
    state: "OPEN",
    headRefName: "feat/thing",
    headRepositoryOwner: { login: "me" },
  };

  // forkSlug "me/r", slug "up/r" → forkOwner = "me"
  const { run } = fakeRunner({ "pr list": JSON.stringify([upstreamPr, forkPr]) });
  const forge = new GithubForge("up/r", {}, run, "me/r");
  const map = await forge.listOpenPrStatuses!();
  expect(map.get("feat/thing")!.number).toBe(9);
});

test("listOpenPrStatuses: distinct headRefNames → distinct keys; missing headRefName skipped", async () => {
  const prs = [
    {
      number: 1,
      url: "u1",
      title: "a",
      state: "OPEN",
      headRefName: "branch-a",
      headRepositoryOwner: { login: "o" },
    },
    {
      number: 2,
      url: "u2",
      title: "b",
      state: "OPEN",
      headRefName: "branch-b",
      headRepositoryOwner: { login: "o" },
    },
    { number: 3, url: "u3", title: "c", state: "OPEN" /* no headRefName */ },
  ];
  const { run } = fakeRunner({ "pr list": JSON.stringify(prs) });
  const forge = new GithubForge("o/r", {}, run);
  const map = await forge.listOpenPrStatuses!();
  expect(map.size).toBe(2);
  expect(map.has("branch-a")).toBe(true);
  expect(map.has("branch-b")).toBe(true);
  expect(map.get("branch-a")!.number).toBe(1);
  expect(map.get("branch-b")!.number).toBe(2);
});

test("listOpenPrStatuses: cap log fires once at ≥200, latches on second call", async () => {
  const prs200 = Array.from({ length: 200 }, (_, i) => ({
    number: i + 1,
    url: `u${i + 1}`,
    title: `pr${i + 1}`,
    state: "OPEN",
    headRefName: `branch-${i + 1}`,
  }));
  const { run } = fakeRunner({ "pr list": JSON.stringify(prs200) });
  const forge = new GithubForge("o/r", {}, run);

  const warnCalls: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => warnCalls.push(args);
  try {
    await forge.listOpenPrStatuses!();
    await forge.listOpenPrStatuses!(); // second call: latch must suppress
  } finally {
    console.warn = origWarn;
  }

  expect(warnCalls.length).toBe(1);
  expect(String(warnCalls[0]![0])).toContain("≥200");
});

test("countOpenPrs: returns array length from --json number response", async () => {
  const prs = Array.from({ length: 7 }, (_, i) => ({ number: i + 1 }));
  const { run, calls } = fakeRunner({ "pr list": JSON.stringify(prs) });
  const forge = new GithubForge("o/r", {}, run);
  const count = await forge.countOpenPrs!();
  expect(count).toBe(7);
  const listCall = calls.find((c) => c[0] === "pr" && c[1] === "list")!;
  expect(listCall).toContain("number");
  expect(listCall).toContain("open");
});

// ── listOpenPrSnapshot ───────────────────────────────────────────────────────

/** Multi-PR fixture for golden-equivalence tests. Every node has a parseable
 *  createdAt so comparisons don't flake on Date.now() fallback. */
const SNAPSHOT_NODES = [
  {
    number: 1,
    url: "https://github.com/o/r/pull/1",
    title: "feat: alpha",
    state: "OPEN",
    author: { login: "alice" },
    createdAt: "2026-01-02T03:04:05Z",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    statusCheckRollup: [
      {
        __typename: "CheckRun",
        name: "ci",
        workflowName: "CI",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        detailsUrl: "https://gh/job/ci",
      },
    ],
    reviews: [
      {
        author: { login: "bob" },
        state: "APPROVED",
        body: "",
        submittedAt: "2026-01-01T00:00:00Z",
      },
    ],
    reviewRequests: [{ login: "carol" }],
    headRefName: "feat/alpha",
    headRefOid: "aaa111",
    baseRefName: "main",
    labels: [{ name: "feature" }],
    headRepositoryOwner: { login: "o" },
  },
  {
    number: 2,
    url: "https://github.com/o/r/pull/2",
    title: "fix: beta",
    state: "OPEN",
    author: { login: "dave" },
    createdAt: "2026-01-03T00:00:00Z",
    isDraft: true,
    mergeable: "CONFLICTING",
    mergeStateStatus: "DIRTY",
    statusCheckRollup: [],
    reviews: [],
    reviewRequests: [],
    headRefName: "fix/beta",
    headRefOid: "bbb222",
    baseRefName: "main",
    labels: [],
    headRepositoryOwner: { login: "o" },
  },
];

/** Expected PullRequest[] golden output for SNAPSHOT_NODES (no defaultBranch → def=null). */
const EXPECTED_PRS: PullRequest[] = [
  {
    number: 1,
    title: "feat: alpha",
    url: "https://github.com/o/r/pull/1",
    author: "alice",
    kind: "regular",
    createdAt: Date.parse("2026-01-02T03:04:05Z"),
    isDraft: false,
    mergeable: true,
    mergeStateStatus: "clean",
    checks: "success",
    jobs: [{ name: "CI / ci", state: "success", url: "https://gh/job/ci" }],
    latestReview: {
      state: "approved",
      author: "bob",
      submittedAt: Date.parse("2026-01-01T00:00:00Z"),
    },
    nonDefaultBase: undefined,
    headSha: "aaa111",
    headRefName: "feat/alpha",
    baseRefName: "main",
    mergeMethod: "squash",
  },
  {
    number: 2,
    title: "fix: beta",
    url: "https://github.com/o/r/pull/2",
    author: "dave",
    kind: "regular",
    createdAt: Date.parse("2026-01-03T00:00:00Z"),
    isDraft: true,
    mergeable: false,
    mergeStateStatus: "dirty",
    checks: "none",
    jobs: [],
    latestReview: undefined,
    nonDefaultBase: undefined,
    headSha: "bbb222",
    headRefName: "fix/beta",
    baseRefName: "main",
    mergeMethod: "squash",
  },
];

/** Expected statuses Map golden output for SNAPSHOT_NODES (deployConfigured=false). */
const EXPECTED_STATUSES: Map<string, PrStatus> = new Map([
  [
    "feat/alpha",
    {
      state: "open",
      number: 1,
      url: "https://github.com/o/r/pull/1",
      title: "feat: alpha",
      authorLogin: "alice",
      isFork: false,
      createdAt: Date.parse("2026-01-02T03:04:05Z"),
      mergeable: true,
      mergeStateStatus: "clean",
      isDraft: false,
      checks: "success",
      runningChecks: undefined,
      jobs: [{ name: "CI / ci", state: "success", url: "https://gh/job/ci" }],
      headSha: "aaa111",
      baseRefName: "main",
      latestReview: {
        state: "approved",
        author: "bob",
        submittedAt: Date.parse("2026-01-01T00:00:00Z"),
      },
      reviewerStates: {
        bob: { state: "approved", latestAt: Date.parse("2026-01-01T00:00:00Z") },
      },
      requestedReviewers: ["carol"],
      deployConfigured: false,
      mergeMethod: "squash",
    },
  ],
  [
    "fix/beta",
    {
      state: "open",
      number: 2,
      url: "https://github.com/o/r/pull/2",
      title: "fix: beta",
      authorLogin: "dave",
      isFork: false,
      createdAt: Date.parse("2026-01-03T00:00:00Z"),
      mergeable: false,
      mergeStateStatus: "dirty",
      isDraft: true,
      checks: "none",
      runningChecks: undefined,
      jobs: undefined,
      headSha: "bbb222",
      baseRefName: "main",
      latestReview: undefined,
      reviewerStates: {} as Record<string, PrReviewerState>,
      requestedReviewers: [],
      deployConfigured: false,
      mergeMethod: "squash",
    },
  ],
]);

test("listOpenPrSnapshot: golden equivalence — prs matches PullRequest[] shape", async () => {
  const { run } = fakeRunner({ "pr list": JSON.stringify(SNAPSHOT_NODES) });
  const forge = new GithubForge("o/r", {}, run);
  const snap = await forge.listOpenPrSnapshot!();
  expect(snap.prs).toEqual(EXPECTED_PRS);
});

test("listOpenPrSnapshot: golden equivalence — statuses matches Map<string, PrStatus>", async () => {
  const { run } = fakeRunner({ "pr list": JSON.stringify(SNAPSHOT_NODES) });
  const forge = new GithubForge("o/r", {}, run);
  const snap = await forge.listOpenPrSnapshot!();
  expect(snap.statuses).toEqual(EXPECTED_STATUSES);
});

test("listOpenPrSnapshot: single underlying fetch — one pr list call yields both shapes", async () => {
  const { run, calls } = fakeRunner({ "pr list": JSON.stringify(SNAPSHOT_NODES) });
  const forge = new GithubForge("o/r", {}, run);
  const snap = await forge.listOpenPrSnapshot!();
  const prListCalls = calls.filter((c) => c[0] === "pr" && c[1] === "list");
  expect(prListCalls.length).toBe(1);
  // Both shapes populated from the single call
  expect(snap.prs.length).toBe(2);
  expect(snap.statuses.size).toBe(2);
});

test("listOpenPrSnapshot: requests union field set including author, labels, state, mergeStateStatus", async () => {
  const { run, calls } = fakeRunner({ "pr list": "[]" });
  const forge = new GithubForge("o/r", {}, run);
  await forge.listOpenPrSnapshot!();
  const listCall = calls.find((c) => c[0] === "pr" && c[1] === "list")!;
  const jsonFields = (listCall[listCall.indexOf("--json") + 1] ?? "").split(",");
  for (const field of [
    "author",
    "labels",
    "state",
    "mergeStateStatus",
    "reviewRequests",
    "headRepositoryOwner",
  ]) {
    expect(jsonFields).toContain(field);
  }
});

test("listOpenPrSnapshot: fork-collision dedup — expectedOwner wins regardless of order", async () => {
  const ownedPr = {
    number: 10,
    url: "u10",
    title: "owned",
    state: "OPEN",
    createdAt: "2026-01-01T00:00:00Z",
    headRefName: "feat/shared",
    headRepositoryOwner: { login: "o" },
  };
  const forkPr = {
    number: 20,
    url: "u20",
    title: "fork",
    state: "OPEN",
    createdAt: "2026-01-01T00:00:00Z",
    headRefName: "feat/shared",
    headRepositoryOwner: { login: "someforker" },
    isCrossRepository: true,
  };

  // fork-owner first → owned PR should still win
  {
    const { run } = fakeRunner({ "pr list": JSON.stringify([forkPr, ownedPr]) });
    const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
    expect(snap.statuses.get("feat/shared")!.number).toBe(10);
  }

  // owned PR first → still 10
  {
    const { run } = fakeRunner({ "pr list": JSON.stringify([ownedPr, forkPr]) });
    const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
    expect(snap.statuses.get("feat/shared")!.number).toBe(10);
  }
});

test("listOpenPrSnapshot: headPushable only for a head in the repo that is not its default branch", async () => {
  const node = (number: number, headRefName: string, owner: string) => ({
    number,
    url: `u${number}`,
    title: "t",
    state: "OPEN",
    createdAt: "2026-01-01T00:00:00Z",
    headRefName,
    baseRefName: "release",
    headRepositoryOwner: { login: owner },
  });
  const { run } = fakeRunner({
    "pr list": JSON.stringify([
      node(1, "feat/a", "o"),
      node(2, "main", "someforker"),
      node(3, "feat/b", "someforker"),
      node(4, "main", "o"),
    ]),
    "repo view": JSON.stringify({ defaultBranchRef: { name: "main" } }),
  });
  const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(snap.prs.map((p) => p.headPushable)).toEqual([true, false, false, false]);
});

test("listOpenPrSnapshot: REST fallback reads headPushable from the pulls payload alone", async () => {
  const pull = (number: number, ref: string, owner: string) => ({
    number,
    html_url: `u${number}`,
    title: "t",
    state: "open",
    created_at: "2026-01-04T00:00:00Z",
    user: { login: "alice" },
    head: { ref, sha: `sha${number}`, repo: { full_name: `${owner}/r`, owner: { login: owner } } },
    base: { ref: "release", repo: { full_name: "o/r", default_branch: "main" } },
  });
  const run = async (args: string[]): Promise<string> => {
    if (args[0] === "pr" || args[0] === "repo" || args[0] === "run")
      throw new Error(`unexpected GraphQL helper: ${args.join(" ")}`);
    if (args.includes("repos/o/r/pulls"))
      return JSON.stringify([
        pull(1, "feat/a", "O"),
        pull(2, "feat/b", "forker"),
        pull(3, "main", "o"),
      ]);
    if (args.some((a) => a.includes("/status"))) return JSON.stringify({ state: "success" });
    if (args.some((a) => a.includes("/check-runs")))
      return JSON.stringify({ total_count: 0, check_runs: [] });
    return "";
  };
  blockGraphql();
  try {
    const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
    expect(snap.prs.map((p) => p.headPushable)).toEqual([true, false, false]);
  } finally {
    unblockGraphql();
  }
});

test("listOpenPrSnapshot: headPushable stays unset while the default branch is unknown", async () => {
  const { run } = fakeRunner({
    "pr list": JSON.stringify([
      {
        number: 1,
        url: "u1",
        title: "t",
        state: "OPEN",
        createdAt: "2026-01-01T00:00:00Z",
        headRefName: "feat/a",
        headRepositoryOwner: { login: "o" },
      },
    ]),
  });
  const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(snap.prs[0]!.headPushable).toBeUndefined();
});

test("listOpenPrSnapshot: capped=true when 200 nodes returned", async () => {
  const prs200 = Array.from({ length: 200 }, (_, i) => ({
    number: i + 1,
    url: `u${i + 1}`,
    title: `pr${i + 1}`,
    state: "OPEN",
    createdAt: "2026-01-01T00:00:00Z",
    headRefName: `branch-${i + 1}`,
  }));
  const { run } = fakeRunner({ "pr list": JSON.stringify(prs200) });
  const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(snap.capped).toBe(true);
});

test("listOpenPrSnapshot: capped=false when fewer than 200 nodes returned", async () => {
  const { run } = fakeRunner({ "pr list": JSON.stringify(SNAPSHOT_NODES) });
  const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(snap.capped).toBe(false);
});

test("listOpenPrSnapshot: REST fallback during GraphQL backoff maps PRs and avoids GraphQL helpers", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr" || args[0] === "repo" || args[0] === "run") {
      throw new Error(`unexpected GraphQL helper: ${args.join(" ")}`);
    }
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify([
        {
          number: 9,
          html_url: "https://github.com/o/r/pull/9",
          title: "feat: rest",
          body: "Closes #1",
          state: "open",
          draft: true,
          created_at: "2026-01-04T00:00:00Z",
          mergeable: false,
          mergeable_state: "dirty",
          user: { login: "alice" },
          head: { ref: "feat/rest", sha: "sha9", repo: OWN_REPO },
          base: { ref: "main", repo: OWN_REPO },
          requested_reviewers: [{ login: "bob" }],
        },
      ]);
    }
    if (args.includes("repos/o/r/commits/sha9/status")) {
      return JSON.stringify({ state: "success" });
    }
    if (args.includes("repos/o/r/commits/sha9/check-runs")) {
      expect(args.slice(0, 3)).toEqual(["api", "--method", "GET"]);
      return JSON.stringify({
        total_count: 1,
        check_runs: [{ status: "completed", conclusion: "success" }],
      });
    }
    return "";
  };
  blockGraphql();
  try {
    const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
    expect(snap.prs).toEqual([
      {
        number: 9,
        title: "feat: rest",
        url: "https://github.com/o/r/pull/9",
        author: "alice",
        kind: "regular",
        createdAt: Date.parse("2026-01-04T00:00:00Z"),
        isDraft: true,
        mergeable: false,
        // Must match the GraphQL mapper: without it the PRs-tab conflict chip silently stops
        // seeing DIRTY whenever the REST fallback is in play.
        mergeStateStatus: "dirty",
        checks: "success",
        jobs: [],
        headSha: "sha9",
        headRefName: "feat/rest",
        // Both must match the GraphQL mapper too, for the same reason as mergeStateStatus: the
        // merge confirmation names the real target branch and method (#2299).
        baseRefName: "main",
        mergeMethod: "squash",
      },
    ]);
    expect(snap.statuses.get("feat/rest")).toMatchObject({
      state: "open",
      number: 9,
      checks: "success",
      requestedReviewers: ["bob"],
      baseRefName: "main",
    });
    expect(calls.some((c) => c[0] === "pr" || c[0] === "repo" || c[0] === "run")).toBe(false);
  } finally {
    unblockGraphql();
  }
});

test("listOpenPrSnapshot: gh pr list rate-limit fallback does not start defaultBranch or awaitingApproval", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "list") {
      throw { stderr: "API rate limit exceeded for graphql resource" };
    }
    if (args[0] === "repo" || args[0] === "run") {
      throw new Error(`unexpected helper after rate limit: ${args.join(" ")}`);
    }
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify([
        {
          number: 10,
          html_url: "u10",
          title: "feat",
          state: "open",
          user: { login: "alice" },
          head: { ref: "feat/x", sha: "sha10", repo: OWN_REPO },
          base: { repo: OWN_REPO },
        },
      ]);
    }
    if (args.includes("repos/o/r/commits/sha10/status"))
      return JSON.stringify({ state: "success" });
    if (args.includes("repos/o/r/commits/sha10/check-runs")) {
      return JSON.stringify({ total_count: 0, check_runs: [] });
    }
    return "";
  };
  const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(snap.statuses.get("feat/x")!.checks).toBe("success");
  expect(calls.some((c) => c[0] === "repo" || c[0] === "run")).toBe(false);
});

test("listOpenPrSnapshot: REST check lookup failure maps repo-wide checks to pending", async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify([
        {
          number: 11,
          html_url: "u11",
          title: "feat",
          state: "open",
          user: { login: "alice" },
          head: { ref: "feat/pending", sha: "sha11", repo: OWN_REPO },
          base: { repo: OWN_REPO },
        },
      ]);
    }
    if (args.includes("repos/o/r/commits/sha11/status"))
      return JSON.stringify({ state: "success" });
    if (args.includes("repos/o/r/commits/sha11/check-runs")) throw new Error("check-runs failed");
    return "";
  };
  blockGraphql();
  try {
    const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
    expect(snap.prs[0]!.checks).toBe("pending");
    expect(snap.statuses.get("feat/pending")!.checks).toBe("pending");
  } finally {
    unblockGraphql();
  }
});

test("listOpenPrSnapshot: malformed REST status JSON maps that PR to pending", async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify([
        {
          number: 15,
          html_url: "u15",
          title: "feat",
          state: "open",
          user: { login: "alice" },
          head: { ref: "feat/bad-status", sha: "sha15", repo: OWN_REPO },
          base: { repo: OWN_REPO },
        },
      ]);
    }
    if (args.includes("repos/o/r/commits/sha15/status")) return "not-json";
    if (args.includes("repos/o/r/commits/sha15/check-runs")) {
      return JSON.stringify({
        total_count: 1,
        check_runs: [{ status: "completed", conclusion: "success" }],
      });
    }
    return "";
  };
  blockGraphql();
  try {
    const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
    expect(snap.prs[0]!.checks).toBe("pending");
    expect(snap.statuses.get("feat/bad-status")!.checks).toBe("pending");
  } finally {
    unblockGraphql();
  }
});

test("listOpenPrSnapshot: REST check enrichment reuses cached head checks", async () => {
  let checkCalls = 0;
  const run = async (args: string[]): Promise<string> => {
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify([
        {
          number: 16,
          html_url: "u16",
          title: "feat",
          state: "open",
          user: { login: "alice" },
          head: { ref: "feat/cache", sha: "sha16", repo: OWN_REPO },
          base: { repo: OWN_REPO },
        },
      ]);
    }
    if (args.includes("repos/o/r/commits/sha16/status")) {
      checkCalls++;
      return JSON.stringify({ state: "success" });
    }
    if (args.includes("repos/o/r/commits/sha16/check-runs")) {
      checkCalls++;
      return JSON.stringify({ total_count: 0, check_runs: [] });
    }
    return "";
  };
  blockGraphql();
  try {
    const forge = new GithubForge("o/r", {}, run);
    expect((await forge.listOpenPrSnapshot!()).prs[0]!.checks).toBe("success");
    expect((await forge.listOpenPrSnapshot!()).prs[0]!.checks).toBe("success");
    expect(checkCalls).toBe(2);
  } finally {
    unblockGraphql();
  }
});

test("listOpenPrSnapshot: REST check enrichment budget maps overflow PRs to pending", async () => {
  let checkCalls = 0;
  const run = async (args: string[]): Promise<string> => {
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify(
        Array.from({ length: 41 }, (_, i) => ({
          number: i + 1,
          html_url: `u${i + 1}`,
          title: "feat",
          state: "open",
          user: { login: "alice" },
          head: { ref: `feat/${i + 1}`, sha: `sha${i + 1}`, repo: OWN_REPO },
          base: { repo: OWN_REPO },
        })),
      );
    }
    if (args.some((arg) => arg.includes("/status"))) {
      checkCalls++;
      return JSON.stringify({ state: "success" });
    }
    if (args.some((arg) => arg.includes("/check-runs"))) {
      checkCalls++;
      return JSON.stringify({ total_count: 0, check_runs: [] });
    }
    return "";
  };
  blockGraphql();
  try {
    const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
    expect(snap.prs.slice(0, 40).every((pr) => pr.checks === "success")).toBe(true);
    expect(snap.prs[40]!.checks).toBe("pending");
    expect(checkCalls).toBe(80);
  } finally {
    unblockGraphql();
  }
});

test("listOpenPrSnapshot: REST ignores combined-status pending sentinel when no legacy statuses exist", async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify([
        {
          number: 14,
          html_url: "u14",
          title: "feat",
          state: "open",
          user: { login: "alice" },
          head: { ref: "feat/actions", sha: "sha14", repo: OWN_REPO },
          base: { repo: OWN_REPO },
        },
      ]);
    }
    if (args.includes("repos/o/r/commits/sha14/status")) {
      return JSON.stringify({ state: "pending", statuses: [] });
    }
    if (args.includes("repos/o/r/commits/sha14/check-runs")) {
      return JSON.stringify({
        total_count: 1,
        check_runs: [{ status: "completed", conclusion: "success" }],
      });
    }
    return "";
  };
  blockGraphql();
  try {
    const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
    expect(snap.prs[0]!.checks).toBe("success");
    expect(snap.statuses.get("feat/actions")!.checks).toBe("success");
  } finally {
    unblockGraphql();
  }
});

test("listOpenPrSnapshot: incomplete REST check-runs pagination maps falsely-green data to pending", async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify([
        {
          number: 12,
          html_url: "u12",
          title: "feat",
          state: "open",
          user: { login: "alice" },
          head: { ref: "feat/truncated", sha: "sha12", repo: OWN_REPO },
          base: { repo: OWN_REPO },
        },
      ]);
    }
    if (args.includes("repos/o/r/commits/sha12/status"))
      return JSON.stringify({ state: "success" });
    if (args.includes("repos/o/r/commits/sha12/check-runs")) {
      return JSON.stringify({
        total_count: 201,
        check_runs: Array.from({ length: 100 }, () => ({
          status: "completed",
          conclusion: "success",
        })),
      });
    }
    return "";
  };
  blockGraphql();
  try {
    const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
    expect(snap.prs[0]!.checks).toBe("pending");
    expect(snap.statuses.get("feat/truncated")!.checks).toBe("pending");
  } finally {
    unblockGraphql();
  }
});

test("listOpenPrSnapshot: REST check-runs pagination reads later failure", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify([
        {
          number: 13,
          html_url: "u13",
          title: "feat",
          state: "open",
          user: { login: "alice" },
          head: { ref: "feat/page2", sha: "sha13", repo: OWN_REPO },
          base: { repo: OWN_REPO },
        },
      ]);
    }
    if (args.includes("repos/o/r/commits/sha13/status"))
      return JSON.stringify({ state: "success" });
    if (args.includes("repos/o/r/commits/sha13/check-runs")) {
      if (args.includes("page=2")) {
        return JSON.stringify({
          total_count: 101,
          check_runs: [{ status: "completed", conclusion: "failure" }],
        });
      }
      return JSON.stringify({
        total_count: 101,
        check_runs: Array.from({ length: 100 }, () => ({
          status: "completed",
          conclusion: "success",
        })),
      });
    }
    return "";
  };
  blockGraphql();
  try {
    const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
    expect(snap.prs[0]!.checks).toBe("failure");
    expect(calls.some((c) => c.includes("page=2"))).toBe(true);
  } finally {
    unblockGraphql();
  }
});

test("listOpenPrSnapshot: REST fallback same-head collision keeps expected owner", async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args.includes("repos/o/r/pulls")) {
      return JSON.stringify([
        {
          number: 20,
          html_url: "u20",
          title: "fork",
          state: "open",
          user: { login: "forker" },
          head: {
            ref: "feat/shared",
            sha: "sha20",
            repo: { full_name: "forker/r", owner: { login: "forker" } },
          },
          base: { repo: OWN_REPO },
        },
        {
          number: 10,
          html_url: "u10",
          title: "owned",
          state: "open",
          user: { login: "alice" },
          head: { ref: "feat/shared", sha: "sha10", repo: OWN_REPO },
          base: { repo: OWN_REPO },
        },
      ]);
    }
    if (args.includes("/status")) return JSON.stringify({ state: "success" });
    if (args.includes("/check-runs")) return JSON.stringify({ total_count: 0, check_runs: [] });
    return "";
  };
  blockGraphql();
  try {
    const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
    expect(snap.statuses.get("feat/shared")!.number).toBe(10);
  } finally {
    unblockGraphql();
  }
});

test("listPullRequests delegates to listOpenPrSnapshot: same output via wrapper", async () => {
  const { run } = fakeRunner({ "pr list": JSON.stringify(SNAPSHOT_NODES) });
  const forge = new GithubForge("o/r", {}, run);
  const prs = await forge.listPullRequests();
  expect(prs).toEqual(EXPECTED_PRS);
});

test("listOpenPrStatuses delegates to listOpenPrSnapshot: same output via wrapper", async () => {
  const { run } = fakeRunner({ "pr list": JSON.stringify(SNAPSHOT_NODES) });
  const forge = new GithubForge("o/r", {}, run);
  const statuses = await forge.listOpenPrStatuses!();
  expect(statuses).toEqual(EXPECTED_STATUSES);
});

/** SNAPSHOT_NODES with PR #1 opened from a fork — the only case where workflow
 *  runs can await maintainer approval, so the only case the run-list leg runs. */
const CROSS_REPO_NODES = [
  { ...SNAPSHOT_NODES[0]!, headRepositoryOwner: { login: "forker" } },
  SNAPSHOT_NODES[1]!,
];

test("listOpenPrSnapshot: same-repo-only PRs skip the action_required run list", async () => {
  const { run, calls } = fakeRunner({
    "pr list": JSON.stringify(SNAPSHOT_NODES),
    "run list": JSON.stringify([{ headSha: "aaa111" }]),
  });
  const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(calls.some((c) => c[0] === "run" && c[1] === "list")).toBe(false);
  expect(snap.prs.every((p) => !p.awaitingWorkflowApproval)).toBe(true);
});

test("listOpenPrSnapshot: head-owner match against the repo owner is case-insensitive", async () => {
  const nodes = SNAPSHOT_NODES.map((n) => ({ ...n, headRepositoryOwner: { login: "O" } }));
  const { run, calls } = fakeRunner({ "pr list": JSON.stringify(nodes) });
  await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(calls.some((c) => c[0] === "run" && c[1] === "list")).toBe(false);
});

test("listOpenPrSnapshot: a PR with no head owner (deleted fork) still runs the run list", async () => {
  const ownerless: Record<string, unknown> = { ...SNAPSHOT_NODES[0]! };
  delete ownerless.headRepositoryOwner;
  const { run, calls } = fakeRunner({
    "pr list": JSON.stringify([ownerless, SNAPSHOT_NODES[1]]),
    "run list": JSON.stringify([{ headSha: "aaa111" }]),
  });
  const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(calls.some((c) => c[0] === "run" && c[1] === "list")).toBe(true);
  expect(snap.prs[0]!.awaitingWorkflowApproval).toBe(true);
});

test("listOpenPrSnapshot: a same-repo Actions-bot PR still runs the run list", async () => {
  // GITHUB_TOKEN-opened PRs (release bots) await maintainer approval like fork PRs.
  const bot = { ...SNAPSHOT_NODES[0]!, author: { login: "app/github-actions" } };
  const { run, calls } = fakeRunner({
    "pr list": JSON.stringify([bot, SNAPSHOT_NODES[1]]),
    "run list": JSON.stringify([{ headSha: "aaa111" }]),
  });
  const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(calls.some((c) => c[0] === "run" && c[1] === "list")).toBe(true);
  expect(snap.prs[0]!.awaitingWorkflowApproval).toBe(true);
});

test("listOpenPrSnapshot: a same-repo PR from another bot skips the run list", async () => {
  const bot = { ...SNAPSHOT_NODES[0]!, author: { login: "app/dependabot" } };
  const { run, calls } = fakeRunner({ "pr list": JSON.stringify([bot, SNAPSHOT_NODES[1]]) });
  await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(calls.some((c) => c[0] === "run" && c[1] === "list")).toBe(false);
});

test("listOpenPrSnapshot: flags PRs whose head is awaiting workflow approval", async () => {
  const { run, calls } = fakeRunner({
    "pr list": JSON.stringify(CROSS_REPO_NODES),
    // Awaiting-approval run whose headSha matches PR #1's headRefOid (aaa111).
    "run list": JSON.stringify([{ headSha: "aaa111" }]),
  });
  const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  // The action_required run-list call is actually issued (real wiring, not stubbed).
  const runListCall = calls.find((c) => c[0] === "run" && c[1] === "list");
  expect(runListCall).toBeDefined();
  expect(runListCall).toContain("action_required");
  // The head-SHA match flags PR #1; the non-matching PR #2 stays unflagged.
  const [alpha, beta] = snap.prs;
  expect(alpha!.awaitingWorkflowApproval).toBe(true);
  expect(beta!.awaitingWorkflowApproval).toBeFalsy();
});

test("listOpenPrSnapshot: run-list failure degrades to no-flag without emptying prs/statuses", async () => {
  // The awaiting-approval leg throws; the snapshot must still return full prs +
  // statuses (a rejection here would empty the PRs tab AND break the poller batch).
  const run = async (args: string[]): Promise<string> => {
    if (args[0] === "run" && args[1] === "list") throw new Error("boom");
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify(CROSS_REPO_NODES);
    return "";
  };
  const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(snap.prs.length).toBe(2);
  expect(snap.statuses.size).toBe(2);
  expect(snap.prs.every((p) => !p.awaitingWorkflowApproval)).toBe(true);
});

test("listOpenPrSnapshot: unparseable run-list output degrades to no-flag", async () => {
  const { run } = fakeRunner({
    "pr list": JSON.stringify(CROSS_REPO_NODES),
    "run list": "not json",
  });
  const snap = await new GithubForge("o/r", {}, run).listOpenPrSnapshot!();
  expect(snap.prs.length).toBe(2);
  expect(snap.prs.every((p) => !p.awaitingWorkflowApproval)).toBe(true);
});

test("GithubForge.listOpenPrClosingIssues: GraphQL rate limit returns conservative empty fallback", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "api" && args[1] === "graphql") {
      throw { stderr: "API rate limit exceeded for graphql resource" };
    }
    return "";
  };
  const closed = await new GithubForge("o/r", {}, run).listOpenPrClosingIssues!();
  expect(closed).toEqual([]);
  expect(calls.some((c) => c.includes("repos/o/r/pulls"))).toBe(false);
});

// ── latestFailedRunForPr (retry-ci resolution, #1629) ────────────────────────
test("latestFailedRunForPr: resolves the PR head, prefers the run matching its headSha", async () => {
  const { run, calls } = fakeRunner({
    "pr view": JSON.stringify({ headRefName: "feat/x", headRefOid: "sha-head" }),
    "run list": JSON.stringify([
      { databaseId: 10, headSha: "sha-old", createdAt: "2024-01-03T00:00:00Z" },
      { databaseId: 11, headSha: "sha-head", createdAt: "2024-01-02T00:00:00Z" },
    ]),
  });
  const runId = await new GithubForge("o/r", {}, run).latestFailedRunForPr!(42);
  expect(runId).toBe(11); // matches PR headSha even though run 10 is newer
  // lists failed runs on the resolved head branch
  const listCall = calls.find((c) => c[0] === "run" && c[1] === "list")!;
  expect(listCall).toContain("--branch");
  expect(listCall).toContain("feat/x");
  expect(listCall).toContain("--status");
  expect(listCall).toContain("failure");
});

test("latestFailedRunForPr: no headSha match → newest failed run on the branch", async () => {
  const { run } = fakeRunner({
    "pr view": JSON.stringify({ headRefName: "feat/x", headRefOid: "sha-head" }),
    "run list": JSON.stringify([
      { databaseId: 10, headSha: "sha-a", createdAt: "2024-01-03T00:00:00Z" },
      { databaseId: 11, headSha: "sha-b", createdAt: "2024-01-02T00:00:00Z" },
    ]),
  });
  expect(await new GithubForge("o/r", {}, run).latestFailedRunForPr!(42)).toBe(10);
});

test("latestFailedRunForPr: no failed runs → null", async () => {
  const { run } = fakeRunner({
    "pr view": JSON.stringify({ headRefName: "feat/x", headRefOid: "sha-head" }),
    "run list": "[]",
  });
  expect(await new GithubForge("o/r", {}, run).latestFailedRunForPr!(42)).toBeNull();
});

test("latestFailedRunForPr: unresolvable PR (no head ref) → null", async () => {
  const { run } = fakeRunner({ "pr view": "{}" });
  expect(await new GithubForge("o/r", {}, run).latestFailedRunForPr!(42)).toBeNull();
});

test("GithubForge.listPullRequests: maps mergeStateStatus so the PRs-tab conflict chip can read DIRTY", async () => {
  // A conflicting DRAFT: GitHub reports mergeStateStatus DIRTY (DRAFT masks BEHIND, not DIRTY)
  // while `mergeable` may still be UNKNOWN. The chip keys off `dirty` for exactly this case, so
  // the field has to survive the PullRequest mapper — not just the PrStatus one.
  const prsJson = JSON.stringify([
    {
      number: 11,
      title: "wip: thing",
      url: "https://github.com/o/r/pull/11",
      author: { login: "alice" },
      createdAt: "2024-02-02T00:00:00Z",
      isDraft: true,
      mergeable: "UNKNOWN",
      mergeStateStatus: "DIRTY",
      statusCheckRollup: [],
      reviews: [],
    },
  ]);
  const { run } = fakeRunner({ "pr list": prsJson });
  const forge = new GithubForge("o/r", {}, run);
  const prs = await forge.listPullRequests();
  expect(prs[0]!.mergeStateStatus).toBe("dirty");
  expect(prs[0]!.mergeable).toBeNull();
});

// ── currentUser: two transports, and a failure that stays retryable (#2140) ──────
// REST (`gh api user`) and GraphQL (`{viewer{login}}`) sit on independent GitHub
// budgets, so the login resolves over whichever one answers. TTL expiry itself is the
// user-cache's contract (test/forge/user-cache.test.ts); these cover the wiring.

const VIEWER_JSON = JSON.stringify({ data: { viewer: { login: "octocat" } } });

/** A runner keyed by `gh` subcommand path, recording every call. */
function userRunner(responses: Record<string, string | Error>) {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    const key = `${args[0]} ${args[1] ?? ""}`.trim();
    const res = responses[key];
    if (res instanceof Error) throw res;
    return res ?? "";
  };
  return { run, calls };
}

test("GithubForge.currentUser: REST answers → login, cached for the forge's lifetime", async () => {
  const { run, calls } = userRunner({ "api user": "octocat\n" });
  const forge = new GithubForge("o/r", {}, run);

  expect(await forge.currentUser()).toBe("octocat");
  expect(await forge.currentUser()).toBe("octocat");
  expect(calls.length).toBe(1);
});

test("GithubForge.currentUser: a failing REST call falls back to GraphQL (#2140)", async () => {
  const { run, calls } = userRunner({
    "api user": new Error("gh: HTTP 403 API rate limit exceeded for user ID"),
    "api graphql": VIEWER_JSON,
  });
  const forge = new GithubForge("o/r", {}, run);

  expect(await forge.currentUser()).toBe("octocat");
  expect(calls.map((c) => `${c[0]} ${c[1]}`)).toEqual(["api user", "api graphql"]);
});

test("GithubForge.currentUser: a REST answer carrying no login also falls back", async () => {
  const { run } = userRunner({ "api user": "\n", "api graphql": VIEWER_JSON });
  expect(await new GithubForge("o/r", {}, run).currentUser()).toBe("octocat");
});

test("GithubForge.currentUser: both transports failing → null, not re-probed within the TTL", async () => {
  const { run, calls } = userRunner({
    "api user": new Error("boom"),
    "api graphql": new Error("boom"),
  });
  const forge = new GithubForge("o/r", {}, run);

  expect(await forge.currentUser()).toBeNull();
  expect(await forge.currentUser()).toBeNull();
  // One pass over both transports — the second call read the negative cache.
  expect(calls.length).toBe(2);
});

// ── ctx.forge.runs forge layer (#2539) ──

const API_RUN = {
  id: 501,
  name: "Eval",
  path: ".github/workflows/eval.yml",
  event: "schedule",
  status: "completed",
  conclusion: "failure",
  run_attempt: 2,
  head_sha: "abc",
  created_at: "2026-09-28T12:43:20Z",
  html_url: "https://github.com/o/r/actions/runs/501",
};

function runsRunner(over: Record<string, string | Error> = {}) {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === "repo" && args[1] === "view") {
      return JSON.stringify({ defaultBranchRef: { name: "main" } });
    }
    const hit = over[args[0] === "api" ? args[1]! : args.slice(0, 2).join(" ")];
    if (hit instanceof Error) throw hit;
    return hit ?? "";
  };
  return { run, calls };
}

test("GithubForge.listDefaultBranchRuns: all statuses on the default branch, raw fields, > sinceId", async () => {
  const { run, calls } = runsRunner({
    "repos/o/r/actions/runs?branch=main&per_page=100": JSON.stringify({
      workflow_runs: [
        { ...API_RUN, id: 503, status: "in_progress", conclusion: null },
        API_RUN,
        { ...API_RUN, id: 400 },
      ],
    }),
  });
  const runs = await new GithubForge("o/r", {}, run).listDefaultBranchRuns({ sinceId: 400 });
  expect(runs).toEqual([
    {
      id: 503,
      workflowName: "Eval",
      workflowFile: ".github/workflows/eval.yml",
      event: "schedule",
      status: "in_progress",
      conclusion: null,
      attempt: 2,
      headSha: "abc",
      createdAt: Date.parse("2026-09-28T12:43:20Z"),
      url: "https://github.com/o/r/actions/runs/501",
    },
    {
      id: 501,
      workflowName: "Eval",
      workflowFile: ".github/workflows/eval.yml",
      event: "schedule",
      status: "completed",
      conclusion: "failure",
      attempt: 2,
      headSha: "abc",
      createdAt: Date.parse("2026-09-28T12:43:20Z"),
      url: "https://github.com/o/r/actions/runs/501",
    },
  ]);
  // No status filter: in-flight runs must stay visible to the cursor barrier.
  expect(calls.some((c) => c.join(" ").includes("status="))).toBe(false);
});

test("GithubForge.listDefaultBranchRuns: default-branch lookup failure → []", async () => {
  const run = async (args: string[]): Promise<string> => {
    if (args[0] === "repo") throw new Error("offline");
    return "";
  };
  expect(await new GithubForge("o/r", {}, run).listDefaultBranchRuns({})).toEqual([]);
});

test("GithubForge.getRunDetail: run + raw jobs; 404 → null", async () => {
  const { run } = runsRunner({
    "repos/o/r/actions/runs/501": JSON.stringify(API_RUN),
    "repos/o/r/actions/runs/501/jobs?per_page=100": JSON.stringify({
      jobs: [
        { id: 1, name: "eval", conclusion: "failure" },
        { id: 2, name: "eval-jev", conclusion: "success" },
      ],
    }),
    "repos/o/r/actions/runs/9": Object.assign(new Error("gh failed"), {
      stderr: "gh: Not Found (HTTP 404)",
    }),
  });
  const forge = new GithubForge("o/r", {}, run);
  const detail = await forge.getRunDetail(501);
  expect(detail?.attempt).toBe(2);
  expect(detail?.jobs).toEqual([
    { id: 1, name: "eval", conclusion: "failure" },
    { id: 2, name: "eval-jev", conclusion: "success" },
  ]);
  expect(await forge.getRunDetail(9)).toBeNull();
});

test("GithubForge.getRunDetail: non-404 errors propagate", async () => {
  const { run } = runsRunner({ "repos/o/r/actions/runs/7": new Error("HTTP 502") });
  await expect(new GithubForge("o/r", {}, run).getRunDetail(7)).rejects.toThrow("HTTP 502");
});

test("GithubForge.failedRunStepLogs: groups --log-failed lines by job + step", async () => {
  const { run, calls } = runsRunner({
    "run view": [
      "eval\tRun eval\t2026-09-28T12:44:00.1Z line 1",
      "eval\tRun eval\t2026-09-28T12:44:00.2Z line 2\r",
      "eval\tUpload\t2026-09-28T12:44:01.0Z up",
      "garbage-without-tabs",
      "lint\tRun lint\tx",
      "",
    ].join("\n"),
  });
  const logs = await new GithubForge("o/r", {}, run).failedRunStepLogs(501);
  expect(logs).toEqual([
    {
      job: "eval",
      step: "Run eval",
      lines: ["2026-09-28T12:44:00.1Z line 1", "2026-09-28T12:44:00.2Z line 2"],
    },
    { job: "eval", step: "Upload", lines: ["2026-09-28T12:44:01.0Z up"] },
    { job: "lint", step: "Run lint", lines: ["x"] },
  ]);
  expect(calls.at(-1)).toEqual(["run", "view", "501", "--repo", "o/r", "--log-failed"]);
});

test("GithubForge.listRunArtifacts: maps one repo-scoped page", async () => {
  const { run, calls } = runsRunner({
    "repos/o/r/actions/runs/501/artifacts?per_page=100": JSON.stringify({
      artifacts: [
        { id: 9, name: "playwright-report", size_in_bytes: 1234, expired: false },
        { id: 10, name: "old", size_in_bytes: 5, expired: true },
      ],
    }),
  });
  expect(await new GithubForge("o/r", {}, run).listRunArtifacts(501)).toEqual([
    { id: 9, name: "playwright-report", sizeBytes: 1234, expired: false },
    { id: 10, name: "old", sizeBytes: 5, expired: true },
  ]);
  expect(calls.at(-1)).toEqual(["api", "repos/o/r/actions/runs/501/artifacts?per_page=100"]);
});

test("GithubForge.runLogText: failed-step logs by default, one job's log with jobId", async () => {
  const { run, calls } = runsRunner({ "run view": "log text" });
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.runLogText(501, {})).toBe("log text");
  expect(calls.at(-1)).toEqual(["run", "view", "501", "--repo", "o/r", "--log-failed"]);
  expect(await forge.runLogText(501, { jobId: 77 })).toBe("log text");
  // Porcelain, so gh strips terminal escapes (raw `gh api …/logs` refuses them).
  expect(calls.at(-1)).toEqual(["run", "view", "--job", "77", "--repo", "o/r", "--log"]);
});

/** Runner keyed on the full argv; a value of `null` rejects like gh on a 404. */
function exactRunner(responses: Record<string, string | null>) {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    const v = responses[args.join(" ")];
    if (v === null) throw Object.assign(new Error("gh failed"), { stderr: "HTTP 404: Not Found" });
    return v ?? "";
  };
  return { run, calls };
}

test("GithubForge.repoForgeSettings: flags, rules ∪ classic checks, label, permissions", async () => {
  const { run } = exactRunner({
    "api repos/o/r": JSON.stringify({
      default_branch: "trunk",
      allow_merge_commit: false,
      allow_squash_merge: true,
      allow_rebase_merge: true,
      allow_auto_merge: false,
      delete_branch_on_merge: true,
      permissions: { admin: false, push: true },
    }),
    "api repos/o/r/rules/branches/trunk?per_page=100": JSON.stringify([
      { type: "pull_request", ruleset_id: 7, parameters: { dismiss_stale_reviews_on_push: false } },
      {
        type: "required_status_checks",
        ruleset_id: 7,
        parameters: {
          required_status_checks: [{ context: "lint", integration_id: 15368 }, { context: "test" }],
        },
      },
    ]),
    "api repos/o/r/rulesets/7": JSON.stringify({
      bypass_actors: [
        { actor_id: 5, actor_type: "RepositoryRole", bypass_mode: "always" },
        { actor_id: null, actor_type: "OrganizationAdmin" },
      ],
    }),
    "api repos/o/r/branches/trunk/protection": JSON.stringify({
      enforce_admins: { enabled: false },
      required_status_checks: {
        contexts: ["build", "lint"],
        checks: [
          { context: "build", app_id: -1 },
          { context: "lint", app_id: 15368 },
        ],
      },
      required_pull_request_reviews: {
        dismiss_stale_reviews: true,
        bypass_pull_request_allowances: { users: [{ login: "alice" }], teams: [], apps: [] },
      },
    }),
    "api repos/o/r/labels/shepherd%3Aauto": null,
    "api repos/o/r/environments?per_page=100": JSON.stringify({
      total_count: 3,
      environments: [
        { name: "dev", deployment_branch_policy: null },
        {
          name: "prod",
          deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
        },
        {
          name: "safe",
          deployment_branch_policy: { protected_branches: true, custom_branch_policies: false },
        },
      ],
    }),
    "api repos/o/r/environments/prod/deployment-branch-policies?per_page=100": JSON.stringify({
      branch_policies: [
        { name: "trunk", type: "branch" },
        { name: "v*", type: "tag" },
      ],
    }),
  });
  expect(await new GithubForge("o/r", {}, run).repoForgeSettings!("shepherd:auto")).toEqual({
    defaultBranch: "trunk",
    mergeMethods: { merge: false, squash: true, rebase: true },
    autoMergeAllowed: false,
    deleteBranchOnMerge: true,
    requiredChecks: ["build", "lint", "test"],
    requiredCheckSources: [
      { context: "lint", appId: 15368 },
      { context: "test", appId: null },
      { context: "build", appId: null },
      { context: "lint", appId: 15368 },
    ],
    bypassActors: ["RepositoryRole#5", "OrganizationAdmin", "enforce_admins", "User:alice"],
    dismissStaleReviews: true,
    environments: [
      { name: "dev", branchPolicy: "all" },
      {
        name: "prod",
        branchPolicy: [
          { name: "trunk", type: "branch" },
          { name: "v*", type: "tag" },
        ],
      },
      { name: "safe", branchPolicy: "protected" },
    ],
    labelExists: false,
    canAdminister: false,
    canPush: true,
    planLimited: false,
  });
});

test("GithubForge.repoForgeSettings: withheld bypass list or failed env read → null", async () => {
  const run = async (args: string[]) => {
    const key = args.join(" ");
    if (key === "api repos/o/r") return JSON.stringify({ default_branch: "main" });
    if (key.startsWith("api repos/o/r/rules/"))
      return JSON.stringify([{ type: "deletion", ruleset_id: 9 }]);
    if (key === "api repos/o/r/rulesets/9")
      return JSON.stringify({ current_user_can_bypass: "never" });
    if (key.includes("/protection"))
      throw Object.assign(new Error("gh failed"), { stderr: "HTTP 404: Branch not protected" });
    if (key.includes("/environments"))
      throw Object.assign(new Error("gh failed"), { stderr: "HTTP 403: Forbidden" });
    return "{}";
  };
  expect(await new GithubForge("o/r", {}, run).repoForgeSettings!("x")).toMatchObject({
    requiredChecks: [],
    requiredCheckSources: [],
    bypassActors: null,
    dismissStaleReviews: false,
    environments: null,
  });
});

const PLAN_403 =
  "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)";

/** Runner whose rules/protection reads fail like a private repo on GitHub Free. */
function planLimitedRunner(responses: Record<string, string>) {
  return async (args: string[]) => {
    const key = args.join(" ");
    if (key.includes("/rules/") || key.includes("/protection"))
      throw Object.assign(new Error("gh failed"), { stderr: PLAN_403 });
    return responses[key] ?? "";
  };
}

test("GithubForge.repoForgeSettings: plan 403 on rules → planLimited, checks unknown", async () => {
  const run = planLimitedRunner({
    "api repos/o/r": JSON.stringify({ default_branch: "main", allow_auto_merge: false }),
    "api repos/o/r/labels/x": "{}",
  });
  expect(await new GithubForge("o/r", {}, run).repoForgeSettings!("x")).toMatchObject({
    autoMergeAllowed: false,
    requiredChecks: null,
    requiredCheckSources: null,
    bypassActors: null,
    dismissStaleReviews: null,
    planLimited: true,
  });
});

test("GithubForge.repoMergeSettings: plan 403 on rules → no PR rule, planLimited", async () => {
  const run = planLimitedRunner({
    "api repos/o/r": JSON.stringify({
      default_branch: "main",
      allow_auto_merge: false,
      permissions: { admin: true },
    }),
  });
  expect(await new GithubForge("o/r", {}, run).repoMergeSettings!()).toEqual({
    requiresPr: false,
    autoMergeAllowed: false,
    canAdminister: true,
    planLimited: true,
  });
});

test("GithubForge.repoMergeSettings: other rules errors still throw", async () => {
  const run = async (args: string[]) => {
    if (args.join(" ").includes("/rules/"))
      throw Object.assign(new Error("gh failed"), { stderr: "HTTP 500" });
    return JSON.stringify({ default_branch: "main" });
  };
  await expect(new GithubForge("o/r", {}, run).repoMergeSettings!()).rejects.toThrow();
});

test("GithubForge.repoForgeSettings: withheld flags → null, unprotected branch → []", async () => {
  const { run } = exactRunner({
    "api repos/o/r": JSON.stringify({ default_branch: "main" }),
    "api repos/o/r/rules/branches/main?per_page=100": "[]",
    "api repos/o/r/branches/main/protection": null,
    "api repos/o/r/labels/x": "{}",
  });
  expect(await new GithubForge("o/r", {}, run).repoForgeSettings!("x")).toMatchObject({
    mergeMethods: null,
    autoMergeAllowed: null,
    deleteBranchOnMerge: null,
    requiredChecks: [],
    bypassActors: [],
    dismissStaleReviews: false,
    labelExists: true,
  });
});

test("GithubForge.patchRepoSettings: PATCHes merge flags and branch cleanup", async () => {
  const { run, calls } = exactRunner({});
  await new GithubForge("o/r", {}, run).patchRepoSettings!({
    mergeMethods: { merge: false, squash: true, rebase: false },
    deleteBranchOnMerge: true,
  });
  expect(calls[0]).toEqual([
    "api",
    "--method",
    "PATCH",
    "repos/o/r",
    "-F",
    "allow_merge_commit=false",
    "-F",
    "allow_squash_merge=true",
    "-F",
    "allow_rebase_merge=false",
    "-F",
    "delete_branch_on_merge=true",
  ]);
});

test("GithubForge.createRequiredChecksRuleset: POSTs the ruleset JSON via --input", async () => {
  let body: unknown;
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    body = JSON.parse(await Bun.file(args[args.length - 1]!).text());
    return "{}";
  };
  await new GithubForge("o/r", {}, run).createRequiredChecksRuleset!(["lint", "test"]);
  expect(calls[0]!.slice(0, 5)).toEqual([
    "api",
    "--method",
    "POST",
    "repos/o/r/rulesets",
    "--input",
  ]);
  expect(body).toMatchObject({
    target: "branch",
    enforcement: "active",
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"] } },
    // Nobody bypasses, and only GitHub Actions can report the checks (#4595).
    bypass_actors: [],
    rules: [
      {
        type: "required_status_checks",
        parameters: {
          required_status_checks: [
            { context: "lint", integration_id: 15368 },
            { context: "test", integration_id: 15368 },
          ],
        },
      },
    ],
  });
  // The temp file is removed afterwards.
  expect(await Bun.file(calls[0]![5]!).exists()).toBe(false);
});

test("GithubForge.createRepoLabel: gh label create", async () => {
  const { run, calls } = exactRunner({});
  await new GithubForge("o/r", {}, run).createRepoLabel!("shepherd:auto");
  expect(calls[0]!.slice(0, 5)).toEqual(["label", "create", "shepherd:auto", "--repo", "o/r"]);
});

/** One closedByPullRequestsReferences page for hasOpenPrForIssue. */
function linkedPrPage(states: unknown[], endCursor: string | null = null): string {
  return JSON.stringify({
    data: {
      repository: {
        issue: {
          closedByPullRequestsReferences: {
            pageInfo: { hasNextPage: endCursor !== null, endCursor },
            nodes: states.map((state) => ({ state })),
          },
        },
      },
    },
  });
}

/** A runner answering successive graphql calls from `pages`, recording argv. */
function pagedRunner(pages: string[]) {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    return pages[calls.length - 1] ?? "";
  };
  return { run, calls };
}

test("hasOpenPrForIssue counts only OPEN linked PRs, never merged or closed ones", async () => {
  for (const [states, expected] of [
    [[], false],
    [["MERGED"], false],
    [["MERGED", "CLOSED"], false],
    [["MERGED", "OPEN"], true],
  ] as const) {
    const { run, calls } = pagedRunner([linkedPrPage([...states])]);
    expect(await new GithubForge("o/r", {}, run).hasOpenPrForIssue(42)).toBe(expected);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.join(" ")).toContain("num=42");
    expect(calls[0]!.join(" ")).toContain("includeClosedPrs:false");
  }
});

test("hasOpenPrForIssue pages through linked PRs and stops at the first OPEN one", async () => {
  const paged = pagedRunner([linkedPrPage(["MERGED"], "c1"), linkedPrPage(["CLOSED", "OPEN"])]);
  expect(await new GithubForge("o/r", {}, paged.run).hasOpenPrForIssue(42)).toBe(true);
  expect(paged.calls).toHaveLength(2);
  expect(paged.calls[0]!.join(" ")).not.toContain("cursor=");
  expect(paged.calls[1]!.join(" ")).toContain("cursor=c1");

  const early = pagedRunner([linkedPrPage(["OPEN"], "c1"), linkedPrPage(["MERGED"])]);
  expect(await new GithubForge("o/r", {}, early.run).hasOpenPrForIssue(42)).toBe(true);
  expect(early.calls).toHaveLength(1);

  const none = pagedRunner([linkedPrPage(["MERGED"], "c1"), linkedPrPage(["MERGED"])]);
  expect(await new GithubForge("o/r", {}, none.run).hasOpenPrForIssue(42)).toBe(false);
  expect(none.calls).toHaveLength(2);
});

test("hasOpenPrForIssue never turns absent, malformed, partial-error or failed responses into no PR", async () => {
  const connection = (c: unknown) =>
    JSON.stringify({ data: { repository: { issue: { closedByPullRequestsReferences: c } } } });
  for (const response of [
    "",
    "{}",
    "null",
    '{"data":{"repository":{"issue":null}}}',
    JSON.stringify({ ...JSON.parse(linkedPrPage([])), errors: [{ message: "partial failure" }] }),
    connection({ pageInfo: { hasNextPage: false, endCursor: null } }),
    connection({ pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{}] }),
    connection({ pageInfo: { hasNextPage: false, endCursor: null }, nodes: [null] }),
    connection({ nodes: [{ state: "MERGED" }] }),
    connection({ pageInfo: { hasNextPage: true, endCursor: null }, nodes: [] }),
  ]) {
    const { run } = pagedRunner([response]);
    await expect(new GithubForge("o/r", {}, run).hasOpenPrForIssue(42)).rejects.toThrow();
  }
  // A connection that never ends must not be read as "no open PR".
  const endless = async () => linkedPrPage(["MERGED"], "again");
  await expect(new GithubForge("o/r", {}, endless).hasOpenPrForIssue(42)).rejects.toThrow();
  await expect(
    new GithubForge("o/r", {}, async () => {
      throw new Error("offline");
    }).hasOpenPrForIssue(42),
  ).rejects.toThrow("offline");
});

// --- security alerts (ctx.forge.security) ---

/** A `gh api -i` page: status line, headers, blank line, JSON body. */
function alertPage(body: unknown[], next?: string): string {
  const link = next ? `Link: <https://api.github.com/${next}>; rel="next"\r\n` : "";
  return `HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n${link}\r\n${JSON.stringify(body)}`;
}

function ghError(stderr: string): Error {
  return Object.assign(new Error("gh failed"), { stderr });
}

const RAW_CS_ALERT = {
  number: 120,
  html_url: "https://github.com/o/r/security/code-scanning/120",
  created_at: "2026-10-01T00:00:00Z",
  rule: {
    id: "js/incomplete-url",
    description: "Incomplete URL",
    security_severity_level: "high",
    tags: ["security", "external/cwe/cwe-020"],
  },
  tool: { name: "CodeQL" },
  most_recent_instance: {
    message: { text: "may be followed" },
    classifications: ["test"],
    location: { path: "test/a.ts", start_line: 5 },
  },
};

test("GithubForge.listCodeScanningAlerts: maps fields, default branch, open only", async () => {
  const calls: string[][] = [];
  const forge = new GithubForge("o/r", {}, async (args) => {
    calls.push(args);
    return alertPage([RAW_CS_ALERT]);
  });
  expect(await forge.listCodeScanningAlerts()).toEqual({
    status: "ok",
    truncated: false,
    alerts: [
      {
        number: 120,
        url: "https://github.com/o/r/security/code-scanning/120",
        ruleId: "js/incomplete-url",
        ruleDescription: "Incomplete URL",
        securitySeverity: "high",
        tool: "CodeQL",
        cwes: ["CWE-020"],
        path: "test/a.ts",
        line: 5,
        message: "may be followed",
        classifications: ["test"],
        createdAt: Date.parse("2026-10-01T00:00:00Z"),
      },
    ],
  });
  expect(calls).toEqual([["api", "-i", "repos/o/r/code-scanning/alerts?state=open&per_page=100"]]);
});

test("GithubForge.listDependabotAlerts: follows the cursor Link and maps fields", async () => {
  const pages: Record<string, string> = {
    "repos/o/r/dependabot/alerts?state=open&per_page=100": alertPage(
      [
        {
          number: 11,
          html_url: "https://github.com/o/r/security/dependabot/11",
          created_at: "2026-10-01T00:00:00Z",
          dependency: {
            package: { ecosystem: "rust", name: "rustls" },
            manifest_path: "cli/Cargo.lock",
            scope: "runtime",
          },
          security_advisory: {
            ghsa_id: "GHSA-1",
            cve_id: null,
            severity: "low",
            summary: "bad",
            cwes: [{ cwe_id: "CWE-1" }],
          },
          security_vulnerability: { first_patched_version: { identifier: "0.23.46" } },
        },
      ],
      "repositories/9/dependabot/alerts?state=open&after=abc",
    ),
    "repositories/9/dependabot/alerts?state=open&after=abc": alertPage([
      { number: 12, security_vulnerability: { first_patched_version: null } },
    ]),
  };
  const forge = new GithubForge("o/r", {}, async (args) => pages[args[2]!]!);
  const res = await forge.listDependabotAlerts();
  if (res.status !== "ok") throw new Error("expected ok");
  expect(res.truncated).toBe(false);
  expect(res.alerts.map((a) => a.number)).toEqual([11, 12]);
  expect(res.alerts[0]).toMatchObject({
    ecosystem: "rust",
    package: "rustls",
    manifest: "cli/Cargo.lock",
    scope: "runtime",
    severity: "low",
    ghsaId: "GHSA-1",
    cwes: ["CWE-1"],
    patchedVersion: "0.23.46",
  });
  expect(res.alerts[1]?.patchedVersion).toBeNull();
});

test("GithubForge alert listing: Link pagination stops at 10 pages with truncated", async () => {
  let reads = 0;
  const forge = new GithubForge("o/r", {}, async () => {
    reads++;
    return alertPage([{ ...RAW_CS_ALERT, number: reads }], `repos/o/r/next?page=${reads + 1}`);
  });
  const res = await forge.listCodeScanningAlerts();
  expect(reads).toBe(10);
  expect(res).toMatchObject({ status: "ok", truncated: true });
});

test("GithubForge alert listing: recognized refusals map to a reason", async () => {
  const cases: [string, string][] = [
    [
      "gh: Advanced Security must be enabled for this repository to use code scanning. (HTTP 403)",
      "disabled",
    ],
    ["gh: Dependabot alerts are disabled for this repository. (HTTP 403)", "disabled"],
    ["gh: Dependabot alerts are not available for archived repositories. (HTTP 403)", "disabled"],
    ["gh: no analysis found (HTTP 404)", "no-analysis"],
    ["gh: Not Found (HTTP 404)", "not-found"],
    ["gh: Resource not accessible by personal access token (HTTP 403)", "forbidden"],
  ];
  for (const [stderr, reason] of cases) {
    const forge = new GithubForge("o/r", {}, async () => {
      throw ghError(stderr);
    });
    expect(await forge.listDependabotAlerts()).toEqual({ status: "unavailable", reason } as never);
  }
});

test("GithubForge alert listing: rate limits, 5xx and unknown 403s reject", async () => {
  for (const stderr of [
    "gh: API rate limit exceeded for user ID 1. (HTTP 403)",
    "gh: You have exceeded a secondary rate limit. (HTTP 403)",
    "gh: Server Error (HTTP 500)",
    "gh: Something new (HTTP 403)",
  ]) {
    const forge = new GithubForge("o/r", {}, async () => {
      throw ghError(stderr);
    });
    await expect(forge.listCodeScanningAlerts()).rejects.toThrow();
  }
});

test("GithubForge alert listing: a later page failing rejects, never a partial list", async () => {
  let reads = 0;
  const forge = new GithubForge("o/r", {}, async () => {
    if (++reads === 2) throw ghError("gh: Server Error (HTTP 502)");
    return alertPage([RAW_CS_ALERT], "repos/o/r/next?page=2");
  });
  await expect(forge.listCodeScanningAlerts()).rejects.toThrow();
});

test("GithubForge.repoVisibility: known values, anything else or a failure is unknown", async () => {
  const of = async (run: (args: string[]) => Promise<string>) =>
    new GithubForge("o/r", {}, run).repoVisibility();
  expect(await of(async () => "public\n")).toBe("public");
  expect(await of(async () => "private\n")).toBe("private");
  expect(await of(async () => "internal\n")).toBe("internal");
  expect(await of(async () => "\n")).toBe("unknown");
  expect(
    await of(async () => {
      throw ghError("gh: Server Error (HTTP 500)");
    }),
  ).toBe("unknown");
});

test("GithubForge.headWorkflowRuns: lists every run of one head commit (#3831)", async () => {
  const sha = "9b5426ba98a8629263d48a9592a385a769bad657";
  const { run, calls } = fakeRunner({
    [`api repos/o/r/actions/runs?head_sha=${sha}&per_page=50`]: JSON.stringify({
      total_count: 1,
      workflow_runs: [
        {
          id: 42672130324,
          name: "CI",
          path: ".github/workflows/ci.yml",
          event: "pull_request",
          status: "completed",
          conclusion: "failure",
          run_attempt: 1,
          head_sha: sha,
          created_at: "2026-11-09T18:13:27Z",
          html_url: "https://github.com/o/r/actions/runs/42672130324",
        },
      ],
    }),
  });
  const runs = await new GithubForge("o/r", {}, run).headWorkflowRuns(sha);
  expect(calls).toEqual([["api", `repos/o/r/actions/runs?head_sha=${sha}&per_page=50`]]);
  expect(runs).toEqual([
    {
      id: 42672130324,
      workflowName: "CI",
      workflowFile: ".github/workflows/ci.yml",
      event: "pull_request",
      status: "completed",
      conclusion: "failure",
      attempt: 1,
      headSha: sha,
      createdAt: Date.parse("2026-11-09T18:13:27Z"),
      url: "https://github.com/o/r/actions/runs/42672130324",
    },
  ]);
});

// ── #4126: PR updatedAt, review feedback read, write-access check ──

test("updatedAt: mapped on the open-PR list, single-PR and gh pr view paths (#4126)", async () => {
  const node = {
    number: 5,
    url: "u5",
    title: "t",
    state: "OPEN",
    headRefName: "feat/x",
    headRepositoryOwner: { login: "o" },
    updatedAt: "2026-11-20T10:00:00Z",
  };
  const { run, calls } = fakeRunner({
    "pr list": JSON.stringify([node]),
    "pr view": JSON.stringify(node),
  });
  const forge = new GithubForge("o/r", {}, run);
  const snap = await forge.listOpenPrSnapshot();
  expect(snap.statuses.get("feat/x")?.updatedAt).toBe("2026-11-20T10:00:00Z");
  expect((await forge.prStatus("feat/x")).updatedAt).toBe("2026-11-20T10:00:00Z");
  expect((await forge.openPullRequest(5))?.status.updatedAt).toBe("2026-11-20T10:00:00Z");
  const jsonFields = calls
    .filter((c) => c[0] === "pr")
    .map((c) => (c[c.indexOf("--json") + 1] ?? "").split(","));
  expect(jsonFields.length).toBe(3);
  for (const fields of jsonFields) expect(fields).toContain("updatedAt");
});

const FEEDBACK_RESPONSE = {
  data: {
    repository: {
      pullRequest: {
        author: { login: "shepherd-agent" },
        reviews: {
          nodes: [
            {
              databaseId: 11,
              author: { login: "alice", __typename: "User" },
              state: "CHANGES_REQUESTED",
              body: "Please fix",
              submittedAt: "2026-11-20T10:00:00Z",
            },
            {
              databaseId: 12,
              author: { login: "coderabbitai", __typename: "Bot" },
              state: "COMMENTED",
              body: "",
              submittedAt: "2026-11-20T11:00:00Z",
            },
            {
              databaseId: 13,
              author: { login: "bob", __typename: "User" },
              state: "DISMISSED",
              body: "old",
              submittedAt: "2026-11-20T09:00:00Z",
            },
            {
              databaseId: 14,
              author: null,
              state: "PENDING",
              body: "draft",
              submittedAt: null,
            },
            { databaseId: null, state: "APPROVED", submittedAt: "2026-11-20T09:00:00Z" },
            null,
          ],
        },
        reviewThreads: {
          nodes: [
            {
              id: "PRRT_kwA1",
              isResolved: true,
              path: "src/a.ts",
              line: 42,
              comments: {
                nodes: [
                  {
                    databaseId: 21,
                    author: { login: "coderabbitai", __typename: "Bot" },
                    body: "Nit",
                    createdAt: "2026-11-20T11:00:00Z",
                    pullRequestReview: { databaseId: 12 },
                  },
                ],
              },
            },
            {
              isResolved: false,
              path: "src/b.ts",
              line: null,
              comments: {
                nodes: [
                  {
                    databaseId: 22,
                    author: null,
                    body: null,
                    createdAt: "2026-11-20T12:00:00Z",
                    pullRequestReview: null,
                  },
                  { databaseId: 23, body: "bad date", createdAt: "not-a-date" },
                ],
              },
            },
            { isResolved: false, comments: null },
          ],
        },
        comments: {
          nodes: [
            {
              databaseId: 31,
              author: { login: "carol", __typename: "User" },
              body: "LGTM?",
              createdAt: "2026-11-20T13:00:00Z",
            },
          ],
        },
      },
    },
  },
};

test("listPrFeedback: one GraphQL call, normalized items (#4126)", async () => {
  const { run, calls } = fakeRunner({ "api graphql": JSON.stringify(FEEDBACK_RESPONSE) });
  const forge = new GithubForge("o/r", {}, run);
  const fb = await forge.listPrFeedback(9);
  expect(calls.length).toBe(1);
  const call = calls[0]!;
  expect(call.slice(0, 2)).toEqual(["api", "graphql"]);
  expect(call).toContain("owner=o");
  expect(call).toContain("name=r");
  expect(call).toContain("number=9");
  expect(call.find((a) => a.startsWith("query="))).toContain("rateLimit");
  expect(fb.prAuthor).toBe("shepherd-agent");
  expect(fb.items).toEqual([
    {
      id: "review:11",
      kind: "review",
      author: "alice",
      isBot: false,
      body: "Please fix",
      createdAt: Date.parse("2026-11-20T10:00:00Z"),
      reviewState: "changes_requested",
    },
    {
      id: "review:12",
      kind: "review",
      author: "coderabbitai",
      isBot: true,
      body: "",
      createdAt: Date.parse("2026-11-20T11:00:00Z"),
      reviewState: "commented",
    },
    {
      id: "rc:21",
      kind: "rc",
      author: "coderabbitai",
      isBot: true,
      body: "Nit",
      createdAt: Date.parse("2026-11-20T11:00:00Z"),
      path: "src/a.ts",
      line: 42,
      parentReviewId: "review:12",
      resolved: true,
      threadId: "PRRT_kwA1",
    },
    {
      id: "rc:22",
      kind: "rc",
      author: "",
      isBot: false,
      body: "",
      createdAt: Date.parse("2026-11-20T12:00:00Z"),
      path: "src/b.ts",
      line: null,
      parentReviewId: undefined,
      resolved: false,
    },
    {
      id: "ic:31",
      kind: "ic",
      author: "carol",
      isBot: false,
      body: "LGTM?",
      createdAt: Date.parse("2026-11-20T13:00:00Z"),
    },
  ]);
});

test("listPrFeedback: a missing PR yields no items; GraphQL backoff throws without a call (#4126)", async () => {
  const { run, calls } = fakeRunner({ "api graphql": '{"data":{"repository":null}}' });
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.listPrFeedback(1)).toEqual({ prAuthor: "", items: [] });
  blockGraphql();
  try {
    await expect(forge.listPrFeedback(1)).rejects.toThrow("graphql rate limit backoff");
    expect(calls.length).toBe(1);
  } finally {
    unblockGraphql();
  }
});

test("replyAndResolveThread: one GraphQL call, both mutations, raw-string variables (#4139)", async () => {
  const { run, calls } = fakeRunner({ "api graphql": '{"data":{"reply":{},"resolve":{}}}' });
  const forge = new GithubForge("o/r", {}, run);
  await forge.replyAndResolveThread("PRRT_1", "true");
  expect(calls.length).toBe(1);
  const call = calls[0]!;
  expect(call.slice(0, 2)).toEqual(["api", "graphql"]);
  expect(call).toContain("thread=PRRT_1");
  expect(call[call.indexOf("body=true") - 1]).toBe("-f"); // never -F: no coercion
  expect(call[call.indexOf("thread=PRRT_1") - 1]).toBe("-f");
  const query = call.find((a) => a.startsWith("query="))!;
  expect(query).toContain(
    "addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread",
  );
  expect(query.indexOf("addPullRequestReviewThreadReply")).toBeLessThan(
    query.indexOf("resolveReviewThread(input:{threadId:$thread})"),
  );
});

test("replyAndResolveThread: GraphQL errors throw; backoff throws without a call (#4139)", async () => {
  const { run, calls } = fakeRunner({
    "api graphql": '{"data":{"reply":null},"errors":[{"message":"Resource not accessible"}]}',
  });
  const forge = new GithubForge("o/r", {}, run);
  await expect(forge.replyAndResolveThread("PRRT_1", "x")).rejects.toThrow(
    "Resource not accessible",
  );
  blockGraphql();
  try {
    await expect(forge.replyAndResolveThread("PRRT_1", "x")).rejects.toThrow(
      "graphql rate limit backoff",
    );
    expect(calls.length).toBe(1);
  } finally {
    unblockGraphql();
  }
});

function permissionRunner(answer: (login: string) => string | Error) {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    const path = args.find((a) => a.includes("/collaborators/")) ?? "";
    const login = decodeURIComponent(path.split("/")[4] ?? "");
    const out = answer(login);
    if (out instanceof Error) throw out;
    return out;
  };
  return { run, calls };
}

test("hasWriteAccess: admin/write true; read/none false; 404 false (#4126)", async () => {
  const perms: Record<string, string> = {
    ada: "admin",
    wes: "write",
    rita: "read",
    nora: "none",
  };
  const { run, calls } = permissionRunner((login) =>
    login in perms
      ? JSON.stringify({ permission: perms[login] })
      : Object.assign(new Error("gh failed"), { stderr: "gh: Not Found (HTTP 404)" }),
  );
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.hasWriteAccess("ada")).toBe(true);
  expect(await forge.hasWriteAccess("wes")).toBe(true);
  expect(await forge.hasWriteAccess("rita")).toBe(false);
  expect(await forge.hasWriteAccess("nora")).toBe(false);
  expect(await forge.hasWriteAccess("ghost")).toBe(false);
  expect(calls[0]).toEqual(["api", "--method", "GET", "repos/o/r/collaborators/ada/permission"]);
});

test("hasWriteAccess: a permission 403 caches like a 404; a rate-limit 403 doesn't (#4144)", async () => {
  const { run, calls } = permissionRunner((login) =>
    Object.assign(new Error("gh failed"), {
      stderr:
        login === "limited"
          ? "gh: API rate limit exceeded for installation (HTTP 403)"
          : "gh: Must have push access to view repository collaborators. (HTTP 403)",
    }),
  );
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.hasWriteAccess("bob")).toBe(false);
  expect(await forge.hasWriteAccess("bob")).toBe(false);
  expect(calls.length).toBe(1);
  expect(await forge.hasWriteAccess("limited")).toBe(false);
  expect(await forge.hasWriteAccess("limited")).toBe(false);
  expect(calls.length).toBe(3);
});

test("hasWriteAccess: answers and 404s cache per login for 1h; other errors don't (#4126)", async () => {
  let fail = true;
  const { run, calls } = permissionRunner((login) => {
    if (login === "ghost")
      return Object.assign(new Error("gh failed"), { stderr: "gh: Not Found (HTTP 404)" });
    if (login === "flaky" && fail) return new Error("network down");
    return JSON.stringify({ permission: "write" });
  });
  const forge = new GithubForge("o/r", {}, run);
  const t0 = Date.parse("2026-11-24T10:00:00Z");
  setSystemTime(new Date(t0));
  try {
    expect(await forge.hasWriteAccess("Alice")).toBe(true);
    expect(await forge.hasWriteAccess("alice")).toBe(true);
    expect(await forge.hasWriteAccess("ghost")).toBe(false);
    expect(await forge.hasWriteAccess("ghost")).toBe(false);
    expect(calls.length).toBe(2);

    expect(await forge.hasWriteAccess("flaky")).toBe(false);
    fail = false;
    expect(await forge.hasWriteAccess("flaky")).toBe(true);
    expect(calls.length).toBe(4);

    setSystemTime(new Date(t0 + 60 * 60_000));
    expect(await forge.hasWriteAccess("alice")).toBe(true);
    expect(calls.length).toBe(5);
  } finally {
    setSystemTime();
  }
});

test("research reports use GraphQL file metadata and include known PRs beyond the branch page", async () => {
  const branch = "shepherd/report";
  const report = {
    number: 31,
    url: "https://github.com/o/r/pull/31",
    state: "OPEN",
    isDraft: false,
    createdAt: ISSUE_CREATED_AT,
    headRefName: branch,
    headRefOid: "a".repeat(40),
    headRepository: { nameWithOwner: "fork/r" },
    changedFiles: 1,
    files: { totalCount: 1, nodes: [{ path: "docs/research/report.md", changeType: "ADDED" }] },
  };
  const entry = (number: number, patch: object) => ({
    ...report,
    number,
    url: `https://github.com/o/r/pull/${number}`,
    ...patch,
  });
  const nodes = [
    entry(42, { headRepository: { nameWithOwner: "foreign/r" } }),
    entry(41, { changedFiles: 2 }),
    entry(40, { files: { totalCount: 2, nodes: report.files.nodes } }),
    entry(39, { files: { totalCount: 1, nodes: [] } }),
    entry(38, { files: { totalCount: 1, nodes: [{ path: "docs/research/report.md" }] } }),
    ...["DELETED", "RENAMED"].map((changeType, i) =>
      entry(37 - i, {
        files: { totalCount: 1, nodes: [{ path: "docs/research/report.md", changeType }] },
      }),
    ),
    entry(35, { isDraft: true }),
    entry(34, { headRefName: "another" }),
    entry(33, { state: "CLOSED" }),
    entry(32, { createdAt: "2023-01-01T00:00:00Z", state: "MERGED" }),
  ];
  const { run, calls } = fakeRunner({
    "api graphql": JSON.stringify({
      data: {
        repository: { pullRequests: { nodes }, known0: report, known1: nodes.at(-1), known2: null },
        rateLimit: { cost: 1, remaining: 100 },
      },
    }),
  });
  const forge = new GithubForge("o/r", {}, run, "fork/r");

  expect(await forge.prResearchReportCandidates(branch, [31, 32, 99, 100])).toEqual(
    [report, nodes.at(-1)!].map((node) => ({
      url: node.url,
      headBranch: branch,
      headSha: node.headRefOid,
      createdAt: Date.parse(node.createdAt),
      path: "docs/research/report.md",
    })),
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain(`head=${branch}`);
  expect(calls[0]).toContain("n0=31");
  expect(calls[0]).not.toContain("n3=100");
  const query = calls[0]!.find((arg) => arg.startsWith("query="))!;
  expect(query).toContain("first:30");
  expect(query).toContain("nodes{path changeType}");
  expect(query).not.toMatch(/\b(?:body|patch|text)\b/);
});

test("GithubForge.prChangedPaths: REST pages slurped, a rename's old path included (#4587)", async () => {
  const pages = [
    [
      { filename: "src/a.ts" },
      { filename: "ci.yml", previous_filename: ".github/workflows/ci.yml" },
    ],
    [{ filename: "src/a.ts" }, { filename: "docs/x.md" }],
  ];
  const { run, calls } = fakeRunner({ "api --paginate": JSON.stringify(pages) });
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.prChangedPaths(7)).toEqual([
    "src/a.ts",
    "ci.yml",
    ".github/workflows/ci.yml",
    "docs/x.md",
  ]);
  expect(calls[0]).toEqual([
    "api",
    "--paginate",
    "--slurp",
    "repos/o/r/pulls/7/files?per_page=100",
  ]);
});

test("GithubForge.workflowFilesAt: one GraphQL tree read; text only for regular complete blobs (#4653)", async () => {
  const sha = "b".repeat(40);
  const blob = (text: string, o: object = {}) => ({
    text,
    isBinary: false,
    isTruncated: false,
    ...o,
  });
  const entries = [
    { name: "ci.yml", mode: 0o100644, type: "blob", object: blob("on: push\n") },
    { name: "x.yml", mode: 0o100755, type: "blob", object: blob("on: pull_request\n") },
    { name: "link.yml", mode: 0o120000, type: "blob", object: blob("ci.yml") },
    { name: "big.yml", mode: 0o100644, type: "blob", object: blob("on:", { isTruncated: true }) },
    { name: "sub", mode: 0o040000, type: "tree", object: {} },
  ];
  const { run, calls } = fakeRunner({
    "api graphql": JSON.stringify({ data: { repository: { object: { entries } } } }),
  });
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.workflowFilesAt(sha)).toEqual([
    { path: ".github/workflows/ci.yml", text: "on: push\n" },
    { path: ".github/workflows/x.yml", text: "on: pull_request\n" },
    { path: ".github/workflows/link.yml", text: null },
    { path: ".github/workflows/big.yml", text: null },
    { path: ".github/workflows/sub", text: null },
  ]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toContain(`expr=${sha}:.github/workflows`);
  expect(calls[0]).toContain("owner=o");
});

test("GithubForge.workflowFilesAt: no workflows dir → []; missing repository or bad sha throws (#4653)", async () => {
  const sha = "c".repeat(40);
  const none = fakeRunner({
    "api graphql": JSON.stringify({ data: { repository: { object: null } } }),
  });
  expect(await new GithubForge("o/r", {}, none.run).workflowFilesAt(sha)).toEqual([]);
  const gone = fakeRunner({ "api graphql": JSON.stringify({ data: { repository: null } }) });
  await expect(new GithubForge("o/r", {}, gone.run).workflowFilesAt(sha)).rejects.toThrow();
  const bad = fakeRunner({});
  await expect(new GithubForge("o/r", {}, bad.run).workflowFilesAt("HEAD~1")).rejects.toThrow();
  expect(bad.calls).toHaveLength(0);
});

test("GithubForge.listMergedPrs: one gh pr list call, paths deduped, junk rows dropped (#4599)", async () => {
  const rows = [
    {
      number: 9,
      title: "ci: bump",
      files: [{ path: ".github/ci.yml" }, { path: ".github/ci.yml" }],
    },
    { number: 8, title: null, files: null },
    { title: "no number", files: [{ path: "x" }] },
  ];
  const { run, calls } = fakeRunner({ "pr list": JSON.stringify(rows) });
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.listMergedPrs(30)).toEqual([
    { number: 9, title: "ci: bump", paths: [".github/ci.yml"] },
    { number: 8, title: "", paths: [] },
  ]);
  expect(calls[0]).toEqual([
    "pr",
    "list",
    "--repo",
    "o/r",
    "--state",
    "merged",
    "--limit",
    "30",
    "--json",
    "number,title,files",
  ]);
});

// ── branch lookups return this repo's own PRs only ───────────────────────────

const headRow = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  url: `u${number}`,
  title: "t",
  state: "OPEN",
  headRefName: "topic",
  headRefOid: `sha${number}`,
  headRepositoryOwner: { login: "o" },
  isCrossRepository: false,
  ...over,
});
const foreignRow = (number: number, over: Record<string, unknown> = {}) =>
  headRow(number, { headRepositoryOwner: { login: "other" }, isCrossRepository: true, ...over });
const restRow = (number: number, repo: object | null = OWN_REPO) => ({
  number,
  html_url: `u${number}`,
  title: "t",
  state: "open",
  head: { ref: "topic", sha: `sha${number}`, repo },
  base: { ref: "main", repo: OWN_REPO },
});
const FORK_REPO = { full_name: "other/r", owner: { login: "other" } };
/** A fork held by the same owner: the owner alone can't tell it from the repo. */
const SIBLING_FORK = { full_name: "o/r-fork", owner: { login: "o" } };

/** REST-only runner: `pulls` answers both the open list and the by-head lookup. */
function restRunner(pulls: unknown[]) {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] !== "api") throw new Error(`unexpected gh ${args.join(" ")}`);
    if (args.includes("repos/o/r/pulls")) return JSON.stringify(pulls);
    const one = args.find((a) => /^repos\/o\/r\/pulls\/\d+$/.test(a));
    if (one)
      return JSON.stringify(
        (pulls as { number: number }[]).find((p) => one.endsWith(`/${p.number}`)),
      );
    if (args.some((a) => a.endsWith("/status"))) return JSON.stringify({ state: "success" });
    if (args.some((a) => a.includes("/check-runs")))
      return JSON.stringify({ total_count: 0, check_runs: [] });
    return "[]";
  };
  return { run, calls };
}

test("GithubForge.prStatus: skips PRs from other repositories", async () => {
  const lookup = async (rows: unknown[]) => {
    const { run, calls } = fakeRunner({ "pr list": JSON.stringify(rows) });
    const st = await new GithubForge("o/r", {}, run).prStatus("topic");
    expect(calls).toHaveLength(1);
    const args = calls[0]!;
    expect(args[args.indexOf("--json") + 1]).toContain("isCrossRepository");
    expect(Number(args[args.indexOf("--limit") + 1])).toBe(20);
    return st;
  };
  expect((await lookup([foreignRow(9)])).state).toBe("none");
  expect((await lookup([foreignRow(9), headRow(5)])).number).toBe(5);
  // A deleted head repository has no owner login left; gh still flags it cross-repository.
  expect((await lookup([foreignRow(9, { headRepositoryOwner: { login: "" } })])).state).toBe(
    "none",
  );
  // The repo moved to another owner since the remote URL was written: still its own PR.
  expect((await lookup([headRow(5, { headRepositoryOwner: { login: "new-owner" } })])).number).toBe(
    5,
  );
});

test("GithubForge.prStatus: a full page of foreign PRs is settled by the owner-qualified REST lookup", async () => {
  const page = JSON.stringify(Array.from({ length: 20 }, (_, i) => foreignRow(100 + i)));
  const rest = restRunner([restRow(30, SIBLING_FORK), restRow(5)]);
  const run = async (args: string[]) => (args[0] === "pr" ? page : rest.run(args));
  expect((await new GithubForge("o/r", {}, run).prStatus("topic")).number).toBe(5);
  expect(rest.calls[0]).toContain("head=o:topic");

  const failing = async (args: string[]) => {
    if (args[0] === "pr") return page;
    throw new Error("boom");
  };
  await expect(new GithubForge("o/r", {}, failing).prStatus("topic")).rejects.toThrow("boom");
});

test("GithubForge.prStatus: the REST fallback skips PRs from other repositories", async () => {
  blockGraphql();
  try {
    const lookup = (rows: unknown[]) =>
      new GithubForge("o/r", {}, restRunner(rows).run).prStatus("topic");
    for (const repo of [FORK_REPO, SIBLING_FORK, null]) {
      expect((await lookup([restRow(9, repo)])).state).toBe("none");
      expect((await lookup([restRow(9, repo), restRow(5)])).number).toBe(5);
    }
  } finally {
    unblockGraphql();
  }
});

test("listOpenPrSnapshot: foreign PRs are split off the head-keyed statuses, in both sources", async () => {
  const graphql = await new GithubForge(
    "o/r",
    {},
    fakeRunner({
      "pr list": JSON.stringify([
        foreignRow(9),
        headRow(5, { headRepositoryOwner: { login: "new-owner" } }),
        foreignRow(4, { headRefName: "patch-1" }),
      ]),
    }).run,
  ).listOpenPrSnapshot();
  blockGraphql();
  let rest;
  try {
    const moved = { full_name: "new-owner/r", owner: { login: "new-owner" } };
    const pull = (n: number, ref: string, repo: object | null) => {
      const row = restRow(n, repo);
      return { ...row, head: { ...row.head, ref }, base: { ref: "main", repo: moved } };
    };
    rest = await new GithubForge(
      "o/r",
      {},
      restRunner([pull(9, "topic", FORK_REPO), pull(5, "topic", moved), pull(4, "patch-1", null)])
        .run,
    ).listOpenPrSnapshot();
  } finally {
    unblockGraphql();
  }
  expect([graphql.source, rest.source]).toEqual(["graphql", "rest"]);
  for (const snap of [graphql, rest]) {
    expect([...snap.statuses].map(([head, st]) => [head, st.number])).toEqual([["topic", 5]]);
    expect(snap.foreign!.map((st) => st.number)).toEqual([9, 4]);
    expect(snap.prs.map((p) => [p.number, p.foreignHead])).toEqual([
      [9, true],
      [5, undefined],
      [4, true],
    ]);
  }
});

test("listOpenPrSnapshot: fork mode splits nothing off", async () => {
  const { run } = fakeRunner({
    "pr list": JSON.stringify([
      foreignRow(9),
      foreignRow(5, { headRepositoryOwner: { login: "me" } }),
    ]),
  });
  const snap = await new GithubForge("o/r", {}, run, "me/r").listOpenPrSnapshot();
  expect(snap.statuses.get("topic")!.number).toBe(5);
  expect(snap.foreign).toEqual([]);
  expect(snap.prs.map((p) => p.foreignHead)).toEqual([undefined, undefined]);
});

test("GithubForge.prStatusByNumber: reads a contributor's PR over GraphQL and REST", async () => {
  const { run, calls } = fakeRunner({ "pr view": JSON.stringify(foreignRow(9)) });
  expect(await new GithubForge("o/r", {}, run).prStatusByNumber(9)).toMatchObject({
    state: "open",
    number: 9,
    headSha: "sha9",
  });
  expect(calls[0]!.slice(0, 3)).toEqual(["pr", "view", "9"]);

  const rest = restRunner([restRow(9, FORK_REPO)]);
  const limited = async (args: string[]) => {
    if (args[0] === "pr") throw { stderr: "API rate limit exceeded for graphql resource" };
    return rest.run(args);
  };
  try {
    expect(await new GithubForge("o/r", {}, limited).prStatusByNumber(9)).toMatchObject({
      state: "open",
      number: 9,
      checks: "success",
    });
  } finally {
    unblockGraphql();
  }
});

// ── The critic's own standing change request ─────────────────────────────────

const CRITIC_BODY = "findings\n\n<!-- shepherd-critic -->";
const restReview = (id: number, login: string, state: string, body = CRITIC_BODY) => ({
  id,
  user: { login },
  state,
  body,
  submitted_at: "2026-01-01T00:00:00Z",
});

function dismissRunner(reviews: unknown[], login: string | null = "op") {
  const calls: string[][] = [];
  const run = async (args: string[]): Promise<string> => {
    calls.push(args);
    const line = args.join(" ");
    if (line.includes("/dismissals")) return "{}";
    if (line.includes("/pulls/7/reviews")) return JSON.stringify([reviews]);
    if (login && args[1] === "user")
      return line.includes("--jq") ? login : JSON.stringify({ login });
    throw new Error(`unexpected gh ${line}`);
  };
  const dismissals = () => calls.filter((c) => c.join(" ").includes("/dismissals"));
  return { run, dismissals };
}

test("GithubForge.dismissCriticReviews: dismisses only the critic's own standing change requests", async () => {
  const { run, dismissals } = dismissRunner([
    restReview(1, "op", "CHANGES_REQUESTED"),
    restReview(2, "op", "CHANGES_REQUESTED", "my own human review"),
    restReview(3, "stranger", "CHANGES_REQUESTED"),
    restReview(4, "op", "DISMISSED"),
    restReview(5, "op", "COMMENTED"),
    restReview(6, "OP", "CHANGES_REQUESTED"),
  ]);
  const forge = new GithubForge("o/r", {}, run);
  expect(await forge.dismissCriticReviews(7, "resolved")).toBe(2);
  expect(dismissals()).toEqual(
    [1, 6].map((id) => [
      "api",
      "-X",
      "PUT",
      `repos/o/r/pulls/7/reviews/${id}/dismissals`,
      "-f",
      "message=resolved",
    ]),
  );
});

test("GithubForge.dismissCriticReviews: unknown login throws and dismisses nothing", async () => {
  const { run, dismissals } = dismissRunner([restReview(1, "op", "CHANGES_REQUESTED")], null);
  const forge = new GithubForge("o/r", {}, run);
  await expect(forge.dismissCriticReviews(7, "resolved")).rejects.toThrow();
  expect(dismissals()).toEqual([]);
});

test("GithubForge.prStatus: criticBlock only while a critic change request stands", async () => {
  const statusWith = async (state: string, body: string) => {
    const { run } = fakeRunner({
      "pr list": JSON.stringify([
        {
          number: 7,
          url: "u",
          title: "t",
          state: "OPEN",
          headRefOid: "abc",
          reviews: [
            { author: { login: "op" }, state, body, submittedAt: "2026-01-01T00:00:00Z" },
            {
              author: { login: "op" },
              state: "COMMENTED",
              body: CRITIC_BODY,
              submittedAt: "2026-01-02T00:00:00Z",
            },
          ],
        },
      ]),
    });
    return (await new GithubForge("o/r", {}, run).prStatus("feature")).criticBlock;
  };
  expect(await statusWith("CHANGES_REQUESTED", CRITIC_BODY)).toBe(true);
  expect(await statusWith("DISMISSED", CRITIC_BODY)).toBeUndefined();
  expect(await statusWith("CHANGES_REQUESTED", "human")).toBeUndefined();
});
