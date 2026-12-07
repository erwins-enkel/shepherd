import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../app.css";
import EpicGroupMenu from "./EpicGroupMenu.svelte";
import type { DrainRunSummary, DrainStatus, Epic, EpicChild } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { toasts } from "#lib/toasts.svelte.js";
import { ApiError } from "#lib/api.js";

const api = vi.hoisted(() => ({
  updateEpic: vi.fn(async () => ({})),
  approveEpicNext: vi.fn(async () => ({})),
  unqueueEpic: vi.fn(async () => ({})),
  importEpic: vi.fn(async () => ({
    subIssuesAdded: 1,
    dependenciesAdded: 0,
    skipped: 0,
    unresolved: [] as number[],
  })),
}));

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return { ...actual, ...api };
});

const REPO = "/repo/a";
const child = (number: number, url = `https://github.com/o/r/issues/${number}`): EpicChild => ({
  number,
  title: `child ${number}`,
  url,
  order: number,
  body: "",
  blockedBy: [],
  state: "ready",
  sessionId: null,
  prNumber: null,
  issueClosed: false,
  claimed: false,
});
const epic = (run: Partial<Epic["run"]> = {}, over: Partial<Epic> = {}): Epic => ({
  repoPath: REPO,
  parentIssueNumber: 10,
  parentTitle: "Epic 10",
  source: "native",
  children: [child(11)],
  warnings: [],
  run: { repoPath: REPO, parentIssueNumber: 10, mode: "auto", status: "running", ...run },
  ...over,
});
const summary = (over: Partial<DrainRunSummary> = {}): DrainRunSummary => ({
  leadingEpic: 10,
  windingDown: [],
  slots: { used: 0, max: 1, holders: [] },
  next: [],
  after: [],
  ...over,
});
const drain = (over: Partial<DrainStatus> = {}): DrainStatus => ({
  repoPath: REPO,
  enabled: true,
  paused: false,
  reason: null,
  detail: null,
  queued: 0,
  inFlight: 0,
  max: 1,
  epicParent: 10,
  runSummary: summary(),
  ...over,
});

let opener: HTMLButtonElement;
beforeEach(() => {
  vi.clearAllMocks();
  opener = document.createElement("button");
  opener.textContent = "opener";
  document.body.appendChild(opener);
});
afterEach(() => {
  opener.remove();
  document.body.innerHTML = "";
});

const props = (extra: Record<string, unknown> = {}) => ({
  repoPath: REPO,
  parent: 10,
  title: "Epic 10",
  epic: epic(),
  drain: drain(),
  x: 10,
  y: 10,
  opener,
  ondiagnose: vi.fn(),
  onclose: vi.fn(),
  ...extra,
});
const item = (name: string) => page.getByRole("menuitem", { name, exact: true });
// An armed two-click item reads its question, then "click again".
const armed = (question: string) =>
  page.getByRole("menuitem", { name: `${question} ${m.ctxmenu_confirm_again()}` });
const menu = () => document.querySelector<HTMLElement>(".ctx-menu");

describe("EpicGroupMenu", () => {
  it("renders on the shared scaffold: context line, then the menu's blocks", async () => {
    render(EpicGroupMenu, props());
    await expect.element(page.getByRole("menu", { name: m.epicmenu_label() })).toBeVisible();
    expect(menu()!.querySelector(".cm-id")!.textContent).toBe("#10");
    expect(menu()!.querySelector(".cm-kind.accent")!.textContent).toBe(m.ctxmenu_kind_epic());
    expect(menu()!.querySelector(".cm-heading")!.textContent).toBe(m.ctxmenu_group_run());
    expect(opener.hasAttribute("data-ctx-target")).toBe(true);
  });

  it("running: pauses in one click and offers no start", async () => {
    const p = props();
    render(EpicGroupMenu, p);
    await expect.element(item(m.epic_pause())).toBeVisible();
    expect(item(m.epic_start()).query()).toBeNull();
    expect(item(m.epicmenu_resume()).query()).toBeNull();
    await item(m.epic_pause()).click();
    expect(api.updateEpic).toHaveBeenCalledWith(REPO, 10, { status: "paused" }, {});
    expect(p.onclose).toHaveBeenCalled();
  });

  it("paused: resume takes a second click and never supersedes", async () => {
    render(EpicGroupMenu, props({ epic: epic({ status: "paused" }) }));
    await item(m.epicmenu_resume()).click();
    expect(api.updateEpic).not.toHaveBeenCalled();
    await armed(m.hold_cta_epic_resume_arm()).click();
    expect(api.updateEpic).toHaveBeenCalledWith(
      REPO,
      10,
      { status: "running" },
      { noSupersede: true },
    );
  });

  it("a leader that appeared before the write stays in place: the refused start is a toast", async () => {
    // The snapshot has nothing leading, so Start is offered; the server meanwhile has a leader.
    api.updateEpic.mockRejectedValueOnce(new ApiError(409, "another epic leads", undefined, true));
    const info = vi.spyOn(toasts, "info");
    render(
      EpicGroupMenu,
      props({
        epic: epic({ status: "idle" }),
        drain: drain({ epicParent: null, runSummary: summary({ leadingEpic: null }) }),
      }),
    );
    await item(m.epic_start()).click();
    await armed(m.hold_cta_epic_start_arm()).click();
    expect(api.updateEpic).toHaveBeenCalledExactlyOnceWith(
      REPO,
      10,
      { status: "running" },
      { noSupersede: true },
    );
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(m.epic_update_failed(), expect.anything()),
    );
    info.mockRestore();
  });

  it("stop takes a second click and names the queued epic that follows", async () => {
    render(EpicGroupMenu, props({ drain: drain({ runSummary: summary({ queued: [30] }) }) }));
    const stop = item(m.epic_stop());
    await expect.element(stop).toHaveAttribute("title", m.epic_stop_promotes_title({ epic: 30 }));
    await stop.click();
    expect(api.updateEpic).not.toHaveBeenCalled();
    await armed(m.epicmenu_stop_confirm()).click();
    expect(api.updateEpic).toHaveBeenCalledWith(REPO, 10, { status: "idle" });
  });

  it("approves the next child while an attended run waits", async () => {
    render(
      EpicGroupMenu,
      props({ epic: epic({ mode: "attended" }), drain: drain({ reason: "awaiting_approval" }) }),
    );
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: m.epicmenu_attended() }))
      .toHaveAttribute("aria-checked", "true");
    await item(m.epic_approve_next()).click();
    expect(api.approveEpicNext).toHaveBeenCalledWith(REPO, 10);
  });

  it("toggles the mode in one click", async () => {
    render(EpicGroupMenu, props());
    await page.getByRole("menuitemcheckbox", { name: m.epicmenu_attended() }).click();
    expect(api.updateEpic).toHaveBeenCalledWith(REPO, 10, { mode: "attended" }, {});
  });

  it("queued: unqueues instead of starting or stopping", async () => {
    const queued = drain({
      epicParent: 20,
      runSummary: summary({ leadingEpic: 20, queued: [10] }),
    });
    render(EpicGroupMenu, props({ epic: epic({ status: "idle" }), drain: queued }));
    await expect.element(item(m.epic_unqueue())).toBeVisible();
    expect(item(m.epic_start()).query()).toBeNull();
    expect(item(m.epic_stop()).query()).toBeNull();
    await item(m.epic_unqueue()).click();
    expect(api.unqueueEpic).toHaveBeenCalledWith(REPO, 10);
  });

  describe("import structure (a markdown epic)", () => {
    const markdown = () => props({ epic: epic({}, { source: "markdown" }) });

    it("imports without a toast when every link was written", async () => {
      const info = vi.spyOn(toasts, "info");
      render(EpicGroupMenu, markdown());
      await item(m.epic_import()).click();
      expect(api.importEpic).toHaveBeenCalledWith(REPO, 10);
      await new Promise((r) => setTimeout(r, 0));
      expect(info).not.toHaveBeenCalled();
      info.mockRestore();
    });

    it("a rejected import is a toast", async () => {
      api.importEpic.mockRejectedValueOnce(new Error("offline"));
      const info = vi.spyOn(toasts, "info");
      render(EpicGroupMenu, markdown());
      await item(m.epic_import()).click();
      await vi.waitFor(() =>
        expect(info).toHaveBeenCalledWith(m.epic_import_failed(), expect.anything()),
      );
      info.mockRestore();
    });

    it("links it couldn't write are a toast, though the request succeeded", async () => {
      api.importEpic.mockResolvedValueOnce({
        subIssuesAdded: 2,
        dependenciesAdded: 0,
        skipped: 0,
        unresolved: [12, 13],
      });
      const info = vi.spyOn(toasts, "info");
      render(EpicGroupMenu, markdown());
      await item(m.epic_import()).click();
      await vi.waitFor(() =>
        expect(info).toHaveBeenCalledWith(
          m.epic_import_unresolved({ issues: "#12, #13" }),
          expect.anything(),
        ),
      );
      info.mockRestore();
    });

    it("a native epic has nothing to import", async () => {
      render(EpicGroupMenu, props());
      await expect.element(item(m.epic_pause())).toBeVisible();
      expect(item(m.epic_import()).query()).toBeNull();
    });
  });

  it("hands details, the assistant and diagnosis to the host, and opens the parent issue", async () => {
    const ondetails = vi.fn();
    const onask = vi.fn();
    const ondiagnose = vi.fn();
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    // No child carries a URL (markdown members missing from the open list): the record's own
    // parentUrl is what GitHub opens.
    const withParentUrl = epic(
      {},
      { parentUrl: "https://github.com/o/r/issues/10", children: [child(11, "")] },
    );
    const { rerender } = await render(
      EpicGroupMenu,
      props({ epic: withParentUrl, ondetails, onask, ondiagnose }),
    );
    await item(m.issuemenu_details()).click();
    expect(ondetails).toHaveBeenCalledOnce();
    await rerender(props({ epic: withParentUrl, ondetails, onask, ondiagnose }));
    await item(m.operator_assistant_ask()).click();
    expect(onask).toHaveBeenCalledOnce();
    await item(m.epic_diag_open()).click();
    expect(ondiagnose).toHaveBeenCalledOnce();
    await item(m.ctxmenu_open_github()).click();
    expect(open).toHaveBeenCalledWith(
      "https://github.com/o/r/issues/10",
      "_blank",
      "noopener,noreferrer",
    );
    open.mockRestore();
    // without hosts for details/assistant those items stay away
    await rerender(props({ ondetails: undefined, onask: undefined }));
    await expect.element(item(m.epic_diag_open())).toBeVisible();
    expect(item(m.issuemenu_details()).query()).toBeNull();
    expect(item(m.operator_assistant_ask()).query()).toBeNull();
  });

  it("without the record: the context line from the summary, no run or danger block", async () => {
    render(
      EpicGroupMenu,
      props({
        epic: undefined,
        summary: { status: "paused", merged: 1, total: 3 },
        issueUrl: "https://github.com/o/r/issues/10",
      }),
    );
    await expect.element(item(m.epic_diag_open())).toBeVisible();
    expect(menu()!.querySelector(".cm-state")!.textContent!.trim()).toBe(m.ctxmenu_state_paused());
    expect(menu()!.querySelector(".cm-heading")).toBeNull();
    expect(item(m.epic_stop()).query()).toBeNull();
    await expect.element(item(m.ctxmenu_open_github())).toBeVisible();
  });

  it("a failed request surfaces as a toast", async () => {
    api.updateEpic.mockRejectedValueOnce(new Error("offline"));
    const info = vi.spyOn(toasts, "info");
    render(EpicGroupMenu, props());
    await item(m.epic_pause()).click();
    await vi.waitFor(() =>
      expect(info).toHaveBeenCalledWith(m.epic_update_failed(), expect.anything()),
    );
    info.mockRestore();
  });

  it("closes on Escape and moves focus with the arrow keys", async () => {
    const p = props();
    render(EpicGroupMenu, p);
    await expect.element(item(m.epic_diag_open())).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(item(m.epic_pause())).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(p.onclose).toHaveBeenCalled();
  });
});
