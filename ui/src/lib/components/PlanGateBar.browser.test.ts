import { describe, it, expect, vi, afterEach } from "vitest";
import { render } from "vitest-browser-svelte";
import { page } from "vitest/browser";
import "../../app.css";
import PlanGateBar from "./PlanGateBar.svelte";
import type { PlanGate, Session } from "#lib/types.js";
import { planGates } from "#lib/reviews.svelte.js";
import { m } from "#lib/paraglide/messages.js";
import { toasts } from "#lib/toasts.svelte.js";

const api = vi.hoisted(() => ({
  replySession: vi.fn(async () => {}),
  reviewPlan: vi.fn(async (): Promise<import("#lib/api.js").PlanReviewTrigger> => "started-at-cap"),
  resumeQuota: vi.fn(async () => ({ status: "resumed" })),
  dismissQuota: vi.fn(async () => ({ status: "dismissed" })),
}));

vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return { ...actual, ...api };
});

function session(partial: Partial<Session> & { id: string }): Session {
  return {
    desig: "TASK-01",
    name: "task one",
    prompt: "p",
    repoPath: "/repo/a",
    baseBranch: "main",
    branch: "feat/x",
    worktreePath: "/wt",
    isolated: true,
    herdrSession: "h",
    herdrAgentId: "ha",
    claudeSessionId: "cs",
    model: null,
    status: "idle",
    readyToMerge: false,
    mergingSince: null,
    mergingTrainId: null,
    mergeTrainPrs: null,
    autopilotEnabled: null,
    autopilotStepCount: 0,
    autopilotPaused: false,
    autopilotComplete: false,
    autopilotQuestion: null,
    planGateEnabled: true,
    planPhase: "planning",
    autoMergeEnabled: null,
    autoMergeRebaseCount: 0,
    auto: false,
    sandboxApplied: null,
    sandboxDegraded: false,
    egressApplied: false,
    egressDegraded: false,
    research: false,
    epicAuthoring: false,
    issueNumber: null,
    lastState: "",
    createdAt: 0,
    updatedAt: 0,
    archivedAt: null,
    haltReason: null,
    haltedAt: null,
    manualSteps: [],
    manualStepsAckedAt: null,
    experimentId: null,
    experimentRole: null,
    ...partial,
  };
}

function gate(id: string, partial: Partial<PlanGate> = {}): PlanGate {
  return {
    sessionId: id,
    planHash: "hash",
    decision: "changes_requested",
    summary: "tighten scope",
    body: "Review body",
    findings: ["Replace vague availability prose.", "Add the same-head regression test."],
    round: 3,
    cap: 3,
    approved: false,
    plan: "# Execution plan",
    blocks: [],
    updatedAt: Date.now(),
    ...partial,
  };
}

afterEach(() => {
  planGates.map = {};
  planGates.reviewing = {};
  toasts.items = [];
  Object.values(api).forEach((fn) => fn.mockClear());
});

describe("PlanGateBar", () => {
  it("stays hidden while the rework loop is still below its cap", async () => {
    const id = "s-round";
    planGates.map = { [id]: gate(id, { round: 1 }) };

    render(PlanGateBar, { props: { session: session({ id }) } });

    expect(document.querySelector(".pgb")).toBeNull();
  });

  it("states the stop, the findings and what each action leads to", async () => {
    const id = "s-cap";
    planGates.map = { [id]: gate(id) };

    render(PlanGateBar, { props: { session: session({ id }) } });

    await expect
      .element(page.getByRole("heading", { name: m.plangatebar_stopped_headline({ count: 2 }) }))
      .toBeVisible();
    await expect.element(page.getByText("Replace vague availability prose.")).toBeVisible();
    await expect.element(page.getByText(m.plangatebar_resume_outcome({ cap: 3 }))).toBeVisible();
    await expect.element(page.getByText(m.plangatebar_review_outcome())).toBeVisible();
    await expect.element(page.getByText(m.plangatebar_take_over_outcome())).toBeVisible();
  });

  it("resumes with the findings, re-reviews and takes over through the existing calls", async () => {
    const id = "s-act";
    planGates.map = { [id]: gate(id) };

    render(PlanGateBar, { props: { session: session({ id }) } });

    await page.getByRole("button", { name: m.plangatebar_resume() }).click();
    await vi.waitFor(() => expect(api.resumeQuota).toHaveBeenCalledWith(id));
    await page.getByRole("button", { name: m.plangate_menu_rereview() }).click();
    await vi.waitFor(() => expect(api.reviewPlan).toHaveBeenCalledWith(id));
    await page.getByRole("button", { name: m.plangatebar_take_over() }).click();
    await vi.waitFor(() => expect(api.dismissQuota).toHaveBeenCalledWith(id));
  });

  it("sends an edited message to the agent from the inline editor", async () => {
    const id = "s-send";
    planGates.map = { [id]: gate(id) };

    render(PlanGateBar, { props: { session: session({ id }) } });

    await page.getByRole("button", { name: m.plangatebar_message() }).click();
    const draft = page.getByRole("textbox", { name: m.plangatebar_editor_label() });
    await expect.element(draft).toHaveValue(expect.stringContaining("1. Replace vague"));
    await draft.fill("Keep it narrow.");
    await page.getByRole("button", { name: m.plangate_menu_editor_send() }).click();

    await vi.waitFor(() => expect(api.replySession).toHaveBeenCalledWith(id, "Keep it narrow."));
    expect(api.resumeQuota).not.toHaveBeenCalled();
  });
});
