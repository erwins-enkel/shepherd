import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import { fileReadinessIssues, getReadinessIssues, getReadinessOverview } from "#lib/api.js";
import { m } from "#lib/paraglide/messages.js";
import type {
  BacklogPayload,
  OverviewCheck,
  ReadinessFileResult,
  ReadinessOverview,
  ScoredRepo,
} from "#lib/types.js";
import BacklogView from "./BacklogView.svelte";

vi.mock("#lib/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/api.js")>()),
  getReadinessOverview: vi.fn(),
  getReadinessIssues: vi.fn(),
  fileReadinessIssues: vi.fn(),
  getReadiness: vi.fn(() => new Promise(() => {})),
  listIssues: vi.fn(() => new Promise(() => {})),
  getEpics: vi.fn(() => new Promise(() => {})),
}));

const none = { core: [], smaller: [], new: [] };
function repo(name: string, o: Partial<ScoredRepo> = {}): ScoredRepo {
  return {
    status: "scored",
    source: { kind: "remote", branch: "main", sha: "396cdf8112233", refreshed: true },
    path: `/r/${name}`,
    name: `acme/${name}`,
    score: 50,
    before: 62,
    missing: { core: ["ci", "linter"], smaller: ["formatter"], new: ["check_entrypoint"] },
    autoDrain: false,
    autoMerge: false,
    autoLabel: "shepherd:auto",
    canFile: true,
    ...o,
  };
}
const check = (
  id: OverviewCheck["id"],
  tier: OverviewCheck["tier"],
  missing: number,
  o: Partial<OverviewCheck> = {},
): OverviewCheck => ({
  id,
  tier,
  weight: 8,
  since: "baseline",
  becomesCoreNext: false,
  operatorOnly: false,
  applicable: 4,
  missing,
  ...o,
});
function overview(): ReadinessOverview {
  return {
    version: "2.11.0",
    newVersions: ["2.11.0"],
    checks: [
      check("check_entrypoint", "new", 3, { becomesCoreNext: true }),
      check("ci", "core", 2),
      check("linter", "core", 2),
      check("formatter", "smaller", 2),
    ],
    repos: [
      repo("api"),
      repo("web", { autoDrain: true, score: 70 }),
      repo("tools", { missing: { ...none, new: ["check_entrypoint"] }, score: 90, before: 100 }),
      repo("done", { missing: none, score: 100, before: 100 }),
      {
        status: "not_scored",
        path: "/r/notes",
        name: "acme/notes",
        source: { kind: "remote", branch: "main", sha: "396cdf8112233", refreshed: true },
      },
      { status: "failed", path: "/r/locked", name: "acme/locked" },
    ],
  };
}

const payload: BacklogPayload = {
  pinnedPath: null,
  totals: { openIssues: 0, openPRs: 0 },
  projects: ["api", "web", "tools", "done"].map((n) => ({
    path: `/r/${n}`,
    display: `acme/${n}`,
    slug: `acme/${n}`,
    kind: "github",
    openIssues: 0,
    openPRs: 0,
    prKinds: null,
    workflows: null,
    ciStatus: null,
    hidden: false,
    pinned: false,
    defaultBranch: "main",
  })),
};

async function open(mobile = false) {
  await page.viewport(mobile ? 390 : 1280, 844);
  const noop = () => {};
  const view = render(BacklogView, {
    payload,
    mobile,
    onissue: noop,
    onpr: noop,
    onadopt: noop,
    onlaunchtrain: noop,
    onaddclone: noop,
    onaddfork: noop,
    onaddnewproject: noop,
  });
  await page.getByRole("button", { name: new RegExp(`^${m.repos_view_readiness()}`) }).click();
  return view;
}
const button = (name: string) => page.getByRole("button", { name, exact: true });
const box = (name: string) =>
  page.getByRole("checkbox", { name: m.readiness_ov_select({ repo: name }) });
const rowNames = () =>
  [...document.querySelectorAll("tbody .name")].map((e) => e.textContent?.trim());

beforeEach(() => {
  vi.mocked(getReadinessOverview).mockReset().mockResolvedValue(overview());
  vi.mocked(getReadinessIssues).mockReset().mockResolvedValue({ repos: [] });
  vi.mocked(fileReadinessIssues).mockReset();
});
afterEach(async () => {
  document.body.innerHTML = "";
  await page.viewport(1280, 900);
});

describe("desktop", () => {
  it("shows the count, the rule, the failed repo, and the unattended repo first", async () => {
    await open();
    await expect
      .element(page.getByRole("heading", { level: 2 }))
      .toMatchTextContent(/^2 of 4 repos are missing core checks/);
    await expect
      .element(button(m.repos_view_readiness_count_aria({ count: 2 })))
      .toHaveAttribute("aria-current", "page");
    await expect.element(page.getByText(/The list then has 3 repos/)).toBeInTheDocument();
    await expect.element(page.getByRole("alert")).toMatchTextContent(/acme\/locked/);
    await expect.element(page.getByText(m.readiness_ov_unscored({ count: 1 }))).toBeVisible();
    expect(rowNames()).toEqual(["acme/web", "acme/api"]);
  });

  it("names repos that couldn't be refreshed, and only then", async () => {
    await open();
    await expect.element(page.getByRole("heading", { level: 2 })).toBeVisible();
    await expect.element(page.getByText(/Couldn't refresh/)).not.toBeInTheDocument();
    document.body.innerHTML = "";
    const stale = overview();
    stale.repos[0] = repo("api", {
      source: { kind: "remote", branch: "main", sha: "a", refreshed: false },
    });
    vi.mocked(getReadinessOverview).mockResolvedValue(stale);
    await open();
    await expect.element(page.getByText(m.readiness_ov_stale({ repos: "acme/api" }))).toBeVisible();
  });

  it("files the selected repos and shows what happens next", async () => {
    const issue = (number: number) => ({ number, url: `https://x/${number}`, checks: [] });
    vi.mocked(fileReadinessIssues).mockResolvedValue({
      results: [
        { path: "/r/web", status: "filed", issue: issue(5), labelled: true },
        { path: "/r/api", status: "failed", reason: "create_failed" },
      ] satisfies ReadinessFileResult[],
    });
    await open();
    await expect.element(button(m.readiness_ov_select_none())).toBeDisabled();
    await box("acme/web").click();
    await box("acme/api").click();
    await expect
      .element(
        page.getByText(m.readiness_ov_split({ labels: "shepherd:auto", starts: 1, waits: 1 })),
      )
      .toBeVisible();
    await button(m.readiness_ov_file_other({ count: 2 })).click();
    expect(fileReadinessIssues).toHaveBeenCalledWith(["/r/web", "/r/api"], null);
    await expect.element(page.getByText(m.readiness_ov_filed_drain())).toBeVisible();
    await expect.element(page.getByRole("link", { name: "#5" })).toBeVisible();
    await expect.element(page.getByText(m.readiness_ov_fail_create())).toBeVisible();
    await expect.element(box("acme/api")).toBeEnabled();
  });

  it("a picked check lists all repos missing it and files only that check", async () => {
    vi.mocked(fileReadinessIssues).mockReturnValue(new Promise(() => {}));
    await open();
    await page.getByRole("button", { name: /3 of 4/ }).click();
    expect(rowNames()).toEqual(["acme/web", "acme/api", "acme/tools"]);
    await button(m.readiness_ov_file_aria({ repo: "acme/tools" })).click();
    expect(fileReadinessIssues).toHaveBeenCalledWith(["/r/tools"], "check_entrypoint");
    await expect.element(page.getByText(m.readiness_ov_filing())).toBeVisible();
  });

  it("an open issue replaces the file button; unreadable listings are named", async () => {
    vi.mocked(getReadinessIssues).mockResolvedValue({
      repos: [
        {
          path: "/r/api",
          state: "ok",
          issues: [
            {
              number: 9,
              url: "https://x/9",
              checks: ["ci", "linter", "formatter", "check_entrypoint"],
            },
          ],
        },
        { path: "/r/web", state: "unknown", issues: [] },
      ],
    });
    await open();
    await expect.element(page.getByRole("link", { name: "#9" })).toBeVisible();
    await expect.element(box("acme/api")).toBeDisabled();
    await expect.element(page.getByText(m.readiness_ov_issues_unknown({ count: 1 }))).toBeVisible();
  });

  it("a failed load shows an error with retry and no count", async () => {
    vi.mocked(getReadinessOverview).mockRejectedValueOnce(new Error("down"));
    await open();
    await expect.element(page.getByRole("alert")).toMatchTextContent(m.readiness_ov_load_error());
    await expect.element(button(m.repos_view_readiness())).toBeVisible();
    await button(m.readiness_ov_retry()).click();
    await expect.element(button(m.repos_view_readiness_count_aria({ count: 2 }))).toBeVisible();
  });

  it("opens a repo's scorecard and comes back to the same search", async () => {
    await open();
    await page.getByRole("searchbox").fill("ap");
    expect(rowNames()).toEqual(["acme/api"]);
    await button(m.readiness_ov_open({ repo: "acme/api" })).click();
    await expect.element(button(m.repos_view_all())).not.toBeInTheDocument();
    await button(m.repos_back_to_overview()).click();
    await expect.element(page.getByRole("searchbox")).toHaveValue("ap");
    expect(rowNames()).toEqual(["acme/api"]);
  });

  it("offers no way back for a repo opened from the grid", async () => {
    await open();
    await button(m.readiness_ov_open({ repo: "acme/api" })).click();
    await button(m.repos_back_to_overview()).click();
    await button(m.repos_view_all()).click();
    await page
      .getByRole("region")
      .getByRole("button", { name: /^(acme\/)?api\b/ })
      .click();
    await expect.element(button(m.repos_view_all())).not.toBeInTheDocument();
    await expect.element(button(m.repos_back_to_overview())).not.toBeInTheDocument();
  });

  it("reads open issues once while pending, and a late answer keeps what was filed", async () => {
    let answer!: (v: { repos: [] }) => void;
    vi.mocked(getReadinessIssues).mockReturnValue(new Promise((r) => (answer = r)));
    const all = ["ci", "linter", "formatter", "check_entrypoint"] as const;
    vi.mocked(fileReadinessIssues).mockResolvedValue({
      results: [
        {
          path: "/r/api",
          status: "already_open",
          issues: [{ number: 7, url: "https://x/7", checks: [...all] }],
        },
      ],
    });
    await open();
    await button(m.repos_view_all()).click();
    await button(m.repos_view_readiness_count_aria({ count: 2 })).click();
    await button(m.readiness_ov_file_aria({ repo: "acme/api" })).click();
    await expect.element(page.getByRole("link", { name: "#7" })).toBeVisible();
    expect(getReadinessIssues).toHaveBeenCalledTimes(1);
    answer({ repos: [] });
    await new Promise((r) => setTimeout(r, 50));
    await expect.element(page.getByRole("link", { name: "#7" })).toBeVisible();
  });
});

describe("phone", () => {
  it("lists by repo without checkboxes, then by check", async () => {
    await open(true);
    await expect.element(button(m.readiness_ov_open({ repo: "acme/web" }))).toBeVisible();
    expect(document.querySelectorAll("input[type=checkbox]").length).toBe(0);
    await button(m.readiness_ov_by_check_tab()).click();
    await page.getByRole("button", { name: /3 of 4/ }).click();
    await expect.element(button(m.readiness_ov_open({ repo: "acme/tools" }))).toBeVisible();
    await button(m.readiness_ov_all_checks()).click();
    await expect.element(page.getByRole("button", { name: /3 of 4/ })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  });
});
