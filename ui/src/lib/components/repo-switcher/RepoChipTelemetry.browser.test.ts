import { describe, it, expect, vi, beforeEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../../app.css";
import RepoChipTelemetry from "./RepoChipTelemetry.svelte";
import { HerdStore } from "#lib/store.svelte.js";
import DrainNoticeDialog from "./DrainNoticeDialog.svelte";
import type { BacklogPayload, DrainStatus } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";

const api = vi.hoisted(() => ({
  updateEpic: vi.fn(async () => ({})),
  listPullRequests: vi.fn(),
  getIssue: vi.fn(),
  getBacklog: vi.fn<() => Promise<BacklogPayload>>(),
  getDrainQueue: vi.fn(async () => []),
}));

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return { ...actual, ...api };
});

function drain(over: Partial<DrainStatus> = {}): DrainStatus {
  return {
    repoPath: "/repos/site",
    enabled: true,
    paused: false,
    reason: null,
    detail: null,
    queued: 1,
    inFlight: 0,
    max: 5,
    epicParent: 42,
    usageCeilingPct: 80,
    usageCeilingIgnored: false,
    ...over,
  };
}

const chip = (d: DrainStatus) => ({
  repoPath: d.repoPath,
  count: 1,
  mirrored: 0,
  paths: [d.repoPath],
  repo: null,
  label: d.repoPath.split("/").at(-1)!,
  iconKeys: [d.repoPath],
  drain: d,
});

const usageHold = (over: Partial<DrainStatus> = {}) =>
  drain({ paused: true, reason: "usage", detail: "81", ...over });

beforeEach(() => {
  api.updateEpic.mockClear();
});

describe("RepoChipTelemetry usage ceiling override", () => {
  it("an epic held at the usage ceiling offers ignoring it for that epic", async () => {
    render(RepoChipTelemetry, { chip: chip(usageHold()) });

    await expect
      .element(page.getByText(m.drain_paused_usage_ceiling({ pct: "81", ceiling: 80 })))
      .toBeInTheDocument();
    await page.getByRole("button", { name: m.drain_usage_ignore({ epic: 42 }) }).click();
    expect(api.updateEpic).toHaveBeenCalledWith("/repos/site", 42, { ignoreUsageCeiling: true });
  });

  it("no override for a label-mode drain held at the usage ceiling", async () => {
    render(RepoChipTelemetry, { chip: chip(usageHold({ epicParent: null })) });

    await expect
      .element(page.getByText(m.drain_paused_usage_ceiling({ pct: "81", ceiling: 80 })))
      .toBeInTheDocument();
    expect(
      page.getByRole("button", { name: m.drain_usage_ignore({ epic: 42 }) }).query(),
    ).toBeNull();
  });

  it("no override for another pause reason", async () => {
    render(RepoChipTelemetry, { chip: chip(drain({ paused: true, reason: "credits" })) });

    await expect.element(page.getByText(m.drain_paused_credits())).toBeInTheDocument();
    expect(
      page.getByRole("button", { name: m.drain_usage_ignore({ epic: 42 }) }).query(),
    ).toBeNull();
  });

  it("an epic running over the ceiling says so and offers respecting it again", async () => {
    render(RepoChipTelemetry, { chip: chip(drain({ usageCeilingIgnored: true })) });

    await expect.element(page.getByText(m.drain_usage_ignored({ epic: 42 }))).toBeInTheDocument();
    await page.getByRole("button", { name: m.drain_usage_respect() }).click();
    expect(api.updateEpic).toHaveBeenCalledWith("/repos/site", 42, { ignoreUsageCeiling: false });
  });
});

function renderNotices(d: DrainStatus) {
  const store = new HerdStore();
  const onclaims = vi.fn();
  const onbacklog = vi.fn();
  render(RepoChipTelemetry, {
    chip: chip(d),
    onnotice: async (notice) => {
      const view = await render(DrainNoticeDialog, {
        drain: notice,
        store,
        onclaims,
        onbacklog,
        onclose: () => void view.unmount(),
        onsettings: vi.fn(),
        onsession: vi.fn(),
      });
    },
  });
  return { store, onclaims, onbacklog };
}

it("explains simultaneous warnings separately and restores keyboard focus", async () => {
  await page.viewport(360, 640);
  const d = drain({
    repoPath: "/checkout/" + "long-repository-name".repeat(12),
    reason: "epic_base_stale",
    detail: "epic/42-test",
    paused: true,
    claimDiagnostics: [
      {
        number: 8,
        title: "Fix calendar",
        url: "",
        ownership: "unknown",
        evidence: "unknown",
        mergedPrs: [],
      },
    ],
  });
  const { onclaims, onbacklog } = renderNotices(d);
  const claims = page.getByRole("button", { name: m.drain_claims_status() });
  await claims.click();
  const modal = page.getByRole("dialog");
  await expect.element(modal.getByText("#8 Fix calendar")).toBeVisible();
  expect(modal.getByText("#42", { exact: true }).query()).toBeNull();
  expect(onclaims).not.toHaveBeenCalled();
  await modal.getByRole("button", { name: m.notice_open_claims() }).click();
  expect(onclaims).toHaveBeenCalledWith({ repoPath: d.repoPath, issue: undefined });
  const stale = page.getByRole("button", {
    name: m.drain_paused_epic_base_stale({ branch: d.detail! }),
  });
  stale.element().focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(modal.getByText(d.repoPath)).toBeVisible();
  await expect.element(modal.getByText(m.notice_stale())).toBeVisible();
  expect(modal.element().scrollWidth).toBeLessThanOrEqual(modal.element().clientWidth);
  await userEvent.keyboard("{Escape}");
  await page.viewport(1024, 768);
  await expect.element(stale).toHaveFocus();
  expect(onbacklog).not.toHaveBeenCalled();
});

it.each([true, false])(
  "awaits fresh backlog data and cancels dismissed navigation (dismiss: %s)",
  async (dismiss) => {
    const d = drain({ paused: true, reason: "epic_unreadable" });
    const { store, onbacklog } = renderNotices(d);
    store.backlog = { projects: [], pinnedPath: null, totals: { openIssues: 0, openPRs: 0 } };
    const pending = Promise.withResolvers<BacklogPayload>();
    api.getBacklog.mockReturnValueOnce(pending.promise);
    await page.getByRole("button", { name: m.drain_paused_epic_unreadable() }).click();
    await page.getByRole("button", { name: m.notice_open_epic({ number: 42 }) }).click();
    expect(onbacklog).not.toHaveBeenCalled();
    if (dismiss) await userEvent.keyboard("{Escape}");
    const fresh = { ...store.backlog, projects: [{ path: d.repoPath }] } as BacklogPayload;
    pending.resolve(fresh);
    if (dismiss) {
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      expect(onbacklog).not.toHaveBeenCalled();
    } else {
      await vi.waitFor(() => expect(onbacklog).toHaveBeenCalledWith(fresh, d.repoPath, 42));
    }
  },
);

it.each([true, false])(
  "opens a safe review link or the affected child (usable PR: %s)",
  async (usable) => {
    const d = drain({ reason: "changes_requested", detail: "Mac · #3 · PR #22", paused: true });
    api.listPullRequests.mockResolvedValue({
      prs: [{ number: 22, url: usable ? "https://forge.test/pull/22" : "javascript:alert(1)" }],
    });
    api.getIssue.mockResolvedValue({ url: "https://forge.test/issues/3" });
    renderNotices(d);
    await page.getByRole("button", { name: m.drain_paused_changes({ desig: d.detail! }) }).click();
    await expect
      .element(
        page.getByRole("link", {
          name: usable ? m.notice_open_pr({ number: 22 }) : m.notice_open_child({ number: 3 }),
        }),
      )
      .toHaveAttribute(
        "href",
        usable ? "https://forge.test/pull/22" : "https://forge.test/issues/3",
      );
    expect(api.listPullRequests).toHaveBeenCalledWith(d.repoPath);
  },
);

it("shows a failed claim check once even with earlier claim findings", async () => {
  renderNotices(
    drain({ paused: true, reason: "claim_check_failed", claimDiagnosticsFailed: true }),
  );
  expect(page.getByRole("button", { name: m.drain_claims_load_failed() }).all()).toHaveLength(1);
  await page.getByRole("button", { name: m.drain_claims_load_failed() }).click();
  await expect.element(page.getByText(m.notice_claim_failed())).toBeVisible();
});

it("keeps keyboard focus in the dialog while a remote PR is loading", async () => {
  const d = drain({ reason: "error", detail: "#3 · PR #22", paused: true });
  const pending = Promise.withResolvers<{ prs: { number: number; url: string }[] }>();
  api.listPullRequests.mockReturnValueOnce(pending.promise);
  renderNotices(d);
  await page.getByRole("button", { name: m.drain_paused_error({ desig: d.detail! }) }).click();
  const modal = page.getByRole("dialog");
  await expect.element(modal.getByRole("button", { name: m.common_loading() })).toBeVisible();
  pending.resolve({ prs: [{ number: 22, url: "https://forge.test/pull/22" }] });
  await expect.element(modal.getByRole("link")).toBeVisible();
  expect(modal.element().contains(document.activeElement)).toBe(true);
  await userEvent.keyboard("{Escape}");
  await expect.element(modal).not.toBeInTheDocument();
});

it("shows a failing repo-rules fetch next to a config_refresh_failed pause (#4303)", async () => {
  const retryAt = new Date(2026, 10, 29, 14, 5).getTime();
  render(RepoChipTelemetry, {
    chip: chip(
      drain({
        paused: true,
        reason: "config_refresh_failed",
        configFetchFailing: { failures: 3, retryAt },
      }),
    ),
  });
  const time = new Date(retryAt).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
  await expect
    .element(page.getByText(m.drain_config_fetch_failing({ failures: 3, time })))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: m.drain_paused_generic() })).toBeVisible();
});
