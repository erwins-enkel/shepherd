import { afterEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import "../../app.css";
import { statusTip } from "./statusTip.svelte";
import type { TooltipExplanation } from "./content";
import StatusTipHarness from "./StatusTipHarness.test.svelte";
import { page, userEvent } from "vitest/browser";

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

// Hover opens after a rest delay; wait it out and return the open panel.
async function hoverOpen(node: HTMLElement) {
  node.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
  await expect.poll(() => document.querySelector(".status-tip:popover-open")).not.toBeNull();
  return document.querySelector<HTMLElement>(".status-tip")!;
}

describe("structured statusTip", () => {
  it("does not open from programmatic focus", async () => {
    const node = document.createElement("button");
    const outside = document.createElement("button");
    outside.textContent = "Outside";
    document.body.append(node);
    document.body.append(outside);
    const action = statusTip(node, { text: "Details" });
    cleanup = () => {
      action?.destroy?.();
      node.remove();
      outside.remove();
    };
    await page.getByRole("button", { name: "Outside" }).click();
    node.focus();
    expect(document.querySelector(".status-tip")).toBeNull();
  });

  it("updates visible content and accessible text, escapes markup, and dismisses an unfocused hover with Escape", async () => {
    const node = document.createElement("span");
    document.body.append(node);
    const content: TooltipExplanation = {
      title: "Cache expired",
      summary: "<img src=x onerror=alert(1)>",
      sections: [{ label: "Next turn", text: "1.2 units" }],
    };
    const action = statusTip(node, { text: content });
    cleanup = () => {
      action?.destroy?.();
      node.remove();
    };
    expect(node.getAttribute("aria-description")).toContain("Next turn: 1.2 units");
    const panel = await hoverOpen(node);
    expect(panel.querySelector("img")).toBeNull();
    expect(panel.textContent).toContain(content.summary);
    expect(panel.querySelector(".tooltip-title")?.textContent).toBe(content.title);
    action?.update?.({
      text: { ...content, sections: [{ label: "Next turn", text: "2.4 units" }] },
    });
    flushSync();
    expect(panel.textContent).toContain("2.4 units");
    expect(node.getAttribute("aria-description")).toContain("Next turn: 2.4 units");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(panel.matches(":popover-open")).toBe(false);
    action?.update?.(null);
    expect(document.querySelector(".status-tip")).toBeNull();
    expect(node.hasAttribute("aria-description")).toBe(false);
  });
});

describe("statusTip via use:", () => {
  // Regression: once the panel existed, update() (run inside Svelte's tracked action effect)
  // wrote bodyProps.content and read it back → effect_update_depth_exceeded froze the page.
  it("updates a shown structured tip without looping", async () => {
    const target = document.createElement("div");
    document.body.append(target);
    const harness = mount(StatusTipHarness, { target }) as unknown as {
      setUnits(next: string): void;
    };
    cleanup = () => {
      void unmount(harness);
      target.remove();
    };
    flushSync();
    const trigger = target.querySelector<HTMLElement>("[data-testid=tip-trigger]")!;
    const panel = await hoverOpen(trigger);
    expect(panel.textContent).toContain("1.2 units");
    expect(() => {
      harness.setUnits("2.4");
      flushSync();
    }).not.toThrow();
    expect(panel.textContent).toContain("2.4 units");
    expect(trigger.getAttribute("aria-description")).toContain("Next turn: 2.4 units");
  });
});

describe("statusTip list-row options", () => {
  function mountTrigger(params: Parameters<typeof statusTip>[1]) {
    const node = document.createElement("div");
    node.textContent = "row";
    node.style.cssText = "position:absolute;left:40px;top:120px;width:120px;height:30px";
    document.body.append(node);
    const action = statusTip(node, params);
    cleanup = () => {
      action?.destroy?.();
      node.remove();
    };
    return node;
  }

  it("pinOnClick:false — a click neither opens nor pins; leaving closes a hovered tip", async () => {
    const node = mountTrigger({ text: "Details", pinOnClick: false, stopClickPropagation: false });
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(document.querySelector(".status-tip")).toBeNull();

    const panel = await hoverOpen(node);
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(panel.matches(":popover-open")).toBe(true);
    node.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    await expect.poll(() => panel.matches(":popover-open")).toBe(false);
  });

  it("hover opens only after the pointer rests; a pass-through never opens", async () => {
    const node = mountTrigger({ text: "Details" });
    node.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    node.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 650));
    expect(document.querySelector(".status-tip")).toBeNull();

    node.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await new Promise((r) => setTimeout(r, 200));
    expect(document.querySelector(".status-tip")).toBeNull();
    await expect
      .poll(() => document.querySelector(".status-tip")?.matches(":popover-open"))
      .toBe(true);
  });

  it("a click opens at once, without the hover delay", () => {
    const node = mountTrigger({ text: "Details" });
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(document.querySelector(".status-tip")?.matches(":popover-open")).toBe(true);
  });

  it("destroy during a pending hover open creates no panel", async () => {
    const node = mountTrigger({ text: "Details" });
    node.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    cleanup?.();
    cleanup = undefined;
    await new Promise((r) => setTimeout(r, 650));
    expect(document.querySelector(".status-tip")).toBeNull();
  });

  it("placement:right — the panel sits to the right of the trigger", async () => {
    const node = mountTrigger({ text: "Details", placement: "right" });
    const panel = await hoverOpen(node);
    await expect
      .poll(() => panel.getBoundingClientRect().left)
      .toBeGreaterThanOrEqual(node.getBoundingClientRect().right);
  });
});

// A mouse-clicked <select> matches :focus-visible in Chromium; that focus must not bypass
// the hover delay (New Task's sandbox select opened its tip instantly on click).
describe("statusTip on a focusable select", () => {
  function mountSelect() {
    const before = document.createElement("button");
    before.textContent = "Before";
    const node = document.createElement("select");
    node.setAttribute("aria-label", "Sandbox");
    node.innerHTML = "<option>Default</option><option>Trusted</option>";
    document.body.append(before, node);
    const action = statusTip(node, {
      text: "Details",
      pinOnClick: false,
      stopClickPropagation: false,
    });
    cleanup = () => {
      action?.destroy?.();
      before.remove();
      node.remove();
    };
    return { before, node };
  }
  const openTip = () => document.querySelector(".status-tip:popover-open");

  it("a mouse click never opens the tip, not even after the hover delay", async () => {
    mountSelect();
    await page.getByRole("combobox", { name: "Sandbox" }).click();
    expect(openTip()).toBeNull();
    await new Promise((r) => setTimeout(r, 650));
    expect(openTip()).toBeNull();
    await userEvent.keyboard("{Escape}"); // close the native picker
  });

  it("a hover opens only after the rest delay", async () => {
    mountSelect();
    await page.getByRole("combobox", { name: "Sandbox" }).hover();
    await new Promise((r) => setTimeout(r, 200));
    expect(openTip()).toBeNull();
    await expect.poll(openTip).not.toBeNull();
  });

  it("keyboard focus opens at once", async () => {
    const { before } = mountSelect();
    before.focus();
    await userEvent.tab();
    expect(document.activeElement?.tagName).toBe("SELECT");
    expect(openTip()).not.toBeNull();
  });
});

describe("statusTip panel and navigates", () => {
  const explanation: TooltipExplanation = {
    title: "Epic #158 running for 2 h 22 min",
    summary: "1 of 5 steps merged.",
    sections: [
      { label: "Time", text: "", rows: [{ text: "Started", aside: "10:21" }] },
      { label: "Steps", text: "", rows: [{ text: "#160 Baseline", tone: "ok" }], full: true },
    ],
    footer: ["Click opens the epic in Repos."],
  };

  // Svelte delegates `onclick` to the root, so the trigger's own action reaches a listener
  // above it — a click stopped on the node never gets there.
  function mountNavigating() {
    const node = document.createElement("button");
    node.textContent = "EPIC 1/5";
    document.body.append(node);
    const acted: number[] = [];
    const onDocClick = () => acted.push(1);
    document.addEventListener("click", onDocClick);
    const action = statusTip(node, { text: explanation, panel: true, navigates: true });
    cleanup = () => {
      action?.destroy?.();
      document.removeEventListener("click", onDocClick);
      node.remove();
    };
    return { node, acted };
  }
  const tap = (node: HTMLElement) => {
    node.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }));
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
  };

  it("panel: the status-panel surface, with sections in columns and a full-width section", async () => {
    const { node } = mountNavigating();
    const panel = await hoverOpen(node);
    expect(panel.classList.contains("status-tip-panel")).toBe(true);
    expect(panel.querySelector(".tooltip-body.wide")).not.toBeNull();
    expect(panel.querySelector(".tooltip-section.full")?.textContent).toContain("#160 Baseline");
    expect(panel.querySelector(".tooltip-footer")?.textContent).toContain("Click opens");
  });

  // #3597: the tip's prose reads in the body face; the timeline's times stay mono.
  it("typography: prose in the body face, timeline times mono", async () => {
    const node = document.createElement("span");
    document.body.append(node);
    const action = statusTip(node, {
      text: {
        ...explanation,
        timeline: {
          segments: [{ from: 0, to: 0.5, tone: "run" }],
          start: "10:21",
          end: "14:05",
          now: { at: 0.5, label: "12:43" },
          legend: [{ tone: "run", label: "Running" }],
        },
      },
    });
    cleanup = () => {
      action?.destroy?.();
      node.remove();
    };
    const panel = await hoverOpen(node);

    const family = (el: Element) => getComputedStyle(el).fontFamily;
    const sans = getComputedStyle(document.body).fontFamily;
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.fontFamily = "var(--font-mono)";
    const mono = getComputedStyle(probe).fontFamily;
    probe.remove();
    expect(sans).not.toBe(mono);

    for (const sel of [".tooltip-body", ".tooltip-title", ".tooltip-summary", ".tooltip-label"]) {
      expect(family(panel.querySelector(sel)!), sel).toBe(sans);
    }
    for (const sel of [".tl-edges", ".tl-now-label"]) {
      expect(family(panel.querySelector(sel)!), sel).toBe(mono);
    }
  });

  it("navigates: a mouse click reaches the action and closes the hovered tip", async () => {
    const { node, acted } = mountNavigating();
    const panel = await hoverOpen(node);
    node.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse", bubbles: true }));
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    expect(acted).toHaveLength(1);
    expect(panel.matches(":popover-open")).toBe(false);
  });

  it("navigates: the first touch tap previews the tip, the second acts", () => {
    const { node, acted } = mountNavigating();
    tap(node);
    expect(acted).toHaveLength(0);
    const panel = document.querySelector<HTMLElement>(".status-tip")!;
    expect(panel.matches(":popover-open")).toBe(true);
    tap(node);
    expect(acted).toHaveLength(1);
    expect(panel.matches(":popover-open")).toBe(false);
  });

  it("navigates: a keyboard click acts at once, even after an earlier touch", () => {
    const { node, acted } = mountNavigating();
    node.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }));
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 }));
    expect(acted).toHaveLength(1);
    expect(document.querySelector(".status-tip")).toBeNull();
  });

  // A link's tap opens it unless its default is cancelled; only the opt-in cancels it (#3876).
  function mountLink(previewCancelsDefault?: boolean) {
    const node = document.createElement("a");
    node.href = "https://claude.ai/artifact/abc";
    node.textContent = "Artifact ↗";
    document.body.append(node);
    const action = statusTip(node, { text: explanation, navigates: true, previewCancelsDefault });
    // Registered after the action, so it sees what the action decided; it then keeps the test
    // page from following the link.
    const prevented: boolean[] = [];
    node.addEventListener("click", (e) => {
      prevented.push(e.defaultPrevented);
      e.preventDefault();
    });
    cleanup = () => {
      action?.destroy?.();
      node.remove();
    };
    return { node, prevented };
  }
  // A real tap's click is cancelable; `tap` above dispatches one that is not.
  const tapLink = (node: HTMLElement) => {
    node.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }));
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  };

  it("navigates + previewCancelsDefault: a link's preview tap does not open it, the next tap does", () => {
    const { node, prevented } = mountLink(true);
    tapLink(node);
    expect(document.querySelector(".status-tip")?.matches(":popover-open")).toBe(true);
    tapLink(node);
    expect(prevented).toEqual([true, false]);
  });

  it("navigates + previewCancelsDefault: a preview that cannot open never holds the link back", () => {
    const { node, prevented } = mountLink(true);
    const showPopover = vi.spyOn(HTMLElement.prototype, "showPopover").mockImplementation(() => {
      throw new DOMException("not connected", "InvalidStateError");
    });
    try {
      tapLink(node);
      tapLink(node);
    } finally {
      showPopover.mockRestore();
    }
    expect(prevented).toEqual([false, false]);
  });

  it("navigates alone leaves a link's default untouched", () => {
    const { node, prevented } = mountLink();
    tapLink(node);
    expect(document.querySelector(".status-tip")?.matches(":popover-open")).toBe(true);
    tapLink(node);
    expect(prevented).toEqual([false, false]);
  });
});
