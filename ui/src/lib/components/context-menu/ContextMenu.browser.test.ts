import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../../app.css";
import { m } from "#lib/paraglide/messages.js";
import { openDialogs } from "#lib/open-dialogs.svelte.js";
import ContextMenu from "./ContextMenu.svelte";
import { ARM_MS, type CtxItem, type CtxModel } from "./model";

// A real, connected opener: the menu frames it while open and gives focus back on close.
let opener: HTMLButtonElement;
beforeEach(async () => {
  // vitest's default browser viewport (414×896) is the phone layout: the popover tests pin a
  // desktop one; the sheet's own describe sets a phone one.
  await page.viewport(1024, 768);
  opener = document.createElement("button");
  opener.textContent = "opener";
  document.body.appendChild(opener);
});
afterEach(async () => {
  vi.useRealTimers();
  opener.remove();
  document.body.innerHTML = "";
  await page.viewport(1024, 768);
});

function item(key: string, extra: Partial<CtxItem> = {}): CtxItem {
  return { key, icon: "·", label: `Item ${key}`, onselect: vi.fn(), ...extra };
}

function model(over: Partial<CtxModel> = {}): CtxModel {
  return {
    head: {
      id: "#3842",
      kind: "Issue",
      state: { label: "open · 40 minutes ago", tone: "idle" },
      title: "A row title",
    },
    groups: [
      { key: "understand", items: [item("ask"), item("details")] },
      { key: "steer", heading: "Start as task", items: [item("fix")] },
      { key: "open", items: [item("github")] },
    ],
    ...over,
  };
}

function props(over: Record<string, unknown> = {}) {
  return { x: 10, y: 10, label: "Actions", model: model(), opener, onclose: vi.fn(), ...over };
}

const menu = () => document.querySelector<HTMLElement>(".ctx-menu")!;
const items = () => Array.from(document.querySelectorAll<HTMLButtonElement>(".cm-item"));
const focusedLabel = () =>
  (document.activeElement as HTMLElement | null)?.querySelector(".cm-label")?.textContent;

describe("ContextMenu", () => {
  it("renders the context line (not focusable) and focuses the first item", async () => {
    await render(ContextMenu, props());
    const head = document.querySelector<HTMLElement>(".cm-head")!;
    expect(head.querySelector(".cm-id")!.textContent).toBe("#3842");
    expect(head.querySelector(".cm-kind")!.textContent).toBe("Issue");
    expect(head.textContent).toContain("open · 40 minutes ago");
    expect(head.querySelector(".cm-title")!.textContent).toBe("A row title");
    expect(head.tabIndex).toBe(-1);
    expect(menu().getAttribute("aria-describedby")).toBe(head.id);
    await expect.poll(() => document.activeElement).toBe(items()[0]);
  });

  it("drops an empty group with its heading; headings are not focusable", async () => {
    await render(
      ContextMenu,
      props({
        model: model({
          groups: [
            { key: "understand", items: [item("ask")] },
            { key: "steer", heading: "Start as task", items: [] },
            { key: "run", heading: "Run", items: [item("pause")] },
          ],
        }),
      }),
    );
    const headings = Array.from(document.querySelectorAll(".cm-heading")).map((h) => h.textContent);
    expect(headings).toEqual(["Run"]);
    expect(document.querySelectorAll(".cm-group").length).toBe(2);
    expect(document.querySelectorAll(".cm-sep").length).toBe(2);
    expect(document.querySelector(".cm-group[aria-label='Run']")?.getAttribute("role")).toBe(
      "group",
    );
  });

  it("arrows, Home/End and Tab rotate through the items only", async () => {
    await render(ContextMenu, props());
    await expect.poll(focusedLabel).toBe("Item ask");
    await userEvent.keyboard("{ArrowDown}");
    expect(focusedLabel()).toBe("Item details");
    await userEvent.keyboard("{ArrowDown}");
    expect(focusedLabel()).toBe("Item fix");
    await userEvent.keyboard("{End}");
    expect(focusedLabel()).toBe("Item github");
    await userEvent.keyboard("{ArrowDown}");
    expect(focusedLabel()).toBe("Item ask");
    await userEvent.keyboard("{ArrowUp}");
    expect(focusedLabel()).toBe("Item github");
    await userEvent.keyboard("{Home}");
    expect(focusedLabel()).toBe("Item ask");
    await userEvent.keyboard("{Tab}");
    expect(focusedLabel()).toBe("Item details");
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
    expect(focusedLabel()).toBe("Item ask");
  });

  it("plain keystrokes stay in the menu; an ancestor's keydown listener never sees them", async () => {
    const onAncestorKey = vi.fn();
    document.body.addEventListener("keydown", onAncestorKey);
    try {
      await render(ContextMenu, props());
      await expect.poll(focusedLabel).toBe("Item ask");
      await userEvent.keyboard("{ArrowDown}{ArrowUp}{ArrowRight}a");
      expect(onAncestorKey).not.toHaveBeenCalled();
      expect(menu()).not.toBeNull();
    } finally {
      document.body.removeEventListener("keydown", onAncestorKey);
    }
  });

  it("renders a checkbox item with aria-checked and a mono note", async () => {
    await render(
      ContextMenu,
      props({
        model: model({
          groups: [
            {
              key: "g",
              items: [
                item("attended", { checked: true }),
                item("session", { note: "TASK-0412", noteMono: true }),
              ],
            },
          ],
        }),
      }),
    );
    const [box, session] = items();
    expect(box!.getAttribute("role")).toBe("menuitemcheckbox");
    expect(box!.getAttribute("aria-checked")).toBe("true");
    expect(session!.getAttribute("role")).toBe("menuitem");
    expect(session!.hasAttribute("aria-checked")).toBe(false);
    const note = session!.querySelector(".cm-note")!;
    expect(note.textContent).toBe("TASK-0412");
    expect(note.classList.contains("mono")).toBe(true);
  });

  it("an item fires once and closes the menu", async () => {
    const onclose = vi.fn();
    const ask = item("ask");
    await render(
      ContextMenu,
      props({ onclose, model: model({ groups: [{ key: "g", items: [ask] }] }) }),
    );
    await page.getByRole("menuitem", { name: "Item ask" }).click();
    expect(ask.onselect).toHaveBeenCalledTimes(1);
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("Escape closes it AND preventDefaults, so a host a11yDialog stays open", async () => {
    const onclose = vi.fn();
    await render(ContextMenu, props({ onclose }));
    const ev = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(ev);
    expect(onclose).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
  });

  it("a pointerdown outside closes it; one inside does not", async () => {
    const onclose = vi.fn();
    await render(ContextMenu, props({ onclose }));
    items()[0]!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(onclose).not.toHaveBeenCalled();
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("frames the opener while open and gives focus back on close", async () => {
    const view = await render(ContextMenu, props());
    expect(opener.hasAttribute("data-ctx-target")).toBe(true);
    expect(getComputedStyle(opener).outlineStyle).toBe("solid");
    await expect.poll(() => document.activeElement).toBe(items()[0]);
    await view.unmount();
    expect(opener.hasAttribute("data-ctx-target")).toBe(false);
    await expect.poll(() => document.activeElement).toBe(opener);
  });

  it("gives focus to returnFocus instead of the opener on Esc", async () => {
    const list = document.createElement("div");
    list.tabIndex = 0;
    document.body.appendChild(list);
    let view: Awaited<ReturnType<typeof render>> | null = null;
    const onclose = vi.fn(() => void view?.unmount());
    view = await render(ContextMenu, props({ onclose, returnFocus: list }));
    await expect.poll(() => document.activeElement).toBe(items()[0]);
    await userEvent.keyboard("{Escape}");
    expect(onclose).toHaveBeenCalledTimes(1);
    await expect.poll(() => document.activeElement).toBe(list);
    expect(opener.hasAttribute("data-ctx-target")).toBe(false);
  });

  it("keeps the browser's own menu away: a contextmenu inside it is prevented", async () => {
    await render(ContextMenu, props());
    const ev = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    items()[0]!.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });

  it("closes once its opener leaves the document", async () => {
    const onclose = vi.fn();
    await render(ContextMenu, props({ onclose }));
    expect(onclose).not.toHaveBeenCalled();
    opener.remove();
    await expect.poll(() => onclose.mock.calls.length).toBe(1);
  });

  it("on the desktop it is a popover: no scrim, no dialog", async () => {
    await render(ContextMenu, props());
    expect(menu()).not.toBeNull();
    expect(menu().classList.contains("sheet")).toBe(false);
    expect(document.querySelector(".scrim")).toBeNull();
    expect(document.querySelector("[role='dialog']")).toBeNull();
  });

  it("with no item, focus falls back to the menu itself — also when the last one goes", async () => {
    const one = model({ groups: [{ key: "g", items: [item("a")] }] });
    const view = await render(ContextMenu, props({ model: one }));
    await expect.poll(focusedLabel).toBe("Item a");
    await view.rerender(props({ model: model({ groups: [] }) }));
    await expect.poll(() => document.activeElement).toBe(menu());
  });

  describe("anchored to a trigger (⋯)", () => {
    // A trigger near the top right, as the detail head's ⋯.
    function trigger(top = 100): HTMLButtonElement {
      Object.assign(opener.style, { position: "fixed", top: `${top}px`, right: "40px" });
      opener.textContent = "⋯";
      return opener;
    }
    const at = () => {
      const r = opener.getBoundingClientRect();
      return { x: r.left, y: r.bottom + 4 };
    };

    it("hangs below it, right-aligned; its own pointerdown toggles instead of dismissing", async () => {
      trigger();
      const onclose = vi.fn();
      await render(ContextMenu, props({ ...at(), onclose, anchored: true }));
      const a = opener.getBoundingClientRect();
      await expect
        .poll(() => Math.round(menu().getBoundingClientRect().right))
        .toBe(Math.round(a.right));
      expect(menu().getBoundingClientRect().top).toBeGreaterThanOrEqual(a.bottom);
      opener.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      expect(onclose).not.toHaveBeenCalled();
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      expect(onclose).toHaveBeenCalledTimes(1);
    });
  });

  // Short, but still the desktop layout: the phone layout starts at a height of 600px.
  describe("on a short screen", () => {
    const many = () =>
      model({
        groups: [{ key: "g", items: Array.from({ length: 40 }, (_, i) => item(String(i))) }],
      });

    it("stays inside the viewport, scrolls inside, and keeps every item reachable", async () => {
      await page.viewport(1024, 640);
      const onclose = vi.fn();
      await render(ContextMenu, props({ onclose, y: 500, model: many() }));
      await expect.poll(() => menu().getBoundingClientRect().bottom).toBeLessThanOrEqual(640);
      const r = menu().getBoundingClientRect();
      expect(r.top).toBeGreaterThanOrEqual(0);
      expect(menu().scrollHeight).toBeGreaterThan(menu().clientHeight);

      await expect.poll(focusedLabel).toBe("Item 0");
      await userEvent.keyboard("{End}");
      expect(focusedLabel()).toBe("Item 39");
      const last = items()[39]!.getBoundingClientRect();
      const box = menu().getBoundingClientRect();
      expect(last.top).toBeGreaterThanOrEqual(box.top);
      expect(last.bottom).toBeLessThanOrEqual(box.bottom);

      // Its own scroll keeps it open; scrolling behind it closes it.
      menu().dispatchEvent(new Event("scroll"));
      expect(onclose).not.toHaveBeenCalled();
      document.dispatchEvent(new Event("scroll"));
      expect(onclose).toHaveBeenCalledTimes(1);
    });

    it("re-clamps when it grows after opening near the bottom edge", async () => {
      await page.viewport(1024, 700);
      const small = model({ groups: [{ key: "g", items: [item("a"), item("b")] }] });
      const view = await render(ContextMenu, props({ y: 660, model: small }));
      await expect.poll(() => menu().getBoundingClientRect().bottom).toBeLessThanOrEqual(692);

      const grown = model({
        groups: [{ key: "g", items: ["a", "b", "c", "d", "e", "f"].map((k) => item(k)) }],
      });
      await view.rerender(props({ y: 660, model: grown }));
      await expect.poll(() => items().length).toBe(6);
      await expect.poll(() => menu().getBoundingClientRect().bottom).toBeLessThanOrEqual(692);
      for (const b of items()) {
        const r = b.getBoundingClientRect();
        expect(r.top).toBeGreaterThanOrEqual(0);
        expect(r.bottom).toBeLessThanOrEqual(700);
      }
    });
  });

  describe("when the focused item goes away", () => {
    const keys = (ks: string[]) => model({ groups: [{ key: "g", items: ks.map((k) => item(k)) }] });

    it("focus moves to the item now at its place, and the keyboard keeps working", async () => {
      const view = await render(ContextMenu, props({ model: keys(["a", "b", "c", "d"]) }));
      await expect.poll(focusedLabel).toBe("Item a");
      await userEvent.keyboard("{ArrowDown}");
      expect(focusedLabel()).toBe("Item b");

      await view.rerender(props({ model: keys(["a", "c", "d"]) }));
      await expect.poll(focusedLabel).toBe("Item c");
      await userEvent.keyboard("{ArrowDown}");
      expect(focusedLabel()).toBe("Item d");
      await userEvent.keyboard("{ArrowUp}");
      expect(focusedLabel()).toBe("Item c");
      await userEvent.keyboard("{Tab}");
      expect(focusedLabel()).toBe("Item d");
    });

    it("removing the focused last item focuses the new last item", async () => {
      const view = await render(ContextMenu, props({ model: keys(["a", "b", "c"]) }));
      await expect.poll(focusedLabel).toBe("Item a");
      await userEvent.keyboard("{End}");
      expect(focusedLabel()).toBe("Item c");
      await view.rerender(props({ model: keys(["a", "b"]) }));
      await expect.poll(focusedLabel).toBe("Item b");
    });
  });

  describe("two-click confirm", () => {
    const danger = () => item("end", { icon: "■", label: "End epic", confirm: "End the epic?" });
    const label = () => items()[0]!.querySelector(".cm-label")!.textContent;
    const icon = () => items()[0]!.querySelector(".cm-icon")!.textContent;
    const note = () => items()[0]!.querySelector(".cm-note")?.textContent ?? null;

    it("the first click arms (⚠, question, click again); the second fires and closes", async () => {
      const onclose = vi.fn();
      const end = danger();
      await render(ContextMenu, props({ onclose, model: model({ groups: [], danger: [end] }) }));
      expect(items()[0]!.closest(".cm-group")!.classList.contains("danger")).toBe(true);
      expect(label()).toBe("End epic");

      items()[0]!.click();
      await expect.poll(label).toBe("End the epic?");
      expect(icon()).toBe("⚠");
      expect(note()).toBe(m.ctxmenu_confirm_again());
      expect(items()[0]!.classList.contains("armed")).toBe(true);
      expect(end.onselect).not.toHaveBeenCalled();
      expect(onclose).not.toHaveBeenCalled();

      items()[0]!.click();
      expect(end.onselect).toHaveBeenCalledTimes(1);
      expect(onclose).toHaveBeenCalledTimes(1);
    });

    it(`falls back after ${ARM_MS} ms`, async () => {
      const end = danger();
      await render(ContextMenu, props({ model: model({ groups: [], danger: [end] }) }));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      items()[0]!.click();
      await expect.poll(label).toBe("End the epic?");
      vi.advanceTimersByTime(ARM_MS - 1);
      expect(label()).toBe("End the epic?");
      vi.advanceTimersByTime(1);
      await expect.poll(label).toBe("End epic");
      expect(icon()).toBe("■");
      expect(note()).toBeNull();
      // Back to the first click: arming again, not firing.
      items()[0]!.click();
      expect(end.onselect).not.toHaveBeenCalled();
    });

    it("closing the menu clears the timer", async () => {
      const view = await render(
        ContextMenu,
        props({ model: model({ groups: [], danger: [danger()] }) }),
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      items()[0]!.click();
      await expect.poll(label).toBe("End the epic?");
      expect(vi.getTimerCount()).toBe(1);
      await view.unmount();
      expect(vi.getTimerCount()).toBe(0);
    });

    it("an armed item that leaves the model disarms", async () => {
      const view = await render(
        ContextMenu,
        props({ model: model({ groups: [{ key: "g", items: [item("a")] }], danger: [danger()] }) }),
      );
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      items()[1]!.click();
      await expect.poll(() => items()[1]!.classList.contains("armed")).toBe(true);
      await view.rerender(props({ model: model({ groups: [{ key: "g", items: [item("a")] }] }) }));
      await expect.poll(() => items().length).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("lines and foot", () => {
    const withLines = () =>
      model({
        groups: [
          {
            key: "open",
            items: [
              item("settings", {
                label: "Repo settings",
                lines: [
                  { key: "status", text: "review · codex · manual" },
                  { key: "hint", text: "No PR CI", warn: true },
                ],
              }),
              item("pr"),
            ],
          },
        ],
        foot: "Everything else only on mac-mini itself.",
      });

    it("renders an item's lines beneath it, describing it, and a foot line at the end", async () => {
      await render(ContextMenu, props({ model: withLines() }));
      const settings = items()[0]!;
      const lines = Array.from(document.querySelectorAll<HTMLElement>(".cm-line"));
      expect(lines.map((l) => l.textContent?.trim())).toEqual([
        "review · codex · manual",
        "⚠ No PR CI",
      ]);
      expect(lines[1]!.classList.contains("warn")).toBe(true);
      // Directly beneath their item, before the next one.
      expect(settings.nextElementSibling).toBe(lines[0]);
      expect(lines[1]!.nextElementSibling).toBe(items()[1]);
      expect(settings.getAttribute("aria-describedby")!.split(" ")).toEqual(lines.map((l) => l.id));
      const foot = document.querySelector<HTMLElement>(".cm-foot")!;
      expect(foot.textContent).toBe("Everything else only on mac-mini itself.");
      expect(menu().lastElementChild).toBe(foot);
      expect(menu().getAttribute("aria-describedby")).toContain(foot.id);
    });

    it("lines and foot are not menu items: the keyboard skips them", async () => {
      await render(ContextMenu, props({ model: withLines() }));
      await expect.poll(focusedLabel).toBe("Repo settings");
      await userEvent.keyboard("{ArrowDown}");
      expect(focusedLabel()).toBe("Item pr");
      await userEvent.keyboard("{ArrowDown}");
      expect(focusedLabel()).toBe("Repo settings");
      expect(page.getByRole("menuitem").elements()).toHaveLength(2);
    });

    it("renders no foot without one", async () => {
      await render(ContextMenu, props());
      expect(document.querySelector(".cm-foot")).toBeNull();
      expect(menu().getAttribute("aria-describedby")).not.toContain("foot");
    });
  });

  // A live host rebuilds the model on every poll (a session row's menu): neither the menu's
  // place nor the operator's keyboard focus may move with it.
  describe("placement stability", () => {
    const nearRight = () => ({ x: window.innerWidth - 20, y: 40 });
    const wide = () =>
      model({
        groups: [
          {
            key: "g",
            items: [
              item("a", { label: "Relaunch in another repo…" }),
              item("b", { label: "Clean terminal in main repo" }),
              item("c"),
            ],
          },
        ],
      });
    const place = () => ({ left: menu().style.left, top: menu().style.top });

    it("opens near the right edge at its natural width, fully inside the viewport", async () => {
      await render(ContextMenu, props({ ...nearRight(), model: wide() }));
      await expect
        .poll(() => menu().getBoundingClientRect().right)
        .toBeLessThanOrEqual(window.innerWidth - 8);
      const heights = items().map((b) => b.getBoundingClientRect().height);
      expect(Math.max(...heights)).toBeLessThanOrEqual(Math.min(...heights) + 1);
    });

    it("a rebuilt model neither moves the menu nor steals focus", async () => {
      const view = await render(ContextMenu, props({ ...nearRight(), model: wide() }));
      await expect.poll(focusedLabel).toBe("Relaunch in another repo…");
      await expect
        .poll(() => menu().getBoundingClientRect().right)
        .toBeLessThanOrEqual(window.innerWidth - 8);
      const before = place();
      items()[2]!.focus();
      for (let i = 0; i < 3; i++) await view.rerender(props({ ...nearRight(), model: wide() }));
      expect(place()).toEqual(before);
      expect(focusedLabel()).toBe("Item c");
    });

    it("anchored and overflowing: stays below its trigger, scrolls inside, re-caps on resize", async () => {
      await page.viewport(1024, 700);
      Object.assign(opener.style, { position: "fixed", top: "80px", right: "40px" });
      const tall = model({
        groups: [{ key: "g", items: Array.from({ length: 40 }, (_, i) => item(String(i))) }],
      });
      const a = () => opener.getBoundingClientRect();
      await render(
        ContextMenu,
        props({ x: a().left, y: a().bottom + 4, model: tall, anchored: true }),
      );
      const box = () => menu().getBoundingClientRect();
      const lastInside = async () => {
        await userEvent.keyboard("{Home}{End}");
        expect(focusedLabel()).toBe("Item 39");
        const last = items()[39]!.getBoundingClientRect();
        expect(last.top).toBeGreaterThanOrEqual(box().top);
        expect(last.bottom).toBeLessThanOrEqual(box().bottom + 0.5);
      };

      await expect.poll(() => box().bottom).toBeLessThanOrEqual(692);
      expect(box().top).toBeGreaterThanOrEqual(a().bottom);
      expect(menu().scrollHeight).toBeGreaterThan(menu().clientHeight);
      await expect.poll(focusedLabel).toBe("Item 0");
      await lastInside();

      // A height-only resize that stays in the desktop layout re-caps it.
      await page.viewport(1024, 640);
      await expect.poll(() => box().bottom).toBeLessThanOrEqual(632);
      expect(box().top).toBeGreaterThanOrEqual(a().bottom);
      await lastInside();
    });
  });

  describe("on the phone layout: a modal bottom sheet", () => {
    beforeEach(async () => {
      await page.viewport(390, 800);
    });
    const dialog = () => document.querySelector<HTMLElement>("[role='dialog']")!;
    const scrim = () => document.querySelector<HTMLElement>(".cm-scrim")!;
    const close = () =>
      page.getByRole("button", { name: m.ctxmenu_close() }).element() as HTMLButtonElement;

    it("is a labelled aria-modal dialog in <body> holding the grip, the whole menu and Close", async () => {
      await render(ContextMenu, props());
      await expect.poll(() => document.querySelector("[role='dialog']")).not.toBeNull();
      expect(dialog().getAttribute("aria-modal")).toBe("true");
      expect(dialog().getAttribute("aria-label")).toBe("Actions");
      expect(dialog().parentElement!.parentElement).toBe(document.body);
      expect(dialog().querySelector(".cm-grip")).not.toBeNull();
      expect(dialog().contains(menu())).toBe(true);
      expect(menu().classList.contains("sheet")).toBe(true);
      expect(menu().querySelectorAll(".cm-group").length).toBe(3);
      expect(dialog().lastElementChild).toBe(close());
      expect(close().closest("[role='menu']")).toBeNull();
    });

    it("isolates the background: inert siblings, scrim with blur on top, counted as a dialog", async () => {
      const before = openDialogs.count;
      const sibling = document.createElement("div");
      sibling.textContent = "background";
      const alreadyInert = document.createElement("div");
      alreadyInert.inert = true;
      document.body.append(sibling, alreadyInert);
      const view = await render(ContextMenu, props());
      await expect.poll(() => sibling.inert).toBe(true);
      expect(view.container.inert).toBe(true);
      expect(opener.inert).toBe(true);
      expect(openDialogs.count).toBe(before + 1);
      expect(getComputedStyle(scrim(), "::before").backdropFilter).toContain("blur");
      const r = dialog().getBoundingClientRect();
      expect(document.elementFromPoint(r.left + 10, r.top - 40)).toBe(scrim());

      await view.unmount();
      expect(sibling.inert).toBe(false);
      expect(view.container.inert).toBe(false);
      expect(alreadyInert.inert).toBe(true);
      expect(openDialogs.count).toBe(before);
      await expect.poll(() => document.activeElement).toBe(opener);
    });

    it("contains focus: Tab rotates the items and Close; arrows stay on the items", async () => {
      await render(ContextMenu, props());
      await expect.poll(focusedLabel).toBe("Item ask");
      await userEvent.keyboard("{End}");
      expect(focusedLabel()).toBe("Item github");
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement).toBe(close());
      await userEvent.keyboard("{Tab}");
      expect(focusedLabel()).toBe("Item ask");
      await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
      expect(document.activeElement).toBe(close());
      await userEvent.keyboard("{ArrowDown}");
      expect(focusedLabel()).toBe("Item ask");
      await userEvent.keyboard("{ArrowUp}");
      expect(focusedLabel()).toBe("Item github");
      await userEvent.keyboard("{ArrowDown}");
      expect(focusedLabel()).toBe("Item ask");
      expect(dialog().contains(document.activeElement)).toBe(true);
    });

    it("bottom-anchored, full width, rows at least 48px, a larger title than the popover's", async () => {
      await page.viewport(1024, 768);
      const desk = await render(ContextMenu, props());
      const deskTitle = parseFloat(getComputedStyle(document.querySelector(".cm-title")!).fontSize);
      await desk.unmount();
      await page.viewport(390, 800);
      await render(ContextMenu, props());
      await expect.poll(() => document.querySelector("[role='dialog']")).not.toBeNull();
      // Once its rise has settled.
      await expect
        .poll(() => Math.round(dialog().getBoundingClientRect().bottom))
        .toBe(window.innerHeight);
      const r = dialog().getBoundingClientRect();
      expect(Math.round(r.left)).toBe(0);
      expect(Math.round(r.width)).toBe(window.innerWidth);
      for (const b of [...items(), close()]) {
        // At a fractional position the rect's float math can read a 48px row as 47.99997.
        expect(b.getBoundingClientRect().height).toBeGreaterThanOrEqual(48 - 0.01);
      }
      const title = parseFloat(getComputedStyle(document.querySelector(".cm-title")!).fontSize);
      expect(title).toBeGreaterThan(deskTitle);
    });

    it("a tap on the scrim closes it — on its click, not its pointerdown; Close and Esc close it", async () => {
      const onclose = vi.fn();
      await render(ContextMenu, props({ onclose }));
      await expect.poll(() => document.querySelector(".cm-scrim")).not.toBeNull();
      scrim().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
      document.dispatchEvent(new Event("scroll"));
      expect(onclose).not.toHaveBeenCalled();
      scrim().click();
      expect(onclose).toHaveBeenCalledTimes(1);
      close().click();
      expect(onclose).toHaveBeenCalledTimes(2);
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
      expect(onclose).toHaveBeenCalledTimes(3);
    });

    it("focus falls back to Close: opened without an item, or when every item goes live", async () => {
      const empty = await render(ContextMenu, props({ model: model({ groups: [] }) }));
      await expect.poll(() => document.activeElement).toBe(close());
      await empty.unmount();

      const onclose = vi.fn();
      const view = await render(ContextMenu, props({ onclose }));
      await expect.poll(focusedLabel).toBe("Item ask");
      await userEvent.keyboard("{ArrowDown}");
      expect(focusedLabel()).toBe("Item details");
      await view.rerender(props({ onclose, model: model({ groups: [] }) }));
      await expect.poll(() => items().length).toBe(0);
      await expect.poll(() => document.activeElement).toBe(close());
      await userEvent.keyboard("{Tab}");
      expect(document.activeElement).toBe(close());
      await userEvent.keyboard("{Escape}");
      expect(onclose).toHaveBeenCalledTimes(1);
    });
  });
});
