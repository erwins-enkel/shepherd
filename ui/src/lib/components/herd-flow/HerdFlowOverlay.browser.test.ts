import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { tick } from "svelte";
import { render } from "vitest-browser-svelte";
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
