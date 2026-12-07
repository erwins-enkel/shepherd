import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import type { Issue, Steer } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import IssueMenuLayer from "./IssueMenuLayer.svelte";
import IssueDetailsPopover from "./IssueDetailsPopover.svelte";

// A real, connected opener: the menu/popover measure their rect for positioning and
// restore focus to it on close.
let opener: HTMLButtonElement;
beforeEach(() => {
  opener = document.createElement("button");
  opener.textContent = "opener";
  document.body.appendChild(opener);
});
afterEach(() => {
  opener.remove();
  document.body.innerHTML = "";
});

function steer(id: string, label: string): Steer {
  return { id, label, text: `run ${label}`, inSteerBar: false, onIssues: true };
}

function issue(n: number): Issue {
  return {
    number: n,
    title: `Issue ${n}`,
    body: "The full issue body text.",
    url: `https://example.com/issues/${n}`,
    labels: ["bug", "p2"],
    createdAt: 0,
    assignees: [],
    author: "alice",
  };
}

const layerBase = (extra: Record<string, unknown> = {}) => ({
  menu: { issue: issue(42), x: 10, y: 10, opener, canSteer: true },
  details: null,
  steers: [] as Steer[],
  onopenissue: vi.fn(),
  onshowdetails: vi.fn(),
  onsteer: vi.fn(),
  onclosemenu: vi.fn(),
  onclosedetails: vi.fn(),
  ...extra,
});

const itemNames = () =>
  Array.from(document.querySelectorAll(".ctx-menu [role^='menuitem']")).map(
    (el) => el.getAttribute("aria-label") ?? el.querySelector(".cm-label")?.textContent,
  );

describe("IssueMenuLayer · issue menu", () => {
  it("shows the context line and Details + Open on GitHub, firing their callbacks", async () => {
    const onopenissue = vi.fn();
    const onshowdetails = vi.fn();
    await render(IssueMenuLayer, { props: layerBase({ onopenissue, onshowdetails }) });

    const head = document.querySelector(".ctx-menu .cm-head")!;
    expect(head.querySelector(".cm-id")!.textContent).toBe("#42");
    expect(head.querySelector(".cm-kind")!.textContent).toBe(m.ctxmenu_kind_issue());
    expect(head.querySelector(".cm-title")!.textContent).toBe("Issue 42");
    expect(itemNames()).toEqual([m.issuemenu_details(), m.ctxmenu_open_github()]);
    expect(
      page.getByRole("menu", { name: m.issuemenu_aria({ number: 42 }) }).query(),
    ).not.toBeNull();

    await page.getByRole("menuitem", { name: m.ctxmenu_open_github() }).click();
    expect(onopenissue).toHaveBeenCalledTimes(1);
    await page.getByRole("menuitem", { name: m.issuemenu_details() }).click();
    expect(onshowdetails).toHaveBeenCalledTimes(1);
  });

  it("orders ask, details, the start-as-task steers, open session, GitHub", async () => {
    const onsteer = vi.fn();
    const onask = vi.fn();
    const onopensession = vi.fn();
    const s = steer("s1", "Fix");
    await render(IssueMenuLayer, {
      props: layerBase({
        steers: [s],
        onsteer,
        onask,
        onopensession,
        session: { id: "sess-1", desig: "TASK-0412" },
      }),
    });

    expect(itemNames()).toEqual([
      m.operator_assistant_ask(),
      m.issuemenu_details(),
      m.issuemenu_inject_aria({ label: "Fix" }),
      m.ctxmenu_open_session(),
      m.ctxmenu_open_github(),
    ]);
    expect(document.querySelector(".ctx-menu .cm-heading")!.textContent).toBe(
      m.ctxmenu_group_start_task(),
    );
    expect(document.querySelector(".ctx-menu .cm-head")!.textContent).toContain(
      m.issuelist_running(),
    );
    expect(document.querySelector(".ctx-menu .cm-note.mono")!.textContent).toBe("TASK-0412");

    await page.getByRole("menuitem", { name: m.issuemenu_inject_aria({ label: "Fix" }) }).click();
    expect(onsteer).toHaveBeenCalledExactlyOnceWith(s);
  });

  it("hides the steer group, heading included, when canSteer is false (epic-parent rows)", async () => {
    await render(IssueMenuLayer, {
      props: layerBase({
        menu: { issue: issue(42), x: 10, y: 10, opener, canSteer: false, epic: true },
        steers: [steer("s1", "Fix")],
      }),
    });
    expect(itemNames()).toEqual([m.issuemenu_details(), m.ctxmenu_open_github()]);
    expect(document.querySelector(".ctx-menu .cm-heading")).toBeNull();
    expect(document.querySelector(".ctx-menu .cm-kind")!.textContent).toBe(m.ctxmenu_kind_epic());
  });

  it("Escape closes it AND preventDefaults, so a11yDialog (checks defaultPrevented) won't also close", async () => {
    const onclosemenu = vi.fn();
    await render(IssueMenuLayer, { props: layerBase({ onclosemenu }) });

    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(ev);

    expect(onclosemenu).toHaveBeenCalledTimes(1);
    // preventDefault ran: a11yDialog's Escape handler returns early on defaultPrevented,
    // so the host New Task dialog / backlog overlay does NOT close.
    expect(ev.defaultPrevented).toBe(true);
  });
});

const popBase = (extra: Record<string, unknown> = {}) => ({
  x: 10,
  y: 10,
  issue: issue(42),
  opener,
  onclose: vi.fn(),
  ...extra,
});

describe("IssueDetailsPopover", () => {
  it("renders number, author, title, labels and body", async () => {
    render(IssueDetailsPopover, { props: popBase() });
    const pop = document.querySelector(".issue-details")!;
    expect(pop.textContent).toContain("#42");
    expect(pop.textContent).toContain("Issue 42");
    expect(pop.textContent).toContain("The full issue body text.");
    expect(pop.querySelectorAll(".id-chip").length).toBe(2);
  });

  it("shows a no-description note when the body is empty", async () => {
    render(IssueDetailsPopover, { props: popBase({ issue: { ...issue(7), body: "" } }) });
    expect(document.querySelector(".issue-details")!.textContent).toContain(
      m.issuedetails_no_body(),
    );
  });

  it("Escape closes it AND preventDefaults (a11yDialog-safe)", async () => {
    const onclose = vi.fn();
    render(IssueDetailsPopover, { props: popBase({ onclose }) });
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(ev);
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
  });

  it("scrolling its OWN body does not dismiss it; scrolling behind it does", async () => {
    const onclose = vi.fn();
    render(IssueDetailsPopover, { props: popBase({ onclose }) });
    const body = document.querySelector(".issue-details .id-body")!;

    // Scroll originating inside the popover body → guarded, stays open.
    body.dispatchEvent(new Event("scroll", { bubbles: true }));
    expect(onclose).not.toHaveBeenCalled();

    // Scroll behind it (the list moving) → dismiss.
    document.body.dispatchEvent(new Event("scroll", { bubbles: true }));
    expect(onclose).toHaveBeenCalledTimes(1);
  });
});
