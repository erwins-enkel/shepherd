import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import EpicPanel from "./EpicPanel.svelte";
import type { Epic, EpicChild, Session } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import { THEMES, expectQuietLegible } from "#lib/test-support/contrast.js";

function child(over: Partial<EpicChild>): EpicChild {
  return {
    number: 1,
    title: "c",
    url: "https://github.com/o/r/issues/1",
    order: 0,
    body: "",
    blockedBy: [],
    state: "ready",
    sessionId: null,
    prNumber: null,
    issueClosed: false,
    claimed: false,
    ...over,
  };
}

const api = vi.hoisted(() => ({
  importEpic: vi.fn(async () => ({})),
}));

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return { ...actual, ...api };
});

function epic(over: Partial<Epic["run"]> = {}): Epic {
  return {
    repoPath: "/repo",
    parentIssueNumber: 327,
    parentTitle: "Epic parent",
    source: "native",
    children: [],
    warnings: [],
    run: {
      repoPath: "/repo",
      parentIssueNumber: 327,
      mode: "auto",
      status: "running",
      agentProvider: null,
      model: null,
      effort: null,
      ...over,
    },
  };
}

beforeEach(() => {
  api.importEpic.mockClear();
});

// The zero-deps warning (driven by epic.noDependencyEdges) stays on the panel; the drain's hold
// reason and every run control moved to the detail's run area (EpicRunControl, #2620).
describe("EpicPanel legibility lines (#1447)", () => {
  it("renders the zero-deps warning when the flag is set", async () => {
    const e: Epic = {
      ...epic(),
      children: [child({ number: 1 }), child({ number: 2 })],
      noDependencyEdges: true,
    };
    render(EpicPanel, { repoPath: "/repo", parent: 327, epic: e });

    await expect.element(page.getByText(m.epic_warn_no_deps({ count: 2 }))).toBeInTheDocument();
  });
});

describe("EpicPanel child task IDs", () => {
  const e: Epic = {
    ...epic(),
    children: [
      child({ number: 1, state: "merged", sessionId: "s1" }),
      child({ number: 2, state: "running", sessionId: "s2" }),
      child({ number: 3, state: "ready" }),
    ],
  };
  const sessions: Record<string, Session> = {
    s1: { id: "s1", desig: "TASK-01" } as Session,
    s2: { id: "s2", desig: "TASK-02" } as Session,
  };
  const sessionInfo = (id: string) => (sessions[id] ? { session: sessions[id] } : null);
  const chips = () => [...document.querySelectorAll<HTMLButtonElement>(".epic-child .jump")];

  it("puts a jump chip only on the running child with a session", async () => {
    const onopensession = vi.fn();
    render(EpicPanel, { repoPath: "/repo", parent: 327, epic: e, sessionInfo, onopensession });

    await expect.poll(() => chips().length).toBe(1);
    const chip = chips()[0];
    expect(chip.closest("li")!.textContent).toContain("#2");
    expect(chip.textContent).toContain("TASK-02");
    expect(chip.getAttribute("aria-label")).toBe(
      m.childrun_open_session_desig({ desig: "TASK-02" }),
    );
    chip.click();
    expect(onopensession).toHaveBeenCalledWith("s2");
  });

  it("shows no chip without an open handler", async () => {
    render(EpicPanel, { repoPath: "/repo", parent: 327, epic: e, sessionInfo });

    await expect.poll(() => document.querySelectorAll(".epic-child").length).toBe(3);
    expect(chips()).toHaveLength(0);
  });
});

describe("EpicPanel after the run area (#2620)", () => {
  it("renders no run controls and no hold line", async () => {
    render(EpicPanel, { repoPath: "/repo", parent: 327, epic: epic() });

    await expect
      .element(page.getByText(m.epic_progress({ merged: 0, total: 0 })))
      .toBeInTheDocument();
    expect(page.getByRole("button", { name: m.epic_pause() }).query()).toBeNull();
    expect(page.getByRole("button", { name: m.epic_start() }).query()).toBeNull();
    expect(page.getByLabelText(m.epic_provider_label()).query()).toBeNull();
  });

  it("marks the child holding an agent slot", async () => {
    const e: Epic = {
      ...epic(),
      children: [child({ number: 5, state: "running" }), child({ number: 6 })],
    };
    render(EpicPanel, {
      repoPath: "/repo",
      parent: 327,
      epic: e,
      runSummary: {
        leadingEpic: 327,
        windingDown: [],
        slots: {
          used: 1,
          max: 2,
          holders: [{ sessionId: "s5", desig: "TASK-05", issueNumber: 5, epicParent: 327 }],
        },
        next: [6],
        after: [],
      },
    });

    await expect
      .element(page.getByText(m.epic_slot_held({ index: 1, max: 2 })))
      .toBeInTheDocument();
  });
});

const MIN = 60_000;
const NOW = new Date(2026, 9, 9, 12, 43).getTime();

/** An epic with the clock and a forecast: one step merged, one running, one waiting. */
function timed(): Epic {
  return {
    ...epic(),
    children: [
      child({ number: 160, state: "merged", startedAt: NOW - 142 * MIN, endedAt: NOW - 12 * MIN }),
      child({ number: 161, order: 1, state: "running", startedAt: NOW - 253_000 }),
      child({ number: 159, order: 2, state: "ready" }),
    ],
    timing: {
      startedAt: NOW - 142 * MIN,
      pausedAt: null,
      pausedMs: 0,
      landingStartedAt: null,
      landedAt: null,
      agentMs: 134 * MIN,
      idleMs: 8 * MIN,
    },
    forecast: {
      finishAt: NOW + 230 * MIN,
      finishLow: NOW + 180 * MIN,
      finishHigh: NOW + 300 * MIN,
      remainingMsFromResume: null,
      confidence: "low",
      stepMs: 105 * MIN,
      landingMs: 20 * MIN,
      epicSamples: 1,
      repoSamples: 23,
      repoBasis: "lead-time",
      firstFinishAt: null,
      fasterWithSlots: null,
      children: [
        {
          number: 161,
          projectedStart: NOW - 253_000,
          projectedEnd: NOW + 100 * MIN,
          overrun: false,
        },
        {
          number: 159,
          projectedStart: NOW + 100 * MIN,
          projectedEnd: NOW + 205 * MIN,
          overrun: false,
        },
      ],
    },
  };
}

const hm = (h: number, min: number) =>
  new Date(2026, 9, 9, h, min).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });

const row = (n: number) =>
  page.getByRole("listitem").filter({ has: page.getByRole("link", { name: `#${n}` }) });

describe("EpicPanel DAUER column (#2939)", () => {
  it("shows each step's duration: measured, live, planned", async () => {
    render(EpicPanel, { repoPath: "/repo", parent: 327, epic: timed(), nowMs: NOW });

    await expect.element(page.getByText(m.epicdetail_col_duration())).toBeVisible();
    await expect.element(row(160).getByText("2 h 10 min")).toBeVisible();
    await expect.element(row(161).getByText("04:13")).toBeVisible();
    await expect.element(row(161).getByText(/· ~1 h 40 min left/)).toBeVisible();
    // Projected 14:23–16:08, to 5 min.
    await expect
      .element(row(159).getByText(`~${hm(14, 25)}–${hm(16, 10)} · forecast`))
      .toBeVisible();
  });

  // #3597: the panel, child titles and buttons read in the body face; numbers and clocks stay mono.
  it("sets prose and buttons in the body face and keeps numbers and clocks mono", async () => {
    render(EpicPanel, { repoPath: "/repo", parent: 327, epic: timed(), nowMs: NOW });
    await expect.element(row(161).getByText("04:13")).toBeVisible();

    const family = (el: Element) => getComputedStyle(el).fontFamily;
    const sans = getComputedStyle(document.body).fontFamily;
    const probe = document.body.appendChild(document.createElement("span"));
    probe.style.fontFamily = "var(--font-mono)";
    const mono = getComputedStyle(probe).fontFamily;
    probe.remove();
    expect(sans).not.toBe(mono);

    for (const sel of [".epic", ".epic-child .title", ".epic-head .gbtn"]) {
      expect(family(document.querySelector(sel)!), sel).toBe(sans);
    }
    for (const sel of [".epic-child .num", ".dur-clock"]) {
      expect(family(document.querySelector(sel)!), sel).toBe(mono);
    }
  });

  it("has no column without the epic clock", async () => {
    render(EpicPanel, {
      repoPath: "/repo",
      parent: 327,
      epic: { ...timed(), timing: undefined },
      nowMs: NOW,
    });

    await expect.element(page.getByRole("link", { name: "#160" })).toBeVisible();
    expect(page.getByText(m.epicdetail_col_duration()).query()).toBeNull();
    expect(document.querySelector(".dur")).toBeNull();
  });
});

// The "epic not loading" bug: a duplicate child (an epic-dag node listed on two `<-` lines) reaches
// EpicPanel's `{#each epic.children as c (c.number)}`, whose duplicate key throws each_key_duplicate
// and crashes the panel on mount. The data-layer fix (parser + assembleEpic dedup) guarantees unique
// children; these cases pin the user-visible outcome. The clean-mount case runs first — the throwing
// render can leak a partially-mounted subtree, so the throw assertion is kept last.
describe("EpicPanel duplicate-child guard", () => {
  it("mounts and renders each child row when numbers are unique", async () => {
    const e: Epic = {
      ...epic(),
      children: [child({ number: 707 }), child({ number: 708 }), child({ number: 709 })],
    };
    render(EpicPanel, { repoPath: "/repo", parent: 327, epic: e });

    await expect.element(page.getByRole("link", { name: "#709" })).toBeInTheDocument();
  });

  it("crashes the child list with each_key_duplicate on a duplicate child number", async () => {
    // The each block's effect throws asynchronously (Svelte schedules it), surfacing as an
    // unhandled rejection rather than a synchronous throw from render() — capture it here and
    // preventDefault so it's asserted, not leaked into the run as a false failure.
    //
    // Wait on the event, never on a timer (#2028). A fixed sleep is a deadline, not a guarantee:
    // under a loaded full-suite run the listener came off before the rejection was dispatched, so
    // it escaped to vitest — every test green, process exit 1. `landed` holds the listener in
    // place until the rejection actually arrives. vitest's per-test timeout bounds the wait, so a
    // Svelte that stops validating keys fails this case rather than hanging the run.
    let captured: string | null = null;
    let onLanded!: () => void;
    const landed = new Promise<void>((resolve) => (onLanded = resolve));
    const onRejection = (ev: PromiseRejectionEvent) => {
      const msg = String((ev.reason as Error)?.message ?? ev.reason ?? "");
      if (msg.includes("each_key_duplicate")) {
        captured = msg;
        ev.preventDefault();
        onLanded();
      }
    };
    window.addEventListener("unhandledrejection", onRejection);
    try {
      const e: Epic = { ...epic(), children: [child({ number: 709 }), child({ number: 709 })] };
      render(EpicPanel, { repoPath: "/repo", parent: 327, epic: e });
      await landed;
      expect(captured).toMatch(/each_key_duplicate/);
    } finally {
      window.removeEventListener("unhandledrejection", onRejection);
    }
  });
});

describe("EpicPanel headActions (#2617)", () => {
  it("hides Import + Diagnose when the host offers them itself", async () => {
    const md: Epic = { ...epic({ status: "idle" }), source: "markdown" };
    const { unmount } = await render(EpicPanel, { repoPath: "/repo", parent: 327, epic: md });
    await expect.element(page.getByRole("button", { name: m.epic_import() })).toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: m.epic_diag_open() }))
      .toBeInTheDocument();
    unmount();

    await render(EpicPanel, { repoPath: "/repo", parent: 327, epic: md, headActions: false });
    await expect
      .element(page.getByText(m.epic_progress({ merged: 0, total: 0 })))
      .toBeInTheDocument();
    expect(page.getByRole("button", { name: m.epic_import() }).query()).toBeNull();
    expect(page.getByRole("button", { name: m.epic_diag_open() }).query()).toBeNull();
  });
});

// #3283: slate (--status-done) is 3.0:1 on the panel — the merged chip's word reads muted;
// the slate tint stays on its background.
describe("EpicPanel merged chip contrast", () => {
  afterEach(() => document.documentElement.removeAttribute("data-theme"));
  for (const theme of THEMES) {
    it(`keeps the merged chip legible and not the ready green: ${theme}`, async () => {
      document.documentElement.dataset.theme = theme;
      render(EpicPanel, {
        repoPath: "/repo",
        parent: 327,
        epic: { ...epic(), children: [child({ number: 1, state: "merged" })] },
      });
      await expect
        .element(page.getByText(m.epic_state_merged(), { exact: true }))
        .toBeInTheDocument();
      expectQuietLegible(document.querySelector<HTMLElement>('.chip[data-tone="merged"]')!);
    });
  }
});

describe("EpicPanel ready children under a sandbox halt (#3454)", () => {
  const e = (): Epic => ({
    ...epic(),
    children: [child({ number: 17 }), child({ number: 19, state: "blocked", blockedBy: [17] })],
  });

  it("says a ready child waits for the sandbox only while the run is held there", async () => {
    render(EpicPanel, { repoPath: "/repo", parent: 327, epic: e(), sandboxHeld: true });
    await expect.element(page.getByText(m.epic_child_waits_sandbox())).toBeInTheDocument();
    expect(page.getByText(m.epic_child_waits_sandbox()).elements()).toHaveLength(1);
    await expect
      .element(page.getByText(m.epic_state_waits_on({ deps: "#17" })))
      .toBeInTheDocument();
  });

  it("stays silent without the halt", async () => {
    render(EpicPanel, { repoPath: "/repo", parent: 327, epic: e() });
    await expect.element(page.getByRole("link", { name: "#17" })).toBeInTheDocument();
    expect(page.getByText(m.epic_child_waits_sandbox()).query()).toBeNull();
  });

  afterEach(() => document.documentElement.removeAttribute("data-theme"));
  for (const theme of THEMES) {
    it(`keeps the line legible: ${theme}`, async () => {
      document.documentElement.dataset.theme = theme;
      render(EpicPanel, { repoPath: "/repo", parent: 327, epic: e(), sandboxHeld: true });
      await expect.element(page.getByText(m.epic_child_waits_sandbox())).toBeInTheDocument();
      expectQuietLegible(page.getByText(m.epic_child_waits_sandbox()).element() as HTMLElement);
    });
  }
});

// #3016: an integrated child whose session on another machine is not settled there yet — the panel
// says so even when no herd row shows that session (its mirror not loaded, or lost).
describe("EpicPanel integrated child settling elsewhere", () => {
  it("names the machine and why the settle is still open", async () => {
    const mac = { instanceId: "mac-1", name: "macbook", platform: "macos" };
    const e: Epic = {
      ...epic(),
      children: [
        child({
          number: 3013,
          state: "merged",
          integratedPrNumber: 3955,
          remoteSettle: { host: mac, sessionId: "mac-145", reason: "offline" },
        }),
        child({ number: 3015, state: "in-review", integratedPrNumber: undefined }),
      ],
    };
    render(EpicPanel, { repoPath: "/repo", parent: 327, epic: e });
    const label = m.integrated_chip_remote({
      parent: "327",
      host: "macbook",
      status: m.integrated_offline_status(),
    });
    await expect.element(page.getByText(label)).toBeInTheDocument();
    expect(document.querySelectorAll("[data-testid='integrated-note']")).toHaveLength(1);
  });
});
