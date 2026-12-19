import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../../app.css";
import type { StuckCategory, StuckReport, StuckReportSnapshot } from "#lib/types.js";
import { m } from "#lib/paraglide/messages.js";

const api = vi.hoisted(() => ({
  getStuckReport: vi.fn<() => Promise<StuckReportSnapshot>>(),
  runStuckReport: vi.fn<() => Promise<{ running: true }>>(),
}));
vi.mock("#lib/api.js", async (orig) => ({ ...((await orig()) as object), ...api }));

const { stuckReport } = await import("#lib/stuck-report.svelte.js");
const { default: StuckLens } = await import("./StuckLens.svelte");

const cat = (key: string, over: Partial<StuckCategory> = {}): StuckCategory => ({
  key,
  source: "block",
  label: null,
  automation: null,
  count: 1,
  sessions: 1,
  waitMeasured: 0,
  waitTotalMs: null,
  waitMedianMs: null,
  examples: [],
  ...over,
});

const report = (over: Partial<StuckReport> = {}): StuckReport => ({
  id: "r1",
  createdAt: Date.UTC(2026, 11, 19, 12),
  windowStart: Date.UTC(2026, 11, 12),
  windowEnd: Date.UTC(2026, 11, 19),
  trigger: "weekly",
  status: "ok",
  error: null,
  steerError: null,
  model: "sonnet",
  body: {
    categories: [
      cat("permission", {
        count: 9,
        sessions: 4,
        waitMeasured: 3,
        waitTotalMs: 30 * 60_000,
        waitMedianMs: 5 * 60_000,
        examples: [
          { sessionId: "s-1", desig: "TASK-1" },
          { sessionId: "abcdef1234567890", desig: null },
        ],
      }),
      cat("steer:0", {
        source: "steer",
        label: "Nudges to continue",
        automation: "Turn on autopilot for shepherd",
        count: 6,
      }),
      cat("stall", { source: "stall", count: 2, waitMeasured: 2, waitTotalMs: 120 * 60_000 }),
      cat("action_request", { source: "action_request", count: 1 }),
    ],
    byWait: ["stall", "permission"],
    totals: { touches: 18, waitTotalMs: 150 * 60_000 },
    steers: { total: 6, categorized: true, capped: false },
    rowsCapped: false,
  },
  ...over,
});

async function mount(snap: StuckReportSnapshot) {
  api.getStuckReport.mockResolvedValue(snap);
  render(StuckLens);
  await vi.waitFor(() => expect(stuckReport.loaded).toBe(true));
}

beforeEach(() => {
  stuckReport.running = false;
  stuckReport.report = null;
  stuckReport.loaded = false;
  stuckReport.loadError = false;
  stuckReport.runError = false;
  api.getStuckReport.mockReset();
  api.runStuckReport.mockReset();
});

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const rowKeys = () =>
  [...document.querySelectorAll("tbody th")].map((th) => th.textContent?.trim());

describe("StuckLens", () => {
  it("shows the top 3 with their automation candidates, fixed and helper-written", async () => {
    await mount({ running: false, report: report() });
    const cards = [...document.querySelectorAll(".top-card")];
    expect(cards).toHaveLength(3);
    expect(cards[0]!.textContent).toContain(m.usage_stuck_cat_permission());
    expect(cards[0]!.textContent).toContain(m.usage_stuck_candidate_permission());
    expect(cards[0]!.textContent).toContain(m.usage_stuck_top_wait({ wait: "5m" }));
    expect(cards[1]!.textContent).toContain("Nudges to continue");
    expect(cards[1]!.textContent).toContain("Turn on autopilot for shepherd");
    expect(cards[2]!.textContent).toContain(m.usage_stuck_candidate_stall());
    await expect.element(page.getByText(m.usage_stuck_touches({ n: 18 }))).toBeVisible();
  });

  it("table links examples to their session and marks unmeasured waits", async () => {
    await mount({ running: false, report: report() });
    const links = [...document.querySelectorAll("tbody tr")[0]!.querySelectorAll("a")];
    expect(links.map((a) => a.textContent)).toEqual(["TASK-1", "abcdef12"]);
    expect(links[0]!.getAttribute("href")).toContain("?session=s-1");
    const steerRow = document.querySelectorAll("tbody tr")[1]!;
    expect(steerRow.querySelectorAll("td")[2]!.textContent?.trim()).toBe("—");
    expect(document.querySelectorAll("tbody tr")[0]!.textContent).toContain(
      m.usage_stuck_measured({ n: 3, total: 9 }),
    );
  });

  it("sorts the table by wait on demand", async () => {
    await mount({ running: false, report: report() });
    expect(rowKeys()[0]).toBe(m.usage_stuck_cat_permission());
    await page.getByRole("button", { name: m.usage_stuck_sort_wait() }).click();
    await vi.waitFor(() => expect(rowKeys()[0]).toBe(m.usage_stuck_cat_stall()));
    expect(rowKeys().at(-1)).toBe(m.usage_stuck_cat_action_request());
  });

  it("says when the steers could not be grouped", async () => {
    await mount({ running: false, report: report({ steerError: "spawn-failed: ENOENT" }) });
    await expect.element(page.getByText(m.usage_stuck_steer_error())).toBeVisible();
    await expect
      .element(page.getByText(m.usage_stuck_err_detail({ detail: "ENOENT" })))
      .toBeVisible();
  });

  it("empty, failed and none states", async () => {
    await mount({ running: false, report: report({ status: "empty" }) });
    await expect.element(page.getByText(m.usage_stuck_empty())).toBeVisible();
    document.body.innerHTML = "";

    stuckReport.loaded = false;
    await mount({
      running: false,
      report: report({ status: "failed", error: "boom", body: null }),
    });
    await expect.element(page.getByText(m.usage_stuck_failed())).toBeVisible();
    await expect
      .element(page.getByText(m.usage_stuck_err_detail({ detail: "boom" })))
      .toBeVisible();
    document.body.innerHTML = "";

    stuckReport.loaded = false;
    await mount({ running: false, report: null });
    await expect.element(page.getByText(m.usage_stuck_none())).toBeVisible();
  });

  it("Run now starts a run and shows it running", async () => {
    api.runStuckReport.mockResolvedValue({ running: true });
    await mount({ running: false, report: null });
    await page.getByRole("button", { name: m.usage_stuck_run() }).click();
    expect(api.runStuckReport).toHaveBeenCalledTimes(1);
    await expect.element(page.getByText(m.usage_stuck_running())).toBeVisible();
  });
});
