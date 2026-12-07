import { describe, it, expect, vi, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import HerdDoneList from "./HerdDoneList.svelte";
import { m } from "#lib/paraglide/messages.js";
import type { Session } from "#lib/types.js";
import { THEMES, expectQuietLegible } from "#lib/test-support/contrast.js";
import { recaps } from "#lib/recaps.svelte.js";
import type { Recap } from "#lib/types.js";

afterEach(() => {
  document.body.innerHTML = "";
});

const done = (id: string): Session =>
  ({
    id,
    desig: `TASK-${id}`,
    name: `name ${id}`,
    prompt: "",
    repoPath: "/repo/x",
    updatedAt: 0,
    archivedAt: 0,
  }) as unknown as Session;

const props = (extra: Record<string, unknown> = {}) => ({
  doneList: [done("a"), done("b")],
  doneSelectedId: null,
  nowMs: 1000,
  ...extra,
});

function row(id: string): HTMLElement {
  return document.querySelector<HTMLElement>(`.done-row[data-unit-id="${id}"]`)!;
}

describe("HerdDoneList bring-back context menu", () => {
  it("right-click opens a menu whose confirmed Bring back restores that row", async () => {
    const onbringback = vi.fn();
    render(HerdDoneList, { props: props({ onbringback }) });

    const e = new MouseEvent("contextmenu", {
      button: 2,
      clientX: 40,
      clientY: 40,
      bubbles: true,
      cancelable: true,
    });
    row("b").dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    const item = page.getByRole("menuitem", { name: m.donerecap_bringback() });
    await item.click();
    expect(onbringback).not.toHaveBeenCalled();
    await page.getByRole("menuitem", { name: m.donerecap_bringback_confirm() }).click();

    expect(onbringback).toHaveBeenCalledExactlyOnceWith("b");
    expect(document.querySelector(".ctx-menu")).toBeNull();
  });

  it("offers Ask the assistant, which asks about the row's desig and closes the menu", async () => {
    const onaskassistant = vi.fn();
    render(HerdDoneList, { props: props({ onaskassistant }) });

    const e = new MouseEvent("contextmenu", {
      clientX: 40,
      clientY: 40,
      bubbles: true,
      cancelable: true,
    });
    row("b").dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
    expect(page.getByRole("menuitem", { name: m.donerecap_bringback() }).query()).toBeNull();
    await page.getByRole("menuitem", { name: m.operator_assistant_ask() }).click();

    expect(onaskassistant).toHaveBeenCalledExactlyOnceWith("TASK-b");
    expect(document.querySelector(".ctx-menu")).toBeNull();
  });

  it("shows Bring back and Ask the assistant together when both are wired", async () => {
    render(HerdDoneList, { props: props({ onbringback: vi.fn(), onaskassistant: vi.fn() }) });
    row("a").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await expect
      .element(page.getByRole("menuitem", { name: m.donerecap_bringback() }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("menuitem", { name: m.operator_assistant_ask() }))
      .toBeInTheDocument();
  });

  it("leaves the native context menu alone without onbringback or onaskassistant", async () => {
    render(HerdDoneList, { props: props() });
    const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    row("a").dispatchEvent(e);
    expect(e.defaultPrevented).toBe(false);
    expect(document.querySelector(".ctx-menu")).toBeNull();
  });

  // #3892: the session menu on the shared scaffold — its context line, Bring back under ARCHIVE,
  // and the two jump targets where the finished session has an issue and a PR.
  it("names the session as finished and groups Bring back under Archive", async () => {
    render(HerdDoneList, { props: props({ onbringback: vi.fn(), onaskassistant: vi.fn() }) });
    row("a").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await expect.element(page.getByRole("menu")).toBeInTheDocument();
    const head = document.querySelector(".cm-head")!;
    expect(head.querySelector(".cm-id")!.textContent).toBe("TASK-a");
    expect(head.querySelector(".cm-kind")!.textContent).toBe(m.ctxmenu_kind_session());
    expect(head.textContent).toContain(m.ctxmenu_state_finished());
    expect(head.querySelector(".cm-title")!.textContent).toBe("name a");
    const bring = page.getByRole("menuitem", { name: m.donerecap_bringback() }).element();
    expect(bring.closest(".cm-group")!.querySelector(".cm-heading")!.textContent).toBe(
      m.ctxmenu_group_archive(),
    );
  });

  it("Go to #N hands the row's repo, issue and epic to the page", async () => {
    const onjumpissue = vi.fn();
    const list = [{ ...done("a"), issueNumber: 12, epicParent: 10 } as Session, done("b")];
    render(HerdDoneList, { props: props({ doneList: list, onjumpissue }) });
    // a row without an issue has nothing to offer here: native menu
    const plain = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    row("b").dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(false);

    row("a").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await page.getByRole("menuitem", { name: m.ctxmenu_jump_to({ number: 12 }) }).click();
    expect(onjumpissue).toHaveBeenCalledExactlyOnceWith("/repo/x", 12, 10);
    expect(document.querySelector(".ctx-menu")).toBeNull();
  });

  it("an archived row with a PR offers Open PR #N and opens the PR it ended with", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    try {
      const list = [
        { ...done("a"), prNumber: 42, prUrl: "https://github.com/o/r/pull/42" } as Session,
        { ...done("b"), prNumber: 43, prUrl: "javascript:alert(1)" } as Session,
      ];
      render(HerdDoneList, { props: props({ doneList: list }) });
      const unsafe = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      row("b").dispatchEvent(unsafe);
      expect(unsafe.defaultPrevented).toBe(false);

      row("a").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      const item = page.getByRole("menuitem", { name: m.ctxmenu_open_pr() });
      await expect.element(item).toBeInTheDocument();
      expect(item.element().querySelector(".cm-note")!.textContent).toBe("#42");
      await item.click();
      expect(open).toHaveBeenCalledExactlyOnceWith(
        "https://github.com/o/r/pull/42",
        "_blank",
        "noopener,noreferrer",
      );
    } finally {
      open.mockRestore();
    }
  });
});

// #3283: slate (--status-done) is 3.0:1 on the panel — a parked verdict word reads muted.
describe("HerdDoneList parked verdict contrast", () => {
  afterEach(() => {
    recaps.map = {};
    document.documentElement.removeAttribute("data-theme");
  });
  for (const theme of THEMES) {
    it(`keeps the parked verdict legible and un-green: ${theme}`, async () => {
      document.documentElement.dataset.theme = theme;
      recaps.map = {
        a: { state: "ready", verdict: "parked", sessionId: "a" } as unknown as Recap,
      };
      render(HerdDoneList, { props: props() });
      await expect.element(page.getByText(m.recap_verdict_parked())).toBeInTheDocument();
      expectQuietLegible(document.querySelector<HTMLElement>(".done-verdict")!);
    });
  }
});
