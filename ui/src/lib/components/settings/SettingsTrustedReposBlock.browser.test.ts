import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../../app.css";
import { dismissTrustedSandboxRepo, getTrustedSandboxRepos, putRepoConfig } from "#lib/api.js";
import { m } from "#lib/paraglide/messages.js";
import SettingsTrustedReposBlock from "./SettingsTrustedReposBlock.svelte";

vi.mock("#lib/api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("#lib/api.js")>()),
  getTrustedSandboxRepos: vi.fn(),
  dismissTrustedSandboxRepo: vi.fn(),
  putRepoConfig: vi.fn(),
}));

const mockList = vi.mocked(getTrustedSandboxRepos);
const mockDismiss = vi.mocked(dismissTrustedSandboxRepo);
const mockPut = vi.mocked(putRepoConfig);

// repoConfig is a module singleton, so every test uses its own repo paths.
let n = 0;
let root = "";
const repo = (name: string, drain = false, merge = false) => ({
  repoPath: `${root}/${name}`,
  name,
  autoDrainEnabled: drain,
  autoMergeEnabled: merge,
});

const moveBtn = (repo: string) =>
  page.getByRole("button", { name: m.settings_trusted_repos_move_aria({ repo }), exact: true });
const dismissBtn = (repo: string) =>
  page.getByRole("button", { name: m.settings_trusted_repos_dismiss_aria({ repo }), exact: true });
const shown = () =>
  [...document.querySelectorAll<HTMLElement>("[data-repo]")].map((el) => el.dataset.repo);

beforeEach(() => {
  root = `/repo/trusted-nudge-${++n}`;
  mockList.mockReset();
  mockDismiss.mockReset();
  mockPut.mockReset();
  mockDismiss.mockResolvedValue(undefined);
  mockPut.mockImplementation(async (_repo, patch) => ({ ...patch }) as never);
});

afterEach(() => {
  document.body.innerHTML = "";
});

it("renders nothing without a working sandbox backend", async () => {
  mockList.mockResolvedValue({ available: false, repos: [] });
  render(SettingsTrustedReposBlock);
  await vi.waitFor(() => expect(mockList).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 0));
  expect(document.querySelector("[data-testid='settings-trusted-repos']")).toBeNull();
});

it("lists the repos in server order with their drain and auto-merge tags", async () => {
  mockList.mockResolvedValue({
    available: true,
    repos: [repo("api", true, false), repo("web", false, true), repo("docs")],
  });
  render(SettingsTrustedReposBlock);
  await expect.element(moveBtn("api")).toBeVisible();
  expect(shown()).toEqual(["api", "web", "docs"]);
  const tags = (name: string) =>
    [...document.querySelectorAll(`[data-repo='${name}'] .tag`)].map((t) => t.textContent);
  expect(tags("api")).toEqual([m.settings_trusted_repos_drain()]);
  expect(tags("web")).toEqual([m.settings_trusted_repos_merge()]);
  expect(tags("docs")).toEqual([]);
  // the explanation uses the shared InfoTip affordance
  await expect
    .element(page.getByRole("button", { name: m.tooltip_trusted_repos_title() }))
    .toBeVisible();
});

it("Move to Standard writes the profile and drops the row", async () => {
  mockList.mockResolvedValue({ available: true, repos: [repo("api"), repo("web")] });
  render(SettingsTrustedReposBlock);
  await userEvent.click(moveBtn("api"));
  await vi.waitFor(() => expect(shown()).toEqual(["web"]));
  expect(mockPut).toHaveBeenCalledWith(`${root}/api`, { sandboxProfile: "standard" });
  expect(mockDismiss).not.toHaveBeenCalled();
});

it("a failed move keeps the row", async () => {
  mockList.mockResolvedValue({ available: true, repos: [repo("api")] });
  mockPut.mockRejectedValue(new Error("boom"));
  render(SettingsTrustedReposBlock);
  await userEvent.click(moveBtn("api"));
  await vi.waitFor(() => expect(mockPut).toHaveBeenCalled());
  await expect.element(moveBtn("api")).toBeEnabled();
  expect(shown()).toEqual(["api"]);
});

it("Dismiss posts the repo and drops the row without moving it", async () => {
  mockList.mockResolvedValue({ available: true, repos: [repo("api"), repo("web")] });
  render(SettingsTrustedReposBlock);
  await userEvent.click(dismissBtn("web"));
  await vi.waitFor(() => expect(shown()).toEqual(["api"]));
  expect(mockDismiss).toHaveBeenCalledWith(`${root}/web`);
  expect(mockPut).not.toHaveBeenCalled();
});
