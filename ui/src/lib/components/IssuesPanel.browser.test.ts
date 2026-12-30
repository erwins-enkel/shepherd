import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../app.css";
import type { Issue, EpicSummary, Epic, Session, Steer, DrainStatus } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import {
  listIssues,
  getEpics,
  getEpic,
  getIssue,
  getGithubRateLimit,
  putIssueFilter,
  updateEpic,
  unqueueEpic,
  importEpic,
  diagnoseEpic,
} from "#lib/api.js";
import { steers } from "#lib/steers.svelte.js";
import { issuesFilter, pushIssueFilter, resetIssueFilter } from "#lib/test-support/issue-filter.js";
import { issueFilterSettings } from "#lib/issue-filter-settings.svelte.js";
import { repos } from "#lib/repos.svelte.js";
import { backlogRefresh } from "#lib/backlog-refresh.svelte.js";
import { issuesOverview } from "#lib/issues-overview.svelte.js";
import { ACTIVE_LABEL } from "./issues-panel";
import { formatReset } from "#lib/format.js";
import { reactiveRecord } from "./reactive-fixture.svelte";
import { dialog } from "#lib/a11yDialog.js";

// Mock the API so no network calls fire; each test seeds the results.
vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    listIssues: vi.fn(),
    getEpics: vi.fn(),
    getEpic: vi.fn(),
    // A session menu's "Go to #N" (#3892) reads an issue the open list lacks.
    getIssue: vi.fn(async () => null),
    getGithubRateLimit: vi.fn(),
    // The epic menu's run actions and diagnosis (#3890).
    updateEpic: vi.fn(async () => ({})),
    unqueueEpic: vi.fn(async () => ({})),
    diagnoseEpic: vi.fn(() => new Promise(() => {})),
    // A nested epic's Import structure from its child menu (#3893).
    importEpic: vi.fn(async () => ({
      subIssuesAdded: 0,
      dependenciesAdded: 0,
      skipped: 0,
      unresolved: [],
    })),
    // RepoOverview also reads these; keep its unavailable-state fallback off the network.
    getRepoConfig: vi.fn().mockRejectedValue(new Error("not configured")),
    getRepoBootstrap: vi.fn().mockRejectedValue(new Error("not configured")),
    getEpicAutoFix: vi.fn().mockRejectedValue(new Error("not configured")),
    // The default issue filter (#3019): seeded per test via pushIssueFilter; a write echoes
    // its patch, which the store merges onto the confirmed value.
    getSettings: vi.fn(async () => ({})),
    putIssueFilter: vi.fn(async (patch: object) => ({ issueFilter: patch })),
  };
});

const { default: IssuesPanel } = await import("./IssuesPanel.svelte");

const mockListIssues = vi.mocked(listIssues);
const mockGetEpics = vi.mocked(getEpics);
const mockEpic = vi.mocked(getEpic);
const mockGithubRateLimit = vi.mocked(getGithubRateLimit);
// expandEpic suite below was authored against these aliases — keep them pointing at
// the same mocks so both suites share one reset.
const mockIssues = mockListIssues;
const mockEpics = mockGetEpics;

beforeEach(async () => {
  // vitest's default browser viewport (414×896) is the phone layout, where row menus open as a
  // bottom sheet; the popover is the default here, the sheet's tests set a phone viewport.
  await page.viewport(1024, 768);
  resetIssueFilter();
  repos.entries = [];
  mockListIssues.mockReset();
  mockGetEpics.mockReset();
  mockEpic.mockReset();
  // No GitHub reading unless a test seeds one: the rate-limit notice then shows no time.
  mockGithubRateLimit.mockReset();
  mockGithubRateLimit.mockRejectedValue(new Error("unavailable"));
  mockEpic.mockImplementation((repoPath: string, parentIssueNumber: number) =>
    Promise.resolve({
      repoPath,
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      source: "native",
      children: [],
      warnings: [],
      run: { repoPath, parentIssueNumber, mode: "auto", status: "idle" },
    }),
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  await page.viewport(1024, 768);
});

const noop = () => {};

// List option by row key (issues-panel.ts: e:<n> epic, s:<n> single, c:<parent>:<n> child).
const option = (key: string) => document.getElementById(`issue-opt-${key}`);
// Select a list entry (a click on its option row) and wait for the reading detail.
async function selectRow(key: string) {
  await expect.poll(() => option(key)).not.toBeNull();
  option(key)!.click();
  await expect.poll(() => option(key)?.getAttribute("aria-selected")).toBe("true");
}
// An epic header's "merged/total" count.
const userKey = (key: string) => userEvent.keyboard(key.length === 1 ? key : `{${key}}`);
const epicCount = (n: number) => option(`e:${n}`)?.querySelector(".count")?.textContent?.trim();

describe("IssuesPanel header (#2639)", () => {
  it("shows no ISSUES · repo line — the dialog header already names the repo", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: "https://github.com/owner/repo",
      issues: [],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect
      .poll(() => document.querySelector(".issues-list")?.textContent)
      .toContain(m.common_no_open_issues());
    expect(document.querySelector(".issues-header")).toBeNull();
    expect(document.querySelector(".repo-link")).toBeNull();
  });

  it("names the forge slug in the selected issue's detail", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: "https://github.com/owner/repo",
      issues: [
        {
          number: 7,
          title: "An issue",
          body: "",
          url: "https://github.com/owner/repo/issues/7",
          labels: [],
          createdAt: 0,
          assignees: [],
        },
      ],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await selectRow("s:7");
    await expect
      .poll(() => document.querySelector(".detail-head .repo")?.textContent)
      .toBe("owner/repo");
  });
});

describe("IssuesPanel scroll containment (#3794)", () => {
  it("contains overscroll so trackpad scroll never chains to the page", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: "https://github.com/owner/repo",
      issues: [],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => document.querySelector(".issues-list")).not.toBeNull();
    const list = document.querySelector(".issues-list") as HTMLElement;
    expect(getComputedStyle(list).overscrollBehaviorY).toBe("contain");
  });
});

describe("IssuesPanel empty vs fetch-failed", () => {
  it("shows the no-open-issues message when the listing is a genuine zero", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect
      .poll(() => document.querySelector(".issues-list")?.textContent)
      .toContain(m.common_no_open_issues());
    expect(document.querySelector(".issues-list")?.textContent).not.toContain(
      m.common_issues_load_failed(),
    );
  });

  it("shows the load-failed message when the forge listing errored (e.g. rate limit)", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
      error: "fetch_failed",
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect
      .poll(() => document.querySelector(".issues-list")?.textContent)
      .toContain(m.common_issues_load_failed());
    expect(document.querySelector(".issues-list")?.textContent).not.toContain(
      m.common_no_open_issues(),
    );
  });

  it("says a repo on Entire has no issues here, not that none are open", async () => {
    mockListIssues.mockResolvedValue({
      slug: "et/acme/web",
      webUrl: null,
      issues: [],
      viewer: null,
      forgeKind: "entire",
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect
      .poll(() => document.querySelector(".issues-list")?.textContent)
      .toContain(m.common_issues_entire());
    expect(document.querySelector(".issues-list")?.textContent).not.toContain(
      m.common_no_open_issues(),
    );
  });

  it("names lightweight mode instead of reporting a missing git host", async () => {
    // LocalForge reports a null slug too, so without the flag this lands on the
    // "no git host configured" branch — a GitHub problem the operator does not have.
    mockListIssues.mockResolvedValue({
      slug: null,
      webUrl: null,
      issues: [],
      viewer: null,
      lightweight: true,
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect
      .poll(() => document.querySelector(".issues-list")?.textContent)
      .toContain(m.common_issues_lightweight());
    const list = document.querySelector(".issues-list")?.textContent;
    expect(list).not.toContain(m.issuespanel_no_host());
    expect(list).not.toContain(m.common_issues_load_failed());
  });

  it("offers an inline retry from the load-failed state that re-fetches in place", async () => {
    mockListIssues
      .mockResolvedValueOnce({
        slug: "owner/repo",
        webUrl: null,
        issues: [],
        viewer: null,
        error: "fetch_failed",
      })
      .mockResolvedValueOnce({
        slug: "owner/repo",
        webUrl: null,
        issues: [
          {
            number: 42,
            title: "Recovered issue",
            body: "",
            url: "https://example.com/issues/42",
            labels: [],
            createdAt: 0,
            assignees: [],
          },
        ],
        viewer: null,
      });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect
      .poll(() => document.querySelector(".issues-list .retry-link")?.textContent)
      .toBe(m.common_retry());
    (document.querySelector(".issues-list .retry-link") as HTMLButtonElement).click();

    await expect
      .poll(() => document.querySelector(".issues-list")?.textContent)
      .toContain("Recovered issue");
    expect(document.querySelector(".issues-list")?.textContent).not.toContain(
      m.common_issues_load_failed(),
    );
    expect(mockListIssues).toHaveBeenCalledTimes(2);
  });

  it("a retry that fails again keeps the failure banner instead of an eternal skeleton", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
      error: "fetch_failed",
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => document.querySelector(".issues-list .retry-link")).toBeTruthy();
    (document.querySelector(".issues-list .retry-link") as HTMLButtonElement).click();

    await expect.poll(() => mockListIssues.mock.calls.length).toBe(2);
    await expect
      .poll(() => document.querySelector(".issues-list")?.textContent)
      .toContain(m.common_issues_load_failed());
    expect(document.querySelector(".issues-list")?.textContent).not.toContain(m.common_loading());
  });

  // The two gh transports draw on independent budgets, so "couldn't load" alone
  // doesn't say whether to wait for a reset or fix a login. Name what actually ran.
  it("names each gh transport that failed, in the order it ran", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
      error: "fetch_failed",
      attempts: [
        {
          transport: "rest",
          reason: "rate_limit",
          status: 403,
          detail: "gh: rate limit (HTTP 403)",
        },
        { transport: "cli", reason: "auth", status: 401, detail: "gh: Bad credentials (HTTP 401)" },
      ],
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect
      .poll(() => document.querySelector(".issues-list")?.textContent)
      .toContain(m.issues_attempts_label());
    const lines = Array.from(document.querySelectorAll(".issues-list .attempt")).map(
      (el) => el.textContent?.replace(/\s+/g, " ").trim() ?? "",
    );
    expect(lines).toEqual([
      `${m.issues_transport_rest()} → ${m.issues_attempt_rate_limit()}`,
      `${m.issues_transport_cli()} → ${m.issues_attempt_auth()}`,
    ]);
  });

  it("drops the transport trail once a retry succeeds", async () => {
    // The trail explains one failed fetch; leaving it up over recovered data would
    // report a state that no longer exists.
    mockListIssues
      .mockResolvedValueOnce({
        slug: "owner/repo",
        webUrl: null,
        issues: [],
        viewer: null,
        error: "fetch_failed",
        attempts: [{ transport: "cli", reason: "network", detail: "ECONNREFUSED" }],
      })
      .mockResolvedValueOnce({
        slug: "owner/repo",
        webUrl: null,
        issues: [
          {
            number: 42,
            title: "Recovered issue",
            body: "",
            url: "https://example.com/issues/42",
            labels: [],
            createdAt: 0,
            assignees: [],
          },
        ],
        viewer: null,
      });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => document.querySelectorAll(".issues-list .attempt").length).toBe(1);
    (document.querySelector(".issues-list .retry-link") as HTMLButtonElement).click();

    await expect
      .poll(() => document.querySelector(".issues-list")?.textContent)
      .toContain("Recovered issue");
    expect(document.querySelectorAll(".issues-list .attempt")).toHaveLength(0);
  });
});

describe("IssuesPanel rate-limit notice", () => {
  const MIN = 60_000;
  const rateLimited = {
    slug: "owner/repo",
    webUrl: null,
    issues: [],
    viewer: null,
    error: "fetch_failed",
    attempts: [
      { transport: "cli" as const, reason: "rate_limit" as const, detail: "" },
      { transport: "rest" as const, reason: "rate_limit" as const, detail: "" },
    ],
  };
  function reading(graphqlResetAt: number, restPausedUntil: number | null = null) {
    const free = { remaining: null, resetAt: null, pausedUntil: null, blocked: false };
    return {
      rest: { limit: 5000, used: 0, remaining: 5000, resetAt: Date.now() + 60 * MIN },
      graphql: { limit: 5000, used: 5000, remaining: 0, resetAt: graphqlResetAt },
      fetchedAt: Date.now(),
      backoff: free,
      restBackoff:
        restPausedUntil === null ? free : { ...free, pausedUntil: restPausedUntil, blocked: true },
      restWriteBackoff: free,
      graphqlSplit: null,
      restWriteSplit: null,
      callers: [],
    };
  }
  const at = (ts: number) => formatReset(ts, Date.now(), { withTime: true });
  const notice = () => document.querySelector(".issues-list .rl-notice");

  // Both transports are limited; the server falls back between them, so the panel
  // loads again when the FIRST one refills — and says so per transport.
  it("says when issues load again and when each transport frees up", async () => {
    const graphqlFree = Date.now() + 20 * MIN;
    const restFree = Date.now() + 45 * MIN;
    mockListIssues.mockResolvedValue(rateLimited);
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    mockGithubRateLimit.mockResolvedValue(reading(graphqlFree, restFree));
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect
      .poll(() => notice()?.textContent)
      .toContain(m.issues_ratelimit_resume({ time: at(graphqlFree) }));
    const lines = Array.from(document.querySelectorAll(".issues-list .attempt")).map(
      (el) => el.textContent?.replace(/\s+/g, " ").trim() ?? "",
    );
    expect(lines).toEqual([
      `${m.issues_transport_cli()} → ${m.issues_attempt_rate_limit()} · ${m.issues_attempt_free_at({ time: at(graphqlFree) })}`,
      `${m.issues_transport_rest()} → ${m.issues_attempt_rate_limit()} · ${m.issues_attempt_free_at({ time: at(restFree) })}`,
    ]);
  });

  it("retries on its own once the earliest transport refills", async () => {
    mockListIssues.mockResolvedValueOnce(rateLimited).mockResolvedValueOnce({
      slug: "owner/repo",
      webUrl: null,
      issues: [
        {
          number: 7,
          title: "Back after the reset",
          body: "",
          url: "https://example.com/issues/7",
          labels: [],
          createdAt: 0,
          assignees: [],
        },
      ],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    mockGithubRateLimit.mockResolvedValue(reading(Date.now() + 50));
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => notice()).not.toBeNull();
    // The refill plus a few seconds' clock-skew slack.
    await expect
      .poll(() => document.querySelector(".issues-list")?.textContent, { timeout: 8_000 })
      .toContain("Back after the reset");
    expect(mockListIssues).toHaveBeenCalledTimes(2);
  });

  it("keeps the card without a time when the GitHub reading is unavailable", async () => {
    mockListIssues.mockResolvedValue(rateLimited);
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => notice()?.textContent).toContain(m.issues_ratelimit_unknown());
    expect(notice()?.textContent).not.toContain(m.issues_ratelimit_resume({ time: "" }).trim());
  });

  // Answers "can I pay to lift it?" honestly: a personal plan can't, Enterprise Cloud can.
  it("discloses whether the limit can be raised, with links out", async () => {
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected network"));
    mockListIssues.mockResolvedValue(rateLimited);
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => notice()).not.toBeNull();
    const toggle = page.getByRole("button", { name: m.issues_ratelimit_raise_toggle() });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();

    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    expect(notice()?.textContent).toContain(m.issues_ratelimit_raise_no());
    expect(notice()?.textContent).toContain(m.issues_ratelimit_raise_now_unknown());
    const docs = page.getByRole("link", { name: new RegExp(m.issues_ratelimit_docs_link()) });
    await expect
      .element(docs)
      .toHaveAttribute(
        "href",
        "https://docs.github.com/rest/using-the-rest-api/rate-limits-for-the-rest-api",
      );
    expect(network).not.toHaveBeenCalled();
  });

  it("keeps the generic failure line when no transport hit a rate limit", async () => {
    mockListIssues.mockResolvedValue({
      ...rateLimited,
      attempts: [{ transport: "cli", reason: "auth", detail: "" }],
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect
      .poll(() => document.querySelector(".issues-list")?.textContent)
      .toContain(m.common_issues_load_failed());
    expect(notice()).toBeNull();
    expect(mockGithubRateLimit).not.toHaveBeenCalled();
  });
});

describe("IssuesPanel list + reading detail (#2617)", () => {
  function plain(number: number, over: Partial<Issue> = {}): Issue {
    return {
      number,
      title: `Issue ${number}`,
      body: "",
      url: `https://example.com/issues/${number}`,
      labels: [],
      createdAt: 0,
      assignees: [],
      ...over,
    };
  }
  function seed(issues: Issue[], epics: EpicSummary[] = [], subIssues: number[] = []) {
    mockListIssues.mockResolvedValue({ slug: "owner/repo", webUrl: null, viewer: null, issues });
    mockGetEpics.mockResolvedValue({ epics, subIssues });
  }
  function summary(parentIssueNumber: number, source: EpicSummary["source"] = "native") {
    return {
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      merged: 0,
      total: 1,
      status: "idle",
      source,
    } satisfies EpicSummary;
  }
  function childOf(number: number, title = `Child ${number}`): Epic["children"][number] {
    return {
      number,
      title,
      url: `https://example.com/issues/${number}`,
      order: 0,
      body: "Child **body**",
      blockedBy: [],
      state: "ready",
      sessionId: null,
      prNumber: null,
      issueClosed: false,
      claimed: false,
    };
  }

  it("lists singles on two lines and shows the repo overview until one is picked", async () => {
    seed([
      plain(42, {
        title: "Compact issue row",
        labels: ["enhancement", "feedback", "operator UX"],
        author: "octocat",
      }),
    ]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => option("s:42")).not.toBeNull();
    const row = option("s:42")!;
    expect(row.getAttribute("role")).toBe("option");
    expect(row.querySelector(".issue-title")?.textContent).toBe("Compact issue row");
    expect(row.querySelector(".meta")?.textContent).toContain("#42 · enhancement feedback +1 · ");
    // No epic in this repo: the "Single issues" heading would label nothing.
    expect(document.querySelector(".issue-options .section-heading")).toBeNull();
    const overview = document.querySelector<HTMLElement>(".detail-col .overview")!;
    expect(overview.querySelector("h2")?.textContent).toBe(m.repooverview_title());
    expect(overview.querySelector("[data-repo-run] .note")).toBeNull();
    // The overview doesn't repeat the list (#2638): no entry lists the issue.
    const entries = [...overview.querySelectorAll("li")].map((li) => li.textContent ?? "");
    expect(entries.some((t) => t.includes("Compact issue row"))).toBe(false);
    await selectRow("s:42");
    expect(document.querySelector(".detail-col .overview")).toBeNull();
  });

  // #3597: the panel, its prose and its controls read in the body face; issue numbers stay mono.
  it("sets prose and controls in the body face and keeps issue numbers mono", async () => {
    seed([plain(42, { title: "Compact issue row" })]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await expect.poll(() => option("s:42")).not.toBeNull();

    const family = (el: Element) => getComputedStyle(el).fontFamily;
    const sans = getComputedStyle(document.body).fontFamily;
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.fontFamily = "var(--font-mono)";
    const mono = getComputedStyle(probe).fontFamily;
    probe.remove();
    expect(sans).not.toBe(mono);

    for (const sel of [".issues-panel", ".issue-filter", "#issue-opt-s\\:42 .issue-title"]) {
      expect(family(document.querySelector(sel)!), sel).toBe(sans);
    }
    expect(family(option("s:42")!.querySelector(".meta-num")!), ".meta-num").toBe(mono);
  });

  describe("repo overview beside the list (#2638)", () => {
    let prevActive = false;
    beforeEach(() => {
      prevActive = issuesFilter.hideActive;
    });
    afterEach(() => {
      issuesFilter.setActive(prevActive);
    });
    const overview = () => document.querySelector<HTMLElement>(".detail-col .overview");

    it("names a running issue the list's filter hides under 'Running now'", async () => {
      issuesFilter.setActive(true);
      const onopensession = vi.fn();
      seed([plain(160, { title: "Portal redesign", labels: [ACTIVE_LABEL] }), plain(159)]);
      render(IssuesPanel, {
        repoPath: "/repo",
        onnewtask: noop,
        onopensession,
        issueSession: (rp: string, n: number) =>
          rp === "/repo" && n === 160 ? ({ id: "s160", desig: "TASK-160" } as Session) : null,
      });
      await expect.poll(() => option("s:159")).not.toBeNull();
      expect(option("s:160")).toBeNull();

      const row = () => overview()?.querySelector<HTMLElement>(".run-row");
      await expect.poll(() => row()?.textContent).toContain("#160 Portal redesign");
      expect(row()!.textContent).toContain(`TASK-160 · ${m.repooverview_running_hidden()}`);
      row()!.querySelector("button")!.click();
      expect(onopensession).toHaveBeenCalledWith("s160");
    });

    it("a label filters the list; 'Oldest first' sorts it until cleared", async () => {
      const DAY = 86_400_000;
      seed([
        plain(1, { labels: ["bug"], createdAt: 50 * DAY, updatedAt: 100 * DAY }),
        plain(2, { labels: ["docs"], createdAt: 10 * DAY }),
        plain(3, { labels: ["bug"], createdAt: 5 * DAY, updatedAt: 200 * DAY }),
      ]);
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      const singles = () => [...document.querySelectorAll(".single-row")].map((r) => r.id);
      await expect.poll(singles).toEqual(["issue-opt-s:1", "issue-opt-s:2", "issue-opt-s:3"]);

      const oldest = () => overview()!.querySelector<HTMLButtonElement>(".oldest")!;
      oldest().click();
      await expect.poll(singles).toEqual(["issue-opt-s:2", "issue-opt-s:1", "issue-opt-s:3"]);
      expect(oldest().getAttribute("aria-pressed")).toBe("true");
      document.querySelector<HTMLButtonElement>(".sort-chip")!.click();
      await expect.poll(singles).toEqual(["issue-opt-s:1", "issue-opt-s:2", "issue-opt-s:3"]);
      expect(document.querySelector(".sort-chip")).toBeNull();

      const bug = [...overview()!.querySelectorAll<HTMLButtonElement>(".label-row")].find((b) =>
        b.textContent?.includes("bug"),
      )!;
      bug.click();
      await expect.poll(singles).toEqual(["issue-opt-s:1", "issue-opt-s:3"]);
    });
  });

  it("a click selects the entry and the detail renders its Markdown description", async () => {
    seed([
      plain(42, {
        title: "Readable issue",
        body: "## Warum\n\nDas ist **wichtig**.",
        labels: ["enhancement", "feedback", "operator UX"],
        author: "octocat",
      }),
    ]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await selectRow("s:42");

    const detail = () => document.querySelector<HTMLElement>(".issue-detail");
    await expect.poll(() => detail()?.querySelector(".md-body h2")?.textContent).toBe("Warum");
    expect(detail()!.querySelector(".md-body strong")?.textContent).toBe("wichtig");
    expect(detail()!.textContent).not.toContain("##");
    expect(detail()!.textContent).not.toContain("**");
    expect(detail()!.querySelector("h2.title")?.textContent).toBe("Readable issue");
    expect(detail()!.querySelector(".meta")?.textContent).toContain("octocat");
    expect(detail()!.querySelectorAll(".issue-label-chip:not(.issue-label-more)")).toHaveLength(2);
    expect(detail()!.querySelector(".gh-link")?.getAttribute("href")).toBe(
      "https://example.com/issues/42",
    );
    expect(detail()!.textContent).toContain(m.issuetask_state_not_started());
    expect(detail()!.textContent).toContain(m.issuetask_no_epic_hint());
  });

  it("a hovered row never looks selected: only the selection gets the left edge (#2638)", async () => {
    await page.viewport(1440, 900);
    seed([plain(1), plain(2)]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await selectRow("s:1");
    await userEvent.hover(option("s:2")!);

    const selected = getComputedStyle(option("s:1")!);
    const hovered = getComputedStyle(option("s:2")!);
    await expect
      .poll(() => getComputedStyle(option("s:2")!).backgroundColor)
      .not.toBe("rgba(0, 0, 0, 0)");
    expect(option("s:2")!.classList.contains("selected")).toBe(false);
    expect(option("s:2")!.getAttribute("aria-selected")).toBe("false");
    expect(hovered.boxShadow).toBe("none");
    expect(selected.boxShadow).toContain("inset");
    expect(hovered.backgroundColor).not.toBe(selected.backgroundColor);
  });

  it("the list column is 380px wide, and at most 40% of a narrow dialog (#2950)", async () => {
    await page.viewport(1440, 900);
    seed([plain(1)]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await expect.poll(() => option("s:1")).not.toBeNull();
    const width = () => document.querySelector<HTMLElement>(".list-col")!.offsetWidth;
    expect(width()).toBe(380);

    await page.viewport(700, 900);
    await expect.poll(width).toBe(280);
  });

  it("titles wrap in full; a long unbroken name breaks instead of overflowing (#2950)", async () => {
    seed([
      plain(1, { title: "Short" }),
      plain(2, { title: "A long title ".repeat(20) }),
      plain(3, { title: `feature/${"unbroken".repeat(20)}` }),
    ]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await expect.poll(() => option("s:3")).not.toBeNull();
    const title = (key: string) => option(key)!.querySelector<HTMLElement>(".issue-title")!;
    const style = getComputedStyle(title("s:2"));
    expect(style.webkitLineClamp).toBe("none");
    expect(style.textOverflow).not.toBe("ellipsis");
    expect(style.overflowWrap).toBe("anywhere");
    expect(title("s:2").offsetHeight).toBeGreaterThan(3 * title("s:1").offsetHeight);
    const row = option("s:3")!;
    expect(title("s:3").offsetHeight).toBeGreaterThan(title("s:1").offsetHeight);
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth);
  });

  it("the meta line names number, running state, label chips and the spelled-out age (#2639)", async () => {
    const DAY = 86_400_000;
    seed([
      plain(7, {
        labels: [ACTIVE_LABEL, "ci-gate-rot"],
        labelColors: { "ci-gate-rot": "#d73a4a" },
        createdAt: Date.now() - 90 * DAY,
        updatedAt: Date.now() - 44 * DAY - 60_000,
      }),
      plain(8, { labels: ["docs", "bug", "ui", "ux"], createdAt: Date.now() - 3 * DAY - 60_000 }),
    ]);
    render(IssuesPanel, {
      repoPath: "/repo",
      onnewtask: noop,
      issueSession: (rp: string, n: number) =>
        rp === "/repo" && n === 7 ? ({ id: "s7", desig: "TASK-7" } as Session) : null,
    });
    await expect.poll(() => option("s:8")).not.toBeNull();
    const meta = (key: string) => option(key)!.querySelector<HTMLElement>(".meta")!;
    const text = (key: string) => meta(key).textContent?.replace(/\s+/g, " ").trim();
    const chips = (key: string) =>
      [...meta(key).querySelectorAll<HTMLElement>(".lchip")].map((c) => c.textContent);

    // Age from the last change (updatedAt), not creation; the claim label is no chip.
    expect(text("s:7")).toBe(`#7 · ${m.issuelist_running()} · ci-gate-rot · 44 days ago`);
    expect(meta("s:7").querySelector(".dot-running")).not.toBeNull();
    expect(chips("s:7")).toEqual(["ci-gate-rot"]);
    const age = meta("s:7").querySelector<HTMLElement>(".age")!;
    expect(age.title).toBe(m.issuelist_age_tip({ age: "44 days ago" }));

    // At most two chips, the rest folded into "+N" (its title names them).
    expect(chips("s:8")).toEqual(["docs", "bug", "+2"]);
    expect(meta("s:8").querySelector<HTMLElement>(".lchip.more")!.title).toBe("ui, ux");
    expect(text("s:8")).toBe("#8 · docs bug +2 · 3 days ago");
    expect(meta("s:8").querySelector(".dot-running")).toBeNull();
    // Tinted from the --data-* palette, never the forge colour.
    const style = meta("s:7").querySelector<HTMLElement>(".lchip")!.getAttribute("style") ?? "";
    expect(style).toMatch(/--lc: var\(--data-[1-7]\)/);
  });

  it("a standalone labeled issue says it waits for a free slot while every slot is taken (#4103)", async () => {
    seed([plain(9, { labels: [], createdAt: Date.now() - 60_000 }), plain(10, { labels: [] })]);
    const drain = {
      repoPath: "/repo",
      enabled: true,
      paused: false,
      reason: null,
      detail: null,
      queued: 0,
      inFlight: 1,
      max: 1,
      epicParent: null,
      runSummary: {
        leadingEpic: null,
        windingDown: [],
        slots: { used: 1, max: 1, holders: [] },
        next: [9],
        standaloneNext: [9],
        after: [],
      },
    };
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, drain });
    await expect.poll(() => option("s:10")).not.toBeNull();
    const meta = (key: string) => option(key)!.querySelector<HTMLElement>(".meta")!.textContent;
    expect(meta("s:9")).toMatch(new RegExp(`^#9 · ${m.issuelist_waiting_slot()} · \\S`));
    expect(meta("s:10")).not.toContain(m.issuelist_waiting_slot());
  });

  it("an epic header reads on two lines; its children drop the epic prefix and show a held slot below the title (#2950)", async () => {
    seed([plain(158, { title: "Stack-Angleichung" })], [summary(158)]);
    mockEpic.mockResolvedValue({
      repoPath: "/repo",
      parentIssueNumber: 158,
      parentTitle: "Stack-Angleichung",
      source: "native",
      children: [
        { ...childOf(11, "Stack-Angleichung (#158): Foo bar"), state: "running" as const },
        { ...childOf(12, "Other (#99): Baz"), order: 1 },
      ],
      warnings: [],
      run: { repoPath: "/repo", parentIssueNumber: 158, mode: "auto", status: "running" },
    });
    render(IssuesPanel, {
      repoPath: "/repo",
      onnewtask: noop,
      drain: {
        repoPath: "/repo",
        enabled: true,
        paused: false,
        reason: null,
        detail: null,
        queued: 0,
        inFlight: 1,
        max: 2,
        epicParent: 158,
        runSummary: {
          leadingEpic: 158,
          windingDown: [],
          slots: {
            used: 1,
            max: 2,
            holders: [{ sessionId: "s11", desig: "TASK-11", issueNumber: 11, epicParent: 158 }],
          },
          next: [],
          after: [],
        },
      },
    });
    await expect.poll(() => option("c:158:11")).not.toBeNull();

    const header = option("e:158")!;
    const top = header.querySelector<HTMLElement>(".issue-title")!.getBoundingClientRect();
    const badge = header.querySelector<HTMLElement>("[data-role]")!.getBoundingClientRect();
    const bar = header.querySelector<HTMLElement>(".bar")!.getBoundingClientRect();
    const count = header.querySelector<HTMLElement>(".count")!.getBoundingClientRect();
    expect(header.textContent).toContain(m.epic_role_leading());
    for (const below of [badge, bar, count])
      expect(below.top).toBeGreaterThanOrEqual(top.bottom - 1);
    expect(badge.right).toBeLessThanOrEqual(bar.left);
    expect(bar.right).toBeLessThanOrEqual(count.left);

    const held = option("c:158:11")!;
    expect(held.querySelector(".title")?.textContent).toBe("Foo bar");
    const status = held.querySelector<HTMLElement>(".status")!;
    expect(status.textContent).toBe(m.epic_slot_held({ index: 1, max: 2 }));
    expect(status.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      held.querySelector<HTMLElement>(".title")!.getBoundingClientRect().bottom - 1,
    );
    // Another epic's number is not "the epic repeated": that title stays whole; no slot, no line.
    expect(option("c:158:12")!.querySelector(".title")?.textContent).toBe("Other (#99): Baz");
    expect(option("c:158:12")!.querySelector(".status")).toBeNull();
  });

  it("the filter trigger is an icon beside the search field and still opens the filters (#2950)", async () => {
    seed([plain(1)]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await expect.poll(() => document.querySelector(".filter-bar button")).not.toBeNull();
    const trigger = document.querySelector<HTMLButtonElement>(".filter-bar button")!;
    const search = document.querySelector<HTMLElement>(".issue-filter")!;

    // No "Filters" label or ▾ — the funnel and the active-count badge only.
    expect(trigger.textContent).not.toContain(m.issue_filter_button());
    expect(trigger.textContent).not.toContain("▾");
    expect(trigger.querySelector("svg")).not.toBeNull();
    const count = Number(trigger.querySelector(".badge")?.textContent ?? 0);
    expect(trigger.getAttribute("aria-label")).toBe(m.issue_filter_button_aria({ count }));
    const t = trigger.getBoundingClientRect();
    const f = search.getBoundingClientRect();
    expect(f.right).toBeLessThanOrEqual(t.left);
    expect(Math.abs(t.top + t.height / 2 - (f.top + f.height / 2))).toBeLessThan(2);

    trigger.click();
    await expect
      .poll(() => document.querySelector("[popover].filter-popover:popover-open"))
      .not.toBeNull();
  });

  describe("the tab row's Overview button (#2950)", () => {
    afterEach(() => {
      issuesOverview.selected = false;
    });
    const overview = () => document.querySelector<HTMLElement>(".detail-col .overview");

    it("mirrors the selection out and drops it on request", async () => {
      seed([plain(42)]);
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      await expect.poll(() => overview()).not.toBeNull();
      expect(issuesOverview.selected).toBe(false);

      await selectRow("s:42");
      expect(overview()).toBeNull();
      await expect.poll(() => issuesOverview.selected).toBe(true);

      issuesOverview.show();
      await expect.poll(() => overview()).not.toBeNull();
      expect(option("s:42")!.getAttribute("aria-selected")).toBe("false");
      await expect.poll(() => issuesOverview.selected).toBe(false);
    });

    it("ignores requests made before the panel mounted", async () => {
      issuesOverview.show();
      seed([plain(42)]);
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      await selectRow("s:42");
      await new Promise((r) => setTimeout(r, 50));
      expect(option("s:42")!.getAttribute("aria-selected")).toBe("true");
      expect(overview()).toBeNull();
    });
  });

  it("↑/↓ move the selection, → expands an epic and A starts a task", async () => {
    const onnewtask = vi.fn();
    seed([plain(1, { title: "Epic parent" }), plain(2), plain(3)], [summary(1)]);
    mockEpic.mockResolvedValue({
      repoPath: "/repo",
      parentIssueNumber: 1,
      parentTitle: "Epic 1",
      source: "native",
      children: [childOf(9)],
      warnings: [],
      run: { repoPath: "/repo", parentIssueNumber: 1, mode: "auto", status: "idle" },
    });
    render(IssuesPanel, { repoPath: "/repo", onnewtask });
    // The first epic auto-expands; collapse it so → has something to do.
    await expect.poll(() => option("c:1:9")).not.toBeNull();
    document.querySelector<HTMLButtonElement>(".epic-toggle")!.click();
    await expect.poll(() => option("c:1:9")).toBeNull();

    document.querySelector<HTMLElement>(".issue-options")!.focus();
    await userKey("ArrowDown");
    expect(option("e:1")?.getAttribute("aria-selected")).toBe("true");
    await userKey("ArrowRight");
    await expect.poll(() => option("c:1:9")).not.toBeNull();
    await userKey("ArrowDown");
    expect(option("c:1:9")?.getAttribute("aria-selected")).toBe("true");
    await userKey("ArrowDown");
    await userKey("ArrowDown");
    expect(option("s:3")?.getAttribute("aria-selected")).toBe("true");
    await userKey("ArrowUp");
    expect(option("s:2")?.getAttribute("aria-selected")).toBe("true");
    await userKey("a");
    expect(onnewtask).toHaveBeenCalledWith(expect.objectContaining({ number: 2 }), {});
    expect(document.querySelector(".shortcuts")?.textContent?.trim()).toBe(
      [
        m.issuespanel_hint_select(),
        m.issuespanel_hint_expand(),
        m.issuespanel_hint_start(),
        m.issuespanel_hint_menu(),
        m.issuespanel_hint_esc(),
      ].join(" · "),
    );
  });

  describe("visible filters, shortcuts and Esc (#2639)", () => {
    let prev = { active: false, blocked: true };
    beforeEach(() => {
      prev = { active: issuesFilter.hideActive, blocked: issuesFilter.hideBlocked };
    });
    afterEach(() => {
      issuesFilter.setActive(prev.active);
      issuesFilter.setBlocked(prev.blocked);
    });
    const chip = (id: string) => document.querySelector<HTMLElement>(`.fchip[data-chip="${id}"]`);
    const shown = () => document.querySelector(".shown-count")?.textContent?.trim() ?? null;
    const hints = () => document.querySelector(".shortcuts")?.textContent?.trim() ?? "";

    it("names a hiding toggle as a chip with N of M; × clears it", async () => {
      issuesFilter.setActive(true);
      issuesFilter.setBlocked(false);
      seed([plain(1, { labels: [ACTIVE_LABEL] }), plain(2), plain(3)]);
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

      await expect.poll(() => chip("active")?.textContent).toContain(m.issues_filter_chip_active());
      expect(chip("blocked")).toBeNull();
      expect(shown()).toBe(m.issues_shown_of_total({ shown: 2, total: 3 }));
      expect(option("s:1")).toBeNull();

      const x = chip("active")!.querySelector<HTMLButtonElement>("button")!;
      expect(x.getAttribute("aria-label")).toBe(
        m.issues_filter_chip_remove({ name: m.issues_filter_chip_active() }),
      );
      x.click();
      await expect.poll(() => chip("active")).toBeNull();
      expect(issuesFilter.hideActive).toBe(false);
      await expect.poll(() => option("s:1")).not.toBeNull();
      expect(shown()).toBeNull();
    });

    it("hints → only with epics, the menu and Esc only with a selection", async () => {
      seed([plain(2), plain(3)]);
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      await expect.poll(() => option("s:2")).not.toBeNull();
      expect(hints()).toBe([m.issuespanel_hint_select(), m.issuespanel_hint_start()].join(" · "));
      await selectRow("s:2");
      expect(hints()).toBe(
        [
          m.issuespanel_hint_select(),
          m.issuespanel_hint_start(),
          m.issuespanel_hint_menu(),
          m.issuespanel_hint_esc(),
        ].join(" · "),
      );
    });

    it("Esc with a selection returns to the overview without closing the dialog", async () => {
      const onclose = vi.fn();
      const onWindowKey = vi.fn();
      window.addEventListener("keydown", onWindowKey);
      try {
        seed([plain(2), plain(3)]);
        const { container } = await render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
        // The Repos dialog's card carries this action (BacklogOverlay attaches `dialog`).
        // It sits BELOW Svelte's delegation root (the mount target), so its native listener
        // runs before any delegated `onkeydown` — mount it on a descendant to keep that order.
        const trap = dialog(container.firstElementChild as HTMLElement, { onclose });
        try {
          await selectRow("s:2");
          document.querySelector<HTMLElement>(".issue-options")!.focus();
          await userKey("Escape");
          await expect.poll(() => document.querySelector(".detail-col .overview")).not.toBeNull();
          expect(option("s:2")!.getAttribute("aria-selected")).toBe("false");
          expect(onclose).not.toHaveBeenCalled();
          expect(onWindowKey).not.toHaveBeenCalled();

          // Focus in the detail column (e.g. after picking an epic from the overview): Esc
          // still returns to the overview instead of closing the dialog.
          await selectRow("s:2");
          const detail = document.querySelector<HTMLElement>(".detail-col")!;
          detail.tabIndex = -1;
          detail.focus();
          await userKey("Escape");
          await expect.poll(() => document.querySelector(".detail-col .overview")).not.toBeNull();
          expect(onclose).not.toHaveBeenCalled();

          // Typing in the search: the field owns Esc — the panel leaves the selection alone
          // (what the dialog then does with the key is unchanged from before).
          await selectRow("s:2");
          document.querySelector<HTMLInputElement>("input.issue-filter")!.focus();
          await userKey("Escape");
          expect(option("s:2")!.getAttribute("aria-selected")).toBe("true");
          onclose.mockClear();
          option("s:2")!.closest<HTMLElement>(".issue-options")!.focus();
          await userKey("Escape");
          await expect.poll(() => option("s:2")!.getAttribute("aria-selected")).toBe("false");
          expect(onclose).not.toHaveBeenCalled();

          // Nothing selected: Esc falls through and closes the dialog as before.
          await userKey("Escape");
          expect(onclose).toHaveBeenCalledTimes(1);
        } finally {
          trap.destroy();
        }
      } finally {
        window.removeEventListener("keydown", onWindowKey);
      }
    });
    it("Esc after picking an epic from the overview returns there (focus moves to the list)", async () => {
      const onclose = vi.fn();
      seed([plain(1, { title: "Epic parent" }), plain(2)], [summary(1)]);
      mockEpic.mockResolvedValue({
        repoPath: "/repo",
        parentIssueNumber: 1,
        parentTitle: "Epic 1",
        source: "native",
        children: [childOf(9)],
        warnings: [],
        run: { repoPath: "/repo", parentIssueNumber: 1, mode: "auto", status: "idle" },
      });
      const { container } = await render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      const trap = dialog(container.firstElementChild as HTMLElement, { onclose });
      try {
        const row = () =>
          document.querySelector<HTMLElement>(".detail-col .overview [data-epic-row]");
        await expect.poll(() => row()).not.toBeNull();
        await page.elementLocator(row()!).click();
        await expect.poll(() => option("e:1")?.getAttribute("aria-selected")).toBe("true");
        // The clicked overview button unmounted; focus must not have fallen to <body>.
        await expect
          .poll(() => document.activeElement?.classList.contains("issue-options"))
          .toBe(true);
        await userKey("Escape");
        await expect.poll(() => document.querySelector(".detail-col .overview")).not.toBeNull();
        expect(onclose).not.toHaveBeenCalled();
      } finally {
        trap.destroy();
      }
    });
  });

  it("the task box starts a task with the changed run settings and keeps quick steers", async () => {
    const onnewtask = vi.fn();
    const onquick = vi.fn();
    const previousSteers = steers.list;
    steers.list = [{ id: "qa", label: "QA", text: "Run QA", inSteerBar: false, onIssues: true }];
    try {
      seed([plain(42)]);
      render(IssuesPanel, { repoPath: "/repo", onnewtask, onquick });
      await selectRow("s:42");

      const box = () => document.querySelector<HTMLElement>(".task-box")!;
      await expect.poll(() => document.querySelector(".task-box")).not.toBeNull();
      box().querySelector<HTMLButtonElement>(".task-btn")!.click();
      expect(onnewtask).toHaveBeenLastCalledWith(expect.objectContaining({ number: 42 }), {});

      const [, modelSelect] = box().querySelectorAll<HTMLSelectElement>("select");
      modelSelect.value = "sonnet";
      modelSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await expect.poll(() => modelSelect.value).toBe("sonnet");
      box().querySelector<HTMLButtonElement>(".task-btn")!.click();
      expect(onnewtask).toHaveBeenLastCalledWith(
        expect.objectContaining({ number: 42 }),
        expect.objectContaining({ agentProvider: "claude", model: "sonnet" }),
      );

      box().querySelector<HTMLButtonElement>(".quick-btn")!.click();
      expect(onquick).toHaveBeenCalledWith(
        expect.objectContaining({ number: 42 }),
        expect.objectContaining({ id: "qa" }),
      );
    } finally {
      steers.list = previousSteers;
    }
  });

  describe("a running issue in the task box and list", () => {
    const box = () => document.querySelector<HTMLElement>(".task-box");
    const chip = () => box()?.querySelector<HTMLElement>(".task-state");
    const openBtn = () => box()?.querySelector<HTMLButtonElement>(".open-session");
    const dot = (key: string) => option(key)?.querySelector<HTMLElement>(".dot-running") ?? null;

    it("follows a live session the moment it appears, without a list refresh", async () => {
      const onopensession = vi.fn();
      const live = reactiveRecord<Session>({});
      seed([plain(42), plain(43)]);
      render(IssuesPanel, {
        repoPath: "/repo",
        onnewtask: noop,
        onopensession,
        issueSession: (rp: string, n: number) => live[`${rp}#${n}`] ?? null,
      });
      await selectRow("s:42");
      await expect.poll(() => chip()?.textContent).toBe(m.issuetask_state_not_started());
      expect(openBtn()).toBeNull();
      expect(dot("s:42")).toBeNull();

      live["/repo#42"] = { id: "s42", desig: "TASK-42" } as Session;
      await expect.poll(() => chip()?.textContent).toBe(m.issuetask_state_claimed());
      expect(chip()!.classList.contains("claimed")).toBe(true);
      expect(option("s:42")?.querySelector(".meta")?.textContent).toContain(m.issuelist_running());
      expect(dot("s:43")).toBeNull();

      expect(openBtn()!.textContent).toBe(m.epic_run_open_session());
      openBtn()!.click();
      expect(onopensession).toHaveBeenCalledWith("s42");
    });

    it("shows the claim label as running, with nothing to open", async () => {
      seed([plain(42, { labels: [ACTIVE_LABEL] })]);
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, onopensession: noop });
      await selectRow("s:42");
      await expect.poll(() => chip()?.textContent).toBe(m.issuetask_state_claimed());
      expect(dot("s:42")).not.toBeNull();
      expect(openBtn()).toBeNull();
    });
  });

  it("lists a sub-issue only under its epic, never among the singles", async () => {
    seed(
      [plain(1, { title: "Epic parent" }), plain(9, { title: "Sub issue" }), plain(3)],
      [summary(1)],
      [9],
    );
    mockEpic.mockResolvedValue({
      repoPath: "/repo",
      parentIssueNumber: 1,
      parentTitle: "Epic 1",
      source: "native",
      children: [childOf(9, "Sub issue")],
      warnings: [],
      run: { repoPath: "/repo", parentIssueNumber: 1, mode: "auto", status: "idle" },
    });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => option("c:1:9")).not.toBeNull();
    expect(option("s:9")).toBeNull();
    expect(document.querySelectorAll(".single-row")).toHaveLength(1);
    expect(document.body.textContent?.match(/Sub issue/g)).toHaveLength(1);
    expect(document.querySelector(".section-heading")?.textContent).toBe(
      m.issuespanel_singles_heading(),
    );

    // A child entry reads its own description (rendered).
    await selectRow("c:1:9");
    await expect
      .poll(() => document.querySelector(".issue-detail .md-body strong")?.textContent)
      .toBe("body");
    expect(document.querySelector(".issue-detail .epic-tag")?.textContent).toBe(
      m.issuedetail_back_to_epic({ parent: 1 }),
    );
    expect(document.querySelector(".task-box")).toBeNull();
  });

  it("an epic shows its controls in the run area; Import + Diagnose sit in its ⋯ menu", async () => {
    seed([plain(5, { title: "Markdown epic", body: "- [ ] #6" })], [summary(5, "markdown")]);
    mockEpic.mockResolvedValue({
      repoPath: "/repo",
      parentIssueNumber: 5,
      parentTitle: "Markdown epic",
      source: "markdown",
      children: [childOf(6)],
      warnings: [],
      run: { repoPath: "/repo", parentIssueNumber: 5, mode: "auto", status: "idle" },
    });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await selectRow("e:5");

    const detail = () => document.querySelector<HTMLElement>(".issue-detail")!;
    await expect.poll(() => document.querySelector(".issue-detail .epic")).not.toBeNull();
    // The run area (#2620) sits between the head and the children and holds every control.
    const region = detail().querySelector<HTMLElement>("[data-epic-run]")!;
    const text = region.textContent ?? "";
    for (const label of [m.epic_start(), m.epic_mode_auto(), m.epic_provider_label()]) {
      expect(text).toContain(label);
    }
    expect(region.compareDocumentPosition(detail().querySelector(".epic")!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(document.querySelector(".task-box")).toBeNull();
    // Import + Diagnose live in the ⋯'s menu — the shared epic menu — not in EpicPanel's head.
    const epicHead = detail().querySelector(".epic-head")!;
    expect(epicHead.textContent).not.toContain(m.epic_import());
    expect(epicHead.textContent).not.toContain(m.epic_diag_open());
    detail().querySelector<HTMLButtonElement>(".more-btn")!.click();
    await expect.poll(() => document.querySelector(".ctx-menu")).not.toBeNull();
    const items = [...document.querySelectorAll(".ctx-menu [role^=menuitem] .cm-label")].map((el) =>
      el.textContent?.trim(),
    );
    expect(items).toContain(m.epic_import());
    expect(items).toContain(m.epic_diag_open());
  });

  // The issue's acceptance scenario (#2620): maxAuto = 1, epic B (#20) leads and waits for the
  // slot, epic A's (#10) child #11 holds it.
  it("roles: 'leads' on B, 'winding down' on A, the slot line, and the holding child", async () => {
    seed(
      [plain(10, { title: "Epic A" }), plain(20, { title: "Epic B" })],
      [summary(10), summary(20)],
    );
    mockEpic.mockImplementation((repoPath: string, parentIssueNumber: number) =>
      Promise.resolve({
        repoPath,
        parentIssueNumber,
        parentTitle: `Epic ${parentIssueNumber}`,
        source: "native",
        children:
          parentIssueNumber === 10
            ? [{ ...childOf(11, "Child of A"), state: "running" as const }]
            : [childOf(21, "First of B")],
        warnings: [],
        run: {
          repoPath,
          parentIssueNumber,
          mode: "auto",
          status: parentIssueNumber === 20 ? "running" : "idle",
        },
      }),
    );
    const onopenautomation = vi.fn();
    render(IssuesPanel, {
      repoPath: "/repo",
      onnewtask: noop,
      onopenautomation,
      drain: {
        repoPath: "/repo",
        enabled: true,
        paused: false,
        reason: "cap",
        detail: null,
        queued: 1,
        inFlight: 1,
        max: 1,
        epicParent: 20,
        runSummary: {
          leadingEpic: 20,
          windingDown: [{ epic: 10, inFlight: [11] }],
          slots: {
            used: 1,
            max: 1,
            holders: [{ sessionId: "s11", desig: "TASK-11", issueNumber: 11, epicParent: 10 }],
          },
          next: [21],
          after: [],
        },
      },
    });

    await expect.poll(() => option("e:20")?.textContent).toContain(m.epic_role_leading());
    expect(option("e:10")?.textContent).toContain(m.epic_role_winding());
    await expect.element(page.getByText(m.issuespanel_epics_one_leads())).toBeInTheDocument();
    // The list heading shows the bare "used/max" with −/+ (#2950); the way into Automation is
    // the overview's "Change" beside the slot value.
    const slots = document.querySelector<HTMLElement>(".epics-heading .count")!;
    expect(slots.textContent).toBe("1/1");
    expect(slots.getAttribute("aria-label")).toBe(m.issuespanel_slots_aria({ used: 1, max: 1 }));
    expect(
      document.querySelector(`.epics-heading [role=group][aria-label="${m.slotstepper_label()}"]`),
    ).not.toBeNull();
    // Nothing selected yet: the repo overview names the leading epic (#2622).
    await expect
      .poll(() => document.querySelector("[data-repo-run] .run-state")?.textContent)
      .toContain(m.repooverview_leading({ epic: 20, state: m.epic_run_state_waiting_slot() }));
    await page.getByRole("button", { name: m.repooverview_change(), exact: true }).click();
    expect(onopenautomation).toHaveBeenCalled();

    // The leader B (#20) heads the list, ahead of the winding-down A (#10), and is expanded by
    // default (topmost epic). Opened, A's running child holds the slot.
    await expect.poll(() => option("c:20:21")).toBeTruthy();
    expect(option("e:20")!.compareDocumentPosition(option("e:10")!)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    option("e:10")!.querySelector<HTMLButtonElement>(".epic-toggle")!.click();
    await expect
      .poll(() => option("c:10:11")?.textContent)
      .toContain(m.epic_slot_held({ index: 1, max: 1 }));

    await selectRow("e:20");
    await expect
      .poll(() => document.querySelector("[data-epic-run]")?.textContent)
      .toContain(m.epic_run_state_waiting_slot());
    const region = document.querySelector("[data-epic-run]")!.textContent ?? "";
    expect(region).toContain("Child of A");
    expect(region).toContain("#21 First of B");
  });

  it("roles: an epic in the queue (#2624) reads 'queued' with its place", async () => {
    seed(
      [
        plain(50, { title: "Epic E" }),
        plain(20, { title: "Epic B" }),
        plain(30, { title: "Epic C" }),
        plain(40, { title: "Epic D" }),
      ],
      [summary(50), summary(20), summary(30), summary(40)],
    );
    mockEpic.mockImplementation((repoPath: string, parentIssueNumber: number) =>
      Promise.resolve({
        repoPath,
        parentIssueNumber,
        parentTitle: `Epic ${parentIssueNumber}`,
        source: "native",
        children: [childOf(parentIssueNumber + 1)],
        warnings: [],
        run: { repoPath, parentIssueNumber, mode: "auto", status: "idle" },
      }),
    );
    render(IssuesPanel, {
      repoPath: "/repo",
      onnewtask: noop,
      drain: {
        repoPath: "/repo",
        enabled: true,
        paused: false,
        reason: null,
        detail: null,
        queued: 0,
        inFlight: 0,
        max: 1,
        epicParent: 20,
        runSummary: {
          leadingEpic: 20,
          windingDown: [],
          slots: { used: 0, max: 1, holders: [] },
          next: [],
          after: [],
          queued: [40, 30],
        },
      },
    });

    await expect.poll(() => option("e:20")?.textContent).toContain(m.epic_role_leading());
    expect(option("e:40")?.textContent).toContain(m.epic_role_queued({ position: 1 }));
    expect(option("e:30")?.textContent).toContain(m.epic_role_queued({ position: 2 }));

    // The run leads the list in run order under its heading, the rail shows each queued epic's
    // place, and the epic outside the run follows under its own heading.
    const epicIds = [...document.querySelectorAll(".epic-row")].map((el) => el.id);
    expect(epicIds).toEqual([
      "issue-opt-e:20",
      "issue-opt-e:40",
      "issue-opt-e:30",
      "issue-opt-e:50",
    ]);
    expect(document.querySelector(".run-heading")?.textContent).toContain(
      m.issuespanel_epics_run_heading(),
    );
    expect([...document.querySelectorAll(".node-queued")].map((n) => n.textContent)).toEqual([
      "1",
      "2",
    ]);
    expect(option("e:50")?.closest(".rail-row")).toBeNull();
    expect(
      [...document.querySelectorAll(".section-heading")].some((h) =>
        h.textContent?.includes(`${m.issuespanel_epics_rest_heading()} · 1`),
      ),
    ).toBe(true);
  });

  it("a click on the flow graph (#2621) opens the epic in the list and selects the child", async () => {
    seed(
      [plain(10, { title: "Epic A" }), plain(20, { title: "Epic B" })],
      [summary(10), summary(20)],
    );
    mockEpic.mockImplementation((repoPath: string, parentIssueNumber: number) =>
      Promise.resolve({
        repoPath,
        parentIssueNumber,
        parentTitle: `Epic ${parentIssueNumber}`,
        source: "native",
        children:
          parentIssueNumber === 10
            ? [childOf(11)]
            : [childOf(21, "First of B"), { ...childOf(22, "Second of B"), blockedBy: [21] }],
        warnings: [],
        run: { repoPath, parentIssueNumber, mode: "auto", status: "idle" },
      }),
    );
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    // A (#10) is the default-expanded epic; B's children aren't listed until B opens.
    await expect.poll(() => option("c:10:11")).not.toBeNull();
    await selectRow("e:20");
    expect(option("c:20:22")).toBeNull();

    const flow = page.getByRole("region", { name: m.epicflow_title() });
    await flow.getByRole("button", { name: /#22/ }).click();

    await expect.poll(() => option("c:20:22")?.getAttribute("aria-selected")).toBe("true");
    await expect
      .poll(() => document.querySelector(".issue-detail .epic-tag")?.textContent)
      .toBe(m.issuedetail_back_to_epic({ parent: 20 }));
    expect(document.querySelector(".issue-detail")?.textContent).toContain("Second of B");
  });

  it("a not-started child shows its standing in the epic, jumps back and starts anyway (#2622)", async () => {
    const onnewtask = vi.fn();
    seed([plain(20, { title: "Epic B" })], [summary(20)]);
    mockEpic.mockImplementation((repoPath: string, parentIssueNumber: number) =>
      Promise.resolve({
        repoPath,
        parentIssueNumber,
        parentTitle: `Epic ${parentIssueNumber}`,
        source: "native",
        children: [childOf(21, "First of B"), { ...childOf(22, "Second of B"), blockedBy: [21] }],
        warnings: [],
        run: { repoPath, parentIssueNumber, mode: "auto", status: "idle" },
      }),
    );
    render(IssuesPanel, { repoPath: "/repo", onnewtask });

    await selectRow("c:20:22");
    const region = () => document.querySelector<HTMLElement>(".issue-detail [data-child-run]");
    await expect
      .poll(() => region()?.textContent)
      .toContain(m.childrun_waiting_on({ deps: "#21" }));
    expect(region()!.textContent).toContain(m.childrun_step_needs());
    await expect
      .poll(() => document.querySelector(".issue-detail .md-body strong")?.textContent)
      .toBe("body");

    await page.getByRole("button", { name: m.childrun_start_anyway() }).click();
    expect(onnewtask).toHaveBeenCalledWith(
      expect.objectContaining({ number: 22, title: "Second of B", blockedBy: [21] }),
    );

    await page
      .getByRole("button", { name: m.issuedetail_back_to_epic_aria({ parent: 20 }) })
      .click();
    await expect.poll(() => option("e:20")?.getAttribute("aria-selected")).toBe("true");
    await expect.poll(() => document.querySelector("[data-epic-run]")).not.toBeNull();
  });

  it("mobile: the detail opens as a second level and Back returns to the list", async () => {
    seed([plain(42, { body: "**hi**" })]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, mobile: true });

    await expect.poll(() => option("s:42")).not.toBeNull();
    expect(document.querySelector(".detail-col")).toBeNull();
    await selectRow("s:42");
    await expect.poll(() => document.querySelector(".detail-col.overlay")).not.toBeNull();
    await expect.element(page.getByText("hi", { exact: true })).toBeInTheDocument();
    document.querySelector<HTMLButtonElement>(".back-btn")!.click();
    await expect.poll(() => document.querySelector(".detail-col")).toBeNull();
    expect(option("s:42")?.getAttribute("aria-selected")).toBe("false");
  });

  describe("mobile: swipe right back to the list (iOS parity)", () => {
    // Synthetic touches: the component reads only clientX/clientY from `touches`. Each one
    // lands 500ms after the last, so back-to-back dispatches never read as a flick.
    let clock = 0;
    function fakeTouch(type: string, x: number, y: number): Event {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, "touches", {
        value: type === "touchend" ? [] : [{ clientX: x, clientY: y }],
        configurable: true,
      });
      Object.defineProperty(e, "timeStamp", { value: (clock += 500), configurable: true });
      return e;
    }
    function drag(el: Element, from: [number, number], to: [number, number]) {
      el.dispatchEvent(fakeTouch("touchstart", ...from));
      el.dispatchEvent(fakeTouch("touchmove", ...to));
      el.dispatchEvent(fakeTouch("touchend", ...to));
    }
    async function openDetail() {
      await page.viewport(390, 844);
      seed([plain(42, { body: "**hi**" })]);
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, mobile: true });
      await selectRow("s:42");
      await expect.poll(() => document.querySelector(".detail-col.overlay")).not.toBeNull();
      return document.querySelector<HTMLElement>(".detail-col.overlay")!;
    }
    const detailOpen = () => document.querySelector(".detail-col") != null;

    it("a rightward drag returns to the list", async () => {
      const col = await openDetail();
      drag(col, [10, 300], [300, 300]);
      await expect.poll(detailOpen).toBe(false);
      expect(option("s:42")?.getAttribute("aria-selected")).toBe("false");
    });

    it("the detail follows the finger mid-drag", async () => {
      const col = await openDetail();
      col.dispatchEvent(fakeTouch("touchstart", 10, 300));
      col.dispatchEvent(fakeTouch("touchmove", 60, 300));
      await expect.poll(() => col.style.transform).toBe("translateX(50px)");
      col.dispatchEvent(fakeTouch("touchend", 60, 300));
      await expect.poll(() => col.style.transform).toBe("");
      expect(detailOpen()).toBe(true);
    });

    it("short, leftward and vertical drags keep the detail open", async () => {
      const col = await openDetail();
      drag(col, [10, 300], [40, 300]);
      drag(col, [300, 300], [10, 300]);
      drag(col, [100, 100], [110, 500]);
      await new Promise((r) => setTimeout(r, 50));
      expect(detailOpen()).toBe(true);
    });

    it("ignores drags starting in a text field or a horizontal scroller", async () => {
      const col = await openDetail();
      const field = document.createElement("textarea");
      const scroller = document.createElement("div");
      scroller.style.cssText = "width:100px;overflow-x:auto";
      scroller.innerHTML = '<div style="width:1000px;height:20px"></div>';
      col.append(field, scroller);
      drag(field, [10, 300], [300, 300]);
      drag(scroller.firstElementChild!, [10, 300], [300, 300]);
      await new Promise((r) => setTimeout(r, 50));
      expect(detailOpen()).toBe(true);
    });
  });
});

describe("IssuesPanel epic badge", () => {
  function issue(number: number, title: string): Issue {
    return {
      number,
      title,
      url: `https://example.com/issues/${number}`,
      labels: [],
      body: "",
      createdAt: 0,
      assignees: [],
    };
  }

  function epic(
    parentIssueNumber: number,
    merged: number,
    total: number,
    source: EpicSummary["source"],
  ): EpicSummary {
    return {
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      merged,
      total,
      status: "idle",
      source,
    };
  }

  function seed(
    issues: Issue[],
    epics: EpicSummary[] = [],
    slug = "owner/repo",
    subIssues: number[] = [],
  ) {
    mockListIssues.mockResolvedValue({ slug, webUrl: null, issues, viewer: null });
    mockGetEpics.mockResolvedValue({ epics, subIssues });
  }

  function liveEpic(
    parentIssueNumber: number,
    states: Epic["children"][number]["state"][],
    source: Epic["source"] = "native",
  ): Epic {
    return {
      repoPath: "/repo",
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      source,
      children: states.map((state, i) => ({
        number: 100 + i,
        title: `Child ${100 + i}`,
        url: `https://example.com/issues/${100 + i}`,
        order: i,
        body: "",
        blockedBy: [],
        state,
        sessionId: null,
        prNumber: null,
        issueClosed: state === "merged",
        claimed: false,
      })),
      warnings: [],
      run: { repoPath: "/repo", parentIssueNumber, mode: "auto", status: "idle" },
    };
  }

  it("renders the epic header's merged/total with one progress segment per child", async () => {
    seed([issue(10, "Parent issue")], [epic(10, 1, 3, "native")]);
    mockEpic.mockResolvedValue(liveEpic(10, ["merged", "running", "running"], "native"));
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => epicCount(10)).toBe("1/3");
    const segs = option("e:10")!.querySelectorAll(".seg");
    expect([...segs].map((el) => el.getAttribute("data-tone"))).toEqual([
      "merged",
      "running",
      "running",
    ]);
  });

  it("falls back to the summary count for an epic whose record isn't loaded", async () => {
    seed(
      [issue(20, "First epic"), issue(21, "Second epic")],
      [epic(20, 0, 1, "markdown"), epic(21, 2, 4, "markdown")],
    );
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    // Only the first epic auto-expands (and fetches); the second shows its summary.
    await expect.poll(() => epicCount(21)).toBe("2/4");
    expect(option("e:21")!.querySelectorAll('.seg[data-tone="merged"]')).toHaveLength(2);
  });

  it("prefers the live epic's authoritative count over a stale markdown summary", async () => {
    // The list summary is markdown-first and goes stale after an epic is restructured
    // (e.g. "0/6"); the live/native record is authoritative ("3/6").
    seed([issue(60, "Epic parent")], [epic(60, 0, 6, "markdown")]); // stale summary → 0/6
    render(IssuesPanel, {
      repoPath: "/repo",
      onnewtask: noop,
      epics: {
        "/repo#60": liveEpic(60, ["merged", "merged", "merged", "running", "running", "running"]),
      },
    });

    await expect.poll(() => epicCount(60)).toBe("3/6");
  });

  it("offers the task box only for a single issue, never for an epic", async () => {
    const steer: Steer = {
      id: "qa",
      label: "QA",
      text: "Run QA on this issue",
      inSteerBar: false,
      onIssues: true,
    };
    const prev = steers.list;
    steers.list = [steer];
    try {
      seed([issue(30, "Epic parent"), issue(31, "Plain issue")], [epic(30, 1, 2, "markdown")]);
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, onquick: noop });

      await selectRow("e:30");
      await expect.poll(() => document.querySelector(".issue-detail")).not.toBeNull();
      expect(document.querySelector(".task-box")).toBeNull();
      expect(document.querySelector(".quick-btn")).toBeNull();

      await selectRow("s:31");
      await expect.poll(() => document.querySelector(".task-box")).not.toBeNull();
      const quick = document.querySelector<HTMLButtonElement>(".quick-btn")!;
      expect(quick.getAttribute("aria-label")).toBe(
        m.issuespanel_action_aria({ label: steer.label }),
      );
      expect(quick.getAttribute("title")).toBe(steer.text);
    } finally {
      steers.list = prev;
    }
  });

  describe("a running child's task ID", () => {
    const host = { instanceId: "i-mac", name: "macbook" } as Session["host"];
    // #100 runs on another machine (mirrored session in the store), #101 runs here but its
    // session isn't loaded, #102 is merged with a stale session ID.
    function record(): Epic {
      const e = liveEpic(10, ["running", "running", "merged"]);
      e.children[0] = {
        ...e.children[0],
        elsewhere: { host: host!, sessionId: "remote-100", prNumber: null },
      };
      e.children[1] = { ...e.children[1], sessionId: "gone" };
      e.children[2] = { ...e.children[2], sessionId: "local-102" };
      return e;
    }
    const sessions: Record<string, Session> = {
      "remote-100": { id: "remote-100", desig: "TASK-42", host } as Session,
      "local-102": { id: "local-102", desig: "TASK-07" } as Session,
    };
    const sessionInfo = (id: string) => (sessions[id] ? { session: sessions[id] } : null);
    const jump = (key: string) => option(key)?.querySelector<HTMLButtonElement>("button") ?? null;

    it("jumps into the session from the list row without changing the selection", async () => {
      const onopensession = vi.fn();
      seed([issue(10, "Epic parent")], [epic(10, 1, 3, "native")]);
      mockEpic.mockResolvedValue(record());
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, onopensession, sessionInfo });

      await expect.poll(() => jump("c:10:100")).not.toBeNull();
      const chip = jump("c:10:100")!;
      expect(chip.textContent).toContain("TASK-42");
      expect(chip.getAttribute("aria-label")).toBe(
        m.childrun_open_session_desig({ desig: "macbook · TASK-42" }),
      );
      expect(chip.tabIndex).toBe(-1);
      expect(jump("c:10:101")).toBeNull();
      expect(jump("c:10:102")).toBeNull();
      expect(option("c:10:102")!.textContent).not.toContain("TASK-07");

      const selectedBefore = document.querySelector('[aria-selected="true"]')?.id ?? null;
      chip.click();
      expect(onopensession).toHaveBeenCalledWith("remote-100");
      expect(option("c:10:100")!.getAttribute("aria-selected")).not.toBe("true");
      expect(document.querySelector('[aria-selected="true"]')?.id ?? null).toBe(selectedBefore);
    });

    it("shows the task ID as plain text on a phone", async () => {
      seed([issue(10, "Epic parent")], [epic(10, 1, 3, "native")]);
      mockEpic.mockResolvedValue(record());
      render(IssuesPanel, {
        repoPath: "/repo",
        onnewtask: noop,
        mobile: true,
        onopensession: noop,
        sessionInfo,
      });

      await expect.poll(() => option("c:10:100")?.textContent).toContain("TASK-42");
      expect(jump("c:10:100")).toBeNull();
    });
  });
});

describe("IssuesPanel blocked badge", () => {
  function issue(number: number, title: string, blockedBy?: number[]): Issue {
    return {
      number,
      title,
      url: `https://example.com/issues/${number}`,
      labels: [],
      body: "",
      createdAt: 0,
      assignees: [],
      ...(blockedBy ? { blockedBy } : {}),
    };
  }

  function epic(
    parentIssueNumber: number,
    merged: number,
    total: number,
    source: EpicSummary["source"],
  ): EpicSummary {
    return {
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      merged,
      total,
      status: "idle",
      source,
    };
  }

  function seed(issues: Issue[], epics: EpicSummary[] = []) {
    mockListIssues.mockResolvedValue({ slug: "owner/repo", webUrl: null, issues, viewer: null });
    mockGetEpics.mockResolvedValue({ epics, subIssues: [] });
  }

  it("renders a blocked-on badge when the issue has open blockers", async () => {
    seed([issue(70, "Blocked issue", [1642])]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await selectRow("s:70");

    const expectedText = m.issuerow_blocked_on({ deps: "#1642" });
    await expect.element(page.getByText(expectedText)).toBeInTheDocument();
    const chip = document.querySelector(".blocked-chip");
    expect(chip).not.toBeNull();
    expect(chip!.textContent?.trim()).toBe(expectedText);
  });

  it("renders no blocked chip when the issue has no blockers", async () => {
    seed([issue(71, "Unblocked issue")]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await selectRow("s:71");

    await expect.poll(() => document.querySelector(".issue-detail")).toBeTruthy();
    expect(document.querySelector(".blocked-chip")).toBeNull();
  });

  it("does not render the standalone blocked chip on an epic-parent row", async () => {
    seed([issue(72, "Epic parent", [1642])], [epic(72, 1, 3, "markdown")]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await selectRow("e:72");

    await expect.poll(() => document.querySelector(".issue-detail")).toBeTruthy();
    expect(document.querySelector(".blocked-chip")).toBeNull();
  });

  it("renders the in-flight pill on an epic others are working (#1616)", async () => {
    seed(
      [issue(80, "Operator language")],
      [
        {
          parentIssueNumber: 80,
          parentTitle: "Operator language",
          merged: 0,
          total: 5,
          status: "idle",
          source: "markdown",
          inFlight: 5,
          inFlightBy: ["scoop"],
          assignedOthers: [],
          authoredByOther: "scoop",
        },
      ],
    );
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await selectRow("e:80");

    await expect.poll(() => document.querySelector(".others-pill")).toBeTruthy();
    expect(document.querySelector(".others-pill")!.textContent).toContain(
      m.issuerow_epic_inflight_pill({ count: 5, who: "scoop" }),
    );
  });

  it("renders an authored pill for a fresh epic set up by someone else", async () => {
    seed(
      [issue(82, "Fresh epic")],
      [
        {
          parentIssueNumber: 82,
          parentTitle: "Fresh epic",
          merged: 0,
          total: 3,
          status: "idle",
          source: "markdown",
          inFlight: 0,
          inFlightBy: [],
          assignedOthers: [],
          authoredByOther: "scoop",
        },
      ],
    );
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await selectRow("e:82");

    await expect.poll(() => document.querySelector(".others-pill")).toBeTruthy();
    expect(document.querySelector(".others-pill")!.textContent).toContain(
      m.issuerow_epic_authored_pill({ who: "scoop" }),
    );
  });

  it("renders no pill when the epic isn't flagged for others", async () => {
    seed([issue(81, "My own epic")], [epic(81, 0, 3, "markdown")]);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await selectRow("e:81");

    await expect.poll(() => document.querySelector(".issue-detail")).toBeTruthy();
    expect(document.querySelector(".others-pill")).toBeNull();
  });
});

describe("IssuesPanel expandEpic", () => {
  function issue(number: number, title = `Issue ${number}`): Issue {
    return {
      number,
      title,
      body: "",
      url: `https://example.com/i/${number}`,
      labels: [],
      createdAt: 0,
      assignees: [],
    };
  }

  function summary(parentIssueNumber: number): EpicSummary {
    return {
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      total: 3,
      merged: 1,
      status: "idle",
      source: "native",
    };
  }

  function epic(parentIssueNumber: number): Epic {
    return {
      repoPath: "/repo",
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      source: "native",
      children: [],
      warnings: [],
      run: { repoPath: "/repo", parentIssueNumber, mode: "auto", status: "idle" },
    };
  }

  it.each([false, true])(
    "retains the targeted epic through a listing error (rate limited: %s)",
    async (limited) => {
      const response = { slug: "acme/repo", webUrl: null, issues: [issue(327)], viewer: null };
      mockIssues
        .mockResolvedValueOnce({
          ...response,
          issues: [],
          error: "fetch_failed",
          attempts: limited ? [{ transport: "rest", reason: "rate_limit", detail: "" }] : [],
        })
        .mockResolvedValue(response);
      mockEpics.mockResolvedValue({ epics: [summary(327)], subIssues: [] });
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, expandEpic: 327 });
      await expect
        .element(page.getByText(m.notice_epic_load_failed({ repo: "/repo", number: 327 })))
        .toBeVisible();
      await page
        .getByRole("button", {
          name: limited ? m.issues_ratelimit_retry_now() : m.common_retry(),
          exact: true,
        })
        .click();
      await expect
        .poll(() => document.querySelector(".epic-toggle")?.getAttribute("aria-expanded"))
        .toBe("true");
    },
  );

  it("auto-expands the targeted epic's badge (aria-expanded=true)", async () => {
    mockIssues.mockResolvedValue({
      slug: "acme/repo",
      webUrl: null,
      issues: [issue(327), issue(400)],
      viewer: null,
    });
    mockEpics.mockResolvedValue({ epics: [summary(327)], subIssues: [] });
    mockEpic.mockResolvedValue(epic(327));

    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, expandEpic: 327 });

    // Wait for the epic badge to render, then for it to become expanded.
    await expect.poll(() => document.querySelector(".epic-toggle")).toBeTruthy();
    await expect
      .poll(() => document.querySelector(".epic-toggle")?.getAttribute("aria-expanded"))
      .toBe("true");

    // The one-shot getEpic fetch fired for the target.
    expect(mockEpic).toHaveBeenCalledWith("/repo", 327);
  });

  // Cheap regression guard for the open-epic group container (#1808): the wrapper
  // only reads as one bounded unit while `epic-open` is on it. This asserts the hook
  // exists and tracks the toggle — it does NOT prove the visual result, which rests
  // on the design tokens and review.
  it("marks the epic row expanded only while the epic is expanded", async () => {
    mockIssues.mockResolvedValue({
      slug: "acme/repo",
      webUrl: null,
      issues: [issue(327), issue(400)],
      viewer: null,
    });
    mockEpics.mockResolvedValue({ epics: [summary(327)], subIssues: [] });
    mockEpic.mockResolvedValue(epic(327));

    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, expandEpic: 327 });

    const row = () => option("e:327");
    await expect.poll(() => row()).toBeTruthy();

    // Expanded (auto-expand targeted it) — and the jump selected the epic, too.
    await expect.poll(() => row()?.classList.contains("expanded")).toBe(true);
    expect(row()?.getAttribute("aria-selected")).toBe("true");

    // Collapsed via the chevron: the row stays an (unexpanded) epic row.
    (document.querySelector(".epic-toggle") as HTMLButtonElement).click();
    await expect.poll(() => row()?.classList.contains("expanded")).toBe(false);
    expect(row()?.classList.contains("epic-row")).toBe(true);
  });

  it("lets the user collapse the targeted epic — it does NOT spring back open", async () => {
    mockIssues.mockResolvedValue({
      slug: "acme/repo",
      webUrl: null,
      issues: [issue(327), issue(400)],
      viewer: null,
    });
    mockEpics.mockResolvedValue({ epics: [summary(327)], subIssues: [] });
    mockEpic.mockResolvedValue(epic(327));

    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, expandEpic: 327 });

    // Wait for the targeted auto-expand to land.
    await expect.poll(() => document.querySelector(".epic-toggle")).toBeTruthy();
    await expect
      .poll(() => document.querySelector(".epic-toggle")?.getAttribute("aria-expanded"))
      .toBe("true");

    // User clicks the badge to collapse it.
    (document.querySelector(".epic-toggle") as HTMLButtonElement).click();

    // It collapses and STAYS collapsed — the effect must not re-expand it.
    await expect
      .poll(() => document.querySelector(".epic-toggle")?.getAttribute("aria-expanded"))
      .toBe("false");
    // Give the effect a chance to (incorrectly) re-fire; assert it stayed collapsed.
    await new Promise((r) => setTimeout(r, 50));
    expect(document.querySelector(".epic-toggle")?.getAttribute("aria-expanded")).toBe("false");
  });

  it("auto-expands only the topmost epic when expandEpic is null", async () => {
    mockIssues.mockResolvedValue({
      slug: "acme/repo",
      webUrl: null,
      issues: [issue(400), issue(327)],
      viewer: null,
    });
    mockEpics.mockResolvedValue({ epics: [summary(400), summary(327)], subIssues: [] });
    mockEpic.mockResolvedValue(epic(400));

    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, expandEpic: null });

    await expect.poll(() => document.querySelectorAll(".epic-toggle").length).toBe(2);
    const badges = [...document.querySelectorAll(".epic-toggle")];
    await expect.poll(() => badges[0]?.getAttribute("aria-expanded")).toBe("true");
    expect(badges[1]?.getAttribute("aria-expanded")).toBe("false");
    expect(mockEpic).toHaveBeenCalledWith("/repo", 400);
  });

  it("waits for listIssues when getEpics settles first before default-expanding the topmost epic", async () => {
    let resolveIssues!: (r: Awaited<ReturnType<typeof listIssues>>) => void;
    let resolveEpics!: (r: Awaited<ReturnType<typeof getEpics>>) => void;
    mockIssues.mockReturnValue(new Promise((res) => (resolveIssues = res)));
    mockEpics.mockReturnValue(new Promise((res) => (resolveEpics = res)));

    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    resolveEpics({ epics: [summary(2), summary(1)], subIssues: [] });
    await new Promise((r) => setTimeout(r, 20));
    expect(document.querySelector(".epic-toggle")).toBeNull();
    expect(mockEpic).not.toHaveBeenCalled();

    resolveIssues({
      slug: "acme/repo",
      webUrl: null,
      issues: [issue(2), issue(1)],
      viewer: null,
    });

    await expect.poll(() => document.querySelectorAll(".epic-toggle").length).toBe(2);
    const badges = [...document.querySelectorAll(".epic-toggle")];
    await expect.poll(() => badges[0]?.getAttribute("aria-expanded")).toBe("true");
    expect(badges[1]?.getAttribute("aria-expanded")).toBe("false");
    expect(mockEpic).toHaveBeenCalledWith("/repo", 2);
  });

  it("expandEpic targeting a non-first epic suppresses default-opening the first epic", async () => {
    mockIssues.mockResolvedValue({
      slug: "acme/repo",
      webUrl: null,
      issues: [issue(1), issue(2)],
      viewer: null,
    });
    mockEpics.mockResolvedValue({ epics: [summary(1), summary(2)], subIssues: [] });
    mockEpic.mockResolvedValue(epic(2));

    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, expandEpic: 2 });

    await expect.poll(() => document.querySelectorAll(".epic-toggle").length).toBe(2);
    const badges = [...document.querySelectorAll(".epic-toggle")];
    await expect.poll(() => badges[1]?.getAttribute("aria-expanded")).toBe("true");
    expect(badges[0]?.getAttribute("aria-expanded")).toBe("false");
    expect(mockEpic).toHaveBeenCalledTimes(1);
    expect(mockEpic).toHaveBeenCalledWith("/repo", 2);
  });

  it("clicking an epic row selects it; only the chevron toggles expansion", async () => {
    mockIssues.mockResolvedValue({
      slug: "acme/repo",
      webUrl: null,
      issues: [issue(327)],
      viewer: null,
    });
    mockEpics.mockResolvedValue({ epics: [summary(327)], subIssues: [] });
    mockEpic.mockResolvedValue(epic(327));

    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect
      .poll(() => document.querySelector(".epic-toggle")?.getAttribute("aria-expanded"))
      .toBe("true");
    await selectRow("e:327");
    expect(document.querySelector(".epic-toggle")?.getAttribute("aria-expanded")).toBe("true");
    (document.querySelector(".epic-toggle") as HTMLButtonElement).click();
    await expect
      .poll(() => document.querySelector(".epic-toggle")?.getAttribute("aria-expanded"))
      .toBe("false");
    // The selection (and its detail) survives the collapse.
    expect(option("e:327")?.getAttribute("aria-selected")).toBe("true");
    await expect.poll(() => document.querySelector(".issue-detail .epic")).not.toBeNull();
  });

  it("selecting a collapsed epic fetches its record for the detail", async () => {
    mockIssues.mockResolvedValue({
      slug: "acme/repo",
      webUrl: null,
      issues: [issue(1), issue(2)],
      viewer: null,
    });
    mockEpics.mockResolvedValue({ epics: [summary(1), summary(2)], subIssues: [] });

    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await expect.poll(() => mockEpic.mock.calls.length).toBe(1); // default-expanded #1
    await selectRow("e:2");
    await expect.poll(() => mockEpic.mock.calls.length).toBe(2);
    expect(mockEpic).toHaveBeenLastCalledWith("/repo", 2);
    expect(option("e:2")?.classList.contains("expanded")).toBe(false);
    await expect.poll(() => document.querySelector(".issue-detail .epic")).not.toBeNull();
  });

  it("waits for getEpics to settle before scrolling, then lands on the sorted-first row", async () => {
    // Race guard: listIssues and getEpics resolve independently. The scroll must NOT fire
    // on the raw issue list (target still un-pinned, mid-list) — it must wait until
    // getEpics settles so sortEpicsFirst has floated the epic to visibleIssues[0], then
    // scroll THERE. Pin the shared filter singleton (a prior test may have left it dirty)
    // so both issues stay visible and 327 sorts first deterministically; viewer=null also
    // makes hideOthers fail open.
    const prev = {
      others: issuesFilter.hideOthers,
      active: issuesFilter.hideActive,
      sub: issuesFilter.hideSubIssues,
    };
    issuesFilter.set(false);
    issuesFilter.setActive(false);
    issuesFilter.setSubIssues(false);

    const scrollCalls: { id: string; firstRowId: string | undefined }[] = [];
    const origScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrollCalls.push({ id: this.id, firstRowId: document.querySelector(".issue-row")?.id });
    };

    let resolveIssues!: (r: Awaited<ReturnType<typeof listIssues>>) => void;
    let resolveEpics!: (r: Awaited<ReturnType<typeof getEpics>>) => void;
    mockIssues.mockReturnValue(new Promise((res) => (resolveIssues = res)));
    mockEpics.mockReturnValue(new Promise((res) => (resolveEpics = res)));
    mockEpic.mockResolvedValue(epic(327));

    try {
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, expandEpic: 327 });

      // Issues arrive FIRST, target NOT at position 0, epics still pending.
      resolveIssues({
        slug: "acme/repo",
        webUrl: null,
        issues: [issue(400), issue(327)],
        viewer: null,
      });
      await expect.poll(() => document.querySelectorAll(".issue-row").length).toBe(2);
      // getEpics has not settled → epicsSettled false → NO scroll yet (the bug scrolled here).
      expect(scrollCalls.length).toBe(0);

      // Epics settle: sortEpicsFirst pins 327 to the top and the scroll is released.
      resolveEpics({ epics: [summary(327)], subIssues: [] });
      await expect.poll(() => scrollCalls.length).toBe(1);
      // It scrolled the TARGET row, which is now the first row in the DOM (visibleIssues[0]).
      expect(scrollCalls[0].id).toBe("epic-issue-row-327");
      expect(scrollCalls[0].firstRowId).toBe("issue-opt-e:327");
    } finally {
      Element.prototype.scrollIntoView = origScroll;
      issuesFilter.set(prev.others);
      issuesFilter.setActive(prev.active);
      issuesFilter.setSubIssues(prev.sub);
    }
  });

  it("lands on a target epic even when the mine & unassigned filter would hide it", async () => {
    // hideOthers ON + the epic assigned to someone else would drop its row — but an
    // explicit EPIC-badge navigation must force it back in AND scroll to it.
    const prev = {
      others: issuesFilter.hideOthers,
      active: issuesFilter.hideActive,
      sub: issuesFilter.hideSubIssues,
    };
    issuesFilter.set(true); // hideOthers ON — the case under test
    issuesFilter.setActive(false);
    issuesFilter.setSubIssues(false);

    const scrolled: string[] = [];
    const origScroll = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };

    // 327 (target) is assigned to another user → hideOthers would filter it out.
    const target: Issue = { ...issue(327), assignees: ["someone-else"] };
    const mine: Issue = { ...issue(400), assignees: ["me"] };
    mockIssues.mockResolvedValue({
      slug: "acme/repo",
      webUrl: null,
      issues: [mine, target],
      viewer: "me",
    });
    mockEpics.mockResolvedValue({ epics: [summary(327)], subIssues: [] });
    mockEpic.mockResolvedValue(epic(327));

    try {
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, expandEpic: 327 });

      // The filtered-out epic row is force-included…
      await expect.poll(() => document.getElementById("epic-issue-row-327")).toBeTruthy();
      // …and the scroll actually fires on it (not just that the row renders).
      await expect.poll(() => scrolled).toContain("epic-issue-row-327");
    } finally {
      Element.prototype.scrollIntoView = origScroll;
      issuesFilter.set(prev.others);
      issuesFilter.setActive(prev.active);
      issuesFilter.setSubIssues(prev.sub);
    }
  });
});

describe("IssuesPanel mine & unassigned filter (#824)", () => {
  // The toggle store is a localStorage-backed singleton shared across tests;
  // reset it to the defaults (hideOthers on, hideActive off) before each case so
  // order can't leak state.
  beforeEach(() => {
    issuesFilter.set(true);
    issuesFilter.setActive(false);
  });
  afterEach(() => {
    issuesFilter.set(true);
    issuesFilter.setActive(false);
  });

  // Open the Filters popover by clicking the trigger button.
  const openPopover = () => {
    const trigger = document.querySelector<HTMLButtonElement>(".filter-bar button");
    trigger?.click();
  };

  // Find a checkbox in the open popover by its row label text.
  const checkboxByLabel = (label: string): HTMLInputElement | undefined => {
    const checkboxes = document.querySelectorAll<HTMLInputElement>(
      "[popover] input[type=checkbox]",
    );
    return [...checkboxes].find((cb) => {
      const row = cb.closest("label");
      return row?.textContent?.includes(label);
    });
  };
  // The default filter's scope choice (#3019) — the radio whose row label is exactly `label`.
  const scopeRadio = (label: string): HTMLInputElement | undefined =>
    [
      ...document.querySelectorAll<HTMLInputElement>(
        `[popover] [role=radiogroup][aria-label="${m.upnext_filter_scope_heading()}"] input`,
      ),
    ].find((r) => r.closest("label")?.querySelector(".row-label")?.textContent?.trim() === label);

  function withAssignees(number: number, title: string, assignees: string[]): Issue {
    return {
      number,
      title,
      body: "",
      url: `https://example.com/i/${number}`,
      labels: [],
      createdAt: 0,
      assignees,
    };
  }

  function seedMixed(viewer: string | null) {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      viewer,
      issues: [
        withAssignees(1, "Unassigned issue", []),
        withAssignees(2, "Mine issue", ["octocat"]),
        withAssignees(3, "Theirs issue", ["someone-else"]),
      ],
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
  }

  const titles = () =>
    [...document.querySelectorAll(".issue-title")].map((el) => el.textContent?.trim());

  it("hides others' issues by default and shows the Filters trigger when viewer is known", async () => {
    seedMixed("octocat");
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    // The Filters trigger button renders in the filter bar.
    await expect
      .poll(() => document.querySelector<HTMLButtonElement>(".filter-bar button"))
      .toBeTruthy();
    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(2);
    expect(titles()).toEqual(["Unassigned issue", "Mine issue"]);
    expect(titles()).not.toContain("Theirs issue");
  });

  it("toggling mine & unassigned off reveals every issue", async () => {
    seedMixed("octocat");
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(2);

    // Open popover then widen the scope to all issues.
    openPopover();
    await expect.poll(() => scopeRadio(m.upnext_filter_scope_all())).toBeTruthy();
    scopeRadio(m.upnext_filter_scope_all())!.click();

    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(3);
    expect(titles()).toContain("Theirs issue");
  });

  it("hides the mine row but still shows the Filters trigger when viewer is unknown (fail open)", async () => {
    seedMixed(null);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    // mine filter fails open (viewer unknown) → all 3 show; Filters trigger still renders.
    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(3);
    // The trigger button is always present (hide-in-progress row is viewer-agnostic).
    expect(document.querySelector(".filter-bar button")).not.toBeNull();

    // Open the popover and confirm mine row is absent but active row is present.
    openPopover();
    await expect
      .poll(() => document.querySelector("[popover] input[type=checkbox]"))
      .not.toBeNull();
    expect(scopeRadio(m.upnext_filter_scope_all())).toBeUndefined();
    expect(checkboxByLabel(m.issues_filter_active_label())).toBeTruthy();
  });

  // Assignee pill (#1694): names whoever else is assigned, under every scope. `.assigned-pill` is distinct from EpicOthersPill's `.others-pill`;
  // `.framed` = "assigned to X" (viewer known), `.neutral` = plain listing (viewer unknown).
  const assignedPills = () => document.querySelectorAll(".assigned-pill");
  const framedPills = () => document.querySelectorAll(".assigned-pill.framed");
  const neutralPills = () => document.querySelectorAll(".assigned-pill.neutral");
  const pillText = (els: NodeListOf<Element>) => [...els].map((el) => el.textContent ?? "");

  it("shows no assignee pill on my own or unassigned issues", async () => {
    seedMixed("octocat");
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(2);
    for (const key of ["s:1", "s:2"]) {
      await selectRow(key);
      expect(assignedPills().length).toBe(0);
    }
  });

  it("pills an issue I authored but someone else is assigned to, under the default scope", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      viewer: "octocat",
      issues: [{ ...withAssignees(4, "Authored issue", ["someone-else"]), author: "octocat" }],
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    // isMine counts the author, so mine & unassigned keeps it — the pill names the assignee.
    await selectRow("s:4");
    await expect.poll(() => framedPills().length).toBe(1);
    expect(pillText(framedPills())[0]).toContain("someone-else");
  });

  it("reveals a framed 'assigned to X' pill for others' issues when the filter is toggled off", async () => {
    seedMixed("octocat");
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(2);

    openPopover();
    await expect.poll(() => scopeRadio(m.upnext_filter_scope_all())).toBeTruthy();
    scopeRadio(m.upnext_filter_scope_all())!.click();

    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(3);
    // The someone-else issue's detail is pilled; the viewer's own (octocat) shows none.
    await selectRow("s:3");
    await expect.poll(() => framedPills().length).toBe(1);
    expect(neutralPills().length).toBe(0);
    expect(pillText(framedPills())[0]).toContain("someone-else");
    await selectRow("s:2");
    await expect.poll(() => assignedPills().length).toBe(0);
  });

  it("lists assignees in neutral mode (no 'assigned to' framing) when the viewer is unknown", async () => {
    seedMixed(null);
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    // Fail open on the FILTER (all 3 show), but the pill can't claim "others" without a
    // known viewer — it falls back to a neutral listing, preserving assignee visibility.
    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(3);
    const texts: string[] = [];
    for (const key of ["s:2", "s:3"]) {
      await selectRow(key);
      await expect.poll(() => neutralPills().length).toBe(1);
      expect(framedPills().length).toBe(0);
      texts.push(...pillText(neutralPills()));
    }
    expect(texts.some((t) => t.includes("octocat"))).toBe(true);
    expect(texts.some((t) => t.includes("someone-else"))).toBe(true);
    // No "assigned to" framing in neutral mode.
    const framedCopy = m.issuerow_assigned_pill({ who: "someone-else" });
    expect(texts.every((t) => !t.includes(framedCopy))).toBe(true);
  });

  it("suppresses the assigned pill on a flagged epic (keeps EpicOthersPill, no task box)", async () => {
    const previousSteers = steers.list;
    steers.list = [{ id: "s1", label: "Go", text: "do it", inSteerBar: false, onIssues: true }];
    try {
      mockListIssues.mockResolvedValue({
        slug: "owner/repo",
        webUrl: null,
        viewer: "octocat",
        issues: [withAssignees(50, "Epic parent", ["someone-else"])],
      });
      mockGetEpics.mockResolvedValue({
        epics: [
          {
            parentIssueNumber: 50,
            parentTitle: "Epic parent",
            merged: 0,
            total: 3,
            status: "idle",
            source: "markdown",
            inFlight: 0,
            inFlightBy: [],
            assignedOthers: ["someone-else"],
            authoredByOther: null,
          },
        ],
        subIssues: [],
      });
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, onquick: noop });

      // Filter ON (default) — the flagged epic stays visible via the #1616 exemption.
      await selectRow("e:50");
      await expect.poll(() => document.querySelector(".others-pill")).toBeTruthy();
      // No plain-issue pill on the epic — no double-pill — and no task box / quick launch.
      expect(document.querySelector(".assigned-pill")).toBeNull();
      expect(document.querySelector(".quick-btn")).toBeNull();
    } finally {
      steers.list = previousSteers;
    }
  });

  it("hide-in-progress checkbox drops shepherd:active issues and restores them when toggled off", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      viewer: null,
      issues: [
        { ...withAssignees(1, "Plain issue", []), labels: [] },
        { ...withAssignees(2, "Claimed issue", []), labels: ["shepherd:active"] },
      ],
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    // Off by default → both visible.
    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(2);

    // Open popover and toggle hide-in-progress ON.
    openPopover();
    await expect.poll(() => checkboxByLabel(m.issues_filter_active_label())).toBeTruthy();
    checkboxByLabel(m.issues_filter_active_label())!.click();
    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(1);
    expect(titles()).toEqual(["Plain issue"]);

    // Open popover again and toggle hide-in-progress OFF.
    openPopover();
    await expect.poll(() => checkboxByLabel(m.issues_filter_active_label())).toBeTruthy();
    checkboxByLabel(m.issues_filter_active_label())!.click();
    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(2);
    expect(titles()).toContain("Claimed issue");
  });

  describe("server-side default filter (#3019)", () => {
    const docs = (n: number, title: string): Issue => ({
      ...withAssignees(n, title, []),
      labels: ["docs"],
    });

    it("honors the server setting: scope mine keeps only my issues, with its own empty copy", async () => {
      pushIssueFilter({ scope: "mine" });
      seedMixed("octocat");
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      await expect.poll(() => titles()).toEqual(["Mine issue"]);

      pushIssueFilter({ scope: "mine" });
      document.body.innerHTML = "";
      mockListIssues.mockResolvedValue({
        slug: "owner/repo",
        webUrl: null,
        viewer: "octocat",
        issues: [withAssignees(3, "Theirs issue", ["someone-else"])],
      });
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      await expect.poll(() => document.body.textContent).toContain(m.issues_filter_all_not_mine());
    });

    it("hides a fork's issues with forks: hide, keeps only mine with forks: own", async () => {
      repos.entries = [
        { name: "repo", path: "/repo", realPath: "/repo", display: "repo", isFork: true },
      ] as typeof repos.entries;
      pushIssueFilter({ scope: "all", forks: "hide" });
      seedMixed("octocat");
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      await expect.poll(() => document.body.textContent).toContain(m.issues_filter_all_forks());
      expect(document.querySelector('.fchip[data-chip="forks"]')).not.toBeNull();

      pushIssueFilter({ forks: "own" });
      await expect.poll(() => titles()).toEqual(["Mine issue"]);
    });

    it("honors a per-repo override keyed by the repo's realpath (#3020)", async () => {
      repos.entries = [
        { name: "repo", path: "/repo", realPath: "/real/repo", display: "repo", isFork: true },
      ] as typeof repos.entries;
      // The global rules would show only mine; the repo's `all` override shows everything.
      pushIssueFilter({ scope: "mine", forks: "own", repoOverrides: { "/real/repo": "all" } });
      seedMixed("octocat");
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      await expect.poll(() => titles().length).toBeGreaterThan(1);

      pushIssueFilter({ repoOverrides: { "/real/repo": "hide" } });
      await expect
        .poll(() => document.body.textContent)
        .toContain(m.issues_filter_all_repo_override());
    });

    it("hides issues carrying a hidden label (case-insensitive)", async () => {
      pushIssueFilter({ scope: "all", hiddenLabels: ["DOCS"] });
      mockListIssues.mockResolvedValue({
        slug: "owner/repo",
        webUrl: null,
        viewer: "octocat",
        issues: [docs(1, "Docs issue"), withAssignees(2, "Code issue", [])],
      });
      mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      await expect.poll(() => titles()).toEqual(["Code issue"]);
    });

    it("a change pushed from another surface re-filters the mounted list without a reload", async () => {
      seedMixed("octocat");
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      await expect.poll(() => titles()).toEqual(["Unassigned issue", "Mine issue"]);
      // What store.svelte.ts does on a settings:issue-filter event (Up Next / Settings wrote it).
      issueFilterSettings.apply({ ...issueFilterSettings.effective, scope: "all" });
      await expect.poll(() => titles()).toHaveLength(3);
      expect(mockListIssues).toHaveBeenCalledTimes(1);
    });

    it("a write from the popover goes to the server, not localStorage", async () => {
      seedMixed("octocat");
      render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
      await expect.poll(() => titles()).toHaveLength(2);
      openPopover();
      await expect.poll(() => scopeRadio(m.upnext_filter_scope_all())).toBeTruthy();
      scopeRadio(m.upnext_filter_scope_all())!.click();
      await expect
        .poll(() => vi.mocked(putIssueFilter).mock.calls.at(-1)?.[0])
        .toEqual({
          scope: "all",
        });
      expect(Object.keys(localStorage).filter((k) => k.startsWith("shepherd:issues-"))).toEqual([]);
    });
  });
});

describe("IssuesPanel sub-issues live only in their epic (#2617)", () => {
  // The Issues tab ignores the shared "hide sub-issues" preference (PromptSources keeps it):
  // run with it OFF to prove the exclusion is unconditional here.
  beforeEach(() => {
    issuesFilter.set(true);
    issuesFilter.setActive(false);
    issuesFilter.setSubIssues(false);
  });
  afterEach(() => {
    issuesFilter.set(true);
    issuesFilter.setActive(false);
    issuesFilter.setSubIssues(true);
  });

  function makeIssue(number: number, title: string): Issue {
    return {
      number,
      title,
      body: "",
      url: `https://example.com/i/${number}`,
      labels: [],
      createdAt: 0,
      assignees: [],
    };
  }

  function makeSummary(parentIssueNumber: number): EpicSummary {
    return {
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      total: 2,
      merged: 0,
      status: "idle",
      source: "native",
    };
  }

  it("never lists a plain sub-issue as a single and keeps a mid-level epic as a group", async () => {
    // Issue 10: plain sub-issue (in subIssues, NOT an epic parent) → must be hidden
    // Issue 20: mid-level epic (in subIssues AND an epic parent) → must stay visible
    // Issue 30: ordinary issue (neither sub-issue nor epic parent) → must stay visible
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      viewer: null,
      issues: [
        makeIssue(10, "Plain sub-issue"),
        makeIssue(20, "Mid-level epic"),
        makeIssue(30, "Ordinary issue"),
      ],
    });
    // subIssues: [10, 20]; epics has 20 as a parent (mid-level epic)
    mockGetEpics.mockResolvedValue({
      epics: [makeSummary(20)],
      subIssues: [10, 20],
    });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    // Wait for epics to load (badge for issue 20 should appear)
    await expect.poll(() => document.querySelector(".epic-toggle")).toBeTruthy();

    const issueTitles = () =>
      [...document.querySelectorAll(".issue-title")].map((el) => el.textContent?.trim());

    // Plain sub-issue (10) is hidden; mid-level epic (20) and ordinary (30) are visible
    await expect.poll(() => issueTitles()).not.toContain("Plain sub-issue");
    expect(issueTitles()).toContain("Mid-level epic");
    expect(issueTitles()).toContain("Ordinary issue");
    expect(option("e:20")).not.toBeNull();

    // …and the Filters popover no longer offers the (here meaningless) toggle.
    document.querySelector<HTMLButtonElement>(".filter-bar button")!.click();
    await expect
      .poll(() => document.querySelector("[popover] input[type=checkbox]"))
      .not.toBeNull();
    expect(document.querySelector("[popover]")?.textContent).not.toContain(
      m.issues_filter_subissues_label(),
    );
  });
});

describe("IssuesPanel soft refresh (backlogRefresh)", () => {
  function makeIssue(number: number, title: string): Issue {
    return {
      number,
      title,
      body: "",
      url: `https://example.com/i/${number}`,
      labels: [],
      createdAt: 0,
      assignees: [],
    };
  }

  function makeSummary(parentIssueNumber: number, merged: number, total: number): EpicSummary {
    return {
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      merged,
      total,
      status: "idle",
      source: "markdown",
    };
  }

  function makeEpic(
    parentIssueNumber: number,
    childStates: Epic["children"][number]["state"][],
  ): Epic {
    return {
      repoPath: "/repo",
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      source: "markdown",
      children: childStates.map((state, i) => ({
        number: 100 + i,
        title: `Child ${100 + i}`,
        url: `https://example.com/i/${100 + i}`,
        order: i,
        body: "",
        blockedBy: [],
        state,
        sessionId: null,
        prNumber: null,
        issueClosed: state === "merged",
        claimed: false,
      })),
      warnings: [],
      run: { repoPath: "/repo", parentIssueNumber, mode: "auto", status: "idle" },
    };
  }

  it("mounted with nonce > 0 → single fetch (mount latch swallows the page-lifetime nonce)", async () => {
    // The overlay is {#if}-mounted while the nonce increments page-lifetime, so a
    // panel routinely mounts with nonce > 0 — the latch must NOT read that as a bump.
    backlogRefresh.bump();
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [makeIssue(1, "Only issue")],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(1);
    // Give a (buggy) soft-refresh double-fetch a chance to fire before counting.
    await new Promise((r) => setTimeout(r, 50));
    expect(mockListIssues).toHaveBeenCalledTimes(1);
    expect(mockGetEpics).toHaveBeenCalledTimes(1);
  });

  it("nonce stable after mount → no extra fetches", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [makeIssue(1, "Only issue")],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(1);
    await new Promise((r) => setTimeout(r, 50));
    expect(mockListIssues).toHaveBeenCalledTimes(1);
    expect(mockGetEpics).toHaveBeenCalledTimes(1);
  });

  it("bump refetches issues + summaries + expanded epic, preserving filter text and expansion", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [makeIssue(50, "Epic parent"), makeIssue(51, "Other issue")],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [makeSummary(50, 1, 3)], subIssues: [] });
    // No `epics` (live store) prop → the expanded panel renders from the one-shot
    // `fetched` cache; the bump must refresh that too.
    mockEpic.mockResolvedValue(makeEpic(50, ["merged", "running", "ready"]));

    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, expandEpic: 50 });

    // Header count + the selected epic's panel, both from the fetched Epic.
    await expect.poll(() => epicCount(50)).toBe("1/3");
    await expect
      .poll(() => document.querySelector(".epic-toggle")?.getAttribute("aria-expanded"))
      .toBe("true");
    await expect
      .element(page.getByText(m.epic_progress({ merged: 1, total: 3 })))
      .toBeInTheDocument();
    expect(mockEpic).toHaveBeenCalledTimes(1);

    // Operator types a filter — it must survive the refresh.
    const filterInput = document.querySelector<HTMLInputElement>(".issue-filter")!;
    filterInput.value = "Epic";
    filterInput.dispatchEvent(new InputEvent("input", { bubbles: true }));

    // Reality moved on: one more child merged.
    mockGetEpics.mockResolvedValue({ epics: [makeSummary(50, 2, 3)], subIssues: [] });
    mockEpic.mockResolvedValue(makeEpic(50, ["merged", "merged", "running"]));
    backlogRefresh.bump();

    // Header + panel both show the new counts…
    await expect.poll(() => epicCount(50)).toBe("2/3");
    await expect
      .element(page.getByText(m.epic_progress({ merged: 2, total: 3 })))
      .toBeInTheDocument();
    // …the expanded fetched-cache epic was re-pulled…
    expect(mockEpic).toHaveBeenCalledTimes(2);
    expect(mockEpic).toHaveBeenLastCalledWith("/repo", 50);
    // …and operator state survived: expansion + filter text intact (no hard reset).
    expect(document.querySelector(".epic-toggle")?.getAttribute("aria-expanded")).toBe("true");
    expect(document.querySelector<HTMLInputElement>(".issue-filter")?.value).toBe("Epic");
  });

  it("keeps the old list when the refreshed listing reports a fetch failure", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [makeIssue(1, "Survivor issue")],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => document.querySelectorAll(".issue-title").length).toBe(1);

    // The wake-refresh hits a rate-limited forge: old data beats an error banner.
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
      error: "fetch_failed",
    });
    backlogRefresh.bump();

    await expect.poll(() => mockListIssues.mock.calls.length).toBe(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(
      [...document.querySelectorAll(".issue-title")].map((el) => el.textContent?.trim()),
    ).toEqual(["Survivor issue"]);
    expect(document.querySelector(".issues-list")?.textContent).not.toContain(
      m.common_issues_load_failed(),
    );
  });

  it("a late-settling mount fetch cannot clobber a newer soft-refresh result", async () => {
    // Mount fetch and soft refresh hit the SAME repo concurrently, so the
    // rp !== repoPath guard alone can't order them — the fetch sequence token must.
    type Listing = Awaited<ReturnType<typeof listIssues>>;
    let rejectMount!: (e: Error) => void;
    const mountFetch = new Promise<Listing>((_res, rej) => {
      rejectMount = rej;
    });
    mockListIssues
      .mockReturnValueOnce(mountFetch) // mount: stays pending
      .mockResolvedValueOnce({
        // soft refresh: settles first, with fresher data
        slug: "owner/repo",
        webUrl: null,
        issues: [makeIssue(2, "Fresh issue")],
        viewer: null,
      });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });

    await expect.poll(() => mockListIssues.mock.calls.length).toBe(1);
    backlogRefresh.bump();
    await expect.poll(() => mockListIssues.mock.calls.length).toBe(2);

    // The soft result must render even though the mount fetch never settled —
    // i.e. softRefresh clears `loading` so fresh data isn't stuck behind the skeleton.
    await expect
      .poll(() =>
        [...document.querySelectorAll(".issue-title")].map((el) => el.textContent?.trim()),
      )
      .toEqual(["Fresh issue"]);

    // Now the superseded mount fetch settles late — first rejecting would previously
    // stamp loadError over fresh data; a stale .then would restore older issues.
    rejectMount(new Error("late mount failure"));
    await new Promise((r) => setTimeout(r, 50));
    expect(
      [...document.querySelectorAll(".issue-title")].map((el) => el.textContent?.trim()),
    ).toEqual(["Fresh issue"]);
    expect(document.querySelector(".issues-list")?.textContent).not.toContain(
      m.common_issues_load_failed(),
    );
  });

  it("refetches an expanded panel when the live store prunes its record (no stuck loading state)", async () => {
    // A store-backed expanded panel renders via the `epics` prop; when the epic
    // completes, the store PRUNES that record — the backfill must fetch it into the
    // one-shot cache instead of leaving the open panel on its loading state forever.
    // The prune is driven by mutating a deeply-reactive record (see reactiveRecord):
    // the harness's rerender would replace the whole props object and re-run the
    // repo-change reset, which a single store prune never does in production.
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [makeIssue(60, "Epic parent")],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [makeSummary(60, 2, 3)], subIssues: [] });
    mockEpic.mockResolvedValue(makeEpic(60, ["merged", "merged", "merged"]));

    const live = reactiveRecord({ "/repo#60": makeEpic(60, ["merged", "merged", "running"]) });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, epics: live, expandEpic: 60 });

    // Panel renders from the live store — no one-shot fetch needed or fired.
    await expect
      .poll(() => document.querySelector(".epic-toggle")?.getAttribute("aria-expanded"))
      .toBe("true");
    await expect
      .element(page.getByText(m.epic_progress({ merged: 2, total: 3 })))
      .toBeInTheDocument();
    expect(mockEpic).not.toHaveBeenCalled();

    // The epic finishes → the store drops the key (setEpic finished-prune).
    delete live["/repo#60"];

    // Backfill kicks in: the panel re-renders from the fetched record.
    await expect
      .element(page.getByText(m.epic_progress({ merged: 3, total: 3 })))
      .toBeInTheDocument();
    expect(mockEpic).toHaveBeenCalledWith("/repo", 60);
    expect(document.querySelector(".epic-toggle")?.getAttribute("aria-expanded")).toBe("true");
  });

  it("a snapshot settling after the live store gained the record is not cached (prune refetches fresh)", async () => {
    // expand → backfill getEpic in flight → epic:update seeds the live record →
    // settle. Caching that pre-run snapshot would make a later finished-prune fall
    // back to stale counts with the backfill seeing a defined record (no refetch).
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [makeIssue(80, "Epic parent")],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [makeSummary(80, 0, 3)], subIssues: [] });
    let resolveFirst!: (e: Epic) => void;
    mockEpic
      .mockReturnValueOnce(new Promise<Epic>((res) => (resolveFirst = res)))
      .mockResolvedValueOnce(makeEpic(80, ["merged", "merged", "merged"]));

    const live = reactiveRecord<Epic>({});
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, epics: live, expandEpic: 80 });

    // Backfill fetch #1 fires (no record anywhere) and is held pending.
    await expect.poll(() => mockEpic.mock.calls.length).toBe(1);

    // The epic run starts mid-flight: the live store seeds the record…
    live["/repo#80"] = makeEpic(80, ["merged", "merged", "running"]);
    await expect
      .element(page.getByText(m.epic_progress({ merged: 2, total: 3 })))
      .toBeInTheDocument();
    // …then the pre-run snapshot settles late. It must NOT enter the cache.
    resolveFirst(makeEpic(80, ["ready", "ready", "ready"]));
    await new Promise((r) => setTimeout(r, 50));
    expect(document.querySelector(".epic-panel, .epic")?.textContent).not.toContain(
      m.epic_progress({ merged: 0, total: 3 }),
    );

    // Epic finishes → store prunes. The backfill must fetch FRESH (call #2), not
    // serve the discarded pre-run snapshot.
    delete live["/repo#80"];
    await expect
      .element(page.getByText(m.epic_progress({ merged: 3, total: 3 })))
      .toBeInTheDocument();
    expect(mockEpic).toHaveBeenCalledTimes(2);
  });

  it("a snapshot settling after seed AND prune both happened mid-flight is discarded", async () => {
    // The narrowest window: expand → backfill getEpic held pending → epic:update
    // seeds the live record → the run completes and the finished-prune drops the
    // key — all BEFORE the fetch settles. At settle epics[key] is undefined again,
    // so the settle-time guard alone would cache the pre-run snapshot; the seed-time
    // invalidation must have already killed the ticket so the prune refetches fresh.
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [makeIssue(90, "Epic parent")],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [makeSummary(90, 0, 2)], subIssues: [] });
    let resolveFirst!: (e: Epic) => void;
    mockEpic
      .mockReturnValueOnce(new Promise<Epic>((res) => (resolveFirst = res)))
      .mockResolvedValueOnce(makeEpic(90, ["merged", "merged"]));

    const live = reactiveRecord<Epic>({});
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, epics: live, expandEpic: 90 });
    await expect.poll(() => mockEpic.mock.calls.length).toBe(1); // backfill #1, held pending

    // Run starts (seed) and finishes (prune) while fetch #1 is still in flight.
    live["/repo#90"] = makeEpic(90, ["merged", "running"]);
    await expect
      .element(page.getByText(m.epic_progress({ merged: 1, total: 2 })))
      .toBeInTheDocument();
    delete live["/repo#90"];

    // The prune triggers a FRESH backfill fetch (#2) — the pending flag was cleared
    // at seed time, so the effect isn't blocked by the still-unsettled fetch #1.
    await expect.poll(() => mockEpic.mock.calls.length).toBe(2);
    // Fetch #1's pre-run snapshot settles last; its invalidated ticket discards it.
    resolveFirst(makeEpic(90, ["ready", "ready"]));
    await expect
      .element(page.getByText(m.epic_progress({ merged: 2, total: 2 })))
      .toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect(document.body.textContent).not.toContain(m.epic_progress({ merged: 0, total: 2 }));
  });

  it("a late epic fetch for a since-collapsed panel is discarded — re-expand refetches", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [makeIssue(70, "Epic parent")],
      viewer: null,
    });
    mockGetEpics.mockResolvedValue({ epics: [makeSummary(70, 0, 1)], subIssues: [] });
    let resolveFirst!: (e: Epic) => void;
    mockEpic
      .mockReturnValueOnce(new Promise<Epic>((res) => (resolveFirst = res)))
      .mockResolvedValueOnce(makeEpic(70, ["merged"]));

    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop });
    await expect.poll(() => document.querySelector(".epic-toggle")).toBeTruthy();

    const badge = () => document.querySelector(".epic-toggle") as HTMLButtonElement;
    await expect.poll(() => mockEpic.mock.calls.length).toBe(1); // default expand → fetch #1
    badge().click(); // collapse while the fetch is still in flight

    // The late settle must NOT re-seed the cache for the collapsed panel…
    resolveFirst(makeEpic(70, ["ready"]));
    await new Promise((r) => setTimeout(r, 50));

    // …so re-expanding refetches instead of serving the discarded stale record.
    badge().click();
    await expect.poll(() => mockEpic.mock.calls.length).toBe(2);
    await expect.poll(() => epicCount(70)).toBe("1/1");
  });
});

describe("IssuesPanel issue context menu (inject steer, Surface B)", () => {
  const issueSteer: Steer = {
    id: "st1",
    label: "Fix it",
    text: "/fix please",
    inSteerBar: false,
    onIssues: true,
  };
  beforeEach(() => {
    steers.list = [issueSteer];
  });
  afterEach(() => {
    steers.list = [];
  });

  async function renderWithIssue(extra: Record<string, unknown>) {
    mockListIssues.mockResolvedValue({
      slug: "o/r",
      webUrl: null,
      viewer: null,
      issues: [
        {
          number: 55,
          title: "Add widget",
          body: "the widget body",
          url: "https://gh/o/r/issues/55",
          labels: [],
          createdAt: 0,
          assignees: [],
          author: "bob",
        },
      ],
    });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, ...extra });
    await expect.poll(() => document.querySelector(".issue-row")).not.toBeNull();
  }

  // A mouse pointerdown pins lastPointerType away from "touch" so the contextmenu opens.
  function rightClickRow() {
    const row = document.querySelector<HTMLElement>(".issue-row")!;
    window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    row.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    );
  }

  it("picking a steer calls oninject(issue, steer) once — opens the dialog pre-seeded, no spawn", async () => {
    const oninject = vi.fn();
    const onquick = vi.fn();
    const onnewtask = vi.fn();
    await renderWithIssue({ oninject, onquick, onnewtask });

    rightClickRow();
    await expect.poll(() => document.querySelector(".ctx-menu")).not.toBeNull();
    await page
      .getByRole("menuitem", { name: m.issuemenu_inject_aria({ label: "Fix it" }) })
      .click();

    // The page handler seeds composeIssue/composePrompt + showNew from exactly these args.
    expect(oninject).toHaveBeenCalledTimes(1);
    expect(oninject).toHaveBeenCalledWith(expect.objectContaining({ number: 55 }), issueSteer);
    // Inject != execute: neither the quick-launch (spawn) nor the +Task path fired.
    expect(onquick).not.toHaveBeenCalled();
    expect(onnewtask).not.toHaveBeenCalled();
  });

  it("omits steer items when oninject is not provided (Details + GitHub still shown)", async () => {
    await renderWithIssue({}); // no oninject
    rightClickRow();
    await expect.poll(() => document.querySelector(".ctx-menu")).not.toBeNull();

    expect(page.getByRole("menuitem", { name: m.ctxmenu_open_github() }).query()).not.toBeNull();
    expect(
      page.getByRole("menuitem", { name: m.issuemenu_inject_aria({ label: "Fix it" }) }).query(),
    ).toBeNull();
  });
});

describe("IssuesPanel single-issue menu (#3889)", () => {
  const fixSteer: Steer = {
    id: "st1",
    label: "Fix it",
    text: "/fix please",
    inSteerBar: false,
    onIssues: true,
  };
  beforeEach(() => {
    steers.list = [fixSteer];
  });
  afterEach(() => {
    steers.list = [];
  });

  function single(number: number, over: Partial<Issue> = {}): Issue {
    return {
      number,
      title: `Issue ${number}`,
      body: "",
      url: `https://gh/o/r/issues/${number}`,
      labels: [],
      createdAt: 0,
      assignees: [],
      author: "bob",
      ...over,
    };
  }
  async function renderSingles(issues: Issue[], extra: Record<string, unknown> = {}) {
    mockListIssues.mockResolvedValue({ slug: "o/r", webUrl: null, viewer: null, issues });
    mockGetEpics.mockResolvedValue({ epics: [], subIssues: [] });
    const view = await render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, ...extra });
    await expect.poll(() => option(`s:${issues[0]!.number}`)).not.toBeNull();
    return view;
  }

  const menu = () => document.querySelector<HTMLElement>(".ctx-menu");
  const head = () => menu()!.querySelector<HTMLElement>(".cm-head")!;
  const itemNames = () =>
    Array.from(menu()!.querySelectorAll("[role^='menuitem']")).map(
      (el) => el.getAttribute("aria-label") ?? el.querySelector(".cm-label")?.textContent,
    );
  const focusedName = () => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || !menu()?.contains(el)) return null;
    return el.getAttribute("aria-label") ?? el.querySelector(".cm-label")?.textContent ?? null;
  };
  const openSessionItem = () =>
    page.getByRole("menuitem", { name: m.ctxmenu_open_session() }).query() as HTMLElement | null;

  // A mouse pointerdown pins lastPointerType away from "touch" so the contextmenu opens.
  async function rightClick(key: string) {
    window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    option(key)!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    );
    await expect.poll(menu).not.toBeNull();
  }
  // A stationary touch held past longPress's 500ms.
  function touch(type: string): Event {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "touches", {
      value: type === "touchend" ? [] : [{ clientX: 20, clientY: 20 }],
    });
    return e;
  }

  const ask = () => m.operator_assistant_ask_issue({ number: 55, repo: "repo" });
  const askRunning = () => m.operator_assistant_ask_issue_running({ number: 55, repo: "repo" });
  const fullOrder = () => [
    m.operator_assistant_ask(),
    m.issuemenu_details(),
    m.issuemenu_inject_aria({ label: "Fix it" }),
    m.ctxmenu_open_github(),
  ];

  it("right-click shows the context line, then understand → start as task → open", async () => {
    await renderSingles([single(55)], { onaskassistant: vi.fn(), oninject: vi.fn() });
    await rightClick("s:55");

    expect(head().querySelector(".cm-id")!.textContent).toBe("#55");
    expect(head().querySelector(".cm-kind")!.textContent).toBe(m.ctxmenu_kind_issue());
    expect(head().querySelector(".cm-title")!.textContent).toBe("Issue 55");
    expect(head().textContent).not.toContain(m.issuelist_running());
    expect(itemNames()).toEqual(fullOrder());
    expect(menu()!.querySelector(".cm-heading")!.textContent).toBe(m.ctxmenu_group_start_task());
    expect(option("s:55")!.hasAttribute("data-ctx-target")).toBe(true);
  });

  it("a long-press opens the same menu", async () => {
    await renderSingles([single(55)], { onaskassistant: vi.fn(), oninject: vi.fn() });
    window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch" }));
    option("s:55")!.dispatchEvent(touch("touchstart"));
    await expect.poll(menu, { timeout: 2000 }).not.toBeNull();
    option("s:55")!.dispatchEvent(touch("touchend"));
    expect(head().querySelector(".cm-id")!.textContent).toBe("#55");
    expect(itemNames()).toEqual(fullOrder());
  });

  it("without steers or ask there is no empty group or heading", async () => {
    steers.list = [];
    await renderSingles([single(55)], { oninject: vi.fn() });
    await rightClick("s:55");
    expect(itemNames()).toEqual([m.issuemenu_details(), m.ctxmenu_open_github()]);
    expect(menu()!.querySelector(".cm-heading")).toBeNull();
    expect(menu()!.querySelectorAll(".cm-group").length).toBe(2);
  });

  it("a live session: running, Open session with its task ID, and the running question", async () => {
    const onopensession = vi.fn();
    const onaskassistant = vi.fn();
    const live = { id: "sess-55", desig: "TASK-0412" } as Session;
    await renderSingles([single(55)], {
      onopensession,
      onaskassistant,
      oninject: vi.fn(),
      issueSession: (_rp: string, n: number) => (n === 55 ? live : null),
    });
    await rightClick("s:55");
    expect(head().textContent).toContain(m.issuelist_running());
    expect(itemNames()).toEqual([
      m.operator_assistant_ask(),
      m.issuemenu_details(),
      m.issuemenu_inject_aria({ label: "Fix it" }),
      m.ctxmenu_open_session(),
      m.ctxmenu_open_github(),
    ]);
    expect(openSessionItem()!.querySelector(".cm-note.mono")!.textContent).toBe("TASK-0412");
    await page.getByRole("menuitem", { name: m.ctxmenu_open_session() }).click();
    expect(onopensession).toHaveBeenCalledExactlyOnceWith("sess-55");

    await rightClick("s:55");
    await page.getByRole("menuitem", { name: m.operator_assistant_ask() }).click();
    expect(onaskassistant).toHaveBeenCalledExactlyOnceWith(askRunning());
    await expect.poll(menu).toBeNull();
  });

  it("a claimed issue without a live session reads as open: no Open session, plain question", async () => {
    const onaskassistant = vi.fn();
    await renderSingles([single(55, { labels: [ACTIVE_LABEL] })], {
      onaskassistant,
      onopensession: vi.fn(),
      issueSession: () => null,
    });
    // The row itself still says it runs (the claim label) …
    expect(option("s:55")!.querySelector(".meta")!.textContent).toContain(m.issuelist_running());
    await rightClick("s:55");
    // … the menu only believes a live session.
    expect(head().textContent).not.toContain(m.issuelist_running());
    expect(openSessionItem()).toBeNull();
    await page.getByRole("menuitem", { name: m.operator_assistant_ask() }).click();
    expect(onaskassistant).toHaveBeenCalledExactlyOnceWith(ask());
  });

  it("a session archived while the menu is open drops Open session and keeps the keyboard in the menu", async () => {
    const onaskassistant = vi.fn();
    const live = reactiveRecord<Session>({
      "/repo#55": { id: "sess-55", desig: "TASK-0412" } as Session,
    });
    await renderSingles([single(55)], {
      onaskassistant,
      oninject: vi.fn(),
      onopensession: vi.fn(),
      issueSession: (rp: string, n: number) => live[`${rp}#${n}`] ?? null,
    });
    await rightClick("s:55");
    expect(head().textContent).toContain(m.issuelist_running());
    openSessionItem()!.focus();
    expect(focusedName()).toBe(m.ctxmenu_open_session());

    delete live["/repo#55"];
    await expect.poll(openSessionItem).toBeNull();
    expect(head().textContent).not.toContain(m.issuelist_running());
    // GitHub took the removed item's place and the focus with it.
    await expect.poll(focusedName).toBe(m.ctxmenu_open_github());
    await userKey("ArrowUp");
    expect(focusedName()).toBe(m.issuemenu_inject_aria({ label: "Fix it" }));
    await userKey("ArrowDown");
    expect(focusedName()).toBe(m.ctxmenu_open_github());
    await userKey("Tab");
    expect(focusedName()).toBe(m.operator_assistant_ask());
    expect(option("s:55")!.getAttribute("aria-selected")).toBe("false");

    await page.getByRole("menuitem", { name: m.operator_assistant_ask() }).click();
    expect(onaskassistant).toHaveBeenCalledExactlyOnceWith(ask());
  });

  it("menu keys move menu focus only — the list selection and its shortcuts stay put", async () => {
    const onnewtask = vi.fn();
    await renderSingles([single(55), single(56)], { onaskassistant: vi.fn(), onnewtask });
    await selectRow("s:55");
    await rightClick("s:55");
    await expect.poll(focusedName).toBe(m.operator_assistant_ask());

    await userKey("ArrowDown");
    expect(focusedName()).toBe(m.issuemenu_details());
    await userKey("ArrowUp");
    expect(focusedName()).toBe(m.operator_assistant_ask());
    await userKey("ArrowRight");
    await userKey("a");
    await userKey("ArrowDown");
    expect(focusedName()).toBe(m.issuemenu_details());

    expect(option("s:55")!.getAttribute("aria-selected")).toBe("true");
    expect(option("s:56")!.getAttribute("aria-selected")).toBe("false");
    expect(onnewtask).not.toHaveBeenCalled();
    expect(menu()).not.toBeNull();
  });

  it("Esc in the Repos dialog closes only the menu", async () => {
    const onclose = vi.fn();
    const { container } = await renderSingles([single(55), single(56)]);
    // The Repos dialog's card carries this action (BacklogOverlay attaches `dialog`).
    const trap = dialog(container.firstElementChild as HTMLElement, { onclose });
    try {
      await selectRow("s:55");
      await rightClick("s:55");
      await expect.poll(focusedName).toBe(m.issuemenu_details());
      await userKey("Escape");
      await expect.poll(menu).toBeNull();
      expect(onclose).not.toHaveBeenCalled();
      // The panel's own Esc (back to the overview) didn't fire either.
      expect(option("s:55")!.getAttribute("aria-selected")).toBe("true");
      expect(option("s:55")!.hasAttribute("data-ctx-target")).toBe(false);
    } finally {
      trap.destroy();
    }
  });
});

describe("IssuesPanel epic menu (#3890)", () => {
  const epicIssue = (number: number): Issue => ({
    number,
    title: `Epic ${number}`,
    url: `https://gh/o/r/issues/${number}`,
    body: "",
    labels: [],
    createdAt: 0,
    assignees: [],
  });
  const epicSummary = (parentIssueNumber: number): EpicSummary => ({
    parentIssueNumber,
    parentTitle: `Epic ${parentIssueNumber}`,
    merged: 0,
    total: 2,
    status: "idle",
    source: "native",
  });
  const record = (repoPath: string, parentIssueNumber: number): Epic => ({
    repoPath,
    parentIssueNumber,
    parentTitle: `Epic ${parentIssueNumber}`,
    parentUrl: `https://gh/o/r/issues/${parentIssueNumber}`,
    source: "native",
    children: [],
    warnings: [],
    run: { repoPath, parentIssueNumber, mode: "auto", status: "idle" },
  });
  // Nothing leads: a stopped epic can start from the menu.
  const idleDrain = (repoPath: string) => ({
    repoPath,
    enabled: true,
    paused: false,
    reason: null,
    detail: null,
    queued: 0,
    inFlight: 0,
    max: 1,
    epicParent: null,
    runSummary: {
      leadingEpic: null,
      windingDown: [],
      slots: { used: 0, max: 1, holders: [] },
      next: [],
      after: [],
    },
  });

  beforeEach(() => {
    mockListIssues.mockResolvedValue({
      slug: "o/r",
      webUrl: null,
      viewer: null,
      issues: [epicIssue(10), epicIssue(20)],
    });
    mockGetEpics.mockResolvedValue({ epics: [epicSummary(10), epicSummary(20)], subIssues: [] });
    mockEpic.mockImplementation(async (repoPath: string, n: number) => record(repoPath, n));
  });

  const props = (repoPath = "/repo", extra: Record<string, unknown> = {}) => ({
    repoPath,
    onnewtask: noop,
    drain: idleDrain(repoPath),
    ...extra,
  });
  async function renderEpics(extra: Record<string, unknown> = {}) {
    const view = await render(IssuesPanel, props("/repo", extra));
    await expect.poll(() => option("e:20")).not.toBeNull();
    return view;
  }

  const menu = () => document.querySelector<HTMLElement>(".ctx-menu");
  const itemNames = () =>
    Array.from(menu()!.querySelectorAll("[role^='menuitem']")).map(
      (el) => el.querySelector(".cm-label")?.textContent,
    );
  // A mouse pointerdown pins lastPointerType away from "touch" so the contextmenu opens.
  function rightClick(key: string): MouseEvent {
    window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    const e = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 20,
      clientY: 20,
    });
    option(key)!.dispatchEvent(e);
    return e;
  }
  const fullOrder = () => [
    m.operator_assistant_ask(),
    m.issuemenu_details(),
    m.epic_diag_open(),
    m.epic_start(),
    m.epicmenu_attended(),
    m.ctxmenu_open_github(),
  ];

  it("right-click on an epic header shows the epic menu instead of the browser's", async () => {
    await renderEpics({ onaskassistant: vi.fn() });
    // The first epic is expanded on load, so its record is there.
    await expect.poll(() => mockEpic.mock.calls.some(([, n]) => n === 10)).toBe(true);
    expect(rightClick("e:10").defaultPrevented).toBe(true);
    await expect.element(page.getByRole("menu", { name: m.epicmenu_label() })).toBeVisible();
    expect(menu()!.querySelector(".cm-id")!.textContent).toBe("#10");
    expect(menu()!.querySelector(".cm-kind.accent")!.textContent).toBe(m.ctxmenu_kind_epic());
    expect(menu()!.querySelector(".cm-state")!.textContent!.trim()).toBe(m.ctxmenu_state_stopped());
    await expect.poll(itemNames).toEqual(fullOrder());
    expect(option("e:10")!.hasAttribute("data-ctx-target")).toBe(true);
    // The row stays unselected: the menu is not a click.
    expect(option("e:10")!.getAttribute("aria-selected")).toBe("false");
  });

  it("ask types the epic question in and closes the menu", async () => {
    const onaskassistant = vi.fn();
    await renderEpics({ onaskassistant });
    rightClick("e:10");
    await page.getByRole("menuitem", { name: m.operator_assistant_ask() }).click();
    expect(onaskassistant).toHaveBeenCalledExactlyOnceWith(
      m.operator_assistant_ask_epic({ number: 10, repo: "repo" }),
    );
    await expect.poll(menu).toBeNull();
  });

  it("details opens the preview at the row", async () => {
    await renderEpics();
    rightClick("e:10");
    await page.getByRole("menuitem", { name: m.issuemenu_details() }).click();
    await expect
      .element(page.getByRole("dialog", { name: m.issuedetails_aria({ number: 10 }) }))
      .toBeVisible();
    expect(menu()).toBeNull();
  });

  it("diagnose opens the epic's diagnosis", async () => {
    await renderEpics();
    rightClick("e:10");
    await page.getByRole("menuitem", { name: m.epic_diag_open() }).click();
    await expect.element(page.getByRole("dialog", { name: m.epic_diag_title() })).toBeVisible();
  });

  it("an epic without its record: the menu opens at once and the run block follows", async () => {
    let resolve!: (e: Epic) => void;
    await renderEpics();
    mockEpic.mockImplementation((repoPath: string, n: number) =>
      n === 20 ? new Promise<Epic>((r) => (resolve = r)) : Promise.resolve(record(repoPath, n)),
    );
    rightClick("e:20");
    await expect.poll(menu).not.toBeNull();
    expect(itemNames()).toEqual([
      m.issuemenu_details(),
      m.epic_diag_open(),
      m.ctxmenu_open_github(),
    ]);
    await expect
      .poll(() => mockEpic.mock.calls.some(([rp, n]) => rp === "/repo" && n === 20))
      .toBe(true);
    resolve(record("/repo", 20));
    await expect.poll(itemNames).toContain(m.epic_start());
  });

  it("a repo switch closes the menu; nothing reaches the other repo's same-numbered epic", async () => {
    const view = await renderEpics();
    rightClick("e:20");
    await expect.poll(menu).not.toBeNull();
    await view.rerender(props("/repo2"));
    await expect.poll(menu).toBeNull();
    await expect.poll(() => option("e:20")).not.toBeNull();
    expect(mockEpic.mock.calls.some(([rp, n]) => rp === "/repo2" && n === 20)).toBe(false);
    expect(vi.mocked(updateEpic)).not.toHaveBeenCalled();
    expect(vi.mocked(unqueueEpic)).not.toHaveBeenCalled();
  });
});

describe("IssuesPanel epic-child menu (#3891)", () => {
  const fixSteer: Steer = {
    id: "st1",
    label: "Fix it",
    text: "/fix please",
    inSteerBar: false,
    onIssues: true,
  };
  const issue = (number: number, title: string): Issue => ({
    number,
    title,
    body: "",
    url: `https://gh/o/r/issues/${number}`,
    labels: [],
    createdAt: 0,
    assignees: [],
  });
  const kid = (
    number: number,
    order: number,
    over: Partial<Epic["children"][number]> = {},
  ): Epic["children"][number] => ({
    number,
    title: `Child ${number}`,
    url: `https://gh/o/r/issues/${number}`,
    order,
    body: "",
    blockedBy: [],
    state: "ready",
    sessionId: null,
    prNumber: null,
    issueClosed: false,
    claimed: false,
    ...over,
  });
  // Epic #30: #33 waits on #32 and #31 (in that dependency order); the list shows #31 first.
  const CHILDREN = [
    kid(32, 2),
    kid(33, 3, { state: "blocked", blockedBy: [32, 31] }),
    kid(31, 1, { state: "running" }),
  ];

  beforeEach(() => {
    steers.list = [fixSteer];
    mockListIssues.mockResolvedValue({
      slug: "o/r",
      webUrl: null,
      viewer: null,
      issues: [
        issue(30, "Epic 30"),
        issue(31, "Child 31"),
        issue(32, "Child 32"),
        issue(33, "Child 33"),
        issue(40, "Single 40"),
      ],
    });
    mockGetEpics.mockResolvedValue({
      epics: [
        {
          parentIssueNumber: 30,
          parentTitle: "Epic 30",
          merged: 0,
          total: 3,
          status: "idle",
          source: "native",
        },
      ],
      subIssues: [31, 32, 33],
    });
    mockEpic.mockImplementation(async (repoPath: string, parentIssueNumber: number) => ({
      repoPath,
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      source: "native",
      children: CHILDREN,
      warnings: [],
      run: { repoPath, parentIssueNumber, mode: "auto", status: "idle" },
    }));
  });
  afterEach(() => {
    steers.list = [];
  });

  async function renderEpic(extra: Record<string, unknown> = {}) {
    const view = await render(IssuesPanel, { repoPath: "/repo", onnewtask: noop, ...extra });
    // The topmost epic opens on load: its children are listed.
    await expect.poll(() => option("c:30:33")).not.toBeNull();
    return view;
  }

  const menu = () => document.querySelector<HTMLElement>(".ctx-menu");
  const head = () => menu()!.querySelector<HTMLElement>(".cm-head")!;
  const itemNames = () =>
    Array.from(menu()!.querySelectorAll("[role^='menuitem']")).map(
      (el) => el.getAttribute("aria-label") ?? el.querySelector(".cm-label")?.textContent,
    );
  // A mouse pointerdown pins lastPointerType away from "touch" so the contextmenu opens.
  async function rightClickOn(el: Element): Promise<MouseEvent> {
    window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    const e = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: 20,
      clientY: 20,
    });
    el.dispatchEvent(e);
    await expect.poll(menu).not.toBeNull();
    return e;
  }
  const flowCard = (n: number) =>
    page
      .getByRole("region", { name: m.epicflow_title() })
      .getByRole("button", { name: new RegExp(`#${n}\\b`) })
      .element();
  const rowOrder = () => [
    m.operator_assistant_ask(),
    m.issuemenu_details(),
    m.ctxmenu_jump_to({ number: 31 }),
    m.ctxmenu_open_github(),
  ];
  const selected = (key: string) => option(key)?.getAttribute("aria-selected");

  it("right-click on a child row shows the child menu, without steers", async () => {
    await renderEpic({ onaskassistant: vi.fn(), oninject: vi.fn() });
    const e = await rightClickOn(option("c:30:33")!);

    expect(e.defaultPrevented).toBe(true);
    expect(head().querySelector(".cm-id")!.textContent).toBe("#33");
    expect(head().querySelector(".cm-kind")!.textContent).toBe(
      m.ctxmenu_kind_child({ parent: 30 }),
    );
    expect(head().querySelector(".cm-state")!.textContent!.trim()).toBe(
      m.ctxmenu_state_waiting({ number: 31 }),
    );
    expect(head().querySelector(".cm-title")!.textContent).toBe("Child 33");
    expect(itemNames()).toEqual(rowOrder());
    expect(itemNames()).not.toContain(m.issuemenu_inject_aria({ label: "Fix it" }));
    expect(menu()!.querySelector(".cm-heading")).toBeNull();
    expect(option("c:30:33")!.hasAttribute("data-ctx-target")).toBe(true);
    // The menu is not a click: the row stays unselected.
    expect(selected("c:30:33")).toBe("false");
  });

  it("Go to #n selects the first open blocker in list order and scrolls it into view", async () => {
    await renderEpic();
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    await rightClickOn(option("c:30:33")!);
    await page.getByRole("menuitem", { name: m.ctxmenu_jump_to({ number: 31 }) }).click();

    await expect.poll(() => selected("c:30:31")).toBe("true");
    expect(selected("c:30:32")).toBe("false");
    await expect.poll(() => scroll.mock.contexts.includes(option("c:30:31")!)).toBe(true);
    expect(menu()).toBeNull();
  });

  it("ask types the blocked question in and closes the menu", async () => {
    const onaskassistant = vi.fn();
    await renderEpic({ onaskassistant });
    await rightClickOn(option("c:30:33")!);
    await page.getByRole("menuitem", { name: m.operator_assistant_ask() }).click();
    expect(onaskassistant).toHaveBeenCalledExactlyOnceWith(
      m.operator_assistant_ask_child_blocked({ number: 33, parent: 30, repo: "repo" }),
    );
    await expect.poll(menu).toBeNull();
  });

  it("details opens the child's preview at the row", async () => {
    await renderEpic();
    await rightClickOn(option("c:30:33")!);
    await page.getByRole("menuitem", { name: m.issuemenu_details() }).click();
    await expect
      .element(page.getByRole("dialog", { name: m.issuedetails_aria({ number: 33 }) }))
      .toBeVisible();
    expect(menu()).toBeNull();
  });

  it("right-click on the child's card in the flow shows the same menu as its row", async () => {
    await renderEpic({ onaskassistant: vi.fn(), oninject: vi.fn() });
    await rightClickOn(option("c:30:33")!);
    const fromRow = itemNames();
    const rowHead = head().textContent;
    await userKey("Escape");
    await expect.poll(menu).toBeNull();

    await selectRow("e:30");
    await expect.poll(() => flowCard(33)).toBeTruthy();
    const e = await rightClickOn(flowCard(33));
    expect(e.defaultPrevented).toBe(true);
    expect(itemNames()).toEqual(fromRow);
    expect(head().textContent).toBe(rowHead);
    // The card's click still selects; the menu didn't.
    expect(selected("e:30")).toBe("true");
  });

  it("phone: a jump from a flow card leaves the list up with the blocker selected", async () => {
    await page.viewport(390, 800);
    await renderEpic({ mobile: true });
    await selectRow("e:30");
    await expect.poll(() => document.querySelector(".detail-col.overlay")).not.toBeNull();
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");

    await rightClickOn(flowCard(33));
    await page.getByRole("menuitem", { name: m.ctxmenu_jump_to({ number: 31 }) }).click();

    await expect.poll(() => document.querySelector(".detail-col")).toBeNull();
    expect(selected("c:30:31")).toBe("true");
    await expect.poll(() => scroll.mock.contexts.includes(option("c:30:31")!)).toBe(true);
    // The next pick opens the detail again.
    option("c:30:32")!.click();
    await expect.poll(() => document.querySelector(".detail-col.overlay")).not.toBeNull();
  });

  it("a jump reveals a blocker whose epic a search hides", async () => {
    await renderEpic();
    await selectRow("e:30");
    await userEvent.fill(
      page.getByRole("searchbox", { name: m.issuespanel_filter_placeholder() }),
      "Single",
    );
    await expect.poll(() => option("e:30")).toBeNull();
    // The detail still shows the selected epic and its flow.
    await expect.poll(() => flowCard(33)).toBeTruthy();
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");

    await rightClickOn(flowCard(33));
    await page.getByRole("menuitem", { name: m.ctxmenu_jump_to({ number: 31 }) }).click();

    await expect.poll(() => option("e:30")).not.toBeNull();
    await expect.poll(() => selected("c:30:31")).toBe("true");
    await expect.poll(() => scroll.mock.contexts.includes(option("c:30:31")!)).toBe(true);
    expect(option("s:40")).not.toBeNull();
  });
});

// The row menus from the detail's ⋯, the keyboard and as the phone sheet (#3893): every trigger
// opens the menu a right-click on the entry's row opens.
describe("IssuesPanel row menus from ⋯, the keyboard and the phone sheet (#3893)", () => {
  const issue = (number: number, title: string): Issue => ({
    number,
    title,
    body: "",
    url: `https://gh/o/r/issues/${number}`,
    labels: [],
    createdAt: 0,
    assignees: [],
  });
  const kid = (number: number, order: number): Epic["children"][number] => ({
    number,
    title: `Child ${number}`,
    url: `https://gh/o/r/issues/${number}`,
    order,
    body: "",
    blockedBy: [],
    state: "ready",
    sessionId: null,
    prNumber: null,
    issueClosed: false,
    claimed: false,
  });
  const epicSummary = (n: number, source: "native" | "markdown" = "native"): EpicSummary => ({
    parentIssueNumber: n,
    parentTitle: `Epic ${n}`,
    merged: 0,
    total: 2,
    status: "idle",
    source,
  });
  // Epic #30 lists #31 and #32; #32 is an epic itself (markdown), a nested epic. #40 is a single.
  let childrenOf30 = [kid(31, 1), kid(32, 2)];
  beforeEach(() => {
    childrenOf30 = [kid(31, 1), kid(32, 2)];
    mockListIssues.mockResolvedValue({
      slug: "o/r",
      webUrl: null,
      viewer: null,
      issues: [
        issue(30, "Epic 30"),
        issue(31, "Child 31"),
        issue(32, "Epic 32"),
        issue(40, "Single 40"),
      ],
    });
    mockGetEpics.mockResolvedValue({
      epics: [epicSummary(30), epicSummary(32, "markdown")],
      subIssues: [31, 32],
    });
    mockEpic.mockImplementation(async (repoPath: string, parentIssueNumber: number) => ({
      repoPath,
      parentIssueNumber,
      parentTitle: `Epic ${parentIssueNumber}`,
      source: parentIssueNumber === 32 ? "markdown" : "native",
      children: parentIssueNumber === 30 ? childrenOf30 : [],
      warnings: [],
      run: { repoPath, parentIssueNumber, mode: "auto", status: "idle" },
    }));
  });

  async function renderPanel(extra: Record<string, unknown> = {}) {
    const view = await render(IssuesPanel, {
      repoPath: "/repo",
      onnewtask: noop,
      onaskassistant: vi.fn(),
      ...extra,
    });
    await expect.poll(() => option("s:40")).not.toBeNull();
    await expect.poll(() => option("c:30:32")).not.toBeNull();
    return view;
  }

  const menu = () => document.querySelector<HTMLElement>(".ctx-menu");
  const kind = () => menu()!.querySelector(".cm-kind")!.textContent;
  const itemNames = () =>
    Array.from(menu()!.querySelectorAll("[role^='menuitem']")).map(
      (el) => el.getAttribute("aria-label") ?? el.querySelector(".cm-label")?.textContent,
    );
  const listbox = () => document.querySelector<HTMLElement>(".issue-options")!;
  const more = () =>
    document.querySelector<HTMLButtonElement>(".issue-detail .more-btn") as HTMLButtonElement;
  async function rightClick(key: string) {
    window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    option(key)!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    );
    await expect.poll(menu).not.toBeNull();
  }
  async function closeMenu() {
    await userKey("Escape");
    await expect.poll(menu).toBeNull();
  }
  /** The row's right-click items, then — selected — the detail ⋯'s. */
  async function rowThenMore(key: string): Promise<[unknown[], unknown[]]> {
    await rightClick(key);
    const fromRow = itemNames();
    await closeMenu();
    await selectRow(key);
    await expect.poll(more).toBeTruthy();
    more().click();
    await expect.poll(menu).not.toBeNull();
    return [fromRow, itemNames()];
  }

  describe("the detail's ⋯", () => {
    it("a single: the same menu as its row's right-click, below the button; a second click closes it", async () => {
      await renderPanel();
      const [fromRow, fromMore] = await rowThenMore("s:40");
      expect(fromMore).toEqual(fromRow);
      expect(kind()).toBe(m.ctxmenu_kind_issue());
      expect(more().getAttribute("aria-expanded")).toBe("true");
      expect(more().hasAttribute("data-ctx-target")).toBe(true);
      expect(menu()!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        more().getBoundingClientRect().bottom,
      );
      more().click();
      await expect.poll(menu).toBeNull();
      expect(more().getAttribute("aria-expanded")).toBe("false");
    });

    it("an epic: the epic menu, as on its row", async () => {
      await renderPanel();
      const [fromRow, fromMore] = await rowThenMore("e:30");
      expect(fromMore).toEqual(fromRow);
      expect(kind()).toBe(m.ctxmenu_kind_epic());
      expect(fromMore).toContain(m.epic_diag_open());
    });

    it("a child: the child menu, as on its row", async () => {
      await renderPanel();
      const [fromRow, fromMore] = await rowThenMore("c:30:31");
      expect(fromMore).toEqual(fromRow);
      expect(kind()).toBe(m.ctxmenu_kind_child({ parent: 30 }));
    });

    it("a nested epic: its child row's menu, keeping the epic's Diagnose and Import", async () => {
      await renderPanel();
      const [fromRow, fromMore] = await rowThenMore("c:30:32");
      expect(fromMore).toEqual(fromRow);
      expect(kind()).toBe(m.ctxmenu_kind_child({ parent: 30 }));
      expect(fromMore).toContain(m.epic_diag_open());
      expect(fromMore).toContain(m.epic_import());
      // The detail shows the nested epic itself.
      expect(document.querySelector(".issue-detail [data-epic-run]")).not.toBeNull();

      await page.getByRole("menuitem", { name: m.epic_diag_open() }).click();
      await expect.element(page.getByRole("dialog", { name: m.epic_diag_title() })).toBeVisible();
      expect(vi.mocked(diagnoseEpic)).toHaveBeenCalledWith("/repo", 32);
      await userKey("Escape");
      await expect.poll(() => page.getByRole("dialog").query()).toBeNull();

      more().click();
      await expect.poll(menu).not.toBeNull();
      await page.getByRole("menuitem", { name: m.epic_import() }).click();
      expect(vi.mocked(importEpic)).toHaveBeenCalledExactlyOnceWith("/repo", 32);
    });

    it("stays open while a filter hides its row; selecting another entry closes it", async () => {
      await renderPanel();
      await selectRow("s:40");
      more().click();
      await expect.poll(menu).not.toBeNull();
      const items = itemNames();
      await userEvent.fill(
        page.getByRole("searchbox", { name: m.issuespanel_filter_placeholder() }),
        "Epic",
      );
      await expect.poll(() => option("s:40")).toBeNull();
      // The detail still shows the issue, and its ⋯ menu stays.
      expect(document.querySelector(".issue-detail")).not.toBeNull();
      expect(menu()).not.toBeNull();
      expect(itemNames()).toEqual(items);

      option("e:30")!.click();
      await expect.poll(menu).toBeNull();
    });
  });

  describe("Shift+F10 and the Menu key", () => {
    it("Shift+F10 opens the active row's menu at the row; Esc gives focus back to the list", async () => {
      await renderPanel();
      await rightClick("s:40");
      const fromRow = itemNames();
      await closeMenu();
      await selectRow("s:40");
      listbox().focus();

      await userEvent.keyboard("{Shift>}{F10}{/Shift}");
      await expect.poll(menu).not.toBeNull();
      expect(itemNames()).toEqual(fromRow);
      expect(option("s:40")!.hasAttribute("data-ctx-target")).toBe(true);
      expect(menu()!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
        option("s:40")!.getBoundingClientRect().bottom - 1,
      );
      expect(menu()!.contains(document.activeElement)).toBe(true);

      await userEvent.keyboard("{Escape}");
      await expect.poll(menu).toBeNull();
      await expect.poll(() => document.activeElement).toBe(listbox());
      expect(option("s:40")!.getAttribute("aria-selected")).toBe("true");
      // The panel's own Esc (back to the overview) didn't fire.
      expect(document.querySelector(".issue-detail")).not.toBeNull();
    });

    it("the Menu key opens an epic's menu", async () => {
      await renderPanel();
      await selectRow("e:30");
      listbox().focus();
      await userEvent.keyboard("{ContextMenu}");
      await expect.poll(menu).not.toBeNull();
      expect(kind()).toBe(m.ctxmenu_kind_epic());
      expect(option("e:30")!.hasAttribute("data-ctx-target")).toBe(true);
    });

    it("without a selection nothing opens", async () => {
      await renderPanel();
      listbox().focus();
      await userEvent.keyboard("{Shift>}{F10}{/Shift}");
      await userEvent.keyboard("{ContextMenu}");
      expect(menu()).toBeNull();
    });
  });

  describe("cleanup", () => {
    it("a row's menu closes when a filter hides the row", async () => {
      await renderPanel();
      await rightClick("s:40");
      await userEvent.fill(
        page.getByRole("searchbox", { name: m.issuespanel_filter_placeholder() }),
        "Epic",
      );
      await expect.poll(() => option("s:40")).toBeNull();
      await expect.poll(menu).toBeNull();
    });

    it("a row's menu closes when the repo changes", async () => {
      const view = await renderPanel();
      await rightClick("s:40");
      await view.rerender({ repoPath: "/other" });
      await expect.poll(menu).toBeNull();
    });

    it("a flow card's menu stays open while its epic is collapsed; it closes once the child leaves", async () => {
      const view = await renderPanel();
      await selectRow("e:30");
      // Collapse #30 in the list: its child rows go, its detail still shows the cards.
      option("e:30")!.querySelector<HTMLElement>(".epic-toggle")!.click();
      await expect.poll(() => option("c:30:31")).toBeNull();
      const card = () =>
        page
          .getByRole("region", { name: m.epicflow_title() })
          .getByRole("button", { name: /#31\b/ })
          .element();
      await expect.poll(() => card()).toBeTruthy();
      window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
      card().dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 20,
          clientY: 20,
        }),
      );
      await expect.poll(menu).not.toBeNull();
      expect(kind()).toBe(m.ctxmenu_kind_child({ parent: 30 }));
      // Still open after the panel settles.
      await new Promise((r) => setTimeout(r, 100));
      expect(menu()).not.toBeNull();

      // #31 leaves the epic's live record: the menu closes.
      childrenOf30 = [kid(32, 2)];
      const record: Epic = {
        repoPath: "/repo",
        parentIssueNumber: 30,
        parentTitle: "Epic 30",
        source: "native",
        children: childrenOf30,
        warnings: [],
        run: { repoPath: "/repo", parentIssueNumber: 30, mode: "auto", status: "idle" },
      };
      await view.rerender({ epics: { "/repo#30": record } });
      await expect.poll(menu).toBeNull();
    });
  });

  describe("on a phone", () => {
    beforeEach(async () => {
      await page.viewport(390, 800);
    });
    // A stationary touch held past longPress's 500ms.
    function touch(type: string): Event {
      const e = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(e, "touches", {
        value: type === "touchend" ? [] : [{ clientX: 20, clientY: 20 }],
      });
      return e;
    }

    it("a long-press opens the menu as a modal sheet with the scrim; a tap on the scrim closes it", async () => {
      await renderPanel({ mobile: true });
      window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch" }));
      option("s:40")!.dispatchEvent(touch("touchstart"));
      await expect.poll(menu, { timeout: 2000 }).not.toBeNull();
      option("s:40")!.dispatchEvent(touch("touchend"));

      const dialog = page.getByRole("dialog", { name: m.issuemenu_aria({ number: 40 }) });
      await expect.element(dialog).toHaveAttribute("aria-modal", "true");
      expect(menu()!.classList.contains("sheet")).toBe(true);
      const scrim = document.querySelector<HTMLElement>(".cm-scrim")!;
      expect(scrim.classList.contains("scrim")).toBe(true);
      expect(getComputedStyle(scrim, "::before").backdropFilter).toContain("blur");
      expect(itemNames()).toContain(m.issuemenu_details());
      expect(page.getByRole("button", { name: m.ctxmenu_close() }).query()).not.toBeNull();

      scrim.click();
      await expect.poll(menu).toBeNull();
      expect(document.querySelector(".cm-scrim")).toBeNull();
    });
  });
});

// A session menu's "Go to #N" (#3892): the Repos overview opens on the issue's own row — a single,
// a filtered or closed one, or an epic child (its epic expanded), also when the session doesn't
// know the epic or the epic is closed. A closed epic shown this way offers nothing that runs it.
describe("IssuesPanel revealIssue (#3892)", () => {
  const mockGetIssue = vi.mocked(getIssue);
  const issue = (number: number, title: string, labels: string[] = []): Issue => ({
    number,
    title,
    body: "",
    url: `https://gh/o/r/issues/${number}`,
    labels,
    createdAt: 0,
    assignees: [],
  });
  const kid = (
    number: number,
    order: number,
    over: Partial<Epic["children"][number]> = {},
  ): Epic["children"][number] => ({
    number,
    title: `Child ${number}`,
    url: `https://gh/o/r/issues/${number}`,
    order,
    body: "",
    blockedBy: [],
    state: "ready",
    sessionId: null,
    prNumber: null,
    issueClosed: false,
    claimed: false,
    ...over,
  });
  const record = (repoPath: string, parentIssueNumber: number): Epic => ({
    repoPath,
    parentIssueNumber,
    parentTitle: `Epic ${parentIssueNumber}`,
    source: "native",
    children: [kid(31, 1, { state: "merged" }), kid(32, 2), kid(33, 3)],
    warnings: [],
    run: { repoPath, parentIssueNumber, mode: "auto", status: "idle" },
  });
  const summary30: EpicSummary = {
    parentIssueNumber: 30,
    parentTitle: "Epic 30",
    merged: 1,
    total: 3,
    status: "idle",
    source: "native",
  };
  function seed(issues: Issue[], epics: EpicSummary[] = [summary30], subIssues = [31, 32, 33]) {
    mockListIssues.mockResolvedValue({ slug: "o/r", webUrl: null, viewer: null, issues });
    mockGetEpics.mockResolvedValue({ epics, subIssues });
  }
  const openList = (active: number[] = []) => [
    issue(30, "Epic 30", active.includes(30) ? [ACTIVE_LABEL] : []),
    issue(32, "Child 32"),
    issue(33, "Child 33"),
    issue(40, "Single 40", active.includes(40) ? [ACTIVE_LABEL] : []),
  ];
  const selected = (key: string) => option(key)?.getAttribute("aria-selected");
  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }
  const renderAt = (number: number, parent: number | null, extra: Record<string, unknown> = {}) =>
    render(IssuesPanel, {
      repoPath: "/repo",
      onnewtask: noop,
      revealIssue: { number, parent },
      ...extra,
    });

  beforeEach(() => {
    mockGetIssue.mockReset();
    mockGetIssue.mockResolvedValue(null);
    mockEpic.mockImplementation(async (repoPath: string, parent: number) =>
      record(repoPath, parent),
    );
  });

  it("selects a listed single's row and scrolls it into view", async () => {
    seed(openList());
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    await renderAt(40, null);
    await expect.poll(() => selected("s:40")).toBe("true");
    await expect.poll(() => scroll.mock.contexts.includes(option("s:40")!)).toBe(true);
    // The reveal decides what opens: no epic is expanded by default.
    expect(option("c:30:32")).toBeNull();
  });

  it("stale parent metadata: an epic that no longer lists the issue → its own row", async () => {
    seed(openList());
    await renderAt(40, 30);
    await expect.poll(() => selected("s:40")).toBe("true");
  });

  it("reaches a single that a filter hides", async () => {
    pushIssueFilter({ hideActive: true });
    seed(openList([40]));
    await renderAt(40, null);
    await expect.poll(() => selected("s:40")).toBe("true");
  });

  it("shows and selects a closed single in a repo with no open issues", async () => {
    seed([], [], []);
    mockGetIssue.mockResolvedValue(issue(50, "Closed 50"));
    await renderAt(50, null);
    await expect.poll(() => selected("s:50")).toBe("true");
    expect(mockGetIssue).toHaveBeenCalledWith("/repo", 50);
    expect(document.querySelector(".issues-list")!.textContent).not.toContain(
      m.common_no_open_issues(),
    );
  });

  it("an epic child: waits for the cold record, then expands the epic and selects the child", async () => {
    pushIssueFilter({ hideActive: true });
    seed(openList([30]));
    const pending = deferred<Epic>();
    mockEpic.mockImplementation(() => pending.promise);
    await renderAt(32, 30);
    await expect.poll(() => mockEpic.mock.calls.length).toBeGreaterThan(0);
    // The filter hides the epic, and nothing is selected while its record loads.
    expect(option("e:30")).toBeNull();
    expect(document.querySelector("[aria-selected='true']")).toBeNull();

    pending.resolve(record("/repo", 30));
    await expect.poll(() => selected("c:30:32")).toBe("true");
    expect(option("e:30")).not.toBeNull();
    // An open epic's ready child keeps "start anyway", and the epic its run control.
    await expect
      .element(page.getByRole("button", { name: m.childrun_start_anyway() }))
      .toBeInTheDocument();
    await selectRow("e:30");
    await expect.poll(() => document.querySelector(".issue-detail .run-control")).not.toBeNull();
  });

  it("an epic child without parent metadata, its epic filtered: found through the epic records", async () => {
    pushIssueFilter({ hideActive: true });
    seed(openList([30]));
    await renderAt(33, null);
    await expect.poll(() => selected("c:30:33")).toBe("true");
    expect(option("e:30")).not.toBeNull();
    expect(mockEpic).toHaveBeenCalledWith("/repo", 30);
  });

  it("a Done row's child of a closed epic: the epic shows, read-only, with the child selected", async () => {
    seed([], [], []);
    mockGetIssue.mockImplementation(async (_repo: string, n: number) =>
      n === 30 ? issue(30, "Epic 30") : null,
    );
    // A drain that would let an open, idle epic start.
    const drain = {
      repoPath: "/repo",
      enabled: true,
      paused: false,
      reason: null,
      detail: null,
      queued: 0,
      inFlight: 0,
      max: 1,
      epicParent: null,
      runSummary: {
        leadingEpic: null,
        windingDown: [],
        slots: { used: 0, max: 1, holders: [] },
        next: [],
        after: [],
      },
    } as unknown as DrainStatus;
    await renderAt(32, 30, { drain });

    await expect.poll(() => selected("c:30:32")).toBe("true");
    expect(option("e:30")).not.toBeNull();
    // The child is selectable; its detail offers no "start anyway".
    await expect.poll(() => document.querySelector(".issue-detail")).not.toBeNull();
    expect(page.getByRole("button", { name: m.childrun_start_anyway() }).query()).toBeNull();

    // The epic's menu: no Start / Resume / Pause / End, and it reads closed.
    window.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse" }));
    option("e:30")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }),
    );
    const menu = () => document.querySelector<HTMLElement>(".ctx-menu");
    await expect.poll(menu).not.toBeNull();
    const labels = Array.from(menu()!.querySelectorAll(".cm-label")).map((l) => l.textContent);
    for (const run of [m.epic_start(), m.epicmenu_resume(), m.epic_pause(), m.epic_stop()])
      expect(labels).not.toContain(run);
    expect(menu()!.querySelector(".cm-heading")).toBeNull();
    expect(menu()!.querySelector(".cm-head")!.textContent).toContain(m.ctxmenu_state_closed());
    await userEvent.keyboard("{Escape}");
    await expect.poll(menu).toBeNull();

    // Selecting the epic shows no run control.
    await selectRow("e:30");
    await expect.poll(() => document.querySelector(".issue-detail")).not.toBeNull();
    expect(document.querySelector(".issue-detail .run-control")).toBeNull();
  });

  it("a result that lands after a repo switch commits nothing", async () => {
    seed([], [], []);
    const pending = deferred<Issue | null>();
    mockGetIssue.mockImplementation(() => pending.promise);
    const view = await renderAt(50, null);
    await expect.poll(() => mockGetIssue.mock.calls.length).toBe(1);

    await view.rerender({ repoPath: "/other", onnewtask: noop, revealIssue: null });
    await expect.poll(() => mockListIssues.mock.calls.some(([rp]) => rp === "/other")).toBe(true);
    pending.resolve(issue(50, "Closed 50"));
    await new Promise((r) => setTimeout(r, 50));
    expect(option("s:50")).toBeNull();
    expect(document.querySelector("[aria-selected='true']")).toBeNull();
  });
});
