import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import type { Issue, SlashCommand } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { listIssues, getCommands } from "#lib/api.js";
import { expectMinPx } from "#lib/test-support/geometry.js";
import { issuesFilter, pushIssueFilter, resetIssueFilter } from "#lib/test-support/issue-filter.js";
import { issueFilterSettings } from "#lib/issue-filter-settings.svelte.js";
import { repos } from "#lib/repos.svelte.js";

// Mock the API so no network fires; each test seeds the data it needs.
vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    listIssues: vi.fn(),
    getCommands: vi.fn(),
    // The default issue filter (#3019): seeded per test via pushIssueFilter; a write echoes
    // its patch, which the store merges onto the confirmed value.
    getSettings: vi.fn(async () => ({})),
    putIssueFilter: vi.fn(async (patch: object) => ({ issueFilter: patch })),
  };
});

const { default: PromptSources } = await import("./PromptSources.svelte");
const { IssueData } = await import("./new-task/issue-data.svelte");

const mockListIssues = vi.mocked(listIssues);
const mockGetCommands = vi.mocked(getCommands);

const noop = () => {};

/** The shared loader instance the panel renders from (NewTask owns it in the app).
 *  Seed mockListIssues BEFORE calling this — load() fires immediately. */
function makeIssueData(repoPath: string) {
  const d = new IssueData();
  d.load(repoPath);
  return d;
}

beforeEach(() => {
  resetIssueFilter();
  repos.entries = [];
  mockListIssues.mockReset();
  mockGetCommands.mockReset();
});

afterEach(() => {
  document.body.innerHTML = "";
});

function issue(n: number): Issue {
  return {
    number: n,
    title: `Issue number ${n} with a reasonably long title`,
    body: "",
    url: `https://example.com/issues/${n}`,
    labels: [],
    createdAt: 0,
    assignees: [], // unassigned → always visible regardless of the "mine" filter
  };
}

function command(n: number, providers?: SlashCommand["providers"]): SlashCommand {
  return {
    name: `command-${n}`,
    description: `Description for command ${n}`,
    scope: "project",
    providers,
    invocations: providers
      ? (Object.fromEntries(
          providers.map((p) => [p, p === "codex" ? `$command-${n}` : `/command-${n}`]),
        ) as SlashCommand["invocations"])
      : undefined,
  };
}

// Asserts the sticky .ps-filter-bar cleanly covers the rows scrolling behind it:
// pinned to the scrollport top (no band above it) and spanning the full row width
// (no transparent side strips). Both fail on the pre-fix CSS — see the bug repro.
function assertStickyCovers() {
  const body = document.querySelector(".ps-body") as HTMLElement;
  const bar = document.querySelector(".ps-body .ps-filter-bar") as HTMLElement;
  const row = document.querySelector(".ps-body .row") as HTMLElement;
  expect(body).not.toBeNull();
  expect(bar).not.toBeNull();
  expect(row).not.toBeNull();

  // The list must actually overflow, else "sticky while scrolling" is untested.
  expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
  body.scrollTop = 60;
  expect(body.scrollTop).toBeGreaterThan(0);

  const bodyRect = body.getBoundingClientRect();
  const barRect = bar.getBoundingClientRect();
  const rowRect = row.getBoundingClientRect();

  // Top coverage: the bar is pinned to the scrollport top (pre-fix the 4px
  // .ps-body top padding pinned it at bodyTop+4, leaving a bleed band above).
  expect(barRect.top).toBeLessThanOrEqual(bodyRect.top + 1);
  // Horizontal coverage: the bar spans the full row width (pre-fix the 8px side
  // margins left it narrower than the rows, so text bled around it).
  expect(barRect.left).toBeLessThanOrEqual(rowRect.left + 1);
  expect(barRect.right + 1).toBeGreaterThanOrEqual(rowRect.right);
}

describe("PromptSources filter bar (popover + sticky coverage)", () => {
  it("Issues tab: Filters trigger renders, opening it shows checkboxes, toggling hides in-progress issues", async () => {
    // Reset filter state so hide-in-progress is OFF (default) before this test.
    issuesFilter.setActive(false);

    const activeIssue = { ...issue(1), title: "Active issue", labels: ["shepherd:active"] };
    const plainIssue = { ...issue(2), title: "Plain issue" };
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [activeIssue, plainIssue],
      viewer: "me",
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });

    // Wait for the issues to load.
    await expect
      .poll(() => document.querySelectorAll(".ps-body .issue-source-row").length)
      .toBeGreaterThan(0);

    // The Filters trigger chip renders in the panel header.
    const head = document.querySelector(".ps-head");
    expect(head).not.toBeNull();
    const triggerBtn = head!.querySelector<HTMLButtonElement>(".filter-chip");
    expect(triggerBtn).not.toBeNull();
    expect(triggerBtn!.textContent).toContain(m.issue_filter_button());

    // Open the popover — the checkboxes become available.
    triggerBtn!.click();
    await expect
      .poll(() => document.querySelector("[popover] input[type=checkbox]"))
      .not.toBeNull();

    // Find and click the "hide in progress" checkbox row.
    const checkboxes = document.querySelectorAll<HTMLInputElement>(
      "[popover] input[type=checkbox]",
    );
    const activeLabel = m.issues_filter_active_label();
    const activeCheckbox = [...checkboxes].find((cb) => {
      const row = cb.closest("label");
      return row?.textContent?.includes(activeLabel);
    });
    expect(activeCheckbox).toBeTruthy();

    // Both issues visible before toggling.
    const titles = () =>
      [...document.querySelectorAll(".ps-body .issue-source-row .issue-list-title")].map((el) =>
        el.textContent?.trim(),
      );
    expect(titles()).toContain("Active issue");
    expect(titles()).toContain("Plain issue");

    // Toggle hide-in-progress ON → shepherd:active issue disappears.
    activeCheckbox!.click();
    await expect.poll(() => titles()).not.toContain("Active issue");
    expect(titles()).toContain("Plain issue");

    // Clean up filter state.
    issuesFilter.setActive(false);
  });

  it("Issues tab: a flagged fetch error shows 'couldn't load', not 'no open issues'", async () => {
    // Empty list but error set (e.g. rate-limited forge) — must read as a
    // failure, not as the repo genuinely having zero open issues.
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
      error: "fetch_failed",
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });

    await expect
      .poll(() => document.querySelector(".ps-body")?.textContent)
      .toContain(m.common_issues_load_failed());
    expect(document.querySelector(".ps-body")?.textContent).not.toContain(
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
    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });

    await expect
      .poll(() => document.querySelector(".ps-body")?.textContent)
      .toContain(m.common_issues_entire());
    expect(document.querySelector(".ps-body")?.textContent).not.toContain(
      m.common_no_open_issues(),
    );
  });

  it("Issues tab: a lightweight repo names the mode instead of blaming a missing upstream", async () => {
    // LocalForge reports a null slug too, so without the flag this lands on the
    // "no GitHub upstream" branch and sends the operator hunting on GitHub for a
    // mode they switched on in Shepherd.
    mockListIssues.mockResolvedValue({
      slug: null,
      webUrl: null,
      issues: [],
      viewer: null,
      lightweight: true,
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });

    await expect
      .poll(() => document.querySelector(".ps-body")?.textContent)
      .toContain(m.common_issues_lightweight());
    const body = document.querySelector(".ps-body")?.textContent;
    expect(body).not.toContain(m.promptsources_no_github());
    expect(body).not.toContain(m.common_issues_load_failed());
  });

  it("Issues tab: the load-failed state offers an inline retry that re-fetches in place", async () => {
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
        issues: [issue(1)],
        viewer: null,
      });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });

    await expect
      .poll(() => document.querySelector(".ps-body .retry-link")?.textContent)
      .toBe(m.common_retry());
    (document.querySelector(".ps-body .retry-link") as HTMLButtonElement).click();

    // The retry resolves into the SAME panel — no reopen, no navigation.
    await expect
      .poll(() => document.querySelector(".ps-body")?.textContent)
      .toContain(issue(1).title);
    expect(document.querySelector(".ps-body")?.textContent).not.toContain(
      m.common_issues_load_failed(),
    );
    expect(mockListIssues).toHaveBeenCalledTimes(2);
  });

  // "Couldn't load" alone leaves the operator guessing at a rate limit when the real
  // cause may be an expired login — so name the gh transports that actually ran.
  it("Issues tab: the load-failed state names each gh transport that failed", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
      error: "fetch_failed",
      attempts: [
        {
          transport: "cli",
          reason: "rate_limit",
          status: 403,
          detail: "gh: API rate limit exceeded (HTTP 403)",
        },
        { transport: "rest", reason: "http", status: 502, detail: "gh: Server Error (HTTP 502)" },
      ],
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });

    await expect
      .poll(() => document.querySelector(".ps-body")?.textContent)
      .toContain(m.issues_attempts_label());
    const lines = Array.from(document.querySelectorAll(".ps-body .attempt")).map(
      (el) => el.textContent?.replace(/\s+/g, " ").trim() ?? "",
    );
    // Preferred transport first: the order is the diagnosis.
    expect(lines).toEqual([
      `${m.issues_transport_cli()} → ${m.issues_attempt_rate_limit()}`,
      `${m.issues_transport_rest()} → ${m.issues_attempt_http({ status: 502 })}`,
    ]);
    // The raw gh message rides along for AT and for hover, without polluting the DOM text.
    expect(document.querySelector(".ps-body .attempt")?.getAttribute("aria-description")).toBe(
      "gh: API rate limit exceeded (HTTP 403)",
    );
  });

  it("Issues tab: a single executed transport is reported as one line, not a truncated pair", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
      error: "fetch_failed",
      attempts: [{ transport: "cli", reason: "gh_missing", detail: "spawn gh ENOENT" }],
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });

    await expect.poll(() => document.querySelectorAll(".ps-body .attempt").length).toBe(1);
    expect(document.querySelector(".ps-body .attempt")?.textContent).toContain(
      m.issues_attempt_gh_missing(),
    );
  });

  it("Issues tab: a failure without a transport trail reads exactly as before", async () => {
    // Gitea/local forges and client-side rejections carry no trail — the failure
    // sentence and the retry must still stand alone.
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
      error: "fetch_failed",
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });

    await expect
      .poll(() => document.querySelector(".ps-body")?.textContent)
      .toContain(m.common_issues_load_failed());
    expect(document.querySelector(".ps-body")?.textContent).not.toContain(
      m.issues_attempts_label(),
    );
    expect(document.querySelectorAll(".ps-body .attempt")).toHaveLength(0);
  });

  it("Commands tab: search-input bar covers the rows behind it", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
    });
    mockGetCommands.mockResolvedValue({
      commands: Array.from({ length: 20 }, (_, i) => command(i)),
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });

    // Switch to the Commands tab.
    const commandsTab = [...document.querySelectorAll<HTMLButtonElement>(".tabs .tab")].find(
      (b) => b.textContent?.trim() === m.promptsources_commands_tab(),
    );
    expect(commandsTab).toBeTruthy();
    commandsTab!.click();

    await expect.poll(() => document.querySelectorAll(".ps-body .row").length).toBeGreaterThan(10);
    await expect.poll(() => document.querySelector(".ps-body .ps-filter-bar")).toBeTruthy();
    // The search input lives inside the sticky bar wrapper.
    expect(document.querySelector(".ps-body .ps-filter-bar .cmd-filter")).not.toBeNull();

    assertStickyCovers();
  });

  it("Commands tab: fallback picker uses a Codex invocation for Codex-only commands", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
    });
    mockGetCommands.mockResolvedValue({
      commands: [command(1, ["codex"])],
    });
    const onpick = vi.fn();

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick,
      onpickissue: noop,
    });

    const commandsTab = [...document.querySelectorAll<HTMLButtonElement>(".tabs .tab")].find(
      (b) => b.textContent?.trim() === m.promptsources_commands_tab(),
    );
    expect(commandsTab).toBeTruthy();
    commandsTab!.click();

    await expect.poll(() => document.querySelector(".ps-body .row")).not.toBeNull();
    (document.querySelector(".ps-body .row") as HTMLButtonElement).click();

    expect(onpick).toHaveBeenCalledWith("$command-1 ");
  });

  it("Commands tab: browsing-only Codex plugin rows are disabled", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [],
      viewer: null,
    });
    mockGetCommands.mockResolvedValue({
      commands: [
        {
          name: "github",
          description: "GitHub workflows",
          scope: "plugin",
          kind: "plugin",
          providers: ["codex"],
          invocations: {},
        },
      ],
    });
    const onpick = vi.fn();

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      agentProvider: "codex",
      onpick,
      onpickissue: noop,
    });

    const commandsTab = [...document.querySelectorAll<HTMLButtonElement>(".tabs .tab")].find(
      (b) => b.textContent?.trim() === m.promptsources_commands_tab(),
    );
    expect(commandsTab).toBeTruthy();
    commandsTab!.click();

    await expect.poll(() => document.querySelector(".ps-body .row.disabled")).not.toBeNull();
    const row = document.querySelector<HTMLButtonElement>(".ps-body .row.disabled");
    expect(row?.disabled).toBe(true);
    row!.click();
    expect(onpick).not.toHaveBeenCalled();
  });
});

describe("PromptSources label chips (responsive 1↔2 cap)", () => {
  // Issue with 3 labels → wide shows 2 chips + "+1", narrow shows 1 chip + "+2".
  const threeLabelIssue = () => ({
    ...issue(1),
    title: "Three label issue",
    labels: ["enhancement", "reliability", "perf"],
  });

  const shown = (el: Element | null) =>
    !!el && getComputedStyle(el as HTMLElement).display !== "none";
  // Real label chips (excludes the "+N" more-counters).
  const visibleChips = () =>
    [
      ...document.querySelectorAll(
        ".ps-body .issue-source-row .issue-label-chip:not(.issue-label-more)",
      ),
    ].filter(shown);
  const moreWide = () =>
    document.querySelector<HTMLElement>(".ps-body .issue-source-row .more-wide");
  const moreNarrow = () =>
    document.querySelector<HTMLElement>(".ps-body .issue-source-row .more-narrow");

  afterEach(async () => {
    // Restore a wide viewport so a leaked narrow width can't perturb the layout
    // assertions in the sticky-cover suite (which measures element rects).
    await page.viewport(1024, 768);
  });

  it("wide pane (≥520px): 2 chips + '+1', narrow counter hidden", async () => {
    await page.viewport(900, 800);
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [threeLabelIssue()],
      viewer: null,
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });
    await expect
      .poll(() => document.querySelectorAll(".ps-body .issue-source-row").length)
      .toBeGreaterThan(0);

    // Two visible label chips (default/wide regime).
    await expect.poll(() => visibleChips().length).toBe(2);
    // Wide "+N" counts the labels beyond the 2 shown (len - 2 = 1); narrow one hidden.
    expect(shown(moreWide())).toBe(true);
    expect(moreWide()!.textContent).toContain(m.issuechips_more({ count: 1 }));
    expect(shown(moreNarrow())).toBe(false);
  });

  it("narrow pane (<520px): 1 chip + '+2', 2nd chip + wide counter hidden", async () => {
    await page.viewport(400, 800);
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [threeLabelIssue()],
      viewer: null,
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });
    await expect
      .poll(() => document.querySelectorAll(".ps-body .issue-source-row").length)
      .toBeGreaterThan(0);

    // The media-query fallback: only 1 chip visible; the 2nd chip is in the DOM but hidden.
    await expect.poll(() => visibleChips().length).toBe(1);
    const chip2 = document.querySelector(".ps-body .issue-source-row .issue-label-second");
    expect(chip2).not.toBeNull();
    expect(shown(chip2)).toBe(false);
    // Narrow "+N" counts labels beyond the 1 shown (len - 1 = 2); wide one hidden.
    expect(shown(moreWide())).toBe(false);
    expect(shown(moreNarrow())).toBe(true);
    expect(moreNarrow()!.textContent).toContain(m.issuechips_more({ count: 2 }));

    const hitSize = parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--mobile-actionbar-hit"),
    );
    expectMinPx(
      document.querySelector<HTMLElement>(".issue-source-row")!.getBoundingClientRect().height,
      hitSize,
      "issue source row hit-target",
    );
  });
});

describe("PromptSources collapsed rows + show-all expansion", () => {
  it("keeps all matching issues available across tab and repo changes in browse mode", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: Array.from({ length: 50 }, (_, i) => issue(i + 1)),
      viewer: null,
    });
    mockGetCommands.mockResolvedValue({ commands: [command(1)] });
    const issueData = makeIssueData("/repo");
    const props = {
      repoPath: "/repo",
      issueData,
      onpick: noop,
      onpickissue: noop,
      compactIssues: false,
    };
    const view = await render(PromptSources, props);
    const rowCount = () => document.querySelectorAll(".issue-source-row").length;
    await expect.poll(rowCount).toBe(50);
    expect(document.querySelector(".more-row")).toBeNull();
    await page.getByRole("button", { name: m.promptsources_commands_tab(), exact: true }).click();
    await page.getByRole("button", { name: m.promptsources_issues_tab(), exact: true }).click();
    await expect.poll(rowCount).toBe(50);
    await view.rerender({ ...props, repoPath: "/other" });
    await issueData.load("/other");
    await expect.poll(rowCount).toBe(50);
    expect(document.querySelector(".more-row")).toBeNull();
  });

  it("collapses to 3 rows with an expander; activating it reveals all and collapses back", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: Array.from({ length: 12 }, (_, i) => issue(i + 1)),
      viewer: null,
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });

    // Collapsed: exactly 3 rows + the "9 more" expander (keyboard-activatable button).
    await expect.poll(() => document.querySelectorAll(".ps-body .issue-source-row").length).toBe(3);
    const more = document.querySelector<HTMLButtonElement>(".ps-body .more-row");
    expect(more).not.toBeNull();
    expect(more!.textContent).toContain(m.promptsources_more_row({ count: 9 }));

    // Expand (a real <button>, so Enter/Space work natively) → every issue selectable.
    more!.click();
    await expect
      .poll(() => document.querySelectorAll(".ps-body .issue-source-row").length)
      .toBe(12);
    expect(document.querySelector(".ps-body .more-row")!.textContent).toContain(
      m.promptsources_collapse_row(),
    );

    // Collapse back.
    (document.querySelector(".ps-body .more-row") as HTMLButtonElement).click();
    await expect.poll(() => document.querySelectorAll(".ps-body .issue-source-row").length).toBe(3);
  });

  it("renders from the shared loader: one listIssues call per repo selection", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: [issue(1)],
      viewer: null,
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });
    await expect.poll(() => document.querySelectorAll(".ps-body .issue-source-row").length).toBe(1);
    // The panel itself fetches nothing — the single load() above is the only call.
    expect(mockListIssues).toHaveBeenCalledTimes(1);
  });

  it("shows the open count in the header", async () => {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      issues: Array.from({ length: 5 }, (_, i) => issue(i + 1)),
      viewer: null,
    });

    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });
    await expect
      .poll(() => document.querySelector(".ps-head .open-count")?.textContent)
      .toContain(m.promptsources_open_count({ count: 5 }));
  });
});

describe("PromptSources default issue filter (#3019)", () => {
  const titles = () =>
    [...document.querySelectorAll(".ps-body .issue-source-row .issue-list-title")].map((el) =>
      el.textContent?.trim(),
    );
  function seed() {
    mockListIssues.mockResolvedValue({
      slug: "owner/repo",
      webUrl: null,
      viewer: "me",
      issues: [
        { ...issue(1), title: "Mine", assignees: ["me"] },
        { ...issue(2), title: "Unassigned" },
        { ...issue(3), title: "Theirs", assignees: ["other"] },
        { ...issue(4), title: "Docs", labels: ["docs"] },
      ],
    });
    render(PromptSources, {
      repoPath: "/repo",
      issueData: makeIssueData("/repo"),
      onpick: noop,
      onpickissue: noop,
    });
  }

  it("honors the server setting and follows a pushed change without a reload", async () => {
    pushIssueFilter({ scope: "mine_unassigned", hiddenLabels: ["docs"] });
    seed();
    await expect.poll(() => titles()).toEqual(["Mine", "Unassigned"]);
    // A settings:issue-filter push (written in the Backlog, Up Next or Settings).
    issueFilterSettings.apply({ ...issueFilterSettings.effective, scope: "mine" });
    await expect.poll(() => titles()).toEqual(["Mine"]);
    issueFilterSettings.apply({
      ...issueFilterSettings.effective,
      scope: "mine_unassigned",
      hiddenLabels: [],
    });
    await expect.poll(() => titles()).toEqual(["Mine", "Unassigned", "Docs"]);
  });

  it("names the fork rule when it hides a fork repo's issues", async () => {
    repos.entries = [
      { name: "repo", path: "/repo", realPath: "/repo", display: "repo", isFork: true },
    ] as typeof repos.entries;
    pushIssueFilter({ forks: "hide" });
    seed();
    await expect.poll(() => document.body.textContent).toContain(m.issues_filter_all_forks());
  });
});
