import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { tick } from "svelte";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import HerdFlowOverlay from "./HerdFlowOverlay.svelte";
import { herdFlowPrefs } from "#lib/herd-flow-prefs.svelte.js";
import { m } from "#lib/paraglide/messages.js";
import type { FlowCtx } from "#lib/components/herd-flow.js";
import type { GitState, Session } from "#lib/types.js";

const NOW = 1_000_000_000_000;
const HOUR = 3_600_000;

function session(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    desig: `TASK-${id}`,
    name: `task ${id}`,
    repoPath: "/r/alpha",
    status: "running",
    readyToMerge: false,
    mergingSince: null,
    mergingTrainId: null,
    mergeTrainPrs: null,
    planPhase: null,
    issueNumber: null,
    createdAt: NOW - HOUR,
    archivedAt: null,
    ...over,
  } as Session;
}

const green = (): GitState => ({
  kind: "github",
  state: "open",
  checks: "success",
  deployConfigured: false,
  number: 3,
  mergeable: true,
});

function ctx(git: Record<string, GitState> = {}): FlowCtx {
  return {
    git,
    isReviewing: () => false,
    isReworkRunning: () => false,
    workingBlocked: {},
    backgroundBusy: {},
    operatorRequests: new Set(),
    now: NOW,
    verdicts: {},
    epics: {},
  };
}

// building (running), ready + needs me (idle on a green PR), shelved off Ready, one archived shipped
const live = [
  session("b"),
  session("r", { status: "idle", repoPath: "/r/beta" }),
  session("s", { shelved: true, status: "idle" }),
];
const archived = [
  session("x", { status: "archived", archivedAt: NOW - HOUR, archiveReason: "merged" }),
];

function mount(over: { mobile?: boolean } = {}) {
  const props = {
    sessions: live,
    archived,
    ctx: ctx({ r: green(), s: green() }),
    mobile: over.mobile ?? false,
    onopen: vi.fn(),
    onopendone: vi.fn(),
    onloadshipped: vi.fn(),
    onclose: vi.fn(),
  };
  render(HerdFlowOverlay, { props });
  return props;
}

const columnNames = () =>
  [...document.querySelectorAll(".colhead .cname")].map((el) => el.textContent);
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === name,
  )!;
const card = (id: string) =>
  document.querySelector<HTMLButtonElement>(`button.card[data-session="${id}"]`);

beforeEach(() => {
  localStorage.removeItem("shepherd:herd-flow");
  herdFlowPrefs.load();
});

afterEach(() => {
  localStorage.removeItem("shepherd:herd-flow");
  document.body.replaceChildren();
});

describe("HerdFlowOverlay", () => {
  it("loads the shipped list and shows the seven stations, Shelved hidden", () => {
    const props = mount();
    expect(props.onloadshipped).toHaveBeenCalledOnce();
    expect(columnNames()).toEqual([
      m.herdflow_stage_planning(),
      m.herdflow_stage_building(),
      m.herdflow_stage_ci(),
      m.herdflow_stage_review(),
      m.herdflow_stage_ready(),
      m.herdflow_stage_merging(),
      m.herdflow_stage_shipped(),
    ]);
    expect(card("s")).toBeNull();
    expect(document.body.textContent).toContain(m.herdflow_experimental());
  });

  it("Show shelved adds the Shelved column first; Hide shipped drops Shipped", async () => {
    mount();
    const shelved = button(m.herdflow_show_shelved({ count: 1 }));
    shelved.click();
    await tick();
    expect(shelved.getAttribute("aria-pressed")).toBe("true");
    expect(columnNames()[0]).toBe(m.herdflow_stage_shelved());
    expect(card("s")?.textContent).toContain(
      m.herdflow_flag_shelved({ stage: m.herdflow_stage_ready() }),
    );

    button(m.herdflow_hide_shipped()).click();
    await tick();
    expect(columnNames()).not.toContain(m.herdflow_stage_shipped());
    expect(card("x")).toBeNull();
  });

  it("a lane header counts only the sessions shown", async () => {
    mount();
    // alpha: building b, shipped x, shelved s (hidden)
    const alpha = () => document.querySelector("button.lane-head .count")?.textContent;
    expect(alpha()).toBe(m.herdflow_lane_count({ count: 2 }));
    button(m.herdflow_hide_shipped()).click();
    await tick();
    expect(alpha()).toBe(m.herdflow_lane_count({ count: 1 }));
    button(m.herdflow_show_shelved({ count: 1 })).click();
    await tick();
    expect(alpha()).toBe(m.herdflow_lane_count({ count: 2 }));
  });

  it("scores non-shelved sessions only", () => {
    mount();
    // building 1, ready 4, shipped 6 → mean 11/3 over 6
    const pct = Math.round((11 / 3 / 6) * 100);
    expect(document.body.textContent).toContain(m.herdflow_score({ pct }));
  });

  it("Needs me dims every card that is not the operator's turn", async () => {
    mount();
    button(m.herdflow_needs_me()).click();
    await tick();
    expect(card("r")?.classList.contains("dim")).toBe(false);
    expect(card("r")?.textContent).toContain(m.herdflow_you());
    expect(card("b")?.classList.contains("dim")).toBe(true);
    expect(card("x")?.classList.contains("dim")).toBe(true);
  });

  it("a lane header folds its lane to dots", async () => {
    mount();
    const head = document.querySelector<HTMLButtonElement>("button.lane-head")!;
    expect(head.getAttribute("aria-expanded")).toBe("true");
    head.click();
    await tick();
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelectorAll("button.dot").length).toBeGreaterThan(0);
  });

  it("switches to Continuity: one rail per lane plus the whole herd", async () => {
    mount();
    const cont = button(m.herdflow_layout_continuity());
    cont.click();
    await tick();
    expect(cont.getAttribute("aria-pressed")).toBe("true");
    expect(
      document.querySelector(`[aria-label="${m.herdflow_layout_continuity()}"]`),
    ).not.toBeNull();
    // whole herd + alpha + beta
    expect(document.querySelectorAll(".rail").length).toBe(3);
  });

  it("opens a live session, and an archived shipped one in Done", async () => {
    const props = mount();
    card("b")!.click();
    expect(props.onopen).toHaveBeenCalledWith("b");
    card("x")!.click();
    expect(props.onopendone).toHaveBeenCalledWith("x");
  });

  it("phone: stage chips pick the listed column", async () => {
    mount({ mobile: true });
    expect(button(m.herdflow_layout_continuity())).toBeUndefined();
    // first in-play station with sessions is Building
    expect(card("b")).not.toBeNull();
    expect(card("r")).toBeNull();
    const ready = [...document.querySelectorAll<HTMLButtonElement>(".chip")].find((c) =>
      c.textContent?.includes(m.herdflow_stage_ready()),
    )!;
    ready.click();
    await tick();
    expect(ready.getAttribute("aria-pressed")).toBe("true");
    expect(card("r")).not.toBeNull();
    expect(card("b")).toBeNull();
  });
});

// ── phone: a sideways swipe over the list pages between stations ───────────────
describe("HerdFlowOverlay phone swipe", () => {
  // Synthetic touches: the attachment reads only clientX/clientY from `touches`. Each lands
  // `gap` ms after the last (500 by default, so back-to-back dispatches never read as a flick).
  let clock = 0;
  function fakeTouch(type: string, x: number, y: number, gap = 500): Event {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "touches", {
      value: type === "touchend" ? [] : [{ clientX: x, clientY: y }],
      configurable: true,
    });
    Object.defineProperty(e, "timeStamp", { value: (clock += gap), configurable: true });
    return e;
  }
  function swipe(el: Element, from: [number, number], to: [number, number]) {
    el.dispatchEvent(fakeTouch("touchstart", ...from));
    el.dispatchEvent(fakeTouch("touchmove", ...to));
    el.dispatchEvent(fakeTouch("touchend", ...to));
  }
  const list = () => document.querySelector<HTMLElement>(".phone .list")!;
  const active = () => document.querySelector('.chip[aria-pressed="true"]')?.textContent ?? "";
  const chip = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>(".chip")].find((c) =>
      c.textContent?.includes(name),
    )!;

  beforeEach(async () => {
    await page.viewport(390, 844);
    mount({ mobile: true });
  });

  it("leftward goes to the next station, rightward to the previous", async () => {
    expect(active()).toContain(m.herdflow_stage_building());
    swipe(list(), [300, 300], [100, 300]);
    await expect.poll(active).toContain(m.herdflow_stage_ci());
    swipe(list(), [100, 300], [300, 300]);
    await expect.poll(active).toContain(m.herdflow_stage_building());
    expect(card("b")).not.toBeNull();
  });

  it("follows the finger and springs back on release", async () => {
    list().dispatchEvent(fakeTouch("touchstart", 300, 300));
    list().dispatchEvent(fakeTouch("touchmove", 250, 300));
    await expect.poll(() => list().style.transform).toBe("translateX(-50px)");
    list().dispatchEvent(fakeTouch("touchend", 250, 300));
    await expect.poll(() => list().style.transform).toBe("");
    expect(active()).toContain(m.herdflow_stage_building());
  });

  it("short and vertical drags keep the station; a quick flick commits", async () => {
    swipe(list(), [300, 300], [260, 300]);
    swipe(list(), [200, 100], [210, 500]);
    await tick();
    expect(active()).toContain(m.herdflow_stage_building());
    list().dispatchEvent(fakeTouch("touchstart", 300, 300));
    list().dispatchEvent(fakeTouch("touchmove", 290, 300, 10));
    list().dispatchEvent(fakeTouch("touchmove", 250, 300, 20));
    list().dispatchEvent(fakeTouch("touchend", 250, 300, 10));
    await expect.poll(active).toContain(m.herdflow_stage_ci());
  });

  it("the ends rubber-band without paging", async () => {
    chip(m.herdflow_stage_planning()).click();
    await tick();
    list().dispatchEvent(fakeTouch("touchstart", 100, 300));
    list().dispatchEvent(fakeTouch("touchmove", 200, 300));
    await expect.poll(() => list().style.transform).toBe("translateX(35px)");
    list().dispatchEvent(fakeTouch("touchend", 200, 300));
    await tick();
    expect(active()).toContain(m.herdflow_stage_planning());
    chip(m.herdflow_stage_shipped()).click();
    await tick();
    swipe(list(), [300, 300], [50, 300]);
    await tick();
    expect(active()).toContain(m.herdflow_stage_shipped());
  });

  it("a cancelled touch never pages; the chip row is not a swipe surface", async () => {
    list().dispatchEvent(fakeTouch("touchstart", 300, 300));
    list().dispatchEvent(fakeTouch("touchmove", 50, 300));
    list().dispatchEvent(fakeTouch("touchcancel", 50, 300));
    swipe(document.querySelector(".chips")!, [300, 30], [50, 30]);
    await tick();
    expect(active()).toContain(m.herdflow_stage_building());
    expect(list().style.transform).toBe("");
  });
});
