import { describe, it, expect, vi, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "@fontsource-variable/inter";
import "../../app.css";
import type { HeavySlotSnapshot, Session, UsageLimits } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";
import TopBar from "./TopBar.svelte";

// Runs in the `browser-touch` vitest project (ui/vite.config.ts): only there does
// `@media (pointer: coarse)` match, and with it the 44px touch floors (compact tallies, usage
// trigger) that make an unfolded fold's bar ~80px wider than the fine-pointer suite renders it.
// The fine-pointer fold tests in TopBar.browser.test.ts also leave out the check-slot chip and
// Assist; this fixture carries both, the content of the reported overflow: compacted and folded,
// the bar still pushed search half out and the gear off-screen.

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    refreshUsage: vi.fn(async () => undefined),
    listHeld: vi.fn(async () => []),
    getSettings: vi.fn(async () => ({})),
  };
});

const GIB = 1024 ** 3;
const slot: HeavySlotSnapshot = {
  enabled: true,
  capacity: 3,
  holders: [
    { sessionId: "s0", command: "vitest run", startedAt: 0, rssBytes: GIB },
    { sessionId: "s1", command: "bun test", startedAt: 1, rssBytes: GIB },
  ],
  waiters: [],
  brake: { active: false, reason: null },
  pressure: {
    ramAvailableBytes: 16 * GIB,
    ramTotalBytes: 32 * GIB,
    swapUsedBytes: 0,
    swapTotalBytes: 0,
    memFullAvg10: 1,
    memBrakeThreshold: 20,
    cpuSomeAvg10: 2,
  },
  memoryBySource: { agentsBytes: GIB, foreignBytes: GIB, foreignTop: [] },
  lastResults: [],
};

const limits: UsageLimits = {
  session5h: { pct: 12, resetAt: 1_700_003_600_000 },
  week: { pct: 40, resetAt: 1_700_600_000_000 },
  perModelWeek: [],
  credits: null,
  stale: false,
  calibratedAt: 1_700_000_000_000,
  subscriptionOnly: false,
};

const sessions = Array.from({ length: 10 }, (_, i) => ({
  id: `s${i}`,
  status: i < 2 ? "running" : "idle",
})) as unknown as Session[];
const assistants = [1, 2, 3].map((i) => ({ id: `a${i}`, status: "idle" })) as unknown as Session[];

function renderFold(width: number, extra: Record<string, unknown> = {}) {
  document.body.style.width = `${width}px`;
  render(TopBar, {
    nowMs: 1_700_000_000_000,
    connected: true,
    mobile: false,
    touch: true,
    sessions,
    heavySlot: slot,
    limits,
    assistant: assistants[0],
    assistants,
    onassistant: () => {},
    oncommandbar: () => {},
    ...extra,
  });
  const hud = document.querySelector<HTMLElement>(".hud");
  expect(hud, "TopBar .hud mounted").not.toBeNull();
  return hud!;
}

/** The rendered compaction level, read off the DOM signals each tier leaves. */
function renderedLevel(hud: HTMLElement): number {
  if (!hud.querySelector(".search")!.classList.contains("compact")) return 0;
  if (!hud.classList.contains("fold")) return 1;
  return hud.querySelector(".gauge-wrap") ? 2 : 3;
}

// The ladder finishes before paint, but grown content is re-checked a frame later; wait until the bar fits AND the level holds still.
async function settle(hud: HTMLElement) {
  await vi.waitFor(
    () => {
      expect(hud.scrollWidth, "bar overflows").toBeLessThanOrEqual(hud.clientWidth + 1);
    },
    { timeout: 2000 },
  );
  let prev = renderedLevel(hud);
  for (let stable = 0; stable < 3;) {
    await new Promise<void>((r) => requestAnimationFrame(() => r()));
    const cur = renderedLevel(hud);
    stable = cur === prev ? stable + 1 : 0;
    prev = cur;
  }
  return prev;
}

function expectControlsInside(hud: HTMLElement) {
  const bar = hud.getBoundingClientRect();
  for (const c of hud.querySelectorAll<HTMLElement>("button, a[href]")) {
    const r = c.getBoundingClientRect();
    const label = c.getAttribute("aria-label") || c.className;
    expect(r.width, `${label} has zero width`).toBeGreaterThan(0);
    expect(r.left, `${label} left of bar`).toBeGreaterThanOrEqual(bar.left - 2);
    expect(r.right, `${label} right of bar`).toBeLessThanOrEqual(bar.right + 2);
  }
}

afterEach(() => {
  document.body.innerHTML = "";
  document.body.style.width = "";
});

describe("TopBar — coarse-pointer unfolded fold keeps every control in the bar", () => {
  it("sweeps 769–1000px: no overflow, gear reachable, ladder monotonic and exercised", async () => {
    const levels: { width: number; level: number }[] = [];
    for (const width of [1000, 920, 883, 840, 800, 769]) {
      await page.viewport(width, 820);
      const hud = renderFold(width);
      const level = await settle(hud);
      expectControlsInside(hud);
      const label = hud.querySelector<HTMLElement>(".gauge-wrap .g-label");
      if (level === 2) {
        expect(label && getComputedStyle(label).display, `window label dropped at ${width}`).toBe(
          "none",
        );
      }
      levels.push({ width, level });
      document.body.innerHTML = "";
    }
    for (let i = 1; i < levels.length; i++) {
      expect(
        levels[i].level,
        `level never drops as the bar narrows (${levels[i - 1].width}→${levels[i].width})`,
      ).toBeGreaterThanOrEqual(levels[i - 1].level);
    }
    expect(
      levels.some((l) => l.level === 3),
      `some width squeezes the usage trigger out: ${JSON.stringify(levels)}`,
    ).toBe(true);
    expect(
      levels.some((l) => l.level < 3),
      `some width keeps the usage trigger: ${JSON.stringify(levels)}`,
    ).toBe(true);
  });

  it("squeezed: the gear's usage block opens the usage panel, and it stays open", async () => {
    await page.viewport(769, 820);
    const onusage = vi.fn();
    const hud = renderFold(769, { onusage });
    expect(await settle(hud)).toBe(3);

    await page.getByRole("button", { name: m.topbar_menu_aria() }).click();
    document.querySelector<HTMLElement>(".gear-menu .gm-open")!.click();

    const panel = () => page.getByRole("dialog", { name: m.topbar_gauge_popover_title() });
    await expect.element(panel()).toBeInTheDocument();
    expect(document.querySelector(".gear-menu"), "gear menu closed").toBeNull();
    await new Promise<void>((r) => requestAnimationFrame(() => r()));
    await expect.element(panel()).toBeInTheDocument();
    expect(onusage).not.toHaveBeenCalled();
  });

  it("no usage data: even fully compacted, the gear's usage block still opens the usage view", async () => {
    // Narrow enough that the fold render overflows (level 3) — with no inline trigger to hide,
    // squeeze must not reroute the gear row to the panel, which would close at once.
    await page.viewport(560, 820);
    const onusage = vi.fn();
    const hud = renderFold(560, { limits: null, onusage });
    await vi.waitFor(() => expect(hud.classList.contains("fold")).toBe(true), { timeout: 2000 });
    for (let i = 0; i < 5; i++) await new Promise<void>((r) => requestAnimationFrame(() => r()));

    await page.getByRole("button", { name: m.topbar_menu_aria() }).click();
    document.querySelector<HTMLElement>(".gear-menu .gm-open")!.click();
    expect(onusage).toHaveBeenCalledOnce();
  });

  it("held tasks keep the usage trigger even at the narrowest fold", async () => {
    await page.viewport(769, 820);
    const hud = renderFold(769, { heldCount: 2 });
    await vi.waitFor(() => expect(renderedLevel(hud)).toBeGreaterThanOrEqual(2), {
      timeout: 2000,
    });
    expect(hud.querySelector(".gauge-wrap .gauge-btn.held"), "held usage trigger").not.toBeNull();
  });

  it("floor level with an active origin filter: the chip gives up width, not the controls", async () => {
    await page.viewport(740, 820);
    const hud = renderFold(740, {
      originFilter: "scheduled",
      originCounts: { scheduled: 1, drain: 2, manual: 3 },
      originOffered: true,
      onoriginfilter: () => {},
    });
    expect(await settle(hud)).toBe(3);
    expect(hud.querySelector(".origin-chip"), "origin chip shown").not.toBeNull();
    expect(hud.scrollWidth).toBeLessThanOrEqual(hud.clientWidth + 1);
    expectControlsInside(hud);
  });
});
