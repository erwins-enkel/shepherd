import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { tick } from "svelte";
import { render } from "vitest-browser-svelte";
import { page, userEvent } from "vitest/browser";
import "../../app.css";

// Mock startPreview so it resolves to "ok" without a backend. All other
// named exports from #lib/api are preserved (getSessionUsage etc. are used
// by subcomponents; they can fail silently under test — existing tests pass
// without mocking them).
// The fn is declared BEFORE vi.mock so vitest's hoisting can close over it.
const scratchpadDownloadUrlFn = vi.fn(
  () =>
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1cAAAAASUVORK5CYII=",
);
const startPreviewFn = vi.fn(async () => ({ ok: true as const, command: "npm run dev" }));
const stopPreviewFn = vi.fn(
  async () =>
    ({ killed: 1 }) as
      { killed: number } | { notBound: true } | { unsupported: true } | { refused: true },
);
// Rename resolves without a backend so the commit path (renaming → false) runs and
// the popover-reveal commit test can observe the post-rename remount.
const renameSessionFn = vi.fn(async (_id: string, name: string) => ({
  session: session({ id: "renamed", name }),
  branchRenamed: true,
}));

// Decommission probes for leftovers first; without a backend the real call throws into the
// path's own `catch`, which is indistinguishable from a clean host — mock it so the
// probes-unavailable branch is reachable.
const getLeftoversFn = vi.fn(async () => ({
  leftovers: [] as Leftover[],
  probesUnavailable: false,
}));
const getBuildQueueFn = vi.fn(async (sessionId: string): Promise<BuildQueue> => ({
  sessionId,
  approved: false,
  steps: [],
}));
const approveBuildQueueFn = vi.fn(async (sessionId: string): Promise<BuildQueue> => ({
  sessionId,
  approved: true,
  approvalKind: "operator",
  steps: [],
}));
const replySessionFn = vi.fn(async (): Promise<{ hold: null }> => ({ hold: null }));
const putBuildQueueFn = vi.fn(
  async (sessionId: string, steps: BuildQueue["steps"]): Promise<BuildQueue> => ({
    sessionId,
    steps,
    approved: false,
  }),
);

// Only tests that read the strip's chips set a response; the rest keep the real call.
const gitStateFn = vi.fn();
vi.mock("#lib/api.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#lib/api.js")>();
  return {
    ...actual,
    gitState: (id: string) =>
      gitStateFn.getMockImplementation() ? gitStateFn(id) : actual.gitState(id),
    startPreview: startPreviewFn,
    scratchpadDownloadUrl: scratchpadDownloadUrlFn,
    stopPreview: stopPreviewFn,
    renameSession: renameSessionFn,
    getLeftovers: getLeftoversFn,
    getBuildQueue: getBuildQueueFn,
    approveBuildQueue: approveBuildQueueFn,
    replySession: replySessionFn,
    putBuildQueue: putBuildQueueFn,
    getCodexSpeedOptions: vi.fn(async () => ({ fastUnavailable: null, standardAvailable: true })),
    putSessionCodexSpeed: vi.fn(async (id: string, codexSpeed: Session["codexSpeed"]) =>
      session({ id, codexSpeed, agentProvider: "codex" }),
    ),
  };
});

// Component must be imported AFTER the mock is registered.
const { default: Viewport } = await import("./Viewport.svelte");
// Dynamic import AFTER the #lib/api mock: reviews.svelte imports #lib/api, so a static
// (hoisted) import would pull the real module in before the mock registers and break it.
const { reviews, planGates, repoConfig } = await import("#lib/reviews.svelte.js");
// Dynamic import for same reason: recaps.svelte imports #lib/api via getRecaps.
const { recaps } = await import("#lib/recaps.svelte.js");
// Dynamic import for same reason: epic-draft.svelte imports #lib/api via getEpicDraft.
const { epicDrafts } = await import("#lib/epic-draft.svelte.js");
// Dynamic import for same reason: projectIcons.svelte imports #lib/api via getProjectIcons.
const { projectIcons } = await import("#lib/projectIcons.svelte.js");
const { buildQueueCollapse } = await import("#lib/build-queue-collapse.svelte.js");
import { toasts } from "#lib/toasts.svelte.js";
import { m } from "#lib/paraglide/messages.js";
import type {
  Session,
  GitState,
  BuildQueue,
  Leftover,
  Recap,
  PlanGate,
  ReviewVerdict,
  SessionActivity,
  EpicDraft,
} from "#lib/types.js";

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
    planGateEnabled: null,
    planPhase: null,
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

function planGate(partial: Partial<PlanGate> = {}): PlanGate {
  return {
    sessionId: "s1",
    planHash: "h",
    decision: "changes_requested",
    summary: "needs changes",
    body: "body",
    findings: ["tighten scope"],
    round: 1,
    cap: 5,
    approved: false,
    plan: "plan",
    updatedAt: 0,
    ...partial,
  };
}

function reviewVerdict(partial: Partial<ReviewVerdict> = {}): ReviewVerdict {
  return {
    sessionId: "s1",
    headSha: "abc",
    decision: "changes_requested",
    summary: "needs changes",
    body: "body",
    findings: ["fix it"],
    addressRound: 1,
    addressCap: 5,
    finalRoundPending: false,
    finalRoundTimeoutMs: 60_000,
    updatedAt: 0,
    ...partial,
  };
}

function activity(summary: string | null): SessionActivity {
  return {
    lastActivityTs: summary ? 1_000 : 0,
    summary,
    recentTs: [],
    recentErrTs: [],
  };
}

// A bubbling touch event with the minimal `touches` shim longPress reads
// (e.touches.length and e.touches[0].clientX/clientY on start/move; nothing off
// touchend). Dispatches touch* only — no synthetic click — so onTitleTap never
// runs from it. Hoisted to module scope: both the page-swipe describe and the
// task-info-reveal describe use it.
function fakeTouch(type: string, x: number, y: number): Event {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, "touches", {
    value: type === "touchend" ? [] : [{ clientX: x, clientY: y }],
    configurable: true,
  });
  return e;
}

// A closed-PR forge state: the strip shows its closed chip (no merge row, decom kept), so the rail
// has content and the desktop git-toggle renders. Without a mock the real call 404s → empty rail.
const closedGit: GitState = {
  kind: "github",
  state: "closed",
  checks: "none",
  deployConfigured: false,
};
function railWithContent() {
  gitStateFn.mockResolvedValue(closedGit);
  onTestFinished(() => {
    gitStateFn.mockReset();
  });
}
// Desktop keeps the strip mounted (hidden) so GitRail can report `railEmpty`: read visibility.
const stripShown = (c: Element) =>
  c.querySelector<HTMLElement>(".vp-git-strip")?.checkVisibility() ?? false;

describe("Viewport — build queue with persisted compact header fold", () => {
  beforeEach(async () => {
    localStorage.setItem("shepherd-vp-header-collapsed", "1");
    buildQueueCollapse.set(true);
    document.documentElement.dataset.theme = "light";
    await page.viewport(390, 844);
    replySessionFn.mockReset().mockResolvedValue({ hold: null });
    approveBuildQueueFn.mockClear();
    putBuildQueueFn.mockClear();
  });
  afterEach(async () => {
    localStorage.removeItem("shepherd-vp-header-collapsed");
    buildQueueCollapse.set(false);
    document.documentElement.removeAttribute("data-theme");
    await page.viewport(1280, 900);
  });
  function queue(approved: boolean): BuildQueue {
    return {
      sessionId: "folded-queue",
      approved,
      approvalKind: approved ? "auto" : undefined,
      steps: [{ id: "a", title: "Review requirements", status: "pending", position: 0 }],
    };
  }
  function props(approved: boolean) {
    return {
      session: session({ id: "folded-queue", status: "blocked", planPhase: "planning" }),
      mobile: true,
      buildQueue: queue(approved),
      previewPort: null,
      openPreviewTick: 0,
    };
  }
  for (const approved of [false, true]) {
    it(`keeps the ${approved ? "start" : "planning approval"} operable after remount with both folds saved`, async () => {
      let mounted = await render(Viewport, props(approved));
      const label = approved ? m.buildqueue_start() : m.buildqueue_approve_plan();
      await expect.element(page.getByRole("button", { name: label })).toBeVisible();
      expect(localStorage.getItem("shepherd-vp-header-collapsed")).toBe("1");
      expect(localStorage.getItem("shepherd:build-queue-collapsed")).toBe("1");
      await mounted.unmount();
      mounted = await render(Viewport, props(approved));
      const cta = page.getByRole("button", { name: label });
      await expect.element(cta).toBeVisible();
      const button = cta.element() as HTMLButtonElement;
      expect(button.getBoundingClientRect().right).toBeLessThanOrEqual(390);
      expect(button.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
      if (approved) {
        button.focus();
        await userEvent.keyboard("{Enter}");
        expect(replySessionFn).toHaveBeenCalledTimes(1);
        expect(approveBuildQueueFn).not.toHaveBeenCalled();
      } else {
        // Phone form (#2264): an awaiting queue opens expanded, read-only; editing is a mode.
        await page.getByRole("button", { name: m.buildqueue_edit() }).click();
        const title = page.getByRole("textbox", { name: `${m.buildqueue_step_title_aria()} 1` });
        await expect.element(title).toBeVisible();
        await title.fill("Review requirements carefully");
        await page.getByRole("button", { name: m.buildqueue_edit_done() }).click();
        await page.getByRole("button", { name: label }).click();
        expect(putBuildQueueFn).toHaveBeenCalledTimes(1);
        expect(putBuildQueueFn.mock.calls[0][1][0].title).toBe("Review requirements carefully");
        expect(approveBuildQueueFn).toHaveBeenCalledExactlyOnceWith("folded-queue");
        expect(replySessionFn).not.toHaveBeenCalled();
      }
      expect(localStorage.getItem("shepherd-vp-header-collapsed")).toBe("1");
      expect(mounted.container.querySelector(".vp-fold")?.getAttribute("aria-expanded")).toBe(
        "false",
      );
      await expect.element(page.getByText(m.buildqueue_action_sent())).toBeVisible();
    });
  }

  it("loads actionable queue data while folded and follows updates without unfolding", async () => {
    const load = Promise.withResolvers<BuildQueue>();
    getBuildQueueFn.mockClear();
    getBuildQueueFn.mockReturnValueOnce(load.promise);
    const onSeedBuildQueue = vi.fn();
    const mounted = await render(Viewport, { ...props(true), buildQueue: null, onSeedBuildQueue });
    expect(mounted.container.querySelector(".bqp")).toBeNull();
    onSeedBuildQueue.mockImplementation((buildQueue: BuildQueue) => {
      void mounted.rerender({ ...props(true), buildQueue, onSeedBuildQueue });
    });
    load.resolve(queue(true));
    await expect.element(page.getByRole("button", { name: m.buildqueue_start() })).toBeVisible();
    await mounted.rerender({
      ...props(true),
      buildQueue: { ...queue(true), steps: [{ ...queue(true).steps[0], status: "active" }] },
      onSeedBuildQueue,
    });
    // Phone form (#2264): nothing needed → the collapsed bar naming the running step.
    await expect
      .poll(() => mounted.container.querySelector(".bqp-focus")?.textContent)
      .toBe("Review requirements");
    expect(mounted.container.querySelector(".bqp-content")?.classList).toContain("collapsed");
    expect(mounted.container.querySelector(".bqp-approve")).toBeNull();
    await mounted.rerender({ ...props(false), onSeedBuildQueue });
    await expect
      .element(page.getByRole("button", { name: m.buildqueue_approve_plan() }))
      .toBeVisible();
    expect(localStorage.getItem("shepherd-vp-header-collapsed")).toBe("1");
    expect(getBuildQueueFn).toHaveBeenCalledExactlyOnceWith("folded-queue");
  });

  for (const status of ["active", "done"] as const) {
    it(`keeps a non-actionable ${status} queue as a collapsed bar when folded`, async () => {
      const mounted = await render(Viewport, {
        ...props(true),
        buildQueue: { ...queue(true), steps: [{ ...queue(true).steps[0], status }] },
      });
      const panel = mounted.container.querySelector<HTMLElement>(".bqp");
      expect(panel).not.toBeNull();
      expect(panel!.querySelector(".bqp-content")?.classList).toContain("collapsed");
      expect(panel!.getBoundingClientRect().height).toBeLessThanOrEqual(52);
      // Only a step still to do is named; a finished queue has no focus line.
      const focusLine = panel!.querySelector<HTMLElement>(".bqp-focus")!;
      expect(focusLine.offsetParent !== null).toBe(status === "active");
      expect(mounted.container.querySelector(".vp-fold")?.getAttribute("aria-expanded")).toBe(
        "false",
      );
    });
  }

  it("keeps an empty queue hidden under the folded details", async () => {
    const mounted = await render(Viewport, {
      ...props(true),
      buildQueue: { ...queue(true), steps: [] },
    });
    expect(mounted.container.querySelector(".bqp")).toBeNull();
  });

  it("keeps in-flight and failure feedback visible when the session starts working", async () => {
    const pending = Promise.withResolvers<{ hold: null }>();
    replySessionFn.mockReturnValueOnce(pending.promise);
    const mounted = await render(Viewport, props(true));
    await page.getByRole("button", { name: m.buildqueue_start() }).click();
    await mounted.rerender({
      ...props(true),
      session: session({ id: "folded-queue", status: "running", planPhase: "planning" }),
    });
    await expect.element(page.getByText(m.buildqueue_sending())).toBeVisible();
    pending.reject(new Error("network unavailable"));
    await expect.element(page.getByText(m.buildqueue_action_failed())).toBeVisible();
    expect(localStorage.getItem("shepherd-vp-header-collapsed")).toBe("1");
  });
});

// The Preview tab is driven by a server-fed `previewPort` (single source of truth
// for tab+pane) plus a monotonic `openPreviewTick`/`lastPreviewTick` guard so a
// row's badge click opens the tab without an iframe-load round-trip. The effect
// choreography (open on tick bump, auto-fallback to the terminal when the port
// vanishes, and NOT re-yanking the user on a later null→port flip with no bump)
// is regression-prone, so exercise it through the real component.
describe("Viewport preview tab", () => {
  // view tabs carry role="tab" (tablist a11y), so query them by that role
  const previewTab = () => page.getByRole("tab", { name: "Preview" });

  it("opens the Preview tab + renders the iframe on a badge-click tick bump", async () => {
    const { rerender } = await render(Viewport, {
      session: session({ id: "v1" }),
      previewPort: 8001,
      openPreviewTick: 0,
    });
    // bound port → the tab exists, but nothing opens it until the tick bumps
    await expect.element(previewTab()).toBeInTheDocument();
    await expect.element(previewTab()).not.toHaveClass(/active/);

    // simulate the row's Preview-badge click: a monotonic tick bump
    await rerender({
      session: session({ id: "v1" }),
      previewPort: 8001,
      openPreviewTick: 1,
    });

    await expect.element(previewTab()).toHaveClass(/active/);
    // the pane mounts a cross-origin iframe at the assigned port (URL built from
    // the live origin → host varies in CI, but the :port/ suffix is load-bearing)
    const frame = page.getByTitle("Preview", { exact: true }).element() as HTMLIFrameElement;
    expect(frame.tagName).toBe("IFRAME");
    expect(frame.getAttribute("src")).toMatch(/:8001\/$/);
  });

  it("falls back to the terminal tab when the preview port goes null while open", async () => {
    const { rerender } = await render(Viewport, {
      session: session({ id: "v2" }),
      previewPort: 8002,
      openPreviewTick: 1,
    });
    await expect.element(previewTab()).toHaveClass(/active/);

    // dev server stopped / session archived → server drops the port
    await rerender({
      session: session({ id: "v2" }),
      previewPort: null,
      openPreviewTick: 1,
    });

    // the Preview tab itself disappears (gated on hasPreview) and the terminal
    // tab is active again — no stranded dead iframe. exact: the header's redraw
    // toggle ("…terminal text…") would otherwise also match by substring.
    await expect.element(previewTab()).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("tab", { name: "Terminal", exact: true }))
      .toHaveClass(/active/);
  });

  it("offers the Browser tab only while the repo has the shared browser enabled", async () => {
    const browserTab = () => page.getByRole("tab", { name: "Browser", exact: true });
    repoConfig.sharedBrowser = {};
    await render(Viewport, { session: session({ id: "bv1" }) });
    await expect.element(browserTab()).not.toBeInTheDocument();
    repoConfig.sharedBrowser = { "/repo/a": true };
    await expect.element(browserTab()).toBeVisible();
    repoConfig.sharedBrowser = {};
    await expect.element(browserTab()).not.toBeInTheDocument();
  });

  it("opens the Browser tab on an Open-browser request, also when the repo config lands later (#2882)", async () => {
    const browserTab = () => page.getByRole("tab", { name: "Browser", exact: true });
    repoConfig.sharedBrowser = {};
    const { rerender } = await render(Viewport, { session: session({ id: "bv2" }) });
    await rerender({ session: session({ id: "bv2" }), browserRequest: { id: "bv2", tick: 1 } });
    repoConfig.sharedBrowser = { "/repo/a": true };
    await expect.element(browserTab()).toHaveClass(/active/);
    repoConfig.sharedBrowser = {};
  });

  it("ignores another session's Open-browser request on mount (#2882)", async () => {
    repoConfig.sharedBrowser = { "/repo/a": true };
    await render(Viewport, {
      session: session({ id: "bv3" }),
      browserRequest: { id: "bv2", tick: 1 },
    });
    await expect
      .element(page.getByRole("tab", { name: "Browser", exact: true }))
      .not.toHaveClass(/active/);
    await expect
      .element(page.getByRole("tab", { name: "Terminal", exact: true }))
      .toHaveClass(/active/);
    repoConfig.sharedBrowser = {};
  });

  it("does not re-open Preview on a later null→port flip without a fresh tick bump", async () => {
    // open via the initial tick, then the operator navigates away to another tab
    const { rerender } = await render(Viewport, {
      session: session({ id: "v3" }),
      previewPort: 8003,
      openPreviewTick: 1,
    });
    await expect.element(previewTab()).toHaveClass(/active/);

    const filesTab = page.getByRole("tab", { name: m.viewport_files_tab(), exact: true });
    await filesTab.click();
    await expect.element(filesTab).toHaveClass(/active/);

    // port vanishes then returns — same tick (no new badge click). The
    // lastPreviewTick guard must NOT yank the user back to Preview.
    await rerender({
      session: session({ id: "v3" }),
      previewPort: null,
      openPreviewTick: 1,
    });
    await rerender({
      session: session({ id: "v3" }),
      previewPort: 8003,
      openPreviewTick: 1,
    });

    // the tab is available again, but the operator stays on Files
    await expect.element(previewTab()).toBeInTheDocument();
    await expect.element(previewTab()).not.toHaveClass(/active/);
    await expect.element(filesTab).toHaveClass(/active/);

    // and a genuine new badge click (tick bump) still opens it
    await rerender({
      session: session({ id: "v3" }),
      previewPort: 8003,
      openPreviewTick: 2,
    });
    await expect.element(previewTab()).toHaveClass(/active/);
  });
});

describe("Viewport task detail tooltip", () => {
  const launchMetadata = {
    sourceKind: "user" as const,
    prompt: "build the task tooltip",
    issue: { number: 42, title: "Hover details", url: "https://example.test/42" },
    attachments: [
      {
        submittedName: "mockup.png",
        launchedName: "mockup.png",
        dropped: false,
        storedName: "uuid.png",
      },
      {
        submittedName: "lost-notes.md",
        launchedName: null,
        dropped: true,
        storedName: null,
      },
    ],
    branch: { baseBranch: "main", workBranch: "shepherd/task-tooltip", sharedCheckout: false },
    uiState: {
      researchChecked: false,
      planGateChecked: true,
      autopilotChecked: true,
    },
    submittedChoices: {
      planGateOverride: true,
      autopilotOverride: true,
      sandboxProfile: "autonomous" as const,
      model: "opus",
      effort: "high",
    },
    resolvedLaunch: {
      research: false,
      epicAuthoring: false,
      planGateOptIn: true,
      autopilotOptIn: true,
      storedModel: "opus",
      effort: "high",
      sandboxApplied: "autonomous" as const,
      sandboxDegraded: false,
      egressApplied: true,
      egressDegraded: false,
    },
    agent: { provider: "claude" as const, model: "opus", effort: "high" },
  };

  it("shows launch metadata and updates live plan-gate state", async () => {
    const initial = session({
      id: "tooltip",
      prompt: "fallback prompt",
      branch: "shepherd/task-tooltip",
      model: "opus",
      effort: "high",
      planGateEnabled: true,
      planPhase: "planning",
      autopilotEnabled: true,
      sandboxApplied: "autonomous",
      egressApplied: true,
      launchMetadata,
    });

    const { rerender } = await render(Viewport, {
      session: initial,
      previewPort: null,
      openPreviewTick: 0,
    });

    await page.getByText("TASK-01").hover();
    const tooltip = page.getByRole("tooltip");
    await expect.element(tooltip).toBeVisible();
    expect(tooltip.element().textContent).toContain("build the task tooltip");
    expect(tooltip.element().textContent).toContain("#42: Hover details");
    expect(tooltip.element().textContent).toContain("mockup.png");
    expect(tooltip.element().textContent).toContain("lost-notes.md");
    expect(tooltip.element().textContent).toContain("Plan gate current");
    expect(tooltip.element().textContent).toContain("Planning");
    expect(tooltip.element().textContent).toContain("Autonomous");
    expect(tooltip.element().textContent).toContain("Egress allowlist");

    const imageTrigger = page.getByRole("button", {
      name: m.newtask_preview_image_aria({ name: "mockup.png" }),
    });
    await expect.element(imageTrigger).toBeVisible();
    await imageTrigger.hover();
    await expect
      .poll(() => document.querySelector(".attachment-preview:popover-open"))
      .not.toBeNull();
    expect(scratchpadDownloadUrlFn).toHaveBeenCalledWith("tooltip", "attachments/uuid.png");
    await expect
      .poll(() => document.querySelector<HTMLImageElement>(".attachment-preview img")?.naturalWidth)
      .toBe(1);
    await page
      .getByRole("tooltip", {
        name: m.newtask_preview_image_aria({ name: "mockup.png" }),
        exact: true,
      })
      .hover();
    await expect.element(tooltip.filter({ hasText: "build the task tooltip" })).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector(".attachment-preview:popover-open")).toBeNull();

    await rerender({
      session: session({
        ...initial,
        planPhase: "executing",
      }),
      previewPort: null,
      openPreviewTick: 0,
    });

    await page.getByText("TASK-01").hover();
    expect(page.getByRole("tooltip").element().textContent).toContain("Released");
  });

  it("supports keyboard and touch previews and clears them when task details close", async () => {
    const { container, rerender } = await render(Viewport, {
      session: session({ id: "input-preview", launchMetadata }),
      previewPort: null,
      openPreviewTick: 0,
      consumeAutoFocusTerm: () => false,
    });
    const desig = container.querySelector<HTMLButtonElement>(".desig")!;
    desig.focus();
    await tick();
    const trigger = page.getByRole("button", {
      name: m.newtask_preview_image_aria({ name: "mockup.png" }),
    });
    await expect.element(trigger).toBeVisible();
    (trigger.element() as HTMLButtonElement).focus();
    await expect
      .poll(() => document.querySelector(".attachment-preview:popover-open"))
      .not.toBeNull();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.querySelector(".attachment-preview:popover-open")).toBeNull();

    await rerender({ touch: true });
    desig.dispatchEvent(fakeTouch("touchstart", 0, 0));
    await new Promise((r) => setTimeout(r, 600));
    desig.dispatchEvent(fakeTouch("touchend", 0, 0));
    await trigger.click();
    await expect
      .poll(() => document.querySelector(".attachment-preview:popover-open"))
      .not.toBeNull();
    await trigger.click();
    await expect.poll(() => document.querySelector(".attachment-preview:popover-open")).toBeNull();
    await trigger.click();
    await rerender({ session: session({ id: "another-task" }) });
    await expect.poll(() => document.querySelector(".attachment-preview:popover-open")).toBeNull();
  });

  it("keeps unavailable and non-image attachments readable", async () => {
    await render(Viewport, {
      session: session({
        id: "preview-fallback",
        launchMetadata: {
          ...launchMetadata,
          attachments: [
            ...launchMetadata.attachments,
            {
              submittedName: "notes.txt",
              launchedName: "notes.txt",
              storedName: "notes.txt",
              dropped: false,
            },
            { submittedName: "legacy.png", launchedName: "legacy.png", dropped: false },
          ],
        },
      }),
      previewPort: null,
      openPreviewTick: 0,
    });
    await page.getByText("TASK-01").hover();
    const tooltip = page.getByRole("tooltip");
    expect(tooltip.element().textContent).toContain("notes.txt");
    expect(tooltip.element().textContent).toContain("legacy.png");
    expect(tooltip.element().querySelectorAll(".preview-trigger")).toHaveLength(1);
    await page
      .getByRole("button", { name: m.newtask_preview_image_aria({ name: "mockup.png" }) })
      .hover();
    await expect.poll(() => document.querySelector(".attachment-preview img")).not.toBeNull();
    document.querySelector(".attachment-preview img")!.dispatchEvent(new Event("error"));
    await expect.element(page.getByText(m.newtask_preview_image_unavailable())).toBeVisible();
  });
});

describe("Viewport rename affordances", () => {
  // Several tests below fold/unfold the compact header; headerCollapsed persists
  // to localStorage on every toggleFold, so a prior test's fold would leak into
  // the next mount and invert its "true"→"false" assertions. Reset so every test
  // starts unfolded (mirrors the reset in the swipe-scoping describe block below). A phone's
  // session-details flag persists the same way, so it starts closed (its default) too.
  beforeEach(() => {
    localStorage.removeItem("shepherd-vp-header-collapsed");
    localStorage.removeItem("shepherd-vp-phone-details-open");
    railWithContent();
  });

  const headerNameSlug = (value: string) =>
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");

  it("renders a renamed session name once and double-click opens rename", async () => {
    const { container } = await render(Viewport, {
      session: session({
        id: "rename-head",
        name: "visible session title",
        branch: "shepherd/visible-session-title",
      }),
      previewPort: null,
      openPreviewTick: 0,
    });

    const header = container.querySelector<HTMLElement>(".vp-head:not(.mobile)");
    expect(header, "normal desktop header").not.toBeNull();
    const title = header!.querySelector<HTMLElement>(".vp-name");
    expect(title, "normal desktop header title").not.toBeNull();
    expect(title!.textContent).toBe("visible session title");
    expect(header!.querySelector(".vp-name + .sep")).toBeNull();

    const visibleIdentityNodes = Array.from(
      header!.querySelectorAll<HTMLElement>(".vp-name, .branch"),
    );
    expect(
      visibleIdentityNodes.filter(
        (node) => headerNameSlug(node.textContent ?? "") === "visible-session-title",
      ),
    ).toHaveLength(1);
    expect(header!.querySelector<HTMLElement>(".branch")?.textContent).not.toBe(
      "visible-session-title",
    );

    title!.click();
    title!.click();

    const input = page.getByRole("textbox", { name: m.viewport_rename_aria() });
    await expect.element(input).toBeInTheDocument();
    expect((input.element() as HTMLInputElement).value).toBe("visible session title");
  });

  it("keeps a distinct normal desktop branch label visible", async () => {
    const { container } = await render(Viewport, {
      session: session({
        id: "rename-branch",
        name: "visible session title",
        branch: "feature/actual-work",
      }),
      previewPort: null,
      openPreviewTick: 0,
    });

    const header = container.querySelector<HTMLElement>(".vp-head:not(.mobile)");
    expect(header, "normal desktop header").not.toBeNull();
    expect(header!.querySelector<HTMLElement>(".vp-name")?.textContent).toBe(
      "visible session title",
    );
    expect(header!.querySelector<HTMLElement>(".vp-name + .sep")).not.toBeNull();
    expect(header!.querySelector<HTMLElement>(".branch")?.textContent).toBe("feature/actual-work");
  });

  it("desktop single-tap on the title toggles the git rail instantly", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "toggle-head", name: "toggle title" }),
      previewPort: null,
      openPreviewTick: 0,
    });

    const header = container.querySelector<HTMLElement>(".vp-head:not(.mobile)");
    expect(header, "normal desktop header").not.toBeNull();
    // rail closed at rest on desktop
    await vi.waitFor(() => expect(header!.querySelector(".git-toggle")).not.toBeNull());
    expect(stripShown(container)).toBe(false);

    header!.querySelector<HTMLElement>(".vp-name")!.click();
    await expect.poll(() => stripShown(container)).toBe(true);
  });

  it("double-tap renames and restores the rail to its pre-rename state", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "toggle-rename", name: "toggle rename title" }),
      previewPort: null,
      openPreviewTick: 0,
    });

    const header = container.querySelector<HTMLElement>(".vp-head:not(.mobile)");
    await vi.waitFor(() => expect(header!.querySelector(".git-toggle")).not.toBeNull());
    const title = header!.querySelector<HTMLElement>(".vp-name");
    // two taps inside the double-tap window: tap 1 opens the rail, tap 2 undoes
    // that and opens rename → the rail returns to closed, no lingering toggle
    title!.click();
    title!.click();

    const input = page.getByRole("textbox", { name: m.viewport_rename_aria() });
    await expect.element(input).toBeInTheDocument();
    expect(stripShown(container)).toBe(false);
  });

  it("touch-desktop single tap folds the header instantly", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "touch-fold", name: "touch fold title" }),
      touch: true,
      previewPort: null,
      openPreviewTick: 0,
    });

    const fold = container.querySelector<HTMLElement>(".vp-fold");
    expect(fold, "header fold button").not.toBeNull();
    expect(fold!.getAttribute("aria-expanded")).toBe("true");

    const title = container.querySelector<HTMLElement>(".vp-name");
    expect(title, "touch-desktop title").not.toBeNull();
    title!.click();

    await expect.poll(() => fold!.getAttribute("aria-expanded")).toBe("false");
  });

  it("touch-desktop double-tap renames and restores the fold", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "touch-fold-rename", name: "touch fold rename title" }),
      touch: true,
      previewPort: null,
      openPreviewTick: 0,
    });

    const fold = container.querySelector<HTMLElement>(".vp-fold");
    expect(fold, "header fold button").not.toBeNull();

    const title = container.querySelector<HTMLElement>(".vp-name");
    // two taps inside the double-tap window: tap 1 folds the header, tap 2 undoes
    // that and opens rename → the fold returns to unfolded, no lingering toggle
    title!.click();
    title!.click();

    const input = page.getByRole("textbox", { name: m.viewport_rename_aria() });
    await expect.element(input).toBeInTheDocument();
    // .vp-actions (which contains .vp-fold) is display:none while compact+renaming,
    // so assert the attribute value, not element visibility.
    expect(fold!.getAttribute("aria-expanded")).toBe("true");
  });

  it("touch-desktop double-tap restores the pre-fold tab, not just term", async () => {
    // Both double-tap tests above start (and stay) on the default "term" tab,
    // so `tab = preFoldTab` is a no-op there — the restore itself is never
    // asserted. Switch to a non-terminal tab first so the undo path is
    // actually exercised: toggleFold() forces tab="term" on fold, so a naive
    // "call toggleFold() twice" undo would leave the tab on "term" instead of
    // restoring it.
    const { container } = await render(Viewport, {
      session: session({ id: "touch-fold-tab-restore", name: "touch tab restore title" }),
      touch: true,
      previewPort: null,
      openPreviewTick: 0,
    });

    const filesTab = page.getByRole("tab", { name: m.viewport_files_tab(), exact: true });
    await filesTab.click();
    await expect.element(filesTab).toHaveClass(/active/);

    const title = container.querySelector<HTMLElement>(".vp-name");
    expect(title, "touch-desktop title").not.toBeNull();
    // two taps inside the double-tap window: tap 1 folds the header (forcing
    // tab back to "term" internally), tap 2 undoes the fold — which must
    // restore the pre-tap tab (Files), not leave it on "term" — and opens
    // rename.
    title!.click();
    title!.click();

    const input = page.getByRole("textbox", { name: m.viewport_rename_aria() });
    await expect.element(input).toBeInTheDocument();
    await expect.element(filesTab).toHaveClass(/active/);
  });

  it("clicking the relocated git-toggle chip toggles the rail with aria-expanded", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "toggle-chip", name: "chip title" }),
      previewPort: null,
      openPreviewTick: 0,
    });

    const header = container.querySelector<HTMLElement>(".vp-head:not(.mobile)");
    const toggle = await vi.waitFor(() => {
      const t = header!.querySelector<HTMLElement>(".git-toggle");
      expect(t, "git-toggle chip").not.toBeNull();
      return t!;
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(stripShown(container)).toBe(false);

    toggle.click();
    await expect.poll(() => stripShown(container)).toBe(true);
    expect(toggle!.getAttribute("aria-expanded")).toBe("true");
  });

  it("phone single tap opens the session details and keeps the tabs", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "phone-fold", name: "phone fold title" }),
      mobile: true,
      previewPort: null,
      openPreviewTick: 0,
    });

    const fold = container.querySelector<HTMLElement>(".vp-fold");
    expect(fold, "header fold button").not.toBeNull();
    expect(fold!.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".vp-git-strip")).toBeNull();

    const trigger = container.querySelector<HTMLElement>(".vp-head.mobile .ctx-trigger");
    expect(trigger, "mobile ctx-trigger").not.toBeNull();
    trigger!.click();

    await expect.poll(() => fold!.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector(".vp-git-strip")).not.toBeNull();
    expect(container.querySelector(".tab-group.folded")).toBeNull();
  });

  it("mobile double-tap on the title still renames (folds then undoes, not a rail toggle)", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "toggle-mobile", name: "mobile title" }),
      mobile: true,
      previewPort: null,
      openPreviewTick: 0,
    });

    const trigger = container.querySelector<HTMLElement>(".vp-head.mobile .ctx-trigger");
    expect(trigger, "mobile ctx-trigger").not.toBeNull();
    trigger!.click();
    trigger!.click();

    const input = page.getByRole("textbox", { name: m.viewport_rename_aria() });
    await expect.element(input).toBeInTheDocument();
  });

  it("opens rename only for matching targeted requests", async () => {
    const { rerender } = await render(Viewport, {
      session: session({ id: "rename-target", name: "target title" }),
      previewPort: null,
      openPreviewTick: 0,
      renameRequest: { id: "other", tick: 1 },
    });

    await expect
      .element(page.getByRole("textbox", { name: m.viewport_rename_aria() }))
      .not.toBeInTheDocument();

    await rerender({
      session: session({ id: "rename-target", name: "target title" }),
      previewPort: null,
      openPreviewTick: 0,
      renameRequest: { id: "rename-target", tick: 2 },
    });

    const input = page.getByRole("textbox", { name: m.viewport_rename_aria() });
    await expect.element(input).toBeInTheDocument();
    expect((input.element() as HTMLInputElement).value).toBe("target title");
  });
});

// ── Start-preview re-entrancy guard ──────────────────────────────────────────
// Regression: the original code used $state<Set<string>> which Svelte 5 does
// NOT proxy, so .add()/.delete() never triggered reactivity and the disabled
// guard never engaged in the DOM. The fix collapses to a single SvelteMap whose
// .has() is reactive. This test asserts the guard actually disables the button.
describe("Viewport preview start — re-entrancy guard", () => {
  it("disables the Start button after a successful start (isPreviewStartPending)", async () => {
    startPreviewFn.mockImplementation(
      () =>
        new Promise((resolve) =>
          // Resolve after a short delay so the pending flag is live while we check.
          setTimeout(() => resolve({ ok: true, command: "npm run dev" }), 50),
        ),
    );

    render(Viewport, {
      session: session({ id: "rg1", status: "idle" }),
      previewPort: null,
      openPreviewTick: 0,
    });

    const startBtn = page.getByRole("button", { name: /Start dev server/i });
    await expect.element(startBtn).toBeInTheDocument();
    expect((startBtn.element() as HTMLButtonElement).disabled).toBe(false);

    // Click — startPreview is in flight but hasn't resolved yet.
    await startBtn.click();

    // The button must be disabled immediately after the click (flag set on {ok}).
    // Wait for the mock to resolve (flag is set in setPreviewPending after {ok}).
    await vi.waitFor(() =>
      expect(
        (startBtn.element() as HTMLButtonElement).disabled,
        "Start button disabled while pending",
      ).toBe(true),
    );
  });
});

// ── Stop-preview confirmation resolves per-session, not per-focused-unit ──────
// Regression: the success/timeout resolution must key off the authoritative
// per-session preview map (the whole store.preview record), NOT the single focused
// `previewPort`. Otherwise stopping unit A then navigating to unit B before the
// sweep clears A's port strands A's pending entry — its 15s timer then fires a FALSE
// "couldn't stop" warning on an actually-successful stop. The fix captures A's name
// at stop time and resolves it when A's entry clears in `previewMap`, whatever unit
// is currently focused.
describe("Viewport preview stop — per-session pending resolution", () => {
  it("confirms a stop after navigating to another unit, with the right name and no false warning", async () => {
    stopPreviewFn.mockResolvedValue({ killed: 1 });
    const infoSpy = vi.spyOn(toasts, "info");

    const base = {
      previewHost: null,
      openPreviewTick: 1, // open the Preview tab so the pane (+ Stop button) mounts
    };

    // Render unit A ("task one") with a live preview, tab open.
    const { rerender } = await render(Viewport, {
      session: session({ id: "A", name: "task one", status: "idle" }),
      previewPort: 8001,
      previewMap: { A: 8001 },
      ...base,
    });

    // Two-step arm: first click arms ("Confirm stop?"), second confirms. Use a
    // direct DOM .click() (not a pointer click): the cramped test viewport overlaps
    // the footer button with sibling chrome, so a coordinate click lands on the
    // wrong element — a layout artifact of the tiny harness, not a real-app bug
    // (the preview pane is full-size in situ). We're exercising resolution logic.
    const stopBtn = page.getByRole("button", { name: /stop dev server/i });
    await expect.element(stopBtn).toBeInTheDocument();
    (stopBtn.element() as HTMLButtonElement).click();
    const confirmBtn = page.getByRole("button", { name: /confirm stop/i });
    await expect.element(confirmBtn).toBeInTheDocument();
    (confirmBtn.element() as HTMLButtonElement).click();

    // killed > 0 → a neutral "stopping" toast, and the stop is now pending for A.
    await vi.waitFor(() =>
      expect(infoSpy.mock.calls.some(([text]) => /stopping/i.test(String(text)))).toBe(true),
    );
    infoSpy.mockClear();

    // Operator navigates to unit B ("task two") BEFORE the sweep clears A's port.
    // Then the sweep clears A's port: previewMap drops A. (B remains bound.)
    await rerender({
      session: session({ id: "B", name: "task two", status: "idle" }),
      previewPort: 8002,
      previewMap: { B: 8002 },
      ...base,
    });

    // Success toast fires for A — naming "task one" (captured at stop time), NOT the
    // now-focused "task two" — and NO assertive warning toast is raised.
    await vi.waitFor(() =>
      expect(infoSpy.mock.calls.some(([text]) => /task one/.test(String(text)))).toBe(true),
    );
    expect(infoSpy.mock.calls.some(([text]) => /task two/.test(String(text)))).toBe(false);
    expect(
      infoSpy.mock.calls.some(([, opts]) => (opts as { alert?: boolean } | undefined)?.alert),
      "no assertive warning toast on a successful stop",
    ).toBe(false);

    infoSpy.mockRestore();
  });
});

// #1922: a stop that signalled NOTHING must never render as "no dev-server process
// was found to stop" — that tells the operator their server is already gone when it is
// in fact still running, which is the exact inversion the issue exists to remove.
describe("Viewport preview stop — outcomes that signalled nothing", () => {
  async function clickStop() {
    const stopBtn = page.getByRole("button", { name: /stop dev server/i });
    await expect.element(stopBtn).toBeInTheDocument();
    (stopBtn.element() as HTMLButtonElement).click();
    const confirmBtn = page.getByRole("button", { name: /confirm stop/i });
    await expect.element(confirmBtn).toBeInTheDocument();
    (confirmBtn.element() as HTMLButtonElement).click();
  }

  for (const { label, result, key } of [
    { label: "refused", result: { refused: true } as const, key: "refused" },
    { label: "unsupported", result: { unsupported: true } as const, key: "unsupported" },
  ]) {
    it(`${label}: warns assertively with its own copy, not the "nothing found" message`, async () => {
      stopPreviewFn.mockResolvedValue(result);
      const infoSpy = vi.spyOn(toasts, "info");

      await render(Viewport, {
        session: session({ id: "A", name: "task one", status: "idle" }),
        previewPort: 8001,
        previewMap: { A: 8001 },
        previewHost: null,
        openPreviewTick: 1,
      });
      await clickStop();

      const expected =
        key === "refused"
          ? m.viewport_preview_stop_refused()
          : m.viewport_preview_stop_unsupported();
      await vi.waitFor(() =>
        expect(infoSpy.mock.calls.some(([text]) => String(text) === expected)).toBe(true),
      );
      // Assertive (role="alert"): nothing happened and the operator must notice.
      const call = infoSpy.mock.calls.find(([text]) => String(text) === expected)!;
      expect((call[1] as { alert?: boolean } | undefined)?.alert).toBe(true);
      // And emphatically NOT the honest-zero copy, nor a "stopping…" progress toast.
      expect(
        infoSpy.mock.calls.some(([text]) => String(text) === m.viewport_preview_stop_nothing()),
      ).toBe(false);
      expect(
        infoSpy.mock.calls.some(([text]) => String(text) === m.viewport_preview_stopping()),
      ).toBe(false);

      infoSpy.mockRestore();
    });
  }
});

// In the Viewport header the autopilot badge (NEEDS YOU / DELIVERED) can co-exist on
// screen with the GitRail's in-flight REVIEWING indicator. Precedence mirrors the cards:
// REVIEWING wins, so the header badge is suppressed while a critic review is in flight.
describe("Viewport autopilot badge vs in-flight review", () => {
  beforeEach(() => {
    reviews.reviewing = {};
  });

  // Target the badge by its role="img" + aria-label, NOT getByText: the keynav hint
  // ("g needs you") substring-matches the label and would mask the real badge.
  const badge = () =>
    page.getByRole("img", { name: m.session_autopilot_paused_label(), exact: true });

  it("shows NEEDS YOU when no review is in flight", async () => {
    render(Viewport, {
      session: session({ id: "vr-ctl", autopilotPaused: true }),
      previewPort: null,
      openPreviewTick: 0,
    });
    await expect.element(badge()).toBeInTheDocument();
  });

  it("suppresses NEEDS YOU while a critic review is in flight (REVIEWING wins)", async () => {
    reviews.setReviewing("vr-rev", true);
    render(Viewport, {
      session: session({ id: "vr-rev", autopilotPaused: true }),
      previewPort: null,
      openPreviewTick: 0,
    });
    await expect.element(badge()).not.toBeInTheDocument();
  });
});

describe("Viewport review banner — reflow guarantee (no prompt overlap)", () => {
  function clearReviewState() {
    reviews.map = {};
    reviews.reviewing = {};
    reviews.activity = {};
    planGates.map = {};
    planGates.reviewing = {};
    planGates.activity = {};
  }
  beforeEach(clearReviewState);
  afterEach(clearReviewState);

  // The literal reported bug: in a short terminal the tall banner overlaid the CLI prompt.
  // The banner caps its height (max-height: min(50%, 100% - 4rem)) so it leaves ≥ 4rem for
  // the terminal; .term-mount (= 100% - --review-banner-h, floored at 4rem) then reflows fully
  // ABOVE it — keeping its 4rem floor and never extending under the banner. Rendered at a short
  // terminal height where the banner's natural (uncapped) height would otherwise force the
  // reserve under its floor and overlap the prompt.
  it("caps the in-flight banner so .term-mount keeps its 4rem floor and never overlaps it", async () => {
    const id = "vr-overlap";
    planGates.applyReviewing(id, true);
    planGates.setActivity(id, "read .shepherd-plan.md");

    render(Viewport, {
      session: session({ id, status: "running", planPhase: "planning" }),
      activity: activity("read .shepherd-plan.md"),
      previewPort: null,
      openPreviewTick: 0,
    });
    const banner = () => document.querySelector<HTMLElement>(".review-banner");
    await vi.waitFor(() => expect(banner()).not.toBeNull());
    // Force a SHORT terminal (well above .vp-body's 4rem floor) so the cap has to engage.
    // Resize the Viewport's mount div (its height:100% root fills it); read it off the DOM
    // because render()'s typed result varies by version.
    const host = document.querySelector<HTMLElement>(".viewport")!.parentElement as HTMLElement;
    host.style.height = "320px";

    const mount = document.querySelector<HTMLElement>(".term-mount")!;
    expect(mount, ".term-mount should render").not.toBeNull();
    const vpBody = document.querySelector<HTMLElement>(".vp-body")!;
    const fourRem = 4 * parseFloat(getComputedStyle(document.documentElement).fontSize);

    await vi.waitFor(() => {
      const vpH = vpBody.getBoundingClientRect().height;
      const b = banner()!.getBoundingClientRect();
      const m = mount.getBoundingClientRect();
      // Reflow guarantee: the banner leaves at least a 4rem terminal (banner ≤ vp-body - 4rem).
      expect(b.height).toBeLessThanOrEqual(vpH - fourRem + 0.5);
      // → .term-mount keeps its 4rem floor …
      expect(m.height).toBeGreaterThanOrEqual(fourRem - 0.5);
      // … and never extends under the banner (the prompt is never overlaid).
      expect(m.bottom).toBeLessThanOrEqual(b.top + 0.5);
    });
  });
});

describe("Viewport active REWORK terminal strip", () => {
  function clearReviewState() {
    reviews.map = {};
    reviews.reviewing = {};
    reviews.activity = {};
    planGates.map = {};
    planGates.reviewing = {};
  }

  beforeEach(clearReviewState);
  afterEach(clearReviewState);

  function bannerHeight(container: HTMLElement): number {
    const body = container.querySelector<HTMLElement>(".vp-body");
    expect(body, ".vp-body should render").not.toBeNull();
    return parseFloat(body!.style.getPropertyValue("--review-banner-h"));
  }

  it("shows active plan-gate rework with round/cap, cog, activity summary, and reserved terminal height", async () => {
    const id = "rw-plan-active";
    planGates.map = { [id]: planGate({ sessionId: id, round: 1, cap: 5 }) };

    const { container } = await render(Viewport, {
      session: session({ id, status: "running", planPhase: "planning" }),
      activity: activity("edited .shepherd-plan.md"),
      previewPort: null,
      openPreviewTick: 0,
    });

    await expect
      .element(page.getByText("REWORK · 1/5 · edited .shepherd-plan.md"))
      .toBeInTheDocument();
    expect(
      container.querySelector(".review-banner .rb-cog"),
      "rotating cog renders",
    ).not.toBeNull();
    await vi.waitFor(() =>
      expect(
        bannerHeight(container),
        "--review-banner-h reserves the strip height",
      ).toBeGreaterThan(0),
    );
  });

  it("keeps the session's OWN model visible in the status bar during active rework", async () => {
    // The regression this feature exists to prevent: the rework strip shows the REVIEWER's
    // env, and the task agent's identity used to hide in the hover-only metaPop.
    const id = "rw-status-bar";
    planGates.map = { [id]: planGate({ sessionId: id, round: 1, cap: 5 }) };

    const { container } = await render(Viewport, {
      session: session({
        id,
        status: "running",
        planPhase: "planning",
        model: "opus",
        effort: "high",
      }),
      activity: activity("edited .shepherd-plan.md"),
      previewPort: null,
      openPreviewTick: 0,
    });

    await expect
      .element(page.getByText("REWORK · 1/5 · edited .shepherd-plan.md"))
      .toBeInTheDocument();
    const bar = container.querySelector(".ssb");
    expect(bar, "status bar renders alongside the rework strip").not.toBeNull();
    expect(bar!.textContent).toContain("Claude Code · opus · High");
  });

  it("hides parked plan-gate rework", async () => {
    const id = "rw-plan-parked";
    planGates.map = { [id]: planGate({ sessionId: id, round: 1, cap: 5 }) };

    const { container } = await render(Viewport, {
      session: session({ id, status: "blocked", planPhase: "planning" }),
      activity: activity("edited .shepherd-plan.md"),
      previewPort: null,
      openPreviewTick: 0,
    });

    expect(container.querySelector(".review-banner"), "no bottom strip while parked").toBeNull();
  });

  it("shows active PR-critic rework with source-file activity summary", async () => {
    const id = "rw-critic-active";
    reviews.map = {
      [id]: reviewVerdict({ sessionId: id, addressRound: 1, addressCap: 5 }),
    };

    render(Viewport, {
      session: session({ id, status: "running", planPhase: "executing" }),
      activity: activity("edited Viewport.svelte"),
      previewPort: null,
      openPreviewTick: 0,
    });

    await expect
      .element(page.getByText("REWORK · 1/5 · edited Viewport.svelte"))
      .toBeInTheDocument();
  });

  it("hides parked PR-critic rework", async () => {
    const id = "rw-critic-parked";
    reviews.map = {
      [id]: reviewVerdict({ sessionId: id, addressRound: 1, addressCap: 5 }),
    };

    const { container } = await render(Viewport, {
      session: session({ id, status: "done", planPhase: "executing" }),
      activity: activity("edited Viewport.svelte"),
      previewPort: null,
      openPreviewTick: 0,
    });

    expect(container.querySelector(".review-banner"), "no bottom strip while parked").toBeNull();
  });

  it("shows phase-specific fallback text when activity has no summary", async () => {
    const id = "rw-plan-fallback";
    planGates.map = { [id]: planGate({ sessionId: id, round: 2, cap: 5 }) };

    render(Viewport, {
      session: session({ id, status: "running", planPhase: "planning" }),
      activity: activity(null),
      previewPort: null,
      openPreviewTick: 0,
    });

    await expect.element(page.getByText("REWORK · 2/5 · revising the plan")).toBeInTheDocument();
  });

  it("does not stack active rework under an in-flight review", async () => {
    const id = "rw-review-wins";
    planGates.map = { [id]: planGate({ sessionId: id, round: 1, cap: 5 }) };
    planGates.applyReviewing(id, true);

    const { container } = await render(Viewport, {
      session: session({ id, status: "running", planPhase: "planning" }),
      activity: activity("edited .shepherd-plan.md"),
      previewPort: null,
      openPreviewTick: 0,
    });

    await expect.element(page.getByText(m.reviewbanner_calm())).toBeInTheDocument();
    expect(container.querySelector(".review-banner")?.textContent).not.toContain("REWORK ·");
    expect(container.querySelectorAll(".review-banner")).toHaveLength(1);
  });

  it("suppresses CI while active rework owns the shared strip", async () => {
    const id = "rw-ci-suppressed";
    reviews.map = {
      [id]: reviewVerdict({ sessionId: id, addressRound: 1, addressCap: 5 }),
    };

    const { container } = await render(Viewport, {
      session: session({ id, status: "running", planPhase: "executing" }),
      activity: activity("edited Viewport.svelte"),
      git: {
        kind: "github",
        state: "open",
        number: 12,
        url: "https://example.test/pr/12",
        checks: "pending",
        deployConfigured: false,
        runningChecks: ["verify / test"],
      },
      previewPort: null,
      openPreviewTick: 0,
    });

    await expect
      .element(page.getByText("REWORK · 1/5 · edited Viewport.svelte"))
      .toBeInTheDocument();
    expect(container.querySelectorAll(".review-banner")).toHaveLength(1);
    expect(container.querySelector(".ci-banner"), "CI strip is suppressed").toBeNull();
    await vi.waitFor(() => expect(bannerHeight(container)).toBeGreaterThan(0));
  });
});

// The bottom strip (review / CI / auto-merge) shows on the chat tab too, so a running critic or CI
// run is visible there. .chat-wrap reserves its height like .term-mount, so the strip sits below
// the composer instead of over it; off the term and chat tabs it stays hidden.
describe("Viewport bottom strip on the chat tab", () => {
  function clearReviewState() {
    reviews.map = {};
    reviews.reviewing = {};
    reviews.activity = {};
    planGates.map = {};
    planGates.reviewing = {};
  }

  beforeEach(clearReviewState);
  afterEach(clearReviewState);

  function stripHeight(container: HTMLElement): number {
    const body = container.querySelector<HTMLElement>(".vp-body");
    expect(body, ".vp-body should render").not.toBeNull();
    return parseFloat(body!.style.getPropertyValue("--review-banner-h"));
  }

  it("shows a running review below the chat composer, never over it", async () => {
    const id = "chat-strip-review";
    planGates.applyReviewing(id, true);

    const { container } = await render(Viewport, {
      session: session({ id, status: "running", planPhase: "planning" }),
      activity: activity("read .shepherd-plan.md"),
      previewPort: null,
      openPreviewTick: 0,
    });
    (container.querySelector(".viewport")!.parentElement as HTMLElement).style.height = "600px";
    await page.getByRole("tab", { name: m.viewport_chat_tab() }).click();

    const banner = await vi.waitFor(() => {
      const b = container.querySelector<HTMLElement>(".review-banner");
      expect(b, "review strip on the chat tab").not.toBeNull();
      return b!;
    });
    await vi.waitFor(() => expect(stripHeight(container)).toBeGreaterThan(0));
    const chat = container.querySelector<HTMLElement>(".chat-wrap");
    expect(chat, "chat panel mounted").not.toBeNull();
    await vi.waitFor(() => {
      const c = chat!.getBoundingClientRect();
      expect(c.height).toBeGreaterThan(0);
      expect(c.bottom).toBeLessThanOrEqual(banner.getBoundingClientRect().top + 0.5);
    });
    expect(container.querySelector('.ssb[data-joined="true"]'), "status bar joins").not.toBeNull();

    await page.getByRole("tab", { name: m.viewport_files_tab(), exact: true }).click();
    await vi.waitFor(() => expect(container.querySelector(".review-banner")).toBeNull());
    await vi.waitFor(() => expect(stripHeight(container)).toBe(0));
  });

  it("shows the running-CI strip on the chat tab", async () => {
    const id = "chat-strip-ci";
    const { container } = await render(Viewport, {
      session: session({ id, status: "running" }),
      git: {
        kind: "github",
        state: "open",
        number: 12,
        url: "https://example.test/pr/12",
        checks: "pending",
        deployConfigured: false,
        runningChecks: ["verify / test"],
      },
      previewPort: null,
      openPreviewTick: 0,
    });
    await page.getByRole("tab", { name: m.viewport_chat_tab() }).click();

    await vi.waitFor(() =>
      expect(container.querySelector(".ci-banner"), "CI strip on the chat tab").not.toBeNull(),
    );
    await vi.waitFor(() => expect(stripHeight(container)).toBeGreaterThan(0));
  });
});

// ── Mobile page-swipe is scoped to the terminal/panel body (allow-list) ───────
// Regression: the horizontal "switch task side-by-side" swipe used to arm for ANY
// touch outside a small deny-set, so a drag starting on the top chrome (header/tabs,
// the PR/automations/autopilot git strip, the build-queue panel) hijacked the
// gesture and the buttons there were unreachable. The fix arms the swipe ONLY when
// the touch starts inside `.vp-body` (tagged data-swipe-page); all chrome is excluded
// by omission. The handler reads e.touches[0].clientX/clientY on start/move and
// nothing off touchend, so we dispatch bubbling Events with a `touches` shim.
describe("Viewport usage refetch on session switch", () => {
  it("refetches usage for the new session when the session prop switches", async () => {
    // +page.svelte updates the SAME Viewport instance's session prop on unit switch
    // (no {#key}), so the usage effect must re-key on session.id — otherwise the
    // status bar keeps polling (and showing) the PREVIOUS session's tokens.
    const seen: string[] = [];
    const origFetch = window.fetch;
    window.fetch = async (...args: Parameters<typeof fetch>) => {
      const url = String(args[0]);
      if (url.includes("/usage")) seen.push(url);
      return origFetch(...args);
    };
    try {
      const { rerender } = await render(Viewport, {
        session: session({ id: "switch-a" }),
        previewPort: null,
        openPreviewTick: 0,
      });
      await vi.waitFor(() =>
        expect(seen.some((u) => u.includes("/sessions/switch-a/usage"))).toBe(true),
      );
      await rerender({ session: session({ id: "switch-b" }) });
      await vi.waitFor(() =>
        expect(seen.some((u) => u.includes("/sessions/switch-b/usage"))).toBe(true),
      );
    } finally {
      window.fetch = origFetch;
    }
  });
});

describe("Viewport mobile page-swipe scoping", () => {
  // The structural-invariant test below assumes the header is expanded so
  // `.vp-git-strip` / `.bqp` render; clear the persisted collapse flag so a prior
  // test can't leave it set ("1"), and open the phone's session details, where the
  // strip lives.
  beforeEach(() => {
    localStorage.removeItem("shepherd-vp-header-collapsed");
    localStorage.setItem("shepherd-vp-phone-details-open", "1");
  });
  afterEach(() => localStorage.removeItem("shepherd-vp-phone-details-open"));

  // The swipe listeners live on the `.viewport` root and read e.target via closest();
  // the module-scope `fakeTouch` carries our chosen target up to that root listener.

  // A leftward drag with a large dx clears the axis slop and the commit threshold
  // (Math.min(90, width*0.33)), committing to "next" → onnavigate(nextSession()).
  function leftwardDrag(el: Element) {
    el.dispatchEvent(fakeTouch("touchstart", 300, 100));
    el.dispatchEvent(fakeTouch("touchmove", 0, 100));
    el.dispatchEvent(fakeTouch("touchend", 0, 100));
  }

  const oneStepQueue = (sessionId: string): BuildQueue => ({
    sessionId,
    approved: false,
    steps: [{ id: "s1", title: "step one", status: "pending", position: 0 }],
  });

  function renderMobile(onnavigate: (id: string) => void) {
    return render(Viewport, {
      session: session({ id: "v1" }),
      mobile: true,
      nextSession: () => "v2",
      onnavigate,
      buildQueue: oneStepQueue("v1"),
      previewPort: null,
      openPreviewTick: 0,
    });
  }

  it("pages to the next agent on a leftward drag inside the terminal body", async () => {
    const onnavigate = vi.fn();
    const { container } = await renderMobile(onnavigate);

    const body = container.querySelector(".vp-body");
    expect(body, ".vp-body should render").not.toBeNull();
    // drag on the terminal mount (a child of .vp-body), as a real touch would land
    const mount = body!.querySelector(".term-mount") ?? body!;
    leftwardDrag(mount);

    expect(onnavigate).toHaveBeenCalledTimes(1);
    expect(onnavigate).toHaveBeenCalledWith("v2");
  });

  it("leaves a leftward drag alone when there is no session to page to", async () => {
    const onnavigate = vi.fn();
    const { container } = await render(Viewport, {
      session: session({ id: "v1" }),
      mobile: true,
      nextSession: () => null,
      onnavigate,
      onback: vi.fn(),
      previewPort: null,
      openPreviewTick: 0,
    });
    const body = container.querySelector(".vp-body")!;
    const mount = body.querySelector(".term-mount") ?? body;
    mount.dispatchEvent(fakeTouch("touchstart", 300, 100));
    mount.dispatchEvent(fakeTouch("touchmove", 0, 100));
    await tick();
    expect(container.querySelector(".swipe-reveal"), "no reveal mid-drag").toBeNull();
    mount.dispatchEvent(fakeTouch("touchend", 0, 100));
    await tick();

    expect(onnavigate).not.toHaveBeenCalled();
  });

  it("returns to the list on a rightward drag, even mid switch order (iOS parity)", async () => {
    const onnavigate = vi.fn();
    const onback = vi.fn();
    const { container } = await render(Viewport, {
      session: session({ id: "v2" }),
      mobile: true,
      nextSession: () => "v3",
      onnavigate,
      onback,
      previewPort: null,
      openPreviewTick: 0,
    });
    const body = container.querySelector(".vp-body")!;
    const mount = body.querySelector(".term-mount") ?? body;
    mount.dispatchEvent(fakeTouch("touchstart", 0, 100));
    mount.dispatchEvent(fakeTouch("touchmove", 300, 100));
    await tick();
    // mid-drag: the reveal behind the pane names the list and is armed past the threshold
    const reveal = container.querySelector(".swipe-reveal");
    expect(reveal, "reveal should render mid-drag").not.toBeNull();
    expect(reveal!.classList.contains("back")).toBe(true);
    expect(reveal!.classList.contains("armed")).toBe(true);
    mount.dispatchEvent(fakeTouch("touchend", 300, 100));
    await tick();

    expect(onback).toHaveBeenCalledTimes(1);
    expect(onnavigate).not.toHaveBeenCalled();
    expect(container.querySelector(".swipe-reveal"), "reveal gone after release").toBeNull();
  });

  it("does NOT page when the same drag starts on the header chrome (.vp-head)", async () => {
    const onnavigate = vi.fn();
    const { container } = await renderMobile(onnavigate);

    const head = container.querySelector(".vp-head");
    expect(head, ".vp-head should render").not.toBeNull();
    leftwardDrag(head!);

    expect(onnavigate).not.toHaveBeenCalled();
  });

  it("tags only .vp-body with data-swipe-page; all top chrome is outside the allow-list", async () => {
    const onnavigate = vi.fn();
    const { container } = await renderMobile(onnavigate);

    const body = container.querySelector(".vp-body");
    expect(body, ".vp-body should render").not.toBeNull();
    // .vp-body itself carries the allow-list marker, and its terminal mount resolves to it
    expect(body!.matches("[data-swipe-page]")).toBe(true);
    expect(body!.querySelector(".term-mount")?.closest("[data-swipe-page]")).toBe(body);

    // each chrome container renders and is OUTSIDE the page-swipe allow-list
    for (const sel of [".vp-head", ".vp-git-strip", ".bqp"]) {
      const el = container.querySelector(sel);
      expect(el, `${sel} should render`).not.toBeNull();
      expect(
        el!.closest("[data-swipe-page]"),
        `${sel} must not be inside data-swipe-page`,
      ).toBeNull();
    }
  });

  it("a sideways drag on the Auto tab's chip strip scrolls it instead of paging", async () => {
    const onnavigate = vi.fn();
    const { container } = await renderMobile(onnavigate);
    container.querySelector<HTMLElement>(".tab-btn.auto-tab")!.click();
    await expect.poll(() => container.querySelector('.automation [role="tab"]')).not.toBeNull();
    const chip = container.querySelector('.automation [role="tab"]')!;
    expect(chip.closest("[data-swipe-page]")).not.toBeNull();

    leftwardDrag(chip);
    expect(onnavigate).not.toHaveBeenCalled();
    // control: the same drag on the settings below still pages
    leftwardDrag(container.querySelector(".automation .pane")!);
    expect(onnavigate).toHaveBeenCalledWith("v2");
  });

  it("does NOT page when a drag starts on a [data-swipe-ignore] surface inside the body", async () => {
    const onnavigate = vi.fn();
    const { container } = await renderMobile(onnavigate);

    const body = container.querySelector(".vp-body");
    expect(body, ".vp-body should render").not.toBeNull();
    // stand in for DiffFileBlock's horizontally-scrollable `.hunks`: an in-body
    // surface that opts out so a sideways drag scrolls it instead of paging agents
    const optOut = document.createElement("div");
    optOut.setAttribute("data-swipe-ignore", "");
    body!.appendChild(optOut);
    // it IS inside the allow-list, so only the within-body deny check can suppress
    // paging — this isolates that branch (distinct from the out-of-body chrome case)
    expect(optOut.closest("[data-swipe-page]")).toBe(body);

    leftwardDrag(optOut);

    expect(onnavigate).not.toHaveBeenCalled();
  });
});

// ── Armed decommission icon-only: solid red fill, no "?" adornment (#776 fix) ──
// Regression guard: the three icon-only decom buttons must NOT render a
// .decom-confirm child when armed, and the armed button must have a solid red
// background (not the faint tint of .decom.armed, which is overridden by
// .decom.icon-btn.armed for the icon-only forms).
describe("Viewport armed decommission icon-only rendering", () => {
  it("armed compact decom button has no .decom-confirm child and has solid red background", async () => {
    // mobile=true + readyToMerge=false → the header's icon-only decom button renders.
    // Viewport.svelte CSS is scoped; app.css (imported at test top) provides tokens.
    const { container } = await render(Viewport, {
      session: session({ id: "dc-compact", readyToMerge: false }),
      mobile: true,
      previewPort: null,
      openPreviewTick: 0,
    });

    // Find the compact decom button
    const decomBtn = container.querySelector<HTMLButtonElement>("button.decom.icon-btn.compact");
    expect(decomBtn, "compact decom button should render").not.toBeNull();

    // Pre-arm: no .decom-confirm child
    expect(decomBtn!.querySelector(".decom-confirm"), "no .decom-confirm before arming").toBeNull();

    // Arm it: direct DOM click (same pattern as stop-preview test above)
    decomBtn!.click();

    // Wait for Svelte reactivity to settle and the .armed class to appear
    await vi.waitFor(() =>
      expect(decomBtn!.classList.contains("armed"), "button gains .armed class after click").toBe(
        true,
      ),
    );

    // After arming: still no .decom-confirm child (the "?" adornment must not exist)
    expect(decomBtn!.querySelector(".decom-confirm"), "no .decom-confirm after arming").toBeNull();

    // Armed state CSS: background resolves to --color-red (solid fill).
    // Resolve the token value by probing a temp element with color: var(--color-red).
    const probe = document.createElement("div");
    probe.style.color = "var(--color-red)";
    document.body.appendChild(probe);
    const expectedRgb = getComputedStyle(probe).color;
    document.body.removeChild(probe);

    // Assert the token actually resolved — fail loudly if the test environment is
    // misconfigured (rather than silently skipping the solid-fill assertion).
    expect(
      expectedRgb && expectedRgb !== "rgba(0, 0, 0, 0)" && expectedRgb !== "",
      "--color-red must resolve to a real color in the test environment",
    ).toBe(true);
    // Wait for the 0.12s CSS transition to complete before sampling the computed style.
    await vi.waitFor(
      () => {
        const bg = getComputedStyle(decomBtn!).backgroundColor;
        expect(bg, "armed icon-btn decom background is solid --color-red").toBe(expectedRgb);
      },
      { timeout: 500 },
    );
  });

  it("armed quiet desktop decom button has no .decom-confirm child", async () => {
    // compact=false + readyToMerge=false → the desktop quiet icon-only decom button
    const { container } = await render(Viewport, {
      session: session({ id: "dc-quiet", readyToMerge: false }),
      previewPort: null,
      openPreviewTick: 0,
    });

    const decomBtn = container.querySelector<HTMLButtonElement>("button.decom.quiet.icon-btn");
    expect(decomBtn, "quiet decom button should render").not.toBeNull();

    // Arm it
    decomBtn!.click();

    // Wait for .armed class
    await vi.waitFor(() =>
      expect(decomBtn!.classList.contains("armed"), "quiet button gains .armed after click").toBe(
        true,
      ),
    );

    expect(
      decomBtn!.querySelector(".decom-confirm"),
      "no .decom-confirm after arming quiet form",
    ).toBeNull();
  });
});

// ── Decommission with leftover detection dead on this host (#1923) ────────────
// `getLeftovers` returning [] is ambiguous: "nothing is running" or "can't tell". On a host
// that can't tell, the close-confirm used to report the session clean and silently orphan its
// dev server. The empty-list branch returns BEFORE any dialog mounts, so the caution can only
// be a toast — and the close must still go through, per the deliberate "a probe failure must
// never block decommission" guard.
describe("Viewport decommission — leftover probes unavailable", () => {
  it("fires an assertive keyed toast and still archives", async () => {
    getLeftoversFn.mockResolvedValueOnce({ leftovers: [], probesUnavailable: true });
    const infoSpy = vi.spyOn(toasts, "info");
    const onarchive = vi.fn();
    const { container } = await render(Viewport, {
      session: session({ id: "dc-probes", readyToMerge: false }),
      mobile: true,
      previewPort: null,
      openPreviewTick: 0,
      onarchive,
    });

    // Two-step arm, direct DOM clicks (same reason as the stop-preview test above).
    const decomBtn = container.querySelector<HTMLButtonElement>("button.decom.icon-btn.compact");
    expect(decomBtn, "compact decom button should render").not.toBeNull();
    decomBtn!.click();
    await vi.waitFor(() => expect(decomBtn!.classList.contains("armed")).toBe(true));
    decomBtn!.click();

    await vi.waitFor(() =>
      expect(
        infoSpy.mock.calls.some(([text, opts]) => {
          const o = opts as { alert?: boolean; key?: string } | undefined;
          return (
            String(text) === m.toast_decom_probes_unavailable() &&
            o?.alert === true &&
            o?.key === "decom-no-detection-dc-probes"
          );
        }),
        "assertive, per-session-deduped caution fired",
      ).toBe(true),
    );
    // The guard worth pinning: the decommission itself is NOT blocked.
    await vi.waitFor(() => expect(onarchive).toHaveBeenCalledWith("dc-probes"));

    infoSpy.mockRestore();
  });
});

// ── No Activity tab: the recap banner shows on every tab ─────────────────────
// The Activity tab (live feed + inline recap) is gone — Chat replaces it. A
// settled session's recap stays the collapsible bottom banner.
describe("Viewport without an Activity tab", () => {
  const readyRecap = (sessionId: string): Recap => ({
    sessionId,
    state: "ready",
    headSha: "abc123",
    verdict: "ready",
    headline: "Inline recap body",
    body: "recap body text",
    openItems: [],
    changedFiles: [],
    spawnSessionId: "sp1",
    cwd: "/repo/a",
    model: null,
    spawnedAt: 0,
    generatedAt: 1000,
    updatedAt: 1000,
    blocks: [],
  });

  beforeEach(() => {
    recaps.map = {};
  });

  it("renders no Activity tab and keeps the recap banner", async () => {
    const id = "no-activity";
    recaps.map = { [id]: readyRecap(id) };

    const { container } = await render(Viewport, {
      session: session({ id, status: "idle" }),
      previewPort: null,
      openPreviewTick: 0,
    });

    await expect
      .element(page.getByRole("tab", { name: m.viewport_files_tab(), exact: true }))
      .toBeInTheDocument();
    expect(page.getByRole("tab", { name: "Activity", exact: true }).query()).toBeNull();
    await vi.waitFor(() => expect(container.querySelector("button.recap-header")).not.toBeNull());
  });
});

// ── Diff lives inside Files ───────────────────────────────────────────────────
// The top-level Diff tab folded into the Files tab as a subtab. Files therefore shows for every
// session; without scratchpad/worktree files (computeHasFiles false) it opens straight on the Diff.
describe("Viewport Files tab carries the Diff", () => {
  it("has no Diff tab, and a session without files still reaches the Diff via Files", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "files-no-scratch", claudeSessionId: "" }),
      previewPort: null,
      openPreviewTick: 0,
    });

    expect(page.getByRole("tab", { name: m.viewport_diff_tab(), exact: true }).query()).toBeNull();
    const filesTab = page.getByRole("tab", { name: m.viewport_files_tab(), exact: true });
    await filesTab.click();
    await expect.element(filesTab).toHaveClass(/active/);
    await vi.waitFor(() =>
      expect(container.querySelector(".files-tab .diff-wrap .diff")).not.toBeNull(),
    );
    expect(container.querySelector(".files-tab .seg-row")).toBeNull();
  });
});

describe("Viewport Automation tab + empty strip", () => {
  afterEach(() => {
    localStorage.removeItem("shepherd-vp-phone-details-open");
    gitStateFn.mockReset();
  });

  it("the Auto tab carries the n/10 count and opens the panel with the session AP toggle", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "auto-tab", autopilotEnabled: true }),
      previewPort: null,
      openPreviewTick: 0,
    });
    const autoTab = container.querySelector<HTMLElement>(".tab-btn.auto-tab")!;
    expect(autoTab, "Automation tab").not.toBeNull();
    expect(autoTab.textContent).toContain(m.viewport_automation_tab());
    expect(autoTab.querySelector(".auto-count")?.textContent).toMatch(/^\d+\/10$/);
    expect(autoTab.getAttribute("aria-label")).toMatch(/10/);
    // right after Files
    const tabs = [...container.querySelectorAll<HTMLElement>(".tab-scroll .tab-btn")];
    const filesIdx = tabs.findIndex((t) => t.textContent?.trim() === m.viewport_files_tab());
    expect(tabs.indexOf(autoTab)).toBe(filesIdx + 1);

    autoTab.click();
    await expect.element(autoTab).toHaveClass(/active/);
    const toggle = page.getByRole("button", { name: m.session_autopilot_toggle_aria() });
    await expect.element(toggle).toHaveAttribute("aria-pressed", "true");
    await expect.element(toggle).toHaveTextContent(m.session_autopilot_on_label());
    // the repo settings body renders inline, tab variant (no window kicker)
    expect(container.querySelector(".automation .root")).not.toBeNull();
    expect(container.querySelector(".automation .kicker")).toBeNull();
  });

  it("phone: the strip hides while the rail is empty, and the ✕ lives in the header", async () => {
    gitStateFn.mockResolvedValue(null);
    localStorage.setItem("shepherd-vp-phone-details-open", "1");
    await page.viewport(390, 844);
    onTestFinished(() => page.viewport(1280, 900));
    const { container } = await render(Viewport, {
      session: session({ id: "empty-strip" }),
      mobile: true,
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector(".vp-git-strip")).not.toBeNull());
    expect(stripShown(container)).toBe(false);
    expect(container.querySelector(".vp-git-strip .ap-toggle")).toBeNull();
    const decom = container.querySelector<HTMLElement>(".vp-head button.decom.icon-btn.compact");
    expect(decom, "compact ✕ in the header").not.toBeNull();
    expect(container.querySelector(".vp-git-strip .decom")).toBeNull();
  });

  it("phone: the strip shows once the rail has content (closed)", async () => {
    gitStateFn.mockResolvedValue(closedGit);
    localStorage.setItem("shepherd-vp-phone-details-open", "1");
    await page.viewport(390, 844);
    onTestFinished(() => page.viewport(1280, 900));
    const { container } = await render(Viewport, {
      session: session({ id: "full-strip" }),
      mobile: true,
      previewPort: null,
      openPreviewTick: 0,
    });
    await expect.poll(() => stripShown(container)).toBe(true);
  });

  it("desktop: no git-toggle while the rail is empty", async () => {
    gitStateFn.mockResolvedValue(null);
    const { container } = await render(Viewport, {
      session: session({ id: "empty-toggle" }),
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector(".vp-git-strip")).not.toBeNull());
    await new Promise((r) => setTimeout(r, 50));
    expect(container.querySelector(".git-toggle")).toBeNull();
    expect(stripShown(container)).toBe(false);
  });
});

// ── Phone back control glyph (two-left-chevron regression) ────────────────────
// On phone the .back control collapses from the desktop "‹ Herd" text to a bare
// glyph. It must NOT be the left chevron "‹" — that made it visually identical to
// the adjacent needs-you pager's prev button (also "‹"), yielding two ambiguous
// left chevrons. It renders as the list glyph "☰" (back to the herd list), which
// the pager never uses. The .back button only mounts when `onback` is supplied.
// ── Terminal dim while a review runs off-screen (in-flight tier only) ─────────
// The ReviewInFlightBanner binds out an `inflight` signal that is true ONLY on its in-flight
// tier (a review runs in a separate worktree/PTY; this session's PTY is idle). Viewport uses it
// to dim .term-mount (visual-only "hands off"). It must NOT dim during addressing (agent works
// in THIS PTY) or conclusion (review done). A critic review that cannot paste here (auto-address
// off) still runs off-screen, so it dims too. Verified for both Plan-Gate and Critic.
describe("Viewport terminal dim on in-flight review", () => {
  function clearReviewState() {
    reviews.map = {};
    reviews.reviewing = {};
    reviews.activity = {};
    planGates.map = {};
    planGates.reviewing = {};
    planGates.activity = {};
    repoConfig.autoAddress = {};
  }
  beforeEach(clearReviewState);
  afterEach(clearReviewState);

  const termDimmed = (container: HTMLElement) =>
    container.querySelector(".term-mount")?.classList.contains("reviewing");

  it("plan-gate in-flight: dims the terminal", async () => {
    const id = "dim-plan";
    planGates.applyReviewing(id, true);
    const { container } = await render(Viewport, {
      session: session({ id, status: "running", planPhase: "planning" }),
      previewPort: null,
      openPreviewTick: 0,
    });
    await expect.element(page.getByText(m.reviewbanner_calm())).toBeInTheDocument();
    await expect.poll(() => termDimmed(container)).toBe(true);
  });

  it("critic in-flight (auto-address on): dims the terminal", async () => {
    const id = "dim-critic";
    repoConfig.autoAddress = { "/repo/a": true };
    reviews.setReviewing(id, true);
    const { container } = await render(Viewport, {
      session: session({ id, status: "running", planPhase: "executing" }),
      previewPort: null,
      openPreviewTick: 0,
    });
    await expect.element(page.getByText(m.reviewbanner_calm())).toBeInTheDocument();
    await expect.poll(() => termDimmed(container)).toBe(true);
  });

  it("addressing phase: does NOT dim (agent works in this PTY)", async () => {
    const id = "dim-addressing";
    planGates.map = { [id]: planGate({ sessionId: id, round: 1, cap: 5 }) };
    const { container } = await render(Viewport, {
      session: session({ id, status: "running", planPhase: "planning" }),
      activity: activity("edited .shepherd-plan.md"),
      previewPort: null,
      openPreviewTick: 0,
    });
    await expect
      .element(page.getByText("REWORK · 1/5 · edited .shepherd-plan.md"))
      .toBeInTheDocument();
    expect(termDimmed(container)).toBe(false);
  });

  it("critic in-flight with auto-address OFF: watch banner shows and dims the terminal", async () => {
    const id = "dim-critic-off";
    repoConfig.autoAddress = { "/repo/a": false };
    reviews.setReviewing(id, true);
    const { container } = await render(Viewport, {
      session: session({ id, status: "idle", planPhase: "executing" }),
      previewPort: null,
      openPreviewTick: 0,
    });
    await expect.element(page.getByText(m.reviewbanner_watch())).toBeInTheDocument();
    await expect.poll(() => termDimmed(container)).toBe(true);
  });

  it("conclusion phase: does NOT dim once the verdict lands", async () => {
    const id = "dim-conclusion";
    planGates.applyReviewing(id, true);
    const { container } = await render(Viewport, {
      session: session({ id, status: "running", planPhase: "planning" }),
      previewPort: null,
      openPreviewTick: 0,
    });
    await expect.poll(() => termDimmed(container)).toBe(true); // in-flight → dimmed
    // land an approved verdict and end the review → the brief conclusion tier
    planGates.map = {
      [id]: planGate({
        sessionId: id,
        decision: "approved",
        approved: true,
        round: 0,
        findings: [],
      }),
    };
    planGates.applyReviewing(id, false);
    await expect
      .poll(() => container.querySelector(".review-banner")?.getAttribute("data-phase"))
      .toBe("conclusion");
    expect(termDimmed(container)).toBe(false);
  });
});

describe("Viewport phone back glyph", () => {
  it("phone back control renders the list glyph ☰, not the left chevron ‹", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "back-glyph" }),
      mobile: true,
      onback: vi.fn(),
      previewPort: null,
      openPreviewTick: 0,
    });

    const back = container.querySelector(".back");
    expect(back, ".back control should render on phone when onback is supplied").not.toBeNull();
    const glyph = back!.textContent?.trim();
    expect(glyph, "phone back glyph is the list glyph").toBe("☰");
    expect(glyph, "phone back glyph must not be the left chevron").not.toBe("‹");
  });
});

// ── phone identity row: the repo name must never paint over the plan-gate chip ──
// Reported as "PLAN EDITED runs into the task title on mobile". The header's trailing
// cluster is fixed-width (the chip, the three 44px action controls, the back glyph), so
// the identity slot is whatever is left — and `.ctx-repo`'s flex-shrink:0 + max-width:38vw
// made it a floor the slot could fall below, at which point the repo name rendered OUTSIDE
// its box, across the chip, while `.ctx-name` was squeezed to 0px. Geometry is the only
// honest assertion here: the overlap is invisible to any DOM/text query. Widths are
// asserted as RELATIONSHIPS (no overlap, a readable floor), never as measured constants,
// which would drift with the browser-test font stack.
describe("Viewport phone identity row vs the plan-gate chip", () => {
  const REPO = "/home/p/Work/omarchy-plugin-uptime-monitor";
  // A long name so `.ctx-name` always wants more room than the slot has — the state in
  // which a starved slot shows up.
  const NAME = "plan edited badge runs into the task title";
  const NAME_FLOOR_PX = 48;

  function clearGates() {
    planGates.map = {};
    planGates.reviewing = {};
    planGates.activity = {};
  }
  beforeEach(clearGates);
  afterEach(async () => {
    clearGates();
    projectIcons.apply({});
    await page.viewport(1280, 900);
  });

  // planPhase "executing" + an approved gate whose live plan hash has moved on = the
  // "edited" chip (the widest plan-gate chip, so the tightest identity slot).
  function editedGate(sessionId: string): PlanGate {
    return planGate({
      sessionId,
      decision: "approved",
      summary: "approved",
      findings: [],
      approved: true,
      planHash: "APPROVED",
      livePlanHash: "EDITED-SINCE",
    });
  }

  async function mountPhone(id: string, width: number) {
    await page.viewport(width, 844);
    planGates.map = { [id]: editedGate(id) };
    const { container } = await render(Viewport, {
      session: session({ id, name: NAME, repoPath: REPO, planPhase: "executing" }),
      mobile: true,
      onback: vi.fn(),
      previewPort: null,
      openPreviewTick: 0,
    });
    const chip = container.querySelector<HTMLElement>(".pg-badge.pg-edited");
    expect(chip, "the edited plan-gate chip should render on phone").not.toBeNull();
    return { container, chip: chip! };
  }

  for (const width of [390, 445]) {
    it(`keeps the identity row clear of the chip at ${width}px`, async () => {
      const { container, chip } = await mountPhone(`ident-${width}`, width);
      const chipLeft = chip.getBoundingClientRect().left;

      // Collapsed (default): the repo name is behind the glyph toggle entirely, so the
      // session name owns the slot.
      expect(container.querySelector(".ctx-repo"), "repo name is collapsed by default").toBeNull();
      const name = container.querySelector<HTMLElement>(".ctx-name")!;
      expect(name.getBoundingClientRect().right).toBeLessThanOrEqual(chipLeft);
      expect(
        name.getBoundingClientRect().width,
        "session name must stay readable, not be starved to nothing",
      ).toBeGreaterThanOrEqual(NAME_FLOOR_PX);

      // Revealed: the repo name comes back and must ellipsize INSIDE the slot.
      const toggle = container.querySelector<HTMLElement>(".ctx-glyph.actionable")!;
      toggle.click();
      await tick();
      const repo = container.querySelector<HTMLElement>(".ctx-repo");
      expect(repo, "tapping the glyph reveals the repo name").not.toBeNull();
      expect(
        Math.max(repo!.getBoundingClientRect().right, name.getBoundingClientRect().right),
      ).toBeLessThanOrEqual(chipLeft);
    });
  }

  // The toggle is the ONLY way back to the repo name now, so it has to be a real control
  // for both glyph forms — the generic ▣ used to be `aria-hidden` decoration.
  // "" is the third case on purpose: the server deletes a cleared icon, but loadIcons()
  // keeps ANY string it finds in the settings blob, so a legacy/corrupt entry can still
  // hand the client an empty string — which must fall back to ▣, not render a blank,
  // invisible toggle.
  for (const [label, icon] of [
    ["generic ▣", null],
    ["cleared emoji", ""],
    ["project emoji", "🐑"],
  ] as [string, string | null][]) {
    it(`exposes the repo toggle as a button (${label})`, async () => {
      if (icon !== null) projectIcons.apply({ [REPO]: icon });
      const { container } = await mountPhone(`toggle-${label.replace(/\W+/g, "-")}`, 390);
      const toggle = container.querySelector<HTMLElement>(".ctx-glyph.actionable")!;
      expect(toggle, "repo glyph is an actionable toggle").not.toBeNull();
      expect(toggle.textContent?.trim()).toBe(icon || "▣");
      expect(toggle.getAttribute("role")).toBe("button");
      expect(toggle.getAttribute("aria-hidden")).toBeNull();
      expect(toggle.getAttribute("aria-label")).toBe(
        m.viewport_ctx_repo_toggle_aria({ repo: "omarchy-plugin-uptime-monitor" }),
      );
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      toggle.click();
      await tick();
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
    });
  }
});

// ── epic-draft review dialog: COMPOSITION, not the component in isolation ────
// EpicDraftModal is a position:fixed overlay. `.viewport` takes a transform while a swipe is in
// flight (style:transform, keyed on the truthiness of swipeX), and a transformed ancestor becomes
// the containing block for position:fixed — so a dialog nested INSIDE .viewport would be dragged
// along with the pane instead of staying pinned. Mounting the modal standalone can never catch
// that: it always looks fine. Neither can a computed-transform check at rest (there is no
// transform), nor `leftwardDrag` (its touchend zeroes swipeX AND commits a session switch, which
// closes the dialog). So: assert structural non-containment, then HOLD a drag open and measure.
describe("Viewport epic-draft review dialog", () => {
  beforeEach(() => localStorage.removeItem("shepherd-vp-header-collapsed"));

  function draft(sessionId: string): EpicDraft {
    return {
      sessionId,
      parent: {
        title: "Epic under review",
        body: "Long enough to need the dialog's own scroller.",
        acceptanceCriteria: ["Reviewable."],
        nonGoals: [],
      },
      children: [
        {
          key: "c1",
          title: "First slice",
          body: "A vertical slice.",
          acceptanceCriteria: ["Verifiable."],
          blockedBy: [],
        },
      ],
      status: "draft",
      revision: 1,
      materializedChildren: {},
      parentNumber: null,
      parentUrl: null,
    };
  }

  async function openDialog(sessionId: string, mobile = false) {
    epicDrafts.upsert(draft(sessionId));
    const r = await render(Viewport, {
      session: session({ id: sessionId, epicAuthoring: true }),
      mobile,
      // onnavigate + nextSession are what make paging possible — without them the swipe listeners
      // never bind and the transform never appears, which would quietly hollow out the mid-drag
      // test below.
      nextSession: () => "other",
      onnavigate: vi.fn(),
      previewPort: null,
      openPreviewTick: 0,
    });
    const cta = r.container.querySelector<HTMLButtonElement>(".edp-cta");
    expect(cta, "the draft bar should offer a way into the review dialog").not.toBeNull();
    cta!.click();
    await tick();
    return r;
  }

  it("renders the dialog OUTSIDE .viewport, so no transformed ancestor can capture it", async () => {
    const { container } = await openDialog("epic-compose-1");

    const viewport = container.querySelector<HTMLElement>(".viewport");
    const overlay = document.querySelector<HTMLElement>(".overlay");
    expect(viewport).not.toBeNull();
    expect(overlay, "the review dialog should be open").not.toBeNull();

    // THE assertion. A transform check here would pass even when nested (none at rest).
    expect(viewport!.contains(overlay!), "dialog must not be a .viewport descendant").toBe(false);
  });

  it("holds its viewport position while .viewport carries a live swipe transform", async () => {
    const { container } = await openDialog("epic-compose-2", true);

    const viewport = container.querySelector<HTMLElement>(".viewport")!;
    const overlay = document.querySelector<HTMLElement>(".overlay")!;
    const before = overlay.getBoundingClientRect();

    // Hand-dispatched touches on .vp-body deliberately BYPASS hit-testing: in the real app the open
    // overlay covers .vp-body, so the [data-swipe-page] allow-list would never arm a swipe under an
    // open dialog and a user cannot reach this state. That is exactly why the events are synthetic —
    // do NOT "simplify" this into leftwardDrag(), and do not drop the missing touchend: the drag has
    // to stay UNCOMMITTED or swipeX resets to 0 (transform gone) and onnavigate fires (dialog gone).
    const body = container.querySelector(".vp-body")!;
    const mount = body.querySelector(".term-mount") ?? body;
    mount.dispatchEvent(fakeTouch("touchstart", 300, 100));
    mount.dispatchEvent(fakeTouch("touchmove", 60, 100));
    await tick();

    expect(
      getComputedStyle(viewport).transform,
      "the pane must actually be transformed, or this proves nothing",
    ).not.toBe("none");

    const after = overlay.getBoundingClientRect();
    expect(after.left).toBe(before.left);
    expect(after.top).toBe(before.top);
  });

  it("closes when the Viewport is reused for another session", async () => {
    const { rerender, container } = await openDialog("epic-compose-3");
    expect(document.querySelector(".overlay")).not.toBeNull();

    // j/k + swipe reuse this component: a surviving dialog would point at the PREVIOUS draft.
    await rerender({ session: session({ id: "epic-compose-other", epicAuthoring: true }) });
    await tick();

    expect(
      container.querySelector(".overlay"),
      "dialog must not survive a session switch",
    ).toBeNull();
  });
});

// ── task-info popover reveal (tap-and-hold on touch; hover/keyboard-focus on
// desktop) ──────────────────────────────────────────────────────────────────
// Runs against real Chromium (vite.config: provider playwright()), so every
// locator action moves a genuine pointer. The reveal is driven from component
// state (.desig-wrap.meta-open .desig-pop), not CSS :hover/:focus-within.
describe("Viewport task info reveal", () => {
  // Park the shared real Playwright cursor in a neutral corner before each test so a
  // stray pointerenter can't set hoverOpen when a component renders/updates under
  // where the cursor happens to sit (prior describes move it via .hover()/.click()).
  // hoverOpen is otherwise driven only by explicit synthetic pointer events here.
  beforeEach(async () => {
    localStorage.removeItem("shepherd-vp-header-collapsed");
    const park = document.createElement("div");
    park.style.cssText = "position:fixed;bottom:0;right:0;width:2px;height:2px;z-index:99999";
    document.body.appendChild(park);
    await userEvent.hover(park);
    park.remove();
  });

  const POINTER_FOCUS_MS = 600;
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
  // small settle so a state→class→CSS reactive update has flushed before a
  // *negative* assertion (a positive one uses expect.poll to wait).
  const settle = () => delay(60);

  // .desig-pop is always in the DOM (display:none when hidden), so read its
  // computed display rather than relying on role resolution of a hidden node.
  const popDisplay = (c: Element) => {
    const pop = c.querySelector<HTMLElement>(".desig-pop");
    return pop ? getComputedStyle(pop).display : "absent";
  };
  const isOpen = (c: Element) => popDisplay(c) === "flex";

  // longPress uses a REAL 500ms setTimeout; fakeTouch dispatches touch* only (no
  // click), so this opens the popover without ever running onTitleTap.
  async function hold(el: Element) {
    el.dispatchEvent(fakeTouch("touchstart", 0, 0));
    await delay(600);
  }

  async function renderMeta(props: Record<string, unknown> = {}) {
    const r = render(Viewport, {
      session: session({ id: "meta", name: "meta title" }),
      previewPort: null,
      openPreviewTick: 0,
      // suppress the terminal's mount auto-focus: otherwise xterm's helper textarea
      // steals focus from .desig shortly after focus(), firing a real focusout
      // (relatedTarget outside the wrap) that would race the focus assertions.
      consumeAutoFocusTerm: () => false,
      ...props,
    });
    // flush the mount $effect that binds the window-capture pointerdown/keydown
    // listeners, so a synchronously-dispatched pointerdown stamps lastPointerDownAt.
    await tick();
    return r;
  }
  const folded = (c: Element) =>
    c.querySelector(".vp-fold")?.getAttribute("aria-expanded") !== "true";
  // a phone's fold button opens the session details, closed by default: compare with the start
  const expanded = (c: Element) => c.querySelector(".vp-fold")?.getAttribute("aria-expanded");

  it("hold on the desktop trigger opens the popover and does not fold", async () => {
    const { container } = await renderMeta({ touch: true });
    const desig = container.querySelector<HTMLElement>(".desig")!;
    expect(folded(container)).toBe(false);
    await hold(desig);
    expect(isOpen(container)).toBe(true);
    expect(folded(container)).toBe(false); // hold ran no onTitleTap
  });

  it("mobile: hold on .ctx-trigger opens the popover and does not fold", async () => {
    const { container } = await renderMeta({ mobile: true });
    const trigger = container.querySelector<HTMLElement>(".ctx-trigger")!;
    const before = expanded(container);
    await hold(trigger);
    expect(isOpen(container)).toBe(true);
    expect(expanded(container)).toBe(before);
  });

  it("mobile: a click while held closes it and does not fold (phone desigWrapEl bind)", async () => {
    const { container } = await renderMeta({ mobile: true });
    const trigger = container.querySelector<HTMLElement>(".ctx-trigger")!;
    const before = expanded(container);
    await hold(trigger);
    expect(isOpen(container)).toBe(true);
    // Real closing gesture: pointerdown (capture-phase dismissal listener sees it —
    // insideTitle(e.target) must resolve true, which requires the phone desigWrapEl
    // bind) followed by the click (fakeTouch fires no click; .click() would move a
    // real pointer and contaminate hoverOpen) — the re-tap's onTitleTap swallows.
    trigger.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    trigger.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(isOpen(container)).toBe(false);
    expect(expanded(container)).toBe(before); // swallowed → no fold
  });

  it("a pointerenter with pointerType touch does not open it", async () => {
    const { container } = await renderMeta({ touch: true });
    const wrap = container.querySelector<HTMLElement>(".desig-wrap")!;
    wrap.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "touch" }));
    await settle();
    expect(isOpen(container)).toBe(false);
  });

  it("a pointerenter with pointerType mouse opens it", async () => {
    const { container } = await renderMeta();
    const wrap = container.querySelector<HTMLElement>(".desig-wrap")!;
    wrap.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await expect.poll(() => isOpen(container)).toBe(true);
  });

  it("the hover bridge covers the 4px band below the chip (elementFromPoint)", async () => {
    // The bridge is a .desig-wrap.hovering:not(.editing)::after that extends the
    // wrap's hit area over the 4px gap to .desig-pop, so a mouse crossing it never
    // fires pointerleave. Playwright's position-hover multiplies by an iframe scale
    // and can't reliably land a 4px strip (see the step-2 spike), so pin the bridge
    // deterministically: elementFromPoint in the band must resolve to the wrap
    // (a pseudo-element's hit target is its origin element). Fails against unbridged
    // CSS — without the ::after, the point resolves to the header row/body.
    const { container } = await renderMeta();
    const wrap = container.querySelector<HTMLElement>(".desig-wrap")!;
    wrap.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await expect.poll(() => isOpen(container)).toBe(true); // .hovering set → ::after armed
    const r = wrap.getBoundingClientRect();
    const el = document.elementFromPoint(r.left + 8, r.bottom + 2);
    expect(el, "band point resolves inside the wrap via the ::after bridge").not.toBeNull();
    expect(wrap.contains(el) || el === wrap).toBe(true);
  });

  it("a full touch sequence (pointerdown/up, mousedown, focus) leaves it hidden", async () => {
    const { container } = await renderMeta();
    const desig = container.querySelector<HTMLElement>(".desig")!;
    desig.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    desig.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }));
    desig.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    desig.focus(); // fires focusin on the wrap; recent pointerdown ⇒ pointer-driven
    await settle();
    expect(isOpen(container)).toBe(false);
  });

  it("focus with no preceding pointerdown reveals it (keyboard/AT path)", async () => {
    const { container } = await renderMeta();
    const desig = container.querySelector<HTMLElement>(".desig")!;
    desig.focus(); // lastPointerDownAt is -Infinity → not pointer-driven → focusOpen
    await expect.poll(() => isOpen(container)).toBe(true);
  });

  it("a focus long after a hold+close still reveals it (no stranded flag)", async () => {
    // Pins the rejected sticky-boolean design: after a hold (touchend
    // preventDefault'd → no focus consumes the flag) the boolean stranded forever,
    // suppressing a later AT focus. The timestamp design ages out instead. Uses
    // vi.setSystemTime to advance Date past the recency window; only Date is faked
    // (toFake:["Date"]) so longPress's REAL 500ms setTimeout still fires.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { container } = await renderMeta({ touch: true });
      const desig = container.querySelector<HTMLElement>(".desig")!;
      // a real pointerdown arms both designs (timestamp + the old sticky flag)
      window.dispatchEvent(
        new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }),
      );
      await hold(desig); // real-time wait; Date stays frozen
      expect(isOpen(container)).toBe(true);
      desig.dispatchEvent(new MouseEvent("click", { bubbles: true })); // close → holdOpen false
      await settle();
      expect(isOpen(container)).toBe(false);
      vi.setSystemTime(Date.now() + POINTER_FOCUS_MS + 100); // age the timestamp out
      desig.focus();
      await settle();
      expect(isOpen(container)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a focusout to a relatedTarget inside the wrap keeps it open (AT mid-read)", async () => {
    const { container } = await renderMeta();
    const desig = container.querySelector<HTMLElement>(".desig")!;
    desig.focus(); // opens via focusOpen
    await expect.poll(() => isOpen(container)).toBe(true);
    const inside = container.querySelector<HTMLElement>(".desig-pop")!; // inside the wrap
    desig.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: inside }));
    await settle();
    expect(isOpen(container)).toBe(true);
  });

  it("Escape closes a focus-opened popover", async () => {
    const { container } = await renderMeta();
    const desig = container.querySelector<HTMLElement>(".desig")!;
    desig.focus();
    await expect.poll(() => isOpen(container)).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await expect.poll(() => isOpen(container)).toBe(false);
  });

  it("Escape does not close a hover-opened popover", async () => {
    const { container } = await renderMeta();
    const wrap = container.querySelector<HTMLElement>(".desig-wrap")!;
    wrap.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    await expect.poll(() => isOpen(container)).toBe(true);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await settle();
    expect(isOpen(container)).toBe(true); // hoverOpen is live tracking, not a latch
  });

  it("a click while held closes it and does not fold (desktop .desig)", async () => {
    const { container } = await renderMeta({ touch: true });
    const desig = container.querySelector<HTMLElement>(".desig")!;
    await hold(desig);
    expect(isOpen(container)).toBe(true);
    desig.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(isOpen(container)).toBe(false);
    expect(folded(container)).toBe(false);
  });

  it("a closing re-tap (pointerdown + click + focus) does not reopen via focus", async () => {
    const { container } = await renderMeta({ touch: true });
    const desig = container.querySelector<HTMLElement>(".desig")!;
    await hold(desig);
    expect(isOpen(container)).toBe(true);
    // the closing tap: its pointerdown makes the trailing focus pointer-driven
    desig.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    desig.dispatchEvent(new MouseEvent("click", { bubbles: true })); // swallow → holdOpen false
    desig.focus(); // pointer-driven ⇒ focusOpen stays false
    await settle();
    expect(isOpen(container)).toBe(false);
  });

  it("a click while held on .vp-name closes it and does not fold (sibling)", async () => {
    const { container } = await renderMeta({ touch: true });
    const name = container.querySelector<HTMLElement>(".vp-name")!;
    await hold(name); // longPress on the sibling opens the wrap-anchored popover
    expect(isOpen(container)).toBe(true);
    name.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await settle();
    expect(isOpen(container)).toBe(false);
    expect(folded(container)).toBe(false);
  });

  it("an outside pointerdown closes it", async () => {
    const { container } = await renderMeta();
    const desig = container.querySelector<HTMLElement>(".desig")!;
    desig.focus();
    await expect.poll(() => isOpen(container)).toBe(true);
    document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    await expect.poll(() => isOpen(container)).toBe(false);
  });

  it("a renameRequest prop bump while open closes it", async () => {
    const { container, rerender } = await renderMeta();
    const desig = container.querySelector<HTMLElement>(".desig")!;
    desig.focus();
    await expect.poll(() => isOpen(container)).toBe(true);
    await rerender({
      session: session({ id: "meta", name: "meta title" }),
      renameRequest: { id: "meta", tick: 1 },
      previewPort: null,
      openPreviewTick: 0,
    });
    await expect.poll(() => isOpen(container)).toBe(false);
  });

  it("Enter → rename → commit leaves the popover not visible", async () => {
    const { container } = await renderMeta();
    const desig = container.querySelector<HTMLElement>(".desig")!;
    desig.focus();
    await expect.poll(() => isOpen(container)).toBe(true);
    desig.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    const input = page.getByRole("textbox", { name: m.viewport_rename_aria() });
    await expect.element(input).toBeInTheDocument();
    const inputEl = input.element() as HTMLInputElement;
    inputEl.value = "renamed via enter";
    inputEl.dispatchEvent(new Event("input", { bubbles: true }));
    inputEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    // commit resolves (renameSession mocked) → renaming=false → .desig + metaPop
    // remount; the $effect on renaming reset the flags, so it must not remount open.
    await expect.poll(() => container.querySelector(".desig") !== null).toBe(true);
    await settle();
    expect(isOpen(container)).toBe(false);
  });

  // Kept LAST: the only case that moves the *real* Playwright pointer. It parks the
  // cursor over the chip, which would fire a stray pointerenter (hoverOpen) on the
  // next test's render — so no hidden-asserting case may follow it.
  it("a real click toggles the git rail and does not latch the popover open", async () => {
    railWithContent();
    const { container } = await renderMeta(); // pure mouse desktop → tap toggles git rail
    const wrap = container.querySelector<HTMLElement>(".desig-wrap")!;
    await vi.waitFor(() => expect(container.querySelector(".git-toggle")).not.toBeNull());
    expect(stripShown(container)).toBe(false);
    // real Playwright click: moves the pointer (pointerenter → hoverOpen), focuses
    // .desig with a preceding pointerdown (pointer-driven → focusOpen stays false),
    // and runs onTitleTap → gitOpen.
    await page.getByText("TASK-01").click();
    await expect.poll(() => stripShown(container)).toBe(true);
    // move the pointer off → hoverOpen clears; nothing else latches → hidden.
    wrap.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    await expect.poll(() => isOpen(container)).toBe(false);
  });
});

describe("Viewport full auto-merge strip (TASK-1368)", () => {
  const train = (id: string, code: "behind" | "critic_pending" | "critic_error") => ({
    "/repo/shepherd": {
      repoPath: "/repo/shepherd",
      enabled: true,
      state: null,
      detail: null,
      sessionId: null,
      waiting: [{ sessionId: id, code }],
    },
  });
  function clearReviewState() {
    reviews.map = {};
    reviews.reviewing = {};
    reviews.reviewerEnv = {};
    reviews.activity = {};
  }
  beforeEach(clearReviewState);
  afterEach(clearReviewState);

  it("a Shepherd-owned hold dims terminal + steer chips and reserves the strip", async () => {
    const id = "vr-am-owned";
    render(Viewport, {
      session: session({ id, repoPath: "/repo/shepherd" }),
      autoMergeTrain: train(id, "behind"),
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(document.querySelector(".am-banner")).not.toBeNull());
    const mount = document.querySelector<HTMLElement>(".term-mount")!;
    expect(mount.classList.contains("auto-owned")).toBe(true);
    expect(document.querySelector(".viewport")!.classList.contains("auto-owned")).toBe(true);
    const body = document.querySelector<HTMLElement>(".vp-body")!;
    await vi.waitFor(() =>
      expect(parseFloat(body.style.getPropertyValue("--review-banner-h"))).toBeGreaterThan(0),
    );
    // A dim cue, not a lock: the terminal's input path is untouched.
    expect(mount.getAttribute("aria-disabled")).toBeNull();
    expect(mount.hasAttribute("inert")).toBe(false);
  });

  it("a running critic: the review banner takes the slot and the dim, the strip yields", async () => {
    const id = "vr-am-critic";
    reviews.reviewing = { [id]: true };
    render(Viewport, {
      session: session({ id, repoPath: "/repo/shepherd" }),
      autoMergeTrain: train(id, "critic_pending"),
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(document.querySelector(".review-banner")).not.toBeNull());
    expect(document.querySelector(".am-banner")).toBeNull();
    const mount = document.querySelector<HTMLElement>(".term-mount")!;
    expect(mount.classList.contains("reviewing")).toBe(true);
    expect(mount.classList.contains("auto-owned")).toBe(false);
  });

  it("never dims while the session's own agent is working or blocked in this PTY", async () => {
    for (const st of ["running", "blocked"] as const) {
      const id = `vr-am-${st}`;
      render(Viewport, {
        session: session({ id, repoPath: "/repo/shepherd", status: st }),
        autoMergeTrain: train(id, "behind"),
        previewPort: null,
        openPreviewTick: 0,
      });
      await vi.waitFor(() => expect(document.querySelector(".am-banner")).not.toBeNull());
      expect(document.querySelector(".term-mount")!.classList.contains("auto-owned")).toBe(false);
      document.body.innerHTML = "";
    }
  });

  it("relabels a needs-attention recap only while the agent is quiet", async () => {
    const recap = (sessionId: string): Recap => ({
      sessionId,
      state: "ready",
      headSha: "abc123",
      verdict: "needs_attention",
      headline: "merge verification is not evidenced",
      body: "",
      openItems: [],
      changedFiles: [],
      spawnSessionId: "sp1",
      cwd: "/repo/shepherd",
      model: null,
      spawnedAt: 0,
      generatedAt: 1000,
      updatedAt: 1000,
      blocks: [],
    });
    for (const [st, label] of [
      ["idle", m.recap_verdict_auto_merge()],
      // a blocked agent needs the operator — the agent's own verdict must stand
      ["blocked", m.recap_verdict_needs_attention()],
    ] as const) {
      const id = `vr-am-recap-${st}`;
      recaps.map = { [id]: recap(id) };
      render(Viewport, {
        session: session({ id, repoPath: "/repo/shepherd", status: st }),
        autoMergeTrain: train(id, "behind"),
        previewPort: null,
        openPreviewTick: 0,
      });
      await vi.waitFor(() =>
        expect(document.querySelector(".recap-verdict-chip")?.textContent?.trim()).toBe(label),
      );
      document.body.innerHTML = "";
      recaps.map = {};
    }
  });

  it("a paused autopilot hands the hold back: no dim, the strip says so", async () => {
    const id = "vr-am-paused";
    render(Viewport, {
      session: session({ id, repoPath: "/repo/shepherd", autopilotPaused: true }),
      autoMergeTrain: train(id, "behind"),
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() =>
      expect(document.querySelector(".am-banner")?.textContent).toContain(
        m.automergebanner_handed_back(),
      ),
    );
    expect(document.querySelector(".term-mount")!.classList.contains("auto-owned")).toBe(false);
  });

  it("an operator-owned hold shows the strip without dimming", async () => {
    const id = "vr-am-operator";
    render(Viewport, {
      session: session({ id, repoPath: "/repo/shepherd" }),
      autoMergeTrain: train(id, "critic_error"),
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(document.querySelector(".am-banner")).not.toBeNull());
    expect(document.querySelector(".term-mount")!.classList.contains("auto-owned")).toBe(false);
  });
});

// Sample actual CSS colors, compositing translucent ancestor backgrounds in the browser.
function contrast(element: HTMLElement, foreground = getComputedStyle(element).color): number {
  const ctx = document.createElement("canvas").getContext("2d")!;
  ctx.canvas.width = ctx.canvas.height = 1;
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--bg");
  ctx.fillRect(0, 0, 1, 1);
  const ancestors: HTMLElement[] = [];
  for (let node: HTMLElement | null = element; node; node = node.parentElement)
    ancestors.unshift(node);
  for (const node of ancestors) {
    ctx.fillStyle = getComputedStyle(node).backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
  }
  function luminance() {
    const rgb = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3).map((v) => {
      const n = v / 255;
      return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4;
    });
    return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
  }
  const bg = luminance();
  ctx.fillStyle = foreground;
  ctx.fillRect(0, 0, 1, 1);
  const fg = luminance();
  return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
}

describe("Viewport desktop header — clusters, name width, danger split (#2263)", () => {
  afterEach(async () => {
    vi.useRealTimers();
    planGates.map = {};
    await page.viewport(1280, 900);
  });

  const desktopHead = (container: HTMLElement) => {
    const head = container.querySelector<HTMLElement>(".vp-head:not(.mobile)");
    expect(head, "desktop header").not.toBeNull();
    return head!;
  };
  // the header row's flex items in order, flattening display:contents wrappers
  // (.vp-actions) so cluster order reads as the operator sees it
  const rowItems = (head: HTMLElement): HTMLElement[] =>
    Array.from(head.children as HTMLCollectionOf<HTMLElement>).flatMap((el) =>
      getComputedStyle(el).display === "contents"
        ? Array.from(el.children as HTMLCollectionOf<HTMLElement>)
        : [el],
    );

  it("shows a long task name in full when the row has room (no spacer splitting the slack)", async () => {
    await page.viewport(2560, 900);
    const name = "a fairly long task name that used to be cut off at half the free space";
    const { container } = await render(Viewport, {
      session: session({ id: "hd-name", name, branch: null }),
      previewPort: null,
      openPreviewTick: 0,
    });
    const head = desktopHead(container);
    expect(head.querySelector(".spacer")).toBeNull();
    const title = head.querySelector<HTMLElement>(".vp-name")!;
    await vi.waitFor(() => expect(title.clientWidth).toBeGreaterThan(300));
    expect(title.scrollWidth).toBeLessThanOrEqual(title.clientWidth);
  });

  it("orders nav | state | actions | danger with hairlines and ▶ in the actions cluster", async () => {
    railWithContent();
    const { container } = await render(Viewport, {
      session: session({ id: "hd-order" }),
      previewPort: null,
      openPreviewTick: 0,
    });
    const head = desktopHead(container);
    await vi.waitFor(() => expect(head.querySelector(".git-toggle")).not.toBeNull());
    const items = rowItems(head);
    const idx = (pred: (el: HTMLElement) => boolean) => items.findIndex(pred);
    const tabs = idx((el) => el.classList.contains("tab-group"));
    const git = idx((el) => el.classList.contains("git-toggle"));
    const start = idx((el) => el.classList.contains("preview-start-wrap"));
    const redraw = idx((el) => el.classList.contains("vp-redraw"));
    const danger = idx((el) => el.classList.contains("vp-rule") && el.classList.contains("danger"));
    const decom = idx((el) => el.classList.contains("decom"));
    const rules = items
      .map((el, i) => (el.classList.contains("vp-rule") ? i : -1))
      .filter((i) => i >= 0);
    expect(rules).toHaveLength(3);
    expect(tabs).toBeLessThan(rules[0]);
    expect(rules[0]).toBeLessThan(git);
    expect(git).toBeLessThan(rules[1]);
    expect(rules[1]).toBeLessThan(start);
    expect(start).toBeLessThan(redraw);
    expect(redraw).toBeLessThan(danger);
    expect(danger).toBe(decom - 1);
    // the tab strip now holds tabs only
    expect(head.querySelector(".tab-group .preview-start-btn")).toBeNull();
    for (const btn of head.querySelectorAll(".tab-group button"))
      expect(btn.getAttribute("role")).toBe("tab");
  });

  it("drops the actions hairline when only the danger ✕ remains (no double rule)", async () => {
    const { container } = await render(Viewport, {
      // running → not resumable, so no resume button either
      session: session({ id: "hd-only-danger", status: "running" }),
      previewPort: 8123,
      openPreviewTick: 0,
    });
    const head = desktopHead(container);
    await page.getByRole("tab", { name: m.viewport_files_tab(), exact: true }).click();
    await vi.waitFor(() => expect(head.querySelector(".vp-redraw")).toBeNull());
    expect(head.querySelector(".vp-resume")).toBeNull();
    const items = rowItems(head);
    const rules = items.filter((el) => el.classList.contains("vp-rule"));
    expect(rules).toHaveLength(2);
    for (let i = 1; i < items.length; i++)
      expect(
        items[i].classList.contains("vp-rule") && items[i - 1].classList.contains("vp-rule"),
      ).toBe(false);
  });

  it("keeps ▶ pinned in the tab row on the compact layout", async () => {
    await page.viewport(390, 844);
    const { container } = await render(Viewport, {
      session: session({ id: "hd-compact" }),
      mobile: true,
      onback: vi.fn(),
      previewPort: null,
      openPreviewTick: 0,
    });
    expect(container.querySelector(".tab-group .preview-start-btn")).not.toBeNull();
    expect(container.querySelector(".vp-rule")).toBeNull();
  });

  it("status chip carries the word when wide, glyph-only when narrow; word clears AA", async () => {
    document.documentElement.dataset.theme = "light";
    try {
      await page.viewport(1600, 900);
      const { container } = await render(Viewport, {
        session: session({ id: "hd-status", status: "done" }),
        previewPort: null,
        openPreviewTick: 0,
      });
      const chip = () => desktopHead(container).querySelector<HTMLElement>(".status-chip")!;
      await vi.waitFor(() => expect(chip().querySelector(".sc-word")).not.toBeNull());
      expect(chip().getAttribute("aria-label")).toBe(m.status_done());
      expect(chip().querySelector(".sc-word")!.textContent).toBe(m.status_done());
      expect(contrast(chip().querySelector<HTMLElement>(".sc-word")!)).toBeGreaterThanOrEqual(4.5);
      expect(getComputedStyle(chip()).borderTopLeftRadius).toBe("6px");

      await page.viewport(800, 900);
      await vi.waitFor(() => expect(chip().querySelector(".sc-word")).toBeNull());
      expect(chip().querySelector(".sc-glyph")!.textContent).toBe("✓");
      expect(chip().getAttribute("aria-label")).toBe(m.status_done());
    } finally {
      document.documentElement.removeAttribute("data-theme");
    }
  });

  it("puts the header PLANNING chip on the 6px chip rung", async () => {
    const id = "hd-plan";
    planGates.map = { [id]: planGate({ sessionId: id }) };
    const { container } = await render(Viewport, {
      session: session({ id, planPhase: "planning" }),
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector(".vp-head .pg-badge")).not.toBeNull());
    expect(
      getComputedStyle(container.querySelector<HTMLElement>(".vp-head .pg-badge")!)
        .borderTopLeftRadius,
    ).toBe("6px");
  });

  it("start-dev-server ▶ rests at full strength (no 0.85 opacity → AA)", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "hd-start-contrast" }),
      previewPort: null,
      openPreviewTick: 0,
    });
    const btn = container.querySelector<HTMLElement>(".preview-start-btn")!;
    expect(getComputedStyle(btn).opacity).toBe("1");
    expect(contrast(btn)).toBeGreaterThanOrEqual(4.5);
  });

  it("two-step arm still works for ▶ from the actions cluster", async () => {
    startPreviewFn.mockReset().mockResolvedValue({ ok: true, command: "npm run dev" });
    render(Viewport, {
      session: session({ id: "hd-arm", status: "running" }),
      previewPort: null,
      openPreviewTick: 0,
    });
    await page.getByRole("button", { name: m.viewport_preview_start() }).click();
    expect(startPreviewFn).not.toHaveBeenCalled();
    await page.getByRole("button", { name: m.viewport_preview_start_confirm_working() }).click();
    await vi.waitFor(() => expect(startPreviewFn).toHaveBeenCalledTimes(1));
  });

  it("a preview that binds then stops within 60s brings ▶ back enabled", async () => {
    startPreviewFn.mockReset().mockResolvedValue({ ok: true, command: "npm run dev" });
    const props = { session: session({ id: "hd-bind-unbind" }), openPreviewTick: 0 };
    const { container, rerender } = await render(Viewport, { ...props, previewPort: null });
    const startBtn = () => container.querySelector<HTMLButtonElement>(".preview-start-btn");
    startBtn()!.click();
    await vi.waitFor(() => expect(startBtn()!.disabled).toBe(true));

    await rerender({ ...props, previewPort: 8124 });
    await vi.waitFor(() => expect(startBtn()).toBeNull());
    await rerender({ ...props, previewPort: null });
    await vi.waitFor(() => expect(startBtn()).not.toBeNull());
    expect(startBtn()!.disabled, "bind cleared the guard").toBe(false);
  });

  it("a pending start survives the compact↔desktop remount and still expires after 60s", async () => {
    startPreviewFn.mockReset().mockResolvedValue({ ok: true, command: "npm run dev" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const props = {
      session: session({ id: "hd-remount" }),
      previewPort: null,
      openPreviewTick: 0,
      onback: vi.fn(),
    };
    const { container, rerender } = await render(Viewport, { ...props, mobile: true });
    const startBtn = () => container.querySelector<HTMLButtonElement>(".preview-start-btn")!;
    expect(startBtn().closest(".tab-group")).not.toBeNull();
    startBtn().click();
    await vi.waitFor(() => expect(startBtn().disabled).toBe(true));

    await rerender({ ...props, mobile: false });
    await tick();
    expect(startBtn().closest(".tab-group"), "desktop slot").toBeNull();
    expect(startBtn().disabled, "guard survives the remount").toBe(true);

    vi.advanceTimersByTime(60_000);
    await tick();
    expect(startBtn().disabled, "guard expires").toBe(false);
  });
});

// ── The merge row above the steer bar (#3540) ────────────────────────────────
describe("Viewport — merge row above the steer bar", () => {
  const openGit: GitState = {
    kind: "github",
    state: "open",
    number: 3530,
    title: "Fix herdr update-entry eligibility",
    url: "https://github.com/acme/shepherd/pull/3530",
    checks: "success",
    mergeable: true,
    mergeStateStatus: "clean",
    deployConfigured: false,
  };
  const readyRecap = (sessionId: string): Recap => ({
    sessionId,
    state: "ready",
    headSha: "abc123",
    verdict: "ready",
    headline: "Recap headline",
    body: "recap body text",
    openItems: [],
    changedFiles: [],
    spawnSessionId: "sp1",
    cwd: "/repo/a",
    model: null,
    spawnedAt: 0,
    generatedAt: 1000,
    updatedAt: 1000,
    blocks: [],
  });
  const follows = (a: Element, b: Element) =>
    Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  beforeEach(() => {
    recaps.map = {};
  });
  afterEach(async () => {
    recaps.map = {};
    gitStateFn.mockReset();
    await page.viewport(1280, 900);
  });

  it("an open PR on the terminal tab: status strip → merge row → steer row", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "mr-desk" }),
      git: openGit,
      previewPort: null,
      openPreviewTick: 0,
    });
    const row = await vi.waitFor(() => {
      const r = container.querySelector("section.pr-row");
      expect(r, "merge row mounted").not.toBeNull();
      return r!;
    });
    const status = container.querySelector(".ssb")!;
    const steer = container.querySelector(".steer-row")!;
    expect(follows(status, row), "below the status strip").toBe(true);
    expect(follows(row, steer), "above the steer row").toBe(true);
    expect(row.querySelectorAll("button.primary")).toHaveLength(1);
  });

  it("phone: on chat the row shows; on the terminal the steer and ctrl rows stay below it", async () => {
    await page.viewport(390, 844);
    const { container } = await render(Viewport, {
      session: session({ id: "mr-phone" }),
      git: openGit,
      mobile: true,
      previewPort: null,
      openPreviewTick: 0,
    });
    await expect
      .element(page.getByRole("tab", { name: "Chat", exact: true }))
      .toHaveClass(/active/);
    await vi.waitFor(() =>
      expect(container.querySelector("section.pr-row"), "merge row on chat").not.toBeNull(),
    );
    await page.getByRole("tab", { name: "Terminal", exact: true }).click();
    const row = await vi.waitFor(() => {
      const r = container.querySelector("section.pr-row");
      const ctrl = container.querySelector(".ctrl-row");
      expect(r, "merge row on terminal").not.toBeNull();
      expect(ctrl, "ctrl row on terminal").not.toBeNull();
      return r!;
    });
    expect(follows(row, container.querySelector(".steer-row")!)).toBe(true);
    expect(follows(row, container.querySelector(".ctrl-row")!)).toBe(true);
  });

  it("hands the PR off between row and strip by tab; the decommission nudge follows", async () => {
    gitStateFn.mockResolvedValue(openGit);
    const { container } = await render(Viewport, {
      session: session({ id: "mr-owner" }),
      git: openGit,
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector("section.pr-row")).not.toBeNull());
    // Row on screen: the green nudge yields to the row's one call to action, the ✕ stays quiet.
    expect(container.querySelector(".decom.ready")).toBeNull();
    expect(container.querySelector(".decom.quiet")).not.toBeNull();

    await page.getByRole("tab", { name: m.viewport_files_tab(), exact: true }).click();
    await vi.waitFor(() => expect(container.querySelector("section.pr-row")).toBeNull());
    await vi.waitFor(() => expect(container.querySelector(".decom.ready")).not.toBeNull());
    expect(container.querySelector(".decom.quiet")).toBeNull();
  });

  it("desktop toggle: absent while the row owns the PR (empty rail); back on Files", async () => {
    gitStateFn.mockResolvedValue(openGit);
    const { container } = await render(Viewport, {
      session: session({ id: "mr-toggle" }),
      git: openGit,
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector("section.pr-row")).not.toBeNull());
    // the row holds the PR chips, so the rail has nothing left: no toggle opening an empty row
    await vi.waitFor(() => expect(container.querySelector(".git-toggle")).toBeNull());

    await page.getByRole("tab", { name: m.viewport_files_tab(), exact: true }).click();
    const toggle = await vi.waitFor(() => {
      const t = container.querySelector<HTMLElement>(".git-toggle");
      expect(t).not.toBeNull();
      return t!;
    });
    expect(toggle.textContent).toContain(m.viewport_git_actions());
    expect(toggle.getAttribute("title")).toContain(m.viewport_git_actions_title());
    expect(toggle.classList.contains("clear") || toggle.classList.contains("attention")).toBe(true);
  });

  it("merged with the row on screen: its action is the only decommission", async () => {
    const merged = { ...openGit, state: "merged" as const };
    const { container } = await render(Viewport, {
      session: session({ id: "mr-merged" }),
      git: merged,
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector("section.pr-row.merged")).not.toBeNull());
    expect(container.querySelector(".decom")).toBeNull();
    expect(container.querySelector(".vp-rule.danger")).toBeNull();
    await page.getByRole("tab", { name: m.viewport_files_tab(), exact: true }).click();
    await vi.waitFor(() => expect(container.querySelector(".decom.ready")).not.toBeNull());
  });

  it("phone: the strip carries no PR chips beside the row, and has them back on Files", async () => {
    gitStateFn.mockResolvedValue(openGit);
    await page.viewport(390, 844);
    // the phone's strip lives in the session details, closed by default
    localStorage.setItem("shepherd-vp-phone-details-open", "1");
    onTestFinished(() => localStorage.removeItem("shepherd-vp-phone-details-open"));
    const { container } = await render(Viewport, {
      session: session({ id: "mr-strip" }),
      git: openGit,
      mobile: true,
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector("section.pr-row")).not.toBeNull());
    const strip = container.querySelector(".vp-git-strip")!;
    expect(strip.querySelector(".status-chip")).toBeNull();
    // nothing left in the rail → the strip hides; the quiet ✕ sits in the header
    await vi.waitFor(() => expect(stripShown(container)).toBe(false));
    expect(container.querySelector(".vp-head .decom"), "quiet ✕ in the header").not.toBeNull();
    await page.getByRole("tab", { name: m.viewport_files_tab(), exact: true }).click();
    await vi.waitFor(() =>
      expect(container.querySelector(".vp-git-strip .status-chip")).not.toBeNull(),
    );
    expect(stripShown(container)).toBe(true);
  });

  it("no row off the steering tabs, without a PR, or once closed; merged keeps it (Stilllegen)", async () => {
    const { container, rerender } = await render(Viewport, {
      session: session({ id: "mr-hide" }),
      git: openGit,
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector("section.pr-row")).not.toBeNull());
    await page.getByRole("tab", { name: m.viewport_files_tab(), exact: true }).click();
    await vi.waitFor(() => expect(container.querySelector("section.pr-row")).toBeNull());
    await page.getByRole("tab", { name: "Terminal", exact: true }).click();
    await vi.waitFor(() => expect(container.querySelector("section.pr-row")).not.toBeNull());
    await rerender({
      session: session({ id: "mr-hide" }),
      git: { ...openGit, state: "merged" },
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector("section.pr-row.merged")).not.toBeNull());
    await rerender({
      session: session({ id: "mr-hide" }),
      git: { ...openGit, state: "closed" },
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector("section.pr-row")).toBeNull());
    await rerender({
      session: session({ id: "mr-hide" }),
      git: null,
      previewPort: null,
      openPreviewTick: 0,
    });
    expect(container.querySelector("section.pr-row")).toBeNull();
  });

  it("the row replaces the recap headline and opens the recap from ⋯ → Summary", async () => {
    const id = "mr-recap";
    recaps.map = { [id]: readyRecap(id) };
    const { container } = await render(Viewport, {
      session: session({ id }),
      git: openGit,
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector("section.pr-row")).not.toBeNull());
    expect(container.querySelector("button.recap-header"), "no second ready line").toBeNull();
    await page.getByRole("button", { name: m.prrow_more_aria() }).click();
    await page.getByRole("menuitem", { name: m.prrow_menu_summary() }).click();
    await vi.waitFor(() =>
      expect(container.querySelector("button.recap-header")?.getAttribute("aria-expanded")).toBe(
        "true",
      ),
    );
  });

  it("without a PR the recap headline shows as before", async () => {
    const id = "mr-no-pr";
    recaps.map = { [id]: readyRecap(id) };
    const { container } = await render(Viewport, {
      session: session({ id }),
      git: null,
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector("button.recap-header")).not.toBeNull());
    expect(container.querySelector("section.pr-row")).toBeNull();
  });

  // #3875: the artifact row takes the merge row's place without a PR, and only then.
  const artifacts = [
    {
      url: "https://claude.ai/artifact/GEQx5QVP82WzdTBfcxx313",
      title: "Design canvas",
      versions: 2,
      firstSeenAt: 1,
      updatedAt: 2,
      toolUseId: null,
    },
  ];

  it("an artifact without a PR: status strip → artifact row → steer row", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "ar-desk", artifacts }),
      git: null,
      previewPort: null,
      openPreviewTick: 0,
    });
    const row = await vi.waitFor(() => {
      const r = container.querySelector("section.artifact-row");
      expect(r, "artifact row mounted").not.toBeNull();
      return r!;
    });
    expect(row.textContent).toContain("Design canvas");
    expect(follows(container.querySelector(".ssb")!, row), "below the status strip").toBe(true);
    expect(follows(row, container.querySelector(".steer-row")!), "above the steer row").toBe(true);
    expect(container.querySelector("section.pr-row")).toBeNull();
  });

  it("with an open PR the merge row shows and the artifact row does not", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "ar-pr", artifacts }),
      git: openGit,
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector("section.pr-row")).not.toBeNull());
    expect(container.querySelector("section.artifact-row")).toBeNull();
  });

  it("no artifact, no PR: no row at all", async () => {
    const { container } = await render(Viewport, {
      session: session({ id: "ar-none", artifacts: [] }),
      git: null,
      previewPort: null,
      openPreviewTick: 0,
    });
    await vi.waitFor(() => expect(container.querySelector(".steer-row")).not.toBeNull());
    expect(container.querySelector("section.artifact-row")).toBeNull();
    expect(container.querySelector("section.pr-row")).toBeNull();
  });
});

// ── Phone: the Chat keeps the height ─────────────────────────────────────────
// On a phone the session details (git strip, status line, recap) wait behind the header's fold
// button and the steer row behind the composer's toggle; the tabs never fold away.
describe("Viewport — phone keeps the Chat tall", () => {
  const KEYS = ["shepherd-vp-phone-details-open", "shepherd-vp-phone-steers-open"];
  beforeEach(() => KEYS.forEach((k) => localStorage.removeItem(k)));
  afterEach(() => KEYS.forEach((k) => localStorage.removeItem(k)));

  function renderPhone(id: string) {
    return render(Viewport, {
      session: session({ id }),
      mobile: true,
      previewPort: null,
      openPreviewTick: 0,
    });
  }

  it("opens the git strip and the status line together from the fold button", async () => {
    const { container } = await renderPhone("phone-details");
    expect(container.querySelector(".vp-git-strip")).toBeNull();
    expect(container.querySelector(".ssb")).toBeNull();

    await page.getByRole("button", { name: m.viewport_details_show_aria() }).click();

    await expect.poll(() => container.querySelector(".vp-git-strip")).not.toBeNull();
    expect(container.querySelectorAll(".ssb")).toHaveLength(1);
    expect(container.querySelector(".vp-phone-details .ssb")).not.toBeNull();
    expect(localStorage.getItem("shepherd-vp-phone-details-open")).toBe("1");
    await expect
      .element(page.getByRole("tab", { name: m.viewport_files_tab(), exact: true }))
      .toBeInTheDocument();
  });

  it("folds the session details away on entering the Auto tab, and the fold reopens them", async () => {
    localStorage.setItem("shepherd-vp-phone-details-open", "1");
    const { container } = await renderPhone("phone-auto-fold");
    await expect.poll(() => container.querySelector(".vp-phone-details .ssb")).not.toBeNull();

    container.querySelector<HTMLElement>(".tab-btn.auto-tab")!.click();

    await expect.poll(() => container.querySelector(".automation .root")).not.toBeNull();
    await expect.poll(() => container.querySelector(".vp-phone-details .ssb")).toBeNull();
    await page.getByRole("button", { name: m.viewport_details_show_aria() }).click();
    await expect.poll(() => container.querySelector(".vp-phone-details .ssb")).not.toBeNull();
    expect(container.querySelector(".automation .root")).not.toBeNull();
  });

  it("folds the steer row in the Chat behind the composer toggle", async () => {
    const { container } = await renderPhone("phone-steers");
    await page.getByRole("tab", { name: m.viewport_chat_tab() }).click();
    const show = page.getByRole("button", { name: m.viewport_steers_show_aria() });
    await expect.element(show).toBeVisible();
    expect(container.querySelector(".steer-row")).toBeNull();

    await show.click();

    await expect.poll(() => container.querySelector(".steer-row")).not.toBeNull();
    await expect
      .element(page.getByRole("button", { name: m.viewport_steers_hide_aria() }))
      .toHaveAttribute("aria-pressed", "true");
    expect(localStorage.getItem("shepherd-vp-phone-steers-open")).toBe("1");
  });

  it("keeps the steer row on the terminal tab", async () => {
    const { container } = await renderPhone("phone-steers-term");
    await page.getByRole("tab", { name: m.viewport_terminal_tab() }).click();
    await expect.poll(() => container.querySelector(".steer-row")).not.toBeNull();
  });
});

it("shows the saved Codex speed as pending while the live session still reports Standard", async () => {
  const s = session({
    id: "codex-speed",
    agentProvider: "codex",
    codexSpeed: "standard",
    codexSpeedLaunch: { applied: "standard", reason: null, startedAt: 10 },
    codexSpeedObserved: { tier: "default", at: 11 },
  });
  render(Viewport, { props: { session: s } });
  await expect
    .element(page.getByRole("button", { name: m.codex_speed_effective({ speed: "Standard" }) }))
    .toBeVisible();
  await page.getByText(m.codex_speed_session_label(), { exact: true }).click();
  await page.getByRole("combobox", { name: m.codex_speed_session_label() }).selectOptions("fast");
  await expect.element(page.getByText(m.codex_speed_pending())).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: m.codex_speed_effective({ speed: "Standard" }) }))
    .toBeVisible();
});

it("explains sandboxed Codex speed and leaves Codex settings selectable", async () => {
  const { getCodexSpeedOptions } = await import("#lib/api.js");
  vi.mocked(getCodexSpeedOptions).mockResolvedValueOnce({
    fastUnavailable: "sandboxed",
    standardAvailable: false,
  });
  render(Viewport, {
    props: {
      session: session({
        id: "sandboxed-codex-speed",
        agentProvider: "codex",
        codexSpeed: "standard",
        codexStandardBlocked: true,
      }),
    },
  });
  await page.getByText(m.codex_speed_session_label(), { exact: true }).click();
  await expect.element(page.getByText(m.codex_speed_sandboxed())).toBeVisible();
  const select = page.getByRole("combobox", { name: m.codex_speed_session_label() });
  await expect
    .element(select.getByRole("option", { name: m.codex_speed_standard() }))
    .toBeDisabled();
  await expect.element(select.getByRole("option", { name: m.codex_speed_fast() })).toBeDisabled();
  await select.selectOptions("codex");
  await expect.element(select).toHaveValue("codex");
});
