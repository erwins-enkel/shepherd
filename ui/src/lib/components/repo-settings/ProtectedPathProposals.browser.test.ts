import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import { getRepoConfig, proposeProtectedPaths, putRepoConfig } from "#lib/api.js";
import { m } from "#lib/paraglide/messages.js";
import { repoConfig } from "#lib/reviews.svelte.js";

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    getRepoConfig: vi.fn(),
    proposeProtectedPaths: vi.fn(),
    putRepoConfig: vi.fn(),
  };
});

const { default: ProtectedPathProposals } = await import("./ProtectedPathProposals.svelte");
const mockPropose = vi.mocked(proposeProtectedPaths);
const mockPut = vi.mocked(putRepoConfig);
const mockConfig = vi.mocked(getRepoConfig);

// #4599: accepted proposals join the repo's protected list; rejected or ignored ones never do.

let n = 0;
let repo = "";
const DEFAULTS = [".github/**", ".claude/**"];

const runBtn = () => page.getByRole("button", { name: m.reposettings_protected_proposals_run() });
const acceptBtn = (path: string) =>
  page.getByRole("button", { name: m.reposettings_protected_proposals_accept_aria({ path }) });
const rejectBtn = (path: string) =>
  page.getByRole("button", { name: m.reposettings_protected_proposals_reject_aria({ path }) });

beforeEach(() => {
  repo = `/repo/protected-proposals-${++n}`;
  mockPropose.mockReset();
  mockPut.mockReset();
  mockConfig.mockReset();
  mockConfig.mockResolvedValue({
    protectedPaths: null,
    protectedPathsDefault: DEFAULTS,
  } as never);
  mockPut.mockImplementation(async (_repo, patch) => ({ ...patch }) as never);
  mockPropose.mockResolvedValue({
    status: "ok",
    scanned: 30,
    proposals: [
      { path: "infra/deploy.sh", tier: "riskiest", prs: [{ number: 12, title: "deploy" }] },
      { path: "db/m.sql", tier: "riskiest", prs: [{ number: 9, title: "migration" }] },
      { path: "auth/x.ts", tier: "riskiest", prs: [{ number: 7, title: "auth" }] },
    ],
  });
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("ProtectedPathProposals", () => {
  it("shows path, tier and source PRs; accept adds to the list, reject and ignore don't", async () => {
    await repoConfig.ensure(repo);
    render(ProtectedPathProposals, { repoPath: repo });
    await runBtn().click();
    expect(mockPropose).toHaveBeenCalledWith(repo, 30);
    await expect.element(page.getByText("infra/deploy.sh")).toBeVisible();
    await expect.element(page.getByText("#12")).toBeVisible();
    await expect
      .element(page.getByText(m.reposettings_protected_proposals_tier_riskiest()).first())
      .toBeVisible();

    await rejectBtn("db/m.sql").click();
    await expect.element(page.getByText("db/m.sql")).not.toBeInTheDocument();
    expect(mockPut).not.toHaveBeenCalled();

    await acceptBtn("infra/deploy.sh").click();
    await expect.poll(() => mockPut.mock.calls.length).toBe(1);
    expect(mockPut).toHaveBeenCalledWith(repo, {
      protectedPaths: [...DEFAULTS, "infra/deploy.sh"],
    });
    await expect.element(page.getByText("infra/deploy.sh")).not.toBeInTheDocument();
    // auth/x.ts is ignored: still offered, never written.
    await expect.element(page.getByText("auth/x.ts")).toBeVisible();
    expect(mockPut).toHaveBeenCalledTimes(1);
  });

  it("a failed Accept keeps the proposal and says so", async () => {
    await repoConfig.ensure(repo);
    mockPut.mockRejectedValue(new Error("boom"));
    render(ProtectedPathProposals, { repoPath: repo });
    await runBtn().click();
    await acceptBtn("infra/deploy.sh").click();
    await expect
      .element(
        page.getByText(
          m.reposettings_protected_proposals_accept_failed({ path: "infra/deploy.sh" }),
        ),
      )
      .toBeVisible();
    await expect.element(acceptBtn("infra/deploy.sh")).toBeVisible();
  });

  it("renders nothing on a local-only (lightweight) repo", async () => {
    mockConfig.mockResolvedValue({
      repoMode: "lightweight",
      protectedPathsDefault: DEFAULTS,
    } as never);
    await repoConfig.ensure(repo);
    render(ProtectedPathProposals, { repoPath: repo });
    await expect.poll(() => document.querySelector(".pp")).toBeNull();
    expect(document.body.textContent).not.toContain(m.reposettings_protected_proposals_run());
  });

  it("passes the chosen PR count", async () => {
    render(ProtectedPathProposals, { repoPath: repo });
    await page.getByLabelText(m.reposettings_protected_proposals_limit()).fill("50");
    await runBtn().click();
    expect(mockPropose).toHaveBeenCalledWith(repo, 50);
  });

  it("no proposals (incl. malformed classifier output) reads as an empty result", async () => {
    mockPropose.mockResolvedValue({ status: "ok", scanned: 30, proposals: [] });
    render(ProtectedPathProposals, { repoPath: repo });
    await runBtn().click();
    await expect
      .element(page.getByText(m.reposettings_protected_proposals_empty({ count: 30 })))
      .toBeVisible();
  });

  it("a classifier timeout says try again", async () => {
    mockPropose.mockResolvedValue({ status: "failed", cause: "timeout" });
    render(ProtectedPathProposals, { repoPath: repo });
    await runBtn().click();
    await expect
      .element(page.getByText(m.reposettings_protected_proposals_timeout()))
      .toBeVisible();
  });
});
