import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render } from "vitest-browser-svelte";
import "../../../app.css";
import { m } from "#lib/paraglide/messages.js";
import { reviews, planGates, repoConfig } from "#lib/reviews.svelte.js";
import type { PlanGate, ReviewVerdict } from "#lib/types.js";
import { expectQuietLegible, tokenColor } from "#lib/test-support/contrast.js";
import { cancelReview, holdReview, reviewPlan } from "#lib/api.js";

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return { ...actual, holdReview: vi.fn(), cancelReview: vi.fn(), reviewPlan: vi.fn() };
});

const { default: ReviewInFlightBanner } = await import("./ReviewInFlightBanner.svelte");

const REPO = "/r";
const ID = "s1";

// Minimal session; the banner only reads id/repoPath/planPhase/auto/autopilotEnabled.
const sess = (over: Record<string, unknown> = {}) => ({
  id: ID,
  repoPath: REPO,
  planPhase: null,
  auto: false,
  autopilotEnabled: false,
  ...over,
});

// Props typed loosely — the banner's Session prop is a large type we don't need in full here.
const props = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  session: sess(),
  dStatus: "idle",
  activity: undefined,
  keystrokes: 0,
  tab: "term",
  ...over,
});

const changesRequested = (): ReviewVerdict => ({
  sessionId: ID,
  headSha: "abc",
  decision: "changes_requested",
  summary: "needs work",
  body: "B",
  findings: ["fix X"],
  addressRound: 1, // < cap → addressStallStatus === "round" (never "stalled"): clock-independent
  addressCap: 3,
  finalRoundPending: false,
  finalRoundTimeoutMs: 900_000,
  updatedAt: 0,
});

const approvedGate = (): PlanGate => ({
  sessionId: ID,
  planHash: "abc",
  decision: "approved",
  summary: "ok",
  body: "B",
  findings: [],
  round: 0,
  cap: 5,
  approved: true,
  plan: "PLAN",
  updatedAt: 0,
});

const feedLines = () => [...document.querySelectorAll(".rb-pv-line")].map((e) => e.textContent);
const banner = () => document.querySelector(".review-banner");

beforeEach(() => {
  reviews.map = {};
  reviews.reviewing = {};
  reviews.reviewerEnv = {};
  reviews.activity = {};
  planGates.map = {};
  planGates.reviewing = {};
  planGates.reviewerEnv = {};
  planGates.activity = {};
  planGates.held.map = {};
  reviews.held.map = {};
  repoConfig.autoAddress = {};
  vi.clearAllMocks();
  repoConfig.autopilot = {};
});

afterEach(() => {
  document.body.innerHTML = "";
});

describe("ReviewInFlightBanner preview — in-flight tier", () => {
  it("shows the Plan Gate reviewer's CLI, model, and effort below the headline", async () => {
    planGates.applyReviewing(ID, true, {
      provider: "codex",
      model: "gpt-5.5",
      effort: "high",
    });
    render(ReviewInFlightBanner, props() as never);

    await expect
      .poll(() => document.querySelector(".rb-env")?.textContent?.trim())
      .toBe("Codex · gpt-5.5 · High");
  });

  it("shows the critic reviewer's environment when auto-address makes the banner visible", async () => {
    repoConfig.autoAddress = { [REPO]: true };
    reviews.setReviewing(ID, true, {
      provider: "claude",
      model: "opus",
      effort: "high",
    });
    render(ReviewInFlightBanner, props() as never);

    await expect
      .poll(() => document.querySelector(".rb-env")?.textContent?.trim())
      .toBe("Claude Code · opus · High");
  });

  it("adds the critic's elapsed time against its hard deadline to the environment line", async () => {
    reviews.setReviewing(ID, true, {
      provider: "codex",
      model: "gpt-5.5",
      effort: "high",
      startedAt: Date.now() - 3 * 60_000 - 10_000,
      timeoutMs: 600_000,
    });
    render(ReviewInFlightBanner, props() as never);

    await expect
      .poll(() => document.querySelector(".rb-env")?.textContent?.trim())
      .toBe(
        `Codex · gpt-5.5 · High · ${m.reviewbanner_run_clock({ elapsed: "3", timeout: "10" })}`,
      );
  });

  it("keeps the current banner unchanged when the reviewer provider is unavailable", async () => {
    planGates.applyReviewing(ID, true, { provider: null, model: "opus", effort: "high" });
    render(ReviewInFlightBanner, props() as never);

    await expect.poll(() => banner()).not.toBeNull();
    expect(document.querySelector(".rb-env")).toBeNull();
  });

  it("critic in-flight (auto-address on): renders the rolling activity feed, oldest→newest", async () => {
    repoConfig.autoAddress = { [REPO]: true };
    reviews.setReviewing(ID, true);
    reviews.setActivity(ID, "read review.ts");
    reviews.setActivity(ID, "$ git diff main...HEAD");
    render(ReviewInFlightBanner, props() as never);
    await expect.poll(feedLines).toEqual(["read review.ts", "$ git diff main...HEAD"]); // newest line sits at the bottom
  });

  it("plan-gate in-flight: renders the reviewer's activity feed", async () => {
    planGates.applyReviewing(ID, true);
    planGates.setActivity(ID, "read .shepherd-plan.md");
    render(ReviewInFlightBanner, props() as never);
    await expect.poll(feedLines).toEqual(["read .shepherd-plan.md"]);
  });

  it("caps the preview at 2 lines, dropping the oldest (newest at the bottom)", async () => {
    planGates.applyReviewing(ID, true);
    for (const l of ["act-1", "act-2", "act-3", "act-4", "act-5"]) planGates.setActivity(ID, l);
    render(ReviewInFlightBanner, props() as never);
    await expect.poll(feedLines).toEqual(["act-4", "act-5"]);
  });

  it("shows the waiting placeholder (no feed lines) before the first activity arrives", async () => {
    planGates.applyReviewing(ID, true);
    render(ReviewInFlightBanner, props() as never);
    await expect
      .poll(() => document.querySelector(".rb-pv-wait")?.textContent)
      .toBe(m.reviewbanner_preview_waiting());
    expect(feedLines()).toEqual([]);
  });

  it("keeps a stable banner height as the feed fills from 0 to 2 lines", async () => {
    planGates.applyReviewing(ID, true);
    render(ReviewInFlightBanner, props() as never);
    await expect
      .poll(() => document.querySelector(".rb-pv-wait")?.textContent)
      .toBe(m.reviewbanner_preview_waiting());
    const emptyH = banner()!.getBoundingClientRect().height;
    for (const l of ["act-1", "act-2"]) planGates.setActivity(ID, l);
    await expect.poll(() => feedLines().length).toBe(2);
    const fullH = banner()!.getBoundingClientRect().height;
    expect(fullH).toBe(emptyH); // reserved 2-row preview area → one xterm refit, not per-line churn
  });

  // The reflow guarantee: in a short pane the banner caps its own height so the terminal
  // (.term-mount = 100% - --review-banner-h, floored at 4rem) can always reflow ABOVE it —
  // i.e. banner ≤ containerHeight - 4rem, so .term-mount never drops under its floor and the
  // prompt is never overlaid. See ReviewInFlightBanner's .review-banner max-height.
  it("caps its height in a short pane so the terminal keeps its 4rem reflow floor", async () => {
    planGates.applyReviewing(ID, true, {
      provider: "codex",
      model: "gpt-5.5",
      effort: "high",
    });
    for (const l of ["act-1", "act-2"]) planGates.setActivity(ID, l);
    render(ReviewInFlightBanner, props() as never);
    await expect.poll(() => banner()).not.toBeNull();
    // The banner is position:absolute; make its mount div a positioned, definite short
    // containing block — otherwise the % cap resolves against the viewport and is never
    // exercised. (Read the host off the DOM: render()'s typed result varies by version.)
    const host = banner()!.parentElement as HTMLElement;
    host.style.position = "relative";
    host.style.height = "120px";
    await expect.poll(() => feedLines().length).toBe(2);
    const remPx = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const containerH = host.getBoundingClientRect().height;
    const bannerH = banner()!.getBoundingClientRect().height;
    expect(bannerH).toBeLessThanOrEqual(containerH - 4 * remPx + 0.5); // +0.5px rounding tolerance
    expect(bannerH).toBeGreaterThan(0); // clamped, not collapsed — headline still shows at 120px
    expect(document.querySelector(".rb-text")?.textContent?.trim()).toBeTruthy(); // headline present (ellipsized)
    expect(document.querySelector(".rb-env")?.textContent?.trim()).toBe("Codex · gpt-5.5 · High");
  });
});

describe("ReviewInFlightBanner — ticking elapsed time", () => {
  const T0 = 1_800_000_000_000;
  const env = (startedAt?: number) => ({
    provider: "codex" as const,
    model: "gpt-5.5",
    effort: "high",
    ...(startedAt === undefined ? {} : { startedAt }),
  });
  const wait = () => document.querySelector(".rb-pv-wait")?.textContent;
  const timer = () => document.querySelector(".rb-pv-timer")?.textContent;
  const starting = (elapsed: string) => m.reviewbanner_preview_waiting_elapsed({ elapsed });
  const height = () => banner()!.getBoundingClientRect().height;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"], now: T0 });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts up every second before the first activity, from the server's start time", async () => {
    planGates.applyReviewing(ID, true, env(T0 - 134_000));
    render(ReviewInFlightBanner, props() as never);
    await expect.poll(wait).toBe(starting("02:14"));
    const h = height();
    const headline = document.querySelector(".rb-head")!.textContent;
    vi.advanceTimersByTime(1000);
    await expect.poll(wait).toBe(starting("02:15"));
    expect(height()).toBe(h); // no xterm refit per tick
    // never announced: the timer lives in the aria-hidden preview, the live headline is untouched
    expect(document.querySelector(".rb-pv-wait")!.closest("[aria-hidden='true']")).not.toBeNull();
    expect(document.querySelector(".rb-head")!.textContent).toBe(headline);
  });

  it("keeps counting beside the newest feed line, at the same banner height", async () => {
    reviews.setReviewing(ID, true, env(T0 - 5000));
    render(ReviewInFlightBanner, props() as never);
    await expect.poll(wait).toBe(starting("00:05"));
    const h = height();
    for (const l of ["read review.ts", "$ git diff ".repeat(80)]) reviews.setActivity(ID, l);
    await expect.poll(timer).toBe("00:05");
    vi.advanceTimersByTime(2000);
    await expect.poll(timer).toBe("00:07");
    expect(height()).toBe(h);
    const row = document.querySelector(".rb-pv-newest")!;
    expect(row.querySelector(".rb-pv-line")!.textContent).toContain("$ git diff");
    // a long line ellipsizes instead of pushing the timer out of the banner
    expect(row.querySelector(".rb-pv-timer")!.getBoundingClientRect().right).toBeLessThanOrEqual(
      banner()!.getBoundingClientRect().right,
    );
  });

  it("shows 00:00 when the client clock lags behind the server", async () => {
    planGates.applyReviewing(ID, true, env(T0 + 3000));
    render(ReviewInFlightBanner, props() as never);
    await expect.poll(wait).toBe(starting("00:00"));
  });

  it("shows no timer and runs no interval without a start time", async () => {
    planGates.applyReviewing(ID, true, env());
    render(ReviewInFlightBanner, props() as never);
    await expect.poll(wait).toBe(m.reviewbanner_preview_waiting());
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops the interval on hold, run end and unmount", async () => {
    planGates.applyReviewing(ID, true, env(T0));
    const { unmount } = await render(ReviewInFlightBanner, props() as never);
    await expect.poll(() => vi.getTimerCount()).toBe(1);

    planGates.held.set(ID, true);
    await expect.poll(() => vi.getTimerCount()).toBe(0);
    expect(wait()).toBe(m.reviewbanner_preview_waiting());

    planGates.held.set(ID, false);
    await expect.poll(() => vi.getTimerCount()).toBe(1);
    planGates.applyReviewing(ID, false);
    await expect.poll(() => vi.getTimerCount()).toBe(0);

    planGates.applyReviewing(ID, true, env(T0));
    await expect.poll(() => vi.getTimerCount()).toBe(1);
    await unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// Auto-address off: the critic's result is never pasted into this session, but the operator
// still needs to see that it runs — otherwise the idle terminal reads as "stuck".
describe("ReviewInFlightBanner — critic that cannot paste (watch tier)", () => {
  beforeEach(() => {
    repoConfig.autoAddress = { [REPO]: false };
  });

  it("shows the progress copy and the reviewer's live feed", async () => {
    reviews.setReviewing(ID, true);
    for (const l of ["$ git diff", "read poller.ts"]) reviews.setActivity(ID, l);
    render(ReviewInFlightBanner, props() as never);
    await expect.poll(() => banner()?.getAttribute("data-tone")).toBe("watch");
    expect(banner()?.textContent).toContain(m.reviewbanner_watch());
    await expect.poll(feedLines).toEqual(["$ git diff", "read poller.ts"]);
    expect(banner()?.querySelector(".rb-cog")).not.toBeNull();
  });

  it("offers Cancel but no Hold, and typing does not escalate", async () => {
    reviews.setReviewing(ID, true);
    const { rerender } = await render(ReviewInFlightBanner, props() as never);
    await expect.poll(() => button(m.reviewbanner_cancel())).toBeTruthy();
    expect(button(m.reviewbanner_hold())).toBeUndefined();
    await rerender(props({ keystrokes: 1 }) as never);
    await expect.poll(() => banner()?.getAttribute("data-tone")).toBe("watch");
  });

  it("concludes with a brief 'nothing pasted' tier", async () => {
    reviews.setReviewing(ID, true);
    render(ReviewInFlightBanner, props() as never);
    await expect.poll(() => banner()?.getAttribute("data-tone")).toBe("watch");
    reviews.map = { [ID]: { ...changesRequested(), addressRound: 0 } };
    reviews.setReviewing(ID, false);
    await expect.poll(() => banner()?.getAttribute("data-tone")).toBe("nothing");
    expect(banner()?.textContent).toContain(m.reviewbanner_nothing());
    // #3283: the slate tone keeps its hue on border/wash; text reads muted (slate is 3.0:1)
    expectQuietLegible(banner() as HTMLElement);
    // …while the ✓/✕ icon keeps the slate status hue
    expect(getComputedStyle(banner()!.querySelector(".rb-icon")!).color).toBe(
      tokenColor("--status-done"),
    );
  });
});

describe("ReviewInFlightBanner preview — negative cases (no preview / no dim)", () => {
  it("addressing phase (agent reworks in the PTY): banner shows, but no preview", async () => {
    reviews.map = { [ID]: changesRequested() }; // not reviewing; running; executing → addressing
    render(
      ReviewInFlightBanner,
      props({ session: sess({ planPhase: "executing" }), dStatus: "running" }) as never,
    );
    await expect.poll(() => banner()?.getAttribute("data-phase")).toBe("addressing");
    expect(document.querySelector(".rb-preview")).toBeNull();
  });

  it("conclusion phase (verdict just landed): banner shows, but no preview", async () => {
    planGates.applyReviewing(ID, true);
    render(ReviewInFlightBanner, props() as never);
    await expect
      .poll(() => document.querySelector(".rb-pv-wait")?.textContent)
      .toBe(m.reviewbanner_preview_waiting());
    // land an approved verdict and end the review → the brief conclusion tier
    planGates.map = { [ID]: approvedGate() };
    planGates.applyReviewing(ID, false);
    await expect.poll(() => banner()?.getAttribute("data-phase")).toBe("conclusion");
    expect(document.querySelector(".rb-preview")).toBeNull();
  });
});

// The `keystrokes` prop is a monotonic count of genuine operator input into the PTY
// (Viewport's opKeystrokes). It is deliberately NOT a count of xterm onData frames —
// those also carry mouse reports, which is what used to escalate this banner on mere
// pointer movement (issue #1022). The banner just reacts to the number going up.
describe("ReviewInFlightBanner — sticky escalation on operator input", () => {
  it("stays calm while the count holds, escalates once it rises mid-review", async () => {
    planGates.applyReviewing(ID, true);
    const { rerender } = await render(ReviewInFlightBanner, props({ keystrokes: 0 }) as never);

    await expect.poll(() => banner()?.getAttribute("data-tone")).toBe("calm");

    // pointer activity no longer moves the count → banner stays calm
    await rerender(props({ keystrokes: 0 }) as never);
    await expect.poll(() => banner()?.getAttribute("data-tone")).toBe("calm");

    // the operator types → the count rises → escalate, and stick
    await rerender(props({ keystrokes: 1 }) as never);
    await expect.poll(() => banner()?.getAttribute("data-tone")).toBe("escalated");
    await expect.poll(() => banner()?.textContent?.includes(m.reviewbanner_escalated())).toBe(true);

    await rerender(props({ keystrokes: 1 }) as never);
    await expect.poll(() => banner()?.getAttribute("data-tone")).toBe("escalated");
  });
});

const button = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".rb-btn")].find((b) =>
    b.textContent?.includes(label),
  );

describe("ReviewInFlightBanner — hold / cancel / restart", () => {
  it("offers Hold + Cancel in the calm and the escalated tier", async () => {
    planGates.applyReviewing(ID, true);
    const { rerender } = await render(ReviewInFlightBanner, props() as never);
    await expect.poll(() => button(m.reviewbanner_hold())).toBeTruthy();
    expect(button(m.reviewbanner_cancel())).toBeTruthy();
    await rerender(props({ keystrokes: 1 }) as never);
    await expect.poll(() => banner()?.getAttribute("data-tone")).toBe("escalated");
    expect(button(m.reviewbanner_hold())).toBeTruthy();
  });

  it("Hold → held tier with Resume; Resume releases it", async () => {
    vi.mocked(holdReview).mockResolvedValue();
    planGates.applyReviewing(ID, true);
    await render(ReviewInFlightBanner, props() as never);
    await expect.poll(() => button(m.reviewbanner_hold())).toBeTruthy();
    button(m.reviewbanner_hold())!.click();
    await expect.poll(() => banner()?.getAttribute("data-tone")).toBe("held");
    expect(holdReview).toHaveBeenCalledWith(ID, true);
    expect(banner()?.textContent).toContain(m.reviewbanner_held());

    button(m.reviewbanner_resume())!.click();
    await expect.poll(() => banner()?.getAttribute("data-tone")).toBe("calm");
    expect(holdReview).toHaveBeenLastCalledWith(ID, false);
  });

  it("Cancel → cancelled tier (no conclusion flash); Restart re-runs the review", async () => {
    vi.mocked(cancelReview).mockImplementation(async () => {
      planGates.applyReviewing(ID, false); // the socket's run-end edge, before the HTTP reply
    });
    vi.mocked(reviewPlan).mockResolvedValue("started");
    planGates.map = { [ID]: approvedGate() }; // would otherwise conclude as "awaiting-go"
    planGates.applyReviewing(ID, true);
    await render(ReviewInFlightBanner, props() as never);
    await expect.poll(() => button(m.reviewbanner_cancel())).toBeTruthy();
    button(m.reviewbanner_cancel())!.click();
    await expect.poll(() => banner()?.getAttribute("data-phase")).toBe("cancelled");
    expect(banner()?.textContent).toContain(m.reviewbanner_cancelled());

    button(m.reviewbanner_restart())!.click();
    await expect.poll(() => reviewPlan).toHaveBeenCalledWith(ID);
    await expect.poll(() => banner()).toBeNull();
  });

  it("a failed cancel shows the error and keeps the review running", async () => {
    vi.mocked(cancelReview).mockRejectedValue(new Error("review is finalizing"));
    planGates.applyReviewing(ID, true);
    await render(ReviewInFlightBanner, props() as never);
    await expect.poll(() => button(m.reviewbanner_cancel())).toBeTruthy();
    button(m.reviewbanner_cancel())!.click();
    await expect
      .poll(() => document.querySelector(".rb-error")?.textContent)
      .toContain("review is finalizing");
    expect(banner()?.getAttribute("data-phase")).toBe("in-flight");
  });

  it("dismiss clears the cancelled tier", async () => {
    vi.mocked(cancelReview).mockResolvedValue();
    planGates.applyReviewing(ID, true);
    await render(ReviewInFlightBanner, props() as never);
    await expect.poll(() => button(m.reviewbanner_cancel())).toBeTruthy();
    button(m.reviewbanner_cancel())!.click();
    planGates.applyReviewing(ID, false);
    await expect.poll(() => banner()?.getAttribute("data-phase")).toBe("cancelled");
    document
      .querySelector<HTMLButtonElement>(`[aria-label="${m.reviewbanner_dismiss()}"]`)!
      .click();
    await expect.poll(() => banner()).toBeNull();
  });
});

describe("ReviewInFlightBanner — tabs", () => {
  it("shows on the chat tab too, so a running review is visible there", async () => {
    planGates.applyReviewing(ID, true);
    render(ReviewInFlightBanner, props({ tab: "chat" }) as never);
    await expect.poll(() => banner()?.getAttribute("data-phase")).toBe("in-flight");
    expect(banner()!.textContent).toContain(m.reviewbanner_calm());
  });

  it("stays hidden off the term and chat tabs", async () => {
    planGates.applyReviewing(ID, true);
    render(ReviewInFlightBanner, props({ tab: "diff" }) as never);
    await new Promise((r) => setTimeout(r, 20));
    expect(banner()).toBeNull();
  });
});
